import type { ChatMessage, ReplyReceiptTarget } from '../types/relay';

export interface DeliveryAck {
  version: 1;
  receiptId: string;
  sessionId: string;
  turnId: number;
  messageSeq: number;
  turnEndSeq: number;
  status: 'received';
  receivedAt: string;
  client: 'relay-app';
}

const sequence = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
export const normalizeReceiptServer = (url: string) => url.trim().replace(/\/+$/, '');
const receiptId = (target: Pick<ReplyReceiptTarget, 'sessionId' | 'messageSeq' | 'turnEndSeq'>) =>
  `relay-ack-v1/${encodeURIComponent(target.sessionId)}/${target.messageSeq}/${target.turnEndSeq}`;

/** Track committed events, never text deltas, socket closures or idle guesses. */
export class ReplyCompletionTracker {
  private messages = new Map<number, number>();
  constructor(private serverUrl: string, private sessionId: string) {}

  observe(raw: unknown): ReplyReceiptTarget[] {
    const found: ReplyReceiptTarget[] = [];
    const visit = (node: unknown, depth = 0) => {
      if (!node || typeof node !== 'object' || depth > 8) return;
      if (Array.isArray(node)) { node.forEach((item) => visit(item, depth + 1)); return; }
      const obj = node as Record<string, any>;
      if (Array.isArray(obj.records)) { visit(obj.records, depth + 1); return; }
      if (Array.isArray(obj.events)) { visit(obj.events, depth + 1); return; }
      if (Array.isArray(obj.entries)) { visit(obj.entries, depth + 1); return; }
      for (const key of ['event', 'entry', 'value', 'item', 'payload']) {
        if (obj[key] && typeof obj[key] === 'object') { visit(obj[key], depth + 1); return; }
      }
      const turn = obj.data?.turn;
      if (!sequence(turn)) return;
      if (obj.type === 'turn/start') { this.messages.clear(); return; }
      if (obj.type === 'assistant/message') {
        const content = obj.data?.message?.content;
        const deliverable = Array.isArray(content) && content.some((part: any) =>
          (part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) ||
          ['image', 'file', 'attachment', 'resource'].includes(part?.type)
        );
        if (deliverable && sequence(obj.seq)) this.messages.set(turn, obj.seq);
        else this.messages.delete(turn);
      }
      if (obj.type === 'turn/end') {
        const messageSeq = this.messages.get(turn);
        this.messages.delete(turn);
        if (obj.data?.reason?.kind !== 'completed' || !sequence(messageSeq) ||
            !sequence(obj.seq) || obj.seq <= messageSeq) return;
        found.push({
          serverUrl: normalizeReceiptServer(this.serverUrl), sessionId: this.sessionId,
          turnId: turn, messageSeq, turnEndSeq: obj.seq,
        });
      }
    };
    visit(raw);
    return found;
  }
}

interface ReceiptRetry { failures: number; retryAt: number; error: string }
export interface DeliveryReceiptStatus {
  pendingCount: number;
  confirmedCount: number;
  lastConfirmed?: { turnId: number; at: string };
  lastError: string;
}
interface OutboxState {
  pending: DeliveryAck[];
  sent: string[];
  retries: Record<string, ReceiptRetry>;
  lastConfirmed?: DeliveryReceiptStatus['lastConfirmed'];
}

/** Durable, idempotent outbox. Sending this receipt never creates a chat turn. */
export class DeliveryReceiptQueue {
  private state: OutboxState;
  private key: string;
  private inFlight = new Map<string, Promise<void>>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  constructor(
    private serverUrl: string,
    private storage: Pick<Storage, 'getItem' | 'setItem'>,
    private send: (ack: DeliveryAck) => Promise<void>,
    private now: () => number = Date.now,
  ) {
    this.serverUrl = normalizeReceiptServer(serverUrl);
    this.key = `relay_delivery_acks_v1:${encodeURIComponent(this.serverUrl)}`;
    this.state = { pending: [], sent: [], retries: {} };
    try {
      const saved = JSON.parse(storage.getItem(this.key) || 'null');
      if (saved && Array.isArray(saved.pending) && Array.isArray(saved.sent)) {
        this.state = {
          pending: saved.pending.filter((ack: any) => ack?.version === 1 && ack.status === 'received' &&
            typeof ack.sessionId === 'string' && sequence(ack.turnId) && sequence(ack.messageSeq) &&
            sequence(ack.turnEndSeq) && ack.turnEndSeq > ack.messageSeq && ack.receiptId === receiptId(ack) &&
            typeof ack.receivedAt === 'string' && Number.isFinite(Date.parse(ack.receivedAt))),
          sent: saved.sent.filter((id: unknown) => typeof id === 'string').slice(-4000),
          retries: {},
          ...(sequence(saved.lastConfirmed?.turnId) && Number.isFinite(Date.parse(saved.lastConfirmed?.at))
            ? { lastConfirmed: saved.lastConfirmed } : {}),
        };
        for (const ack of this.state.pending) {
          // Migrate the old shared backoff to each existing item, never to new replies.
          const retry = saved.retries?.[ack.receiptId] ?? { failures: saved.failures, retryAt: saved.retryAt };
          if (retry && Number.isSafeInteger(retry.failures) && retry.failures > 0) {
            this.state.retries[ack.receiptId] = { failures: Math.min(retry.failures,10),
              retryAt: Number.isFinite(retry.retryAt) ? Math.min(retry.retryAt,now()+300000) : 0,
              error: typeof retry.error === 'string' ? retry.error.slice(0,400) : '' };
          }
        }
      }
    } catch { /* A malformed ledger must not prevent the App from opening. */ }
  }

  enqueue(messages: ChatMessage[]): void {
    if (this.disposed) return;
    const known = new Set([...this.state.sent, ...this.state.pending.map((ack) => ack.receiptId)]);
    let changed = false;
    for (const message of messages) {
      const target = message.replyReceipt;
      if (message.role !== 'assistant' || message.streaming || !target ||
          normalizeReceiptServer(target.serverUrl) !== this.serverUrl || !target.sessionId ||
          !sequence(target.turnId) || !sequence(target.messageSeq) || !sequence(target.turnEndSeq) ||
          target.turnEndSeq <= target.messageSeq || message.seq !== target.messageSeq ||
          message.turnId !== target.turnId ||
          !(message.content.trim() || message.cards?.length || message.attachments?.length)) continue;
      const id = receiptId(target);
      if (known.has(id)) continue;
      known.add(id);
      this.state.pending.push({
        version: 1, receiptId: id, sessionId: target.sessionId, turnId: target.turnId,
        messageSeq: target.messageSeq, turnEndSeq: target.turnEndSeq,
        status: 'received', receivedAt: new Date(this.now()).toISOString(), client: 'relay-app',
      });
      changed = true;
    }
    // Persist before transmission; storage errors leave QQ fallback enabled.
    if (changed) this.persist();
    void this.flush();
  }

  flush(force = false): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (force) for (const retry of Object.values(this.state.retries)) retry.retryAt = 0;
    const due = this.state.pending.filter(ack => !this.inFlight.has(ack.receiptId) &&
      (this.state.retries[ack.receiptId]?.retryAt || 0) <= this.now());
    // New replies have their own retry clock and a free lane beside stale receipts.
    // Bounded concurrency also keeps a slow old HTTP request from delaying all ACKs.
    for (const ack of due.reverse().slice(0,Math.max(0,4-this.inFlight.size))) {
      const attempt = Promise.resolve().then(async () => {
        try {
          await this.send(ack);
          this.state.pending = this.state.pending.filter(item => item.receiptId !== ack.receiptId);
          this.state.sent = [...this.state.sent, ack.receiptId].slice(-4000);
          delete this.state.retries[ack.receiptId];
          this.state.lastConfirmed = { turnId: ack.turnId, at: new Date(this.now()).toISOString() };
          this.persist();
        } catch (error) {
          const failures = Math.min((this.state.retries[ack.receiptId]?.failures || 0)+1,10);
          this.state.retries[ack.receiptId] = { failures,
            retryAt: this.now()+Math.min(300000,5000*2**(failures-1)),
            error: (error instanceof Error ? error.message : '回执发送失败').slice(0,400) };
          try { this.persist(); } catch { /* Retain in memory; backend deduplicates retries. */ }
        }
      }).finally(() => { this.inFlight.delete(ack.receiptId); this.schedule(); });
      this.inFlight.set(ack.receiptId,attempt);
    }
    this.schedule();
    return Promise.all([...this.inFlight.values()]).then(() => undefined);
  }

  getStatus(): DeliveryReceiptStatus {
    return { pendingCount: this.state.pending.length, confirmedCount: this.state.sent.length,
      lastConfirmed: this.state.lastConfirmed,
      lastError: this.state.pending.map(ack => this.state.retries[ack.receiptId]?.error).find(Boolean) || '' };
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
  resume(): void { this.disposed = false; void this.flush(); }
  private persist(): void { this.storage.setItem(this.key, JSON.stringify(this.state)); }
  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.disposed || this.inFlight.size >= 4) return;
    const waiting = this.state.pending.filter(ack => !this.inFlight.has(ack.receiptId));
    if (!waiting.length) return;
    const retryAt = Math.min(...waiting.map(ack => this.state.retries[ack.receiptId]?.retryAt || 0));
    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, Math.max(0,retryAt-this.now()));
  }
}

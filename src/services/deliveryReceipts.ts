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

interface OutboxState {
  pending: DeliveryAck[];
  sent: string[];
  failures: number;
  retryAt: number;
}

/** Durable, idempotent outbox. Sending this receipt never creates a chat turn. */
export class DeliveryReceiptQueue {
  private state: OutboxState;
  private key: string;
  private inFlight: Promise<void> | null = null;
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
    this.state = { pending: [], sent: [], failures: 0, retryAt: 0 };
    try {
      const saved = JSON.parse(storage.getItem(this.key) || 'null');
      if (saved && Array.isArray(saved.pending) && Array.isArray(saved.sent)) {
        this.state = {
          pending: saved.pending.filter((ack: any) => ack?.version === 1 && ack.status === 'received' &&
            typeof ack.sessionId === 'string' && sequence(ack.turnId) && sequence(ack.messageSeq) &&
            sequence(ack.turnEndSeq) && ack.turnEndSeq > ack.messageSeq && ack.receiptId === receiptId(ack) &&
            typeof ack.receivedAt === 'string' && Number.isFinite(Date.parse(ack.receivedAt))),
          sent: saved.sent.filter((id: unknown) => typeof id === 'string').slice(-4000),
          failures: Number.isSafeInteger(saved.failures) ? Math.max(0, saved.failures) : 0,
          retryAt: Number.isFinite(saved.retryAt) ? Math.min(saved.retryAt, now() + 300_000) : 0,
        };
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
    if (this.inFlight) return this.inFlight;
    if (force) this.state.retryAt = 0;
    if (this.state.retryAt > this.now()) { this.schedule(); return Promise.resolve(); }
    this.inFlight = (async () => {
      while (!this.disposed && this.state.pending.length > 0) {
        const ack = this.state.pending[0];
        try {
          await this.send(ack);
          this.state.pending.shift();
          this.state.sent = [...this.state.sent, ack.receiptId].slice(-4000);
          this.state.failures = 0;
          this.state.retryAt = 0;
          this.persist();
        } catch {
          this.state.failures = Math.min(this.state.failures + 1, 10);
          this.state.retryAt = this.now() + Math.min(300_000, 5000 * 2 ** (this.state.failures - 1));
          try { this.persist(); } catch { /* Retain in memory; backend deduplicates retries. */ }
          break;
        }
      }
    })().finally(() => { this.inFlight = null; this.schedule(); });
    return this.inFlight;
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
    if (this.disposed || this.state.pending.length === 0) return;
    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, Math.max(0, this.state.retryAt - this.now()));
  }
}

import type { ConnectionConfig } from '../types/relay';
import { buildDshWsUrl, callDshHttpUnary } from './dshMuxClient';
import { createDshWebSocket, type DshWebSocketLike } from './nativeSocket';

export interface HarnessQuestion {
  id: string;
  question: string;
  header?: string;
  detail?: string;
  options?: { label: string; description?: string }[];
  multiSelect?: boolean;
  intent?: { kind: string; approve?: string; reject?: string; always?: string };
}
export interface HarnessAnswer { id: string; selected: string[]; custom?: string }
export interface PendingHarnessQuestion {
  key: string;
  sessionId: string;
  eventId?: string;
  callId?: string;
  questions: HarnessQuestion[];
  deadline?: number;
  continued?: boolean;
}
export interface QuestionChannelState {
  status: 'connecting' | 'ready' | 'disconnected' | 'unavailable';
  questions: PendingHarnessQuestion[];
  error?: string;
}
const record = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value);

export function parseHarnessQuestions(value: unknown): HarnessQuestion[] | null {
  if (!Array.isArray(value) || !value.length || value.length > 50) return null;
  const ids = new Set<string>();
  for (const q of value) {
    if (!record(q) || typeof q.id !== 'string' || !q.id || ids.has(q.id) || typeof q.question !== 'string' || !q.question) return null;
    ids.add(q.id);
    if (['header', 'detail'].some(key => q[key] !== undefined && typeof q[key] !== 'string')) return null;
    if (q.multiSelect !== undefined && typeof q.multiSelect !== 'boolean') return null;
    if (q.options !== undefined && (!Array.isArray(q.options) || q.options.some((o: unknown) => !record(o) || typeof o.label !== 'string' || !o.label))) return null;
    if (q.options?.some((o: any) => o.description !== undefined && typeof o.description !== 'string')) return null;
    if (q.intent !== undefined && (!record(q.intent) || typeof q.intent.kind !== 'string')) return null;
  }
  return value as HarnessQuestion[];
}

export function validateHarnessAnswers(questions: HarnessQuestion[], answers: HarnessAnswer[]): void {
  if (answers.length !== questions.length || new Set(answers.map(a => a.id)).size !== questions.length) throw new Error('请完成所有问题');
  for (const question of questions) {
    const answer = answers.find(a => a.id === question.id);
    if (!answer || !Array.isArray(answer.selected) || answer.selected.some(label => !question.options?.some(option => option.label === label)) || new Set(answer.selected).size !== answer.selected.length) throw new Error('选项已变化，请重新选择');
    const custom = answer.custom?.trim();
    if (!answer.selected.length && !custom) throw new Error('请选择选项或填写回答');
    if (!question.multiSelect && (answer.selected.length > 1 || (custom && answer.selected.length))) throw new Error('这个问题只能选择一个答案');
    if (question.intent?.kind === 'approval' && custom) throw new Error('审批请使用卡片提供的选项');
  }
}

/** Harness Gateway $events + $events/result. Answers never go through session/prompt. */
export class DshQuestionClient {
  private socket: DshWebSocketLike | null = null;
  private disposed = false;
  private generation = 0;
  private retry = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private connectTimer: ReturnType<typeof setTimeout> | undefined;
  private clientId = '';
  private eventStream = '';
  private controlStream = '';
  private sessionId = '';
  private questions = new Map<string, PendingHarnessQuestion>();
  private claims = new Map<string, { stream: string; timer?: ReturnType<typeof setTimeout>; edited?: boolean }>();
  private projections = new Map<string, Record<string, any>>();
  private submitting = new Set<string>();
  private answeredCalls = new Set<string>();
  private state: QuestionChannelState = { status: 'connecting', questions: [] };
  constructor(private config: ConnectionConfig, private onChange: (state: QuestionChannelState) => void) {}
  start(): void { this.connect(); }
  setSession(sessionId: string): void {
    if (sessionId === this.sessionId) return;
    for (const question of this.questions.values()) {
      if (question.eventId) void this.sendOutcome(question.eventId, { kind: 'next' }).catch(() => this.reconnect());
      this.remove(question.key);
    }
    this.sessionId = sessionId;
    this.reconcileProjection();
    // A delivery previously delegated while another session was selected must
    // be replayed in a new event generation when the user selects its owner.
    if (this.socket) this.refresh();
  }
  refresh(): void {
    if (this.disposed) return;
    clearTimeout(this.timer); this.timer = undefined;
    clearTimeout(this.connectTimer); this.generation += 1; this.detach(); this.connect();
  }
  async ready(timeoutMs = 4000): Promise<boolean> {
    const started = Date.now();
    while (!this.disposed && this.state.status === 'connecting' && Date.now() - started < timeoutMs) await new Promise(resolve => setTimeout(resolve, 40));
    return this.state.status === 'ready';
  }
  hold(key: string): void {
    const claim = this.claims.get(key);
    if (claim) { clearTimeout(claim.timer); claim.edited = true; }
  }
  async answer(key: string, answers: HarnessAnswer[]): Promise<void> {
    const question = this.questions.get(key);
    const generation = this.generation;
    const submission = `${generation}:${key}`;
    if (!question || this.submitting.has(submission)) throw new Error('问题已结束或正在提交');
    validateHarnessAnswers(question.questions, answers);
    this.hold(key);
    this.submitting.add(submission);
    try {
      if (question.eventId) await this.sendOutcome(question.eventId, { kind: 'result', value: { answers } });
      else {
        const accepted = await callDshHttpUnary(this.config, 'userQuestions/answer', { agentId: question.sessionId, callId: question.callId, answer: { answers } }, undefined, 10000);
        if (accepted !== true) throw new Error('问题已在其他端结束，请等待会话同步');
      }
      if (this.questions.get(key) === question) {
        if (question.callId) this.answeredCalls.add(key);
        this.remove(key);
      }
    } catch (error) {
      // A lost HTTP result must not leave a stale event or retry an old generation.
      if (generation === this.generation) this.reconnect();
      throw error;
    } finally { this.submitting.delete(submission); }
  }
  async dismiss(key: string): Promise<void> {
    const question = this.questions.get(key);
    const generation = this.generation;
    if (!question?.eventId) throw new Error('此问题已转为待回复，请回答或停止当前任务');
    try {
      await this.sendOutcome(question.eventId, { kind: 'rejected', error: { name: 'UserQuestionError', code: 'ASK_CANCELLED', message: 'the user cancelled ask_user_question' } });
      if (this.questions.get(key) === question) this.remove(key);
    } catch (error) { if (generation === this.generation) this.reconnect(); throw error; }
  }
  close(): void {
    this.disposed = true; this.generation += 1;
    clearTimeout(this.timer); clearTimeout(this.connectTimer);
    this.detach();
  }
  private publish(status = this.state.status, error?: string): void {
    this.state = { status, error, questions: [...this.questions.values()] };
    if (!this.disposed) this.onChange(this.state);
  }
  private detach(): void {
    const socket = this.socket; this.socket = null;
    if (socket) { socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null; socket.close(); }
    for (const claim of this.claims.values()) clearTimeout(claim.timer);
    this.claims.clear(); this.questions.clear(); this.projections.clear(); this.answeredCalls.clear(); this.clientId = ''; this.controlStream = ''; this.eventStream = '';
  }
  private reconnect(): void {
    if (this.disposed || this.timer) return;
    this.generation += 1;
    clearTimeout(this.connectTimer); this.detach();
    this.publish('disconnected', '选择卡片通道正在重连');
    this.timer = setTimeout(() => { this.timer = undefined; this.connect(); }, Math.min(15000, 1000 * 2 ** Math.min(this.retry++, 4)));
  }
  private open(endpoint: string, args: Record<string, unknown>): string {
    const streamId = `relay-question-${this.generation}-${++streamSequence}`;
    this.socket!.send(JSON.stringify({ type: 'open', streamId, endpoint, payload: { args } }));
    return streamId;
  }
  private connect(): void {
    if (this.disposed) return;
    this.publish('connecting');
    const generation = ++this.generation;
    let socket: DshWebSocketLike;
    try { socket = this.socket = createDshWebSocket(buildDshWsUrl(this.config.serverUrl, this.config.wsEndpoint)); }
    catch { this.reconnect(); return; }
    this.connectTimer = setTimeout(() => this.reconnect(), 12000);
    socket.onopen = () => { if (generation === this.generation) this.eventStream = this.open('$events', {}); };
    socket.onerror = socket.onclose = () => { if (generation === this.generation) this.reconnect(); };
    socket.onmessage = event => {
      if (generation !== this.generation || this.disposed || typeof event.data !== 'string') return;
      for (const raw of event.data.split('\n')) {
        try {
          const frame = JSON.parse(raw);
          if (!record(frame)) continue;
          if (frame.type === 'error' && frame.streamId === this.eventStream) {
            const message = typeof frame.error === 'string' ? frame.error : frame.error?.message || '云端未提供选择卡片通道';
            clearTimeout(this.connectTimer); this.detach();
            this.publish('unavailable', message);
            return;
          }
          if (frame.streamId === this.eventStream) {
            if (frame.type === 'end') { this.reconnect(); return; }
            if (frame.type === 'item') this.receive(frame.item);
          } else if (frame.streamId === this.controlStream && frame.type === 'item') this.receiveProjection(frame.item);
          else this.receiveClaim(frame);
        } catch { /* Ignore malformed unrelated frames; readiness still has a deadline. */ }
      }
    };
  }
  private receive(item: unknown): void {
    if (!record(item)) return;
    if (item.type === 'ready' && typeof item.clientId === 'string' && item.clientId) {
      this.clientId = item.clientId; this.retry = 0; clearTimeout(this.connectTimer);
      this.publish('ready');
      this.controlStream = this.open('session/control', {});
      return;
    }
    if (item.type === 'cancel' && typeof item.eventId === 'string') {
      for (const q of this.questions.values()) if (q.eventId === item.eventId) this.remove(q.key);
      return;
    }
    if (item.type !== 'waterfall' || typeof item.eventId !== 'string' || !this.clientId) return;
    const questions = item.event === 'user-questions/request' && item.agentId === this.sessionId && record(item.request)
      ? parseHarnessQuestions(item.request.questions) : null;
    if (!questions) { void this.sendOutcome(item.eventId, { kind: 'next' }).catch(() => this.reconnect()); return; }
    if ([...this.questions.values()].some(q => q.eventId === item.eventId)) return;
    const callId = typeof item.request.wait?.callId === 'string' ? item.request.wait.callId : undefined;
    const key = callId ? `${item.agentId}:${callId}` : item.eventId;
    if (this.questions.get(key)?.eventId) {
      void this.sendOutcome(item.eventId, { kind: 'next' }).catch(() => this.reconnect());
      return;
    }
    this.questions.set(key, { key, sessionId: item.agentId, eventId: item.eventId, callId, questions });
    if (item.request.wait?.timed && callId) {
      this.claims.set(key, { stream: this.open('userQuestions/attachWait', { agentId: item.agentId, callId }) });
    }
    this.publish();
  }
  private receiveClaim(frame: Record<string, any>): void {
    for (const [key, claim] of this.claims) {
      if (frame.streamId !== claim.stream) continue;
      const question = this.questions.get(key);
      if (!question) return;
      if (frame.type === 'item' && record(frame.item) && Number.isFinite(frame.item.remainingMs)) {
        const remaining = Math.max(0, frame.item.remainingMs);
        question.deadline = Date.now() + remaining;
        if (!claim.edited) claim.timer = setTimeout(() => {
          if (!question.eventId) return;
          void this.sendOutcome(question.eventId, { kind: 'rejected', error: { name: 'UserQuestionError', code: 'ASK_TIMED_OUT', message: 'ask_user_question timed out before the user answered' } }).then(() => this.remove(key)).catch(() => this.reconnect());
        }, remaining);
        this.publish();
      } else if (frame.type === 'end' || frame.type === 'error') {
        if (question.eventId) void this.sendOutcome(question.eventId, { kind: 'next' }).catch(() => this.reconnect());
        this.remove(key);
      }
      return;
    }
  }
  private receiveProjection(item: unknown): void {
    if (!record(item)) return;
    if (item.type === 'baseline' && record(item.value?.projections)) {
      for (const [id, baseline] of Object.entries(item.value.projections)) if (record(baseline) && record(baseline.values)) this.projections.set(id, baseline.values);
    } else if (item.type === 'projection' && typeof item.sessionId === 'string') {
      const values = this.projections.get(item.sessionId) || {};
      const changes = Array.isArray(item.changes) ? item.changes : [{ key: item.key, val: item.value }];
      for (const change of changes) if (typeof change.key === 'string') values[change.key] = change.val;
      this.projections.set(item.sessionId, values);
    }
    this.reconcileProjection();
  }
  private reconcileProjection(): void {
    const values = this.projections.get(this.sessionId);
    if (!values || !record(values.userQuestions) || !Array.isArray(values.userQuestions.active)) return;
    const queued = new Set<string>();
    for (const message of [...(Array.isArray(values.inbox?.['next-step']) ? values.inbox['next-step'] : []), ...(Array.isArray(values.inbox?.['next-turn']) ? values.inbox['next-turn'] : [])]) {
      if (message?.source?.kind === 'user-question-reply') queued.add(message.source.callId);
    }
    const active = new Set<string>();
    const allKeys = new Set(values.userQuestions.active.filter((row: any) => typeof row.callId === 'string').map((row: any) => `${this.sessionId}:${row.callId}`));
    for (const key of this.answeredCalls) if (key.startsWith(`${this.sessionId}:`) && !allKeys.has(key)) this.answeredCalls.delete(key);
    for (const row of values.userQuestions.active) {
      if (row.state !== 'continued' || typeof row.callId !== 'string' || queued.has(row.callId)) continue;
      const questions = parseHarnessQuestions(row.questions);
      if (!questions || questions.some(q => q.intent?.kind === 'approval')) continue;
      const key = `${this.sessionId}:${row.callId}`;
      if (this.answeredCalls.has(key)) continue;
      active.add(key);
      if (!this.questions.has(key)) this.questions.set(key, { key, sessionId: this.sessionId, callId: row.callId, continued: true, questions });
    }
    for (const [key, question] of this.questions) if (question.continued && !active.has(key)) this.remove(key);
    this.publish();
  }
  private async sendOutcome(eventId: string, outcome: Record<string, unknown>): Promise<void> {
    if (!this.clientId || this.disposed) throw new Error('选择卡片连接已断开，请等待重新连接');
    await callDshHttpUnary(this.config, '$events/result', { clientId: this.clientId, eventId, outcome }, undefined, 10000);
  }
  private remove(key: string): void {
    const claim = this.claims.get(key);
    if (claim) {
      clearTimeout(claim.timer);
      if (this.socket?.readyState === 1) this.socket.send(JSON.stringify({ type: 'cancel', streamId: claim.stream }));
      this.claims.delete(key);
    }
    this.questions.delete(key); this.publish();
  }
}
let streamSequence = 0;

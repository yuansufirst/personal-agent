import assert from 'node:assert/strict';
import test, { beforeEach, afterEach, mock } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { DshQuestionClient, parseHarnessQuestions, validateHarnessAnswers, type QuestionChannelState } from '../src/services/dshQuestions';
import type { ConnectionConfig } from '../src/types/relay';

const originalWindow = globalThis.window;
const originalWebSocket = globalThis.WebSocket;
const question = { id: 'q-1', question: '先做哪项研究？', options: [{ label: '实验', description: '收集数据' }, { label: '建模' }] };
class FakeSocket {
  static OPEN = 1; static CONNECTING = 0;
  static instances: FakeSocket[] = [];
  readyState = 0;
  onopen: any; onmessage: any; onclose: any; onerror: any;
  opens: any[] = []; cancelled: string[] = [];
  constructor(_url: string) { FakeSocket.instances.push(this); queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); }); }
  send(raw: string) {
    const frame = JSON.parse(raw);
    if (frame.type === 'open') {
      this.opens.push(frame);
      if (frame.endpoint === '$events') queueMicrotask(() => this.item(frame.streamId, { type: 'ready', clientId: `client-${FakeSocket.instances.length}`, host: { home: '/root' } }));
    }
    if (frame.type === 'cancel') this.cancelled.push(frame.streamId);
  }
  close() { this.readyState = 3; }
  item(streamId: string, item: any) { this.onmessage?.({ data: JSON.stringify({ type: 'item', streamId, item }) }); }
  event(item: any) { this.item(this.opens.find(f => f.endpoint === '$events').streamId, item); }
  control(item: any) { this.item(this.opens.find(f => f.endpoint === 'session/control').streamId, item); }
  ask(extra: any = {}) { this.event({ type: 'waterfall', event: 'user-questions/request', eventId: 'event-1', agentId: 'session-1', request: { questions: [question] }, ...extra }); }
}
let client: DshQuestionClient;
let state: QuestionChannelState;
let requests: { endpoint: string; args: any }[];
const socket = () => FakeSocket.instances.at(-1)!;
beforeEach(async () => {
  FakeSocket.instances = []; requests = [];
  globalThis.window = { setTimeout, clearTimeout, localStorage: { getItem: () => null, setItem() {} } } as any;
  globalThis.WebSocket = FakeSocket as any;
  mock.method(globalThis, 'fetch', async (url: any, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    requests.push({ endpoint: String(url).split('/api/').at(-1)!, args: body.payload.args });
    return new Response(JSON.stringify({ ok: true, value: body.method === 'userQuestions/answer' ? true : null }));
  });
  client = new DshQuestionClient({ mode: 'dsh-bridge', serverUrl: 'https://questions.example', wsEndpoint: '/api/remote.mux' } as ConnectionConfig, next => { state = next; });
  client.setSession('session-1'); client.start(); await setImmediate();
});
afterEach(() => { client.close(); mock.restoreAll(); globalThis.window = originalWindow; globalThis.WebSocket = originalWebSocket; });

test('opens the real events and control endpoints before accepting questions', async () => {
  assert.equal(state.status, 'ready');
  assert.equal(await client.ready(), true);
  assert.deepEqual(socket().opens.map(f => f.endpoint), ['$events', 'session/control']);
  assert.deepEqual(socket().opens[0].payload, { args: {} });
});
test('a blocking question is displayed without choosing or sending any answer automatically', () => {
  socket().ask();
  assert.equal(state.questions.length, 1);
  assert.equal(state.questions[0].questions[0].options![1].label, '建模');
  assert.equal(requests.length, 0);
});
test('answer returns original ids and labels through events/result, never session/prompt', async () => {
  socket().ask();
  await client.answer('event-1', [{ id: 'q-1', selected: ['建模'] }]);
  assert.deepEqual(requests, [{ endpoint: '$events/result', args: { clientId: 'client-1', eventId: 'event-1', outcome: { kind: 'result', value: { answers: [{ id: 'q-1', selected: ['建模'] }] } } } }]);
  assert.equal(state.questions.length, 0);
});
test('unknown events and another session are delegated without blocking their owner', async () => {
  socket().ask({ event: 'other/request' });
  socket().ask({ eventId: 'other-event', agentId: 'other-session' });
  await setImmediate();
  assert.equal(state.questions.length, 0);
  assert.deepEqual(requests.map(r => r.args.outcome), [{ kind: 'next' }, { kind: 'next' }]);
});
test('replayed event is deduplicated and server cancellation withdraws its card', async () => {
  socket().ask(); socket().ask();
  assert.equal(state.questions.length, 1);
  socket().event({ type: 'cancel', eventId: 'event-1' });
  assert.equal(state.questions.length, 0);
  await assert.rejects(client.answer('event-1', [{ id: 'q-1', selected: ['实验'] }]), /已结束/);
  assert.equal(requests.length, 0);
});
test('rejects mismatched, duplicate and multiple single-select answers before HTTP', async () => {
  socket().ask();
  await assert.rejects(client.answer('event-1', [{ id: 'wrong', selected: ['实验'] }]), /选项已变化/);
  await assert.rejects(client.answer('event-1', [{ id: 'q-1', selected: ['实验', '建模'] }]), /只能选择/);
  assert.equal(requests.length, 0);
  assert.throws(() => validateHarnessAnswers([question, { ...question, id: 'q-2' }], [{ id: 'q-1', selected: ['实验'] }, { id: 'q-1', selected: ['建模'] }]), /完成所有/);
});
test('supports multi-select with custom text and refuses free-form approval', () => {
  validateHarnessAnswers([{ ...question, multiSelect: true }], [{ id: 'q-1', selected: ['实验', '建模'], custom: '并行推进' }]);
  assert.throws(() => validateHarnessAnswers([{ ...question, intent: { kind: 'approval' } }], [{ id: 'q-1', selected: [], custom: 'yes' }]), /审批/);
  assert.equal(parseHarnessQuestions([{ ...question, detail: {} }]), null);
  assert.equal(parseHarnessQuestions([question, question]), null);
});
test('dismissal sends ASK_CANCELLED rather than an approving option', async () => {
  socket().ask(); await client.dismiss('event-1');
  assert.equal(requests[0].args.outcome.kind, 'rejected');
  assert.equal(requests[0].args.outcome.error.code, 'ASK_CANCELLED');
  assert.equal(state.questions.length, 0);
});
test('timed questions claim the business wait and hold it while the human edits', async () => {
  socket().ask({ request: { questions: [question], wait: { callId: 'call-1', timed: true } } });
  const claim = socket().opens.find(f => f.endpoint === 'userQuestions/attachWait');
  assert.deepEqual(claim.payload.args, { agentId: 'session-1', callId: 'call-1' });
  client.hold('session-1:call-1');
  socket().item(claim.streamId, { remainingMs: 1 });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(requests.length, 0);
  await client.answer('session-1:call-1', [{ id: 'q-1', selected: ['实验'] }]);
  assert.ok(socket().cancelled.includes(claim.streamId));
});
test('unattended timed question times out without inventing a user answer', async () => {
  socket().ask({ request: { questions: [question], wait: { callId: 'call-1', timed: true } } });
  const claim = socket().opens.find(f => f.endpoint === 'userQuestions/attachWait');
  socket().item(claim.streamId, { remainingMs: 1 });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(requests[0].args.outcome.error.code, 'ASK_TIMED_OUT');
  assert.equal(state.questions.length, 0);
});
test('continued question restores from projections and uses the dedicated answer RPC', async () => {
  socket().control({ type: 'baseline', value: { projections: { 'session-1': { asOfSeq: 9, values: { userQuestions: { active: [{ callId: 'late-call', state: 'continued', questions: [question] }] } } } } } });
  assert.equal(state.questions[0].continued, true);
  await client.answer('session-1:late-call', [{ id: 'q-1', selected: [], custom: '先查文献' }]);
  assert.equal(requests[0].endpoint, 'userQuestions/answer');
  assert.deepEqual(requests[0].args, { agentId: 'session-1', callId: 'late-call', answer: { answers: [{ id: 'q-1', selected: [], custom: '先查文献' }] } });
  socket().control({ type: 'projection', sessionId: 'session-1', changes: [{ key: 'unrelated', val: true }] });
  assert.equal(state.questions.length, 0, 'stale projection must not revive an acknowledged answer');
});
test('queued late answers and settled projections remove stale editable cards', () => {
  socket().control({ type: 'baseline', value: { projections: { 'session-1': { values: { userQuestions: { active: [{ callId: 'late-call', state: 'continued', questions: [question] }] } } } } } });
  assert.equal(state.questions.length, 1);
  socket().control({ type: 'projection', sessionId: 'session-1', seq: 10, changes: [{ key: 'inbox', val: { 'next-turn': [{ source: { kind: 'user-question-reply', callId: 'late-call' } }] } }] });
  assert.equal(state.questions.length, 0);
});
test('switching session resets event generation so previously delegated questions can replay', async () => {
  const oldSocket = socket(); const oldCallback = oldSocket.onmessage;
  client.setSession('session-2'); await setImmediate();
  assert.equal(FakeSocket.instances.length, 2);
  oldCallback({ data: JSON.stringify({ type: 'item', streamId: oldSocket.opens[0].streamId, item: { type: 'waterfall', event: 'user-questions/request', eventId: 'stale', agentId: 'session-1', request: { questions: [question] } } }) });
  assert.equal(state.questions.length, 0);
  socket().ask({ agentId: 'session-2' });
  assert.equal(state.questions[0].sessionId, 'session-2');
});
test('unsupported event endpoint reports unavailable instead of pretending questions work', () => {
  const streamId = socket().opens[0].streamId;
  socket().onmessage({ data: JSON.stringify({ type: 'error', streamId, error: { message: 'unknown endpoint $events' } }) });
  assert.equal(state.status, 'unavailable');
  assert.equal(state.questions.length, 0);
});
test('failed result submission withdraws stale UI and waits for a new generation', async () => {
  socket().ask();
  mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ ok: false, error: { message: 'lost delivery' } }), { status: 500 }));
  await assert.rejects(client.answer('event-1', [{ id: 'q-1', selected: ['实验'] }]), /lost delivery/);
  assert.equal(state.status, 'disconnected');
  assert.equal(state.questions.length, 0);
});

test('a dropped socket reconnects and accepts the replay under a fresh client id', async () => {
  socket().ask();
  socket().onclose({});
  assert.equal(state.status, 'disconnected');
  assert.equal(state.questions.length, 0);
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(FakeSocket.instances.length, 2);
  assert.equal(state.status, 'ready');
  socket().ask({ eventId: 'replayed-event' });
  await client.answer('replayed-event', [{ id: 'q-1', selected: ['实验'] }]);
  assert.equal(requests[0].args.clientId, 'client-2');
});

test('a late old-generation failure cannot clear the reconnected question', async () => {
  let rejectOld!: (error: Error) => void;
  mock.method(globalThis, 'fetch', async () => new Promise<Response>((_resolve, reject) => { rejectOld = reject; }));
  socket().ask({ request: { questions: [question], wait: { callId: 'same-call' } } });
  const oldSubmission = client.answer('session-1:same-call', [{ id: 'q-1', selected: ['实验'] }]);
  await setImmediate();
  client.refresh(); await setImmediate();
  socket().ask({ eventId: 'new-event', request: { questions: [question], wait: { callId: 'same-call' } } });
  rejectOld(new Error('old request lost'));
  await assert.rejects(oldSubmission, /old request lost/);
  assert.equal(state.status, 'ready');
  assert.equal(state.questions[0].eventId, 'new-event');
});

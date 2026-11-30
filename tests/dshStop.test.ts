import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test, { afterEach, beforeEach, mock } from 'node:test';
import { cancelDshSession, streamDshMuxReply } from '../src/services/dshMuxClient';
import type { ConnectionConfig } from '../src/types/relay';

const originalWindow = globalThis.window;
const originalWebSocket = globalThis.WebSocket;
let requests: { url: string; body: any; signal?: AbortSignal | null }[] = [];
let config: ConnectionConfig;

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  static autoOpen = true;
  readyState = 0;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onerror?: () => void;
  onclose?: () => void;
  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
    if (FakeWebSocket.autoOpen) queueMicrotask(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.onopen?.();
    });
  }
  send(raw: string) {
    const frame = JSON.parse(raw);
    if (frame.type === 'open') queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({
      type: 'item', streamId: frame.streamId, item: { type: 'snapshot', records: [] },
    }) }));
  }
  close() { this.readyState = 3; }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};
const until = async (condition: () => boolean) => {
  for (let i = 0; i < 100; i++) {
    if (condition()) return;
    await setImmediate();
  }
  assert.fail('Expected transport activity did not occur');
};
const callsTo = (endpoint: string) => requests.filter((r) => r.url.endsWith('/' + endpoint));
function fetchWith(handler: (url: string) => Response | Promise<Response>) {
  mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    requests.push({ url: String(input), body: JSON.parse(String(init.body)), signal: init.signal });
    return handler(String(input));
  });
}
function start() {
  const controller = new AbortController();
  let stop!: () => Promise<void>;
  let finished = false;
  const completion = streamDshMuxReply('请分析这篇论文', config, () => {}, controller.signal, {
    onStopReady: (callback) => { stop = callback; },
  }).then(
    () => { finished = true; return null; },
    (error: Error) => { finished = true; return error; },
  );
  return { controller, stop, completion, finished: () => finished };
}

beforeEach(() => {
  Object.assign(globalThis, { window: globalThis, WebSocket: FakeWebSocket });
  requests = [];
  FakeWebSocket.instances = [];
  FakeWebSocket.autoOpen = true;
  config = {
    mode: 'dsh-bridge', serverUrl: `https://${crypto.randomUUID()}.example.com`,
    wsEndpoint: '/api/remote.mux', token: '', model: '', workspace: '',
    sessionId: 'session-active', ntfyUrl: '', ntfyTopic: '',
  };
});
afterEach(() => {
  mock.restoreAll();
  Object.assign(globalThis, { window: originalWindow, WebSocket: originalWebSocket });
});

test('cloud Stop sends a session/cancel command and requires an accepted receipt', async () => {
  fetchWith(() => json({ type: 'server-response', payload: { value: { accepted: true } } }));
  await cancelDshSession(config, '  session-target  ');
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /\/api\/session\/cancel$/);
  assert.equal(requests[0].body.method, 'session/cancel');
  assert.deepEqual(requests[0].body.payload.args, { request: { sessionId: 'session-target' } });
  assert.equal(requests[0].signal?.aborted, false);
});

test('cloud Stop supports the alternate /api/remote route', async () => {
  fetchWith((url) => url.includes('/api/remote/') ? json({ accepted: true }) : json({}, 404));
  await cancelDshSession(config, 'session-active');
  assert.equal(requests.length, 2);
  assert.match(requests[1].url, /\/api\/remote\/session\/cancel$/);
});

test('cloud Stop accepts the nested gateway receipt envelope', async () => {
  fetchWith(() => json({ result: { ok: true, value: { accepted: true } } }));
  await cancelDshSession(config, 'session-active');
  assert.equal(requests.length, 1);
});

test('missing session IDs and unconfirmed or rejected Stop responses fail visibly', async () => {
  fetchWith(() => json({ accepted: false }));
  await assert.rejects(cancelDshSession(config, ''), /会话 ID/);
  assert.equal(requests.length, 0);
  await assert.rejects(cancelDshSession(config, 'session-active'), /未确认/);
  mock.restoreAll();
  fetchWith(() => json({ error: { message: 'permission denied' } }, 403));
  await assert.rejects(cancelDshSession(config, 'session-active'), /permission denied/);
});

test('explicit Stop cancels a submitted cloud turn and then closes its subscription', async () => {
  fetchWith(() => json({ accepted: true }));
  const turn = start();
  try {
    await until(() => callsTo('session/prompt').length === 1);
    await turn.stop();
    assert.equal(callsTo('session/cancel').length, 1);
    assert.equal(callsTo('session/cancel')[0].body.payload.args.request.sessionId, 'session-active');
    assert.equal((await turn.completion)?.name, 'AbortError');
    assert.equal(FakeWebSocket.instances[0].readyState, FakeWebSocket.CLOSED);
  } finally { turn.controller.abort(); }
});

test('Stop during prompt admission waits for acceptance before sending cancellation', async () => {
  const admission = deferred<Response>();
  fetchWith((url) => url.endsWith('/session/prompt') ? admission.promise : json({ accepted: true }));
  const turn = start();
  try {
    await until(() => callsTo('session/prompt').length === 1);
    const stopping = turn.stop();
    assert.equal(turn.stop(), stopping, 'Repeated clicks must share one Stop request');
    await setImmediate();
    assert.equal(callsTo('session/cancel').length, 0);
    assert.equal(turn.controller.signal.aborted, false);
    admission.resolve(json({ accepted: true }));
    await stopping;
    assert.equal(callsTo('session/cancel').length, 1);
    assert.equal((await turn.completion)?.name, 'AbortError');
  } finally { admission.resolve(json({ accepted: true })); turn.controller.abort(); }
});

test('Stop before prompt submission prevents a later socket from starting cloud work', async () => {
  FakeWebSocket.autoOpen = false;
  fetchWith(() => json({ accepted: true }));
  const turn = start();
  await turn.stop();
  assert.equal((await turn.completion)?.name, 'AbortError');
  FakeWebSocket.instances[0]?.onopen?.();
  await setImmediate();
  assert.equal(callsTo('session/prompt').length, 0);
  assert.equal(callsTo('session/cancel').length, 0);
});

test('failed cloud cancellation leaves the reply connected and can be retried', async () => {
  let cancelAttempts = 0;
  fetchWith((url) => json({ accepted: url.endsWith('/session/cancel') ? ++cancelAttempts > 1 : true }));
  const turn = start();
  try {
    await until(() => callsTo('session/prompt').length === 1);
    await assert.rejects(turn.stop(), /未确认/);
    assert.equal(turn.finished(), false);
    assert.equal(FakeWebSocket.instances[0].readyState, FakeWebSocket.OPEN);
    await turn.stop();
    assert.equal(cancelAttempts, 2);
    assert.equal((await turn.completion)?.name, 'AbortError');
  } finally { turn.controller.abort(); }
});

test('disconnecting a subscription does not implicitly stop cloud work', async () => {
  fetchWith(() => json({ accepted: true }));
  const turn = start();
  await until(() => callsTo('session/prompt').length === 1);
  turn.controller.abort();
  assert.equal((await turn.completion)?.name, 'AbortError');
  assert.equal(callsTo('session/cancel').length, 0);
});

test('newly created sessions are cancelled using their resolved remote ID', async () => {
  config.sessionId = '';
  fetchWith((url) => json(url.endsWith('/session/create') ? { sessionId: 'created-session' } : { accepted: true }));
  const turn = start();
  try {
    await until(() => callsTo('session/prompt').length === 1);
    await turn.stop();
    assert.equal(callsTo('session/cancel')[0].body.payload.args.request.sessionId, 'created-session');
    assert.equal((await turn.completion)?.name, 'AbortError');
  } finally { turn.controller.abort(); }
});

test('stopping during session creation prevents its late response from submitting a prompt', async () => {
  const creation = deferred<Response>();
  config.sessionId = '';
  fetchWith(() => creation.promise);
  const turn = start();
  await until(() => callsTo('session/create').length === 1);
  await turn.stop();
  creation.resolve(json({ sessionId: 'created-too-late' }));
  await setImmediate();
  assert.equal((await turn.completion)?.name, 'AbortError');
  assert.equal(FakeWebSocket.instances.length, 0);
  assert.equal(callsTo('session/prompt').length, 0);
});

test('an already aborted request cannot create or submit a cloud turn', async () => {
  fetchWith(() => json({ accepted: true }));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(streamDshMuxReply('不用发送', config, () => {}, controller.signal), { name: 'AbortError' });
  assert.equal(requests.length, 0);
  assert.equal(FakeWebSocket.instances.length, 0);
});

import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { DeliveryReceiptQueue, ReplyCompletionTracker, type DeliveryAck } from '../src/services/deliveryReceipts';
import {
  extractMessagesFromFollowRecords, followDshSessionLive, loadDshSessionHistory, mergeHistoryLists, sendDshDeliveryAck, streamDshMuxReply,
} from '../src/services/dshMuxClient';
import type { AgentReplyChunk } from '../src/services/agentClient';
import type { ChatMessage, ConnectionConfig } from '../src/types/relay';

const server = 'https://relay.example.com';
const event = (type: string, seq: number, turn: number, extra = {}) => ({ type, seq, data: { turn, ...extra } });
const start = (turn = 2) => event('turn/start', 9, turn);
const reply = (seq = 10, turn = 2, text = '简报已完成') => event('assistant/message', seq, turn,
  { message: { role: 'assistant', content: [{ type: 'text', text }] } });
const end = (kind = 'completed', seq = 11, turn = 2) => event('turn/end', seq, turn, { reason: { kind } });
const snapshot = (...events: unknown[]) => ({ type: 'snapshot', records: events.map((event) => ({ event })) });
const config: ConnectionConfig = {
  mode: 'dsh-bridge', serverUrl: server, sessionId: 'session-test', wsEndpoint: '/api/remote.mux',
  token: '', workspace: '', model: '', ntfyUrl: '', ntfyTopic: '',
};
const makeMessage = (): ChatMessage => extractMessagesFromFollowRecords(
  snapshot(start(), reply(), end()), server, 'session-test'
)[0];
class MemoryStorage {
  values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  ledger() { return JSON.parse([...this.values.values()][0]); }
}

test('a receipt requires the committed final message and its successful turn/end', () => {
  const tracker = new ReplyCompletionTracker(server + '/', 'session-test');
  assert.deepEqual(tracker.observe({ event: start() }), []);
  assert.deepEqual(tracker.observe({ event: reply() }), []);
  assert.deepEqual(tracker.observe({ type: 'assistant-stream', frame: { type: 'end' } }), []);
  assert.deepEqual(tracker.observe({ event: end() }), [{
    serverUrl: server, sessionId: 'session-test', turnId: 2, messageSeq: 10, turnEndSeq: 11,
  }]);
  assert.deepEqual(tracker.observe({ event: end() }), []);
});

test('snapshot replay and live events produce the same identity for the last step', () => {
  const records = [start(), reply(10), reply(12), end('completed', 14)];
  const snapshotTargets = new ReplyCompletionTracker(server, 'session-test').observe({ value: snapshot(...records) });
  const tracker = new ReplyCompletionTracker(server, 'session-test');
  const liveTargets = records.flatMap((entry) => tracker.observe({ event: entry }));
  assert.deepEqual(snapshotTargets, liveTargets);
  assert.equal(snapshotTargets[0].messageSeq, 12);
});

test('aborted, interrupted, failed, blocked and truncated turns never generate receipts', () => {
  for (const reason of ['aborted', 'interrupted', 'error', 'blocked', 'max-tokens']) {
    assert.deepEqual(new ReplyCompletionTracker(server, 's').observe(snapshot(start(), reply(), end(reason))), []);
  }
  assert.deepEqual(new ReplyCompletionTracker(server, 's').observe(snapshot(start(), reply(), event('turn/end', 11, 2))), []);
});

test('mismatched turns, missing sequences and empty final answers are not acknowledged', () => {
  for (const events of [
    [start(), reply(), end('completed', 11, 3)],
    [start(), reply(), end('completed', 8)],
    [start(), { type: 'assistant/message', data: reply().data }, end()],
    [start(), reply(), reply(12, 2, ''), end('completed', 14)],
    [start(), reply(), start(3), end('completed', 11, 2)],
  ]) assert.deepEqual(new ReplyCompletionTracker(server, 's').observe(snapshot(...events)), []);
});

test('history messages carry completion evidence only when the full turn was received', () => {
  const complete = makeMessage();
  assert.equal(complete.replyReceipt?.messageSeq, complete.seq);
  assert.equal(complete.replyReceipt?.sessionId, 'session-test');
  const partial = extractMessagesFromFollowRecords(snapshot(start(), reply()), server, 'session-test');
  assert.equal(partial[0].replyReceipt, undefined);
});

test('confirmed final history replaces a longer partial bubble before it is acknowledged', () => {
  const complete = makeMessage();
  const partial = { ...complete, content: '重复的增量文字，比最终回复更长，必须被完整最终消息覆盖',
    streaming: true, replyReceipt: undefined };
  const merged = mergeHistoryLists([partial], [complete], true);
  assert.equal(merged[0].content, complete.content);
  assert.deepEqual(merged[0].replyReceipt, complete.replyReceipt);
});

test('outbox persists before sending and deduplicates repeated replay after success', async (t) => {
  const storage = new MemoryStorage();
  const sent: DeliveryAck[] = [];
  const queue = new DeliveryReceiptQueue(server, storage, async (ack) => {
    assert.equal(storage.ledger().pending[0].receiptId, ack.receiptId);
    sent.push(ack);
  });
  t.after(() => queue.dispose());
  queue.enqueue([makeMessage(), makeMessage()]);
  await queue.flush();
  queue.enqueue([makeMessage()]);
  await queue.flush();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].status, 'received');
  assert.equal(sent[0].client, 'relay-app');
  assert.equal(storage.ledger().pending.length, 0);
  assert.equal(storage.ledger().sent.length, 1);
});

test('a failed receipt survives restart with its original receive time and identity', async (t) => {
  const storage = new MemoryStorage();
  const failed: DeliveryAck[] = [];
  const queue = new DeliveryReceiptQueue(server, storage, async (ack) => {
    failed.push(ack); throw new Error('offline');
  }, () => 1000);
  queue.enqueue([makeMessage()]);
  await queue.flush();
  queue.enqueue([makeMessage()]);
  await queue.flush();
  assert.equal(failed.length, 1, 'Backoff must prevent repeated sends on every render');
  queue.dispose();
  const sent: DeliveryAck[] = [];
  const restored = new DeliveryReceiptQueue(server, storage, async (ack) => { sent.push(ack); }, () => 2000);
  t.after(() => restored.dispose());
  await restored.flush(true);
  assert.deepEqual(sent, failed);
  assert.equal(storage.ledger().pending.length, 0);
});

test('only complete assistant messages from the matching server are eligible', async (t) => {
  const sent: DeliveryAck[] = [];
  const message = makeMessage();
  const queue = new DeliveryReceiptQueue(server, new MemoryStorage(), async (ack) => { sent.push(ack); });
  t.after(() => queue.dispose());
  queue.enqueue([
    { ...message, streaming: true }, { ...message, role: 'user' },
    { ...message, replyReceipt: undefined }, { ...message, seq: 99 },
    { ...message, turnId: 99 }, { ...message, content: '' },
    { ...message, replyReceipt: { ...message.replyReceipt!, serverUrl: 'https://other.example.com' } },
  ]);
  await queue.flush();
  assert.equal(sent.length, 0);
});

test('identical reply text in different turns gets distinct receipts', async (t) => {
  const sent: DeliveryAck[] = [];
  const first = makeMessage();
  const second = extractMessagesFromFollowRecords(snapshot(start(3), reply(20, 3), end('completed', 21, 3)), server, 'session-test')[0];
  const queue = new DeliveryReceiptQueue(server, new MemoryStorage(), async (ack) => { sent.push(ack); });
  t.after(() => queue.dispose());
  queue.enqueue([first, second]);
  await queue.flush();
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0].receiptId, sent[1].receiptId);
});

test('a rejected old receipt cannot block a newly received reply during backoff', async (t) => {
  const storage = new MemoryStorage();
  const sent: number[] = [];
  const queue = new DeliveryReceiptQueue(server, storage, async ack => {
    if (ack.turnId === 2) throw new Error('HTTP 409 stale receipt');
    sent.push(ack.turnId);
  }, () => 1000);
  t.after(() => queue.dispose());
  queue.enqueue([makeMessage()]);
  await queue.flush();
  const latest = extractMessagesFromFollowRecords(snapshot(start(136), reply(2514,136), end('completed',2516,136)), server,'session-test')[0];
  queue.enqueue([latest]);
  await queue.flush();
  assert.deepEqual(sent,[136]);
  assert.deepEqual(storage.ledger().pending.map((ack: DeliveryAck) => ack.turnId),[2]);
});

test('a slow old receipt does not hold a new acknowledgement behind its HTTP timeout', async (t) => {
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  const sent: number[] = [];
  const queue = new DeliveryReceiptQueue(server,new MemoryStorage(),async ack => {
    if (ack.turnId===2) await slow;
    sent.push(ack.turnId);
  });
  t.after(() => { release(); queue.dispose(); });
  const latest = extractMessagesFromFollowRecords(snapshot(start(136),reply(2514,136),end('completed',2516,136)),server,'session-test')[0];
  queue.enqueue([makeMessage(),latest]);
  await setImmediate();
  assert.deepEqual(sent,[136]);
  release(); await queue.flush();
});

test('legacy backoff migrates per receipt without delaying a fresh turn after restart', async (t) => {
  const storage = new MemoryStorage();
  const ack: DeliveryAck = { version:1,receiptId:'relay-ack-v1/session-test/10/11',sessionId:'session-test',turnId:2,
    messageSeq:10,turnEndSeq:11,status:'received',receivedAt:new Date(1000).toISOString(),client:'relay-app' };
  storage.setItem(`relay_delivery_acks_v1:${encodeURIComponent(server)}`,JSON.stringify({pending:[ack],sent:[],failures:6,retryAt:300000}));
  const sent: number[] = [];
  const queue = new DeliveryReceiptQueue(server,storage,async ack => {sent.push(ack.turnId);},()=>2000);
  t.after(()=>queue.dispose());
  queue.enqueue([extractMessagesFromFollowRecords(snapshot(start(136),reply(2514,136),end('completed',2516,136)),server,'session-test')[0]]);
  await queue.flush();
  assert.deepEqual(sent,[136]);
  assert.equal(queue.getStatus().pendingCount,1);
  assert.equal(queue.getStatus().lastConfirmed?.turnId,136);
});

test('HTTP history recovery retains final sequence evidence for the receipt outbox', async (t) => {
  const originalWindow=globalThis.window, originalWebSocket=globalThis.WebSocket;
  class OfflineSocket { constructor() {throw new Error('websocket unavailable');} }
  Object.assign(globalThis,{window:globalThis,WebSocket:OfflineSocket});
  t.after(()=>{mock.restoreAll();Object.assign(globalThis,{window:originalWindow,WebSocket:originalWebSocket});});
  mock.method(globalThis,'fetch',async()=>new Response(JSON.stringify({result:{ok:true,value:snapshot(start(136),reply(2514,136),end('completed',2516,136))}})));
  const history=await loadDshSessionHistory(config,'session-test');
  assert.equal(history[0].replyReceipt?.messageSeq,2514);
  assert.equal(history[0].replyReceipt?.turnEndSeq,2516);
  const sent:DeliveryAck[]=[];
  const queue=new DeliveryReceiptQueue(server,new MemoryStorage(),async ack=>{sent.push(ack);});
  t.after(()=>queue.dispose());queue.enqueue(history);await queue.flush();
  assert.equal(sent[0].turnId,136);
});

test('session/ack uses the agreed envelope and requires the matching receipt ID', async (t) => {
  const originalWindow = globalThis.window;
  Object.assign(globalThis, { window: globalThis });
  t.after(() => { mock.restoreAll(); Object.assign(globalThis, { window: originalWindow }); });
  let request: any;
  let correctReceipt = true;
  mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.match(url, /\/api\/session\/ack$/);
    request = JSON.parse(String(init.body));
    return new Response(JSON.stringify({ result: { ok: true, value: { accepted: true,
      receiptId: correctReceipt ? request.payload.args.request.receiptId : 'wrong-reply' } } }));
  });
  const queue = new DeliveryReceiptQueue(server, new MemoryStorage(), (ack) => sendDshDeliveryAck(config, ack));
  t.after(() => queue.dispose());
  queue.enqueue([makeMessage()]);
  await queue.flush();
  assert.equal(request.method, 'session/ack');
  assert.equal(request.payload.args.request.messageSeq, 10);
  assert.equal(request.payload.args.request.turnEndSeq, 11);
  correctReceipt = false;
  await assert.rejects(sendDshDeliveryAck(config, request.payload.args.request), /未确认/);
});

async function withTransport(t: any) {
  const originalWindow = globalThis.window;
  const originalWebSocket = globalThis.WebSocket;
  const sockets: any[] = [];
  class Socket {
    static CONNECTING = 0; static OPEN = 1;
    readyState = 0;
    streamId = '';
    onopen?: () => void;
    onmessage?: (message: { data: string }) => void;
    onclose?: () => void;
    constructor() { sockets.push(this); queueMicrotask(() => { this.readyState = 1; this.onopen?.(); }); }
    send(raw: string) { const frame = JSON.parse(raw); if (frame.type === 'open') this.streamId = frame.streamId; }
    emit(item: unknown) { this.onmessage?.({ data: JSON.stringify({ type: 'item', streamId: this.streamId, item }) }); }
    close() { this.readyState = 3; }
  }
  Object.assign(globalThis, { window: globalThis, WebSocket: Socket });
  let prompted = false;
  mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/session/prompt')) prompted = true;
    return new Response(JSON.stringify({ accepted: true }));
  });
  t.after(() => { mock.restoreAll(); Object.assign(globalThis, { window: originalWindow, WebSocket: originalWebSocket }); });
  const ready = async (needsPrompt = false) => {
    for (let i = 0; i < 100; i++) {
      if (sockets[0]?.streamId && (!needsPrompt || prompted)) { await setImmediate(); return sockets[0]; }
      await setImmediate();
    }
    assert.fail('Transport did not open');
  };
  return { ready };
}

test('live reply emits completion evidence only at the successful end', async (t) => {
  const transport = await withTransport(t);
  const chunks: AgentReplyChunk[] = [];
  const controller = new AbortController();
  t.after(() => controller.abort());
  const done = streamDshMuxReply('简报', config, (chunk) => chunks.push(chunk), controller.signal);
  const socket = await transport.ready(true);
  socket.emit({ event: start() });
  socket.emit({ event: reply() });
  assert.ok(chunks.every((chunk) => !chunk.replyReceipt));
  socket.emit({ event: end() });
  await done;
  assert.equal(chunks.at(-1)?.replyReceipt?.messageSeq, 10);
  assert.equal(chunks.at(-1)?.done, true);
  assert.equal(chunks.at(-1)?.text, '简报已完成');
});

test('restored live subscription acknowledges the full completed snapshot', async (t) => {
  const transport = await withTransport(t);
  const updates: any[] = [];
  const controller = new AbortController();
  t.after(() => controller.abort());
  const done = followDshSessionLive(config, 'session-test', (update) => updates.push(update), controller.signal);
  const socket = await transport.ready();
  socket.emit(snapshot(start(), reply(), end()));
  await done;
  assert.equal(updates.at(-1)?.replyReceipt?.messageSeq, 10);
  assert.equal(updates.at(-1)?.liveText, '简报已完成');
});

test('a disconnected partial reply never supplies completion evidence', async (t) => {
  const transport = await withTransport(t);
  const updates: any[] = [];
  const controller = new AbortController();
  t.after(() => controller.abort());
  const done = followDshSessionLive(config, 'session-test', (update) => updates.push(update), controller.signal);
  const socket = await transport.ready();
  socket.emit({ type: 'assistant-stream', frame: { type: 'start', turn: 2 } });
  socket.emit({ type: 'assistant-stream', frame: { type: 'chunk', chunk: { type: 'text-delta', text: '只收到一半' } } });
  socket.onclose();
  await done;
  assert.ok(updates.length > 0);
  assert.ok(updates.every((update) => !update.replyReceipt));
});

test('restored streaming replaces longer deltas with the shorter committed final answer', async (t) => {
  const transport = await withTransport(t);
  const updates: any[] = [];
  const controller = new AbortController();
  t.after(() => controller.abort());
  const done = followDshSessionLive(config, 'session-test', (update) => updates.push(update), controller.signal);
  const socket = await transport.ready();
  socket.emit({ type: 'assistant-stream', frame: { type: 'start', turn: 2 } });
  socket.emit({ type: 'assistant-stream', frame: { type: 'chunk', chunk: { type: 'text-delta', text: '较长的重复或尚未完成的增量内容' } } });
  socket.emit({ event: reply() });
  socket.emit({ event: end() });
  await done;
  assert.equal(updates.at(-1)?.liveText, '简报已完成');
  assert.equal(updates.at(-1)?.replyReceipt?.messageSeq, 10);
});

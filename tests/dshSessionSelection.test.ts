import assert from 'node:assert/strict';
import test, { beforeEach, afterEach, mock } from 'node:test';
import { loadDshSessionHistory } from '../src/services/dshMuxClient';
import type { ConnectionConfig } from '../src/types/relay';
const originalWindow = globalThis.window;
const originalSocket = globalThis.WebSocket;
let valid = true;
let httpCalls = 0;
class HistorySocket {
  static OPEN = 1; static CONNECTING = 0;
  readyState = 0; onopen: any; onmessage: any; onerror: any; onclose: any;
  constructor(_url: string) { queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); }); }
  send(raw: string) {
    const frame = JSON.parse(raw);
    if (frame.type !== 'open') return;
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(valid
      ? { type: 'item', streamId: frame.streamId, item: { type: 'snapshot', header: { id: 'valid-empty-session' }, cursor: 0, records: [] } }
      : { type: 'error', streamId: frame.streamId, error: { message: 'session not found' } }) }));
  }
  close() { this.readyState = 3; }
}
const config = { mode: 'dsh-bridge', serverUrl: 'https://session-selection.example', wsEndpoint: '/api/remote.mux' } as ConnectionConfig;
beforeEach(() => {
  valid = true; httpCalls = 0;
  globalThis.window = { setTimeout, clearTimeout } as any;
  globalThis.WebSocket = HistorySocket as any;
  mock.method(globalThis, 'fetch', async () => { httpCalls += 1; return new Response('{}', { status: 404 }); });
});
afterEach(() => { mock.restoreAll(); globalThis.window = originalWindow; globalThis.WebSocket = originalSocket; });
test('a verified empty session can be selected without falling through to unsupported history routes', async () => {
  assert.deepEqual(await loadDshSessionHistory(config, 'valid-empty-session', true), []);
  assert.equal(httpCalls, 0);
});
test('explicit session selection rejects an unverified id instead of creating an empty-looking conversation', async () => {
  valid = false;
  await assert.rejects(loadDshSessionHistory(config, 'nonexistent-session', true), /当前会话保持不变/);
});
test('passive history recovery preserves the existing empty fallback for older hosts', async () => {
  valid = false;
  assert.deepEqual(await loadDshSessionHistory(config, 'unavailable-session'), []);
});

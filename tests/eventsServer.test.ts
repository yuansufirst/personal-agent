import assert from 'node:assert/strict';
import test, { beforeEach, afterEach } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createEventsApi, validatePerceptionEvent } from '../server/events-api.mjs';

let directory: string;
let api: any;
let server: any;
let base: string;
let allow: boolean;

const makeEvent = (suffix = 'a', overrides: Record<string, any> = {}) => {
  const now = Date.now();
  return {
    event_id: 'evt_' + suffix.repeat(64),
    source: 'android',
    device_id: 'phone_0123456789abcdef',
    event_type: 'notification',
    timestamp: new Date(now - 2000).toISOString(),
    occurred_at: now - 2000,
    captured_at: now - 1800,
    enqueued_at: now - 1700,
    payload: {
      package_name: 'com.tencent.mm',
      app: '微信',
      title: '课题组群',
      content: '明天下午三点开组会',
    },
    ...overrides,
  };
};

const ingest = (body: any) =>
  fetch(base + '/api/events/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'relay-events-test-'));
  allow = true;
  api = await createEventsApi({ directory, authorize: async () => allow });
  server = createServer((request, response) => {
    void api.handler(request, response).then((handled: boolean) => {
      if (!handled) {
        response.writeHead(404);
        response.end();
      }
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
  await api.close();
  server.closeAllConnections();
  await new Promise<void>(r => server.close(r));
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep + 'relay-events-test-'));
  await rm(directory, { recursive: true, force: true });
});

test('batch ingestion persists events atomically and returns matching receipts with received_at', async () => {
  const e1 = makeEvent('a');
  const e2 = makeEvent('b', {
    payload: {
      package_name: 'com.alibaba.android.rimet',
      app: '钉钉',
      title: '日程提醒',
      content: '论文投稿截止提醒',
    },
  });
  const res = await ingest({ schemaVersion: 1, events: [e1, e2] });
  const body = (await res.json()) as any;
  assert.equal(res.status, 202);
  assert.equal(body.ok, true);
  assert.equal(body.acceptedCount, 2);
  assert.equal(body.duplicateCount, 0);
  assert.equal(body.results.length, 2);
  assert.equal(body.results[0].event_id, e1.event_id);
  assert.equal(body.results[0].receipt_id, e1.event_id);
  assert.ok(body.results[0].received_at >= e1.enqueued_at);

  const stored = JSON.parse(await readFile(join(directory, `${e1.event_id}.json`), 'utf8'));
  assert.equal(stored.event.payload.title, '课题组群');
  assert.ok(stored.received_at >= e1.enqueued_at);
});

test('concurrent retries are idempotent and conflicting payloads are rejected without overwriting', async () => {
  const item = makeEvent('c');
  const responses = await Promise.all(
    Array.from({ length: 4 }, () => ingest({ schemaVersion: 1, event: item })),
  );
  assert.ok(responses.every(r => [200, 202].includes(r.status)));
  assert.equal((await readdir(directory)).length, 1);

  const retry = await ingest({ schemaVersion: 1, event: item });
  const retryBody = (await retry.json()) as any;
  assert.equal(retry.status, 200);
  assert.equal(retryBody.duplicateCount, 1);
  assert.equal(retryBody.results[0].duplicate, true);
  assert.equal(retryBody.results[0].receipt_id, item.event_id);

  const conflict = await ingest({
    schemaVersion: 1,
    event: { ...item, payload: { ...item.payload, content: '篡改后的内容' } },
  });
  const conflictBody = (await conflict.json()) as any;
  assert.equal(conflict.status, 409);
  assert.equal(conflictBody.results[0].conflict, true);

  const stored = JSON.parse(await readFile(join(directory, `${item.event_id}.json`), 'utf8'));
  assert.equal(stored.event.payload.content, '明天下午三点开组会');
});

test('authentication is enforced on ingest, recent, and stats endpoints', async () => {
  allow = false;
  assert.equal((await ingest({ schemaVersion: 1, event: makeEvent('d') })).status, 403);
  assert.equal((await fetch(base + '/api/events/recent')).status, 403);
  assert.equal((await fetch(base + '/api/events/stats')).status, 403);
  assert.deepEqual(await readdir(directory), []);
  await assert.rejects(createEventsApi({ directory } as any), /authorize/);
});

test('schema validation rejects malformed or unsafe ids and strips unrecognized fields', async () => {
  assert.throws(() => validatePerceptionEvent({ ...makeEvent('e'), event_id: '../etc/passwd' }), /event_id/);
  assert.throws(() => validatePerceptionEvent({ ...makeEvent('e'), event_type: 'shell_exec' }), /event_type/);

  const noisy = {
    ...makeEvent('e'),
    sessionId: 'chat-session-1',
    rawSecret: 'should-be-stripped',
    payload: {
      package_name: 'com.tencent.mm',
      app: '微信',
      title: '提醒',
      content: '今晚提交周报',
      extraUnsafe: 'drop-me',
    },
  };
  const res = await ingest({ schemaVersion: 1, event: noisy });
  assert.equal(res.status, 202);
  const stored = JSON.parse(await readFile(join(directory, `${noisy.event_id}.json`), 'utf8'));
  assert.equal('sessionId' in stored.event, false);
  assert.equal('rawSecret' in stored.event, false);
  assert.equal('extraUnsafe' in stored.event.payload, false);
});

test('persisted events, deduplication, recent query, and reliability stats survive server restart', async () => {
  const e1 = makeEvent('f');
  const e2 = makeEvent('1', {
    event_type: 'heartbeat',
    payload: { online: true, cpu_load: 0.42 },
  });
  await ingest({ schemaVersion: 1, events: [e1, e2] });
  await api.close();

  api = await createEventsApi({ directory, authorize: async () => true });

  const dupRes = await ingest({ schemaVersion: 1, event: e1 });
  assert.equal(dupRes.status, 200);

  const recentNotif = (await (await fetch(base + '/api/events/recent?event_type=notification&limit=10')).json()) as any;
  assert.equal(recentNotif.ok, true);
  assert.equal(recentNotif.count, 1);
  assert.equal(recentNotif.items[0].event_id, e1.event_id);

  const stats = (await (await fetch(base + '/api/events/stats')).json()) as any;
  assert.equal(stats.ok, true);
  assert.equal(stats.totalCount, 2);
  assert.equal(stats.byType.notification, 1);
  assert.equal(stats.byType.heartbeat, 1);
  assert.equal(stats.latencyMs.sampleCount, 2);
  assert.ok(stats.latencyMs.p50EndToEnd >= 1000);
});

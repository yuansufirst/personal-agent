import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import test from 'node:test';
import {
  createAsrStreamApi,
  decodeDoubaoServerFrame,
  encodeDoubaoAudioChunk,
  encodeDoubaoFullRequest,
  resolveAsrConfig,
} from '../server/asr-stream-api.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function buildDoubaoServerResponseFrame(payloadObj: unknown, { flags = 0x1, sequence = 1 } = {}) {
  const compressed = gzipSync(Buffer.from(JSON.stringify(payloadObj), 'utf8'));
  const header = Buffer.from([0x11, (0x9 << 4) | (flags & 0x0f), 0x11, 0x00]);
  const parts: Buffer[] = [header];
  if ((flags & 0x1) !== 0) {
    const seqBuf = Buffer.alloc(4);
    seqBuf.writeInt32BE(sequence, 0);
    parts.push(seqBuf);
  }
  const sizeBuf = Buffer.alloc(4);
  sizeBuf.writeUInt32BE(compressed.length, 0);
  parts.push(sizeBuf, compressed);
  return Buffer.concat(parts);
}

function encodeServerWsFrame(opcode: number, payload: Buffer) {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  }
  return Buffer.concat([header, payload]);
}

function attachMockWsServer(
  server: http.Server,
  onConnection: (
    req: http.IncomingMessage,
    sendBinary: (b: Buffer) => void,
    sendText: (t: string) => void,
    onFrame: (cb: (opcode: number, payload: Buffer) => void) => void
  ) => void
) {
  server.on('upgrade', (req, socket, head) => {
    const key = String(req.headers['sec-websocket-key'] || '');
    const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    let frameCb: ((opcode: number, payload: Buffer) => void) | null = null;

    const drain = () => {
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        }
        const total = off + (masked ? 4 : 0) + len;
        if (buf.length < total) return;
        let payload: Buffer;
        if (masked) {
          const mask = buf.subarray(off, off + 4);
          payload = Buffer.alloc(len);
          for (let i = 0; i < len; i += 1) payload[i] = buf[off + 4 + i] ^ mask[i & 3];
        } else {
          payload = Buffer.from(buf.subarray(off, off + len));
        }
        buf = buf.subarray(total);
        if (opcode === 0x8) {
          socket.end();
          return;
        }
        frameCb?.(opcode, payload);
      }
    };

    onConnection(
      req,
      (b) => socket.write(encodeServerWsFrame(0x2, b)),
      (t) => socket.write(encodeServerWsFrame(0x1, Buffer.from(t, 'utf8'))),
      (cb) => {
        frameCb = cb;
        drain();
      }
    );

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      drain();
    });
  });
}

test('Doubao binary protocol encodes full/audio frames and decodes interim, final, and error responses', () => {
  const full = encodeDoubaoFullRequest({ sampleRate: 16000 });
  assert.equal(full[0], 0x11);
  assert.equal(full[1], 0x10);
  assert.equal(full[2], 0x11);
  const fullLen = full.readUInt32BE(4);
  const fullJson = JSON.parse(gunzipSync(full.subarray(8, 8 + fullLen)).toString('utf8'));
  assert.equal(fullJson.audio.format, 'pcm');
  assert.equal(fullJson.audio.rate, 16000);
  assert.equal(fullJson.request.model_name, 'bigmodel');
  assert.equal(fullJson.request.enable_punc, true);

  const audioNormal = encodeDoubaoAudioChunk(Buffer.from([1, 2, 3, 4]), false);
  assert.equal(audioNormal[1], 0x20);
  assert.equal(audioNormal[2], 0x01);

  const audioLast = encodeDoubaoAudioChunk(Buffer.alloc(0), true);
  assert.equal(audioLast[1], 0x22);

  const interimFrame = buildDoubaoServerResponseFrame(
    { result: { text: '你好世界' } },
    { flags: 0x1, sequence: 2 }
  );
  const interim = decodeDoubaoServerFrame(interimFrame);
  assert.equal(interim.kind, 'result');
  assert.equal(interim.text, '你好世界');
  assert.equal(interim.isLast, false);

  const finalFrame = buildDoubaoServerResponseFrame(
    { result: { text: '你好世界。' } },
    { flags: 0x3, sequence: -3 }
  );
  const finalRes = decodeDoubaoServerFrame(finalFrame);
  assert.equal(finalRes.kind, 'result');
  assert.equal(finalRes.text, '你好世界。');
  assert.equal(finalRes.isLast, true);
});

test('resolveAsrConfig prefers Doubao in auto mode and switches cleanly to DashScope on override', () => {
  const bothEnv = {
    RELAY_DOUBAO_APP_KEY: 'app-1',
    RELAY_DOUBAO_ACCESS_KEY: 'tok-1',
    RELAY_DASHSCOPE_API_KEY: 'sk-dash',
  };
  assert.equal(resolveAsrConfig({}, bothEnv).activeProvider, 'doubao');
  assert.deepEqual(resolveAsrConfig({}, bothEnv).configuredProviders, ['doubao', 'dashscope']);

  assert.equal(
    resolveAsrConfig({}, { ...bothEnv, RELAY_ASR_PROVIDER: 'dashscope' }).activeProvider,
    'dashscope'
  );
  assert.equal(
    resolveAsrConfig({}, { RELAY_DASHSCOPE_API_KEY: 'sk-dash' }).activeProvider,
    'dashscope'
  );
});

test('end-to-end streaming ASR bridge proxies PCM to Doubao v3 with custom headers and streams live text back', async () => {
  let receivedHeaders: http.IncomingHttpHeaders = {};
  let sawFullRequest = false;
  let audioChunksReceived = 0;
  let sawLastPacket = false;

  const mockDoubao = http.createServer();
  attachMockWsServer(mockDoubao, (req, sendBinary, _sendText, onFrame) => {
    receivedHeaders = req.headers;
    onFrame((opcode, payload) => {
      if (opcode !== 0x2) return;
      const msgType = (payload[1] >> 4) & 0x0f;
      const flags = payload[1] & 0x0f;
      if (msgType === 0x1) {
        sawFullRequest = true;
      } else if (msgType === 0x2) {
        if ((flags & 0x2) !== 0) {
          sawLastPacket = true;
          sendBinary(
            buildDoubaoServerResponseFrame(
              { result: { text: '帮我订明天早上八点的闹钟。' } },
              { flags: 0x3, sequence: -2 }
            )
          );
        } else {
          audioChunksReceived += 1;
          sendBinary(
            buildDoubaoServerResponseFrame(
              { result: { text: '帮我订明天早上' } },
              { flags: 0x1, sequence: 1 }
            )
          );
        }
      }
    });
  });

  await new Promise<void>((resolve) => mockDoubao.listen(0, '127.0.0.1', resolve));
  const mockAddr = mockDoubao.address() as { port: number };

  const asrApi = createAsrStreamApi({
    authorize: (req: http.IncomingMessage) => {
      const url = new URL(req.url || '/', 'http://localhost');
      return (
        req.headers.authorization === 'Bearer secret-token' ||
        url.searchParams.get('token') === 'secret-token'
      );
    },
    doubao: {
      url: `ws://127.0.0.1:${mockAddr.port}/api/v3/sauc/bigmodel_async`,
      appKey: 'doubao-app-id',
      accessKey: 'doubao-access-token',
      resourceId: 'volc.bigasr.sauc.duration',
    },
    env: {},
  });

  const gateway = http.createServer((req, res) => {
    void asrApi.handler(req, res).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  gateway.on('upgrade', (req, socket, head) => {
    void asrApi.handleUpgrade(req, socket, head);
  });

  await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  const gwAddr = gateway.address() as { port: number };

  try {
    // 1) Auth check on status
    const unauth = await fetch(`http://127.0.0.1:${gwAddr.port}/api/asr/status`);
    assert.equal(unauth.status, 401);

    const statusRes = await fetch(`http://127.0.0.1:${gwAddr.port}/api/asr/status`, {
      headers: { Authorization: 'Bearer secret-token' },
    });
    assert.equal(statusRes.status, 200);
    assert.deepEqual(await statusRes.json(), {
      ok: true,
      streaming: true,
      provider: 'doubao',
      configuredProviders: ['doubao'],
    });

    // 2) Live WebSocket session
    const events: Array<{ type: string; text?: string; provider?: string }> = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${gwAddr.port}/api/asr/stream?token=secret-token`);
      ws.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data));
        events.push(msg);
        if (msg.type === 'ready') {
          ws.send(new Uint8Array(640).fill(7));
        } else if (msg.type === 'transcript') {
          ws.send(JSON.stringify({ type: 'finish' }));
        } else if (msg.type === 'final') {
          resolve();
        } else if (msg.type === 'error') {
          reject(new Error(msg.message));
        }
      };
      ws.onerror = () => reject(new Error('ws error'));
    });

    assert.equal(receivedHeaders['x-api-app-key'], 'doubao-app-id');
    assert.equal(receivedHeaders['x-api-access-key'], 'doubao-access-token');
    assert.equal(receivedHeaders['x-api-resource-id'], 'volc.bigasr.sauc.duration');
    assert.ok(receivedHeaders['x-api-connect-id']);
    assert.equal(sawFullRequest, true);
    assert.equal(audioChunksReceived, 1);
    assert.equal(sawLastPacket, true);
    assert.deepEqual(
      events.map((e) => ({ type: e.type, text: e.text })),
      [
        { type: 'ready', text: undefined },
        { type: 'transcript', text: '帮我订明天早上' },
        { type: 'final', text: '帮我订明天早上八点的闹钟。' },
      ]
    );
  } finally {
    gateway.close();
    mockDoubao.close();
  }
});

test('end-to-end streaming ASR bridge supports Alibaba Bailian DashScope Paraformer realtime protocol', async () => {
  let receivedAuth = '';
  let binaryBytes = 0;

  const mockDash = http.createServer();
  attachMockWsServer(mockDash, (req, _sendBinary, sendText, onFrame) => {
    receivedAuth = String(req.headers.authorization || '');
    let taskId = '';
    onFrame((opcode, payload) => {
      if (opcode === 0x1) {
        const msg = JSON.parse(payload.toString('utf8'));
        if (msg?.header?.action === 'run-task') {
          taskId = msg.header.task_id;
          sendText(JSON.stringify({ header: { event: 'task-started', task_id: taskId } }));
        } else if (msg?.header?.action === 'finish-task') {
          sendText(
            JSON.stringify({
              header: { event: 'result-generated', task_id: taskId },
              payload: { output: { sentence: { text: '第二句完成。', sentence_end: true } } },
            })
          );
          sendText(JSON.stringify({ header: { event: 'task-finished', task_id: taskId } }));
        }
      } else if (opcode === 0x2) {
        binaryBytes += payload.length;
        sendText(
          JSON.stringify({
            header: { event: 'result-generated', task_id: taskId },
            payload: { output: { sentence: { text: '第一句。', sentence_end: true } } },
          })
        );
      }
    });
  });

  await new Promise<void>((resolve) => mockDash.listen(0, '127.0.0.1', resolve));
  const mockAddr = mockDash.address() as { port: number };

  const asrApi = createAsrStreamApi({
    provider: 'dashscope',
    dashscope: {
      url: `ws://127.0.0.1:${mockAddr.port}/api-ws/v1/inference`,
      apiKey: 'sk-bailian-test',
      model: 'paraformer-realtime-v2',
    },
    env: {},
  });

  const gateway = http.createServer((req, res) => {
    void asrApi.handler(req, res).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  gateway.on('upgrade', (req, socket, head) => {
    void asrApi.handleUpgrade(req, socket, head);
  });

  await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  const gwAddr = gateway.address() as { port: number };

  try {
    const events: Array<{ type: string; text?: string }> = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${gwAddr.port}/api/asr/stream`);
      ws.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data));
        events.push(msg);
        if (msg.type === 'ready') {
          ws.send(new Uint8Array(512).fill(3));
        } else if (msg.type === 'transcript' && msg.text === '第一句。') {
          ws.send(JSON.stringify({ type: 'finish' }));
        } else if (msg.type === 'final') {
          resolve();
        } else if (msg.type === 'error') {
          reject(new Error(msg.message));
        }
      };
      ws.onerror = () => reject(new Error('ws error'));
    });

    assert.equal(receivedAuth, 'Bearer sk-bailian-test');
    assert.equal(binaryBytes, 512);
    assert.equal(events[events.length - 1]?.text, '第一句。第二句完成。');
  } finally {
    gateway.close();
    mockDash.close();
  }
});

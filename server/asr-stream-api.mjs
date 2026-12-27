/**
 * Real-time WebSocket Streaming ASR bridge for Relay cloud gateway (Node.js 22+, zero external deps).
 *
 * Supported providers (configured via server environment variables — never stored in browser):
 *   1. `doubao`    — Volcengine Doubao BigModel Streaming ASR v3 (wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async)
 *   2. `dashscope` — Alibaba Cloud Bailian Paraformer Realtime v2 (wss://dashscope.aliyuncs.com/api-ws/v1/inference)
 *
 * Routes:
 *   - GET     /api/asr/status   Returns streaming availability & active provider name (no secrets).
 *   - UPGRADE /api/asr/stream   Bidirectional WebSocket:
 *       Phone -> Server: binary 16kHz 16-bit mono PCM frames, or JSON {"type":"finish"|"cancel"}
 *       Server -> Phone: JSON {"type":"ready","provider":"..."}
 *                        JSON {"type":"transcript","text":"...","isFinal":false}
 *                        JSON {"type":"final","text":"..."}
 *                        JSON {"type":"error","message":"..."}
 */
import http from 'node:http';
import https from 'node:https';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_DOUBAO_URL = 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async';
const DEFAULT_DOUBAO_RESOURCE_ID = 'volc.bigasr.sauc.duration';
const DEFAULT_DASHSCOPE_URL = 'wss://dashscope.aliyuncs.com/api-ws/v1/inference';
const DEFAULT_DASHSCOPE_MODEL = 'paraformer-realtime-v2';
const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const SESSION_TIMEOUT_MS = 90_000;

function acceptKey(key) {
  return createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
}

function encodeWsFrame(opcode, payloadBuf, mask) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || '');
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen += 2;
  else if (len > 0xffff) headerLen += 8;
  const maskLen = mask ? 4 : 0;
  const frame = Buffer.allocUnsafe(headerLen + maskLen + len);
  frame[0] = 0x80 | (opcode & 0x0f);

  let offset = 2;
  const maskBit = mask ? 0x80 : 0x00;
  if (len < 126) {
    frame[1] = maskBit | len;
  } else if (len <= 0xffff) {
    frame[1] = maskBit | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = maskBit | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  if (mask) {
    const maskKey = randomBytes(4);
    maskKey.copy(frame, offset);
    offset += 4;
    for (let i = 0; i < len; i += 1) {
      frame[offset + i] = payload[i] ^ maskKey[i & 3];
    }
  } else {
    payload.copy(frame, offset);
  }
  return frame;
}

/**
 * Minimal RFC 6455 WebSocket wrapper over a raw TCP/TLS socket.
 * Handles fragmentation, masking, ping/pong, close, and clean teardown.
 */
function wrapWebSocketSocket(socket, { isClient, initialHead = Buffer.alloc(0) }) {
  let buffer = initialHead && initialHead.length > 0 ? Buffer.from(initialHead) : Buffer.alloc(0);
  let closed = false;
  let fragOpcode = 0;
  let fragChunks = [];

  const handlers = {
    text: [],
    binary: [],
    close: [],
    error: [],
  };

  const emit = (event, ...args) => {
    for (const fn of handlers[event]) {
      try {
        fn(...args);
      } catch {
        // isolate listener errors
      }
    }
  };

  const safeWrite = (chunk) => {
    if (closed || socket.destroyed || !socket.writable) return false;
    try {
      socket.write(chunk);
      return true;
    } catch {
      return false;
    }
  };

  const closeSocket = (code = 1000, reason = '') => {
    if (closed) return;
    closed = true;
    try {
      const reasonBuf = Buffer.from(String(reason || '').slice(0, 120), 'utf8');
      const body = Buffer.allocUnsafe(2 + reasonBuf.length);
      body.writeUInt16BE(code, 0);
      reasonBuf.copy(body, 2);
      if (!socket.destroyed && socket.writable) {
        socket.write(encodeWsFrame(0x8, body, isClient));
      }
    } catch {
      // ignore
    }
    try {
      socket.end();
    } catch {
      // ignore
    }
    emit('close', code, reason);
  };

  const drainFrames = () => {
    while (!closed && buffer.length >= 2) {
      const first = buffer[0];
      const second = buffer[1];
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let payloadLen = second & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        const bigLen = buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_FRAME_BYTES)) {
          closeSocket(1009, 'frame too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_FRAME_BYTES) {
        closeSocket(1009, 'frame too large');
        return;
      }

      const maskLen = masked ? 4 : 0;
      const totalLen = offset + maskLen + payloadLen;
      if (buffer.length < totalLen) return;

      let payload;
      if (masked) {
        const maskKey = buffer.subarray(offset, offset + 4);
        const start = offset + 4;
        payload = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i += 1) {
          payload[i] = buffer[start + i] ^ maskKey[i & 3];
        }
      } else {
        payload = Buffer.from(buffer.subarray(offset, offset + payloadLen));
      }
      buffer = buffer.subarray(totalLen);

      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        closeSocket(code, reason);
        return;
      }
      if (opcode === 0x9) {
        safeWrite(encodeWsFrame(0xA, payload, isClient));
        continue;
      }
      if (opcode === 0xA) {
        continue;
      }

      if (opcode === 0x0) {
        if (fragOpcode === 0) continue;
        fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(fragChunks);
          const resolvedOp = fragOpcode;
          fragOpcode = 0;
          fragChunks = [];
          if (resolvedOp === 0x1) emit('text', full.toString('utf8'));
          else if (resolvedOp === 0x2) emit('binary', full);
        }
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (!fin) {
          fragOpcode = opcode;
          fragChunks = [payload];
        } else if (opcode === 0x1) {
          emit('text', payload.toString('utf8'));
        } else {
          emit('binary', payload);
        }
      }
    }
  };

  socket.on('data', (chunk) => {
    if (closed) return;
    buffer = buffer.length > 0 ? Buffer.concat([buffer, chunk]) : Buffer.from(chunk);
    drainFrames();
  });

  socket.on('error', (err) => {
    if (!closed) {
      emit('error', err);
      closeSocket(1011, err?.message || 'socket error');
    }
  });

  socket.on('close', () => {
    if (!closed) {
      closed = true;
      emit('close', 1006, 'connection closed');
    }
  });

  if (buffer.length > 0) {
    queueMicrotask(drainFrames);
  }

  return {
    sendText: (text) => safeWrite(encodeWsFrame(0x1, Buffer.from(String(text), 'utf8'), isClient)),
    sendJson: (obj) => safeWrite(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'), isClient)),
    sendBinary: (buf) => safeWrite(encodeWsFrame(0x2, buf, isClient)),
    close: closeSocket,
    on: (event, fn) => {
      handlers[event]?.push(fn);
    },
    isClosed: () => closed,
  };
}

/**
 * Opens an outbound RFC 6455 WebSocket connection with custom HTTP headers
 * (supports both ws:// and wss://).
 */
export function connectUpstreamWebSocket(urlString, headers = {}, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlString);
    const isSecure = parsed.protocol === 'wss:' || parsed.protocol === 'https:';
    const transport = isSecure ? https : http;
    const key = randomBytes(16).toString('base64');
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const req = transport.request({
      hostname: parsed.hostname,
      port: parsed.port || (isSecure ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      headers: {
        Host: parsed.host,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
        ...headers,
      },
      timeout: timeoutMs,
    });

    req.on('timeout', () => {
      req.destroy(new Error('上游语音识别服务握手超时'));
    });

    req.on('error', (err) => {
      fail(new Error(`连接语音识别服务失败：${err.message}`));
    });

    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8').slice(0, 300);
        const logId = res.headers['x-tt-logid'] || res.headers['x-request-id'] || '';
        const detail = body || res.statusMessage || 'handshake rejected';
        fail(
          new Error(
            `语音服务鉴权或握手失败（HTTP ${res.statusCode}）：${detail}${logId ? ` [logid=${logId}]` : ''}`
          )
        );
      });
    });

    req.on('upgrade', (res, socket, head) => {
      if (settled) {
        socket.destroy();
        return;
      }
      const expected = acceptKey(key);
      const actual = String(res.headers['sec-websocket-accept'] || '').trim();
      if (actual && actual !== expected) {
        socket.destroy();
        fail(new Error('语音服务 WebSocket 握手校验失败'));
        return;
      }
      settled = true;
      resolve(wrapWebSocketSocket(socket, { isClient: true, initialHead: head }));
    });

    req.end();
  });
}

// ── Volcengine Doubao BigModel SAUC v3 Binary Protocol ────────────────────────

export function encodeDoubaoFullRequest(options = {}) {
  const payload = {
    user: {
      uid: options.uid || 'relay-user',
    },
    audio: {
      format: 'pcm',
      codec: 'raw',
      rate: options.sampleRate || 16000,
      bits: 16,
      channel: 1,
    },
    request: {
      model_name: options.modelName || 'bigmodel',
      enable_itn: true,
      enable_punc: true,
      enable_ddc: true,
      show_utterances: true,
      result_type: 'full',
    },
  };
  const compressed = gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'));
  // Header: v1 (0x1), 4B (0x1) -> 0x11; FullClientRequest (0x1), NoSeq (0x0) -> 0x10;
  // Serialization JSON (0x1), Compression GZIP (0x1) -> 0x11; Reserved -> 0x00.
  const header = Buffer.from([0x11, 0x10, 0x11, 0x00]);
  const size = Buffer.allocUnsafe(4);
  size.writeUInt32BE(compressed.length, 0);
  return Buffer.concat([header, size, compressed]);
}

export function encodeDoubaoAudioChunk(pcmBuffer, isLast = false) {
  const raw = Buffer.isBuffer(pcmBuffer) ? pcmBuffer : Buffer.from(pcmBuffer || '');
  const compressed = gzipSync(raw);
  // Header: v1/4B (0x11); AudioOnly (0x2) + flags (0x0 normal | 0x2 last packet);
  // Serialization None (0x0), Compression GZIP (0x1) -> 0x01; Reserved -> 0x00.
  const header = Buffer.from([0x11, isLast ? 0x22 : 0x20, 0x01, 0x00]);
  const size = Buffer.allocUnsafe(4);
  size.writeUInt32BE(compressed.length, 0);
  return Buffer.concat([header, size, compressed]);
}

export function decodeDoubaoServerFrame(frame) {
  const buf = Buffer.isBuffer(frame) ? frame : Buffer.from(frame);
  if (buf.length < 8) {
    return { kind: 'ignore' };
  }
  const headerSize = (buf[0] & 0x0f) * 4;
  const msgType = (buf[1] >> 4) & 0x0f;
  const flags = buf[1] & 0x0f;
  const serial = (buf[2] >> 4) & 0x0f;
  const compression = buf[2] & 0x0f;

  if (msgType === 0x9) {
    let offset = headerSize;
    let sequence = null;
    let isLast = flags === 0x2 || flags === 0x3;
    if ((flags & 0x1) !== 0) {
      if (buf.length < offset + 4) return { kind: 'ignore' };
      sequence = buf.readInt32BE(offset);
      offset += 4;
      if (sequence < 0) isLast = true;
    }
    if (buf.length < offset + 4) return { kind: 'ignore' };
    const payloadSize = buf.readUInt32BE(offset);
    offset += 4;
    let payloadBuf = buf.subarray(offset, offset + payloadSize);
    if (compression === 0x1 && payloadBuf.length > 0) {
      payloadBuf = gunzipSync(payloadBuf);
    }
    let parsed = null;
    if (serial === 0x1 && payloadBuf.length > 0) {
      try {
        parsed = JSON.parse(payloadBuf.toString('utf8'));
      } catch {
        parsed = null;
      }
    }
    const text =
      typeof parsed?.result?.text === 'string'
        ? parsed.result.text.trim()
        : Array.isArray(parsed?.result?.utterances)
          ? parsed.result.utterances.map((u) => u?.text || '').join('').trim()
          : '';
    return { kind: 'result', text, isLast, sequence, raw: parsed };
  }

  if (msgType === 0xf) {
    let offset = headerSize;
    if (buf.length < offset + 8) {
      return { kind: 'error', code: 0, message: '豆包语音服务返回异常帧' };
    }
    const code = buf.readUInt32BE(offset);
    offset += 4;
    const payloadSize = buf.readUInt32BE(offset);
    offset += 4;
    let payloadBuf = buf.subarray(offset, offset + payloadSize);
    if (compression === 0x1 && payloadBuf.length > 0) {
      try {
        payloadBuf = gunzipSync(payloadBuf);
      } catch {
        // keep raw
      }
    }
    const rawMsg = payloadBuf.toString('utf8').trim();
    let message = rawMsg || `豆包语音识别错误（code ${code}）`;
    try {
      const parsed = JSON.parse(rawMsg);
      if (parsed?.error || parsed?.message) {
        message = String(parsed.error || parsed.message);
      }
    } catch {
      // plain string
    }
    return { kind: 'error', code, message };
  }

  return { kind: 'ignore' };
}

// ── Provider Session Drivers ──────────────────────────────────────────────────

async function openDoubaoSession(config, callbacks) {
  const headers = {
    'X-Api-Resource-Id': config.resourceId || DEFAULT_DOUBAO_RESOURCE_ID,
    'X-Api-Connect-Id': randomUUID(),
  };
  if (config.apiKey) {
    headers['X-Api-Key'] = config.apiKey;
  } else {
    headers['X-Api-App-Key'] = config.appKey;
    headers['X-Api-Access-Key'] = config.accessKey;
  }

  const upstream = await connectUpstreamWebSocket(config.url || DEFAULT_DOUBAO_URL, headers);
  let latestText = '';
  let finishRequested = false;
  let finalized = false;

  const finalize = (text) => {
    if (finalized) return;
    finalized = true;
    callbacks.onFinal((text || latestText).trim());
    upstream.close(1000, 'done');
  };

  upstream.on('binary', (frame) => {
    try {
      const decoded = decodeDoubaoServerFrame(frame);
      if (decoded.kind === 'error') {
        if (!finalized) {
          finalized = true;
          callbacks.onError(decoded.message);
          upstream.close(1011, 'upstream error');
        }
        return;
      }
      if (decoded.kind === 'result') {
        const isDone =
          decoded.isLast || (finishRequested && decoded.sequence !== null && decoded.sequence < 0);
        if (decoded.text) {
          latestText = decoded.text;
        }
        if (isDone) {
          finalize(decoded.text || latestText);
        } else if (decoded.text) {
          callbacks.onTranscript(latestText, false);
        }
      }
    } catch (err) {
      if (!finalized) {
        finalized = true;
        callbacks.onError(err instanceof Error ? err.message : '解析豆包语音结果失败');
      }
    }
  });

  upstream.on('error', (err) => {
    if (!finalized) {
      finalized = true;
      callbacks.onError(err?.message || '豆包语音连接中断');
    }
  });

  upstream.on('close', () => {
    if (!finalized) {
      if (finishRequested && latestText) {
        finalize(latestText);
      } else if (finishRequested) {
        finalized = true;
        callbacks.onError('没听清，再说一次试试');
      } else {
        finalized = true;
        callbacks.onError('语音识别连接已断开');
      }
    }
  });

  // Send initial Full Client Request immediately after handshake
  upstream.sendBinary(encodeDoubaoFullRequest({ sampleRate: 16000 }));
  callbacks.onReady();

  return {
    sendAudio: (pcmBuf) => {
      if (finalized || finishRequested || !pcmBuf || pcmBuf.length === 0) return;
      upstream.sendBinary(encodeDoubaoAudioChunk(pcmBuf, false));
    },
    finish: () => {
      if (finalized || finishRequested) return;
      finishRequested = true;
      upstream.sendBinary(encodeDoubaoAudioChunk(Buffer.alloc(0), true));
      // Fallback finalize if upstream doesn't emit a trailing last-flag packet quickly
      setTimeout(() => {
        if (!finalized) {
          if (latestText) finalize(latestText);
          else {
            finalized = true;
            callbacks.onError('没听清，再说一次试试');
            upstream.close(1000, 'timeout');
          }
        }
      }, 4500);
    },
    cancel: () => {
      finalized = true;
      upstream.close(1000, 'cancelled');
    },
  };
}

async function openDashScopeSession(config, callbacks) {
  const headers = {
    Authorization: `Bearer ${config.apiKey}`,
  };
  if (config.workspace) {
    headers['X-DashScope-WorkSpace'] = config.workspace;
  }

  const upstream = await connectUpstreamWebSocket(config.url || DEFAULT_DASHSCOPE_URL, headers);
  const taskId = randomUUID();
  const committed = [];
  let interim = '';
  let started = false;
  let finishRequested = false;
  let finalized = false;
  const pendingChunks = [];

  const combinedText = () => `${committed.join('')}${interim}`.trim();

  const finalize = () => {
    if (finalized) return;
    finalized = true;
    const text = combinedText();
    if (text) callbacks.onFinal(text);
    else callbacks.onError('没听清，再说一次试试');
    upstream.close(1000, 'done');
  };

  const sendFinishTask = () => {
    upstream.sendJson({
      header: {
        action: 'finish-task',
        task_id: taskId,
        streaming: 'duplex',
      },
      payload: {
        input: {},
      },
    });
  };

  upstream.on('text', (rawText) => {
    if (finalized) return;
    let msg;
    try {
      msg = JSON.parse(rawText);
    } catch {
      return;
    }
    const event = msg?.header?.event;
    if (event === 'task-started') {
      started = true;
      callbacks.onReady();
      while (pendingChunks.length > 0) {
        const chunk = pendingChunks.shift();
        if (chunk && chunk.length > 0) upstream.sendBinary(chunk);
      }
      if (finishRequested) {
        sendFinishTask();
      }
      return;
    }
    if (event === 'result-generated') {
      const sentence = msg?.payload?.output?.sentence;
      const text = typeof sentence?.text === 'string' ? sentence.text : '';
      if (text) {
        if (sentence.sentence_end) {
          committed.push(text);
          interim = '';
        } else {
          interim = text;
        }
        const current = combinedText();
        if (current) callbacks.onTranscript(current, false);
      }
      return;
    }
    if (event === 'task-finished') {
      finalize();
      return;
    }
    if (event === 'task-failed') {
      finalized = true;
      callbacks.onError(msg?.header?.error_message || msg?.header?.error_code || '阿里云语音识别失败');
      upstream.close(1011, 'task-failed');
    }
  });

  upstream.on('error', (err) => {
    if (!finalized) {
      finalized = true;
      callbacks.onError(err?.message || '阿里云语音连接中断');
    }
  });

  upstream.on('close', () => {
    if (!finalized) {
      if (finishRequested && combinedText()) {
        finalize();
      } else {
        finalized = true;
        callbacks.onError('语音识别连接已断开');
      }
    }
  });

  upstream.sendJson({
    header: {
      action: 'run-task',
      task_id: taskId,
      streaming: 'duplex',
    },
    payload: {
      task_group: 'audio',
      task: 'asr',
      function: 'recognition',
      model: config.model || DEFAULT_DASHSCOPE_MODEL,
      parameters: {
        format: 'pcm',
        sample_rate: 16000,
        language_hints: ['zh', 'en'],
        semantic_punctuation_enabled: false,
      },
      input: {},
    },
  });

  return {
    sendAudio: (pcmBuf) => {
      if (finalized || finishRequested || !pcmBuf || pcmBuf.length === 0) return;
      if (!started) {
        pendingChunks.push(pcmBuf);
        return;
      }
      upstream.sendBinary(pcmBuf);
    },
    finish: () => {
      if (finalized || finishRequested) return;
      finishRequested = true;
      if (started) {
        sendFinishTask();
      }
      setTimeout(() => {
        if (!finalized) finalize();
      }, 4500);
    },
    cancel: () => {
      finalized = true;
      pendingChunks.length = 0;
      upstream.close(1000, 'cancelled');
    },
  };
}

// ── Public Gateway API Factory ────────────────────────────────────────────────

export function resolveAsrConfig(options = {}, env = process.env) {
  const doubaoApiKey = String(options.doubao?.apiKey ?? env.RELAY_DOUBAO_API_KEY ?? '').trim();
  const doubaoAppKey = String(
    options.doubao?.appKey ?? env.RELAY_DOUBAO_APP_KEY ?? env.VOLCENGINE_ASR_APP_KEY ?? ''
  ).trim();
  const doubaoAccessKey = String(
    options.doubao?.accessKey ?? env.RELAY_DOUBAO_ACCESS_KEY ?? env.VOLCENGINE_ASR_ACCESS_KEY ?? ''
  ).trim();
  const doubaoReady = Boolean(doubaoApiKey || (doubaoAppKey && doubaoAccessKey));

  const dashscopeApiKey = String(
    options.dashscope?.apiKey ?? env.RELAY_DASHSCOPE_API_KEY ?? env.DASHSCOPE_API_KEY ?? ''
  ).trim();
  const dashscopeReady = Boolean(dashscopeApiKey);

  const requested = String(options.provider ?? env.RELAY_ASR_PROVIDER ?? 'auto').trim().toLowerCase();
  let activeProvider = null;
  if (requested === 'doubao') {
    activeProvider = doubaoReady ? 'doubao' : null;
  } else if (requested === 'dashscope' || requested === 'aliyun' || requested === 'bailian') {
    activeProvider = dashscopeReady ? 'dashscope' : null;
  } else {
    activeProvider = doubaoReady ? 'doubao' : dashscopeReady ? 'dashscope' : null;
  }

  return {
    activeProvider,
    configuredProviders: [
      ...(doubaoReady ? ['doubao'] : []),
      ...(dashscopeReady ? ['dashscope'] : []),
    ],
    doubao: {
      url: String(options.doubao?.url ?? env.RELAY_DOUBAO_ASR_URL ?? DEFAULT_DOUBAO_URL).trim(),
      resourceId: String(
        options.doubao?.resourceId ?? env.RELAY_DOUBAO_RESOURCE_ID ?? DEFAULT_DOUBAO_RESOURCE_ID
      ).trim(),
      apiKey: doubaoApiKey,
      appKey: doubaoAppKey,
      accessKey: doubaoAccessKey,
    },
    dashscope: {
      url: String(options.dashscope?.url ?? env.RELAY_DASHSCOPE_ASR_URL ?? DEFAULT_DASHSCOPE_URL).trim(),
      model: String(options.dashscope?.model ?? env.RELAY_DASHSCOPE_ASR_MODEL ?? DEFAULT_DASHSCOPE_MODEL).trim(),
      workspace: String(options.dashscope?.workspace ?? env.RELAY_DASHSCOPE_WORKSPACE ?? '').trim(),
      apiKey: dashscopeApiKey,
    },
  };
}

/**
 * Creates Relay's streaming ASR HTTP status handler + WebSocket upgrade handler.
 *
 * Mount on your existing Node.js HTTP server:
 *   const asrApi = createAsrStreamApi({ authorize: req => checkAuth(req) });
 *   // In HTTP request listener (before SPA fallback):
 *   if (await asrApi.handler(req, res)) return;
 *   // On httpServer 'upgrade' event:
 *   server.on('upgrade', (req, socket, head) => { void asrApi.handleUpgrade(req, socket, head); });
 */
export function createAsrStreamApi(options = {}) {
  const authorize = typeof options.authorize === 'function' ? options.authorize : () => true;
  const getConfig = () => resolveAsrConfig(options, options.env || process.env);

  async function handler(request, response) {
    const parsedUrl = new URL(request.url || '/', 'http://localhost');
    if (parsedUrl.pathname !== '/api/asr/status') return false;

    if (request.method === 'OPTIONS') {
      response.writeHead(204);
      response.end();
      return true;
    }

    if (request.method !== 'GET') {
      response.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ ok: false, error: 'method_not_allowed' }));
      return true;
    }

    if (!(await authorize(request))) {
      response.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
      return true;
    }

    const cfg = getConfig();
    response.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    response.end(
      JSON.stringify({
        ok: true,
        streaming: Boolean(cfg.activeProvider),
        provider: cfg.activeProvider,
        configuredProviders: cfg.configuredProviders,
      })
    );
    return true;
  }

  async function handleUpgrade(request, socket, head) {
    const parsedUrl = new URL(request.url || '/', 'http://localhost');
    if (parsedUrl.pathname !== '/api/asr/stream') return false;

    const rejectHttp = (statusCode, statusText, message) => {
      try {
        socket.write(
          `HTTP/1.1 ${statusCode} ${statusText}\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n${message}`
        );
      } catch {
        // ignore
      }
      socket.destroy();
    };

    if (!(await authorize(request))) {
      rejectHttp(401, 'Unauthorized', 'unauthorized');
      return true;
    }

    const wsKey = String(request.headers['sec-websocket-key'] || '').trim();
    if (!wsKey) {
      rejectHttp(400, 'Bad Request', 'missing sec-websocket-key');
      return true;
    }

    const cfg = getConfig();
    const requestedOverride = (parsedUrl.searchParams.get('provider') || '').trim().toLowerCase();
    const provider =
      requestedOverride && cfg.configuredProviders.includes(requestedOverride)
        ? requestedOverride
        : cfg.activeProvider;

    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${acceptKey(wsKey)}`,
        '',
        '',
      ].join('\r\n')
    );

    const client = wrapWebSocketSocket(socket, { isClient: false, initialHead: head });
    if (!provider) {
      client.sendJson({
        type: 'error',
        message: '云端未配置流式语音识别密钥（豆包或阿里云百炼）',
      });
      client.close(1008, 'not configured');
      return true;
    }

    let upstreamSession = null;
    const queuedAudio = [];
    let clientFinished = false;
    let clientCancelled = false;

    const watchdog = setTimeout(() => {
      upstreamSession?.cancel();
      if (!client.isClosed()) {
        client.sendJson({ type: 'error', message: '单次语音识别超时' });
        client.close(1000, 'timeout');
      }
    }, SESSION_TIMEOUT_MS);

    const cleanup = () => {
      clearTimeout(watchdog);
      queuedAudio.length = 0;
    };

    client.on('binary', (pcmChunk) => {
      if (clientCancelled || clientFinished) return;
      if (upstreamSession) {
        upstreamSession.sendAudio(pcmChunk);
      } else if (queuedAudio.length < 200) {
        queuedAudio.push(pcmChunk);
      }
    });

    client.on('text', (rawText) => {
      let msg;
      try {
        msg = JSON.parse(rawText);
      } catch {
        return;
      }
      if (msg?.type === 'finish') {
        clientFinished = true;
        upstreamSession?.finish();
      } else if (msg?.type === 'cancel') {
        clientCancelled = true;
        upstreamSession?.cancel();
        cleanup();
        client.close(1000, 'cancelled');
      }
    });

    client.on('close', () => {
      clientCancelled = true;
      upstreamSession?.cancel();
      cleanup();
    });

    const driverCallbacks = {
      onReady: () => {
        if (clientCancelled || client.isClosed()) return;
        client.sendJson({ type: 'ready', provider });
      },
      onTranscript: (text, isFinal) => {
        if (clientCancelled || client.isClosed()) return;
        client.sendJson({ type: 'transcript', text, isFinal: Boolean(isFinal), provider });
      },
      onFinal: (text) => {
        if (clientCancelled || client.isClosed()) return;
        cleanup();
        client.sendJson({ type: 'final', text, provider });
        client.close(1000, 'done');
      },
      onError: (message) => {
        if (clientCancelled || client.isClosed()) return;
        cleanup();
        client.sendJson({ type: 'error', message: message || '语音识别失败', provider });
        client.close(1011, 'error');
      },
    };

    try {
      const session =
        provider === 'doubao'
          ? await openDoubaoSession(cfg.doubao, driverCallbacks)
          : await openDashScopeSession(cfg.dashscope, driverCallbacks);

      if (clientCancelled || client.isClosed()) {
        session.cancel();
        return true;
      }
      upstreamSession = session;
      while (queuedAudio.length > 0) {
        const chunk = queuedAudio.shift();
        if (chunk) upstreamSession.sendAudio(chunk);
      }
      if (clientFinished) {
        upstreamSession.finish();
      }
    } catch (err) {
      cleanup();
      if (!client.isClosed()) {
        client.sendJson({
          type: 'error',
          message: err instanceof Error ? err.message : '连接流式语音服务失败',
          provider,
        });
        client.close(1011, 'upstream failed');
      }
    }

    return true;
  }

  return {
    handler,
    handleUpgrade,
    getConfig,
  };
}

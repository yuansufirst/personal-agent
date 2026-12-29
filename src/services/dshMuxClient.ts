import { isReasoningPart, parseQuotedPrompt } from './messagePresentation';
import type {
  AgentToolStep,
  AgentAppSyncPayload,
  ChatAttachment,
  ChatMessage,
  ConnectionConfig,
  RemoteSessionSummary,
  ReplyReceiptTarget,
  InteractiveCard,
} from '../types/relay';
import { ReplyCompletionTracker, type DeliveryAck } from './deliveryReceipts';
import { extractRelayCards, type AgentReplyChunk } from './agentClient';
import {
  createDshWebSocket,
  httpRequestNativeIfAvailable,
  isNativeDshSocketAvailable,
  uploadBinaryNativeIfAvailable,
  type DshWebSocketLike,
} from './nativeSocket';
import {
  formatFileBytes,
  inferMimeTypeFromName,
  resolveCloudFileUrl,
} from './fileTransfer';

/**
 * DeepSeek Harness (/api/remote.mux) stream-protocol.ts frames
 * packages/api/gateway/src/stream-protocol.ts
 */
export interface DshRemoteStreamOpenFrame {
  type: 'open';
  streamId: string;
  endpoint: string;
  payload: {
    args: Record<string, unknown>;
  };
}

export interface DshRemoteStreamCancelFrame {
  type: 'cancel';
  streamId: string;
}

export interface DshWsTestResult {
  ok: boolean;
  wsUrl: string;
  latencyMs: number;
  message: string;
  rawFrame?: string;
}

// Cache auto-created dsh sessionId per server+workspace across chat turns
const sessionCache = new Map<string, string>();
// Remember which HTTP unary base path worked (`/api/remote/` vs `/api/`)
const unaryPrefixCache = new Map<string, string>();

const SESSION_STORE_PREFIX = 'relay.dsh.session.';

function loadStoredSession(cacheKey: string): string {
  try {
    return window.localStorage.getItem(SESSION_STORE_PREFIX + cacheKey) || '';
  } catch {
    return '';
  }
}

function storeSession(cacheKey: string, sessionId: string): void {
  try {
    window.localStorage.setItem(SESSION_STORE_PREFIX + cacheKey, sessionId);
  } catch {
    // ignore quota/private-mode errors
  }
}

export function resetDshSession(config?: ConnectionConfig): void {
  if (!config) {
    sessionCache.clear();
    try {
      for (const key of Object.keys(window.localStorage)) {
        if (key.startsWith(SESSION_STORE_PREFIX)) window.localStorage.removeItem(key);
      }
    } catch {
      // ignore
    }
    return;
  }
  const cacheKey = `${config.serverUrl.trim()}::${config.workspace.trim()}`;
  sessionCache.delete(cacheKey);
  try {
    window.localStorage.removeItem(SESSION_STORE_PREFIX + cacheKey);
  } catch {
    // ignore
  }
}

export function buildDshWsUrl(serverUrl: string, wsEndpoint: string): string {
  const rawBase = serverUrl.trim().replace(/\/+$/, '');
  if (!rawBase) return '';

  const wsBase = rawBase
    .replace(/^https:\/\//i, 'wss://')
    .replace(/^http:\/\//i, 'ws://');

  const cleanPath = wsEndpoint.trim()
    ? wsEndpoint.trim().startsWith('/')
      ? wsEndpoint.trim()
      : `/${wsEndpoint.trim()}`
    : '/api/remote.mux';

  if (wsBase.endsWith(cleanPath)) {
    return wsBase;
  }
  return `${wsBase}${cleanPath}`;
}

export function mintStreamId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `stream-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function getClientTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  } catch {
    return 'Asia/Shanghai';
  }
}

function parseErrorMessage(rawError: unknown): string {
  if (typeof rawError === 'string') return rawError;
  if (rawError && typeof rawError === 'object') {
    const obj = rawError as Record<string, unknown>;
    if (typeof obj.message === 'string') return obj.message;
    if (obj.error) return parseErrorMessage(obj.error);
  }
  try {
    return JSON.stringify(rawError);
  } catch {
    return String(rawError);
  }
}

function findSessionIdInPayload(val: unknown): string | undefined {
  if (!val || typeof val !== 'object') return undefined;
  const obj = val as Record<string, unknown>;
  if (typeof obj.sessionId === 'string' && obj.sessionId) return obj.sessionId;
  if (typeof obj.id === 'string' && obj.id) return obj.id;
  for (const key of ['session', 'result', 'data', 'payload', 'value']) {
    if (obj[key] && typeof obj[key] === 'object') {
      const nested = findSessionIdInPayload(obj[key]);
      if (nested) return nested;
    }
  }
  return undefined;
}

function createTimedAbortController(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number
): { signal: AbortSignal; cleanup: () => void; didTimeout: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;

  const onParentAbort = () => {
    controller.abort(parentSignal?.reason);
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`请求超时（${Math.round(timeoutMs / 1000)}s）`));
  }, timeoutMs);

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      window.clearTimeout(timer);
      if (parentSignal) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
    },
  };
}

/**
 * Calls a Typert Gateway unary Remote method over HTTP POST (never sends Authorization).
 * Automatically discovers whether the host mounts unary routes at `/api/remote/<endpoint>`
 * or `/api/<endpoint>`, and handles both plain `{ args }` and `{ type: "client-request", ... }`.
 */
export async function callDshHttpUnary(
  config: ConnectionConfig,
  endpoint: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  timeoutMs = 25000
): Promise<unknown> {
  const base = config.serverUrl.trim().replace(/\/+$/, '');
  if (!/^https?:\/\/.+/i.test(base)) {
    throw new Error('未配置有效的云端 Agent 地址（请在设置中填写 https:// 开头的域名）');
  }
  const cleanEndpoint = endpoint.replace(/^\/+/, '');
  const cachedPrefix = unaryPrefixCache.get(base);
  const candidatePrefixes = cachedPrefix
    ? [cachedPrefix, cachedPrefix === '/api' ? '/api/remote' : '/api']
    : ['/api', '/api/remote'];

  let lastErr: Error | null = null;

  for (const prefix of candidatePrefixes) {
    const url = `${base}${prefix}/${cleanEndpoint}`;
    const body = {
      type: 'client-request',
      rpcId: mintStreamId(),
      method: cleanEndpoint,
      payload: { args },
    };

    const bodyJson = JSON.stringify(body);
    let status = 0;
    let ok = false;
    let rawText = '';

    // Prefer native OkHttp on Android APK (real timeouts + same-origin header, avoids CapacitorHttp quirks)
    let handledNatively = false;
    try {
      const nativeRes = await httpRequestNativeIfAvailable({
        url,
        method: 'POST',
        body: bodyJson,
        contentType: 'application/json; charset=utf-8',
        timeoutMs,
      });
      if (nativeRes) {
        handledNatively = true;
        status = nativeRes.status;
        ok = nativeRes.ok;
        rawText = nativeRes.body || '';
      }
    } catch (nativeErr) {
      if (signal?.aborted) {
        const abortErr = new Error('已取消请求');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      const msg = nativeErr instanceof Error ? nativeErr.message : String(nativeErr);
      if (/timeout|timed out/i.test(msg)) {
        throw new Error(
          `HTTP POST ${cleanEndpoint} 请求超时（${Math.round(timeoutMs / 1000)}s）。若发送了图片或文件，可能是体积过大或 Cloudflare Tunnel 源站响应过慢。`
        );
      }
      throw new Error(
        `HTTP POST ${url} 无法访问（${msg}）。请确认 Cloudflare Tunnel 域名可达且源站正常运行。`
      );
    }

    if (!handledNatively) {
      const timed = createTimedAbortController(signal, timeoutMs);
      let res: Response;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: bodyJson,
          signal: timed.signal,
        });
      } catch (err) {
        const wasTimeout = timed.didTimeout();
        timed.cleanup();
        if (wasTimeout) {
          throw new Error(
            `HTTP POST ${cleanEndpoint} 请求超时（${Math.round(timeoutMs / 1000)}s）。若发送了图片或文件，可能是单次请求体过大或 Cloudflare Tunnel 源站响应过慢。`
          );
        }
        if ((err as Error).name === 'AbortError') throw err;
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `HTTP POST ${url} 无法访问（${msg}）。请确认 Cloudflare Tunnel 域名可达且源站允许跨域 CORS。`
        );
      }

      status = res.status;
      ok = res.ok;
      rawText = await res.text();
      timed.cleanup();
    }

    let parsed: unknown = rawText;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      // keep raw text
    }

    if (status === 404 || status === 405) {
      lastErr = new Error(`HTTP ${status} (${url})`);
      continue;
    }

    if (status === 413) {
      throw new Error(`HTTP 413 请求体超过反代/网关上限（${url}），请尝试发送更小体积的文件。`);
    }
    if (status === 524 || status === 504) {
      throw new Error(`HTTP ${status} Cloudflare Tunnel 等待源站响应超时（${url}）。`);
    }

    const unwrapEnvelope = (node: unknown): unknown => {
      if (!node || typeof node !== 'object') return node;
      const obj = node as Record<string, unknown>;

      if (obj.type === 'server-response' && obj.payload !== undefined) {
        return unwrapEnvelope(obj.payload);
      }
      if (obj.ok === false || obj.error) {
        const errObj = obj.error ?? obj;
        const msg = parseErrorMessage(errObj);
        const details =
          errObj &&
          typeof errObj === 'object' &&
          (errObj as Record<string, unknown>).details
            ? ` | ${JSON.stringify((errObj as Record<string, unknown>).details)}`
            : '';
        throw new Error(`${msg}${details}`);
      }
      if ('result' in obj) return unwrapEnvelope(obj.result);
      if ('value' in obj) return unwrapEnvelope(obj.value);
      if ('data' in obj) return unwrapEnvelope(obj.data);
      return obj;
    };

    if (ok) {
      unaryPrefixCache.set(base, prefix);
      return unwrapEnvelope(parsed);
    }

    const errMsg = parseErrorMessage(parsed) || `HTTP ${status}`;
    throw new Error(`HTTP ${status} ${errMsg} (${url})`);
  }

  throw lastErr || new Error(`无法调用 unary 接口 ${cleanEndpoint}`);
}

/**
 * Probes the corresponding HTTPS URL when a WebSocket handshake fails,
 * distinguishing Cloudflare Tunnel / DNS issues from server-side 403/404/502 errors.
 */
async function diagnoseWsHandshakeFailure(serverUrl: string, wsUrl: string): Promise<string> {
  const httpWsTarget = wsUrl.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://');
  const baseTarget = serverUrl.trim().replace(/\/+$/, '');

  const probe = async (url: string): Promise<{ reached: boolean; status?: number; err?: string }> => {
    try {
      const res = await fetch(url, {
        method: 'GET',
        signal: AbortSignal.timeout(6000),
      });
      return { reached: true, status: res.status };
    } catch (err) {
      return {
        reached: false,
        err: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const wsProbe = await probe(httpWsTarget);
  if (wsProbe.reached) {
    if (wsProbe.status === 403) {
      return `WebSocket 握手被服务端或 Cloudflare Access 拒绝（HTTPS 探测返回 403 Forbidden）。请检查域名 Access 规则及 Origin / Sec-Fetch-Site 头转发。`;
    }
    if (wsProbe.status === 502 || wsProbe.status === 503 || wsProbe.status === 530) {
      return `Cloudflare Tunnel 边缘已连通，但源站返回 HTTP ${wsProbe.status}（请检查云端 cloudflared 隧道与后端 dsh 进程是否正常运行）。`;
    }
    if (wsProbe.status === 404) {
      return `Cloudflare Tunnel 域名已通，但 ${httpWsTarget} 返回 404（请检查反代路径与 WebSocket 路径 /api/remote.mux）。`;
    }
    return `HTTPS 已可达（${httpWsTarget} 返回 HTTP ${wsProbe.status}），但 WebSocket 升级（Upgrade）失败。请检查 Cloudflare 面板 WebSockets 开关与源站反代 Upgrade/Connection 头转发。`;
  }

  const baseProbe = baseTarget && baseTarget !== httpWsTarget ? await probe(baseTarget) : wsProbe;
  if (baseProbe.reached) {
    return `根地址可达（HTTP ${baseProbe.status}），但 ${httpWsTarget} 无法访问（${wsProbe.err || 'CORS/网络错误'}）。`;
  }

  return `无法访问 ${baseTarget || httpWsTarget}（${baseProbe.err || 'Failed to fetch'}）。请检查 Cloudflare Tunnel 自定义域名解析、HTTPS 证书或当前手机网络状态，也可先点击“浏览器直接打开 HTTPS 测通”验证。`;
}

/**
 * Tests real WebSocket handshake and optional RemoteStreamClientMessage (`type: "open"`)
 * against DeepSeek Harness /api/remote.mux. Never sends Authorization header.
 */
export function testDshWebSocket(
  config: ConnectionConfig,
  probeEndpoint?: string
): Promise<DshWsTestResult> {
  const wsUrl = buildDshWsUrl(config.serverUrl, config.wsEndpoint);
  if (!wsUrl) {
    return Promise.resolve({
      ok: false,
      wsUrl: '',
      latencyMs: 0,
      message: '请先填写服务器地址。',
    });
  }

  return new Promise((resolve) => {
    const started = performance.now();
    let settled = false;
    let diagnosingError = false;
    let ws: DshWebSocketLike | null = null;
    let receivedFrame: string | undefined;

    const finish = (result: DshWsTestResult) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        try {
          ws.close(1000, 'probe-complete');
        } catch {
          // ignore
        }
      }
      resolve(result);
    };

    const timer = window.setTimeout(() => {
      finish({
        ok: false,
        wsUrl,
        latencyMs: Math.round(performance.now() - started),
        message:
          'WebSocket 连接超时（15s）。请确认 Cloudflare Tunnel 域名可达且已开启 WebSockets 转发。',
      });
    }, 15000);

    try {
      ws = createDshWebSocket(wsUrl);
    } catch (err) {
      finish({
        ok: false,
        wsUrl,
        latencyMs: 0,
        message: `无法创建 WebSocket：${err instanceof Error ? err.message : '地址格式无效'}`,
      });
      return;
    }

    ws.onopen = () => {
      const latencyMs = Math.round(performance.now() - started);

      if (!probeEndpoint) {
        window.setTimeout(() => {
          finish({
            ok: true,
            wsUrl,
            latencyMs,
            message: `WebSocket 握手成功（${latencyMs} ms），已联通 ${wsUrl}。`,
            rawFrame: receivedFrame,
          });
        }, 350);
        return;
      }

      const streamId = mintStreamId();
      const args: Record<string, unknown> =
        probeEndpoint === 'session/follow'
          ? {
              request: {
                address: {
                  kind: 'session',
                  sessionId: config.sessionId?.trim() || '',
                },
              },
            }
          : probeEndpoint.startsWith('session/')
            ? {
                request: {
                  workspaceId: config.workspace.trim() || undefined,
                  sessionId: config.sessionId?.trim() || undefined,
                },
              }
            : {};

      const frame: DshRemoteStreamOpenFrame = {
        type: 'open',
        streamId,
        endpoint: probeEndpoint,
        payload: { args },
      };

      try {
        ws?.send(JSON.stringify(frame));
      } catch (err) {
        finish({
          ok: false,
          wsUrl,
          latencyMs,
          message: `已连接但发送 open 帧失败：${err instanceof Error ? err.message : String(err)}`,
        });
      }
    };

    ws.onmessage = (event) => {
      const raw = typeof event.data === 'string' ? event.data : '[Binary Frame]';
      receivedFrame = raw.slice(0, 1800);
      if (probeEndpoint) {
        const latencyMs = Math.round(performance.now() - started);
        let ok = true;
        let msg = `stream-protocol 探测成功（${latencyMs} ms），收到服务端返回帧：`;
        try {
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          if (parsed.type === 'error') {
            ok = false;
            msg = `WebSocket 已联通，但 endpoint="${probeEndpoint}" 返回校验信息（${latencyMs} ms）：`;
          }
        } catch {
          // keep default
        }
        finish({
          ok,
          wsUrl,
          latencyMs,
          message: msg,
          rawFrame: receivedFrame,
        });
      }
    };

    ws.onerror = () => {
      diagnosingError = true;
      const latencyMs = Math.round(performance.now() - started);
      window.clearTimeout(timer);
      void diagnoseWsHandshakeFailure(config.serverUrl, wsUrl).then((detail) => {
        finish({
          ok: false,
          wsUrl,
          latencyMs,
          message: detail,
        });
      });
    };

    ws.onclose = (ev) => {
      if (!settled && !diagnosingError) {
        const latencyMs = Math.round(performance.now() - started);
        finish({
          ok: false,
          wsUrl,
          latencyMs,
          message: `连接已关闭（code ${ev.code}${ev.reason ? `: ${ev.reason}` : ''}）。`,
          rawFrame: receivedFrame,
        });
      }
    };
  });
}

function extractTextParts(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          const p = part as Record<string, unknown>;
          // Skip thinking/reasoning blocks if text blocks exist, or include text parts
          if (isReasoningPart(p)) return '';
          if (typeof p.text === 'string') return p.text;
          if (typeof p.content === 'string') return p.content;
        }
        return '';
      })
      .filter(Boolean)
      .join('');
  }
  if (content && typeof content === 'object') {
    const obj = content as Record<string, unknown>;
    if (isReasoningPart(obj)) return '';
    if (typeof obj.text === 'string') return obj.text;
    if (typeof obj.delta === 'string') return obj.delta;
    if (obj.parts) return extractTextParts(obj.parts);
    if (obj.content) return extractTextParts(obj.content);
  }
  return '';
}

function buildAttachmentFromPart(
  raw: Record<string, unknown>,
  serverUrl?: string,
  sessionId?: string
): ChatAttachment | null {
  const partType = String(raw.type || raw.kind || '').toLowerCase();
  const isKnownMediaType =
    partType === 'image' ||
    partType === 'image_url' ||
    partType === 'file' ||
    partType === 'attachment' ||
    partType === 'resource' ||
    partType === 'audio' ||
    partType === 'video';

  const nestedAttachment =
    raw.attachment && typeof raw.attachment === 'object'
      ? (raw.attachment as Record<string, unknown>)
      : null;
  const nestedFile =
    raw.file && typeof raw.file === 'object'
      ? (raw.file as Record<string, unknown>)
      : null;
  const refObj = nestedAttachment || nestedFile;

  const imgUrlObj =
    raw.image_url && typeof raw.image_url === 'object'
      ? (raw.image_url as Record<string, unknown>)
      : null;
  const sourceObj =
    raw.source && typeof raw.source === 'object'
      ? (raw.source as Record<string, unknown>)
      : null;

  const receiptId =
    (typeof raw.receiptId === 'string' && raw.receiptId) ||
    (typeof raw.attachmentId === 'string' && raw.attachmentId) ||
    (typeof raw.fileId === 'string' && raw.fileId) ||
    (refObj && typeof refObj.receiptId === 'string' && refObj.receiptId) ||
    (refObj && typeof refObj.attachmentId === 'string' && refObj.attachmentId) ||
    (refObj && typeof refObj.fileId === 'string' && refObj.fileId) ||
    undefined;

  const rawUrl =
    (typeof raw.downloadUrl === 'string' && raw.downloadUrl) ||
    (typeof raw.url === 'string' && raw.url) ||
    (typeof raw.imageUrl === 'string' && raw.imageUrl) ||
    (typeof raw.fileUrl === 'string' && raw.fileUrl) ||
    (refObj && typeof refObj.downloadUrl === 'string' && refObj.downloadUrl) ||
    (refObj && typeof refObj.url === 'string' && refObj.url) ||
    (typeof raw.image === 'string' && /^(https?:|data:|\/)/i.test(raw.image) ? raw.image : '') ||
    (imgUrlObj && typeof imgUrlObj.url === 'string' ? imgUrlObj.url : '') ||
    undefined;

  const filePath =
    (typeof raw.path === 'string' && raw.path) ||
    (typeof raw.filePath === 'string' && raw.filePath) ||
    (refObj && typeof refObj.path === 'string' && refObj.path) ||
    (refObj && typeof refObj.filePath === 'string' && refObj.filePath) ||
    undefined;

  const rawData =
    (typeof raw.dataUrl === 'string' && raw.dataUrl) ||
    (typeof raw.data === 'string' && raw.data) ||
    (typeof raw.base64 === 'string' && raw.base64) ||
    (typeof raw.base64Data === 'string' && raw.base64Data) ||
    (sourceObj && typeof sourceObj.data === 'string' ? sourceObj.data : '') ||
    (typeof raw.image === 'string' && !/^(https?:|\/)/i.test(raw.image) ? raw.image : '') ||
    '';

  if (!isKnownMediaType && !receiptId && !rawUrl && !rawData) {
    return null;
  }
  if (!receiptId && !rawUrl && !rawData && !filePath) {
    return null;
  }

  let mimeType =
    (typeof raw.mimeType === 'string' && raw.mimeType) ||
    (typeof raw.mediaType === 'string' && raw.mediaType) ||
    (typeof raw.contentType === 'string' && raw.contentType) ||
    (refObj && typeof refObj.mimeType === 'string' && refObj.mimeType) ||
    (refObj && typeof refObj.mediaType === 'string' && refObj.mediaType) ||
    (sourceObj && typeof sourceObj.media_type === 'string' ? sourceObj.media_type : '') ||
    '';

  if (!mimeType && rawData.startsWith('data:')) {
    const m = /^data:([^;,]+)/i.exec(rawData);
    if (m?.[1]) mimeType = m[1];
  }

  const nameFromPath = filePath ? filePath.split('/').pop() || '' : '';
  const nameFromUrl = rawUrl && !rawUrl.startsWith('data:')
    ? rawUrl.split('?')[0].split('/').pop() || ''
    : '';

  const fallbackExt =
    partType === 'image' || partType === 'image_url' || mimeType.startsWith('image/')
      ? 'png'
      : partType === 'audio' || mimeType.startsWith('audio/')
        ? 'mp3'
        : partType === 'video' || mimeType.startsWith('video/')
          ? 'mp4'
          : 'bin';

  const name =
    (typeof raw.filename === 'string' && raw.filename) ||
    (typeof raw.name === 'string' && raw.name) ||
    (typeof raw.fileName === 'string' && raw.fileName) ||
    (refObj && typeof refObj.name === 'string' && refObj.name) ||
    (refObj && typeof refObj.filename === 'string' && refObj.filename) ||
    nameFromPath ||
    (nameFromUrl.includes('.') ? decodeURIComponent(nameFromUrl) : '') ||
    `cloud-file.${fallbackExt}`;

  if (!mimeType) {
    mimeType = inferMimeTypeFromName(
      name,
      partType === 'image' || partType === 'image_url' ? 'image/png' : 'application/octet-stream'
    );
  }

  let dataUrl: string | undefined;
  let base64Data: string | undefined;
  if (rawData) {
    if (rawData.startsWith('data:')) {
      dataUrl = rawData;
      const comma = rawData.indexOf(',');
      base64Data = comma >= 0 ? rawData.slice(comma + 1) : undefined;
    } else if (rawData.length > 32 && /^[A-Za-z0-9+/=\s]+$/.test(rawData.slice(0, 128))) {
      base64Data = rawData.replace(/\s+/g, '');
      dataUrl = `data:${mimeType};base64,${base64Data}`;
    }
  } else if (rawUrl && rawUrl.startsWith('data:')) {
    dataUrl = rawUrl;
    const comma = rawUrl.indexOf(',');
    base64Data = comma >= 0 ? rawUrl.slice(comma + 1) : undefined;
  }

  const resolvedUrl = rawUrl && !rawUrl.startsWith('data:')
    ? resolveCloudFileUrl(rawUrl, serverUrl)
    : undefined;

  const sizeRaw = raw.size ?? raw.sizeBytes ?? raw.bytes ?? refObj?.bytes ?? refObj?.size;
  const size =
    typeof sizeRaw === 'string' && sizeRaw
      ? sizeRaw
      : typeof sizeRaw === 'number'
        ? formatFileBytes(sizeRaw)
        : base64Data
          ? formatFileBytes(Math.round((base64Data.length * 3) / 4))
          : '云端附件';

  return {
    name,
    size,
    mimeType,
    dataUrl,
    base64Data,
    url: resolvedUrl,
    receiptId,
    sessionId,
    filePath,
    direction: 'download',
  };
}

function extractMediaAttachments(
  node: unknown,
  serverUrl?: string,
  sessionId?: string,
  depth = 0
): ChatAttachment[] {
  if (!node || depth > 5) return [];
  const out: ChatAttachment[] = [];
  const seen = new Set<string>();

  const push = (att: ChatAttachment | null) => {
    if (!att) return;
    const key = `${att.receiptId || ''}|${att.url || ''}|${att.filePath || ''}|${att.name}|${att.dataUrl?.slice(0, 48) || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(att);
  };

  if (Array.isArray(node)) {
    for (const item of node) {
      for (const a of extractMediaAttachments(item, serverUrl, sessionId, depth + 1)) {
        push(a);
      }
    }
    return out;
  }

  if (typeof node === 'object') {
    const obj = node as Record<string, unknown>;
    push(buildAttachmentFromPart(obj, serverUrl, sessionId));

    for (const key of [
      'parts',
      'content',
      'attachments',
      'submittedAttachments',
      'submitted_attachments',
      'files',
      'images',
      'media',
      'artifacts',
      'output',
      'result',
      'message',
      'data',
      'payload',
    ]) {
      if (obj[key] && typeof obj[key] === 'object') {
        for (const a of extractMediaAttachments(obj[key], serverUrl, sessionId, depth + 1)) {
          push(a);
        }
      }
    }
  }

  return out;
}

interface FollowParsedEvent {
  isSnapshot?: boolean;
  turnStart?: number;
  delta?: string;
  reasoningDelta?: string;
  toolStep?: AgentToolStep;
  attachments?: ChatAttachment[];
  fullText?: string;
  done?: boolean;
  idleSignal?: boolean;
  error?: string;
}

function parseSingleEventObject(
  obj: Record<string, unknown>,
  serverUrl?: string,
  sessionId?: string
): FollowParsedEvent {
  const frameType =
    (typeof obj.kind === 'string' && obj.kind) ||
    (typeof obj.type === 'string' && obj.type) ||
    '';

  if (frameType === 'snapshot' || frameType === 'opening' || frameType === 'init') {
    return { isSnapshot: true };
  }

  // Live assistant stream frames: { type: 'assistant-stream', frame: { type: 'chunk', chunk } }
  if (frameType === 'assistant-stream') {
    const streamFrame = (obj.frame && typeof obj.frame === 'object'
      ? (obj.frame as Record<string, unknown>)
      : {}) as Record<string, unknown>;
    if (streamFrame.type === 'start') {
      const turnRaw = streamFrame.turn;
      return typeof turnRaw === 'number' ? { turnStart: turnRaw } : {};
    }
    if (streamFrame.type === 'chunk') {
      const chunk = (streamFrame.chunk && typeof streamFrame.chunk === 'object'
        ? (streamFrame.chunk as Record<string, unknown>)
        : {}) as Record<string, unknown>;
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        return { delta: chunk.text };
      }
      if (
        (chunk.type === 'reasoning-delta' || chunk.type === 'reasoning' || chunk.type === 'thinking-delta') &&
        (typeof chunk.text === 'string' || typeof chunk.delta === 'string')
      ) {
        return { reasoningDelta: String(chunk.text ?? chunk.delta ?? '') };
      }
      if (
        chunk.type === 'file' ||
        chunk.type === 'image' ||
        chunk.type === 'attachment' ||
        chunk.type === 'resource'
      ) {
        const atts = extractMediaAttachments(chunk, serverUrl, sessionId);
        return atts.length > 0 ? { attachments: atts } : {};
      }
      if (
        chunk.type === 'tool-call' ||
        chunk.type === 'tool-input-start' ||
        chunk.type === 'tool-call-start'
      ) {
        const name = String(chunk.toolName ?? chunk.name ?? 'tool');
        const id = String(chunk.toolCallId ?? chunk.id ?? `${name}-${Date.now()}`);
        const detail =
          chunk.args || chunk.input
            ? JSON.stringify(chunk.args ?? chunk.input).slice(0, 180)
            : undefined;
        return { toolStep: { id, name, status: 'running', detail } };
      }
      if (chunk.type === 'tool-result' || chunk.type === 'tool-output-available') {
        const name = String(chunk.toolName ?? chunk.name ?? 'tool');
        const id = String(chunk.toolCallId ?? chunk.id ?? name);
        const rawOut = chunk.result ?? chunk.output;
        const output = rawOut
          ? (typeof rawOut === 'string' ? rawOut : JSON.stringify(rawOut)).slice(0, 260)
          : undefined;
        const atts = extractMediaAttachments(rawOut, serverUrl, sessionId);
        return {
          toolStep: { id, name, status: 'done', output },
          attachments: atts.length > 0 ? atts : undefined,
        };
      }
      return {};
    }
    return {};
  }

  // Unwrap wrapper envelopes like { kind: 'event', event: {...} } or { entry: {...} }
  const inner =
    (obj.event && typeof obj.event === 'object' ? (obj.event as Record<string, unknown>) : null) ||
    (obj.entry && typeof obj.entry === 'object' ? (obj.entry as Record<string, unknown>) : null) ||
    (obj.chunk && typeof obj.chunk === 'object' ? (obj.chunk as Record<string, unknown>) : null) ||
    (obj.stream && typeof obj.stream === 'object' ? (obj.stream as Record<string, unknown>) : null) ||
    (obj.item && typeof obj.item === 'object' ? (obj.item as Record<string, unknown>) : null) ||
    (obj.payload && typeof obj.payload === 'object' ? (obj.payload as Record<string, unknown>) : null) ||
    obj;

  const eventType =
    (typeof inner.type === 'string' && inner.type) ||
    (typeof inner.kind === 'string' && inner.kind) ||
    frameType;

  // Never echo back user messages as assistant output
  if (
    eventType.startsWith('user/') ||
    eventType === 'user' ||
    inner.role === 'user' ||
    eventType.startsWith('turn/start')
  ) {
    return {};
  }

  // Tool lifecycle events (top-level event format)
  if (eventType.includes('tool')) {
    const data =
      inner.data && typeof inner.data === 'object' ? (inner.data as Record<string, unknown>) : inner;
    const name = String(data.toolName ?? data.name ?? inner.name ?? 'tool');
    const id = String(data.toolCallId ?? data.callId ?? data.id ?? `${name}-step`);
    const isDone =
      eventType.includes('result') ||
      eventType.includes('end') ||
      eventType.includes('done') ||
      eventType.includes('complete');
    const isErr = eventType.includes('error') || eventType.includes('fail');
    const detail =
      data.input || data.args ? JSON.stringify(data.input ?? data.args).slice(0, 180) : undefined;
    const rawOut = data.output ?? data.result;
    const output = rawOut
      ? (typeof rawOut === 'string' ? rawOut : JSON.stringify(rawOut)).slice(0, 260)
      : undefined;
    const atts = isDone ? extractMediaAttachments(rawOut, serverUrl, sessionId) : [];
    return {
      toolStep: {
        id,
        name,
        status: isErr ? 'error' : isDone ? 'done' : 'running',
        detail,
        output,
      },
      attachments: atts.length > 0 ? atts : undefined,
    };
  }

  // Assistant text & reasoning streaming deltas
  if (
    eventType.includes('chunk') ||
    eventType.includes('delta') ||
    eventType === 'assistant/stream' ||
    eventType === 'assistant-stream' ||
    eventType === 'assistant/text' ||
    frameType === 'assistant-stream' ||
    frameType === 'delta'
  ) {
    if (
      inner.channel === 'reasoning' ||
      inner.partType === 'reasoning' ||
      inner.kind === 'reasoning' ||
      eventType.includes('reasoning') ||
      eventType.includes('thinking')
    ) {
      const rText =
        (typeof inner.delta === 'string' && inner.delta) ||
        (typeof inner.text === 'string' && inner.text) ||
        '';
      return rText ? { reasoningDelta: rText } : {};
    }
    const deltaObj =
      inner.delta && typeof inner.delta === 'object'
        ? (inner.delta as Record<string, unknown>)
        : null;
    const delta =
      (typeof inner.delta === 'string' && inner.delta) ||
      (deltaObj && typeof deltaObj.text === 'string' && deltaObj.text) ||
      (typeof inner.textDelta === 'string' && inner.textDelta) ||
      (typeof inner.contentDelta === 'string' && inner.contentDelta) ||
      (typeof inner.text === 'string' && inner.text) ||
      extractTextParts(inner.content) ||
      extractTextParts(inner.part);
    return { delta: delta || undefined, done: false };
  }

  // Final assistant message or message append/update
  if (
    eventType === 'assistant/message' ||
    eventType === 'assistant' ||
    eventType === 'assistant/final' ||
    ((eventType === 'message' || eventType === 'message/append' || eventType === 'message/update') &&
      inner.role === 'assistant') ||
    (inner.message &&
      typeof inner.message === 'object' &&
      (inner.message as Record<string, unknown>).role === 'assistant')
  ) {
    const data = (inner.data && typeof inner.data === 'object'
      ? (inner.data as Record<string, unknown>)
      : {}) as Record<string, unknown>;
    const dataMessage = data.message && typeof data.message === 'object'
      ? (data.message as Record<string, unknown>)
      : null;
    const innerMessage = inner.message && typeof inner.message === 'object'
      ? (inner.message as Record<string, unknown>)
      : null;
    const fullText =
      (dataMessage ? extractTextParts(dataMessage.content) : '') ||
      extractTextParts(inner.content) ||
      (typeof inner.text === 'string' ? inner.text : '') ||
      extractTextParts(data.content) ||
      (innerMessage ? extractTextParts(innerMessage.content) : '') ||
      '';
    const atts = extractMediaAttachments(
      dataMessage || innerMessage || inner,
      serverUrl,
      sessionId
    );
    return {
      fullText: fullText || undefined,
      attachments: atts.length > 0 ? atts : undefined,
      done: false,
    };
  }

  // Turn completion signals
  if (
    eventType === 'turn/end' ||
    eventType === 'turn/complete' ||
    eventType === 'turn/completed' ||
    eventType === 'turn/finished' ||
    eventType === 'turn/done' ||
    eventType === 'run/end' ||
    eventType === 'run/completed' ||
    eventType === 'done'
  ) {
    const maybeText =
      extractTextParts(inner.content) || (typeof inner.text === 'string' ? inner.text : undefined);
    const atts = extractMediaAttachments(inner, serverUrl, sessionId);
    return { fullText: maybeText, attachments: atts.length > 0 ? atts : undefined, done: true };
  }

  // Idle / status signals (only treat as done once assistant text has been received)
  if (
    eventType === 'session/idle' ||
    eventType === 'idle' ||
    inner.status === 'idle' ||
    inner.state === 'idle' ||
    (inner.session &&
      typeof inner.session === 'object' &&
      (inner.session as Record<string, unknown>).status === 'idle')
  ) {
    return { idleSignal: true };
  }

  // Turn failure
  if (eventType === 'turn/error' || eventType === 'turn/failed' || eventType === 'error') {
    return { error: parseErrorMessage(inner.error ?? inner.message ?? inner), done: true };
  }

  return {};
}

function extractFollowEvents(
  rawItem: unknown,
  serverUrl?: string,
  sessionId?: string
): FollowParsedEvent[] {
  if (!rawItem || typeof rawItem !== 'object') return [];
  const obj = rawItem as Record<string, unknown>;
  const frameType =
    (typeof obj.kind === 'string' && obj.kind) ||
    (typeof obj.type === 'string' && obj.type) ||
    '';

  if (frameType === 'snapshot' || frameType === 'opening' || frameType === 'init') {
    return [{ isSnapshot: true }];
  }

  // Batch array frames (e.g. { kind: 'events', events: [...] } or { entries: [...] })
  const batch = Array.isArray(obj.events)
    ? obj.events
    : Array.isArray(obj.entries)
      ? obj.entries
      : null;

  if (batch) {
    return batch
      .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object'))
      .map((e) => parseSingleEventObject(e, serverUrl, sessionId));
  }

  return [parseSingleEventObject(obj, serverUrl, sessionId)];
}

interface MultiplexerStreamHandlers {
  onItem: (item: unknown) => void;
  onEnd: () => void;
  onError: (errMsg: string) => void;
}

class SingleTurnMuxHelper {
  private ws: DshWebSocketLike;
  private handlers = new Map<string, MultiplexerStreamHandlers>();

  constructor(ws: DshWebSocketLike) {
    this.ws = ws;
    this.ws.onmessage = (event) => {
      const raw = typeof event.data === 'string' ? event.data : '';
      if (!raw) return;
      const lines = raw.split('\n').filter((l) => l.trim().length > 0);
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          const sid = typeof parsed.streamId === 'string' ? parsed.streamId : '';
          const h = this.handlers.get(sid);
          if (!h) continue;

          if (parsed.type === 'item') {
            h.onItem(parsed.item ?? parsed.value ?? parsed.data ?? parsed.payload);
          } else if (parsed.type === 'end') {
            this.handlers.delete(sid);
            h.onEnd();
          } else if (parsed.type === 'error') {
            this.handlers.delete(sid);
            h.onError(parseErrorMessage(parsed.error ?? parsed.payload ?? parsed));
          }
        } catch {
          // ignore non-JSON frames
        }
      }
    };
  }

  openStream(
    endpoint: string,
    args: Record<string, unknown>,
    handlers: MultiplexerStreamHandlers
  ): string {
    const streamId = mintStreamId();
    this.handlers.set(streamId, handlers);
    const frame: DshRemoteStreamOpenFrame = {
      type: 'open',
      streamId,
      endpoint,
      payload: { args },
    };
    this.ws.send(JSON.stringify(frame));
    return streamId;
  }

  cancelStream(streamId: string): void {
    this.handlers.delete(streamId);
    if (this.ws.readyState === WebSocket.OPEN) {
      const cancel: DshRemoteStreamCancelFrame = { type: 'cancel', streamId };
      try {
        this.ws.send(JSON.stringify(cancel));
      } catch {
        // ignore
      }
    }
  }
}

function formatShortTime(raw?: unknown): string {
  if (typeof raw === 'number' || (typeof raw === 'string' && raw.trim())) {
    const d = new Date(typeof raw === 'number' ? raw : raw);
    if (!Number.isNaN(d.getTime())) {
      const now = new Date();
      const sameDay =
        d.getFullYear() === now.getFullYear() &&
        d.getMonth() === now.getMonth() &&
        d.getDate() === now.getDate();
      const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      return sameDay ? hhmm : `${d.getMonth() + 1}/${d.getDate()} ${hhmm}`;
    }
  }
  return '刚刚';
}

function collectSessionSummaries(node: unknown, out: Map<string, RemoteSessionSummary>, depth = 0): void {
  if (!node || depth > 5) return;
  if (Array.isArray(node)) {
    for (const item of node) {
      collectSessionSummaries(item, out, depth + 1);
    }
    return;
  }
  if (typeof node !== 'object') return;
  const obj = node as Record<string, unknown>;

  const candidateId =
    (typeof obj.sessionId === 'string' && obj.sessionId) ||
    (typeof obj.id === 'string' &&
      obj.id &&
      (obj.workspaceId !== undefined ||
        obj.cwd !== undefined ||
        obj.title !== undefined ||
        obj.updatedAt !== undefined ||
        obj.createdAt !== undefined ||
        obj.lastActiveAt !== undefined ||
        obj.status !== undefined) &&
      obj.id);

  if (candidateId) {
    const titleRaw =
      (typeof obj.title === 'string' && obj.title.trim()) ||
      (typeof obj.name === 'string' && obj.name.trim()) ||
      (typeof obj.summary === 'string' && obj.summary.trim()) ||
      (typeof obj.preview === 'string' && obj.preview.trim()) ||
      `会话 ${candidateId.slice(0, 8)}`;
    // 服务端标题/预览可能是从带注入块的首条 user 消息里截出来的，先剥干净再截断
    const cleanTitle = stripAutoInjectedHeaders(titleRaw) || `会话 ${candidateId.slice(0, 8)}`;
    const ts = obj.updatedAt ?? obj.lastActiveAt ?? obj.lastMessageAt ?? obj.createdAt;
    out.set(candidateId, {
      sessionId: candidateId,
      title: cleanTitle.slice(0, 48),
      updatedAt: formatShortTime(ts),
      preview: typeof obj.preview === 'string' ? obj.preview : undefined,
    });
  }

  for (const key of ['sessions', 'items', 'entries', 'list', 'data', 'snapshot', 'workspace', 'result', 'payload', 'value']) {
    if (obj[key]) {
      collectSessionSummaries(obj[key], out, depth + 1);
    }
  }
}

/**
 * Fetches existing sessions from the DeepSeek Harness workspace.
 * Tries HTTP unary `session/list` first, then falls back to WS `workspace/follow` initial snapshot.
 */
export async function listDshSessions(config: ConnectionConfig): Promise<RemoteSessionSummary[]> {
  if (!/^https?:\/\/.+/i.test(config.serverUrl.trim())) {
    return [];
  }
  const workspaceId = config.workspace.trim() || undefined;
  const found = new Map<string, RemoteSessionSummary>();

  const listRequests: Array<Record<string, unknown>> = [
    { cwd: '/root/.dsh/im' },
    ...(workspaceId ? [{ workspaceId }] : []),
    {},
  ];

  for (const endpoint of ['session/list', 'workspace/sessions']) {
    for (const req of listRequests) {
      try {
        const res = await callDshHttpUnary(config, endpoint, { request: req });
        collectSessionSummaries(res, found);
        if (found.size > 0) return Array.from(found.values());
      } catch {
        // Try next candidate
      }
    }
  }

  const wsUrl = buildDshWsUrl(config.serverUrl, config.wsEndpoint);
  if (!wsUrl) return [];

  const wsCandidateArgs: Record<string, unknown>[] = [
    ...(workspaceId ? [{ request: { address: { kind: 'workspace', workspaceId } } }] : []),
    ...(workspaceId ? [{ request: { workspaceId } }] : []),
    { request: {} },
    {},
  ];

  for (const args of wsCandidateArgs) {
    const items = await new Promise<RemoteSessionSummary[]>((resolve) => {
      let done = false;
      let ws: DshWebSocketLike | null = null;
      const localMap = new Map<string, RemoteSessionSummary>();

      const finish = () => {
        if (done) return;
        done = true;
        window.clearTimeout(timer);
        if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
          try {
            ws.close(1000, 'list-done');
          } catch {
            // ignore
          }
        }
        resolve(Array.from(localMap.values()));
      };

      const timer = window.setTimeout(finish, 3500);

      try {
        ws = createDshWebSocket(wsUrl);
      } catch {
        finish();
        return;
      }

      ws.onopen = () => {
        if (!ws) return;
        const mux = new SingleTurnMuxHelper(ws);
        mux.openStream('workspace/follow', args, {
          onItem: (item) => {
            collectSessionSummaries(item, localMap);
            if (localMap.size > 0) {
              window.setTimeout(finish, 180);
            }
          },
          onEnd: finish,
          onError: finish,
        });
      };

      ws.onerror = finish;
      ws.onclose = finish;
    });

    if (items.length > 0) {
      return items;
    }
  }

  return Array.from(found.values());
}

/**
 * 剥掉客户端自动注入的隐藏上下文块（App 状态同步块 / 设备情境块）。
 *
 * 同时兼容：
 * - 新版尾注格式：「正文 → [Relay App 自动状态同步]...[/Relay App 自动状态同步] → [手机实时情境]...[/手机实时情境]」
 *   （将常变日期/时间与动态状态置于末尾，避免破坏前缀 KV 缓存）
 * - 旧版前置格式：「[Relay App 自动状态同步 ...]...---\n → [手机实时情境]...[/手机实时情境] → 正文」
 */
export function stripAutoInjectedHeaders(text: string): string {
  const leadingHeaderRes = [
    // 旧版 App 状态同步头：多行快照，以注入器统一追加的 --- 行结束
    /^\[Relay App 自动状态同步[^\]]*\][\s\S]*?\n---\n/i,
    // 历史版本的设备上下文头（同样以 --- 结束）
    /^\[(?:设备实时上下文|手机实时上下文|Relay 设备上下文)[^\]]*\][\s\S]*?\n---\n/i,
  ];
  // 成对标签定界的块（可出现在开头或末尾，允许重复出现）
  const pairedBlockRes = [
    /\n*\[Relay App 自动状态同步[^\]]*\][\s\S]*?\[\/Relay App 自动状态同步\][ \t]*\n*/gi,
    /\n*\[(?:手机|设备)?实时(?:情境|上下文)\][\s\S]*?\[\/(?:手机|设备)?实时(?:情境|上下文)\][ \t]*\n*/gi,
  ];

  let out = text;
  for (let guard = 0; guard < 8; guard += 1) {
    const trimmed = out.replace(/^\s+/, '');
    let next = trimmed;
    for (const re of leadingHeaderRes) {
      next = next.replace(re, '');
    }
    for (const re of pairedBlockRes) {
      next = next.replace(re, '\n');
    }
    if (next === trimmed) break;
    out = next;
  }
  return out.trim();
}

/** Scheduler inbox prompts are internal instructions, even when their role is `user`. */
function isScheduledReminderPrompt(text: string, source?: unknown): boolean {
  // Harness supplies this source on inbox messages; older cached bubbles only retain text.
  if (source && typeof source === 'object' && (source as { kind?: unknown }).kind === 'schedule') {
    return true;
  }
  return /^\[SCHEDULE REMINDER(?: BATCH)?\](?:\s|$)/i.test(stripAutoInjectedHeaders(text));
}

/** Apply the same display rules to remote history and older locally cached bubbles. */
export function sanitizeChatMessages(messages: ChatMessage[]): ChatMessage[] {
  return messages.flatMap((message) => {
    if (message.role !== 'user') return [message];
    if (isScheduledReminderPrompt(message.content)) return [];
    const parsed = parseQuotedPrompt(stripAutoInjectedHeaders(message.content));
    if (parsed.content === message.content && !parsed.quote) return [message];
    return [{ ...message, content: parsed.content, ...(parsed.quote ? { quote: parsed.quote } : {}) }];
  });
}

function normalizeMessageFingerprint(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 140);
}

function inspectSnapshotStatus(raw: unknown, depth = 0): 'idle' | 'busy' | 'unknown' {
  if (!raw || typeof raw !== 'object' || depth > 5) return 'unknown';
  const obj = raw as Record<string, unknown>;
  for (const field of ['status', 'state', 'runState', 'turnState', 'phase']) {
    const val = typeof obj[field] === 'string' ? String(obj[field]).toLowerCase() : '';
    if (!val) continue;
    if (val === 'idle' || val === 'ready' || val === 'completed' || val === 'done') return 'idle';
    if (
      val === 'running' ||
      val === 'busy' ||
      val === 'streaming' ||
      val === 'thinking' ||
      val === 'active' ||
      val === 'in_progress' ||
      val === 'pending'
    ) {
      return 'busy';
    }
  }
  if (typeof obj.isBusy === 'boolean') return obj.isBusy ? 'busy' : 'idle';
  if (typeof obj.isRunning === 'boolean') return obj.isRunning ? 'busy' : 'idle';
  if (typeof obj.activeTurn === 'object' && obj.activeTurn !== null) return 'busy';
  for (const key of ['session', 'snapshot', 'data', 'payload', 'value', 'result']) {
    if (obj[key] && typeof obj[key] === 'object') {
      const nested = inspectSnapshotStatus(obj[key], depth + 1);
      if (nested !== 'unknown') return nested;
    }
  }
  return 'unknown';
}


/**
 * `session/follow` 的首帧快照里带着 records（事件流水），
 * 这是当前 dsh 版本唯一能拿到历史/当前回复的入口。
 * 旧版本 App 只解析 messages/entries，导致「重连后卡住」「同步历史为空」。
 */
interface FollowRecordEvent {
  type?: string;
  /** Committed session log sequence (records carry it on every event). */
  seq?: number;
  time?: number;
  data?: {
    turn?: number;
    step?: number;
    target?: string;
    inserted?: Array<{ source?: unknown; content?: Array<{ type?: string; text?: string }> }>;
    message?: {
      role?: string;
      content?: Array<{ type?: string; text?: string }>;
    };
  };
}

/** `next-turn` inbox entries include both user messages and internal scheduler prompts. */
function userPayloadFromEvent(
  ev: FollowRecordEvent | null | undefined,
  serverUrl?: string,
  sessionId?: string
): { text: string; attachments: ChatAttachment[] } {
  if (!ev?.data) return { text: '', attachments: [] };
  const target = ev.data.target;
  if (target && target !== 'next-turn') return { text: '', attachments: [] };
  const inserted = ev.data.inserted;
  if (!Array.isArray(inserted)) return { text: '', attachments: [] };
  const texts: string[] = [];
  const attachments: ChatAttachment[] = [];
  const seenAtt = new Set<string>();
  const pushAtt = (att: ChatAttachment) => {
    const normalized: ChatAttachment = { ...att, direction: 'upload' };
    const key = `${normalized.receiptId || ''}|${normalized.url || ''}|${normalized.filePath || ''}|${normalized.name}|${normalized.dataUrl?.slice(0, 48) || ''}`;
    if (seenAtt.has(key)) return;
    seenAtt.add(key);
    attachments.push(normalized);
  };

  for (const item of inserted) {
    const blocks = item?.content;
    const itemTexts: string[] = [];
    if (Array.isArray(blocks)) {
      for (const block of blocks) {
        if (block && block.type === 'text' && typeof block.text === 'string') {
          itemTexts.push(block.text);
        }
      }
    }
    const itemText = itemTexts.join('\n');
    // Filter each entry separately: a splice can also contain a real user message.
    if (isScheduledReminderPrompt(itemText, item?.source)) continue;
    if (itemText) texts.push(itemText);
    for (const att of extractMediaAttachments(item, serverUrl, sessionId)) {
      pushAtt(att);
    }
  }
  return {
    text: stripAutoInjectedHeaders(texts.join('\n')).trim(),
    attachments,
  };
}

function readFollowRecords(raw: unknown): unknown[] {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  if (!obj) return [];
  const direct = obj.records;
  if (Array.isArray(direct)) return direct;
  const value = obj.value;
  if (value && typeof value === 'object' && Array.isArray((value as Record<string, unknown>).records)) {
    return (value as Record<string, unknown>).records as unknown[];
  }
  return [];
}

function assistantTextFromEvent(ev: FollowRecordEvent | null | undefined): string {
  const blocks = ev?.data?.message?.content;
  if (!Array.isArray(blocks)) return '';
  return blocks
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => (b.text as string).trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

function readEventTurn(ev: FollowRecordEvent | null | undefined): number | undefined {
  const turn = ev?.data?.turn;
  return typeof turn === 'number' && Number.isFinite(turn) ? turn : undefined;
}

function readEventSeq(ev: FollowRecordEvent | null | undefined): number | undefined {
  const seq = ev?.seq;
  return typeof seq === 'number' && Number.isFinite(seq) ? seq : undefined;
}

/** 把 records 里的 assistant/message 按 turn 归并成历史消息：一轮只保留最后一段完整文本。 */
export function extractMessagesFromFollowRecords(
  raw: unknown,
  serverUrl?: string,
  sessionId?: string
): ChatMessage[] {
  const records = readFollowRecords(raw);
  if (records.length === 0) return [];
  const completedReplies = new Map(
    new ReplyCompletionTracker(serverUrl || '', sessionId || '').observe(raw)
      .map((target) => [target.messageSeq, target])
  );
  const out: ChatMessage[] = [];
  let current: {
    turn?: number;
    text: string;
    ts?: number;
    seq?: number;
    attachments: ChatAttachment[];
  } | null = null;
  let pendingTurn: number | undefined;

  const appendUniqueAttachments = (target: ChatAttachment[], incoming: ChatAttachment[]) => {
    if (incoming.length === 0) return;
    const seen = new Set(
      target.map(
        (a) => `${a.receiptId || ''}|${a.url || ''}|${a.filePath || ''}|${a.name}|${a.dataUrl?.slice(0, 48) || ''}`
      )
    );
    for (const att of incoming) {
      const key = `${att.receiptId || ''}|${att.url || ''}|${att.filePath || ''}|${att.name}|${att.dataUrl?.slice(0, 48) || ''}`;
      if (!seen.has(key)) {
        seen.add(key);
        target.push(att);
      }
    }
  };

  const flush = () => {
    if (!current) return;
    const text = current.text.trim();
    if (text || current.attachments.length > 0) {
      const parsed = extractRelayCards(text);
      out.push({
        id: `hist-rec-${sessionId || 'session'}-t${current.turn ?? 'x'}-${out.length}`,
        role: 'assistant',
        content:
          parsed.cleanText ||
          (parsed.syncPayloads.length
            ? '已同步到 App'
            : text || (current.attachments.length > 0 ? '已为你发送以下文件：' : '')),
        cards: parsed.cards.length > 0 ? parsed.cards : undefined,
        syncPayloads: parsed.syncPayloads.length > 0 ? parsed.syncPayloads : undefined,
        attachments: current.attachments.length > 0 ? current.attachments : undefined,
        timestamp: formatShortTime(current.ts),
        turnId: current.turn,
        seq: current.seq,
        ...(current.seq !== undefined && completedReplies.has(current.seq)
          ? { replyReceipt: completedReplies.get(current.seq) } : {}),
      });
    }
    current = null;
  };

  for (const record of records) {
    const rec = record as Record<string, unknown> | null;
    if (!rec) continue;
    const ev = ((rec.event as FollowRecordEvent) ?? (rec as FollowRecordEvent)) || null;
    const type = ev?.type || '';
    const turnOfEvent = readEventTurn(ev);
    if (type === 'turn/start') {
      flush();
      pendingTurn = turnOfEvent ?? (pendingTurn !== undefined ? pendingTurn + 1 : undefined);
      continue;
    }
    if (type === 'turn/end') {
      flush();
      pendingTurn = undefined;
      continue;
    }
    if (type === 'agent/inbox/spliced') {
      const userPayload = userPayloadFromEvent(ev, serverUrl, sessionId);
      if (userPayload.text || userPayload.attachments.length > 0) {
        flush();
        out.push({
          id: `hist-rec-user-${sessionId || 'session'}-${out.length}`,
          role: 'user',
          content: userPayload.text,
          attachments: userPayload.attachments.length > 0 ? userPayload.attachments : undefined,
          timestamp: formatShortTime(ev?.time),
        });
      }
      continue;
    }
    if (type !== 'assistant/message') continue;
    const text = assistantTextFromEvent(ev);
    const asstAtts = extractMediaAttachments(ev?.data?.message ?? ev?.data, serverUrl, sessionId);
    if (!text && asstAtts.length === 0) continue;
    const turn: number | undefined = turnOfEvent ?? pendingTurn ?? (current ? current.turn : undefined);
    if (!current || current.turn !== turn) {
      flush();
      current = { turn, text, ts: ev?.time, seq: readEventSeq(ev), attachments: [...asstAtts] };
    } else {
      // dsh 每个 step 提交一条完整的 assistant/message；同一轮里后到的就是更完整的版本，
      // 直接覆盖而不是拼接，避免重连快照把一轮拆成多条/重复文本。
      if (text) current.text = text;
      appendUniqueAttachments(current.attachments, asstAtts);
      if (ev?.time) current.ts = ev.time;
      const seq = readEventSeq(ev);
      if (seq !== undefined) current.seq = seq;
    }
  }
  flush();
  return out;
}

/** 快照里最后一个回合的最后一段 assistant 文本（重连只补这一段，不重放整份历史）。 */
export function lastTurnAssistantFromRecords(raw: unknown): {
  text: string;
  turnId?: number;
  seq?: number;
} {
  const records = readFollowRecords(raw);
  let latest: { text: string; turnId?: number; seq?: number } = { text: '' };
  let currentTurn: number | undefined;
  for (const record of records) {
    const rec = record as Record<string, unknown> | null;
    if (!rec) continue;
    const ev = ((rec.event as FollowRecordEvent) ?? (rec as FollowRecordEvent)) || null;
    if (!ev) continue;
    const turn = readEventTurn(ev);
    if (ev.type === 'turn/start') {
      if (turn !== undefined) currentTurn = turn;
      continue;
    }
    if (ev.type === 'turn/end') {
      currentTurn = undefined;
      continue;
    }
    if (ev.type !== 'assistant/message') continue;
    const piece = assistantTextFromEvent(ev);
    if (!piece) continue;
    latest = { text: piece, turnId: turn ?? currentTurn, seq: readEventSeq(ev) };
  }
  return latest;
}

/** 快照 records 里出现过的最大 turn id（用于区分「本轮」和「历史回放」）。 */
function latestTurnIdFromRecords(raw: unknown): number {
  let max = -1;
  for (const record of readFollowRecords(raw)) {
    const rec = record as Record<string, unknown> | null;
    if (!rec) continue;
    const ev = ((rec.event as FollowRecordEvent) ?? (rec as FollowRecordEvent)) || null;
    const turn = readEventTurn(ev);
    if (turn !== undefined && turn > max) max = turn;
  }
  return max;
}

/**
 * 快照 `assistantStream.activeAttempt.stream` 是服务端为 Web 客户端保留的
 * 「当前进行中回合」的增量文本；重连时它才是补齐正在流式输出内容的正解。
 */
/** 快照 records 里最后一个回合标记：start 表示回合还没结束，end 表示已收尾。 */
function lastTurnMarkerFromRecords(raw: unknown): 'start' | 'end' | undefined {
  let marker: 'start' | 'end' | undefined;
  for (const record of readFollowRecords(raw)) {
    const rec = record as Record<string, unknown> | null;
    if (!rec) continue;
    const ev = ((rec.event as FollowRecordEvent) ?? (rec as FollowRecordEvent)) || null;
    if (ev?.type === 'turn/start') marker = 'start';
    else if (ev?.type === 'turn/end') marker = 'end';
  }
  return marker;
}

export function textFromAssistantStreamBaseline(
  raw: unknown
): { text: string; turnId?: number } | null {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  if (!obj) return null;
  const baselineRaw =
    obj.assistantStream ??
    (obj.value && typeof obj.value === 'object'
      ? (obj.value as Record<string, unknown>).assistantStream
      : undefined);
  if (!baselineRaw || typeof baselineRaw !== 'object') return null;
  const attempt = (baselineRaw as Record<string, unknown>).activeAttempt;
  if (!attempt || typeof attempt !== 'object') return null;
  const stream = (attempt as Record<string, unknown>).stream;
  if (!Array.isArray(stream)) return null;

  const pieces: string[] = [];
  const visit = (node: unknown, depth = 0) => {
    if (!node || depth > 3) return;
    if (typeof node === 'string') return;
    if (Array.isArray(node)) {
      node.forEach((entry) => visit(entry, depth + 1));
      return;
    }
    if (typeof node !== 'object') return;
    const chunk = node as Record<string, unknown>;
    const type = String(chunk.type ?? '');
    // 压缩后的增量 run：{ type: 'text-chunks', texts: [...] }
    if (type === 'text-chunks' && Array.isArray(chunk.texts)) {
      pieces.push(chunk.texts.filter((t): t is string => typeof t === 'string').join(''));
      return;
    }
    // 未压缩的原始 chunk：{ type: 'chunk', chunk: { type: 'text-delta', text } }
    if (type === 'chunk' && chunk.chunk && typeof chunk.chunk === 'object') {
      visit(chunk.chunk, depth + 1);
      return;
    }
    if (type === 'text-delta' && typeof chunk.text === 'string') {
      pieces.push(chunk.text);
      return;
    }
    if (type === 'text' && typeof chunk.text === 'string') {
      pieces.push(chunk.text);
      return;
    }
    if (chunk.delta && typeof chunk.delta === 'object') {
      const delta = chunk.delta as Record<string, unknown>;
      if (String(delta.type ?? '') === 'text-delta' && typeof delta.text === 'string') {
        pieces.push(delta.text);
        return;
      }
    }
    if (typeof chunk.textDelta === 'string') pieces.push(chunk.textDelta);
  };
  visit(stream);

  const turnRaw = (attempt as Record<string, unknown>).turn;
  return {
    text: pieces.join(''),
    turnId: typeof turnRaw === 'number' ? turnRaw : undefined,
  };
}

export function extractHistoryMessagesFromSnapshot(
  raw: unknown,
  serverUrl?: string,
  sessionId?: string
): ChatMessage[] {
  const results: ChatMessage[] = [];
  const seenKeys = new Set<string>();

  const pushMsg = (
    role: 'user' | 'assistant',
    rawText: string,
    ts?: unknown,
    idx?: number,
    attachments?: ChatAttachment[],
    stableId?: string,
    source?: unknown
  ) => {
    if (role === 'user' && isScheduledReminderPrompt(rawText, source)) return;
    const cleanedInput = role === 'user' ? stripAutoInjectedHeaders(rawText) : rawText;
    const trimmed = cleanedInput.trim();
    const hasAtts = Boolean(attachments && attachments.length > 0);
    if (!trimmed && !hasAtts) return;
    const dedupKey = stableId
      ? `id:${role}:${stableId}`
      : `${role}:${normalizeMessageFingerprint(trimmed)}:${idx ?? results.length}:${attachments?.length || 0}`;
    if (seenKeys.has(dedupKey)) return;
    seenKeys.add(dedupKey);
    const parsed = role === 'assistant' ? extractRelayCards(trimmed) : { cleanText: trimmed, cards: [], syncPayloads: [] };
    results.push({
      id: stableId || `hist-${role}-${results.length}-${Date.now().toString(36)}`,
      role,
      content: parsed.cleanText || (parsed.syncPayloads.length ? '已同步到 App' : trimmed),
      cards: parsed.cards.length > 0 ? parsed.cards : undefined,
      syncPayloads: parsed.syncPayloads.length > 0 ? parsed.syncPayloads : undefined,
      attachments: hasAtts ? attachments : undefined,
      timestamp: formatShortTime(ts),
    });
  };

  const walk = (node: unknown, depth = 0) => {
    if (!node || depth > 7) return;
    if (Array.isArray(node)) {
      node.forEach((entry, i) => {
        if (!entry || typeof entry !== 'object') return;
        const obj = entry as Record<string, unknown>;
        const dataObj = obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : null;
        const dataMessage =
          dataObj?.message && typeof dataObj.message === 'object'
            ? (dataObj.message as Record<string, unknown>)
            : null;
        const inner =
          dataMessage ||
          (obj.message && typeof obj.message === 'object' ? (obj.message as Record<string, unknown>) : null) ||
          (obj.event && typeof obj.event === 'object' ? (obj.event as Record<string, unknown>) : null) ||
          obj;
        const type =
          (typeof obj.type === 'string' && obj.type) ||
          (typeof inner.type === 'string' && inner.type) ||
          (typeof inner.kind === 'string' && inner.kind) ||
          '';

        // Support turn objects with paired prompt/response or user/assistant fields
        if (
          !inner.role &&
          (obj.prompt !== undefined || obj.userMessage !== undefined || obj.assistantMessage !== undefined)
        ) {
          const userPart = obj.userMessage ?? obj.prompt ?? obj.input;
          const asstPart = obj.assistantMessage ?? obj.response ?? obj.reply ?? obj.output;
          if (userPart) {
            const uText =
              typeof userPart === 'string'
                ? userPart
                : extractTextParts((userPart as Record<string, unknown>).content ?? userPart);
            if (uText) {
              const userSource = typeof userPart === 'object'
                ? (userPart as Record<string, unknown>).source
                : undefined;
              pushMsg('user', uText, obj.createdAt ?? obj.timestamp, i * 2, undefined, undefined, userSource ?? obj.source);
            }
          }
          if (asstPart) {
            const aText =
              typeof asstPart === 'string'
                ? asstPart
                : extractTextParts((asstPart as Record<string, unknown>).content ?? asstPart);
            const aAtts = extractMediaAttachments(asstPart, serverUrl, sessionId);
            if (aText || aAtts.length > 0) {
              pushMsg('assistant', aText, obj.updatedAt ?? obj.completedAt ?? obj.timestamp, i * 2 + 1, aAtts);
            }
          }
          if (userPart || asstPart) return;
        }

        const rawRole =
          (typeof inner.role === 'string' && inner.role.toLowerCase()) ||
          (typeof inner.sender === 'string' && inner.sender.toLowerCase()) ||
          (type.startsWith('user') ? 'user' : type.startsWith('assistant') ? 'assistant' : '');

        const normalizedRole: 'user' | 'assistant' | '' =
          rawRole === 'user' || rawRole === 'human'
            ? 'user'
            : rawRole === 'assistant' || rawRole === 'model' || rawRole === 'agent'
              ? 'assistant'
              : '';

        if (normalizedRole) {
          const text =
            extractTextParts(inner.content) ||
            (typeof inner.text === 'string' ? inner.text : '') ||
            (dataObj ? extractTextParts(dataObj.content) : '') ||
            extractTextParts(inner.parts);
          const atts = extractMediaAttachments(inner, serverUrl, sessionId);
          const stableId =
            (typeof inner.id === 'string' && inner.id) ||
            (typeof obj.id === 'string' && obj.id) ||
            undefined;
          pushMsg(
            normalizedRole,
            text,
            inner.createdAt ?? inner.timestamp ?? obj.timestamp,
            i,
            atts,
            stableId,
            inner.source ?? obj.source
          );
          return;
        }
        walk(entry, depth + 1);
      });
      return;
    }

    if (typeof node !== 'object') return;
    const obj = node as Record<string, unknown>;
    for (const key of [
      'messages',
      'entries',
      'events',
      'turns',
      'history',
      'items',
      'snapshot',
      'session',
      'transcript',
      'data',
      'payload',
      'value',
      'result',
    ]) {
      if (obj[key]) {
        walk(obj[key], depth + 1);
      }
    }
  };

  walk(raw);
  return results;
}

function messageFingerprintKey(m: ChatMessage): string {
  return `${m.role}:${normalizeMessageFingerprint(m.content)}:${m.attachments?.length || 0}`;
}

function messageTextKey(m: ChatMessage): string {
  const norm = normalizeMessageFingerprint(m.content);
  return norm ? `${m.role}:${norm}` : '';
}

function mergeAttachmentLists(
  existing?: ChatAttachment[],
  incoming?: ChatAttachment[]
): ChatAttachment[] | undefined {
  if (!incoming || incoming.length === 0) return existing;
  if (!existing || existing.length === 0) return incoming;

  const usedExisting = new Set<number>();
  const merged = incoming.map((inc, idx) => {
    let matchIdx = existing.findIndex(
      (ex, i) =>
        !usedExisting.has(i) &&
        ((inc.receiptId && ex.receiptId && inc.receiptId === ex.receiptId) ||
          (inc.filePath && ex.filePath && inc.filePath === ex.filePath) ||
          (inc.url && ex.url && inc.url === ex.url) ||
          (inc.name && ex.name && inc.name === ex.name))
    );
    if (matchIdx < 0 && existing.length === incoming.length && !usedExisting.has(idx)) {
      matchIdx = idx;
    }
    if (matchIdx < 0) return inc;
    usedExisting.add(matchIdx);
    const ex = existing[matchIdx];
    const exUsableDataUrl = ex.dataUrl && !ex.dataUrl.startsWith('blob:') ? ex.dataUrl : undefined;
    const incUsableDataUrl = inc.dataUrl && !inc.dataUrl.startsWith('blob:') ? inc.dataUrl : undefined;
    return {
      ...ex,
      ...inc,
      name: inc.name && !inc.name.startsWith('cloud-file.') ? inc.name : ex.name || inc.name,
      size: inc.size && inc.size !== '云端附件' ? inc.size : ex.size || inc.size,
      sizeBytes: inc.sizeBytes ?? ex.sizeBytes,
      mimeType: inc.mimeType || ex.mimeType,
      dataUrl: incUsableDataUrl || exUsableDataUrl || ex.dataUrl || inc.dataUrl,
      base64Data: inc.base64Data || ex.base64Data,
      url: inc.url || ex.url,
      receiptId: inc.receiptId || ex.receiptId,
      sessionId: inc.sessionId || ex.sessionId,
      filePath: inc.filePath || ex.filePath,
      rawFile: ex.rawFile || inc.rawFile,
      direction: ex.direction || inc.direction,
    };
  });

  // Keep any unmatched local attachments that were not echoed back in the remote payload
  existing.forEach((ex, i) => {
    if (!usedExisting.has(i)) merged.push(ex);
  });

  return merged;
}

/** 同一轮/同一句话的本地气泡与快照合并：保留本地元数据与附件预览，文本取更完整的一方。 */
function mergeChatMessage(existing: ChatMessage, incoming: ChatMessage): ChatMessage {
  // 快照里的 user 文本可能带着注入的 App 状态头/情境块；不先剥掉，它会因为「更长」而覆盖干净的本地气泡。
  const existingContent =
    existing.role === 'user' ? stripAutoInjectedHeaders(existing.content) : existing.content;
  const incomingContent =
    incoming.role === 'user' ? stripAutoInjectedHeaders(incoming.content) : incoming.content;
  return {
    ...existing,
    ...incoming,
    id: existing.id || incoming.id,
    content: incoming.replyReceipt || incomingContent.length >= existingContent.length
      ? incomingContent : existingContent,
    attachments: mergeAttachmentLists(existing.attachments, incoming.attachments),
    cards: incoming.cards?.length ? incoming.cards : existing.cards,
    syncPayloads: incoming.syncPayloads?.length ? incoming.syncPayloads : existing.syncPayloads,
    quote: incoming.quote || existing.quote,
    feedback: existing.feedback ?? incoming.feedback,
    thinking: incoming.thinking || existing.thinking,
    toolSteps: incoming.toolSteps?.length ? incoming.toolSteps : existing.toolSteps,
    streaming: incoming.streaming ?? existing.streaming,
    turnId: incoming.turnId ?? existing.turnId,
    seq: incoming.seq ?? existing.seq,
    replyReceipt: incoming.replyReceipt ?? existing.replyReceipt,
    connectionError: incoming.replyReceipt ? undefined : incoming.connectionError ?? existing.connectionError,
  };
}

/**
 * 合并快照与已有消息。turn 是身份单位：同一轮只保留一条 assistant 气泡，
 * 快照文本覆盖旧内容而不是追加；没有 turn id 的消息才退回 role+文本指纹去重。
 */
export function mergeHistoryLists(
  existing: ChatMessage[],
  incoming: ChatMessage[],
  preferIncomingOrder = false
): ChatMessage[] {
  existing = sanitizeChatMessages(existing);
  incoming = sanitizeChatMessages(incoming);
  if (incoming.length === 0) return existing;

  if (existing.length === 0) {
    const deduped: ChatMessage[] = [];
    const turnIndex = new Map<number, number>();
    for (const msg of incoming) {
      if (msg.role === 'assistant' && typeof msg.turnId === 'number' && turnIndex.has(msg.turnId)) {
        const idx = turnIndex.get(msg.turnId)!;
        deduped[idx] = mergeChatMessage(deduped[idx], msg);
        continue;
      }
      if (msg.role === 'assistant' && typeof msg.turnId === 'number') {
        turnIndex.set(msg.turnId, deduped.length);
      }
      deduped.push({ ...msg });
    }
    return deduped;
  }

  if (preferIncomingOrder) {
    // 以服务端快照顺序为准（它才是会话真实顺序），本地消息用于补元数据与本地图片附件预览
    const localUsed = new Set<number>();
    const localToResultIdx = new Map<number, number>();
    const findLocal = (msg: ChatMessage): { msg: ChatMessage; idx: number } | undefined => {
      if (msg.role === 'assistant' && typeof msg.turnId === 'number') {
        const idx = existing.findIndex(
          (m, i) => !localUsed.has(i) && m.role === 'assistant' && m.turnId === msg.turnId
        );
        if (idx >= 0) {
          localUsed.add(idx);
          return { msg: existing[idx], idx };
        }
      }
      const key = messageFingerprintKey(msg);
      const exactIdx = existing.findIndex(
        (m, i) => !localUsed.has(i) && messageFingerprintKey(m) === key
      );
      if (exactIdx >= 0) {
        localUsed.add(exactIdx);
        return { msg: existing[exactIdx], idx: exactIdx };
      }
      // 远端快照可能未回传用户附件（导致附件数为 0 而本地为 1+），退回按纯文本指纹对齐并保留附件
      const textKey = messageTextKey(msg);
      if (textKey) {
        const textIdx = existing.findIndex(
          (m, i) => !localUsed.has(i) && messageTextKey(m) === textKey
        );
        if (textIdx >= 0) {
          localUsed.add(textIdx);
          return { msg: existing[textIdx], idx: textIdx };
        }
      }
      // 纯图片/纯文件消息（无正文）：按附件名或顺序与本地纯附件用户消息对齐
      if (msg.role === 'user' && !textKey && msg.attachments?.length) {
        const attNames = new Set(msg.attachments.map((a) => a.name).filter(Boolean));
        let attIdx = existing.findIndex(
          (m, i) =>
            !localUsed.has(i) &&
            m.role === 'user' &&
            !messageTextKey(m) &&
            Boolean(m.attachments?.some((a) => attNames.has(a.name)))
        );
        if (attIdx < 0) {
          attIdx = existing.findIndex(
            (m, i) =>
              !localUsed.has(i) &&
              m.role === 'user' &&
              !messageTextKey(m) &&
              Boolean(m.attachments?.length)
          );
        }
        if (attIdx >= 0) {
          localUsed.add(attIdx);
          return { msg: existing[attIdx], idx: attIdx };
        }
      }
      return undefined;
    };

    const result = incoming.map((msg, resIdx) => {
      const local = findLocal(msg);
      if (local) {
        localToResultIdx.set(local.idx, resIdx);
        return mergeChatMessage(local.msg, msg);
      }
      return { ...msg };
    });

    // 服务端快照若完全省略了「仅发图片/文件、无文字」的用户回合，把这类本地附件气泡插回它原本对应的助手回复之前
    const insertions: Array<{ beforeResultIdx: number; msg: ChatMessage }> = [];
    const lastLocalIndex = existing.length - 1;
    existing.forEach((m, i) => {
      if (localUsed.has(i)) return;
      if (m.role === 'assistant' && m.streaming) return;
      if (m.role === 'user' && m.attachments?.length && !messageTextKey(m)) {
        let anchorIdx = -1;
        for (let next = i + 1; next < existing.length; next++) {
          const mapped = localToResultIdx.get(next);
          if (mapped !== undefined) {
            anchorIdx = mapped;
            break;
          }
        }
        if (anchorIdx >= 0) {
          insertions.push({ beforeResultIdx: anchorIdx, msg: { ...m } });
          return;
        }
        if (i === lastLocalIndex) {
          result.push({ ...m });
        }
        return;
      }
      if (m.role === 'user' && i === lastLocalIndex) {
        result.push({ ...m });
      }
    });

    // 从后往前插入，保持相对顺序且不偏移前面已算好的位置
    for (let k = insertions.length - 1; k >= 0; k--) {
      const { beforeResultIdx, msg } = insertions[k];
      result.splice(beforeResultIdx, 0, msg);
    }
    return result;
  }

  const merged = existing.map((m) => ({ ...m }));
  const turnIndex = new Map<number, number>();
  const fingerprintIndex = new Map<string, number[]>();
  const textKeyIndex = new Map<string, number[]>();
  merged.forEach((m, i) => {
    if (m.role === 'assistant' && typeof m.turnId === 'number') turnIndex.set(m.turnId, i);
    const key = messageFingerprintKey(m);
    const bucket = fingerprintIndex.get(key) || [];
    bucket.push(i);
    fingerprintIndex.set(key, bucket);
    const tKey = messageTextKey(m);
    if (tKey) {
      const tBucket = textKeyIndex.get(tKey) || [];
      tBucket.push(i);
      textKeyIndex.set(tKey, tBucket);
    }
  });

  let maxExistingTurn = merged.reduce(
    (max, m) => (typeof m.turnId === 'number' && m.turnId > max ? m.turnId : max),
    -1
  );
  const consumed = new Set<number>();
  for (const msg of incoming) {
    if (msg.role === 'assistant' && typeof msg.turnId === 'number' && turnIndex.has(msg.turnId)) {
      const idx = turnIndex.get(msg.turnId)!;
      merged[idx] = mergeChatMessage(merged[idx], msg);
      consumed.add(idx);
      continue;
    }
    const key = messageFingerprintKey(msg);
    const bucket = fingerprintIndex.get(key) || [];
    const match = bucket.find((idx) => !consumed.has(idx));
    if (match !== undefined) {
      merged[match] = mergeChatMessage(merged[match], msg);
      consumed.add(match);
      continue;
    }
    const tKey = messageTextKey(msg);
    if (tKey) {
      const tBucket = textKeyIndex.get(tKey) || [];
      const textMatch = tBucket.find((idx) => !consumed.has(idx));
      if (textMatch !== undefined) {
        merged[textMatch] = mergeChatMessage(merged[textMatch], msg);
        consumed.add(textMatch);
        continue;
      }
    }
    // streaming 占位气泡没有 turn id：让新到的最终气泡接管它，避免出现两条
    if (msg.role === 'assistant' && typeof msg.turnId === 'number') {
      const maxTurnSeen = merged.reduce(
        (acc, m) => (typeof m.turnId === 'number' && m.turnId > acc ? m.turnId : acc),
        -1
      );
      const placeholderIdx =
        msg.turnId > maxTurnSeen
          ? merged.findIndex(
              (m, idx) => !consumed.has(idx) && m.role === 'assistant' && m.streaming
            )
          : -1;
      if (placeholderIdx >= 0) {
        merged[placeholderIdx] = {
          ...mergeChatMessage(merged[placeholderIdx], msg),
          turnId: msg.turnId ?? merged[placeholderIdx].turnId,
          streaming: false,
        };
        consumed.add(placeholderIdx);
        if (typeof msg.turnId === 'number') {
          turnIndex.set(msg.turnId, placeholderIdx);
          maxExistingTurn = Math.max(maxExistingTurn, msg.turnId);
        }
        continue;
      }
    }
    if (msg.role === 'assistant' && typeof msg.turnId === 'number') {
      // 旧回合的重放：append 模式下直接丢弃，绝不再贴到会话末尾
      if (msg.turnId <= maxExistingTurn) continue;
      maxExistingTurn = msg.turnId;
      turnIndex.set(msg.turnId, merged.length);
    }
    fingerprintIndex.set(key, [...bucket, merged.length]);
    if (tKey) {
      const tBucket = textKeyIndex.get(tKey) || [];
      textKeyIndex.set(tKey, [...tBucket, merged.length]);
    }
    merged.push({ ...msg });
  }
  return merged;
}

/** Custom Relay endpoint; the server must record the receipt without running the Agent. */
export async function sendDshDeliveryAck(config: ConnectionConfig, ack: DeliveryAck): Promise<void> {
  const result = await callDshHttpUnary(config, 'session/ack', { request: ack }, undefined, 8000);
  if (!result || typeof result !== 'object' ||
      (result as { accepted?: unknown }).accepted !== true ||
      (result as { receiptId?: unknown }).receiptId !== ack.receiptId) {
    throw new Error('云端未确认消息接收回执');
  }
}

/** Stop the cloud Agent's active turn; cancelling `session/follow` only unsubscribes. */
export async function cancelDshSession(config: ConnectionConfig, sessionId: string): Promise<void> {
  const cleanId = sessionId.trim();
  if (!cleanId) throw new Error('缺少云端会话 ID，无法停止 Agent');
  // This command must not share the reply subscription's AbortSignal.
  const result = await callDshHttpUnary(
    config, 'session/cancel', { request: { sessionId: cleanId } }, undefined, 10000
  );
  if (!result || typeof result !== 'object' || (result as { accepted?: unknown }).accepted !== true) {
    throw new Error('云端未确认停止请求');
  }
}

/** 轻量探活/恢复用：读一次被动状态（单个 HTTP 请求，不常驻）。 */
export async function fetchDshSessionState(
  config: ConnectionConfig,
  sessionId: string,
  timeoutMs = 8000
): Promise<{ running: boolean; active: boolean; cursor: number; queueLength: number } | null> {
  try {
    const res = await callDshHttpUnary(
      config,
      'session/state',
      { request: { sessionId } },
      undefined,
      timeoutMs
    );
    const obj = res && typeof res === 'object' ? (res as Record<string, unknown>) : null;
    if (!obj) return null;
    const value =
      obj.value && typeof obj.value === 'object' ? (obj.value as Record<string, unknown>) : obj;
    const rawCursor = value.cursor;
    const cursor = typeof rawCursor === 'number' ? rawCursor : Number(rawCursor ?? 0);
    const queue = Array.isArray(value.queue) ? value.queue.length : 0;
    return {
      running: Boolean(value.running),
      active: Boolean(value.active),
      cursor: Number.isFinite(cursor) ? cursor : 0,
      queueLength: queue,
    };
  } catch {
    return null;
  }
}

/**
 * Loads historical messages for a specific remote sessionId by reading the initial
 * `session/follow` snapshot (with multi-frame accumulation) or HTTP unary fallbacks.
 */
export async function loadDshSessionHistory(
  config: ConnectionConfig,
  sessionId: string,
  requireSnapshot = false
): Promise<ChatMessage[]> {
  const cleanId = sessionId.trim();
  if (!cleanId) return [];

  const wsUrl = buildDshWsUrl(config.serverUrl, config.wsEndpoint);
  let receivedSnapshot = false;
  if (wsUrl) {
    const fromWs = await new Promise<ChatMessage[]>((resolve) => {
      let done = false;
      let ws: DshWebSocketLike | null = null;
      let collected: ChatMessage[] = [];
      let settleDebounce = 0;

      const finish = () => {
        if (done) return;
        done = true;
        window.clearTimeout(timer);
        window.clearTimeout(settleDebounce);
        if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
          try {
            ws.close(1000, 'history-loaded');
          } catch {
            // ignore
          }
        }
        resolve(collected);
      };

      // Give Cloudflare Tunnel + larger histories up to 5.5s to deliver opening snapshot frames
      const timer = window.setTimeout(finish, 5500);

      try {
        ws = createDshWebSocket(wsUrl);
      } catch {
        finish();
        return;
      }

      ws.onopen = () => {
        if (!ws) return;
        const mux = new SingleTurnMuxHelper(ws);
        mux.openStream(
          'session/follow',
          {
            request: {
              address: {
                kind: 'session',
                sessionId: cleanId,
              },
              assistantStream: true,
            },
          },
          {
            onItem: (item) => {
              if (item && typeof item === 'object' && ['snapshot', 'opening', 'init'].includes(String((item as Record<string, unknown>).type || (item as Record<string, unknown>).kind))) receivedSnapshot = true;
              const msgs = [
                ...extractMessagesFromFollowRecords(item, config.serverUrl, cleanId),
                ...extractHistoryMessagesFromSnapshot(item, config.serverUrl, cleanId),
              ];
              const snapStatus = inspectSnapshotStatus(item);
              if (msgs.length > 0 || receivedSnapshot) {
                collected = mergeHistoryLists(collected, msgs);
                window.clearTimeout(settleDebounce);
                const settleMs = receivedSnapshot ? (snapStatus === 'idle' ? 90 : 160) : 260;
                settleDebounce = window.setTimeout(finish, settleMs);
              } else if (snapStatus === 'idle' && collected.length > 0) {
                window.clearTimeout(settleDebounce);
                settleDebounce = window.setTimeout(finish, 90);
              }
            },
            onEnd: finish,
            onError: finish,
          }
        );
      };

      ws.onerror = finish;
      ws.onclose = finish;
    });

    if (fromWs.length > 0 || receivedSnapshot) return fromWs;
  }

  const httpCandidates: Array<{ endpoint: string; body: Record<string, unknown> }> = [
    { endpoint: 'session/get', body: { request: { sessionId: cleanId } } },
    {
      endpoint: 'session/get',
      body: { request: { address: { kind: 'session', sessionId: cleanId } } },
    },
    { endpoint: 'session/history', body: { request: { sessionId: cleanId } } },
    { endpoint: 'session/messages', body: { request: { sessionId: cleanId } } },
    { endpoint: 'session/snapshot', body: { request: { sessionId: cleanId } } },
  ];

  for (const candidate of httpCandidates) {
    try {
      const res = await callDshHttpUnary(config, candidate.endpoint, candidate.body, undefined, 6000);
      const msgs = mergeHistoryLists(
        extractMessagesFromFollowRecords(res, config.serverUrl, cleanId),
        extractHistoryMessagesFromSnapshot(res, config.serverUrl, cleanId)
      );
      if (msgs.length > 0) return msgs;
    } catch {
      // Try next candidate
    }
  }

  if (requireSnapshot) throw new Error('未能载入该会话，请检查 Session ID 和连接；当前会话保持不变');
  return [];
}

export interface DshLiveFollowUpdate {
  turnId?: number;
  /** 本轮当前已累计的文本（含快照恢复的基线） */
  liveText?: string;
  done?: boolean;
  replyReceipt?: ReplyReceiptTarget;
}

/**
 * 一次性接续一个正在运行的回合：把后续增量接到界面上，收到 turn/end 就结束。
 * 用于 App 被后台冻结/重载后，重新把「还在跑的那一轮」接回会话。
 * 不做轮询，也不重放历史；历史与最终内容由随后的 sync 负责。
 */
export function followDshSessionLive(
  config: ConnectionConfig,
  sessionId: string,
  onUpdate: (update: DshLiveFollowUpdate) => void,
  signal?: AbortSignal
): Promise<void> {
  const cleanId = sessionId.trim();
  const wsUrl = buildDshWsUrl(config.serverUrl, config.wsEndpoint);
  if (!cleanId || !wsUrl) return Promise.resolve();

  return new Promise((resolve, reject) => {
    let ws: DshWebSocketLike | null = null;
    let mux: SingleTurnMuxHelper | null = null;
    let streamId = '';
    let settled = false;
    let currentTurn: number | undefined;
    let accumulated = '';
    let connectTimer = 0;
    let endGraceTimer = 0;
    const receiptTracker = new ReplyCompletionTracker(config.serverUrl, cleanId);
    let completedReply: ReplyReceiptTarget | undefined;

    const watchdog = window.setTimeout(() => {
      onUpdate({ done: true });
      finish();
    }, 20 * 60_000);

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(connectTimer);
      window.clearTimeout(watchdog);
      window.clearTimeout(endGraceTimer);
      try {
        if (mux && streamId) mux.cancelStream(streamId);
      } catch {
        // ignore
      }
      try {
        ws?.close(1000, 'live-follow-done');
      } catch {
        // ignore
      }
      if (err) reject(err);
      else resolve();
    };

    if (signal) {
      if (signal.aborted) {
        finish();
        return;
      }
      signal.addEventListener('abort', () => finish(), { once: true });
    }

    connectTimer = window.setTimeout(
      () => finish(new Error('接续回合超时：WebSocket 未连上')),
      8000
    );

    try {
      ws = createDshWebSocket(wsUrl);
    } catch (err) {
      finish(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    ws.onopen = () => {
      if (settled || !ws) return;
      window.clearTimeout(connectTimer);
      mux = new SingleTurnMuxHelper(ws);
      streamId = mux.openStream(
        'session/follow',
        {
          request: {
            address: { kind: 'session', sessionId: cleanId },
            assistantStream: true,
          },
        },
        {
          onItem: (item) => {
            if (settled) return;
            const receipts = receiptTracker.observe(item);
            if (receipts.length > 0) completedReply = receipts[receipts.length - 1];
            for (const info of extractFollowEvents(item, config.serverUrl, cleanId)) {
              if (info.isSnapshot) {
                // 快照里的 assistantStream 是正在跑这一轮的已累计文本，用它接上
                const baseline = textFromAssistantStreamBaseline(item);
                if (baseline) {
                  if (typeof baseline.turnId === 'number') currentTurn = baseline.turnId;
                  if (baseline.text) accumulated = baseline.text;
                  onUpdate({ turnId: currentTurn, liveText: accumulated || undefined, done: false });
                  continue;
                }
                const completed = extractMessagesFromFollowRecords(item, config.serverUrl, cleanId)
                  .filter((message) => message.role === 'assistant').at(-1);
                if (completed?.replyReceipt && lastTurnMarkerFromRecords(item) === 'end') {
                  onUpdate({ turnId: completed.turnId, liveText: completed.content, done: true,
                    replyReceipt: completed.replyReceipt });
                  finish();
                  return;
                }
                // 没有进行中的 attempt：若快照已明确 idle 则快速收尾，否则给一个短窗口等排队回合 turn/start。
                if (lastTurnMarkerFromRecords(item) !== 'start') {
                  window.clearTimeout(endGraceTimer);
                  const graceMs = inspectSnapshotStatus(item) === 'idle' ? 450 : 4500;
                  endGraceTimer = window.setTimeout(() => {
                    onUpdate({ turnId: currentTurn, liveText: accumulated || undefined, done: true });
                    finish();
                  }, graceMs);
                }
                continue;
              }
              if (typeof info.turnStart === 'number') {
                currentTurn = info.turnStart;
                if (completedReply?.turnId !== currentTurn) completedReply = undefined;
                window.clearTimeout(endGraceTimer);
              }
              if (info.delta) {
                window.clearTimeout(endGraceTimer);
                accumulated += info.delta;
                onUpdate({ turnId: currentTurn, liveText: accumulated, done: false });
                continue;
              }
              if (info.fullText) {
                accumulated = info.fullText;
                onUpdate({ turnId: currentTurn, liveText: accumulated, done: false });
              }
              if (info.error) {
                finish(new Error(info.error));
                return;
              }
              if (info.done || info.idleSignal) {
                const receipt = completedReply?.turnId === (currentTurn ?? completedReply?.turnId)
                  ? completedReply : undefined;
                onUpdate({ turnId: currentTurn ?? receipt?.turnId, liveText: accumulated || undefined,
                  done: true, replyReceipt: receipt });
                finish();
                return;
              }
            }
          },
          onEnd: () => {
            onUpdate({ turnId: currentTurn, liveText: accumulated || undefined, done: true });
            finish();
          },
          onError: (msg) => finish(new Error(`接续回合失败：${msg}`)),
        }
      );
    };

    ws.onerror = () => finish(new Error('接续回合的 WebSocket 出错'));
    ws.onclose = () => {
      if (settled) return;
      onUpdate({ turnId: currentTurn, liveText: accumulated || undefined, done: true });
      finish();
    };
  });
}

export interface UploadedAttachmentReceipt {
  name: string;
  sizeBytes?: number;
  receiptId?: string;
  filePath?: string;
  url?: string;
  sessionId: string;
}

export interface StreamDshOptions {
  attachments?: ChatAttachment[];
  sessionIdOverride?: string;
  existingHistory?: ChatMessage[];
  onSessionResolved?: (sessionId: string) => void | Promise<void>;
  /** Reports cloud receipt/url metadata back so sent user attachments survive reloads & syncs. */
  onAttachmentsUploaded?: (uploads: UploadedAttachmentReceipt[]) => void;
  /** Explicit Stop action; ordinary subscription aborts must not cancel cloud work. */
  onStopReady?: (stop: () => Promise<void>) => void;
}

function buildTextWithFileAttachments(prompt: string, attachments?: ChatAttachment[]): string {
  if (!attachments || attachments.length === 0) return prompt;
  const textBlocks: string[] = [];
  for (const att of attachments) {
    if (att.textContent) {
      textBlocks.push(
        `[附件文件: ${att.name} (${att.size})]\n\`\`\`\n${att.textContent.slice(0, 60000)}\n\`\`\``
      );
    }
  }
  if (textBlocks.length === 0) return prompt;
  return `${prompt}\n\n${textBlocks.join('\n\n')}`;
}

function extractBase64Payload(att: ChatAttachment): string {
  if (att.base64Data) return att.base64Data;
  if (att.dataUrl && att.dataUrl.startsWith('data:')) {
    const idx = att.dataUrl.indexOf(',');
    return idx >= 0 ? att.dataUrl.slice(idx + 1) : att.dataUrl;
  }
  return '';
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const str = String(reader.result || '');
      const comma = str.indexOf(',');
      resolve(comma >= 0 ? str.slice(comma + 1) : str);
    };
    reader.onerror = () => reject(new Error(`读取文件「${file.name}」失败`));
    reader.readAsDataURL(file);
  });
}

async function resolveAttachmentBase64(att: ChatAttachment): Promise<string> {
  // Always prefer rawFile over dataUrl so lightweight local preview thumbnails never downgrade uploads
  if (att.rawFile) {
    return fileToBase64(att.rawFile);
  }
  const existing = extractBase64Payload(att);
  if (existing) return existing;
  if (att.dataUrl && att.dataUrl.startsWith('blob:')) {
    const res = await fetch(att.dataUrl);
    const blob = await res.blob();
    return fileToBase64(new File([blob], att.name || 'attachment.bin', { type: att.mimeType }));
  }
  return '';
}

function estimateAttachmentBytes(att: ChatAttachment): number {
  if (typeof att.sizeBytes === 'number' && att.sizeBytes > 0) return att.sizeBytes;
  if (att.rawFile) return att.rawFile.size;
  const b64 = extractBase64Payload(att);
  if (b64) return Math.round((b64.length * 3) / 4);
  return 0;
}

interface UploadResult {
  receiptId?: string;
  filePath?: string;
  url?: string;
  diagnostic?: string;
  fatal?: boolean;
}

function findUploadResultInPayload(node: unknown, depth = 0): UploadResult | null {
  if (!node || typeof node !== 'object' || depth > 5) return null;
  const obj = node as Record<string, unknown>;

  const receiptId =
    (typeof obj.receiptId === 'string' && obj.receiptId) ||
    (typeof obj.attachmentId === 'string' && obj.attachmentId) ||
    (typeof obj.fileId === 'string' && obj.fileId) ||
    (typeof obj.receipt === 'string' && obj.receipt) ||
    (typeof obj.id === 'string' && obj.id && !obj.sessionId ? obj.id : undefined) ||
    undefined;

  const filePath =
    (typeof obj.filePath === 'string' && obj.filePath) ||
    (typeof obj.savedPath === 'string' && obj.savedPath) ||
    (typeof obj.path === 'string' && obj.path) ||
    undefined;

  const url =
    (typeof obj.downloadUrl === 'string' && obj.downloadUrl) ||
    (typeof obj.fileUrl === 'string' && obj.fileUrl) ||
    (typeof obj.url === 'string' && obj.url) ||
    (typeof obj.uri === 'string' && obj.uri) ||
    undefined;

  if (receiptId || filePath || url) {
    return { receiptId, filePath, url };
  }

  for (const nestedKey of ['payload', 'result', 'value', 'data', 'receipt', 'file', 'attachment']) {
    if (obj[nestedKey] && typeof obj[nestedKey] === 'object') {
      const found = findUploadResultInPayload(obj[nestedKey], depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Streams a raw File/Blob/FormData via XMLHttpRequest with real-time upload progress,
 * exact Content-Length, and dynamic timeout (no base64 memory bloat).
 */
function xhrPostBinary(
  url: string,
  body: Blob | FormData,
  contentType: string | null,
  timeoutMs: number,
  signal?: AbortSignal,
  onProgress?: (loaded: number, total: number) => void
): Promise<{ status: number; ok: boolean; text: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.timeout = timeoutMs;
    if (contentType) {
      xhr.setRequestHeader('Content-Type', contentType);
    }

    const onAbort = () => {
      xhr.abort();
      const abortErr = new Error('已取消上传');
      abortErr.name = 'AbortError';
      reject(abortErr);
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    if (onProgress && xhr.upload) {
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && ev.total > 0) {
          onProgress(ev.loaded, ev.total);
        }
      };
    }

    xhr.onload = () => {
      cleanup();
      resolve({
        status: xhr.status,
        ok: xhr.status >= 200 && xhr.status < 300,
        text: typeof xhr.responseText === 'string' ? xhr.responseText : '',
      });
    };

    xhr.ontimeout = () => {
      cleanup();
      reject(new Error(`上传超时（${Math.round(timeoutMs / 1000)}s）`));
    };

    xhr.onerror = () => {
      cleanup();
      reject(new Error('NETWORK_OR_CORS_ERROR'));
    };

    xhr.send(body);
  });
}

const HTTP_413_HINT =
  'HTTP 413 文件体积超出服务端/反代限制（若云端使用 Nginx 反代，默认 client_max_body_size 仅 1MB，请在 Nginx 配置中添加 client_max_body_size 100m; 并 reload）';

/**
 * Uploads any image or arbitrary binary file (PDF, Word, Excel, PPT, ZIP, audio, video, etc.)
 * using the exact official DeepSeek Harness raw-byte route:
 *   POST /api/session/uploadFileBinary?sessionId=<id>&name=<leafName>
 *   Content-Type: application/octet-stream
 *   <raw file bytes>
 * Streams native File objects directly on Web (zero base64 overhead, live progress, 60-180s timeout).
 */
async function uploadAttachmentToDsh(
  config: ConnectionConfig,
  sessionId: string,
  att: ChatAttachment,
  signal?: AbortSignal,
  onProgress?: (loaded: number, total: number) => void
): Promise<UploadResult> {
  const base = config.serverUrl.trim().replace(/\/+$/, '');
  const hasPayload = Boolean(att.rawFile || att.base64Data || att.dataUrl);
  if (!base || !hasPayload) return { diagnostic: '附件数据为空', fatal: true };

  const mimeType = att.mimeType || inferMimeTypeFromName(att.name || 'attachment.bin');
  const filename = (att.name || 'attachment.bin').replace(/^.*[\\/]/, '');
  const byteSize = estimateAttachmentBytes(att);
  // Dynamic timeout: 60s baseline + ~2s per 100KB, capped at 180s
  const uploadTimeoutMs = Math.min(
    180_000,
    Math.max(60_000, 45_000 + Math.ceil(byteSize / 102_400) * 2000)
  );

  // Official DSH (@deepseek-ai/dsh-client-file-upload) uses `sessionId` and `name`
  const officialQuery = new URLSearchParams({
    sessionId,
    name: filename,
  }).toString();

  const cachedPrefix = unaryPrefixCache.get(base);
  const prefixes = cachedPrefix
    ? [cachedPrefix, cachedPrefix === '/api' ? '/api/remote' : '/api']
    : ['/api', '/api/remote'];

  const nativeAvailable = isNativeDshSocketAvailable();
  let cachedBase64: string | null = null;
  const getBase64 = async (): Promise<string> => {
    if (cachedBase64 === null) {
      cachedBase64 = await resolveAttachmentBase64(att);
    }
    return cachedBase64;
  };

  let cachedBlob: Blob | null = att.rawFile || null;
  const getRawBlob = async (): Promise<Blob> => {
    if (cachedBlob) return cachedBlob;
    const b64 = await getBase64();
    const bytes = base64ToUint8Array(b64);
    cachedBlob = new Blob([bytes as unknown as BlobPart], { type: mimeType });
    return cachedBlob;
  };

  // Official DSH uploadFileBinary strictly expects raw binary with Content-Type: application/octet-stream
  const modes: Array<'raw' | 'multipart'> = ['raw', 'multipart'];
  let lastDiag = '';

  for (const prefix of prefixes) {
    const urlWithQuery = `${base}${prefix}/session/uploadFileBinary?${officialQuery}`;
    let routeNotFound = false;

    for (const mode of modes) {
      if (signal?.aborted) {
        const abortErr = new Error('已取消上传');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      try {
        // 1. Native Android APK path via OkHttp (with 60-180s write/read timeout)
        if (nativeAvailable) {
          const base64Data = await getBase64();
          if (!base64Data) return { diagnostic: '无法读取附件二进制数据', fatal: true };
          const nativeRes = await uploadBinaryNativeIfAvailable({
            url: urlWithQuery,
            base64Data,
            mimeType: mode === 'raw' ? 'application/octet-stream' : mimeType,
            filename,
            sessionId,
            mode,
            timeoutMs: uploadTimeoutMs,
          });

          if (nativeRes) {
            if (nativeRes.ok && nativeRes.body) {
              try {
                const parsed = JSON.parse(nativeRes.body);
                const found = findUploadResultInPayload(parsed);
                if (found) {
                  unaryPrefixCache.set(base, prefix);
                  return found;
                }
              } catch {
                // ignore non-json
              }
            }
            const snippet = nativeRes.body ? ` ${nativeRes.body.slice(0, 140)}` : '';
            lastDiag = `${prefix}/session/uploadFileBinary (${mode}) -> HTTP ${nativeRes.status}${snippet}`;
            if (nativeRes.status === 404 || nativeRes.status === 405) {
              routeNotFound = true;
              break;
            }
            if (nativeRes.status === 413) {
              return { diagnostic: HTTP_413_HINT, fatal: true };
            }
            if (nativeRes.status === 401 || nativeRes.status === 403) {
              return { diagnostic: `HTTP ${nativeRes.status} 上传被服务端拒绝${snippet}`, fatal: true };
            }
            continue;
          }
        }

        // 2. Standard Web/PWA path via XMLHttpRequest streaming raw File/Blob directly
        const blob = await getRawBlob();
        let res: { status: number; ok: boolean; text: string };
        if (mode === 'raw') {
          res = await xhrPostBinary(
            urlWithQuery,
            blob,
            'application/octet-stream',
            uploadTimeoutMs,
            signal,
            onProgress
          );
        } else {
          const form = new FormData();
          form.append('sessionId', sessionId);
          form.append('name', filename);
          form.append('file', blob, filename);
          res = await xhrPostBinary(urlWithQuery, form, null, uploadTimeoutMs, signal, onProgress);
        }

        if (res.ok) {
          try {
            const parsed = JSON.parse(res.text);
            const found = findUploadResultInPayload(parsed);
            if (found) {
              unaryPrefixCache.set(base, prefix);
              return found;
            }
          } catch {
            // ignore
          }
        }
        const snippet = res.text ? ` ${res.text.slice(0, 140)}` : '';
        lastDiag = `${prefix}/session/uploadFileBinary (${mode}) -> HTTP ${res.status}${snippet}`;
        if (res.status === 404 || res.status === 405) {
          routeNotFound = true;
          break;
        }
        if (res.status === 413) {
          return { diagnostic: HTTP_413_HINT, fatal: true };
        }
        if (res.status === 401 || res.status === 403) {
          return { diagnostic: `HTTP ${res.status} 上传被服务端拒绝${snippet}`, fatal: true };
        }
      } catch (err) {
        if ((err as Error).name === 'AbortError' && signal?.aborted) throw err;
        const rawErrMsg = err instanceof Error ? err.message : '网络异常';
        if (rawErrMsg === 'NETWORK_OR_CORS_ERROR') {
          const msg =
            byteSize > 1_000_000
              ? '上传被中断或触发反代体积限制（浏览器下 Nginx 默认 1MB 限制返回的 413 无 CORS 头也会表现为网络错误，请检查 Nginx client_max_body_size 或改用 Android APK 直连）'
              : '网络中断或跨域被拦截（请检查 Cloudflare Tunnel 与源站状态）';
          lastDiag = `${prefix}/session/uploadFileBinary (${mode}) -> ${msg}`;
          if (byteSize > 1_000_000) {
            return { diagnostic: lastDiag, fatal: true };
          }
        } else {
          lastDiag = `${prefix}/session/uploadFileBinary (${mode}) -> ${rawErrMsg}`;
          if (byteSize > 1_500_000 && lastDiag.includes('超时')) {
            return { diagnostic: lastDiag, fatal: true };
          }
        }
      }
    }

    if (!routeNotFound) {
      break;
    }
  }

  // Fallback: try unary JSON uploadFile RPC ONLY for small files (<= 2 MB)
  if (byteSize <= 2 * 1024 * 1024) {
    const base64Data = await getBase64();
    if (base64Data) {
      const unaryPayloads: Array<Record<string, unknown>> = [
        { sessionId, name: filename, mediaType: mimeType, data: base64Data },
        { sessionId, filename, mimeType, dataBase64: base64Data },
      ];
      for (const req of unaryPayloads) {
        try {
          const unaryRes = await callDshHttpUnary(
            config,
            'session/uploadFile',
            { request: req },
            signal,
            25000
          );
          const found = findUploadResultInPayload(unaryRes);
          if (found) return found;
        } catch (err) {
          const msg = err instanceof Error ? err.message : '';
          if (msg.includes('413')) {
            return { diagnostic: HTTP_413_HINT, fatal: true };
          }
          if (msg.includes('404') || msg.includes('405') || msg.includes('超时')) {
            break;
          }
        }
      }
    }
  }

  return { diagnostic: lastDiag || '二进制上传接口不可用' };
}

interface UploadedAttachmentEntry {
  receiptId?: string;
  filePath?: string;
  url?: string;
  att: ChatAttachment;
}

interface PromptPayloadCandidate {
  content: Record<string, unknown>[];
  submittedAttachments?: Record<string, unknown>[];
}

function buildMultimodalContentCandidates(
  prompt: string,
  attachments?: ChatAttachment[],
  uploadedEntries?: UploadedAttachmentEntry[]
): PromptPayloadCandidate[] {
  const baseText = buildTextWithFileAttachments(prompt, attachments);
  const mediaAttachments = (attachments || []).filter(
    (att) => !att.textContent && Boolean(att.rawFile || att.base64Data || att.dataUrl)
  );

  if (mediaAttachments.length === 0) {
    return [{ content: [{ type: 'text', text: baseText }] }];
  }

  // Append server-side file path / URL notes when upload returned a path or download URL
  const pathNotes = (uploadedEntries || [])
    .filter((e) => e.filePath || e.url)
    .map(
      (e) =>
        `[已上传附件: ${e.att.name} (${e.att.mimeType}, ${e.att.size})${
          e.filePath ? ` · 云端路径: ${e.filePath}` : ''
        }${e.url ? ` · 链接: ${e.url}` : ''}]`
    );
  const combinedText = pathNotes.length > 0 ? `${baseText}\n\n${pathNotes.join('\n')}` : baseText;

  const candidates: PromptPayloadCandidate[] = [];
  const receiptEntries = (uploadedEntries || []).filter((e) => Boolean(e.receiptId));
  const allAreImages = mediaAttachments.every((a) => a.mimeType.startsWith('image/'));

  // #1 Official DeepSeek Harness format: staged receiptId via POST /api/session/uploadFileBinary
  // Works for BOTH images and arbitrary files (PDF, Word, Excel, PPT, ZIP, audio, video, etc.)
  if (receiptEntries.length === mediaAttachments.length) {
    const fileParts = receiptEntries.map((r) => ({ type: 'file', receiptId: r.receiptId }));
    candidates.push(
      { content: [...fileParts, { type: 'text', text: combinedText }] },
      { content: [{ type: 'text', text: combinedText }, ...fileParts] },
      { content: [{ type: 'text', text: combinedText }], submittedAttachments: fileParts }
    );
  } else if (pathNotes.length === mediaAttachments.length) {
    candidates.push({ content: [{ type: 'text', text: combinedText }] });
  }

  // #2 Official DeepSeek Harness inline image parts (`mediaType` + `data` + `name`)
  if (allAreImages) {
    const officialInlineImages = mediaAttachments.map((att) => ({
      type: 'image',
      mediaType: att.mimeType,
      data: extractBase64Payload(att),
      name: att.name,
    }));
    candidates.push(
      { content: [{ type: 'text', text: combinedText }, ...officialInlineImages] },
      { content: [{ type: 'text', text: combinedText }], submittedAttachments: officialInlineImages },
      {
        content: [
          { type: 'text', text: combinedText },
          ...mediaAttachments.map((att) => ({
            type: 'image',
            mediaType: att.mimeType,
            data: extractBase64Payload(att),
          })),
        ],
      },
      {
        content: [
          { type: 'text', text: combinedText },
          ...mediaAttachments.map((att) => ({
            type: 'image',
            mimeType: att.mimeType,
            data: extractBase64Payload(att),
          })),
        ],
      },
      {
        content: [
          { type: 'text', text: combinedText },
          ...mediaAttachments.map((att) => {
            const b64 = extractBase64Payload(att);
            return {
              type: 'image_url',
              image_url: {
                url:
                  att.dataUrl && att.dataUrl.startsWith('data:')
                    ? att.dataUrl
                    : b64
                      ? `data:${att.mimeType};base64,${b64}`
                      : '',
              },
            };
          }),
        ],
      }
    );
  } else if (receiptEntries.length < mediaAttachments.length) {
    // Non-image binary files when uploadFileBinary was unavailable: try structured file parts
    candidates.push(
      {
        content: [
          { type: 'text', text: combinedText },
          ...mediaAttachments.map((att) =>
            att.mimeType.startsWith('image/')
              ? {
                  type: 'image',
                  mediaType: att.mimeType,
                  data: extractBase64Payload(att),
                  name: att.name,
                }
              : {
                  type: 'file',
                  name: att.name,
                  filename: att.name,
                  mediaType: att.mimeType,
                  data: extractBase64Payload(att),
                }
          ),
        ],
      },
      {
        content: [
          { type: 'text', text: combinedText },
          ...mediaAttachments.map((att) =>
            att.mimeType.startsWith('image/')
              ? {
                  type: 'image',
                  mimeType: att.mimeType,
                  data: extractBase64Payload(att),
                }
              : {
                  type: 'file',
                  filename: att.name,
                  mimeType: att.mimeType,
                  data: extractBase64Payload(att),
                }
          ),
        ],
      }
    );
  }

  return candidates;
}

/**
 * Full DeepSeek Harness Typert Gateway conversation turn:
 * 1. Unary HTTP POST `session/create` to obtain/reuse `sessionId`
 * 2. Upload any images or arbitrary files BEFORE opening WS follow
 * 3. Stream WS `/api/remote.mux` `session/follow` (`assistantStream: true`) to subscribe to live chunks & media
 * 4. Unary HTTP POST `session/prompt` (with automatic multimodal & arbitrary-file adaptation)
 */
export function streamDshMuxReply(
  prompt: string,
  config: ConnectionConfig,
  onChunk: (chunk: AgentReplyChunk) => void,
  signal?: AbortSignal,
  options?: StreamDshOptions
): Promise<void> {
  if (signal?.aborted) {
    const error = new Error('已取消请求');
    error.name = 'AbortError';
    return Promise.reject(error);
  }
  const wsUrl = buildDshWsUrl(config.serverUrl, config.wsEndpoint);
  if (!wsUrl) {
    return Promise.reject(new Error('请先在连接配置中填写 DeepSeek Harness 地址。'));
  }

  const promptEndpoint = (config.rpcMethod?.trim() || 'session/prompt').replace(/\./g, '/');
  const cacheKey = `${config.serverUrl.trim()}::${config.workspace.trim()}`;

  return new Promise((resolve, reject) => {
    let settled = false;
    let wsOpened = false;
    let diagnosingError = false;
    let promptSubmitted = false;
    let resolvedSessionId = '';
    let promptSubmission: Promise<void> | null = null;
    let stopRequested = false;
    let stopInFlight: Promise<void> | null = null;
    let receiptTracker: ReplyCompletionTracker | null = null;
    let completedReply: ReplyReceiptTarget | undefined;
    let accumulated = '';
    let recoveredCards: InteractiveCard[] = [];
    let recoveredSyncPayloads: AgentAppSyncPayload[] = [];
    let accumulatedThinking = '';
    const toolStepsMap = new Map<string, AgentToolStep>();
    const receivedAttachments: ChatAttachment[] = [];
    const receivedAttKeys = new Set<string>();
    const startedAt = performance.now();
    let ws: DshWebSocketLike | null = null;
    let mux: SingleTurnMuxHelper | null = null;
    let followStreamId: string | null = null;
    let sawPostPromptEvent = false;
    let reconnectAttempts = 0;
    const MAX_RECONNECT_ATTEMPTS = 12;
    let reconnectTimer = 0;
    let connectTimer = 0;
    let frameWatchdogTimer = 0;
    let lastDeltaChunk = '';
    let lastDeltaAt = 0;
    let currentTurnId: number | undefined;
    // Reconnect recovery: turn-aware baseline, one-shot probe, bounded polling fallback.
    // 先用本地已有消息的最大 turn 兜底，避免预订阅快照迟到/缺失时把旧回合当成「本轮」。
    let baselineMaxTurn = (options?.existingHistory || []).reduce(
      (max, m) => (typeof m.turnId === 'number' && m.turnId > max ? m.turnId : max),
      -1
    );
    let reconnectLiveFrames = 0;
    let reconnectSnapshotSeen = false;
    let fallbackTimer = 0;
    let fallbackActive = false;
    let fallbackInFlight = false;
    let fallbackAttempts = 0;
    let fallbackLastCursor = -1;

    // Pre-turn baseline for strict deduplicated recovery if WS disconnects mid-turn
    const localPriorAssistant = (options?.existingHistory || []).filter(
      (m) => m.role === 'assistant' && m.content.trim().length > 0
    );
    let baselineAssistantCount = localPriorAssistant.length;
    let baselineLastAssistantSig =
      localPriorAssistant.length > 0
        ? normalizeMessageFingerprint(localPriorAssistant[localPriorAssistant.length - 1].content)
        : '';

    const appendReceivedAttachments = (atts?: ChatAttachment[]) => {
      if (!atts || atts.length === 0) return false;
      let added = false;
      for (const att of atts) {
        const key = `${att.receiptId || ''}|${att.url || ''}|${att.filePath || ''}|${att.name}|${att.dataUrl?.slice(0, 48) || ''}`;
        if (!receivedAttKeys.has(key)) {
          receivedAttKeys.add(key);
          receivedAttachments.push(att);
          added = true;
        }
      }
      return added;
    };

    const emitUpdate = (done: boolean) => {
      if (settled) return;
      const { cleanText, cards, syncPayloads } = extractRelayCards(accumulated);
      const effectiveCards = cards.length ? cards : recoveredCards;
      const effectiveSync = syncPayloads.length ? syncPayloads : recoveredSyncPayloads;
      const steps = Array.from(toolStepsMap.values()).map((s) =>
        done && s.status === 'running' ? { ...s, status: 'done' as const } : s
      );
      onChunk({
        turnId: currentTurnId,
        ...(done && completedReply ? { replyReceipt: completedReply, turnId: completedReply.turnId } : {}),
        text: done
          ? cleanText ||
            (effectiveSync.length ? '已同步到 App' : accumulated) ||
            (receivedAttachments.length > 0 ? '已为你发送以下文件：' : '（Agent 已完成本轮回复）')
          : cleanText,
        cards: effectiveCards,
        syncPayloads: effectiveSync.length > 0 ? effectiveSync : undefined,
        attachments: receivedAttachments.length > 0 ? [...receivedAttachments] : undefined,
        thinking: accumulatedThinking || undefined,
        toolSteps: steps.length > 0 ? steps : undefined,
        elapsedMs: Math.round(performance.now() - startedAt),
        done,
      });
    };

    const closeActiveSocket = () => {
      window.clearTimeout(connectTimer);
      if (mux && followStreamId) {
        mux.cancelStream(followStreamId);
      }
      followStreamId = null;
      mux = null;
      if (ws) {
        const oldWs = ws;
        ws = null;
        oldWs.onopen = null;
        oldWs.onmessage = null;
        oldWs.onerror = null;
        oldWs.onclose = null;
        if (oldWs.readyState === WebSocket.OPEN || oldWs.readyState === WebSocket.CONNECTING) {
          try {
            oldWs.close(1000, 'turn-complete');
          } catch {
            // ignore
          }
        }
      }
    };

    const cleanup = () => {
      window.clearTimeout(reconnectTimer);
      window.clearTimeout(frameWatchdogTimer);
      frameWatchdogTimer = 0;
      window.clearTimeout(fallbackTimer);
      fallbackTimer = 0;
      fallbackActive = false;
      closeActiveSocket();
    };

    /** 长时间（5 分钟）没有任何帧：多半是半死连接，主动重连一次（不是轮询）。 */
    const resetFrameWatchdog = () => {
      window.clearTimeout(frameWatchdogTimer);
      frameWatchdogTimer = 0;
      if (settled || !promptSubmitted) return;
      frameWatchdogTimer = window.setTimeout(() => {
        frameWatchdogTimer = 0;
        if (settled || !promptSubmitted || reconnectTimer) return;
        scheduleReconnect('长时间没有收到任何数据');
      }, 300_000);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    options?.onStopReady?.(() => {
      if (stopInFlight) return stopInFlight;
      stopRequested = true;
      stopInFlight = (async () => {
        // If Stop races prompt admission, wait for it before cancelling. Otherwise a
        // late session/prompt could start a new turn after session/cancel returned.
        const pending = promptSubmission;
        if (pending) {
          try { await pending; } catch { /* Still cancel: a lost reply can hide acceptance. */ }
          await cancelDshSession(config, resolvedSessionId);
        }
        const abortErr = new Error('已手动停止生成');
        abortErr.name = 'AbortError';
        fail(abortErr);
      })().finally(() => {
        stopRequested = false;
        stopInFlight = null;
      });
      return stopInFlight;
    });

    if (signal) {
      signal.addEventListener(
        'abort',
        () => {
          const abortErr = new Error('已手动停止生成');
          abortErr.name = 'AbortError';
          fail(abortErr);
        },
        { once: true }
      );
    }

    const mediaAttachments = (options?.attachments || []).filter(
      (att) => !att.textContent && Boolean(att.rawFile || att.base64Data || att.dataUrl)
    );
    const hasMedia = mediaAttachments.length > 0;
    const allImages = hasMedia && mediaAttachments.every((a) => a.mimeType.startsWith('image/'));
    let lastUploadDiagnostic = '';

    /**
     * Checks a remote snapshot/history list against our pre-turn baseline and
     * applies any newer assistant reply idempotently (replacing `accumulated` instead of appending).
     */
    const reconcileRecoveredHistory = (
      msgs: ChatMessage[],
      snapshotStatus: 'idle' | 'busy' | 'unknown'
    ): boolean => {
      const assistantMsgs = msgs.filter(
        (m) => m.role === 'assistant' && (m.content.trim().length > 0 || (m.attachments?.length ?? 0) > 0)
      );
      if (assistantMsgs.length === 0) return false;
      const latest = assistantMsgs[assistantMsgs.length - 1];
      const latestSig = normalizeMessageFingerprint(latest.content);
      // 有 turn id 时只认「本轮之后」的回复，避免把快照里的历史回放当成新消息。
      const isNewReply =
        typeof latest.turnId === 'number'
          ? latest.turnId > baselineMaxTurn
          : assistantMsgs.length > baselineAssistantCount ||
            (latestSig.length > 0 && latestSig !== baselineLastAssistantSig);

      if (!isNewReply) return false;

      // Replace authoritatively (NEVER +=) so reconnecting never duplicates text.
      // 注意：不要在这里推进 baselineMaxTurn，否则同一轮后续再拉快照会被误判成「旧消息」。
      if (latest.content && (latest.replyReceipt || !accumulated || latest.content.length >= accumulated.length)) {
        accumulated = latest.content;
      }
      if (latest.attachments?.length) {
        appendReceivedAttachments(latest.attachments);
      }
      currentTurnId = latest.turnId ?? currentTurnId;
      completedReply = latest.replyReceipt;
      recoveredCards = latest.cards || [];
      recoveredSyncPayloads = latest.syncPayloads || [];

      if (toolStepsMap.has('relay-reconnect')) {
        toolStepsMap.set('relay-reconnect', {
          id: 'relay-reconnect',
          name: '已自动重连并同步最新回复',
          status: 'done',
        });
      }

      if (snapshotStatus === 'idle') {
        emitUpdate(true);
        succeed();
        return true;
      }
      emitUpdate(false);
      return false;
    };

    const handleLiveFollowItem = (item: unknown, isReconnectedSocket: boolean) => {
      if (settled) return;
      const receipts = receiptTracker?.observe(item) || [];
      const receipt = receipts.at(-1);
      if (sawPostPromptEvent && receipt && receipt.turnId > baselineMaxTurn) completedReply = receipt;
      const events = extractFollowEvents(item, config.serverUrl, resolvedSessionId);

      for (const info of events) {
        if (info.isSnapshot) {
          // 快照里真正的历史/本轮文本在 records 里（walker 解析不到 follow snapshot）；
          // 这里用 turn 归并后的消息，后续再由 baselineMaxTurn 过滤掉旧回合。
          const snapMsgs = extractMessagesFromFollowRecords(
            item,
            config.serverUrl,
            resolvedSessionId
          );
          if (!promptSubmitted) {
            // Capture exact server-side baseline BEFORE submitting the new prompt
            baselineMaxTurn = Math.max(baselineMaxTurn, latestTurnIdFromRecords(item));
            const priorAsst = snapMsgs.filter(
              (m) => m.role === 'assistant' && m.content.trim().length > 0
            );
            if (priorAsst.length > 0) {
              baselineAssistantCount = Math.max(baselineAssistantCount, priorAsst.length);
              baselineLastAssistantSig = normalizeMessageFingerprint(
                priorAsst[priorAsst.length - 1].content
              );
            }
          } else if (isReconnectedSocket) {
            // 快照本身带着当前进行中回合的增量文本，先把它补回界面
            const streamBaseline = textFromAssistantStreamBaseline(item);
            if (
              streamBaseline &&
              streamBaseline.text &&
              (streamBaseline.turnId === undefined || streamBaseline.turnId > baselineMaxTurn) &&
              streamBaseline.text.length >= accumulated.length
            ) {
              accumulated = streamBaseline.text;
              emitUpdate(false);
            }
            const snapStatus = inspectSnapshotStatus(item);
            if (reconcileRecoveredHistory(snapMsgs, snapStatus)) {
              return;
            }
            if (!reconnectSnapshotSeen) {
              reconnectSnapshotSeen = true;
              startReconnectRecovery();
            }
          }
          continue;
        }

        if (!sawPostPromptEvent) continue;

        if (typeof info.turnStart === 'number') {
          currentTurnId = info.turnStart;
          if (completedReply?.turnId !== currentTurnId) completedReply = undefined;
        }

        if (promptSubmitted) {
          reconnectLiveFrames += 1;
          if (fallbackActive) stopFallbackPolling();
          if (isReconnectedSocket && reconnectAttempts > 0) {
            reconnectAttempts = 0;
          }
          if (isReconnectedSocket) {
            const reconnectStep = toolStepsMap.get('relay-reconnect');
            if (reconnectStep && reconnectStep.status === 'running') {
              toolStepsMap.set('relay-reconnect', {
                id: 'relay-reconnect',
                name: '已自动重连，继续接收回复',
                status: 'done',
              });
              emitUpdate(false);
            }
          }
        }

        if (info.error) {
          fail(new Error(`Agent 执行出错：${info.error}`));
          return;
        }
        if (info.attachments && appendReceivedAttachments(info.attachments)) {
          emitUpdate(false);
        }
        if (info.reasoningDelta) {
          accumulatedThinking += info.reasoningDelta;
          emitUpdate(false);
        }
        if (info.toolStep) {
          const prev = toolStepsMap.get(info.toolStep.id);
          toolStepsMap.set(info.toolStep.id, {
            id: info.toolStep.id,
            name: info.toolStep.name || prev?.name || 'tool',
            status: info.toolStep.status,
            detail: info.toolStep.detail ?? prev?.detail,
            output: info.toolStep.output ?? prev?.output,
          });
          emitUpdate(false);
        }
        if (info.delta) {
          const now = performance.now();
          // Guard against immediate duplicate frame replay right around reconnect
          if (
            info.delta === lastDeltaChunk &&
            now - lastDeltaAt < 120 &&
            accumulated.endsWith(info.delta)
          ) {
            continue;
          }
          lastDeltaChunk = info.delta;
          lastDeltaAt = now;
          accumulated += info.delta;
          emitUpdate(false);
        } else if (info.fullText) {
          // Authoritative full text frame replaces accumulated cleanly (zero duplication)
          recoveredCards = [];
          recoveredSyncPayloads = [];
          accumulated = info.fullText;
          emitUpdate(Boolean(info.done));
        }
        if (
          info.done ||
          (info.idleSignal && (accumulated.length > 0 || receivedAttachments.length > 0))
        ) {
          if (toolStepsMap.has('relay-reconnect')) {
            toolStepsMap.set('relay-reconnect', {
              id: 'relay-reconnect',
              name: '已自动重连',
              status: 'done',
            });
          }
          emitUpdate(true);
          succeed();
          return;
        }
      }
    };

    const stopFallbackPolling = () => {
      if (fallbackTimer) {
        window.clearTimeout(fallbackTimer);
        fallbackTimer = 0;
      }
      if (!fallbackActive) return;
      fallbackActive = false;
      if (toolStepsMap.has('relay-recover')) {
        toolStepsMap.set('relay-recover', {
          id: 'relay-recover',
          name: '订阅已恢复，继续接收增量',
          status: 'done',
        });
        emitUpdate(false);
      }
    };

    /** 用一次快照收尾；拿不到文本也不报错，交给顶部同步按钮兜底。 */
    const finishFromSnapshot = async () => {
      const hist = await loadDshSessionHistory(config, resolvedSessionId);
      if (settled) return;
      if (reconcileRecoveredHistory(hist, 'idle')) return;
      stopFallbackPolling();
      emitUpdate(true);
      succeed();
    };

    /**
     * 只在探活失败后启用：先快速（1.2s）再缓步（2s~3s）读一次 session/state，回合结束就拉快照收尾。
     * 收到任何实时增量帧会立刻停掉（stopFallbackPolling），不做常驻轮询。
     */
    const beginFallbackPolling = (reason: string) => {
      if (settled || fallbackActive) return;
      fallbackActive = true;
      fallbackInFlight = false;
      fallbackAttempts = 0;
      fallbackLastCursor = -1;
      toolStepsMap.set('relay-recover', {
        id: 'relay-recover',
        name: '订阅未推送增量，已切换为定时补齐',
        status: 'running',
        detail: reason,
      });
      emitUpdate(false);

      const poll = async () => {
        if (settled || !fallbackActive) return;
        if (fallbackInFlight) return;
        fallbackInFlight = true;
        fallbackAttempts += 1;
        const prevCursor = fallbackLastCursor;
        try {
          const state = await fetchDshSessionState(config, resolvedSessionId, 4500);
          if (settled || !fallbackActive) return;
          if (!state) {
            if (fallbackAttempts >= 60) {
              await finishFromSnapshot();
              return;
            }
          } else {
            fallbackLastCursor = state.cursor;
            if (!state.running) {
              await finishFromSnapshot();
              return;
            }
            // 只有已提交进度变化时才补一次快照，避免频繁开订阅
            if (prevCursor >= 0 && state.cursor !== prevCursor) {
              const hist = await loadDshSessionHistory(config, resolvedSessionId);
              if (settled || !fallbackActive) return;
              reconcileRecoveredHistory(hist, 'busy');
            }
          }
        } finally {
          fallbackInFlight = false;
        }
        if (settled || !fallbackActive) return;
        const nextPollDelay =
          fallbackAttempts <= 4 ? 1200 : fallbackAttempts <= 12 ? 2000 : 3000;
        fallbackTimer = window.setTimeout(poll, nextPollDelay);
      };

      void poll();
    };

    /** 同一条 socket 上开一个 observeEvent 轻量探活流，收到 ready 即确认订阅通路正常。 */
    const probeFollowLiveness = (): Promise<boolean> =>
      new Promise((resolve) => {
        if (settled || !mux) {
          resolve(false);
          return;
        }
        let done = false;
        let probeStreamId = '';
        const settle = (ok: boolean) => {
          if (done) return;
          done = true;
          window.clearTimeout(timer);
          if (probeStreamId) {
            try {
              mux?.cancelStream(probeStreamId);
            } catch {
              // ignore
            }
          }
          resolve(ok);
        };
        const timer = window.setTimeout(() => settle(false), 1800);
        try {
          probeStreamId = mux.openStream(
            'session/observeEvent',
            { request: { address: { kind: 'session', sessionId: resolvedSessionId } } },
            {
              onItem: () => settle(true),
              onEnd: () => settle(false),
              onError: () => settle(false),
            }
          );
        } catch {
          settle(false);
        }
      });

    const startReconnectRecovery = () => {
      window.setTimeout(async () => {
        if (settled || !promptSubmitted) return;
        try {
          const framesBeforeProbe = reconnectLiveFrames;
          // 并行探活与读状态：若断线期间回合已经结束，不必等探活超时即可立刻拉快照收尾
          const probePromise = probeFollowLiveness();
          const statePromise = fetchDshSessionState(config, resolvedSessionId, 4500);
          const fastIdle = await Promise.race([
            statePromise.then((st) => (st && !st.running ? true : null)),
            probePromise.then(() => false),
          ]);
          if (settled) return;

          if (fastIdle === true) {
            await finishFromSnapshot();
            return;
          }

          const [probed, state] = await Promise.all([probePromise, statePromise]);
          if (settled) return;

          if (state && !state.running) {
            await finishFromSnapshot();
            return;
          }

          // observeEvent 可能被旧服务端拒绝；只要 follow 还在吐帧，就不算探活失败
          const framesDuringProbe = reconnectLiveFrames > framesBeforeProbe;
          if (!probed && !framesDuringProbe) {
            beginFallbackPolling('探活失败：会话流未在 1.8s 内响应');
            return;
          }

          // 实时流已经正常继续吐帧时无需再多开一次历史 WS，避免抢占连接与额外延迟
          if (framesDuringProbe) {
            return;
          }

          // 探活通过但暂时没吐新帧：主动补一次快照对齐断线期间漏掉的增量
          const hist = await loadDshSessionHistory(config, resolvedSessionId);
          if (settled) return;
          const snapStatus = state ? (state.running ? 'busy' : 'idle') : 'unknown';
          if (reconcileRecoveredHistory(hist, snapStatus)) return;
          if (snapStatus === 'idle') {
            await finishFromSnapshot();
            return;
          }
          if (!toolStepsMap.has('relay-recover')) {
            toolStepsMap.set('relay-recover', {
              id: 'relay-recover',
              name: '已重连，等待本轮增量',
              status: 'running',
              detail: '探活通过，继续接收服务端推送',
            });
            emitUpdate(false);
          }
        } catch {
          if (!settled) beginFallbackPolling('恢复流程异常，改用轮询补齐');
        }
      }, 80);
    };

    const scheduleReconnect = (closeHint?: string) => {
      if (settled || signal?.aborted || !promptSubmitted || !resolvedSessionId) return;

      closeActiveSocket();

      if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
        // Final attempt to pull completed reply via HTTP/WS history before giving up
        void loadDshSessionHistory(config, resolvedSessionId).then((hist) => {
          if (settled) return;
          if (reconcileRecoveredHistory(hist, 'idle')) return;
          if (accumulated || receivedAttachments.length > 0) {
            emitUpdate(true);
            succeed();
          } else {
            fail(
              new Error(
                `连接多次中断且未能恢复回复${closeHint ? `（${closeHint}）` : ''}，可点击顶部同步按钮拉取当前会话最新消息。`
              )
            );
          }
        });
        return;
      }

      reconnectAttempts += 1;
      const delayMs =
        reconnectAttempts === 1
          ? 300
          : Math.min(5000, Math.round(350 * Math.pow(1.75, reconnectAttempts - 1)));
      toolStepsMap.set('relay-reconnect', {
        id: 'relay-reconnect',
        name: `连接波动，自动重连中 (${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`,
        status: 'running',
        detail: '正在等待云端 Agent 思考与执行，不会重复发送消息',
      });
      emitUpdate(false);

      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = 0;
        if (settled || signal?.aborted) return;
        openFollowSocket(true);
      }, delayMs);
    };

    const openFollowSocket = (isReconnect: boolean, onFirstOpen?: () => Promise<void>) => {
      if (settled || signal?.aborted) return;
      if (isReconnect) {
        reconnectSnapshotSeen = false;
      }

      const connectTimeoutMs = isReconnect ? 7500 : 15000;
      connectTimer = window.setTimeout(() => {
        if (isReconnect) {
          scheduleReconnect('重连握手超时');
        } else {
          fail(
            new Error(
              `连接 ${wsUrl} 超时（15s），请确认 Cloudflare Tunnel 域名可达且 WebSocket 转发正常。`
            )
          );
        }
      }, connectTimeoutMs);

      let socket: DshWebSocketLike;
      try {
        socket = createDshWebSocket(wsUrl);
      } catch (err) {
        window.clearTimeout(connectTimer);
        if (isReconnect) {
          scheduleReconnect('重连地址异常');
        } else {
          fail(new Error(`WebSocket 地址无效：${err instanceof Error ? err.message : wsUrl}`));
        }
        return;
      }
      ws = socket;

      socket.onopen = async () => {
        if (settled || ws !== socket) return;
        wsOpened = true;
        window.clearTimeout(connectTimer);
        mux = new SingleTurnMuxHelper(socket);

        const followArgs: Record<string, unknown> = {
          request: {
            address: {
              kind: 'session',
              sessionId: resolvedSessionId,
            },
            assistantStream: true,
          },
        };

        followStreamId = mux.openStream('session/follow', followArgs, {
          onItem: (item) => {
            resetFrameWatchdog();
            if (isReconnect) {
              // 只补「本轮之后」的最后一段文本，不把快照里的历史整份重放成新消息。
              const recovered = lastTurnAssistantFromRecords(item);
              if (
                recovered.text &&
                (recovered.turnId === undefined || recovered.turnId > baselineMaxTurn) &&
                recovered.text.length > accumulated.length
              ) {
                accumulated = recovered.text;
                emitUpdate(false);
              }
            }
            handleLiveFollowItem(item, isReconnect);
          },
          onEnd: () => {
            if (settled) return;
            if (accumulated || receivedAttachments.length > 0) {
              emitUpdate(true);
              succeed();
            } else if (promptSubmitted) {
              scheduleReconnect('流已结束');
            }
          },
          onError: (errMsg) => {
            if (settled) return;
            if (promptSubmitted) {
              scheduleReconnect(errMsg);
            } else if (!accumulated && receivedAttachments.length === 0) {
              fail(new Error(`订阅会话流 (session/follow) 失败：${errMsg}`));
            }
          },
        });

        if (isReconnect) {
          // 重连后的补齐/探活由 startReconnectRecovery 统一处理（收到快照后触发）
          return;
        }

        if (onFirstOpen) {
          try {
            await onFirstOpen();
          } catch (err) {
            fail(err instanceof Error ? err : new Error(String(err)));
          }
        }
      };

      socket.onerror = () => {
        if (settled || ws !== socket) return;
        if (!wsOpened && !isReconnect) {
          diagnosingError = true;
          window.clearTimeout(connectTimer);
          void diagnoseWsHandshakeFailure(config.serverUrl, wsUrl).then((detail) => {
            fail(new Error(detail));
          });
        } else if (promptSubmitted) {
          scheduleReconnect('网络波动');
        }
      };

      socket.onclose = (ev) => {
        if (settled || diagnosingError || ws !== socket) return;
        if (promptSubmitted) {
          // Do NOT fail or prematurely truncate long-running Agent turns on WS drop!
          scheduleReconnect(`code ${ev.code}${ev.reason ? `: ${ev.reason}` : ''}`);
          return;
        }
        if (accumulated || receivedAttachments.length > 0) {
          emitUpdate(true);
          succeed();
        } else {
          fail(
            new Error(
              `WebSocket 连接被关闭（code ${ev.code}${ev.reason ? `: ${ev.reason}` : ''}）。`
            )
          );
        }
      };
    };

    const startTurn = async () => {
      try {
        if (settled || signal?.aborted) return;
        // Step 1: Ensure sessionId via HTTP POST unary carrier BEFORE opening WS
        const hasExplicitOverride = options?.sessionIdOverride !== undefined;
        let sessionId = hasExplicitOverride
          ? options?.sessionIdOverride?.trim() || ''
          : config.sessionId?.trim() || sessionCache.get(cacheKey) || loadStoredSession(cacheKey) || '';

        if (!sessionId) {
          const createRequests: Array<Record<string, unknown>> = config.appProject ? [{cwd:'/root/ws/app'}] : [
            { cwd: '/root/.dsh/im' },
            { workspaceId: config.workspace.trim() || undefined },
          ];
          let createRes: unknown = null;
          let lastErr = '';
          for (const request of createRequests) {
            try {
              createRes = await callDshHttpUnary(config, 'session/create', { request }, signal, 20000);
              if (findSessionIdInPayload(createRes)) break;
            } catch (createErr) {
              lastErr = createErr instanceof Error ? createErr.message : String(createErr);
              if (lastErr.includes('unexpected "request"')) {
                try {
                  createRes = await callDshHttpUnary(config, 'session/create', request, signal, 20000);
                  if (findSessionIdInPayload(createRes)) break;
                } catch (retryErr) {
                  lastErr = retryErr instanceof Error ? retryErr.message : String(retryErr);
                }
              }
            }
          }
          if (!createRes && lastErr) {
            throw new Error(`创建会话 (HTTP POST session/create) 失败：${lastErr}`);
          }

          sessionId = findSessionIdInPayload(createRes) || '';
          if (!sessionId) {
            throw new Error(
              `session/create 未返回 sessionId，原始返回：${JSON.stringify(createRes)}`
            );
          }
          sessionCache.set(cacheKey, sessionId);
          storeSession(cacheKey, sessionId);
        } else {
          sessionCache.set(cacheKey, sessionId);
          storeSession(cacheKey, sessionId);
        }

        if (settled || signal?.aborted) return;
        resolvedSessionId = sessionId;
        receiptTracker = new ReplyCompletionTracker(config.serverUrl, sessionId);
        await options?.onSessionResolved?.(sessionId);
        if (settled || signal?.aborted) return;

        // Step 2: Upload binary/image/arbitrary attachments BEFORE opening WS follow
        const uploadedEntries: UploadedAttachmentEntry[] = [];
        let effectiveAttachments = options?.attachments;
        if (hasMedia) {
          const mediaLabel = allImages ? '图片' : '文件';
          toolStepsMap.set('relay-upload', {
            id: 'relay-upload',
            name: `上传${mediaLabel} (${mediaAttachments.length})`,
            status: 'running',
            detail: mediaAttachments.map((a) => `${a.name} · ${a.size}`).join(', '),
          });
          emitUpdate(false);

          for (let i = 0; i < mediaAttachments.length; i++) {
            const att = mediaAttachments[i];
            let lastEmit = 0;
            const res = await uploadAttachmentToDsh(config, sessionId, att, signal, (loaded, total) => {
              const now = performance.now();
              if (now - lastEmit < 180 && loaded < total) return;
              lastEmit = now;
              const pct = Math.min(100, Math.round((loaded / total) * 100));
              toolStepsMap.set('relay-upload', {
                id: 'relay-upload',
                name: `正在上传${mediaLabel} ${pct}%`,
                status: 'running',
                detail: `${att.name} (${formatFileBytes(loaded)} / ${formatFileBytes(total)})`,
              });
              emitUpdate(false);
            });

            if (res.receiptId || res.filePath || res.url) {
              uploadedEntries.push({
                receiptId: res.receiptId,
                filePath: res.filePath,
                url: res.url,
                att,
              });
            } else {
              lastUploadDiagnostic = res.diagnostic || '上传失败';
              const isImage = att.mimeType.startsWith('image/');
              const approxSize = estimateAttachmentBytes(att);
              if (res.fatal || !isImage || approxSize > 2 * 1024 * 1024) {
                toolStepsMap.set('relay-upload', {
                  id: 'relay-upload',
                  name: `${mediaLabel}上传失败`,
                  status: 'error',
                  detail: `${att.name} · ${att.size}`,
                  output: lastUploadDiagnostic,
                });
                emitUpdate(false);
                throw new Error(`上传附件「${att.name}」(${att.size}) 失败：${lastUploadDiagnostic}`);
              }
            }
          }

          if (uploadedEntries.length > 0) {
            options?.onAttachmentsUploaded?.(
              uploadedEntries.map((entry) => ({
                name: entry.att.name,
                sizeBytes: entry.att.sizeBytes,
                receiptId: entry.receiptId,
                filePath: entry.filePath,
                url: entry.url,
                sessionId,
              }))
            );
          }

          const allUploaded = uploadedEntries.length === mediaAttachments.length;
          if (!allUploaded && effectiveAttachments) {
            effectiveAttachments = await Promise.all(
              effectiveAttachments.map(async (att) => {
                if (att.textContent || att.base64Data) return att;
                const b64 = await resolveAttachmentBase64(att);
                return b64 ? { ...att, base64Data: b64 } : att;
              })
            );
          }

          toolStepsMap.set('relay-upload', {
            id: 'relay-upload',
            name: allUploaded ? `${mediaLabel}上传完成` : `切换内联${mediaLabel}直传`,
            status: 'done',
            output: allUploaded
              ? `已上传 ${uploadedEntries.length} 个附件至云端，正在交给 Agent 处理`
              : lastUploadDiagnostic || '已切换为消息内联传输',
          });
          emitUpdate(false);
        }

        if (signal?.aborted) {
          const abortErr = new Error('已手动停止生成');
          abortErr.name = 'AbortError';
          throw abortErr;
        }

        const submitPrompt = async () => {
          const requestId = mintStreamId();
          const clientTimeZone = getClientTimeZone();
          sawPostPromptEvent = true;
          resetFrameWatchdog();

          const contentCandidates = buildMultimodalContentCandidates(
            prompt,
            effectiveAttachments,
            uploadedEntries
          );
          let promptRes: unknown;
          let lastPromptError: Error | null = null;

          for (let idx = 0; idx < contentCandidates.length; idx++) {
            const candidate = contentCandidates[idx];
            const reqBody: Record<string, unknown> = {
              requestId: idx === 0 ? requestId : mintStreamId(),
              sessionId,
              mode: 'queue',
              content: candidate.content,
              clientTimeZone,
              ...(candidate.submittedAttachments
                ? { submittedAttachments: candidate.submittedAttachments }
                : {}),
            };

            try {
              promptRes = await callDshHttpUnary(
                config,
                promptEndpoint,
                { request: reqBody },
                signal,
                hasMedia ? 45000 : 25000
              );
              lastPromptError = null;
              break;
            } catch (promptErr) {
              if ((promptErr as Error).name === 'AbortError') throw promptErr;
              const msg = promptErr instanceof Error ? promptErr.message : String(promptErr);
              lastPromptError = new Error(msg);

              if (msg.includes('超时') || msg.includes('413') || msg.includes('524') || msg.includes('504')) {
                break;
              }

              const isBoundaryError =
                msg.includes('boundary validation') ||
                msg.includes('invalid_value') ||
                msg.includes('invalid_union') ||
                msg.includes('invalid_type') ||
                msg.includes('unrecognized_keys') ||
                msg.toLowerCase().includes('content') ||
                msg.toLowerCase().includes('submittedattachments') ||
                msg.toLowerCase().includes('unsupported');

              if (isBoundaryError && idx < contentCandidates.length - 1) {
                continue;
              }

              if (msg.includes('unexpected "mode"')) {
                const withoutMode = { ...reqBody };
                delete withoutMode.mode;
                promptRes = await callDshHttpUnary(
                  config,
                  promptEndpoint,
                  { request: withoutMode },
                  signal,
                  hasMedia ? 45000 : 25000
                );
                lastPromptError = null;
                break;
              }

              if (
                contentCandidates.length === 1 &&
                msg.toLowerCase().includes('content') &&
                (msg.toLowerCase().includes('string') || msg.toLowerCase().includes('expected'))
              ) {
                promptRes = await callDshHttpUnary(
                  config,
                  promptEndpoint,
                  {
                    request: {
                      ...reqBody,
                      content: buildTextWithFileAttachments(prompt, options?.attachments),
                    },
                  },
                  signal,
                  25000
                );
                lastPromptError = null;
                break;
              }

              break;
            }
          }

          if (lastPromptError) {
            const uploadHint = lastUploadDiagnostic ? `（上传详情：${lastUploadDiagnostic}）` : '';
            throw new Error(`提交消息 (${promptEndpoint}) 失败：${lastPromptError.message}${uploadHint}`);
          }

          promptSubmitted = true;

          // If the unary prompt response itself already contains reply text or media, render it immediately
          if (promptRes && typeof promptRes === 'object') {
            const maybeText =
              extractTextParts((promptRes as Record<string, unknown>).content) ||
              (typeof (promptRes as Record<string, unknown>).reply === 'string'
                ? String((promptRes as Record<string, unknown>).reply)
                : '');
            const maybeAtts = extractMediaAttachments(promptRes, config.serverUrl, sessionId);
            if (maybeAtts.length > 0) appendReceivedAttachments(maybeAtts);
            if ((maybeText || receivedAttachments.length > 0) && !accumulated) {
              if (maybeText) accumulated = maybeText;
              emitUpdate(true);
              succeed();
            }
          }
        };

        // Step 3: Open WS follow stream (no artificial idle timeout) and then submit prompt
        openFollowSocket(false, () => {
          if (settled || stopRequested || signal?.aborted) return Promise.resolve();
          promptSubmission = submitPrompt();
          return promptSubmission;
        });
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    };

    void startTurn();
  });
}

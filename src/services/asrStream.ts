/**
 * Client-side WebSocket streaming ASR connector for Relay's cloud gateway
 * (`/api/asr/status` + `/api/asr/stream`), backed by Volcengine Doubao or Alibaba Bailian.
 */

export interface AsrStreamStatus {
  available: boolean;
  provider?: string;
}

export interface AsrStreamHandlers {
  onReady?: (provider?: string) => void;
  onTranscript: (text: string, isFinal: boolean) => void;
  onFinal: (text: string) => void;
  onError: (message: string) => void;
}

export interface AsrStreamConnection {
  sendPcm: (pcmBytes: Uint8Array) => void;
  finish: () => void;
  cancel: () => void;
}

const STATUS_CACHE_TTL_MS = 30_000;
const statusCache = new Map<string, { at: number; status: AsrStreamStatus }>();

export function clearAsrStatusCache(): void {
  statusCache.clear();
}

export function buildAsrWsUrl(serverUrl: string, token?: string): string {
  const clean = (serverUrl || '').trim().replace(/\/+$/, '');
  const wsBase = clean.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
  const trimmedToken = (token || '').trim();
  if (trimmedToken) {
    return `${wsBase}/api/asr/stream?token=${encodeURIComponent(trimmedToken)}`;
  }
  return `${wsBase}/api/asr/stream`;
}

export function base64ToUint8Array(base64: string): Uint8Array {
  if (!base64) return new Uint8Array(0);
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Probes GET /api/asr/status to see if the user's cloud gateway has Doubao / Bailian
 * real-time streaming ASR mounted. Falls back cleanly to false on 404 / timeout.
 */
export async function probeStreamingAsr(
  serverUrl: string,
  token?: string
): Promise<AsrStreamStatus> {
  const base = (serverUrl || '').trim().replace(/\/+$/, '');
  if (!base || typeof WebSocket === 'undefined') {
    return { available: false };
  }

  const cacheKey = `${base}|${(token || '').trim()}`;
  const cached = statusCache.get(cacheKey);
  if (cached && Date.now() - cached.at < STATUS_CACHE_TTL_MS) {
    return cached.status;
  }

  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 1500);
  try {
    const headers: Record<string, string> = {};
    const trimmedToken = (token || '').trim();
    if (trimmedToken) {
      headers.Authorization = `Bearer ${trimmedToken}`;
    }
    const res = await fetch(`${base}/api/asr/status`, {
      method: 'GET',
      cache: 'no-store',
      headers,
      signal: controller.signal,
    });
    if (!res.ok) {
      const status: AsrStreamStatus = { available: false };
      statusCache.set(cacheKey, { at: Date.now(), status });
      return status;
    }
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      streaming?: boolean;
      provider?: string | null;
    };
    const status: AsrStreamStatus = {
      available: Boolean(data.ok && data.streaming),
      provider: typeof data.provider === 'string' ? data.provider : undefined,
    };
    statusCache.set(cacheKey, { at: Date.now(), status });
    return status;
  } catch {
    return { available: false };
  } finally {
    window.clearTimeout(timer);
  }
}

export function openAsrStreamSocket(
  serverUrl: string,
  token: string | undefined,
  handlers: AsrStreamHandlers
): AsrStreamConnection {
  const ws = new WebSocket(buildAsrWsUrl(serverUrl, token));
  ws.binaryType = 'arraybuffer';

  const pendingAudio: Uint8Array[] = [];
  let finishPending = false;
  let closed = false;
  let settled = false;
  let latestText = '';
  let finishTimer: number | null = null;

  const clearTimers = () => {
    if (finishTimer !== null) {
      window.clearTimeout(finishTimer);
      finishTimer = null;
    }
  };

  const safeClose = () => {
    if (closed) return;
    closed = true;
    clearTimers();
    pendingAudio.length = 0;
    try {
      ws.close();
    } catch {
      // ignore
    }
  };

  ws.onopen = () => {
    if (closed) {
      safeClose();
      return;
    }
    while (pendingAudio.length > 0 && ws.readyState === WebSocket.OPEN) {
      const chunk = pendingAudio.shift();
      if (chunk && chunk.byteLength > 0) {
        ws.send(chunk as Uint8Array<ArrayBuffer>);
      }
    }
    if (finishPending && ws.readyState === WebSocket.OPEN) {
      finishPending = false;
      ws.send(JSON.stringify({ type: 'finish' }));
    }
  };

  ws.onmessage = (event) => {
    if (closed || settled) return;
    if (typeof event.data !== 'string') return;
    let msg: { type?: string; text?: string; isFinal?: boolean; message?: string; provider?: string };
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (msg.type === 'ready') {
      handlers.onReady?.(msg.provider);
      return;
    }
    if (msg.type === 'transcript') {
      const text = (msg.text || '').trim();
      if (text) {
        latestText = text;
        handlers.onTranscript(text, Boolean(msg.isFinal));
      }
      return;
    }
    if (msg.type === 'final') {
      settled = true;
      const finalText = (msg.text || latestText).trim();
      safeClose();
      if (finalText) {
        handlers.onFinal(finalText);
      } else {
        handlers.onError('没听清，再说一次试试');
      }
      return;
    }
    if (msg.type === 'error') {
      settled = true;
      safeClose();
      handlers.onError(msg.message || '实时语音识别失败');
    }
  };

  ws.onerror = () => {
    if (closed || settled) return;
    settled = true;
    safeClose();
    handlers.onError('实时语音识别连接失败，请检查云端语音服务配置');
  };

  ws.onclose = () => {
    if (closed || settled) return;
    settled = true;
    clearTimers();
    if (latestText) {
      handlers.onFinal(latestText);
    } else {
      handlers.onError('实时语音连接已中断，请重试');
    }
  };

  return {
    sendPcm: (pcmBytes: Uint8Array) => {
      if (closed || settled || !pcmBytes || pcmBytes.byteLength === 0) return;
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(pcmBytes as Uint8Array<ArrayBuffer>);
      } else if (ws.readyState === WebSocket.CONNECTING && pendingAudio.length < 150) {
        pendingAudio.push(pcmBytes);
      }
    },
    finish: () => {
      if (closed || settled) return;
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'finish' }));
      } else if (ws.readyState === WebSocket.CONNECTING) {
        finishPending = true;
      }
      clearTimers();
      finishTimer = window.setTimeout(() => {
        if (closed || settled) return;
        settled = true;
        safeClose();
        if (latestText) {
          handlers.onFinal(latestText);
        } else {
          handlers.onError('没听清，再说一次试试');
        }
      }, 6000);
    },
    cancel: () => {
      settled = true;
      if (!closed && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'cancel' }));
        } catch {
          // ignore
        }
      }
      safeClose();
    },
  };
}

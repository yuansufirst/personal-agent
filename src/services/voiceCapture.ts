/**
 * 语音输入：
 * 1. 若云端已启用实时流式语音（/api/asr/status -> 豆包或阿里云百炼），
 *    APK 原生 AudioRecord / 网页 AudioContext 实时推送 16kHz PCM 帧到 WebSocket /api/asr/stream，
 *    实现边说边出字、点停止瞬间定稿；
 * 2. 若云端未启用流式接口，自动无缝回退到轻量 AAC 录音 + POST /api/transcribe。
 * 两种模式均取消停顿自动停止，由用户点击「停止」或「发送」手动结束。
 */
import { Capacitor, type PluginListenerHandle } from '@capacitor/core';
import { NativeSpeech } from './speechPlugin';
import {
  base64ToUint8Array,
  openAsrStreamSocket,
  probeStreamingAsr,
} from './asrStream';

const TARGET_SAMPLE_RATE = 16000;
const MAX_RECORD_MS = 60_000;
const MIN_SPEECH_MS = 300;
const WEB_STREAM_CHUNK_SAMPLES = 2560; // 160ms @ 16kHz

export interface CapturedAudio {
  base64: string;
  format: 'pcm16' | 'aac';
  sampleRate: number;
  durationMs: number;
  bytes: number;
}

export interface VoiceSessionHandle {
  stop: () => void;
  cancel: () => void;
}

export interface VoiceInputCallbacks {
  onTranscript: (transcript: string, isFinal: boolean) => void;
  onStateChange: (listening: boolean) => void;
  onError: (message: string) => void;
  onBusyChange?: (busy: boolean) => void;
}

interface CaptureSource {
  stop: () => Promise<CapturedAudio>;
}

interface StreamingCaptureSource {
  stop: () => Promise<void>;
}

type AudioContextCtor = new (options?: AudioContextOptions) => AudioContext;

function getAudioContextCtor(): AudioContextCtor | null {
  const win = window as unknown as {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  return win.AudioContext || win.webkitAudioContext || null;
}

/** 线性插值重采样到 16k，够语音识别用了。 */
function resampleTo16k(input: Float32Array, inputRate: number): Float32Array {
  if (inputRate === TARGET_SAMPLE_RATE) return input;
  const ratio = inputRate / TARGET_SAMPLE_RATE;
  const outLength = Math.max(1, Math.floor(input.length / ratio));
  const output = new Float32Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const pos = i * ratio;
    const base = Math.floor(pos);
    const frac = pos - base;
    const a = input[base] ?? 0;
    const b = input[base + 1] ?? a;
    output[i] = a + (b - a) * frac;
  }
  return output;
}

function floatToPcm16(input: Float32Array): Int16Array {
  const output = new Int16Array(input.length);
  for (let i = 0; i < input.length; i += 1) {
    const sample = Math.max(-1, Math.min(1, input[i]));
    output[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return output;
}

function concatFloat32(chunks: Float32Array[], total: number): Float32Array {
  const merged = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

/** Int16 PCM → base64（分块，避免大数组爆栈）。 */
export function pcmToBase64(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, Array.from(slice));
  }
  return btoa(binary);
}

/** APK 原生 16kHz PCM 流式采集（供豆包 / 阿里云百炼 WebSocket 实时识别）。 */
async function startNativePcmStream(
  onChunk: (bytes: Uint8Array) => void,
  onAutoStop: () => void
): Promise<StreamingCaptureSource | null> {
  if (!Capacitor.isNativePlatform()) return null;
  if (!Capacitor.isPluginAvailable('NativeSpeech')) {
    throw new Error('安装包中的原生录音组件不可用，请更新安装包后重试');
  }
  const handles: PluginListenerHandle[] = [];
  try {
    handles.push(
      await NativeSpeech.addListener('recordChunk', (ev) => {
        if (ev?.audio) {
          onChunk(base64ToUint8Array(ev.audio));
        }
      })
    );
    handles.push(
      await NativeSpeech.addListener('recordAutoStop', () => {
        onAutoStop();
      })
    );
    await NativeSpeech.startRecording({ stream: true });
  } catch (error) {
    for (const handle of handles) void handle.remove();
    throw error;
  }
  return {
    stop: async () => {
      for (const handle of handles) void handle.remove();
      await NativeSpeech.stopRecording().catch(() => undefined);
    },
  };
}

/** 网页 16kHz PCM 实时分块采集（每 160ms 推一帧二进制 PCM）。 */
async function startWebPcmStream(
  onChunk: (bytes: Uint8Array) => void,
  onAutoStop: () => void
): Promise<StreamingCaptureSource | null> {
  const AudioCtor = getAudioContextCtor();
  if (!AudioCtor || !navigator.mediaDevices?.getUserMedia) return null;

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
    video: false,
  });

  const context = new AudioCtor();
  void context.resume().catch(() => undefined);
  const inputRate = context.sampleRate || 48000;
  const source = context.createMediaStreamSource(stream);
  const processor = context.createScriptProcessor(4096, 1, 1);
  let pendingPcm = new Int16Array(0);
  let closed = false;

  const flushChunk = (force: boolean) => {
    while (pendingPcm.length >= WEB_STREAM_CHUNK_SAMPLES) {
      const slice = pendingPcm.subarray(0, WEB_STREAM_CHUNK_SAMPLES);
      const copy = new Uint8Array(slice.byteLength);
      copy.set(new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength));
      onChunk(copy);
      pendingPcm = pendingPcm.slice(WEB_STREAM_CHUNK_SAMPLES);
    }
    if (force && pendingPcm.length > 0) {
      const copy = new Uint8Array(pendingPcm.byteLength);
      copy.set(new Uint8Array(pendingPcm.buffer, pendingPcm.byteOffset, pendingPcm.byteLength));
      onChunk(copy);
      pendingPcm = new Int16Array(0);
    }
  };

  processor.onaudioprocess = (event) => {
    if (closed) return;
    const channel = event.inputBuffer.getChannelData(0);
    const resampled = resampleTo16k(channel, inputRate);
    const pcm = floatToPcm16(resampled);
    const merged = new Int16Array(pendingPcm.length + pcm.length);
    merged.set(pendingPcm, 0);
    merged.set(pcm, pendingPcm.length);
    pendingPcm = merged;
    flushChunk(false);
  };

  source.connect(processor);
  processor.connect(context.destination);

  const teardown = () => {
    if (closed) return;
    closed = true;
    processor.onaudioprocess = null;
    try {
      processor.disconnect();
    } catch {
      // ignore
    }
    try {
      source.disconnect();
    } catch {
      // ignore
    }
    for (const track of stream.getTracks()) track.stop();
    void context.close().catch(() => undefined);
  };

  const hardStop = window.setTimeout(() => {
    flushChunk(true);
    teardown();
    onAutoStop();
  }, MAX_RECORD_MS);

  return {
    stop: async () => {
      window.clearTimeout(hardStop);
      flushChunk(true);
      teardown();
    },
  };
}

/** APK 内使用原生 MediaRecorder 录 AAC，不经 WebView 的录音授权层（整段兜底路径）。 */
async function startNativeCapture(onAutoStop: () => void): Promise<CaptureSource | null> {
  if (!Capacitor.isNativePlatform()) return null;
  if (!Capacitor.isPluginAvailable('NativeSpeech')) {
    throw new Error('安装包中的原生录音组件不可用，请更新安装包后重试');
  }
  const handles: PluginListenerHandle[] = [];
  try {
    handles.push(
      await NativeSpeech.addListener('recordAutoStop', () => {
        onAutoStop();
      })
    );
    await NativeSpeech.startRecording();
  } catch (error) {
    for (const handle of handles) void handle.remove();
    // In an APK the native recorder owns microphone permission. Do not hide
    // its failure behind WebView / system speech permission errors.
    throw error;
  }
  return {
    stop: async () => {
      for (const handle of handles) void handle.remove();
      const res = await NativeSpeech.stopRecording();
      const base64 = res.audio || '';
      return {
        base64,
        format: res.format === 'pcm16' ? 'pcm16' : 'aac',
        sampleRate: res.sampleRate || TARGET_SAMPLE_RATE,
        durationMs: res.durationMs || 0,
        bytes: Math.floor((base64.length * 3) / 4),
      };
    },
  };
}

/** 网页录音（整段兜底路径）。 */
async function startWebCapture(onAutoStop: () => void): Promise<CaptureSource | null> {
  const AudioCtor = getAudioContextCtor();
  if (!AudioCtor) return null;
  if (!navigator.mediaDevices?.getUserMedia) return null;

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
    video: false,
  });

  const context = new AudioCtor();
  void context.resume().catch(() => undefined);
  const source = context.createMediaStreamSource(stream);
  const processor = context.createScriptProcessor(4096, 1, 1);
  const chunks: Float32Array[] = [];
  let total = 0;
  let closed = false;

  processor.onaudioprocess = (event) => {
    if (closed) return;
    const channel = event.inputBuffer.getChannelData(0);
    const copy = new Float32Array(channel.length);
    copy.set(channel);
    chunks.push(copy);
    total += copy.length;
  };

  source.connect(processor);
  processor.connect(context.destination);

  const teardown = () => {
    if (closed) return;
    closed = true;
    processor.onaudioprocess = null;
    try {
      processor.disconnect();
    } catch {
      // ignore
    }
    try {
      source.disconnect();
    } catch {
      // ignore
    }
    for (const track of stream.getTracks()) track.stop();
    void context.close().catch(() => undefined);
  };

  const hardStop = window.setTimeout(() => {
    teardown();
    onAutoStop();
  }, MAX_RECORD_MS);

  return {
    stop: async () => {
      window.clearTimeout(hardStop);
      const inputRate = context.sampleRate || 48000;
      teardown();
      const raw = total > 0 ? concatFloat32(chunks, total) : new Float32Array(0);
      const resampled = resampleTo16k(raw, inputRate);
      const pcm = floatToPcm16(resampled);
      const base64 = pcmToBase64(pcm);
      return {
        base64,
        format: 'pcm16',
        sampleRate: TARGET_SAMPLE_RATE,
        durationMs: Math.round((raw.length / inputRate) * 1000),
        bytes: pcm.byteLength,
      };
    },
  };
}

/** 把整段录音发给服务器转写（兜底路径），返回识别文本。 */
export async function transcribePcm(
  serverUrl: string,
  captured: CapturedAudio,
  signal?: AbortSignal
): Promise<string> {
  const base = (serverUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('未配置服务器地址，无法上传语音');
  if (!captured.base64) throw new Error('没有录到声音，请重试');

  const res = await fetch(`${base}/api/transcribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({
      audio: captured.base64,
      format: captured.format,
      sampleRate: captured.sampleRate,
      language: 'zh',
      clientTs: Date.now(),
    }),
  });

  let payload: unknown = null;
  try {
    payload = await res.json();
  } catch {
    // keep null
  }
  const data = (payload ?? {}) as { ok?: boolean; text?: string; error?: string };
  if (!res.ok || data.ok !== true) {
    throw new Error(data.error || `语音转写失败（HTTP ${res.status}）`);
  }
  const text = (data.text || '').trim();
  if (!text) throw new Error('没听清，再说一次试试');
  return text;
}

/** 录音开始前先把 TCP/TLS 通道焐热，省得停止后才建连。 */
function warmUpTranscribe(serverUrl: string): void {
  const base = (serverUrl || '').trim().replace(/\/+$/, '');
  if (!base) return;
  try {
    void fetch(`${base}/api/transcribe`, { method: 'GET', cache: 'no-store' }).catch(() => undefined);
  } catch {
    // ignore
  }
}

/** 实时 WebSocket 流式语音会话（豆包 / 阿里云百炼）。 */
async function startStreamingVoiceSession(
  serverUrl: string,
  token: string | undefined,
  callbacks: VoiceInputCallbacks
): Promise<VoiceSessionHandle | null> {
  let autoStopRef: (() => void) | null = null;
  let finishing = false;
  let cancelled = false;
  let audioBytesSent = 0;

  let socket: ReturnType<typeof openAsrStreamSocket> | null = null;
  let capture: StreamingCaptureSource | null = null;

  const onChunk = (bytes: Uint8Array) => {
    if (cancelled || finishing || bytes.byteLength === 0) return;
    audioBytesSent += bytes.byteLength;
    socket?.sendPcm(bytes);
  };

  const triggerAutoStop = () => autoStopRef?.();

  // Start audio capture first so any mic permission error surfaces immediately
  capture = await startNativePcmStream(onChunk, triggerAutoStop);
  if (!capture) {
    try {
      capture = await startWebPcmStream(onChunk, triggerAutoStop);
    } catch (err) {
      throw new Error(err instanceof Error ? err.message : '麦克风启动失败');
    }
  }
  if (!capture) return null;

  const activeCapture = capture;

  socket = openAsrStreamSocket(serverUrl, token, {
    onTranscript: (text) => {
      if (cancelled) return;
      callbacks.onTranscript(text, false);
    },
    onFinal: (text) => {
      if (cancelled) return;
      finishing = true;
      callbacks.onStateChange(false);
      callbacks.onBusyChange?.(false);
      callbacks.onTranscript(text, true);
    },
    onError: (message) => {
      if (cancelled) return;
      finishing = true;
      void activeCapture.stop().catch(() => undefined);
      callbacks.onStateChange(false);
      callbacks.onBusyChange?.(false);
      callbacks.onError(message);
    },
  });

  const finish = async () => {
    if (finishing || cancelled) return;
    finishing = true;
    callbacks.onStateChange(false);
    callbacks.onBusyChange?.(true);
    await activeCapture.stop().catch(() => undefined);
    if (cancelled) return;
    if (audioBytesSent === 0) {
      socket?.cancel();
      callbacks.onBusyChange?.(false);
      callbacks.onError('说话时间太短，再按一次试试');
      return;
    }
    socket?.finish();
  };

  autoStopRef = () => {
    void finish();
  };

  callbacks.onStateChange(true);

  return {
    stop: () => {
      void finish();
    },
    cancel: () => {
      if (cancelled) return;
      cancelled = true;
      autoStopRef = null;
      socket?.cancel();
      if (!finishing) {
        finishing = true;
        void activeCapture.stop().catch(() => undefined);
      }
      callbacks.onStateChange(false);
      callbacks.onBusyChange?.(false);
    },
  };
}

/**
 * 启动服务器语音输入：
 * - 若云端已启用 /api/asr/stream（豆包或阿里云百炼），直接走真流式 WebSocket 边说边出字；
 * - 否则自动回退到轻量 AAC 录音 + POST /api/transcribe。
 */
export async function startServerVoiceInput(
  serverUrl: string,
  callbacks: VoiceInputCallbacks,
  token?: string
): Promise<VoiceSessionHandle | null> {
  const streamStatus = await probeStreamingAsr(serverUrl, token);
  if (streamStatus.available) {
    return startStreamingVoiceSession(serverUrl, token, callbacks);
  }

  let autoStopRef: (() => void) | null = null;
  const triggerAutoStop = () => autoStopRef?.();

  warmUpTranscribe(serverUrl);

  let source = await startNativeCapture(triggerAutoStop);
  if (!source) {
    try {
      source = await startWebCapture(triggerAutoStop);
    } catch (err) {
      throw new Error(err instanceof Error ? err.message : '麦克风启动失败');
    }
  }
  if (!source) return null;

  const capture = source;
  let finishing = false;
  let cancelled = false;
  let controller: AbortController | null = null;

  const finish = async () => {
    if (finishing || cancelled) return;
    finishing = true;
    callbacks.onStateChange(false);
    callbacks.onBusyChange?.(true);
    let recorded: CapturedAudio | null = null;
    try {
      recorded = await capture.stop();
      if (cancelled) return;
      if (recorded.durationMs < MIN_SPEECH_MS || recorded.bytes === 0) {
        callbacks.onError('说话时间太短，再按一次试试');
        return;
      }
      const requestController = new AbortController();
      controller = requestController;
      const timer = window.setTimeout(() => requestController.abort(), 60_000);
      try {
        const text = await transcribePcm(serverUrl, recorded, requestController.signal);
        if (!cancelled) callbacks.onTranscript(text, true);
      } finally {
        window.clearTimeout(timer);
      }
    } catch (err) {
      if (cancelled) return;
      const reason = err instanceof Error ? err.message : '语音转写失败，请重试';
      const detail = recorded
        ? `（${(recorded.durationMs / 1000).toFixed(1)}s / ${Math.round(recorded.bytes / 1024)}KB）`
        : '';
      callbacks.onError(`语音失败：${reason}${detail}`);
    } finally {
      controller = null;
      if (!cancelled) callbacks.onBusyChange?.(false);
    }
  };

  autoStopRef = () => {
    void finish();
  };
  callbacks.onStateChange(true);

  return {
    stop: () => {
      void finish();
    },
    cancel: () => {
      if (cancelled) return;
      cancelled = true;
      autoStopRef = null;
      controller?.abort();
      // stop() finalizes and uploads; cancellation only releases the recorder.
      if (!finishing) {
        finishing = true;
        void capture.stop().catch(() => undefined);
      }
      callbacks.onStateChange(false);
      callbacks.onBusyChange?.(false);
    },
  };
}

/**
 * 语音输入：APK 使用原生实时 PCM16 流式录音（自动兼容回退 AAC），网页使用 getUserMedia，
 * 边说话边把语音片段增量发给服务器的 /api/transcribe（SenseVoice）实时预览转文字，
 * 同时在自然停顿处锁定已完成片段，显著减少说完话之后的等待时间。
 *
 * 为什么不走系统 SpeechRecognizer：部分国产 ROM（小米 HyperOS 等）即使已授予
 * RECORD_AUDIO，语音识别服务仍会回 ERROR_INSUFFICIENT_PERMISSIONS(9)，
 * 表现为「点麦克风没反应/提示缺少麦克风权限」。
 */
import { Capacitor, type PluginListenerHandle } from '@capacitor/core';
import { NativeSpeech } from './speechPlugin';

const TARGET_SAMPLE_RATE = 16000;
const MAX_RECORD_MS = 60_000;
const MIN_SPEECH_MS = 300;

// Real-time incremental transcription tuning (16kHz mono PCM16)
const SPEECH_RMS_THRESHOLD = 0.012;
const FIRST_PREVIEW_MIN_MS = 650;
const NEXT_PREVIEW_DELTA_SAMPLES = Math.round(TARGET_SAMPLE_RATE * 0.8); // ~0.8s new audio
const MIN_PREVIEW_INTERVAL_MS = 850;
const COMMIT_SILENCE_MS = 720;
const COMMIT_MIN_SEGMENT_MS = 850;
const SOFT_SEGMENT_CAP_MS = 6000;
const HARD_SEGMENT_CAP_MS = 8000;
const COVERED_TAIL_TOLERANCE_SAMPLES = Math.round(TARGET_SAMPLE_RATE * 0.16); // ~160ms

export interface CapturedAudio {
  base64: string;
  tailBase64?: string;
  format: 'pcm16' | 'aac';
  sampleRate: number;
  durationMs: number;
  bytes: number;
  streamed?: boolean;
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

function concatInt16(chunks: Int16Array[], total: number): Int16Array {
  const merged = new Int16Array(total);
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

/** base64 (little-endian PCM16) → Int16Array。 */
export function base64ToPcm16(base64: string): Int16Array {
  if (!base64) return new Int16Array(0);
  const binary = atob(base64);
  const evenLength = binary.length - (binary.length % 2);
  const bytes = new Uint8Array(evenLength);
  for (let i = 0; i < evenLength; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const samples = new Int16Array(evenLength / 2);
  for (let i = 0; i < samples.length; i += 1) {
    samples[i] = view.getInt16(i * 2, true);
  }
  return samples;
}

/** 计算一段 PCM16 音频的归一化 RMS 能量（0~1）。 */
export function computePcmRms(pcm: Int16Array): number {
  if (pcm.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < pcm.length; i += 1) {
    const s = pcm[i];
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / pcm.length) / 32768;
}

/** 拼接两段中英文转写文本，中文之间不插多余空格，英文词之间自动补空格。 */
export function joinTranscript(base: string, next: string): string {
  const left = (base || '').trim();
  const right = (next || '').trim();
  if (!left) return right;
  if (!right) return left;
  const needSpace = /[A-Za-z0-9]$/.test(left) && /^[A-Za-z0-9]/.test(right);
  return needSpace ? `${left} ${right}` : `${left}${right}`;
}

/** APK 内使用原生实时 PCM16 / MediaRecorder 录音，不经 WebView 的录音授权层。 */
async function startNativeCapture(
  onAutoStop: () => void,
  onPcmChunk: (pcm: Int16Array) => void
): Promise<CaptureSource | null> {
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
    handles.push(
      await NativeSpeech.addListener('recordChunk', (ev) => {
        if (!ev?.audio) return;
        try {
          const pcm = base64ToPcm16(ev.audio);
          if (pcm.length > 0) onPcmChunk(pcm);
        } catch {
          // ignore malformed chunk
        }
      })
    );
    await NativeSpeech.startRecording({ stream: true });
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
        tailBase64: res.tailAudio || undefined,
        format: res.format === 'pcm16' ? 'pcm16' : 'aac',
        sampleRate: res.sampleRate || TARGET_SAMPLE_RATE,
        durationMs: res.durationMs || 0,
        bytes: Math.floor((base64.length * 3) / 4),
        streamed: Boolean(res.streamed),
      };
    },
  };
}

/** 网页录音（PWA / 浏览器 / 原生不可用时的兜底），实时吐出 16kHz PCM16 分片。 */
async function startWebCapture(
  onAutoStop: () => void,
  onPcmChunk: (pcm: Int16Array) => void
): Promise<CaptureSource | null> {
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
  const inputRate = context.sampleRate || 48000;
  const source = context.createMediaStreamSource(stream);
  const processor = context.createScriptProcessor(4096, 1, 1);
  const pcmChunks: Int16Array[] = [];
  let totalPcmSamples = 0;
  let closed = false;

  processor.onaudioprocess = (event) => {
    if (closed) return;
    const channel = event.inputBuffer.getChannelData(0);
    const copy = new Float32Array(channel.length);
    copy.set(channel);
    const resampled = resampleTo16k(copy, inputRate);
    const pcm = floatToPcm16(resampled);
    if (pcm.length === 0) return;
    pcmChunks.push(pcm);
    totalPcmSamples += pcm.length;
    onPcmChunk(pcm);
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
      teardown();
      const merged = totalPcmSamples > 0 ? concatInt16(pcmChunks, totalPcmSamples) : new Int16Array(0);
      return {
        base64: merged.length > 0 ? pcmToBase64(merged) : '',
        format: 'pcm16',
        sampleRate: TARGET_SAMPLE_RATE,
        durationMs: Math.round((totalPcmSamples / TARGET_SAMPLE_RATE) * 1000),
        bytes: merged.byteLength,
        streamed: true,
      };
    },
  };
}

/** 把录音发给服务器转写，返回识别文本。 */
export async function transcribePcm(
  serverUrl: string,
  captured: CapturedAudio,
  signal?: AbortSignal,
  opts?: { allowEmpty?: boolean }
): Promise<string> {
  const base = (serverUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('未配置服务器地址，无法上传语音');
  if (!captured.base64) {
    if (opts?.allowEmpty) return '';
    throw new Error('没有录到声音，请重试');
  }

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
  if (!text) {
    if (opts?.allowEmpty) return '';
    throw new Error('没听清，再说一次试试');
  }
  return text;
}

/** 录音开始前先把 TCP/TLS 通道焐热，省得开口后才建连（中继链路建连很慢）。 */
function warmUpTranscribe(serverUrl: string): void {
  const base = (serverUrl || '').trim().replace(/\/+$/, '');
  if (!base) return;
  try {
    void fetch(`${base}/api/transcribe`, { method: 'GET', cache: 'no-store' }).catch(() => undefined);
  } catch {
    // ignore
  }
}

function buildPcmCapturedAudio(pcm: Int16Array): CapturedAudio {
  return {
    base64: pcm.length > 0 ? pcmToBase64(pcm) : '',
    format: 'pcm16',
    sampleRate: TARGET_SAMPLE_RATE,
    durationMs: Math.round((pcm.length / TARGET_SAMPLE_RATE) * 1000),
    bytes: pcm.byteLength,
  };
}

/**
 * 启动「本地录音 + 服务器实时增量转写」的语音输入。
 * 返回 null 表示网页不支持录音；启动失败保留原始错误，避免误报系统识别权限。
 */
export async function startServerVoiceInput(
  serverUrl: string,
  callbacks: VoiceInputCallbacks
): Promise<VoiceSessionHandle | null> {
  let autoStopRef: (() => void) | null = null;
  const triggerAutoStop = () => autoStopRef?.();

  // --- Real-time streaming state ---
  let hasStreamedChunks = false;
  let committedText = '';
  let livePreviewText = '';
  let lastEmittedText = '';

  let pendingChunks: Int16Array[] = [];
  let pendingSamples = 0;
  let segmentHasSpeech = false;
  let silenceMs = 0;
  let lastSpeechSampleInSegment = 0;
  let lastPreviewSamples = 0;
  let lastPreviewText = '';
  let lastPreviewStartedAt = 0;
  let segmentVersion = 0;

  interface CommitJob {
    pcm: Int16Array;
    fallbackText: string;
  }
  const commitQueue: CommitJob[] = [];

  interface InFlightJob {
    kind: 'preview' | 'commit';
    samples: number;
    version: number;
    controller: AbortController;
    promise: Promise<void>;
  }
  const workerState: { inFlight: InFlightJob | null } = { inFlight: null };

  let finishing = false;
  let cancelled = false;
  let finalController: AbortController | null = null;

  const emitInterim = () => {
    if (cancelled || finishing) return;
    const combined = joinTranscript(committedText, livePreviewText);
    if (combined && combined !== lastEmittedText) {
      lastEmittedText = combined;
      callbacks.onTranscript(combined, false);
    }
  };

  const pumpWorker = () => {
    if (cancelled || workerState.inFlight) return;

    // 1) Drain completed utterances first so they lock in without blocking live speech.
    if (commitQueue.length > 0) {
      const job = commitQueue.shift()!;
      const reqController = new AbortController();
      const timer = window.setTimeout(() => reqController.abort(), 30_000);
      const promise = (async () => {
        try {
          const text = await transcribePcm(
            serverUrl,
            buildPcmCapturedAudio(job.pcm),
            reqController.signal,
            { allowEmpty: true }
          );
          if (cancelled) return;
          const resolved = text || job.fallbackText;
          if (resolved) {
            committedText = joinTranscript(committedText, resolved);
            emitInterim();
          }
        } catch {
          if (!cancelled && job.fallbackText) {
            committedText = joinTranscript(committedText, job.fallbackText);
            emitInterim();
          }
        } finally {
          window.clearTimeout(timer);
          if (workerState.inFlight?.controller === reqController) {
            workerState.inFlight = null;
          }
          if (!cancelled && !finishing) {
            pumpWorker();
          }
        }
      })();
      workerState.inFlight = {
        kind: 'commit',
        samples: job.pcm.length,
        version: -1,
        controller: reqController,
        promise,
      };
      return;
    }

    // 2) While actively speaking, schedule a rolling live preview on the current segment.
    if (finishing || !segmentHasSpeech) return;
    const pendingMs = (pendingSamples / TARGET_SAMPLE_RATE) * 1000;
    if (pendingMs < FIRST_PREVIEW_MIN_MS) return;
    const hasNewSpeech = lastSpeechSampleInSegment > lastPreviewSamples + COVERED_TAIL_TOLERANCE_SAMPLES;
    if (!hasNewSpeech) return;
    const deltaSamples = pendingSamples - lastPreviewSamples;
    const minDelta = lastPreviewSamples === 0
      ? Math.round((TARGET_SAMPLE_RATE * FIRST_PREVIEW_MIN_MS) / 1000)
      : NEXT_PREVIEW_DELTA_SAMPLES;
    if (deltaSamples < minDelta) return;
    const now = Date.now();
    if (lastPreviewStartedAt > 0 && now - lastPreviewStartedAt < MIN_PREVIEW_INTERVAL_MS) return;

    const snapVersion = segmentVersion;
    const snapSamples = pendingSamples;
    const snapPcm = concatInt16(pendingChunks, snapSamples);
    lastPreviewStartedAt = now;

    const reqController = new AbortController();
    const timer = window.setTimeout(() => reqController.abort(), 20_000);
    const promise = (async () => {
      try {
        const text = await transcribePcm(
          serverUrl,
          buildPcmCapturedAudio(snapPcm),
          reqController.signal,
          { allowEmpty: true }
        );
        if (cancelled) return;
        if (snapVersion === segmentVersion) {
          lastPreviewSamples = snapSamples;
          if (text) {
            lastPreviewText = text;
            livePreviewText = text;
            emitInterim();
          }
        }
      } catch {
        // Silently ignore transient interim preview failures while user is still speaking.
      } finally {
        window.clearTimeout(timer);
        if (workerState.inFlight?.controller === reqController) {
          workerState.inFlight = null;
        }
        if (!cancelled && !finishing) {
          pumpWorker();
        }
      }
    })();

    workerState.inFlight = {
      kind: 'preview',
      samples: snapSamples,
      version: snapVersion,
      controller: reqController,
      promise,
    };
  };

  const commitCurrentSegment = () => {
    if (!segmentHasSpeech || pendingSamples === 0) return;
    const segmentPcm = concatInt16(pendingChunks, pendingSamples);
    const previewSnapshot = lastPreviewText.trim();
    const coveredByPreview =
      previewSnapshot.length > 0 &&
      lastSpeechSampleInSegment <= lastPreviewSamples + COVERED_TAIL_TOLERANCE_SAMPLES;

    // Reset current segment buffer so the next utterance starts fresh.
    pendingChunks = [];
    pendingSamples = 0;
    segmentHasSpeech = false;
    silenceMs = 0;
    lastSpeechSampleInSegment = 0;
    lastPreviewSamples = 0;
    lastPreviewText = '';
    livePreviewText = '';
    segmentVersion += 1;

    if (coveredByPreview) {
      committedText = joinTranscript(committedText, previewSnapshot);
      emitInterim();
    } else {
      commitQueue.push({ pcm: segmentPcm, fallbackText: previewSnapshot });
      pumpWorker();
    }
  };

  const handlePcmChunk = (pcm: Int16Array) => {
    if (cancelled || finishing || pcm.length === 0) return;
    hasStreamedChunks = true;
    const rms = computePcmRms(pcm);
    const chunkMs = (pcm.length / TARGET_SAMPLE_RATE) * 1000;

    pendingChunks.push(pcm);
    pendingSamples += pcm.length;

    if (rms >= SPEECH_RMS_THRESHOLD) {
      segmentHasSpeech = true;
      silenceMs = 0;
      lastSpeechSampleInSegment = pendingSamples;
    } else if (segmentHasSpeech) {
      silenceMs += chunkMs;
    }

    const pendingMs = (pendingSamples / TARGET_SAMPLE_RATE) * 1000;
    const naturalPauseCommit =
      segmentHasSpeech && silenceMs >= COMMIT_SILENCE_MS && pendingMs >= COMMIT_MIN_SEGMENT_MS;
    const softCapCommit =
      segmentHasSpeech && pendingMs >= SOFT_SEGMENT_CAP_MS && rms < SPEECH_RMS_THRESHOLD * 2;
    const hardCapCommit = segmentHasSpeech && pendingMs >= HARD_SEGMENT_CAP_MS;

    if (naturalPauseCommit || softCapCommit || hardCapCommit) {
      commitCurrentSegment();
    } else {
      pumpWorker();
    }
  };

  warmUpTranscribe(serverUrl);

  let source = await startNativeCapture(triggerAutoStop, handlePcmChunk);
  if (!source) {
    try {
      source = await startWebCapture(triggerAutoStop, handlePcmChunk);
    } catch (err) {
      throw new Error(err instanceof Error ? err.message : '麦克风启动失败');
    }
  }
  if (!source) return null;

  const capture = source;

  const finish = async () => {
    if (finishing || cancelled) return;
    finishing = true;
    callbacks.onStateChange(false);
    callbacks.onBusyChange?.(true);
    let recorded: CapturedAudio | null = null;
    try {
      recorded = await capture.stop();
      if (cancelled) return;

      // Legacy / non-streaming path (e.g. older APK MediaRecorder AAC)
      if (!hasStreamedChunks && !recorded.streamed) {
        if (recorded.durationMs < MIN_SPEECH_MS || recorded.bytes === 0) {
          callbacks.onError('说话时间太短，再按一次试试');
          return;
        }
        const requestController = new AbortController();
        finalController = requestController;
        const timer = window.setTimeout(() => requestController.abort(), 60_000);
        try {
          const text = await transcribePcm(serverUrl, recorded, requestController.signal);
          if (!cancelled) callbacks.onTranscript(text, true);
        } finally {
          window.clearTimeout(timer);
        }
        return;
      }

      // Append any final un-emitted tail PCM16 from native AudioRecord.
      if (recorded.tailBase64) {
        try {
          const tailPcm = base64ToPcm16(recorded.tailBase64);
          if (tailPcm.length > 0) {
            const rms = computePcmRms(tailPcm);
            pendingChunks.push(tailPcm);
            pendingSamples += tailPcm.length;
            if (rms >= SPEECH_RMS_THRESHOLD) {
              segmentHasSpeech = true;
              lastSpeechSampleInSegment = pendingSamples;
            }
          }
        } catch {
          // ignore malformed tail
        }
      }

      // Handle any already in-flight request cleanly:
      // - If it's a commit job, wait for it so earlier sentences aren't lost.
      // - If it's a preview job that already covers all speech up to stop, reuse it!
      // - Otherwise abort the stale preview so we transcribe only the final tail right away.
      if (workerState.inFlight) {
        const activeJob = workerState.inFlight;
        if (activeJob.kind === 'commit') {
          await activeJob.promise;
        } else if (
          activeJob.version === segmentVersion &&
          lastSpeechSampleInSegment <= activeJob.samples + COVERED_TAIL_TOLERANCE_SAMPLES
        ) {
          await activeJob.promise;
        } else {
          activeJob.controller.abort();
          await activeJob.promise.catch(() => undefined);
        }
      }
      if (cancelled) return;

      // Drain any remaining queued completed segments.
      while (commitQueue.length > 0 && !cancelled) {
        const job = commitQueue.shift()!;
        const reqController = new AbortController();
        finalController = reqController;
        const timer = window.setTimeout(() => reqController.abort(), 30_000);
        try {
          const text = await transcribePcm(
            serverUrl,
            buildPcmCapturedAudio(job.pcm),
            reqController.signal,
            { allowEmpty: true }
          );
          if (cancelled) return;
          const resolved = text || job.fallbackText;
          if (resolved) committedText = joinTranscript(committedText, resolved);
        } catch {
          if (job.fallbackText) {
            committedText = joinTranscript(committedText, job.fallbackText);
          }
        } finally {
          window.clearTimeout(timer);
        }
      }
      if (cancelled) return;

      // Determine whether the small trailing unfinalized segment still needs a final request.
      const existingPreview = (lastPreviewText || livePreviewText).trim();
      const uncoveredSpeech =
        segmentHasSpeech &&
        lastSpeechSampleInSegment > lastPreviewSamples + COVERED_TAIL_TOLERANCE_SAMPLES;
      const needsFirstTranscribe =
        pendingSamples >= Math.round((TARGET_SAMPLE_RATE * MIN_SPEECH_MS) / 1000) &&
        !existingPreview &&
        !committedText.trim();

      let tailText = existingPreview;
      if ((uncoveredSpeech || needsFirstTranscribe) && pendingSamples > 0) {
        const tailPcm = concatInt16(pendingChunks, pendingSamples);
        const requestController = new AbortController();
        finalController = requestController;
        const timer = window.setTimeout(() => requestController.abort(), 45_000);
        try {
          const recognized = await transcribePcm(
            serverUrl,
            buildPcmCapturedAudio(tailPcm),
            requestController.signal,
            { allowEmpty: Boolean(committedText.trim() || existingPreview) }
          );
          if (cancelled) return;
          if (recognized) {
            tailText = recognized;
          }
        } catch (err) {
          if (cancelled) return;
          // If we already have earlier committed/preview text, preserve it instead of discarding!
          if (!committedText.trim() && !existingPreview) {
            throw err;
          }
        } finally {
          window.clearTimeout(timer);
        }
      }

      const finalText = joinTranscript(committedText, tailText).trim();
      if (finalText) {
        if (!cancelled) callbacks.onTranscript(finalText, true);
      } else if (recorded.durationMs < MIN_SPEECH_MS || recorded.bytes === 0) {
        callbacks.onError('说话时间太短，再按一次试试');
      } else {
        callbacks.onError('语音失败：没听清，再说一次试试');
      }
    } catch (err) {
      if (cancelled) return;
      const reason = err instanceof Error ? err.message : '语音转写失败，请重试';
      const detail = recorded
        ? `（${(recorded.durationMs / 1000).toFixed(1)}s / ${Math.round(recorded.bytes / 1024)}KB）`
        : '';
      callbacks.onError(`语音失败：${reason}${detail}`);
    } finally {
      finalController = null;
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
      commitQueue.length = 0;
      workerState.inFlight?.controller.abort();
      finalController?.abort();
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

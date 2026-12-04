import { Capacitor, type PluginListenerHandle } from '@capacitor/core';
import { startServerVoiceInput } from './voiceCapture';
import { NativeSpeech } from './speechPlugin';

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  0: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  start: () => void;
  stop: () => void;
  onresult: ((e: SpeechRecognitionEventLike) => void) | null;
  onerror: ((e: { error?: string }) => void) | null;
  onend: (() => void) | null;
}

export interface SpeechSessionHandle {
  stop: () => void;
  cancel: () => void;
}

export interface StartVoiceOptions {
  /** 服务器地址，配了就走「自己录音 + 服务器 SenseVoice 转写」这条路 */
  serverUrl?: string;
  /** 录音结束到转写完成之间置 true，用来显示「识别中」 */
  onBusyChange?: (busy: boolean) => void;
}

export async function startVoiceRecognition(
  callbacks: {
    onTranscript: (transcript: string, isFinal: boolean) => void;
    onStateChange: (listening: boolean) => void;
    onError: (message: string) => void;
  },
  options?: StartVoiceOptions
): Promise<SpeechSessionHandle | null> {
  // 0) 首选：自己录音（APK 原生 MediaRecorder）+ 服务器 SenseVoice 转写。
  // 部分国产 ROM 的系统语音服务即使授权了也会回「缺少麦克风权限」，
  // 自己录音不依赖它，权限拿得到就能用。
  if (options?.serverUrl) {
    try {
      const session = await startServerVoiceInput(options.serverUrl, {
        onTranscript: (text) => callbacks.onTranscript(text, true),
        onStateChange: callbacks.onStateChange,
        onError: callbacks.onError,
        onBusyChange: options.onBusyChange,
      });
      if (session) return session;
    } catch (error) {
      callbacks.onStateChange(false);
      options.onBusyChange?.(false);
      callbacks.onError(
        error instanceof Error ? error.message : '麦克风启动失败，请重试'
      );
      return null;
    }
  }

  // Prefer native Android SpeechRecognizer / RecognizerIntent inside the APK
  if (Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('NativeSpeech')) {
    const handles: PluginListenerHandle[] = [];
    let cancelled = false;
    let fallbackTriggered = false;
    const cleanup = () => {
      for (const h of handles) {
        void h.remove();
      }
      handles.length = 0;
    };

    try {
      const hRes = await NativeSpeech.addListener('speechResult', (ev) => {
        if (cancelled) return;
        if (ev.transcript) {
          callbacks.onTranscript(ev.transcript, Boolean(ev.isFinal));
        }
        if (ev.isFinal) {
          callbacks.onStateChange(false);
          cleanup();
        }
      });
      const hState = await NativeSpeech.addListener('speechState', (ev) => {
        if (cancelled) return;
        callbacks.onStateChange(Boolean(ev.listening));
      });
      const hErr = await NativeSpeech.addListener('speechError', (ev) => {
        if (cancelled) return;
        if (ev.fallbackAvailable && !fallbackTriggered) {
          fallbackTriggered = true;
          void NativeSpeech.startDialog({ language: 'zh-CN' })
            .then(() => {
              if (cancelled) return;
              callbacks.onStateChange(false);
              cleanup();
            })
            .catch((dialogErr) => {
              if (cancelled) return;
              callbacks.onStateChange(false);
              cleanup();
              callbacks.onError(
                dialogErr instanceof Error ? dialogErr.message : ev.message || '语音识别失败，请重试'
              );
            });
          return;
        }
        callbacks.onStateChange(false);
        callbacks.onError(ev.message || '语音识别失败，请重试');
        cleanup();
      });
      handles.push(hRes, hState, hErr);

      callbacks.onStateChange(true);
      const startRes = await NativeSpeech.start({ language: 'zh-CN' });
      if (startRes?.mode === 'activity') {
        callbacks.onStateChange(false);
        cleanup();
      }

      return {
        stop: () => {
          void NativeSpeech.stop().catch(() => undefined);
          callbacks.onStateChange(false);
        },
        cancel: () => {
          cancelled = true;
          cleanup();
          void NativeSpeech.stop().catch(() => undefined);
          callbacks.onStateChange(false);
        },
      };
    } catch (err) {
      callbacks.onStateChange(false);
      cleanup();
      callbacks.onError(
        err instanceof Error
          ? err.message
          : '系统语音识别暂不可用，可直接使用手机输入法自带语音输入'
      );
      return null;
    }
  }

  // Fallback to browser Web Speech API on desktop/mobile web
  const win = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  };
  const SpeechRec = win.SpeechRecognition || win.webkitSpeechRecognition;

  if (!SpeechRec) {
    callbacks.onError('当前环境暂不支持语音转文字，可直接使用系统键盘语音输入');
    return null;
  }

  try {
    const rec = new SpeechRec();
    let cancelled = false;
    rec.lang = 'zh-CN';
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    rec.onresult = (event) => {
      if (cancelled) return;
      const transcript = event.results[0]?.[0]?.transcript;
      if (transcript) {
        callbacks.onTranscript(transcript, true);
      }
    };
    rec.onerror = (ev) => {
      if (cancelled) return;
      callbacks.onStateChange(false);
      const code = ev?.error || '';
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        callbacks.onError('未获取麦克风权限或系统语音服务被拦截');
      } else {
        callbacks.onError('未检测到语音输入，请靠近麦克风重试');
      }
    };
    rec.onend = () => {
      if (cancelled) return;
      callbacks.onStateChange(false);
    };
    callbacks.onStateChange(true);
    rec.start();
    return {
      stop: () => {
        try {
          rec.stop();
        } catch {
          // ignore
        }
        callbacks.onStateChange(false);
      },
      cancel: () => {
        cancelled = true;
        rec.onresult = null;
        rec.onerror = null;
        rec.onend = null;
        try { rec.stop(); } catch { /* already stopped */ }
        callbacks.onStateChange(false);
      },
    };
  } catch {
    callbacks.onStateChange(false);
    callbacks.onError('启动语音输入失败，请检查麦克风权限');
    return null;
  }
}

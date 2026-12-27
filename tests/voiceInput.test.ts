import assert from 'node:assert/strict';
import test, { beforeEach, afterEach, mock } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Capacitor } from '@capacitor/core';

// Exercise the real Capacitor proxy and voice services with an Android bridge.
const cap = Capacitor as any;
cap.PluginHeaders = [{ name: 'NativeSpeech', methods: [
  ...['startRecording', 'stopRecording', 'start', 'startDialog', 'stop', 'removeListener'].map(name => ({ name, rtype: 'promise' })),
  { name: 'addListener', rtype: 'callback' },
] }];
let nativeCalls: string[] = [];
let startFailure: Error | null = null;
let stopResult: Promise<any> | null = null;
const listeners = new Map<string, Function>();
cap.nativeCallback = async (_plugin: string, method: string, options: any, callback: Function) => {
  if (method === 'addListener') listeners.set(options.eventName, callback);
  return options.eventName;
};
cap.nativePromise = async (_plugin: string, method: string, options: any) => {
  nativeCalls.push(method);
  if (method === 'startRecording' && startFailure) throw startFailure;
  if (method === 'removeListener') listeners.delete(options.eventName);
  if (method === 'stopRecording') return stopResult || { audio: 'YWJjZA==', format: 'aac', durationMs: 1500 };
  return { started: true, mode: 'inline' };
};
const { startVoiceRecognition } = await import('../src/services/nativeSpeech');
const { clearAsrStatusCache } = await import('../src/services/asrStream');
const originalWindow = globalThis.window;
const originalWebSocket = globalThis.WebSocket;
let errors: string[], states: boolean[], busy: boolean[], transcripts: string[];
let uploads: any[], uploadStatus: number;
const callbacks = () => ({
  onTranscript: (text: string) => transcripts.push(text),
  onStateChange: (value: boolean) => states.push(value),
  onError: (error: string) => errors.push(error),
});
const options = () => ({ serverUrl: 'https://voice.example', onBusyChange: (value: boolean) => busy.push(value) });
beforeEach(() => {
  clearAsrStatusCache();
  nativeCalls = []; startFailure = null; stopResult = null; listeners.clear();
  errors = []; states = []; busy = []; transcripts = []; uploads = []; uploadStatus = 200;
  globalThis.window = { setTimeout, clearTimeout } as any;
  mock.method(Capacitor, 'isNativePlatform', () => true);
  mock.method(Capacitor, 'isPluginAvailable', () => true);
  mock.method(globalThis, 'fetch', async (url: any, init: RequestInit) => {
    if (String(url).includes('/api/asr/status')) {
      return new Response('{}', { status: 404 });
    }
    if (init.method === 'GET') return new Response('{}');
    uploads.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(uploadStatus === 200 ? { ok: true, text: '测试语音' } : { error: '转写服务不可用' }), { status: uploadStatus });
  });
});
afterEach(() => { mock.restoreAll(); globalThis.window = originalWindow; globalThis.WebSocket = originalWebSocket; });

test('native recorder failure preserves its cause instead of reporting system speech permissions', async () => {
  startFailure = new Error('录音启动失败：prepare failed');
  const session = await startVoiceRecognition(callbacks(), options());
  assert.equal(session, null);
  assert.deepEqual(errors, ['录音启动失败：prepare failed']);
  assert.deepEqual(states, [false]);
  assert.equal(nativeCalls.includes('start'), false);
  assert.equal(nativeCalls.includes('startDialog'), false);
  await setImmediate();
  assert.equal(listeners.size, 0);
});

test('an actual permission denial is retained and does not launch a second permission flow', async () => {
  startFailure = new Error('未授予麦克风权限，请在系统设置中允许 Relay 使用麦克风');
  await startVoiceRecognition(callbacks(), options());
  assert.match(errors[0], /^未授予麦克风权限/);
  assert.equal(nativeCalls.filter(method => method === 'startRecording').length, 1);
  assert.equal(nativeCalls.includes('start'), false);
});

test('an APK without its recording plugin never silently switches to WebView speech', async () => {
  mock.method(Capacitor, 'isPluginAvailable', () => false);
  assert.equal(await startVoiceRecognition(callbacks(), options()), null);
  assert.match(errors[0], /原生录音组件不可用/);
  assert.deepEqual(nativeCalls, []);
});

test('native AAC is sent to the server once even if stop is tapped twice', async () => {
  const session = await startVoiceRecognition(callbacks(), options());
  assert.ok(session);
  assert.deepEqual(states, [true]);
  session.stop(); session.stop();
  await setImmediate();
  assert.equal(nativeCalls.filter(method => method === 'stopRecording').length, 1);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].format, 'aac');
  assert.equal(uploads[0].audio, 'YWJjZA==');
  assert.deepEqual(transcripts, ['测试语音']);
  assert.deepEqual(busy, [true, false]);
  assert.deepEqual(errors, []);
});

test('native max-duration auto-stop still uploads and releases listeners', async () => {
  await startVoiceRecognition(callbacks(), options());
  listeners.get('recordAutoStop')?.({ durationMs: 60000 });
  await setImmediate();
  assert.equal(uploads.length, 1);
  assert.deepEqual(transcripts, ['测试语音']);
  assert.equal(listeners.size, 0);
});

test('server failure is shown as transcription failure and clears busy state', async () => {
  uploadStatus = 503;
  const session = await startVoiceRecognition(callbacks(), options());
  session!.stop();
  await setImmediate();
  assert.match(errors[0], /转写服务不可用/);
  assert.deepEqual(busy, [true, false]);
  assert.equal(nativeCalls.includes('start'), false);
});

test('system recognizer remains available when no transcription server is configured', async () => {
  const session = await startVoiceRecognition(callbacks());
  assert.ok(session);
  assert.equal(nativeCalls.includes('start'), true);
  assert.equal(nativeCalls.includes('startRecording'), false);
  session.cancel();
  await setImmediate();
});

test('deleting a recording releases audio without uploading or returning text', async () => {
  const session = await startVoiceRecognition(callbacks(), options());
  session!.cancel(); session!.cancel(); session!.stop();
  await setImmediate();
  assert.equal(nativeCalls.filter(method => method === 'stopRecording').length, 1);
  assert.deepEqual(uploads, []);
  assert.deepEqual(transcripts, []);
  assert.deepEqual(errors, []);
  assert.equal(listeners.size, 0);
});

test('deleting while the recorder is stopping prevents a later upload', async () => {
  let finishStop!: (audio: any) => void;
  stopResult = new Promise(resolve => { finishStop = resolve; });
  const session = await startVoiceRecognition(callbacks(), options());
  session!.stop();
  await setImmediate();
  session!.cancel();
  finishStop({ audio: 'YWJjZA==', format: 'aac', durationMs: 1500 });
  await setImmediate();
  assert.equal(nativeCalls.filter(method => method === 'stopRecording').length, 1);
  assert.deepEqual(uploads, []);
  assert.deepEqual(transcripts, []);
});

test('a deleted upload cannot insert its late transcript into the next recording', async () => {
  let deliverOldResponse!: (response: Response) => void;
  let signal: AbortSignal | undefined;
  mock.method(globalThis, 'fetch', async (_url: any, init: RequestInit) => {
    if (init.method === 'GET') return new Response('{}');
    signal = init.signal!;
    // Deliberately ignore abort to simulate a response already in flight.
    return new Promise<Response>(resolve => { deliverOldResponse = resolve; });
  });
  const oldSession = await startVoiceRecognition(callbacks(), options());
  oldSession!.stop();
  await setImmediate();
  oldSession!.cancel();
  assert.equal(signal!.aborted, true);
  const nextSession = await startVoiceRecognition(callbacks(), options());
  const stateBeforeOldResponse = [...states];
  const busyBeforeOldResponse = [...busy];
  deliverOldResponse(new Response(JSON.stringify({ ok: true, text: '已删除的上一条语音' })));
  await setImmediate();
  assert.deepEqual(transcripts, []);
  assert.deepEqual(errors, []);
  assert.deepEqual(states, stateBeforeOldResponse);
  assert.deepEqual(busy, busyBeforeOldResponse);
  nextSession!.cancel();
});

test('cancelled system speech ignores a final event that was already queued', async () => {
  const session = await startVoiceRecognition(callbacks());
  const lateResult = listeners.get('speechResult')!;
  session!.cancel();
  lateResult({ transcript: '不要恢复的文字', isFinal: true });
  await setImmediate();
  assert.deepEqual(transcripts, []);
  assert.deepEqual(errors, []);
});

test('finishing system speech still accepts its final result for sending', async () => {
  const session = await startVoiceRecognition(callbacks());
  session!.stop();
  listeners.get('speechResult')?.({ transcript: '保留并发送', isFinal: true });
  await setImmediate();
  assert.deepEqual(transcripts, ['保留并发送']);
  assert.equal(listeners.size, 0);
});

test('when server exposes /api/asr/status streaming, native PCM chunks stream over WebSocket with live interim and final text', async () => {
  const sentFrames: Array<Uint8Array | string> = [];
  let wsUrl = '';
  let activeWs: any = null;

  class FakeWebSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 1;
    binaryType = 'arraybuffer';
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;
    constructor(url: string) {
      wsUrl = url;
      activeWs = this;
      queueMicrotask(() => this.onopen?.());
    }
    send(data: Uint8Array | string) {
      sentFrames.push(data);
    }
    close() {
      this.readyState = 3;
    }
  }
  (globalThis as any).WebSocket = FakeWebSocket;

  mock.method(globalThis, 'fetch', async (url: any) => {
    if (String(url).includes('/api/asr/status')) {
      return new Response(JSON.stringify({ ok: true, streaming: true, provider: 'doubao' }), {
        status: 200,
      });
    }
    return new Response('{}', { status: 404 });
  });

  const events: Array<{ text: string; isFinal: boolean }> = [];
  const session = await startVoiceRecognition(
    {
      onTranscript: (text, isFinal) => events.push({ text, isFinal }),
      onStateChange: (v) => states.push(v),
      onError: (e) => errors.push(e),
    },
    { serverUrl: 'https://voice.example', token: 'tok-123', onBusyChange: (v) => busy.push(v) }
  );
  assert.ok(session);
  assert.equal(wsUrl, 'wss://voice.example/api/asr/stream?token=tok-123');
  assert.equal(nativeCalls.includes('startRecording'), true);

  // Native plugin emits a PCM chunk while user speaks
  listeners.get('recordChunk')?.({ audio: 'AAECAw==', sampleRate: 16000, durationMs: 160 });
  activeWs.onmessage?.({ data: JSON.stringify({ type: 'transcript', text: '豆包实时', isFinal: false }) });

  // User taps Stop -> finishes WebSocket stream and receives final text
  session.stop();
  await setImmediate();
  activeWs.onmessage?.({ data: JSON.stringify({ type: 'final', text: '豆包实时转写成功。' }) });
  await setImmediate();

  assert.equal(sentFrames.some((f) => f instanceof Uint8Array && f.byteLength === 4), true);
  assert.equal(sentFrames.includes(JSON.stringify({ type: 'finish' })), true);
  assert.deepEqual(events, [
    { text: '豆包实时', isFinal: false },
    { text: '豆包实时转写成功。', isFinal: true },
  ]);
  assert.deepEqual(errors, []);
  assert.equal(uploads.length, 0);
});


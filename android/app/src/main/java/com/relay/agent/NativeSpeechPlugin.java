package com.relay.agent;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.util.Base64;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.util.ArrayList;

/**
 * Native Android speech-to-text plugin that works inside Capacitor WebView
 * (where browser Web Speech API fails even with RECORD_AUDIO granted).
 * Uses inline SpeechRecognizer with automatic fallback to system RecognizerIntent.
 */
@CapacitorPlugin(
    name = "NativeSpeech",
    permissions = {
        @Permission(alias = "audio", strings = { Manifest.permission.RECORD_AUDIO })
    }
)
public class NativeSpeechPlugin extends Plugin {
    private SpeechRecognizer recognizer;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private boolean isListening = false;

    private static final int MAX_RECORD_SECONDS = 60;
    private static final int PCM_SAMPLE_RATE = 16000;
    private static final int PCM_CHUNK_BYTES = 8000; // ~250ms at 16kHz 16-bit mono

    private MediaRecorder mediaRecorder;
    private File recordFile;
    private boolean mediaRecorderStopped = false;
    private Handler amplitudeHandler;
    private Runnable amplitudeTask;
    private volatile boolean recording = false;
    private long recordStartedAt = 0L;
    private String pendingAction = null;

    // Real-time PCM16 streaming recorder (used when startRecording({ stream: true }))
    private AudioRecord pcmRecorder;
    private Thread pcmThread;
    private volatile boolean pcmMode = false;
    private final Object pcmLock = new Object();
    private ByteArrayOutputStream pcmFullBuffer;
    private ByteArrayOutputStream pcmPendingChunk;

    @PluginMethod
    public void start(PluginCall call) {
        if (getPermissionState("audio") != PermissionState.GRANTED) {
            pendingAction = "speech";
            requestPermissionForAlias("audio", call, "audioPermissionCallback");
            return;
        }
        startRecognitionInternal(call);
    }

    @PermissionCallback
    private void audioPermissionCallback(PluginCall call) {
        String action = pendingAction;
        pendingAction = null;
        if (getPermissionState("audio") == PermissionState.GRANTED) {
            if ("record_stream".equals(action)) {
                startStreamingOrAacRecording(call);
            } else if ("record".equals(action)) {
                startAacRecording(call);
            } else {
                startRecognitionInternal(call);
            }
        } else {
            call.reject("未授予麦克风权限，请在系统设置中允许 Relay 使用麦克风", "AUDIO_PERMISSION_DENIED");
        }
    }

    /**
     * 录音走服务器转写：支持 stream=true 时用 AudioRecord 实时输出 16kHz PCM16 分片，
     * 边说话边转文字；如果设备不支持 AudioRecord，则自动回退到 MediaRecorder AAC。
     */
    @PluginMethod
    public void startRecording(PluginCall call) {
        boolean wantStream = Boolean.TRUE.equals(call.getBoolean("stream", false));
        if (getPermissionState("audio") != PermissionState.GRANTED) {
            pendingAction = wantStream ? "record_stream" : "record";
            requestPermissionForAlias("audio", call, "audioPermissionCallback");
            return;
        }
        if (wantStream) {
            startStreamingOrAacRecording(call);
        } else {
            startAacRecording(call);
        }
    }

    private void startStreamingOrAacRecording(PluginCall call) {
        mainHandler.post(() -> {
            try {
                destroyRecognizerLocked();
                stopRecordingInternal();

                int minBuf = AudioRecord.getMinBufferSize(
                    PCM_SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT
                );
                if (minBuf <= 0) {
                    startAacRecording(call);
                    return;
                }
                int bufferBytes = Math.max(minBuf * 2, PCM_SAMPLE_RATE * 2 / 2); // >= 0.5s buffer
                AudioRecord created = null;
                for (int source : new int[] { MediaRecorder.AudioSource.VOICE_RECOGNITION, MediaRecorder.AudioSource.MIC }) {
                    AudioRecord candidate = null;
                    try {
                        candidate = new AudioRecord(
                            source,
                            PCM_SAMPLE_RATE,
                            AudioFormat.CHANNEL_IN_MONO,
                            AudioFormat.ENCODING_PCM_16BIT,
                            bufferBytes
                        );
                        if (candidate.getState() == AudioRecord.STATE_INITIALIZED) {
                            candidate.startRecording();
                            if (candidate.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
                                created = candidate;
                                break;
                            }
                        }
                        candidate.release();
                    } catch (SecurityException e) {
                        if (candidate != null) {
                            try { candidate.release(); } catch (Exception ignored) {}
                        }
                        throw e;
                    } catch (Exception ignored) {
                        if (candidate != null) {
                            try { candidate.release(); } catch (Exception ignored2) {}
                        }
                    }
                }

                if (created == null) {
                    startAacRecording(call);
                    return;
                }

                synchronized (pcmLock) {
                    pcmFullBuffer = new ByteArrayOutputStream(PCM_SAMPLE_RATE * 2 * 4);
                    pcmPendingChunk = new ByteArrayOutputStream(PCM_CHUNK_BYTES * 2);
                }
                pcmRecorder = created;
                pcmMode = true;
                recording = true;
                recordStartedAt = System.currentTimeMillis();

                final AudioRecord activeRecorder = created;
                pcmThread = new Thread(() -> runPcmCaptureLoop(activeRecorder), "relay-pcm-capture");
                pcmThread.start();

                JSObject res = new JSObject();
                res.put("started", true);
                res.put("format", "pcm16");
                res.put("sampleRate", PCM_SAMPLE_RATE);
                res.put("streamed", true);
                call.resolve(res);
            } catch (SecurityException e) {
                stopRecordingInternal();
                call.reject("未授予麦克风权限，请在系统设置中允许 Relay 使用麦克风", "AUDIO_PERMISSION_DENIED");
            } catch (Exception e) {
                stopRecordingInternal();
                startAacRecording(call);
            }
        });
    }

    private void runPcmCaptureLoop(AudioRecord activeRecorder) {
        short[] frame = new short[1600]; // 100ms at 16kHz
        byte[] byteBuf = new byte[frame.length * 2];
        boolean speechSeen = false;
        long silenceSince = 0L;
        final long startedAt = recordStartedAt;

        while (recording) {
            int read;
            try {
                read = activeRecorder.read(frame, 0, frame.length);
            } catch (Exception e) {
                break;
            }
            if (read <= 0) {
                if (!recording) break;
                continue;
            }

            double sumSq = 0.0;
            for (int i = 0; i < read; i++) {
                short s = frame[i];
                sumSq += (double) s * (double) s;
                byteBuf[i * 2] = (byte) (s & 0xff);
                byteBuf[i * 2 + 1] = (byte) ((s >>> 8) & 0xff);
            }
            double rms = Math.sqrt(sumSq / read) / 32768.0;
            double level = Math.min(1.0, rms * 6.0);

            byte[] chunkToEmit = null;
            int bytesLen = read * 2;
            synchronized (pcmLock) {
                if (pcmFullBuffer != null) {
                    pcmFullBuffer.write(byteBuf, 0, bytesLen);
                }
                if (pcmPendingChunk != null) {
                    pcmPendingChunk.write(byteBuf, 0, bytesLen);
                    if (pcmPendingChunk.size() >= PCM_CHUNK_BYTES) {
                        chunkToEmit = pcmPendingChunk.toByteArray();
                        pcmPendingChunk.reset();
                    }
                }
            }

            final double finalLevel = level;
            final byte[] finalChunk = chunkToEmit;
            mainHandler.post(() -> {
                if (!recording) return;
                JSObject lvl = new JSObject();
                lvl.put("level", finalLevel);
                notifyListeners("recordLevel", lvl);
                if (finalChunk != null && finalChunk.length > 0) {
                    JSObject chunkPayload = new JSObject();
                    chunkPayload.put("audio", Base64.encodeToString(finalChunk, Base64.NO_WRAP));
                    chunkPayload.put("sampleRate", PCM_SAMPLE_RATE);
                    chunkPayload.put("durationMs", (finalChunk.length / 2) * 1000 / PCM_SAMPLE_RATE);
                    notifyListeners("recordChunk", chunkPayload);
                }
            });

            long now = System.currentTimeMillis();
            if (rms >= 0.018) {
                speechSeen = true;
                silenceSince = 0L;
            } else if (speechSeen && silenceSince == 0L) {
                silenceSince = now;
            }

            boolean tooLong = now - startedAt > MAX_RECORD_SECONDS * 1000L;
            boolean silentEnd = speechSeen
                && now - startedAt > 1800L
                && silenceSince > 0L
                && now - silenceSince > 2600L;
            if (tooLong || silentEnd) {
                final long durationMs = now - startedAt;
                recording = false;
                try {
                    activeRecorder.stop();
                } catch (Exception ignored) {
                    // ignore
                }
                mainHandler.post(() -> {
                    JSObject payload = new JSObject();
                    payload.put("durationMs", durationMs);
                    notifyListeners("recordAutoStop", payload);
                });
                break;
            }
        }
    }

    private void startAacRecording(PluginCall call) {
        mainHandler.post(() -> {
            Exception lastError = null;
            try {
                destroyRecognizerLocked();
                stopRecordingInternal();
                // Some devices accept setAudioSamplingRate(16000), but reject
                // it later in prepare()/start(). Retry the complete recorder,
                // including a device-default rate, instead of system speech.
                for (int source : new int[] { MediaRecorder.AudioSource.MIC, MediaRecorder.AudioSource.VOICE_RECOGNITION }) {
                    for (int rate : new int[] { 16000, 44100, 0 }) {
                        try {
                            recordFile = new File(getContext().getCacheDir(), "relay-voice-" + System.nanoTime() + ".m4a");
                            mediaRecorder = new MediaRecorder();
                            mediaRecorder.setAudioSource(source);
                            mediaRecorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4);
                            mediaRecorder.setAudioEncoder(MediaRecorder.AudioEncoder.AAC);
                            mediaRecorder.setAudioChannels(1);
                            if (rate > 0) {
                                mediaRecorder.setAudioEncodingBitRate(24000);
                                mediaRecorder.setAudioSamplingRate(rate);
                            }
                            mediaRecorder.setOutputFile(recordFile.getAbsolutePath());
                            mediaRecorder.prepare();
                            mediaRecorder.start();
                            mediaRecorderStopped = false;
                            recording = true;
                            recordStartedAt = System.currentTimeMillis();
                            startAmplitudePolling();
                            JSObject res = new JSObject();
                            res.put("started", true);
                            res.put("format", "aac");
                            call.resolve(res);
                            return;
                        } catch (SecurityException e) {
                            throw e;
                        } catch (Exception e) {
                            lastError = e;
                            stopRecordingInternal();
                        }
                    }
                }
                throw lastError != null ? lastError : new IllegalStateException("没有可用的录音配置");
            } catch (Exception e) {
                stopRecordingInternal();
                call.reject("录音启动失败：" + e.getMessage()
                    + "（请检查系统麦克风总开关，以及是否被通话或其他应用占用）", "AUDIO_CAPTURE_FAILED");
            }
        });
    }

    private void startAmplitudePolling() {
        stopAmplitudePolling();
        amplitudeHandler = new Handler(Looper.getMainLooper());
        final long startedAt = System.currentTimeMillis();
        final boolean[] speechSeen = { false };
        final long[] silenceSince = { 0L };
        amplitudeTask = new Runnable() {
            @Override
            public void run() {
                if (!recording || mediaRecorder == null) return;
                int amplitude = 0;
                try {
                    amplitude = mediaRecorder.getMaxAmplitude();
                } catch (Exception ignored) {
                    // ignore
                }
                long now = System.currentTimeMillis();
                JSObject payload = new JSObject();
                payload.put("level", Math.min(1.0, amplitude / 12000.0));
                notifyListeners("recordLevel", payload);
                if (amplitude > 2500) {
                    speechSeen[0] = true;
                    silenceSince[0] = 0L;
                } else if (speechSeen[0] && silenceSince[0] == 0L) {
                    silenceSince[0] = now;
                }
                boolean tooLong = now - startedAt > MAX_RECORD_SECONDS * 1000L;
                boolean silentEnd = speechSeen[0]
                    && now - startedAt > 1500L
                    && silenceSince[0] > 0L
                    && now - silenceSince[0] > 1500L;
                if (tooLong || silentEnd) {
                    autoStopRecording();
                    return;
                }
                amplitudeHandler.postDelayed(this, 120);
            }
        };
        amplitudeHandler.postDelayed(amplitudeTask, 150);
    }

    private void stopAmplitudePolling() {
        if (amplitudeHandler != null && amplitudeTask != null) {
            amplitudeHandler.removeCallbacks(amplitudeTask);
        }
        amplitudeTask = null;
        amplitudeHandler = null;
    }

    private void autoStopRecording() {
        final long durationMs = System.currentTimeMillis() - recordStartedAt;
        mainHandler.post(() -> {
            try {
                if (mediaRecorder != null && !mediaRecorderStopped) {
                    mediaRecorder.stop();
                    mediaRecorderStopped = true;
                }
            } catch (Exception ignored) {
                // 录音太短时 stop 会抛异常，忽略
            }
            recording = false;
            stopAmplitudePolling();
            JSObject payload = new JSObject();
            payload.put("durationMs", durationMs);
            notifyListeners("recordAutoStop", payload);
        });
    }

    @PluginMethod
    public void stopRecording(PluginCall call) {
        mainHandler.post(() -> {
            try {
                if (pcmMode) {
                    recording = false;
                    AudioRecord rec = pcmRecorder;
                    pcmRecorder = null;
                    if (rec != null) {
                        try {
                            if (rec.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
                                rec.stop();
                            }
                        } catch (Exception ignored) {}
                        try {
                            rec.release();
                        } catch (Exception ignored) {}
                    }
                    Thread t = pcmThread;
                    pcmThread = null;
                    if (t != null) {
                        try {
                            t.join(450);
                        } catch (InterruptedException ignored) {
                            Thread.currentThread().interrupt();
                        }
                    }
                    byte[] fullData;
                    byte[] tailData;
                    synchronized (pcmLock) {
                        fullData = pcmFullBuffer != null ? pcmFullBuffer.toByteArray() : new byte[0];
                        tailData = pcmPendingChunk != null ? pcmPendingChunk.toByteArray() : new byte[0];
                        pcmFullBuffer = null;
                        pcmPendingChunk = null;
                    }
                    pcmMode = false;
                    if (fullData.length == 0) {
                        call.reject("没有录到声音，请重试");
                        return;
                    }
                    long durationMs = (fullData.length / 2L) * 1000L / PCM_SAMPLE_RATE;
                    JSObject res = new JSObject();
                    res.put("audio", Base64.encodeToString(fullData, Base64.NO_WRAP));
                    if (tailData.length > 0) {
                        res.put("tailAudio", Base64.encodeToString(tailData, Base64.NO_WRAP));
                    }
                    res.put("format", "pcm16");
                    res.put("sampleRate", PCM_SAMPLE_RATE);
                    res.put("durationMs", durationMs);
                    res.put("streamed", true);
                    call.resolve(res);
                    return;
                }

                recording = false;
                stopAmplitudePolling();
                if (mediaRecorder != null) {
                    if (!mediaRecorderStopped) {
                        try {
                            mediaRecorder.stop();
                        } catch (Exception ignored) {
                            // ignore
                        }
                    }
                    try {
                        mediaRecorder.release();
                    } catch (Exception ignored) {
                        // ignore
                    }
                    mediaRecorder = null;
                    mediaRecorderStopped = false;
                }
                File file = recordFile;
                recordFile = null;
                byte[] data = new byte[0];
                if (file != null && file.exists()) {
                    try (java.io.FileInputStream in = new java.io.FileInputStream(file)) {
                        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream((int) file.length());
                        byte[] buffer = new byte[8192];
                        int read;
                        while ((read = in.read(buffer)) > 0) {
                            out.write(buffer, 0, read);
                        }
                        data = out.toByteArray();
                    } catch (Exception ignored) {
                        // ignore
                    }
                    //noinspection ResultOfMethodCallIgnored
                    file.delete();
                }
                if (data.length == 0) {
                    call.reject("没有录到声音，请重试");
                    return;
                }
                JSObject res = new JSObject();
                res.put("audio", Base64.encodeToString(data, Base64.NO_WRAP));
                res.put("format", "aac");
                res.put("durationMs", System.currentTimeMillis() - recordStartedAt);
                call.resolve(res);
            } catch (Exception e) {
                stopRecordingInternal();
                call.reject("录音停止失败：" + e.getMessage());
            }
        });
    }

    private void stopRecordingInternal() {
        recording = false;
        stopAmplitudePolling();
        if (pcmRecorder != null) {
            try {
                if (pcmRecorder.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
                    pcmRecorder.stop();
                }
            } catch (Exception ignored) {}
            try {
                pcmRecorder.release();
            } catch (Exception ignored) {}
            pcmRecorder = null;
        }
        if (pcmThread != null) {
            try {
                pcmThread.join(250);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
            pcmThread = null;
        }
        synchronized (pcmLock) {
            pcmFullBuffer = null;
            pcmPendingChunk = null;
        }
        pcmMode = false;

        if (mediaRecorder != null) {
            try {
                if (!mediaRecorderStopped) {
                    mediaRecorder.stop();
                }
            } catch (Exception ignored) {
                // ignore
            }
            try {
                mediaRecorder.release();
            } catch (Exception ignored) {
                // ignore
            }
            mediaRecorder = null;
        }
        mediaRecorderStopped = false;
        if (recordFile != null) {
            //noinspection ResultOfMethodCallIgnored
            recordFile.delete();
            recordFile = null;
        }
    }

    private Intent buildSpeechIntent(String language) {
        Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, language);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, language);
        intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
        intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
        intent.putExtra(RecognizerIntent.EXTRA_PROMPT, "请开始说话…");
        return intent;
    }

    private void startRecognitionInternal(PluginCall call) {
        String lang = call.getString("language", "zh-CN");
        Intent intent = buildSpeechIntent(lang != null ? lang : "zh-CN");

        // Prefer system RecognizerIntent dialog if inline SpeechRecognizer isn't available
        boolean inlineAvailable = SpeechRecognizer.isRecognitionAvailable(getContext());
        if (!inlineAvailable) {
            launchActivityRecognizer(call, intent);
            return;
        }

        mainHandler.post(() -> {
            try {
                destroyRecognizerLocked();
                recognizer = SpeechRecognizer.createSpeechRecognizer(getContext());
                recognizer.setRecognitionListener(new RecognitionListener() {
                    @Override
                    public void onReadyForSpeech(Bundle params) {
                        isListening = true;
                        notifyListeners("speechState", new JSObject().put("listening", true));
                    }

                    @Override
                    public void onBeginningOfSpeech() {}

                    @Override
                    public void onRmsChanged(float rmsdB) {}

                    @Override
                    public void onBufferReceived(byte[] buffer) {}

                    @Override
                    public void onEndOfSpeech() {
                        isListening = false;
                        notifyListeners("speechState", new JSObject().put("listening", false));
                    }

                    @Override
                    public void onError(int error) {
                        isListening = false;
                        notifyListeners("speechState", new JSObject().put("listening", false));
                        destroyRecognizerLocked();

                        boolean canFallback =
                            (error == SpeechRecognizer.ERROR_CLIENT
                                || error == SpeechRecognizer.ERROR_SERVER
                                || error == SpeechRecognizer.ERROR_RECOGNIZER_BUSY
                                || error == 12
                                || error == 14)
                            && intent.resolveActivity(getContext().getPackageManager()) != null;

                        String reason = mapSpeechError(error);
                        JSObject errPayload = new JSObject();
                        errPayload.put("message", reason);
                        errPayload.put("code", error);
                        errPayload.put("fallbackAvailable", canFallback);
                        notifyListeners("speechError", errPayload);
                    }

                    @Override
                    public void onResults(Bundle results) {
                        isListening = false;
                        notifyListeners("speechState", new JSObject().put("listening", false));
                        ArrayList<String> matches = results != null
                            ? results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                            : null;
                        if (matches != null && !matches.isEmpty()) {
                            JSObject payload = new JSObject();
                            payload.put("transcript", matches.get(0));
                            payload.put("isFinal", true);
                            notifyListeners("speechResult", payload);
                        }
                        destroyRecognizerLocked();
                    }

                    @Override
                    public void onPartialResults(Bundle partialResults) {
                        ArrayList<String> matches = partialResults != null
                            ? partialResults.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                            : null;
                        if (matches != null && !matches.isEmpty()) {
                            String text = matches.get(0);
                            if (text != null && !text.isEmpty()) {
                                JSObject payload = new JSObject();
                                payload.put("transcript", text);
                                payload.put("isFinal", false);
                                notifyListeners("speechResult", payload);
                            }
                        }
                    }

                    @Override
                    public void onEvent(int eventType, Bundle params) {}
                });

                isListening = true;
                recognizer.startListening(intent);
                JSObject res = new JSObject();
                res.put("mode", "inline");
                call.resolve(res);
            } catch (Exception e) {
                isListening = false;
                destroyRecognizerLocked();
                launchActivityRecognizer(call, intent);
            }
        });
    }

    @PluginMethod
    public void startDialog(PluginCall call) {
        String lang = call.getString("language", "zh-CN");
        Intent intent = buildSpeechIntent(lang != null ? lang : "zh-CN");
        launchActivityRecognizer(call, intent);
    }

    private void launchActivityRecognizer(PluginCall call, Intent intent) {
        if (intent.resolveActivity(getContext().getPackageManager()) == null) {
            call.reject("当前手机未安装系统语音识别服务，请直接使用系统键盘自带的语音输入键");
            return;
        }
        try {
            startActivityForResult(call, intent, "handleSpeechActivityResult");
        } catch (Exception e) {
            call.reject("无法唤起系统语音识别：" + e.getMessage());
        }
    }

    @ActivityCallback
    private void handleSpeechActivityResult(PluginCall call, ActivityResult result) {
        notifyListeners("speechState", new JSObject().put("listening", false));
        if (result.getResultCode() == Activity.RESULT_OK && result.getData() != null) {
            ArrayList<String> matches = result.getData().getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS);
            if (matches != null && !matches.isEmpty()) {
                String transcript = matches.get(0);
                JSObject payload = new JSObject();
                payload.put("transcript", transcript);
                payload.put("isFinal", true);
                notifyListeners("speechResult", payload);

                JSObject res = new JSObject();
                res.put("mode", "activity");
                res.put("transcript", transcript);
                call.resolve(res);
                return;
            }
        }
        JSObject res = new JSObject();
        res.put("mode", "activity");
        res.put("transcript", "");
        call.resolve(res);
    }

    @PluginMethod
    public void stop(PluginCall call) {
        mainHandler.post(() -> {
            if (recognizer != null && isListening) {
                try {
                    recognizer.stopListening();
                } catch (Exception ignored) {
                    // ignore
                }
            }
            isListening = false;
            notifyListeners("speechState", new JSObject().put("listening", false));
            call.resolve();
        });
    }

    private void destroyRecognizerLocked() {
        if (recognizer != null) {
            try {
                recognizer.cancel();
                recognizer.destroy();
            } catch (Exception ignored) {
                // ignore
            }
            recognizer = null;
        }
    }

    private String mapSpeechError(int code) {
        switch (code) {
            case SpeechRecognizer.ERROR_AUDIO:
                return "音频录制失败，请确认麦克风未被其他应用占用";
            case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS:
                return getPermissionState("audio") == PermissionState.GRANTED
                    ? "麦克风已授权，但系统语音识别服务拒绝访问；请配置云端服务器后使用录音转写"
                    : "缺少麦克风权限，请在系统设置中允许 Relay 访问麦克风";
            case SpeechRecognizer.ERROR_NETWORK:
            case SpeechRecognizer.ERROR_NETWORK_TIMEOUT:
                return "系统语音引擎需要联网，请检查网络或改用输入法语音输入";
            case SpeechRecognizer.ERROR_NO_MATCH:
            case SpeechRecognizer.ERROR_SPEECH_TIMEOUT:
                return "没有听清说话内容，请靠近麦克风重试";
            default:
                return "系统语音服务暂不可用（错误码 " + code + "），可直接使用手机键盘语音输入";
        }
    }

    @Override
    protected void handleOnDestroy() {
        mainHandler.post(() -> {
            destroyRecognizerLocked();
            stopRecordingInternal();
        });
        super.handleOnDestroy();
    }
}

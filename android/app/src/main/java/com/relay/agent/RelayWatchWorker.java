package com.relay.agent;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;

/**
 * 后台监视器：前台服务里定时查会话状态，回合结束时用本地通知弹出回复摘要。
 * 不依赖 WebView，灭屏也能工作。
 */
public final class RelayWatchWorker {
    public static final String PREFS = "relay_watch";
    public static final String KEY_URL = "watch_url";
    public static final String KEY_SESSION = "watch_session";
    public static final String KEY_ENABLED = "watch_enabled";
    public static final String KEY_CURSOR = "watch_cursor";

    private static final MediaType JSON = MediaType.get("application/json; charset=utf-8");
    private static final OkHttpClient CLIENT = new OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .build();

    private static volatile boolean wasRunning = false;
    private static volatile boolean primed = false;
    private static volatile String lastSession = "";

    private RelayWatchWorker() {}

    public static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    public static void saveTarget(Context context, String url, String sessionId) {
        prefs(context)
            .edit()
            .putString(KEY_URL, url == null ? "" : url.trim())
            .putString(KEY_SESSION, sessionId == null ? "" : sessionId.trim())
            .putBoolean(KEY_ENABLED, true)
            .apply();
        primed = false;
        wasRunning = false;
    }

    public static void clear(Context context) {
        prefs(context).edit().putBoolean(KEY_ENABLED, false).apply();
        primed = false;
        wasRunning = false;
    }

    /** 一次轮询；网络异常静默跳过。 */
    public static void tick(Context context) {
        try {
            SharedPreferences sp = prefs(context);
            if (!sp.getBoolean(KEY_ENABLED, false)) return;
            String url = sp.getString(KEY_URL, "");
            String sessionId = sp.getString(KEY_SESSION, "");
            if (url == null || url.isEmpty() || sessionId == null || sessionId.isEmpty()) return;
            if (!sessionId.equals(lastSession)) {
                lastSession = sessionId;
                primed = false;
                wasRunning = false;
            }

            long[] state = fetchState(url, sessionId);
            if (state == null) return;
            boolean running = state[0] == 1L;
            long cursor = state[1];

            if (!primed) {
                primed = true;
                wasRunning = running;
                sp.edit().putLong(KEY_CURSOR, cursor).apply();
                return;
            }

            if (wasRunning && !running) {
                long lastCursor = sp.getLong(KEY_CURSOR, 0L);
                if (cursor > lastCursor) {
                    String text = fetchLastAssistantText(url, sessionId);
                    if (text != null && !text.trim().isEmpty()) {
                        String body = text.length() > 180 ? text.substring(0, 180) + "…" : text;
                        int notifId = 9000 + Math.abs(sessionId.hashCode()) % 1000;
                        RelayReminderReceiver.showNotification(
                            context,
                            notifId,
                            "Relay 助理回复完成",
                            body,
                            RelayReminderReceiver.CHANNEL_UPDATES
                        );
                    }
                    sp.edit().putLong(KEY_CURSOR, cursor).apply();
                }
            }
            wasRunning = running;
        } catch (Throwable ignored) {
            // 后台轮询失败不打扰用户
        }
    }

    /** @return [running?1:0, cursor] or null */
    private static long[] fetchState(String baseUrl, String sessionId) {
        try {
            String endpoint = baseUrl.replaceAll("/+$", "") + "/api/session/state";
            JSONObject args = new JSONObject()
                .put("request", new JSONObject().put("sessionId", sessionId));
            JSONObject body = new JSONObject()
                .put("type", "client-request")
                .put("rpcId", "relay-watch-" + System.currentTimeMillis())
                .put("method", "session/state")
                .put("payload", new JSONObject().put("args", args));
            Request request = new Request.Builder()
                .url(endpoint)
                .post(RequestBody.create(body.toString(), JSON))
                .build();
            try (Response response = CLIENT.newCall(request).execute()) {
                if (!response.isSuccessful() || response.body() == null) return null;
                JSONObject root = new JSONObject(response.body().string());
                JSONObject result = root.optJSONObject("result");
                if (result == null || !result.optBoolean("ok", false)) return null;
                JSONObject value = result.optJSONObject("value");
                if (value == null) return null;
                long running = value.optBoolean("running", false) ? 1L : 0L;
                long cursor = value.optLong("cursor", 0L);
                return new long[] { running, cursor };
            }
        } catch (Throwable ignored) {
            return null;
        }
    }

    /** 打开一次 session/follow 拿快照，取最后一段 assistant 文本。 */
    private static String fetchLastAssistantText(String baseUrl, String sessionId) {
        final String wsUrl = baseUrl.replaceAll("/+$", "")
            .replaceFirst("^https://", "wss://")
            .replaceFirst("^http://", "ws://") + "/api/remote.mux";
        final String[] textRef = new String[] { null };
        final CountDownLatch latch = new CountDownLatch(1);
        WebSocket socket = null;
        try {
            Request request = new Request.Builder().url(wsUrl).build();
            socket = CLIENT.newWebSocket(
                request,
                new WebSocketListener() {
                    @Override
                    public void onOpen(WebSocket webSocket, okhttp3.Response response) {
                        try {
                            JSONObject open = new JSONObject()
                                .put("type", "open")
                                .put("streamId", "watch-1")
                                .put("endpoint", "session/follow")
                                .put(
                                    "payload",
                                    new JSONObject().put(
                                        "args",
                                        new JSONObject().put(
                                            "request",
                                            new JSONObject()
                                                .put(
                                                    "address",
                                                    new JSONObject()
                                                        .put("kind", "session")
                                                        .put("sessionId", sessionId)
                                                )
                                                .put("assistantStream", true)
                                        )
                                    )
                                );
                            webSocket.send(open.toString());
                        } catch (Throwable ignored) {
                            latch.countDown();
                        }
                    }

                    @Override
                    public void onMessage(WebSocket webSocket, String text) {
                        try {
                            String extracted = extractAssistantText(new JSONObject(text));
                            if (extracted != null && !extracted.isEmpty()) textRef[0] = extracted;
                        } catch (Throwable ignored) {
                            // ignore frame
                        }
                        latch.countDown();
                        webSocket.close(1000, "done");
                    }

                    @Override
                    public void onFailure(WebSocket webSocket, Throwable t, okhttp3.Response response) {
                        latch.countDown();
                    }
                }
            );
            latch.await(8, TimeUnit.SECONDS);
            return textRef[0];
        } catch (Throwable ignored) {
            return null;
        } finally {
            if (socket != null) {
                try {
                    socket.close(1000, "done");
                } catch (Throwable ignored) {
                    // ignore
                }
            }
        }
    }

    private static String extractAssistantText(JSONObject frame) {
        JSONObject value = frame.optJSONObject("value");
        if (value == null) value = frame;
        JSONArray records = value.optJSONArray("records");
        if (records == null) return null;
        StringBuilder current = new StringBuilder();
        String latest = null;
        for (int i = 0; i < records.length(); i += 1) {
            JSONObject record = records.optJSONObject(i);
            if (record == null) continue;
            JSONObject event = record.optJSONObject("event");
            if (event == null) event = record;
            String type = event.optString("type", "");
            if ("turn/start".equals(type) || "turn/end".equals(type)) {
                if (current.length() > 0) latest = current.toString();
                current.setLength(0);
                continue;
            }
            if (!"assistant/message".equals(type)) continue;
            JSONObject data = event.optJSONObject("data");
            if (data == null) continue;
            JSONObject message = data.optJSONObject("message");
            if (message == null) continue;
            JSONArray content = message.optJSONArray("content");
            if (content == null) continue;
            for (int c = 0; c < content.length(); c += 1) {
                JSONObject block = content.optJSONObject(c);
                if (block == null) continue;
                if (!"text".equals(block.optString("type", ""))) continue;
                String piece = block.optString("text", "");
                if (piece.isEmpty()) continue;
                if (current.length() > 0) current.append('\n');
                current.append(piece);
            }
        }
        if (current.length() > 0) latest = current.toString();
        return latest;
    }
}

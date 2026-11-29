package com.relay.agent;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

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
 *
 * 可靠性要点（2026-11-29）：
 * - 不再只靠 running→idle 的瞬间，cursor 有推进且已空闲也会补一次判定，
 *   避免两次 tick 之间（12s）结束的短回合被漏掉；
 * - 进程被杀/服务重启后，用持久化的 lastSeq 判断「离开期间是否完成了新回复」；
 * - 每次 tick 都把时间、目标、cursor、变化写进 SharedPreferences，用户复现一次即可定位。
 */
public final class RelayWatchWorker {
    public static final String PREFS = "relay_watch";
    public static final String KEY_URL = "watch_url";
    public static final String KEY_SESSION = "watch_session";
    public static final String KEY_ENABLED = "watch_enabled";
    public static final String KEY_CURSOR = "watch_cursor";
    public static final String KEY_LAST_SEQ = "watch_last_seq";
    public static final String KEY_LAST_TEXT = "watch_last_text";
    public static final String KEY_LAST_SESSION = "watch_last_session";
    public static final String KEY_PENDING_TEXT = "watch_pending_text";
    public static final String KEY_LOG = "watch_log";

    private static final String TAG = "RelayWatch";
    private static final int MAX_LOG_LINES = 2000;
    private static final Object LOG_LOCK = new Object();
    private static final AtomicBoolean TICK_IN_FLIGHT = new AtomicBoolean(false);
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
        String cleanUrl = url == null ? "" : url.trim();
        String cleanSession = sessionId == null ? "" : sessionId.trim();
        SharedPreferences sp = prefs(context);
        boolean wasEnabled = sp.getBoolean(KEY_ENABLED, false);
        boolean sameTarget = cleanUrl.equals(sp.getString(KEY_URL, ""))
            && cleanSession.equals(sp.getString(KEY_SESSION, ""));
        sp.edit()
            .putString(KEY_URL, cleanUrl)
            .putString(KEY_SESSION, cleanSession)
            .putBoolean(KEY_ENABLED, true)
            .apply();
        // App 前台每收到一条增量都会重复调用；目标没变时不能重置 primed，
        // 否则 tick 一直在「重新基线化」，永远不会判定回合结束。
        if (!sameTarget || !wasEnabled) {
            primed = false;
            wasRunning = false;
            appendLog(context, "target saved session=" + shortId(cleanSession));
        }
    }

    public static void clear(Context context) {
        prefs(context).edit().putBoolean(KEY_ENABLED, false).remove(KEY_PENDING_TEXT).apply();
        primed = false;
        wasRunning = false;
        appendLog(context, "target cleared");
    }

    /** 一条落盘日志（SharedPreferences，进程被杀也不丢）。 */
    public static void appendLog(Context context, String message) {
        if (context == null) return;
        try {
            String line = new SimpleDateFormat("MM-dd HH:mm:ss", Locale.US).format(new Date())
                + " " + message;
            Log.i(TAG, message);
            synchronized (LOG_LOCK) {
                SharedPreferences sp = prefs(context);
                String previous = sp.getString(KEY_LOG, "");
                String next = previous == null || previous.isEmpty() ? line : previous + "\n" + line;
                String[] lines = next.split("\n", -1);
                if (lines.length > MAX_LOG_LINES) {
                    StringBuilder sb = new StringBuilder();
                    int start = lines.length - MAX_LOG_LINES;
                    for (int i = start; i < lines.length; i += 1) {
                        if (sb.length() > 0) sb.append('\n');
                        sb.append(lines[i]);
                    }
                    next = sb.toString();
                }
                // commit（而非 apply）保证崩溃/杀进程后日志还在
                sp.edit().putString(KEY_LOG, next).commit();
            }
        } catch (Throwable ignored) {
            // 日志本身绝不能影响通知主流程
        }
    }

    public static String readLog(Context context) {
        if (context == null) return "";
        try {
            return prefs(context).getString(KEY_LOG, "");
        } catch (Throwable ignored) {
            return "";
        }
    }

    /**
     * 一次轮询（单飞：上一次没跑完就跳过，避免 12s 定时器堆积）。
     * @return 当前回合是否仍在运行（供前台服务决定是否持 WakeLock）
     */
    public static boolean tick(Context context) {
        if (!TICK_IN_FLIGHT.compareAndSet(false, true)) {
            appendLog(context, "tick skipped: previous still running");
            return wasRunning;
        }
        try {
            return tickInternal(context);
        } finally {
            TICK_IN_FLIGHT.set(false);
        }
    }

    private static boolean tickInternal(Context context) {
        try {
            SharedPreferences sp = prefs(context);
            if (!sp.getBoolean(KEY_ENABLED, false)) return false;
            String url = sp.getString(KEY_URL, "");
            String sessionId = sp.getString(KEY_SESSION, "");
            if (url == null || url.isEmpty() || sessionId == null || sessionId.isEmpty()) {
                appendLog(context, "tick skipped: empty target");
                return false;
            }

            // 切换目标会话时重置通知基线，避免拿旧会话的 seq 误判
            String storedSession = sp.getString(KEY_LAST_SESSION, "");
            if (!sessionId.equals(storedSession)) {
                sp.edit()
                    .putString(KEY_LAST_SESSION, sessionId)
                    .putLong(KEY_CURSOR, -1L)
                    .putLong(KEY_LAST_SEQ, -1L)
                    .putString(KEY_LAST_TEXT, "")
                    .remove(KEY_PENDING_TEXT)
                    .apply();
                primed = false;
                wasRunning = false;
                appendLog(context, "session switched -> reset baseline session=" + shortId(sessionId));
            }

            if (!sessionId.equals(lastSession)) {
                lastSession = sessionId;
                primed = false;
                wasRunning = false;
            }

            // 之前因通知权限被拒而没弹出的回复：权限恢复后补发一次
            String pendingText = sp.getString(KEY_PENDING_TEXT, "");
            if (pendingText != null && !pendingText.trim().isEmpty()) {
                if (postNotification(context, sessionId, pendingText)) {
                    sp.edit().remove(KEY_PENDING_TEXT).apply();
                    appendLog(context, "pending notify delivered, len=" + pendingText.length());
                } else {
                    appendLog(context, "pending notify still blocked");
                }
            }

            long[] state = fetchState(url, sessionId);
            if (state == null) {
                appendLog(context, "tick state=fail session=" + shortId(sessionId));
                return false;
            }
            boolean running = state[0] == 1L;
            long cursor = state[1];
            long lastCursor = sp.getLong(KEY_CURSOR, -1L);

            if (!primed) {
                primed = true;
                wasRunning = running;
                LastAssistant current = fetchLastAssistant(url, sessionId);
                long storedSeq = sp.getLong(KEY_LAST_SEQ, -1L);
                String storedText = sp.getString(KEY_LAST_TEXT, "");
                boolean recoveredNewReply = false;
                if (current != null && current.text != null && !current.text.trim().isEmpty()) {
                    boolean newer = current.seq >= 0 && current.seq > storedSeq;
                    boolean changed = !current.text.equals(storedText == null ? "" : storedText);
                    if (newer && changed) {
                        recoveredNewReply = postNotification(context, sessionId, current.text);
                        if (!recoveredNewReply) {
                            sp.edit().putString(KEY_PENDING_TEXT, current.text).apply();
                        }
                    }
                    // 无论是否弹出都推进基线，避免同一条回复反复判定
                    sp.edit()
                        .putLong(KEY_LAST_SEQ, current.seq)
                        .putString(KEY_LAST_TEXT, current.text)
                        .apply();
                }
                sp.edit().putLong(KEY_CURSOR, cursor).apply();
                appendLog(context, "tick prime running=" + running + " cursor=" + cursor
                    + " lastSeq=" + storedSeq
                    + " curSeq=" + (current == null ? -1 : current.seq)
                    + " recovered=" + recoveredNewReply);
                return running;
            }

            // 只认「向前推进」，服务端重置/压缩导致 cursor 回退时不要误判完成
            boolean cursorMoved = lastCursor >= 0 && cursor > lastCursor;
            boolean finished = (wasRunning && !running) || (!running && cursorMoved);
            appendLog(context, "tick running=" + running + " cursor=" + cursor
                + " last=" + lastCursor + " moved=" + cursorMoved + " finished=" + finished);

            if (finished) {
                LastAssistant latest = fetchLastAssistant(url, sessionId);
                long lastSeq = sp.getLong(KEY_LAST_SEQ, -1L);
                String lastText = sp.getString(KEY_LAST_TEXT, "");
                boolean hasText = latest != null && latest.text != null && !latest.text.trim().isEmpty();
                boolean fresh = false;
                if (hasText) {
                    fresh = latest.seq >= 0
                        ? latest.seq > lastSeq
                        : !latest.text.equals(lastText == null ? "" : lastText);
                }
                if (fresh) {
                    boolean posted = postNotification(context, sessionId, latest.text);
                    appendLog(context, posted
                        ? "notify ok seq=" + latest.seq
                        : "notify blocked -> pending seq=" + latest.seq);
                    if (!posted) {
                        sp.edit().putString(KEY_PENDING_TEXT, latest.text).apply();
                    }
                    // 成功失败都推进基线，防止已看过的回复反复弹/反复判
                    sp.edit()
                        .putLong(KEY_LAST_SEQ, latest.seq)
                        .putString(KEY_LAST_TEXT, latest.text)
                        .apply();
                } else {
                    appendLog(context, "finished but no new assistant text (seq="
                        + (latest == null ? -1 : latest.seq) + ")");
                }
                sp.edit().putLong(KEY_CURSOR, cursor).apply();
            } else if (cursorMoved) {
                sp.edit().putLong(KEY_CURSOR, cursor).apply();
            }

            wasRunning = running;
            return running;
        } catch (Throwable t) {
            appendLog(context, "tick error " + t.getClass().getSimpleName());
            return false;
        }
    }

    private static boolean postNotification(Context context, String sessionId, String text) {
        try {
            String body = text.length() > 180 ? text.substring(0, 180) + "…" : text;
            int notifId = 812000 + Math.abs(sessionId.hashCode() % 1000);
            return RelayReminderReceiver.showNotification(
                context,
                notifId,
                "Relay 助理回复完成",
                body,
                RelayReminderReceiver.CHANNEL_UPDATES
            );
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static String shortId(String id) {
        if (id == null) return "";
        return id.length() > 8 ? id.substring(0, 8) : id;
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
                long cursor = value.optLong("cursor", -1L);
                return new long[] { running, cursor };
            }
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static final class LastAssistant {
        final String text;
        final long seq;

        LastAssistant(String text, long seq) {
            this.text = text;
            this.seq = seq;
        }
    }

    /** 打开一次 session/follow 拿快照，取最后一个回合的最后一段 assistant 文本与 seq。 */
    private static LastAssistant fetchLastAssistant(String baseUrl, String sessionId) {
        final String wsUrl = baseUrl.replaceAll("/+$", "")
            .replaceFirst("^https://", "wss://")
            .replaceFirst("^http://", "ws://") + "/api/remote.mux";
        final LastAssistant[] resultRef = new LastAssistant[] { null };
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
                            LastAssistant extracted = extractLastAssistant(new JSONObject(text));
                            if (extracted != null && extracted.text != null
                                && !extracted.text.trim().isEmpty()) {
                                resultRef[0] = extracted;
                                latch.countDown();
                                webSocket.close(1000, "done");
                            }
                        } catch (Throwable ignored) {
                            // ignore non-snapshot frame
                        }
                    }

                    @Override
                    public void onFailure(WebSocket webSocket, Throwable t, okhttp3.Response response) {
                        latch.countDown();
                    }
                }
            );
            latch.await(8, TimeUnit.SECONDS);
            return resultRef[0];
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

    private static LastAssistant extractLastAssistant(JSONObject frame) {
        // remote.mux 的帧可能是 {type:'item', streamId, item:{...snapshot}}，
        // 也可能直接把 snapshot 字段放在 value/data/payload 里，逐层剥开。
        JSONObject snapshot = frame;
        for (int depth = 0; depth < 4; depth += 1) {
            if (snapshot.optJSONArray("records") != null) break;
            JSONObject nested = null;
            String[] wrapperKeys = new String[] { "item", "value", "data", "payload" };
            for (String key : wrapperKeys) {
                JSONObject candidate = snapshot.optJSONObject(key);
                if (candidate != null) {
                    nested = candidate;
                    break;
                }
            }
            if (nested == null) {
                nested = snapshot.optJSONObject("snapshot");
            }
            if (nested == null) break;
            snapshot = nested;
        }
        JSONArray records = snapshot.optJSONArray("records");
        if (records == null) return null;
        StringBuilder current = new StringBuilder();
        String latestText = null;
        long latestSeq = -1L;
        for (int i = 0; i < records.length(); i += 1) {
            JSONObject record = records.optJSONObject(i);
            if (record == null) continue;
            JSONObject event = record.optJSONObject("event");
            if (event == null) event = record;
            String type = event.optString("type", "");
            if ("turn/start".equals(type) || "turn/end".equals(type)) {
                if (current.length() > 0) latestText = current.toString();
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
            StringBuilder piece = new StringBuilder();
            for (int c = 0; c < content.length(); c += 1) {
                JSONObject block = content.optJSONObject(c);
                if (block == null) continue;
                if (!"text".equals(block.optString("type", ""))) continue;
                String text = block.optString("text", "");
                if (text.isEmpty()) continue;
                if (piece.length() > 0) piece.append('\n');
                piece.append(text);
            }
            if (piece.length() == 0) continue;
            // 同一个 turn 里后到的 assistant/message 是更完整的最终文本：覆盖而不是拼接
            current.setLength(0);
            current.append(piece);
            latestSeq = event.optLong("seq", record.optLong("seq", latestSeq));
            latestText = current.toString();
        }
        if (current.length() > 0) latestText = current.toString();
        if (latestText == null || latestText.trim().isEmpty()) return null;
        return new LastAssistant(latestText, latestSeq);
    }
}

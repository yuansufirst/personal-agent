package com.relay.agent;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.os.Handler;
import android.os.Looper;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.URI;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import okhttp3.Call;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;

/**
 * Network-constrained durable uploader for P2 unified perception events (non-finance).
 * Combines immediate opportunistic HTTPS batch delivery with persistent JobScheduler retry
 * and exponential backoff, without relying on WebView or WebSocket connections.
 */
public class EventUploadService extends JobService {
    private static final int JOB_ID = 4303;
    private static final int BATCH_SIZE = 20;
    private static final int MAX_BATCHES_PER_RUN = 5;
    private static final MediaType JSON_MEDIA = MediaType.parse("application/json; charset=utf-8");

    private static final OkHttpClient HTTP = new OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .callTimeout(30, TimeUnit.SECONDS)
        .followRedirects(false)
        .followSslRedirects(false)
        .build();

    private static final ExecutorService IMMEDIATE_EXECUTOR = Executors.newSingleThreadExecutor();
    private static final AtomicBoolean UPLOAD_IN_FLIGHT = new AtomicBoolean(false);

    private volatile boolean stopped;
    private volatile Call currentCall;

    /** Schedules persistent network-constrained background retry via Android JobScheduler. */
    public static void schedule(Context context) {
        try {
            Context appCtx = context.getApplicationContext();
            if (!NotificationEventStore.get(appCtx).hasPendingForSync(appCtx)) return;
            JobScheduler scheduler = (JobScheduler) appCtx.getSystemService(Context.JOB_SCHEDULER_SERVICE);
            if (scheduler == null) return;
            for (JobInfo job : scheduler.getAllPendingJobs()) {
                if (job.getId() == JOB_ID) return;
            }
            scheduler.schedule(
                new JobInfo.Builder(JOB_ID, new ComponentName(appCtx, EventUploadService.class))
                    .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                    .setPersisted(true)
                    .setBackoffCriteria(30_000L, JobInfo.BACKOFF_POLICY_EXPONENTIAL)
                    .build()
            );
        } catch (RuntimeException ignored) {
            // Keep SQLite outbox intact; foreground resume or keep-alive tick will reschedule.
        }
    }

    /**
     * Attempts an immediate opportunistic HTTPS upload on a background thread; if offline or
     * incomplete, ensures JobScheduler is armed for automatic retry.
     */
    public static void triggerImmediateUpload(Context context) {
        final Context appCtx = context.getApplicationContext();
        IMMEDIATE_EXECUTOR.execute(() -> {
            boolean needsRetry = uploadPendingBatches(appCtx, null);
            if (needsRetry) {
                schedule(appCtx);
            }
        });
    }

    /** Synchronous flush entry point for manual "立即同步" button in settings UI. */
    public static boolean flushNow(Context context, boolean retryRejected) {
        Context appCtx = context.getApplicationContext();
        NotificationEventStore store = NotificationEventStore.get(appCtx);
        if (retryRejected) {
            store.retryRejected();
        }
        boolean needsRetry = uploadPendingBatches(appCtx, null);
        if (needsRetry) {
            schedule(appCtx);
        }
        return !needsRetry;
    }

    @Override
    public boolean onStartJob(JobParameters parameters) {
        stopped = false;
        final Context appCtx = getApplicationContext();
        new Thread(() -> {
            boolean retry = uploadPendingBatches(appCtx, this);
            if (!stopped) {
                new Handler(Looper.getMainLooper()).post(() -> {
                    if (!stopped) {
                        jobFinished(parameters, retry);
                    }
                });
            }
        }, "relay-event-upload").start();
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters parameters) {
        stopped = true;
        Call call = currentCall;
        if (call != null) call.cancel();
        return true;
    }

    private static boolean uploadPendingBatches(Context context, EventUploadService jobOwner) {
        if (!UPLOAD_IN_FLIGHT.compareAndSet(false, true)) {
            return NotificationEventStore.get(context).hasPendingForSync(context);
        }
        try {
            NotificationEventStore store = NotificationEventStore.get(context);
            for (int round = 0; round < MAX_BATCHES_PER_RUN; round++) {
                if (jobOwner != null && jobOwner.stopped) return true;
                String server = store.getServerUrl();
                if (server.isEmpty() || NotificationSourceStore.isPaused(context)) return false;

                JSONArray batch = store.getPendingBatch(context, BATCH_SIZE);
                if (batch.length() == 0) return false;

                StringBuilder keyBuilder = new StringBuilder();
                for (int i = 0; i < batch.length(); i++) {
                    JSONObject ev = batch.optJSONObject(i);
                    if (ev != null) {
                        keyBuilder.append(ev.optString("event_id")).append(',');
                    }
                }
                String batchIdempotencyKey = "batch_" + NotificationEventStore.sha256(keyBuilder.toString());

                JSONObject envelope = new JSONObject();
                envelope.put("schemaVersion", 1);
                envelope.put("events", batch);

                Request.Builder reqBuilder = new Request.Builder()
                    .url(server + "/api/events/ingest")
                    .header("Origin", origin(server))
                    .header("Idempotency-Key", batchIdempotencyKey)
                    .post(RequestBody.create(envelope.toString(), JSON_MEDIA));

                String token = store.getAuthToken();
                if (token != null && !token.isEmpty()) {
                    reqBuilder.header("Authorization", "Bearer " + token);
                }

                Call call = HTTP.newCall(reqBuilder.build());
                if (jobOwner != null) jobOwner.currentCall = call;

                try (Response response = call.execute()) {
                    if (jobOwner != null && jobOwner.stopped) return true;
                    String raw = readBody(response);
                    int code = response.code();

                    if (!response.isSuccessful()) {
                        boolean rejected = code == 400 || code == 422 || code == 409;
                        String reason = code == 404
                            ? "服务器事件接口尚未部署（HTTP 404）"
                            : code == 401 || code == 403
                                ? "服务器拒绝事件同步鉴权（HTTP " + code + "）"
                                : "事件上传未确认（HTTP " + code + "）";
                        for (int i = 0; i < batch.length(); i++) {
                            JSONObject ev = batch.optJSONObject(i);
                            if (ev != null) {
                                store.markBatchOutcome(ev.optString("event_id"), server, rejected, reason);
                            }
                        }
                        if (!rejected) return true;
                        continue;
                    }

                    JSONObject body = new JSONObject(raw);
                    JSONArray results = body.optJSONArray("results");
                    if (!body.optBoolean("ok") || results == null) {
                        store.recordSyncError("事件接口返回格式未识别");
                        return true;
                    }

                    Map<String, JSONObject> resultById = new HashMap<>();
                    for (int i = 0; i < results.length(); i++) {
                        JSONObject item = results.optJSONObject(i);
                        if (item != null) {
                            String id = item.optString("event_id");
                            if (!id.isEmpty()) {
                                resultById.put(id, item);
                            }
                        }
                    }

                    boolean anyUnconfirmed = false;
                    for (int i = 0; i < batch.length(); i++) {
                        JSONObject ev = batch.optJSONObject(i);
                        if (ev == null) continue;
                        String id = ev.optString("event_id");
                        JSONObject receipt = resultById.get(id);
                        if (receipt != null
                            && receipt.optBoolean("accepted")
                            && id.equals(receipt.optString("receipt_id"))) {
                            store.markAcked(id, server, receipt.optLong("received_at", 0L));
                        } else if (receipt != null && receipt.optBoolean("rejected")) {
                            store.markBatchOutcome(
                                id,
                                server,
                                true,
                                receipt.optString("error", "事件被服务器拒绝")
                            );
                        } else {
                            anyUnconfirmed = true;
                            store.markBatchOutcome(id, server, false, "事件未收到服务器回执");
                        }
                    }

                    if (anyUnconfirmed) return true;
                } catch (Exception error) {
                    boolean cancelled = jobOwner != null && jobOwner.stopped;
                    String msg = cancelled ? "事件同步已暂停，等待重试" : "事件同步连接失败，等待网络恢复后重试";
                    store.recordSyncError(msg);
                    return true;
                } finally {
                    if (jobOwner != null) jobOwner.currentCall = null;
                }
            }
            return store.hasPendingForSync(context);
        } catch (Exception error) {
            return true;
        } finally {
            UPLOAD_IN_FLIGHT.set(false);
        }
    }

    private static String readBody(Response response) throws Exception {
        if (response.body() == null) return "{}";
        try (InputStream input = response.body().byteStream();
             ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[4096];
            int read;
            while ((read = input.read(buffer)) != -1) {
                if (output.size() + read > 524_288) {
                    throw new IllegalStateException("事件响应过大");
                }
                output.write(buffer, 0, read);
            }
            return output.toString("UTF-8");
        }
    }

    private static String origin(String server) throws Exception {
        URI uri = new URI(server);
        return uri.getScheme() + "://" + uri.getRawAuthority();
    }
}

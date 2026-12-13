package com.relay.agent;

import android.content.ContentValues;
import android.content.Context;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;
import java.util.UUID;
import java.util.regex.Pattern;

/**
 * Durable local SQLite event store and upload queue for captured Android notifications (P2 Steps 1-2).
 * Records all four P2 reliability timestamps (occurred_at, captured_at, enqueued_at, acked_at /
 * server_received_at), binds allowlisted non-finance events to a server URL, and provides batched
 * unified-protocol payloads for HTTPS upload with idempotent receipt tracking.
 */
public final class NotificationEventStore extends SQLiteOpenHelper {
    private static final String DB_NAME = "relay_events.db";
    private static final int DB_VERSION = 2;
    private static final String META_PREFS = "relay_event_store_meta";
    private static final String KEY_INSTALLATION_ID = "installation_id";
    private static final String KEY_LEGACY_MIGRATED = "legacy_cache_migrated_v1";
    private static final String KEY_SERVER_URL = "event_sync_server_url";
    private static final String KEY_AUTH_TOKEN = "event_sync_auth_token";
    private static final String KEY_LAST_SYNC_AT = "event_sync_last_at";
    private static final String KEY_LAST_ERROR = "event_sync_last_error";

    public static final int RETENTION_DAYS = 14;
    public static final int MAX_ROWS = 5000;
    private static final long RETENTION_MS = RETENTION_DAYS * 86_400_000L;
    private static final long BURST_DEDUP_WINDOW_MS = 20_000L;

    // Redact sensitive tokens (OTP codes, passwords, long card/account numbers) before local persistence.
    private static final Pattern OTP_PATTERN = Pattern.compile(
        "(验证码|校验码|动态码|动态密码|安全码|支付密码|登录码|OTP|code)([：:\\s是为]*?)([0-9]{4,8})",
        Pattern.CASE_INSENSITIVE
    );
    private static final Pattern LONG_DIGITS = Pattern.compile("\\b[0-9]{12,19}\\b");

    private static NotificationEventStore instance;
    private final Context context;
    private final SharedPreferences metaPrefs;

    public static synchronized NotificationEventStore get(Context context) {
        if (instance == null) {
            instance = new NotificationEventStore(context.getApplicationContext());
        }
        return instance;
    }

    private NotificationEventStore(Context context) {
        super(context, DB_NAME, null, DB_VERSION);
        this.context = context;
        this.metaPrefs = context.getSharedPreferences(META_PREFS, Context.MODE_PRIVATE);
        if (!metaPrefs.contains(KEY_INSTALLATION_ID)) {
            metaPrefs.edit().putString(KEY_INSTALLATION_ID, UUID.randomUUID().toString()).commit();
        }
    }

    @Override
    public void onCreate(SQLiteDatabase db) {
        db.execSQL(
            "CREATE TABLE events ("
                + "event_id TEXT PRIMARY KEY, "
                + "notice_key TEXT NOT NULL DEFAULT '', "
                + "content_hash TEXT NOT NULL, "
                + "package_name TEXT NOT NULL, "
                + "app_name TEXT NOT NULL, "
                + "title TEXT NOT NULL DEFAULT '', "
                + "body TEXT NOT NULL DEFAULT '', "
                + "sub_text TEXT NOT NULL DEFAULT '', "
                + "category TEXT NOT NULL DEFAULT '', "
                + "is_finance_candidate INTEGER NOT NULL DEFAULT 0, "
                + "sync_state TEXT NOT NULL DEFAULT 'local', "
                + "occurred_at INTEGER NOT NULL, "
                + "captured_at INTEGER NOT NULL, "
                + "enqueued_at INTEGER NOT NULL, "
                + "acked_at INTEGER NOT NULL DEFAULT 0, "
                + "server_url TEXT NOT NULL DEFAULT '', "
                + "last_error TEXT NOT NULL DEFAULT '', "
                + "attempts INTEGER NOT NULL DEFAULT 0, "
                + "server_received_at INTEGER NOT NULL DEFAULT 0"
                + ")"
        );
        db.execSQL("CREATE INDEX idx_events_occurred ON events(occurred_at DESC)");
        db.execSQL("CREATE INDEX idx_events_sync ON events(sync_state, occurred_at ASC)");
        db.execSQL("CREATE INDEX idx_events_dedup ON events(package_name, content_hash, occurred_at DESC)");
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        if (oldVersion < 2) {
            db.execSQL("ALTER TABLE events ADD COLUMN server_url TEXT NOT NULL DEFAULT ''");
            db.execSQL("ALTER TABLE events ADD COLUMN last_error TEXT NOT NULL DEFAULT ''");
            db.execSQL("ALTER TABLE events ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0");
            db.execSQL("ALTER TABLE events ADD COLUMN server_received_at INTEGER NOT NULL DEFAULT 0");
        }
    }

    public static String sanitizeText(String raw, int maxLen) {
        if (raw == null || raw.isEmpty()) return "";
        String cleaned = OTP_PATTERN.matcher(raw.trim()).replaceAll("$1$2***");
        cleaned = LONG_DIGITS.matcher(cleaned).replaceAll("****");
        if (cleaned.length() > maxLen) {
            cleaned = cleaned.substring(0, maxLen);
        }
        return cleaned;
    }

    public static String normalizeServerUrl(String raw) {
        String value = raw == null ? "" : raw.trim().replaceAll("/+$", "");
        if (value.isEmpty()) return "";
        try {
            URI uri = new URI(value);
            if (!("https".equals(uri.getScheme()) || "http".equals(uri.getScheme()))
                || uri.getHost() == null || uri.getUserInfo() != null
                || uri.getQuery() != null || uri.getFragment() != null) {
                throw new IllegalArgumentException();
            }
            return value;
        } catch (Exception error) {
            throw new IllegalArgumentException("事件同步服务器地址无效");
        }
    }

    public synchronized void configureSync(String serverUrl, String authToken) {
        SharedPreferences.Editor editor = metaPrefs.edit();
        if (serverUrl != null) {
            editor.putString(KEY_SERVER_URL, normalizeServerUrl(serverUrl));
        }
        if (authToken != null) {
            editor.putString(KEY_AUTH_TOKEN, authToken.trim());
        }
        editor.commit();
    }

    public String getServerUrl() {
        return metaPrefs.getString(KEY_SERVER_URL, "");
    }

    public String getAuthToken() {
        return metaPrefs.getString(KEY_AUTH_TOKEN, "");
    }

    public String getDeviceId() {
        String installId = metaPrefs.getString(KEY_INSTALLATION_ID, "local");
        String digest = sha256(installId);
        return "phone_" + digest.substring(0, Math.min(16, digest.length()));
    }

    public synchronized void migrateLegacyCacheIfNeeded(Context callerContext) {
        if (metaPrefs.getBoolean(KEY_LEGACY_MIGRATED, false)) return;
        try {
            SharedPreferences legacy = callerContext.getSharedPreferences("relay_device_bridge_prefs", Context.MODE_PRIVATE);
            String raw = legacy.getString("captured_notifications_v1", "[]");
            JSONArray arr = new JSONArray(raw);
            long now = System.currentTimeMillis();
            for (int i = arr.length() - 1; i >= 0; i--) {
                JSONObject item = arr.optJSONObject(i);
                if (item == null) continue;
                String pkg = item.optString("packageName", "");
                if (pkg.isEmpty()) continue;
                String appName = item.optString("appName", pkg);
                String title = item.optString("title", "");
                String text = item.optString("text", "");
                String subText = item.optString("subText", "");
                String category = item.optString("category", "");
                long ts = item.optLong("timestamp", now);
                boolean finance = item.optBoolean("financeCandidate", false)
                    || FinanceNotificationParser.isFinanceNotice(pkg, appName, title, text);
                insertInternal(
                    pkg,
                    appName,
                    title,
                    text,
                    subText,
                    category,
                    item.optString("id", pkg + "_" + ts),
                    ts,
                    ts,
                    finance,
                    false
                );
            }
            metaPrefs.edit().putBoolean(KEY_LEGACY_MIGRATED, true).commit();
        } catch (Exception ignored) {
            // Do not crash if legacy JSON is malformed
        }
    }

    /**
     * Persists a captured notification into SQLite with P2 timestamps and deduplication.
     *
     * @return true if a new event row was inserted and queued as pending for upload
     */
    public synchronized boolean recordNotification(
        Context callerContext,
        String packageName,
        String appName,
        String title,
        String body,
        String subText,
        String category,
        String noticeKey,
        long occurredAt,
        long capturedAt,
        boolean financeCandidate
    ) {
        migrateLegacyCacheIfNeeded(callerContext);
        boolean shouldQueueSync = !financeCandidate
            && NotificationSourceStore.isSelectedForSync(callerContext, packageName);
        boolean inserted = insertInternal(
            packageName,
            appName,
            title,
            body,
            subText,
            category,
            noticeKey,
            occurredAt,
            capturedAt,
            financeCandidate,
            shouldQueueSync
        );
        if (inserted) {
            pruneOldRows(capturedAt);
        }
        return inserted && shouldQueueSync;
    }

    private boolean insertInternal(
        String packageName,
        String appName,
        String rawTitle,
        String rawBody,
        String rawSubText,
        String category,
        String noticeKey,
        long occurredAt,
        long capturedAt,
        boolean financeCandidate,
        boolean shouldQueueSync
    ) {
        if (packageName == null || packageName.isEmpty()) return false;
        String safeTitle = sanitizeText(rawTitle, 180);
        String safeBody = sanitizeText(rawBody, 600);
        String safeSubText = sanitizeText(rawSubText, 160);
        if (safeTitle.isEmpty() && safeBody.isEmpty()) return false;

        String contentHash = sha256(safeTitle + "\n" + safeBody);
        SQLiteDatabase db = getWritableDatabase();

        // Deduplicate rapid identical bursts from the same app within 20 seconds,
        // while allowing the same noticeKey to be stored again if its body actually got richer/updated.
        try (Cursor cursor = db.rawQuery(
            "SELECT 1 FROM events WHERE package_name=? AND content_hash=? AND ABS(occurred_at - ?) < ? LIMIT 1",
            new String[] { packageName, contentHash, Long.toString(occurredAt), Long.toString(BURST_DEDUP_WINDOW_MS) }
        )) {
            if (cursor.moveToFirst()) return false;
        }

        String installId = metaPrefs.getString(KEY_INSTALLATION_ID, "local");
        String safeKey = noticeKey != null ? noticeKey : "";
        String eventId = "evt_" + sha256(installId + "|" + packageName + "|" + safeKey + "|" + contentHash + "|" + (occurredAt / BURST_DEDUP_WINDOW_MS));
        long enqueuedAt = System.currentTimeMillis();

        ContentValues row = new ContentValues();
        row.put("event_id", eventId);
        row.put("notice_key", safeKey);
        row.put("content_hash", contentHash);
        row.put("package_name", packageName);
        row.put("app_name", (appName == null || appName.isEmpty()) ? packageName : appName);
        row.put("title", safeTitle);
        row.put("body", safeBody);
        row.put("sub_text", safeSubText);
        row.put("category", category != null ? category : "");
        row.put("is_finance_candidate", financeCandidate ? 1 : 0);
        row.put("sync_state", shouldQueueSync ? "pending" : "local");
        row.put("occurred_at", occurredAt > 0 ? occurredAt : capturedAt);
        row.put("captured_at", capturedAt > 0 ? capturedAt : enqueuedAt);
        row.put("enqueued_at", enqueuedAt);
        row.put("acked_at", 0L);
        row.put("server_url", shouldQueueSync ? getServerUrl() : "");
        row.put("last_error", "");
        row.put("attempts", 0);
        row.put("server_received_at", 0L);

        return db.insertWithOnConflict("events", null, row, SQLiteDatabase.CONFLICT_IGNORE) != -1L;
    }

    /** Returns true if there is at least one pending non-finance event ready for the configured server. */
    public synchronized boolean hasPendingForSync(Context callerContext) {
        String server = getServerUrl();
        if (server.isEmpty()) return false;
        if (NotificationSourceStore.isPaused(callerContext)) return false;
        try (Cursor cursor = getReadableDatabase().rawQuery(
            "SELECT 1 FROM events WHERE is_finance_candidate=0 AND sync_state='pending' AND (server_url='' OR server_url=?) LIMIT 1",
            new String[] { server }
        )) {
            return cursor.moveToFirst();
        } catch (Exception ignored) {
            return false;
        }
    }

    /**
     * Fetches up to {@code limit} pending non-finance events in the unified P2 event protocol format.
     * Binds unbound pending rows (server_url='') to the active serverUrl without leaking events
     * previously bound to another domain.
     */
    public synchronized JSONArray getPendingBatch(Context callerContext, int limit) {
        JSONArray batch = new JSONArray();
        String server = getServerUrl();
        if (server.isEmpty() || NotificationSourceStore.isPaused(callerContext)) return batch;

        SQLiteDatabase db = getWritableDatabase();
        ContentValues bind = new ContentValues();
        bind.put("server_url", server);
        db.update(
            "events",
            bind,
            "is_finance_candidate=0 AND sync_state='pending' AND server_url=''",
            null
        );

        String deviceId = getDeviceId();
        int safeLimit = Math.max(1, Math.min(limit, 50));
        try (Cursor cursor = db.query(
            "events",
            null,
            "is_finance_candidate=0 AND sync_state='pending' AND server_url=?",
            new String[] { server },
            null,
            null,
            "occurred_at ASC",
            Integer.toString(safeLimit)
        )) {
            while (cursor.moveToNext()) {
                batch.put(rowToProtocolEvent(cursor, deviceId));
            }
        } catch (Exception ignored) {
            // ignore
        }
        return batch;
    }

    public synchronized void markAcked(String eventId, String serverUrl, long serverReceivedAt) {
        if (eventId == null || eventId.isEmpty()) return;
        long now = System.currentTimeMillis();
        ContentValues row = new ContentValues();
        row.put("sync_state", "acked");
        row.put("acked_at", now);
        row.put("server_received_at", serverReceivedAt > 0 ? serverReceivedAt : now);
        row.put("last_error", "");
        getWritableDatabase().update(
            "events",
            row,
            "event_id=? AND server_url=?",
            new String[] { eventId, serverUrl }
        );
        metaPrefs.edit()
            .putLong(KEY_LAST_SYNC_AT, now)
            .putString(KEY_LAST_ERROR, "")
            .commit();
    }

    public synchronized void markBatchOutcome(String eventId, String serverUrl, boolean rejected, String error) {
        if (eventId == null || eventId.isEmpty()) return;
        String safeError = error == null ? "" : error.substring(0, Math.min(240, error.length()));
        SQLiteDatabase db = getWritableDatabase();
        db.execSQL(
            "UPDATE events SET sync_state=?, last_error=?, attempts=attempts+1 WHERE event_id=? AND server_url=?",
            new Object[] { rejected ? "rejected" : "pending", safeError, eventId, serverUrl }
        );
        if (!safeError.isEmpty()) {
            metaPrefs.edit().putString(KEY_LAST_ERROR, safeError).commit();
        }
    }

    public synchronized void recordSyncError(String error) {
        String safeError = error == null ? "" : error.substring(0, Math.min(240, error.length()));
        metaPrefs.edit().putString(KEY_LAST_ERROR, safeError).commit();
    }

    public synchronized void retryRejected() {
        String server = getServerUrl();
        if (server.isEmpty()) return;
        ContentValues row = new ContentValues();
        row.put("sync_state", "pending");
        row.put("last_error", "");
        getWritableDatabase().update(
            "events",
            row,
            "is_finance_candidate=0 AND sync_state='rejected' AND server_url=?",
            new String[] { server }
        );
        metaPrefs.edit().putString(KEY_LAST_ERROR, "").commit();
    }

    private void pruneOldRows(long nowMs) {
        try {
            SQLiteDatabase db = getWritableDatabase();
            long cutoff = nowMs - RETENTION_MS;
            // Remove expired rows (keep unsynced pending events up to 28 days max)
            db.delete(
                "events",
                "(sync_state<>'pending' AND occurred_at<?) OR occurred_at<?",
                new String[] { Long.toString(cutoff), Long.toString(nowMs - RETENTION_MS * 2L) }
            );
            int total = countRows(db, null, null);
            if (total > MAX_ROWS) {
                int excess = total - MAX_ROWS;
                db.execSQL(
                    "DELETE FROM events WHERE event_id IN ("
                        + "SELECT event_id FROM events ORDER BY occurred_at ASC LIMIT " + excess
                        + ")"
                );
            }
        } catch (Exception ignored) {
            // Pruning failure should never fail notification capture
        }
    }

    public synchronized JSONArray getRecentAsLegacyFormat(Context callerContext, int limit) {
        migrateLegacyCacheIfNeeded(callerContext);
        JSONArray out = new JSONArray();
        int safeLimit = Math.max(1, Math.min(limit, 200));
        try (Cursor cursor = getReadableDatabase().query(
            "events",
            null,
            null,
            null,
            null,
            null,
            "occurred_at DESC",
            Integer.toString(safeLimit)
        )) {
            while (cursor.moveToNext()) {
                out.put(rowToJson(cursor));
            }
        } catch (Exception ignored) {
            // ignore
        }
        return out;
    }

    public synchronized JSONObject getStorageSummary(Context callerContext, int recentLimit) {
        migrateLegacyCacheIfNeeded(callerContext);
        JSONObject out = new JSONObject();
        try {
            SQLiteDatabase db = getReadableDatabase();
            int total = countRows(db, null, null);
            int pending = countRows(db, "is_finance_candidate=0 AND sync_state='pending'", null);
            int acked = countRows(db, "is_finance_candidate=0 AND sync_state='acked'", null);
            int rejected = countRows(db, "is_finance_candidate=0 AND sync_state='rejected'", null);
            int financeCount = countRows(db, "is_finance_candidate=1", null);
            JSONArray recent = new JSONArray();
            int safeLimit = Math.max(1, Math.min(recentLimit, 50));
            try (Cursor cursor = db.query(
                "events",
                null,
                null,
                null,
                null,
                null,
                "occurred_at DESC",
                Integer.toString(safeLimit)
            )) {
                while (cursor.moveToNext()) {
                    recent.put(rowToJson(cursor));
                }
            }
            out.put("totalCount", total);
            out.put("pendingCount", pending);
            out.put("ackedCount", acked);
            out.put("rejectedCount", rejected);
            out.put("financeCount", financeCount);
            out.put("retentionDays", RETENTION_DAYS);
            out.put("maxRows", MAX_ROWS);
            out.put("serverConfigured", !getServerUrl().isEmpty());
            out.put("deviceId", getDeviceId());
            out.put("lastSyncAt", metaPrefs.getLong(KEY_LAST_SYNC_AT, 0L));
            out.put("lastError", metaPrefs.getString(KEY_LAST_ERROR, ""));
            out.put("recentEvents", recent);
        } catch (Exception ignored) {
            // ignore
        }
        return out;
    }

    public synchronized void clearAll() {
        try {
            getWritableDatabase().delete("events", null, null);
            metaPrefs.edit().putString(KEY_LAST_ERROR, "").commit();
        } catch (Exception ignored) {
            // ignore
        }
    }

    private static JSONObject rowToProtocolEvent(Cursor cursor, String deviceId) throws Exception {
        long occurredAt = cursor.getLong(cursor.getColumnIndexOrThrow("occurred_at"));
        JSONObject payload = new JSONObject();
        payload.put("package_name", cursor.getString(cursor.getColumnIndexOrThrow("package_name")));
        payload.put("app", cursor.getString(cursor.getColumnIndexOrThrow("app_name")));
        payload.put("title", cursor.getString(cursor.getColumnIndexOrThrow("title")));
        payload.put("content", cursor.getString(cursor.getColumnIndexOrThrow("body")));
        String subText = cursor.getString(cursor.getColumnIndexOrThrow("sub_text"));
        if (subText != null && !subText.isEmpty()) {
            payload.put("sub_text", subText);
        }
        String category = cursor.getString(cursor.getColumnIndexOrThrow("category"));
        if (category != null && !category.isEmpty()) {
            payload.put("category", category);
        }

        JSONObject event = new JSONObject();
        event.put("event_id", cursor.getString(cursor.getColumnIndexOrThrow("event_id")));
        event.put("source", "android");
        event.put("device_id", deviceId);
        event.put("event_type", "notification");
        event.put("timestamp", formatIsoUtc(occurredAt));
        event.put("occurred_at", occurredAt);
        event.put("captured_at", cursor.getLong(cursor.getColumnIndexOrThrow("captured_at")));
        event.put("enqueued_at", cursor.getLong(cursor.getColumnIndexOrThrow("enqueued_at")));
        event.put("payload", payload);
        return event;
    }

    private static String formatIsoUtc(long epochMs) {
        SimpleDateFormat fmt = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        fmt.setTimeZone(TimeZone.getTimeZone("UTC"));
        return fmt.format(new Date(epochMs));
    }

    private static JSONObject rowToJson(Cursor cursor) throws Exception {
        JSONObject obj = new JSONObject();
        String eventId = cursor.getString(cursor.getColumnIndexOrThrow("event_id"));
        boolean financeCandidate = cursor.getInt(cursor.getColumnIndexOrThrow("is_finance_candidate")) == 1;
        obj.put("id", eventId);
        obj.put("eventId", eventId);
        obj.put("packageName", cursor.getString(cursor.getColumnIndexOrThrow("package_name")));
        obj.put("appName", cursor.getString(cursor.getColumnIndexOrThrow("app_name")));
        obj.put("title", cursor.getString(cursor.getColumnIndexOrThrow("title")));
        obj.put("text", cursor.getString(cursor.getColumnIndexOrThrow("body")));
        obj.put("subText", cursor.getString(cursor.getColumnIndexOrThrow("sub_text")));
        obj.put("category", cursor.getString(cursor.getColumnIndexOrThrow("category")));
        obj.put("financeCandidate", financeCandidate);
        obj.put("syncState", cursor.getString(cursor.getColumnIndexOrThrow("sync_state")));
        long occurredAt = cursor.getLong(cursor.getColumnIndexOrThrow("occurred_at"));
        obj.put("timestamp", occurredAt);
        obj.put("occurredAt", occurredAt);
        obj.put("capturedAt", cursor.getLong(cursor.getColumnIndexOrThrow("captured_at")));
        obj.put("enqueuedAt", cursor.getLong(cursor.getColumnIndexOrThrow("enqueued_at")));
        obj.put("ackedAt", cursor.getLong(cursor.getColumnIndexOrThrow("acked_at")));
        obj.put("serverReceivedAt", cursor.getLong(cursor.getColumnIndexOrThrow("server_received_at")));
        obj.put("lastError", cursor.getString(cursor.getColumnIndexOrThrow("last_error")));
        return obj;
    }

    private static int countRows(SQLiteDatabase db, String where, String[] args) {
        String sql = where == null ? "SELECT COUNT(*) FROM events" : "SELECT COUNT(*) FROM events WHERE " + where;
        try (Cursor cursor = db.rawQuery(sql, args)) {
            return cursor.moveToFirst() ? cursor.getInt(0) : 0;
        }
    }

    public static String sha256(String input) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(input.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(digest.length * 2);
            for (byte b : digest) {
                sb.append(String.format(Locale.US, "%02x", b & 0xff));
            }
            return sb.toString();
        } catch (Exception e) {
            return Integer.toHexString(input.hashCode());
        }
    }
}

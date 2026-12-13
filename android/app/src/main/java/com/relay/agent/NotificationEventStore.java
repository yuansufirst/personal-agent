package com.relay.agent;

import android.content.ContentValues;
import android.content.Context;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;

import org.json.JSONArray;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.UUID;
import java.util.regex.Pattern;

/**
 * Durable local SQLite event store for captured Android notifications (P2 Step 1).
 * Replaces the volatile 50-item SharedPreferences ring buffer while recording all four
 * P2 reliability timestamps (occurred_at, captured_at, enqueued_at, acked_at) and
 * marking allowlisted non-finance notifications as pending for future cloud upload.
 */
public final class NotificationEventStore extends SQLiteOpenHelper {
    private static final String DB_NAME = "relay_events.db";
    private static final int DB_VERSION = 1;
    private static final String META_PREFS = "relay_event_store_meta";
    private static final String KEY_INSTALLATION_ID = "installation_id";
    private static final String KEY_LEGACY_MIGRATED = "legacy_cache_migrated_v1";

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
                + "acked_at INTEGER NOT NULL DEFAULT 0"
                + ")"
        );
        db.execSQL("CREATE INDEX idx_events_occurred ON events(occurred_at DESC)");
        db.execSQL("CREATE INDEX idx_events_sync ON events(sync_state, occurred_at ASC)");
        db.execSQL("CREATE INDEX idx_events_dedup ON events(package_name, content_hash, occurred_at DESC)");
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        // v1 initial schema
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
     * @return true if a new event row was inserted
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
        return inserted;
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

        return db.insertWithOnConflict("events", null, row, SQLiteDatabase.CONFLICT_IGNORE) != -1L;
    }

    private void pruneOldRows(long nowMs) {
        try {
            SQLiteDatabase db = getWritableDatabase();
            long cutoff = nowMs - RETENTION_MS;
            // Remove expired rows (keep unsynced pending events up to 30 days max)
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
            int pending = countRows(db, "sync_state='pending'", null);
            int acked = countRows(db, "sync_state='acked'", null);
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
            out.put("financeCount", financeCount);
            out.put("retentionDays", RETENTION_DAYS);
            out.put("maxRows", MAX_ROWS);
            out.put("recentEvents", recent);
        } catch (Exception ignored) {
            // ignore
        }
        return out;
    }

    public synchronized void clearAll() {
        try {
            getWritableDatabase().delete("events", null, null);
        } catch (Exception ignored) {
            // ignore
        }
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
        return obj;
    }

    private static int countRows(SQLiteDatabase db, String where, String[] args) {
        String sql = where == null ? "SELECT COUNT(*) FROM events" : "SELECT COUNT(*) FROM events WHERE " + where;
        try (Cursor cursor = db.rawQuery(sql, args)) {
            return cursor.moveToFirst() ? cursor.getInt(0) : 0;
        }
    }

    private static String sha256(String input) {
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

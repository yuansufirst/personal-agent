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
import java.util.UUID;

/** Durable local ledger, upload outbox, and local-only parse diagnostics. */
public final class FinanceLedger extends SQLiteOpenHelper {
    private static final int DB_VERSION = 2;
    private static final int MAX_DIAGNOSTICS = 30;

    private static FinanceLedger instance;
    private final Context context;
    private final SharedPreferences preferences;

    public static synchronized FinanceLedger get(Context context) {
        if (instance == null) instance = new FinanceLedger(context.getApplicationContext());
        return instance;
    }

    private FinanceLedger(Context context) {
        super(context, "relay_finance.db", null, DB_VERSION);
        this.context = context;
        preferences = context.getSharedPreferences("relay_finance", Context.MODE_PRIVATE);
        if (!preferences.contains("installationId")) {
            preferences.edit().putString("installationId", UUID.randomUUID().toString()).commit();
        }
    }

    @Override
    public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE events (id TEXT PRIMARY KEY, notice_key TEXT NOT NULL, fingerprint TEXT NOT NULL, channel TEXT NOT NULL, direction TEXT NOT NULL, amount_minor INTEGER NOT NULL, occurred_at INTEGER NOT NULL, source_package TEXT NOT NULL, category TEXT NOT NULL DEFAULT 'uncategorized', server_url TEXT NOT NULL DEFAULT '', upload_state TEXT NOT NULL DEFAULT 'local', last_error TEXT NOT NULL DEFAULT '')");
        db.execSQL("CREATE INDEX events_date ON events(occurred_at)");
        db.execSQL("CREATE INDEX events_outbox ON events(upload_state,server_url)");
        db.execSQL("CREATE TABLE insights (event_id TEXT NOT NULL, server_url TEXT NOT NULL, summary TEXT NOT NULL, analyzed_at TEXT NOT NULL, PRIMARY KEY(event_id,server_url))");
        createDiagnosticsTable(db);
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        if (oldVersion < 2) {
            createDiagnosticsTable(db);
        }
    }

    private static void createDiagnosticsTable(SQLiteDatabase db) {
        db.execSQL(
            "CREATE TABLE IF NOT EXISTS parse_diagnostics ("
                + "id INTEGER PRIMARY KEY AUTOINCREMENT, "
                + "occurred_at INTEGER NOT NULL, "
                + "channel TEXT NOT NULL, "
                + "app_name TEXT NOT NULL, "
                + "masked_preview TEXT NOT NULL, "
                + "outcome TEXT NOT NULL, "
                + "reason TEXT NOT NULL, "
                + "amount_minor INTEGER NOT NULL DEFAULT 0"
                + ")"
        );
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_diag_time ON parse_diagnostics(occurred_at DESC)");
    }

    public boolean enabled() { return preferences.getBoolean("enabled", true); }
    public boolean cloudEnabled() { return preferences.getBoolean("cloudEnabled", true); }
    public long threshold() { return preferences.getLong("thresholdMinor", 50000L); }
    public String server() { return preferences.getString("serverUrl", ""); }

    public synchronized void configure(Boolean enabled, Boolean cloudEnabled, Long thresholdMinor, String serverUrl) {
        SharedPreferences.Editor editor = preferences.edit();
        if (enabled != null) editor.putBoolean("enabled", enabled);
        if (cloudEnabled != null) editor.putBoolean("cloudEnabled", cloudEnabled);
        if (thresholdMinor != null) {
            if (thresholdMinor < 1 || thresholdMinor > 10_000_000_000L) throw new IllegalArgumentException("大额阈值无效");
            editor.putLong("thresholdMinor", thresholdMinor);
        }
        if (serverUrl != null) editor.putString("serverUrl", normalizeServer(serverUrl));
        if (!editor.commit()) throw new IllegalStateException("未能保存财务设置");
    }

    public static String normalizeServer(String raw) {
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
            throw new IllegalArgumentException("财务同步服务器地址无效");
        }
    }

    public synchronized boolean capture(String packageName, String appName, String title, String text, String noticeKey, long timestamp) {
        if (!enabled()) return false;
        if (!FinanceNotificationParser.isFinanceNotice(packageName, appName, title, text)) return false;

        FinanceNotificationParser.ParseResult parsed = FinanceNotificationParser.parseWithReason(packageName, appName, title, text);
        if (parsed.payment == null) {
            recordDiagnostic(timestamp, parsed.channel, appName, parsed.maskedPreview, "skipped", parsed.reason, 0L);
            return false;
        }

        FinanceNotificationParser.Payment payment = parsed.payment;
        String fingerprint = FinanceNotificationParser.hash(title + "\n" + text);
        String identity = payment.reference.isEmpty() ? noticeKey + "|" + timestamp + "|" + payment.amountMinor : payment.reference;
        String id = "payment_" + FinanceNotificationParser.hash(preferences.getString("installationId", "") + "|" + packageName + "|" + identity + "|" + payment.direction);

        ContentValues row = new ContentValues();
        row.put("id", id);
        row.put("notice_key", noticeKey);
        row.put("fingerprint", fingerprint);
        row.put("channel", payment.channel);
        row.put("direction", payment.direction);
        row.put("amount_minor", payment.amountMinor);
        row.put("occurred_at", timestamp);
        row.put("source_package", packageName);

        // Eligibility is fixed at capture time. Switching a setting never silently
        // backfills every old small transaction to a newly configured server.
        boolean large = FinanceNotificationParser.shouldUpload(payment.direction, payment.amountMinor, threshold());
        row.put("upload_state", large && cloudEnabled() ? "pending" : "local");
        row.put("server_url", large && cloudEnabled() ? server() : "");

        boolean inserted = getWritableDatabase().insertWithOnConflict("events", null, row, SQLiteDatabase.CONFLICT_IGNORE) != -1;
        recordDiagnostic(
            timestamp,
            payment.channel,
            appName,
            parsed.maskedPreview,
            inserted ? "parsed" : "duplicate",
            inserted ? parsed.reason : "duplicate_notice",
            payment.amountMinor
        );
        return inserted;
    }

    private void recordDiagnostic(
        long occurredAt,
        String channel,
        String appName,
        String maskedPreview,
        String outcome,
        String reason,
        long amountMinor
    ) {
        try {
            SQLiteDatabase db = getWritableDatabase();
            ContentValues row = new ContentValues();
            row.put("occurred_at", occurredAt > 0 ? occurredAt : System.currentTimeMillis());
            row.put("channel", channel != null ? channel : "unknown");
            row.put("app_name", appName != null ? appName : "");
            row.put("masked_preview", maskedPreview != null ? maskedPreview : "");
            row.put("outcome", outcome);
            row.put("reason", reason);
            row.put("amount_minor", amountMinor);
            db.insert("parse_diagnostics", null, row);
            db.execSQL(
                "DELETE FROM parse_diagnostics WHERE id NOT IN ("
                    + "SELECT id FROM parse_diagnostics ORDER BY id DESC LIMIT " + MAX_DIAGNOSTICS
                    + ")"
            );
        } catch (Exception ignored) {
            // Diagnostics must never break finance capture
        }
    }

    private JSONObject event(Cursor cursor) throws Exception {
        JSONObject result = new JSONObject();
        result.put("id", cursor.getString(cursor.getColumnIndexOrThrow("id")));
        result.put("channel", cursor.getString(cursor.getColumnIndexOrThrow("channel")));
        result.put("direction", cursor.getString(cursor.getColumnIndexOrThrow("direction")));
        result.put("amountMinor", cursor.getLong(cursor.getColumnIndexOrThrow("amount_minor")));
        result.put("occurredAt", cursor.getLong(cursor.getColumnIndexOrThrow("occurred_at")));
        result.put("currency", "CNY");
        result.put("category", "uncategorized");
        result.put("sourcePackage", cursor.getString(cursor.getColumnIndexOrThrow("source_package")));
        return result;
    }

    public synchronized JSONObject snapshot(long start, long end) throws Exception {
        JSONObject result = new JSONObject();
        JSONArray events = new JSONArray();
        try (Cursor cursor = getReadableDatabase().query("events", null, "occurred_at>=? AND occurred_at<?", new String[]{Long.toString(start), Long.toString(end)}, null, null, "occurred_at DESC")) {
            while (cursor.moveToNext()) events.put(event(cursor));
        }

        JSONArray insights = new JSONArray();
        try (Cursor cursor = getReadableDatabase().rawQuery("SELECT i.* FROM insights i JOIN events e ON e.id=i.event_id WHERE i.server_url=? AND e.occurred_at>=? AND e.occurred_at<? ORDER BY e.occurred_at DESC LIMIT 50", new String[]{server(), Long.toString(start), Long.toString(end)})) {
            while (cursor.moveToNext()) {
                JSONObject item = new JSONObject();
                item.put("eventId", cursor.getString(0));
                item.put("summary", cursor.getString(2));
                item.put("analyzedAt", cursor.getString(3));
                insights.put(item);
            }
        }

        JSONArray diagnostics = new JSONArray();
        try (Cursor cursor = getReadableDatabase().query("parse_diagnostics", null, null, null, null, null, "id DESC", Integer.toString(MAX_DIAGNOSTICS))) {
            while (cursor.moveToNext()) {
                JSONObject item = new JSONObject();
                item.put("id", cursor.getLong(cursor.getColumnIndexOrThrow("id")));
                item.put("occurredAt", cursor.getLong(cursor.getColumnIndexOrThrow("occurred_at")));
                item.put("channel", cursor.getString(cursor.getColumnIndexOrThrow("channel")));
                item.put("appName", cursor.getString(cursor.getColumnIndexOrThrow("app_name")));
                item.put("maskedPreview", cursor.getString(cursor.getColumnIndexOrThrow("masked_preview")));
                item.put("outcome", cursor.getString(cursor.getColumnIndexOrThrow("outcome")));
                item.put("reason", cursor.getString(cursor.getColumnIndexOrThrow("reason")));
                item.put("amountMinor", cursor.getLong(cursor.getColumnIndexOrThrow("amount_minor")));
                diagnostics.put(item);
            }
        } catch (Exception ignored) {
            // Keep snapshot resilient
        }

        result.put("events", events);
        result.put("insights", insights);
        result.put("diagnostics", diagnostics);
        result.put("enabled", enabled());
        result.put("cloudEnabled", cloudEnabled());
        result.put("thresholdMinor", threshold());
        result.put("serverConfigured", !server().isEmpty());
        result.put("notificationAccess", RelayNotificationListenerService.isEnabled(context));
        result.put("pendingCount", count("upload_state='pending' AND (server_url='' OR server_url=?)", server()));
        result.put("sentCount", count("upload_state='sent' AND server_url=?", server()));
        result.put("rejectedCount", count("upload_state='rejected' AND server_url=?", server()));
        String lastError = "";
        try (Cursor cursor = getReadableDatabase().rawQuery("SELECT last_error FROM events WHERE last_error<>'' AND (server_url='' OR server_url=?) ORDER BY occurred_at DESC LIMIT 1", new String[]{server()})) {
            if (cursor.moveToFirst()) lastError = cursor.getString(0);
        }
        result.put("lastError", lastError);
        return result;
    }

    private int count(String where, String server) {
        try (Cursor cursor = getReadableDatabase().rawQuery("SELECT COUNT(*) FROM events WHERE " + where, new String[]{server})) {
            return cursor.moveToFirst() ? cursor.getInt(0) : 0;
        }
    }

    public synchronized JSONArray pending() throws Exception {
        JSONArray result = new JSONArray();
        if (!cloudEnabled() || server().isEmpty()) return result;
        ContentValues bind = new ContentValues();
        bind.put("server_url", server());
        getWritableDatabase().update("events", bind, "upload_state='pending' AND server_url=''", null);
        try (Cursor cursor = getReadableDatabase().query("events", null, "upload_state='pending' AND server_url=? AND direction='expense' AND amount_minor>=?", new String[]{server(), Long.toString(threshold())}, null, null, "occurred_at ASC", "10")) {
            while (cursor.moveToNext()) result.put(event(cursor));
        }
        return result;
    }

    public synchronized boolean hasPending() {
        if (!cloudEnabled() || server().isEmpty()) return false;
        try (Cursor cursor = getReadableDatabase().rawQuery("SELECT 1 FROM events WHERE upload_state='pending' AND (server_url='' OR server_url=?) AND amount_minor>=? LIMIT 1", new String[]{server(), Long.toString(threshold())})) {
            return cursor.moveToFirst();
        }
    }

    public synchronized void mark(String id, String server, String state, String error) {
        ContentValues row = new ContentValues();
        row.put("upload_state", state);
        row.put("last_error", error == null ? "" : error.substring(0, Math.min(240, error.length())));
        getWritableDatabase().update("events", row, "id=? AND server_url=?", new String[]{id, server});
    }

    public synchronized void retryRejected() {
        ContentValues row = new ContentValues();
        row.put("upload_state", "pending");
        row.put("last_error", "");
        getWritableDatabase().update("events", row, "upload_state='rejected' AND server_url=?", new String[]{server()});
    }

    public synchronized void saveInsights(String server, JSONArray items) throws Exception {
        if (!server.equals(server())) return;
        for (int index = 0; index < Math.min(100, items.length()); index++) {
            JSONObject item = items.optJSONObject(index);
            if (item == null || !"completed".equals(item.optString("status"))) continue;
            String id = item.optString("eventId");
            String summary = item.optString("summary");
            if (summary.isEmpty() || summary.length() > 2000) continue;
            try (Cursor cursor = getReadableDatabase().rawQuery("SELECT 1 FROM events WHERE id=? AND server_url=? AND upload_state='sent' LIMIT 1", new String[]{id, server})) {
                if (!cursor.moveToFirst()) continue;
            }
            ContentValues row = new ContentValues();
            row.put("event_id", id);
            row.put("server_url", server);
            row.put("summary", summary);
            row.put("analyzed_at", item.optString("analyzedAt"));
            getWritableDatabase().insertWithOnConflict("insights", null, row, SQLiteDatabase.CONFLICT_REPLACE);
        }
    }
}

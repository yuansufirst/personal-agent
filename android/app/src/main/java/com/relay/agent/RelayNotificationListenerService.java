package com.relay.agent;

import android.app.Notification;
import android.content.ComponentName;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Parcelable;
import android.provider.Settings;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;
import android.text.TextUtils;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Passive Android NotificationListenerService that extracts full notification text
 * (including InboxStyle text lines and MessagingStyle messages), persists events into
 * the durable SQLite NotificationEventStore, and routes payment notices to FinanceLedger.
 */
public class RelayNotificationListenerService extends NotificationListenerService {
    private static final ExecutorService EVENT_EXECUTOR = Executors.newSingleThreadExecutor();
    private static final ExecutorService FINANCE_EXECUTOR = Executors.newSingleThreadExecutor();
    private static final String PREFS_NAME = "relay_device_bridge_prefs";
    private static final String KEY_NOTIFICATIONS = "captured_notifications_v1";
    private static final int MAX_LEGACY_ITEMS = 50;

    @Override
    public void onListenerConnected() {
        super.onListenerConnected();
        // Catch up active status-bar notifications after service bind / reconnect.
        try {
            StatusBarNotification[] active = getActiveNotifications();
            if (active != null) {
                for (StatusBarNotification sbn : active) {
                    processStatusBarNotification(sbn);
                }
            }
        } catch (Exception ignored) {
            // Some OEMs throw SecurityException briefly during reconnect
        }
    }

    @Override
    public void onNotificationPosted(StatusBarNotification sbn) {
        processStatusBarNotification(sbn);
    }

    private void processStatusBarNotification(StatusBarNotification sbn) {
        if (sbn == null) return;
        String pkg = sbn.getPackageName();
        if (pkg == null || pkg.isEmpty() || pkg.equals(getPackageName())) return;
        if (sbn.isOngoing()) return;

        Notification notification = sbn.getNotification();
        if (notification == null) return;

        // Ignore silent group summary shells unless they carry actual multi-line content
        boolean isGroupSummary = (notification.flags & Notification.FLAG_GROUP_SUMMARY) != 0;
        Bundle extras = notification.extras;
        if (extras == null) return;

        String title = extractTitle(extras);
        String body = extractBody(extras, notification);
        String subText = charSeqToString(extras.getCharSequence(Notification.EXTRA_SUB_TEXT));
        if (isGroupSummary && (body.isEmpty() || !extras.containsKey(Notification.EXTRA_TEXT_LINES))) {
            return;
        }
        if (title.isEmpty() && body.isEmpty()) return;

        String appName = resolveAppName(this, pkg);
        long capturedAt = System.currentTimeMillis();
        long postTime = sbn.getPostTime() > 0 ? sbn.getPostTime() : capturedAt;
        long paymentTime = notification.when > 0 && Math.abs(notification.when - postTime) < 86_400_000L
            ? notification.when
            : postTime;
        String category = notification.category != null ? notification.category : "";
        String noticeKey = sbn.getKey() != null ? sbn.getKey() : (pkg + "_" + postTime);
        boolean financeCandidate = FinanceNotificationParser.isFinanceNotice(pkg, appName, title, body);

        final Context appContext = getApplicationContext();

        // 1. Durable local notification persistence + source discovery (runs even when WebView is asleep)
        EVENT_EXECUTOR.execute(() -> saveNotification(
            appContext,
            pkg,
            appName,
            title,
            body,
            subText,
            postTime,
            capturedAt,
            category,
            noticeKey,
            financeCandidate
        ));

        // 2. Finance ledger + upload queue (isolated executor so a finance issue never breaks event logging)
        FINANCE_EXECUTOR.execute(() -> {
            try {
                if (FinanceLedger.get(appContext).capture(pkg, appName, title, body, noticeKey, paymentTime)) {
                    FinanceUploadService.schedule(appContext);
                }
            } catch (Exception ignored) {
                /* A finance failure must not break the system notification listener. */
            }
        });
    }

    private static String extractTitle(Bundle extras) {
        String title = charSeqToString(extras.getCharSequence(Notification.EXTRA_TITLE));
        if (!title.isEmpty()) return title;
        String bigTitle = charSeqToString(extras.getCharSequence(Notification.EXTRA_TITLE_BIG));
        if (!bigTitle.isEmpty()) return bigTitle;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            return charSeqToString(extras.getCharSequence(Notification.EXTRA_CONVERSATION_TITLE));
        }
        return "";
    }

    /**
     * Extracts the richest non-empty notification body across Android / HyperOS notification styles:
     * EXTRA_BIG_TEXT -> EXTRA_TEXT_LINES (InboxStyle) -> EXTRA_MESSAGES (MessagingStyle) -> EXTRA_TEXT -> tickerText.
     */
    private static String extractBody(Bundle extras, Notification notification) {
        String bigText = charSeqToString(extras.getCharSequence(Notification.EXTRA_BIG_TEXT));
        String plainText = charSeqToString(extras.getCharSequence(Notification.EXTRA_TEXT));

        List<String> lines = new ArrayList<>();
        CharSequence[] textLines = extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES);
        if (textLines != null) {
            for (CharSequence cs : textLines) {
                String line = charSeqToString(cs);
                if (!line.isEmpty()) lines.add(line);
            }
        }

        List<String> messages = extractMessagingLines(extras);

        // Prefer the richest multi-line or expanded representation over generic collapsed summaries
        if (!bigText.isEmpty() && bigText.length() >= plainText.length()) {
            if (!lines.isEmpty() && !containsAllLines(bigText, lines)) {
                return joinUnique(bigText, lines);
            }
            return bigText;
        }
        if (!messages.isEmpty()) {
            return joinLines(messages);
        }
        if (!lines.isEmpty()) {
            return joinLines(lines);
        }
        if (!plainText.isEmpty()) {
            return plainText;
        }
        return charSeqToString(notification.tickerText);
    }

    private static List<String> extractMessagingLines(Bundle extras) {
        List<String> out = new ArrayList<>();
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return out;
        try {
            Parcelable[] raw = extras.getParcelableArray(Notification.EXTRA_MESSAGES);
            if (raw == null || raw.length == 0) return out;
            int start = Math.max(0, raw.length - 5);
            for (int i = start; i < raw.length; i++) {
                if (!(raw[i] instanceof Bundle)) continue;
                Bundle msg = (Bundle) raw[i];
                String sender = charSeqToString(msg.getCharSequence("sender"));
                String text = charSeqToString(msg.getCharSequence("text"));
                if (text.isEmpty()) continue;
                out.add(sender.isEmpty() ? text : sender + ": " + text);
            }
        } catch (Exception ignored) {
            // ignore OEM parcel quirks
        }
        return out;
    }

    private static boolean containsAllLines(String haystack, List<String> lines) {
        for (String line : lines) {
            if (!haystack.contains(line)) return false;
        }
        return true;
    }

    private static String joinUnique(String primary, List<String> extras) {
        Set<String> parts = new LinkedHashSet<>();
        parts.add(primary);
        parts.addAll(extras);
        return TextUtils.join("\n", parts);
    }

    private static String joinLines(List<String> lines) {
        Set<String> unique = new LinkedHashSet<>(lines);
        return TextUtils.join("\n", unique);
    }

    private static String charSeqToString(CharSequence cs) {
        return cs != null ? cs.toString().trim() : "";
    }

    private static String resolveAppName(Context context, String packageName) {
        try {
            PackageManager pm = context.getPackageManager();
            ApplicationInfo ai = pm.getApplicationInfo(packageName, 0);
            CharSequence label = pm.getApplicationLabel(ai);
            if (label != null && label.length() > 0) {
                return label.toString();
            }
        } catch (Exception ignored) {
            // fallback to package name
        }
        return packageName;
    }

    private static synchronized void saveNotification(
        Context context,
        String packageName,
        String appName,
        String title,
        String text,
        String subText,
        long occurredAt,
        long capturedAt,
        String category,
        String noticeKey,
        boolean financeCandidate
    ) {
        try {
            importNotificationSources(context);
            NotificationSourceStore.record(context, packageName, appName);
        } catch (RuntimeException ignored) {
            // Source discovery must not interrupt notification storage or finance capture.
        }

        // Primary durable storage: SQLite NotificationEventStore (14 days / up to 5000 rows)
        try {
            boolean queuedForSync = NotificationEventStore.get(context).recordNotification(
                context,
                packageName,
                appName,
                title,
                text,
                subText,
                category,
                noticeKey,
                occurredAt,
                capturedAt,
                financeCandidate
            );
            if (queuedForSync) {
                EventUploadService.triggerImmediateUpload(context);
            }
        } catch (Exception ignored) {
            // Keep fallback legacy ring buffer below resilient
        }

        // Maintain small legacy preview mirror for backwards compatibility with older callers
        try {
            SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            String raw = prefs.getString(KEY_NOTIFICATIONS, "[]");
            JSONArray existing = new JSONArray(raw);

            String safeTitle = NotificationEventStore.sanitizeText(title, 160);
            String safeText = NotificationEventStore.sanitizeText(text, 480);

            if (existing.length() > 0) {
                JSONObject first = existing.optJSONObject(0);
                if (first != null
                    && packageName.equals(first.optString("packageName"))
                    && safeTitle.equals(first.optString("title"))
                    && safeText.equals(first.optString("text"))
                    && Math.abs(occurredAt - first.optLong("timestamp", 0)) < 15_000L) {
                    return;
                }
            }

            JSONObject entry = new JSONObject();
            entry.put("id", packageName + "_" + occurredAt);
            entry.put("packageName", packageName);
            entry.put("appName", appName);
            entry.put("title", safeTitle);
            entry.put("text", safeText);
            entry.put("subText", subText);
            entry.put("timestamp", occurredAt);
            entry.put("category", category);
            entry.put("financeCandidate", financeCandidate);

            JSONArray next = new JSONArray();
            next.put(entry);
            int limit = Math.min(existing.length(), MAX_LEGACY_ITEMS - 1);
            for (int i = 0; i < limit; i++) {
                next.put(existing.get(i));
            }

            prefs.edit().putString(KEY_NOTIFICATIONS, next.toString()).commit();
        } catch (Exception ignored) {
            // ignore storage errors
        }
    }

    private static JSONArray readLegacyPrefsNotifications(Context context, int limit) {
        JSONArray out = new JSONArray();
        try {
            SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            String raw = prefs.getString(KEY_NOTIFICATIONS, "[]");
            JSONArray existing = new JSONArray(raw);
            int count = Math.min(existing.length(), Math.max(1, Math.min(limit, MAX_LEGACY_ITEMS)));
            for (int i = 0; i < count; i++) {
                out.put(existing.get(i));
            }
        } catch (Exception ignored) {
            // ignore
        }
        return out;
    }

    public static synchronized JSONArray getCachedNotifications(Context context, int limit) {
        try {
            JSONArray dbItems = NotificationEventStore.get(context).getRecentAsLegacyFormat(context, limit);
            if (dbItems.length() > 0) {
                return dbItems;
            }
        } catch (Exception ignored) {
            // Fallback to legacy prefs if SQLite is unavailable in isolated unit tests
        }
        return readLegacyPrefsNotifications(context, limit);
    }

    public static synchronized JSONObject getStorageSummary(Context context, int recentLimit) {
        try {
            return NotificationEventStore.get(context).getStorageSummary(context, recentLimit);
        } catch (Exception ignored) {
            JSONObject fallback = new JSONObject();
            try {
                JSONArray items = readLegacyPrefsNotifications(context, recentLimit);
                fallback.put("totalCount", items.length());
                fallback.put("pendingCount", 0);
                fallback.put("ackedCount", 0);
                fallback.put("financeCount", 0);
                fallback.put("retentionDays", NotificationEventStore.RETENTION_DAYS);
                fallback.put("maxRows", NotificationEventStore.MAX_ROWS);
                fallback.put("recentEvents", items);
            } catch (Exception ignored2) {
                // ignore
            }
            return fallback;
        }
    }

    public static synchronized void clearCache(Context context) {
        try {
            importNotificationSources(context);
        } catch (RuntimeException ignored) {
            // Leave the existing clear action available if source storage fails.
        }
        try {
            NotificationEventStore.get(context).clearAll();
        } catch (Exception ignored) {
            // ignore
        }
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        prefs.edit().putString(KEY_NOTIFICATIONS, "[]").commit();
    }

    static synchronized void importNotificationSources(Context context) {
        if (NotificationSourceStore.needsCacheImport(context)) {
            NotificationSourceStore.importCache(context, readLegacyPrefsNotifications(context, MAX_LEGACY_ITEMS));
        }
    }

    public static boolean isEnabled(Context context) {
        try {
            String flat = Settings.Secure.getString(
                context.getContentResolver(),
                "enabled_notification_listeners"
            );
            if (TextUtils.isEmpty(flat)) return false;
            ComponentName self = new ComponentName(context, RelayNotificationListenerService.class);
            String target = self.flattenToString();
            String shortTarget = self.flattenToShortString();
            String[] names = flat.split(":");
            for (String name : names) {
                if (target.equals(name) || shortTarget.equals(name)) {
                    return true;
                }
            }
        } catch (Exception ignored) {
            // ignore
        }
        return false;
    }
}

package com.relay.agent;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;

final class NotificationSourceStore {
    private static final String PREFS_NAME = "relay_notification_sources";
    private static final String SOURCE_PREFIX = "source:";
    private static final String KEY_CACHE_IMPORTED = "cache_imported";
    private static final String KEY_PAUSED = "paused";
    private static final String KEY_SELECTED = "selected_packages";

    private NotificationSourceStore() {}

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    // Called under the listener's cache lock before the old ring buffer can change.
    static boolean needsCacheImport(Context context) {
        return !prefs(context).getBoolean(KEY_CACHE_IMPORTED, false);
    }

    static void importCache(Context context, JSONArray cached) {
        SharedPreferences prefs = prefs(context);
        SharedPreferences.Editor edit = prefs.edit();
        Set<String> seen = new HashSet<>();
        for (int i = 0; i < cached.length(); i++) {
            JSONObject item = cached.optJSONObject(i);
            if (item == null) continue;
            String packageName = item.optString("packageName");
            String appName = item.optString("appName", packageName);
            String key = SOURCE_PREFIX + packageName;
            if (!packageName.isEmpty() && seen.add(packageName) && !prefs.contains(key)) {
                edit.putString(key, appName.isEmpty() ? packageName : appName);
            }
        }
        edit.putBoolean(KEY_CACHE_IMPORTED, true).commit();
    }

    static synchronized void record(Context context, String packageName, String appName) {
        if (packageName == null || packageName.isEmpty()) return;
        SharedPreferences prefs = prefs(context);
        String key = SOURCE_PREFIX + packageName;
        String previous = prefs.getString(key, null);
        String label = (appName == null || appName.isEmpty()) ? packageName : appName;
        if (previous == null || (!label.equals(packageName) && !label.equals(previous))) {
            prefs.edit().putString(key, label).commit();
        }
    }

    static synchronized boolean isPaused(Context context) {
        return prefs(context).getBoolean(KEY_PAUSED, false);
    }

    static synchronized boolean isSelectedForSync(Context context, String packageName) {
        if (packageName == null || packageName.isEmpty()) return false;
        SharedPreferences prefs = prefs(context);
        if (prefs.getBoolean(KEY_PAUSED, false)) return false;
        Set<String> selected = prefs.getStringSet(KEY_SELECTED, null);
        return selected != null && selected.contains(packageName);
    }

    static synchronized JSONObject read(Context context) throws JSONException {
        SharedPreferences prefs = prefs(context);
        JSONArray sources = new JSONArray();
        for (Map.Entry<String, ?> entry : prefs.getAll().entrySet()) {
            if (!entry.getKey().startsWith(SOURCE_PREFIX)) continue;
            JSONObject source = new JSONObject();
            source.put("packageName", entry.getKey().substring(SOURCE_PREFIX.length()));
            source.put("appName", entry.getValue());
            sources.put(source);
        }

        JSONObject result = new JSONObject();
        result.put("sources", sources);
        result.put("paused", prefs.getBoolean(KEY_PAUSED, false));
        result.put("selectedPackages", new JSONArray(prefs.getStringSet(KEY_SELECTED, new HashSet<String>())));
        result.put("notificationAccess", RelayNotificationListenerService.isEnabled(context));
        return result;
    }

    static synchronized void save(Context context, boolean paused, JSONArray packages)
        throws JSONException, IOException {
        SharedPreferences prefs = prefs(context);
        Set<String> selected = new HashSet<>();
        for (int i = 0; i < packages.length(); i++) {
            Object item = packages.get(i);
            if (!(item instanceof String) || ((String) item).isEmpty() || !prefs.contains(SOURCE_PREFIX + item)) {
                throw new IllegalArgumentException("只能选择已发现的通知来源");
            }
            selected.add((String) item);
        }

        boolean previousPaused = prefs.getBoolean(KEY_PAUSED, false);
        Set<String> previousSelected = new HashSet<>(prefs.getStringSet(KEY_SELECTED, new HashSet<String>()));
        if (!prefs.edit().putBoolean(KEY_PAUSED, paused).putStringSet(KEY_SELECTED, selected).commit()) {
            // SharedPreferences updates its in-memory values even when the disk write fails.
            prefs.edit().putBoolean(KEY_PAUSED, previousPaused).putStringSet(KEY_SELECTED, previousSelected).apply();
            throw new IOException("无法保存通知来源设置");
        }
    }
}

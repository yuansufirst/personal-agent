package com.relay.agent;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import android.content.Context;
import android.content.ContextWrapper;
import android.content.SharedPreferences;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class NotificationSourceStoreTest {
    @Test
    public void importsOnlySourceMetadataAndKeepsItAfterClearingNotifications() throws Exception {
        Context context = isolatedContext("import");
        SharedPreferences cache = context.getSharedPreferences("relay_device_bridge_prefs", Context.MODE_PRIVATE);
        JSONArray oldNotices = new JSONArray()
            .put(new JSONObject().put("packageName", "example.mail").put("appName", "Mail").put("text", "Private"))
            .put(new JSONObject().put("packageName", "example.mail").put("appName", "Old label"))
            .put(new JSONObject().put("packageName", "example.calendar"));
        assertTrue(cache.edit().putString("captured_notifications_v1", oldNotices.toString()).commit());

        // Clearing the old cache before the settings screen opens still imports its sources.
        RelayNotificationListenerService.clearCache(context);
        assertEquals(0, RelayNotificationListenerService.getCachedNotifications(context, 50).length());
        assertFalse(NotificationSourceStore.needsCacheImport(context));

        JSONObject settings = NotificationSourceStore.read(context);
        assertFalse(settings.getBoolean("paused"));
        assertEquals(0, settings.getJSONArray("selectedPackages").length());
        JSONArray sources = settings.getJSONArray("sources");
        assertEquals(2, sources.length());
        for (int i = 0; i < sources.length(); i++) {
            JSONObject source = sources.getJSONObject(i);
            assertEquals(2, source.length());
            String pkg = source.getString("packageName");
            assertEquals("example.mail".equals(pkg) ? "Mail" : "example.calendar", source.getString("appName"));
        }
    }

    @Test
    public void pauseRetainsSelectionAndNewSourcesRequireExplicitSelection() throws Exception {
        Context context = isolatedContext("selection");
        NotificationSourceStore.record(context, "example.mail", "Mail");
        NotificationSourceStore.save(context, false, new JSONArray().put("example.mail").put("example.mail"));
        NotificationSourceStore.save(context, true, new JSONArray().put("example.mail"));
        NotificationSourceStore.record(context, "example.chat", "Chat");

        try {
            NotificationSourceStore.save(context, false, new JSONArray().put("example.unknown"));
            fail("Unknown sources must be rejected");
        } catch (IllegalArgumentException expected) {
            JSONObject settings = NotificationSourceStore.read(context);
            assertTrue(settings.getBoolean("paused"));
            assertEquals(2, settings.getJSONArray("sources").length());
            assertEquals(1, settings.getJSONArray("selectedPackages").length());
            assertEquals("example.mail", settings.getJSONArray("selectedPackages").getString(0));
        }

        NotificationSourceStore.save(context, true, new JSONArray());
        assertEquals(0, NotificationSourceStore.read(context).getJSONArray("selectedPackages").length());
    }

    private Context isolatedContext(String test) {
        Context target = InstrumentationRegistry.getInstrumentation().getTargetContext();
        String prefix = "notification_sources_test_" + test + "_";
        assertTrue(target.getSharedPreferences(prefix + "relay_device_bridge_prefs", Context.MODE_PRIVATE).edit().clear().commit());
        assertTrue(target.getSharedPreferences(prefix + "relay_notification_sources", Context.MODE_PRIVATE).edit().clear().commit());
        return new ContextWrapper(target) {
            @Override
            public SharedPreferences getSharedPreferences(String name, int mode) {
                return super.getSharedPreferences(prefix + name, mode);
            }
        };
    }
}

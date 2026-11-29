package com.relay.agent;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.Window;

import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(DshSocketPlugin.class);
        registerPlugin(NativeSpeechPlugin.class);
        registerPlugin(DeviceBridgePlugin.class);
        super.onCreate(savedInstanceState);

        startKeepAliveService();
        requestNotificationPermissionIfNeeded();

        applySafeEdgeToEdgeInsets();
    }

    /** 拉起前台服务，切后台时进程不被回收、连接能保持。 */
    private void startKeepAliveService() {
        try {
            Intent intent = new Intent(this, RelayKeepAliveService.class);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(intent);
            } else {
                startService(intent);
            }
        } catch (Exception ignored) {
            // 前台服务起不来也不该影响主界面
        }
    }

    /** Android 13+ 前台服务的通知需要运行时权限，没给也只会隐藏通知。 */
    private void requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT < 33) return;
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return;
        try {
            requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, 4242);
        } catch (Exception ignored) {
            // ignore
        }
    }

    @SuppressWarnings("deprecation")
    private void applySafeEdgeToEdgeInsets() {
        try {
            Window window = getWindow();
            if (window == null) return;

            WindowCompat.setDecorFitsSystemWindows(window, false);

            int initialBg = Color.parseColor("#F6F7F9");
            if (Build.VERSION.SDK_INT < 35) {
                window.setStatusBarColor(initialBg);
                window.setNavigationBarColor(initialBg);
            }

            View decorView = window.getDecorView();
            if (decorView != null) {
                WindowInsetsControllerCompat controller =
                    WindowCompat.getInsetsController(window, decorView);
                if (controller != null) {
                    controller.setAppearanceLightStatusBars(true);
                    controller.setAppearanceLightNavigationBars(true);
                }
            }

            View contentView = findViewById(android.R.id.content);
            if (contentView != null) {
                contentView.setBackgroundColor(initialBg);
                ViewCompat.setOnApplyWindowInsetsListener(contentView, (view, windowInsets) -> {
                    try {
                        Insets bars = windowInsets.getInsets(
                            WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()
                        );
                        Insets ime = windowInsets.getInsets(WindowInsetsCompat.Type.ime());
                        int bottomPadding = Math.max(bars.bottom, ime.bottom);
                        view.setPadding(bars.left, bars.top, bars.right, bottomPadding);
                    } catch (Throwable ignored) {
                        // Never crash on OEM-specific inset structures
                    }
                    return WindowInsetsCompat.CONSUMED;
                });
                ViewCompat.requestApplyInsets(contentView);
            }
        } catch (Throwable ignored) {
            // Keep app launch resilient across HyperOS / Android 14-15 builds
        }
    }
}

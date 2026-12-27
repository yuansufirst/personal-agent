package com.relay.agent;

import android.Manifest;
import android.app.AlarmManager;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.provider.Settings;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.Window;

import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsAnimationCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.BridgeActivity;

import java.util.List;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(DshSocketPlugin.class);
        registerPlugin(NativeSpeechPlugin.class);
        registerPlugin(DeviceBridgePlugin.class);
        registerPlugin(FinanceBridgePlugin.class);
        super.onCreate(savedInstanceState);

        startKeepAliveService();
        requestNotificationPermissionIfNeeded();
        requestExactAlarmPermissionIfNeeded();

        applySafeEdgeToEdgeInsets();
    }

    @Override
    public void onResume() {
        super.onResume();
        // 服务若被 ROM 杀掉，回到前台时再拉一次
        startKeepAliveService();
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

    /** Android 12+ 精确闹钟需要单独授权，没授权锁屏时提醒会被拖延。 */
    private void requestExactAlarmPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT < 31) return;
        try {
            AlarmManager am = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
            if (am == null || am.canScheduleExactAlarms()) return;
            android.content.SharedPreferences sp = getSharedPreferences("relay_prefs", MODE_PRIVATE);
            if (sp.getBoolean("exact_alarm_prompted", false)) return;
            sp.edit().putBoolean("exact_alarm_prompted", true).apply();
            Intent intent = new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM);
            intent.setData(Uri.parse("package:" + getPackageName()));
            startActivity(intent);
        } catch (Exception ignored) {
            // 部分 ROM 没有这个设置页，忽略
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

            int initialBg = Color.parseColor("#FBFAFA");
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
                final boolean[] imeAnimating = { false };

                ViewCompat.setOnApplyWindowInsetsListener(contentView, (view, windowInsets) -> {
                    try {
                        Insets bars = windowInsets.getInsets(
                            WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()
                        );
                        Insets ime = windowInsets.getInsets(WindowInsetsCompat.Type.ime());
                        // While the system IME slide animation is running, let onProgress drive
                        // bottom padding frame-by-frame so the input glides smoothly instead of jumping.
                        if (!imeAnimating[0]) {
                            int bottomPadding = Math.max(bars.bottom, ime.bottom);
                            view.setPadding(bars.left, bars.top, bars.right, bottomPadding);
                        }
                    } catch (Throwable ignored) {
                        // Never crash on OEM-specific inset structures
                    }
                    return WindowInsetsCompat.CONSUMED;
                });

                ViewCompat.setWindowInsetsAnimationCallback(
                    contentView,
                    new WindowInsetsAnimationCompat.Callback(
                        WindowInsetsAnimationCompat.Callback.DISPATCH_MODE_STOP
                    ) {
                        @Override
                        public void onPrepare(WindowInsetsAnimationCompat animation) {
                            if ((animation.getTypeMask() & WindowInsetsCompat.Type.ime()) != 0) {
                                imeAnimating[0] = true;
                            }
                        }

                        @Override
                        public WindowInsetsCompat onProgress(
                            WindowInsetsCompat insets,
                            List<WindowInsetsAnimationCompat> runningAnimations
                        ) {
                            try {
                                Insets bars = insets.getInsets(
                                    WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()
                                );
                                Insets ime = insets.getInsets(WindowInsetsCompat.Type.ime());
                                int bottomPadding = Math.max(bars.bottom, ime.bottom);
                                contentView.setPadding(bars.left, bars.top, bars.right, bottomPadding);
                            } catch (Throwable ignored) {
                                // ignore
                            }
                            return insets;
                        }

                        @Override
                        public void onEnd(WindowInsetsAnimationCompat animation) {
                            if ((animation.getTypeMask() & WindowInsetsCompat.Type.ime()) != 0) {
                                imeAnimating[0] = false;
                                ViewCompat.requestApplyInsets(contentView);
                            }
                        }
                    }
                );

                ViewCompat.requestApplyInsets(contentView);
            }
        } catch (Throwable ignored) {
            // Keep app launch resilient across HyperOS / Android 14-15 builds
        }
    }
}

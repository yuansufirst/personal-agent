package com.relay.agent;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

import java.util.concurrent.Executors;
import java.util.concurrent.ExecutorService;

import androidx.core.app.NotificationCompat;

/**
 * 前台保活服务：让 Relay 切到后台后进程不被系统回收、网络不被掐断，
 * 断线时 WebView 里的重连定时器还能跑起来。
 *
 * 2026-11-29 可靠性补强：
 * - 回合开始/运行期间持 PARTIAL_WAKE_LOCK，灭屏休眠时 12s tick 仍能执行；
 * - 静态实例让插件可以直接加锁/解锁，避免后台 startService 被系统拒绝；
 * - tick 单飞（Worker 内 AtomicBoolean），12s 定时器不会堆积；
 * - 启动/销毁/超时都写落盘日志，便于定位「为什么没弹通知」。
 *
 * 注意：Android 14+ 必须声明 foregroundServiceType 并申请对应权限，
 * 通知是前台服务的一部分，不能省。
 */
public class RelayKeepAliveService extends Service {
    public static final String ACTION_HOLD_AWAKE = "com.relay.agent.HOLD_AWAKE";
    public static final String ACTION_RELEASE_AWAKE = "com.relay.agent.RELEASE_AWAKE";

    private static final String CHANNEL_ID = "relay_keepalive";
    private static final int NOTIFICATION_ID = 4201;
    private static final long WATCH_INTERVAL_MS = 12_000L;

    private static volatile RelayKeepAliveService instance;

    private final Handler watchHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService watchExecutor = Executors.newSingleThreadExecutor();
    private PowerManager.WakeLock wakeLock;
    private volatile boolean destroyed = false;
    private final Runnable watchTask = new Runnable() {
        @Override
        public void run() {
            final RelayKeepAliveService self = RelayKeepAliveService.this;
            try {
                watchExecutor.execute(() -> {
                    boolean running = RelayWatchWorker.tick(self);
                    FinanceUploadService.schedule(self);
                    EventUploadService.schedule(self);
                    if (running) {
                        acquireWakeLock();
                    } else {
                        releaseWakeLock();
                    }
                });
            } catch (Throwable ignored) {
                // executor 已关闭（服务正在销毁），不再续接
                return;
            }
            watchHandler.postDelayed(this, WATCH_INTERVAL_MS);
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        createChannel();
        RelayWatchWorker.appendLog(this, "service created (keep-alive + watch)");
        watchHandler.postDelayed(watchTask, 4000L);
    }

    @Override
    public void onDestroy() {
        destroyed = true;
        if (instance == this) instance = null;
        RelayWatchWorker.appendLog(this, "service destroyed");
        watchHandler.removeCallbacks(watchTask);
        try {
            watchExecutor.shutdownNow();
        } catch (Throwable ignored) {
            // ignore
        }
        releaseWakeLock();
        super.onDestroy();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? null : intent.getAction();
        try {
            Notification notification = buildNotification();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
        } catch (Exception e) {
            RelayWatchWorker.appendLog(this, "startForeground failed: " + e.getClass().getSimpleName());
            stopSelf();
        }
        if (ACTION_HOLD_AWAKE.equals(action)) {
            acquireWakeLock();
            RelayWatchWorker.appendLog(this, "hold-awake requested by app");
        } else if (ACTION_RELEASE_AWAKE.equals(action)) {
            releaseWakeLock();
            RelayWatchWorker.appendLog(this, "release-awake requested by app");
        }
        return START_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private synchronized void acquireWakeLock() {
        if (destroyed) return;
        try {
            if (wakeLock == null) {
                PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
                if (pm == null) return;
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "relay:watch");
                wakeLock.setReferenceCounted(false);
            }
            if (!wakeLock.isHeld()) {
                wakeLock.acquire();
                RelayWatchWorker.appendLog(this, "wakelock acquired");
            }
        } catch (Throwable ignored) {
            // 拿不到锁也不该影响通知主流程
        }
    }

    private synchronized void releaseWakeLock() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) {
                wakeLock.release();
                RelayWatchWorker.appendLog(this, "wakelock released");
            }
        } catch (Throwable ignored) {
            // ignore
        }
    }

    public static boolean isRunning() {
        return instance != null;
    }

    /** 供插件直接调用：回合开始/结束时立刻持有或释放锁，不依赖再启动一次 service。 */
    public static void requestHoldWakeLock() {
        RelayKeepAliveService s = instance;
        if (s != null) {
            s.acquireWakeLock();
            RelayWatchWorker.appendLog(s, "hold-awake (static)");
        }
    }

    public static void requestReleaseWakeLock() {
        RelayKeepAliveService s = instance;
        if (s != null) {
            s.releaseWakeLock();
            RelayWatchWorker.appendLog(s, "release-awake (static)");
        }
    }

    @Override
    public void onTimeout(int startId, int fgsType) {
        // Android 15 dataSync 前台服务有 6 小时/24 小时上限
        RelayWatchWorker.appendLog(this, "FGS onTimeout type=" + fgsType);
        releaseWakeLock();
        stopSelf();
        super.onTimeout(startId, fgsType);
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return;
        NotificationChannel channel = new NotificationChannel(
            CHANNEL_ID,
            "Relay 后台连接",
            NotificationManager.IMPORTANCE_LOW
        );
        channel.setDescription("保持与云端的连接，断线可自动重连");
        channel.setShowBadge(false);
        manager.createNotificationChannel(channel);
    }

    private Notification buildNotification() {
        Intent launch = new Intent(this, MainActivity.class);
        launch.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            pendingFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent pending = PendingIntent.getActivity(this, 0, launch, pendingFlags);
        return new NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Relay 正在后台保持连接")
            .setContentText("点一下回到对话")
            .setSmallIcon(getApplicationInfo().icon)
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(pending)
            .build();
    }
}

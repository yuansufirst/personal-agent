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

import java.util.concurrent.Executors;
import java.util.concurrent.ExecutorService;

import androidx.core.app.NotificationCompat;

/**
 * 前台保活服务：让 Relay 切到后台后进程不被系统回收、网络不被掐断，
 * 断线时 WebView 里的重连定时器还能跑起来。
 *
 * 注意：Android 14+ 必须声明 foregroundServiceType 并申请对应权限，
 * 通知是前台服务的一部分，不能省。
 */
public class RelayKeepAliveService extends Service {
    private static final String CHANNEL_ID = "relay_keepalive";
    private static final int NOTIFICATION_ID = 4201;
    private static final long WATCH_INTERVAL_MS = 12_000L;

    private final Handler watchHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService watchExecutor = Executors.newSingleThreadExecutor();
    private final Runnable watchTask = new Runnable() {
        @Override
        public void run() {
            final RelayKeepAliveService self = RelayKeepAliveService.this;
            watchExecutor.execute(() -> RelayWatchWorker.tick(self));
            watchHandler.postDelayed(this, WATCH_INTERVAL_MS);
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel();
        watchHandler.postDelayed(watchTask, 4000L);
    }

    @Override
    public void onDestroy() {
        watchHandler.removeCallbacks(watchTask);
        watchExecutor.shutdownNow();
        super.onDestroy();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        try {
            Notification notification = buildNotification();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
        } catch (Exception ignored) {
            stopSelf();
        }
        return START_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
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

package com.boomai.daytraderdesk;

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
import androidx.core.app.NotificationCompat;

/** Keeps the app process alive while a scan / watch / Local-mode job runs in the background.
 *  Local mode: started by LocalAlarmReceiver with extras {wake, kind, key} → wakes the app's WebView ('localWake' event) when it is
 *  alive, else runs the slot in a headless WebView (BgRunner). A wake-started service stops itself if nothing keeps it busy.
 *  Declared with stopWithTask=true: swiping the app out of Recents stops it. */
public class ScanService extends Service {
    static final String CH = "scan";
    private PowerManager.WakeLock lock;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable autoStop = this::stopSelf;
    private BgRunner bg;
    private String lastText = "Working in the background";

    private Notification build(String text) {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CH) == null)
            nm.createNotificationChannel(new NotificationChannel(CH, "Background scan", NotificationManager.IMPORTANCE_LOW));
        Intent open = getPackageManager().getLaunchIntentForPackage(getPackageName());
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        return new NotificationCompat.Builder(this, CH)
            .setSmallIcon(getApplicationInfo().icon).setContentTitle("DayTrader Desk").setContentText(text)
            .setOngoing(true).setOnlyAlertOnce(true).setContentIntent(pi).setPriority(NotificationCompat.PRIORITY_LOW).build();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String text = intent != null && intent.getStringExtra("text") != null ? intent.getStringExtra("text") : lastText;
        lastText = text;
        Notification n = build(text);
        if (Build.VERSION.SDK_INT >= 29) startForeground(7, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        else startForeground(7, n);
        if (lock == null) {
            lock = ((PowerManager) getSystemService(POWER_SERVICE)).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "dtd:scan");
            lock.acquire(3 * 60 * 60 * 1000L);
        }
        boolean wake = intent != null && intent.getBooleanExtra("wake", false);
        main.removeCallbacks(autoStop);
        if (wake) {
            String kind = intent.getStringExtra("kind"), key = intent.getStringExtra("key");
            if (ScanKeeperPlugin.wake(kind, key)) {
                // the app's WebView got the event; its jobs call ScanKeeper.start/stop. Safety net if it never answers:
                main.postDelayed(autoStop, ("nightly".equals(kind) ? 60 : 20) * 60 * 1000L);
            } else if (bg == null && !BgRunner.running()) {
                bg = new BgRunner(this, kind, key);
                bg.start();
            }
        } // started by the app itself (scan / watch): runs until the app calls stop(), as before
        return START_NOT_STICKY;
    }

    /** progress text from the headless run */
    void updateText(String text) {
        if (text == null || text.isEmpty()) return;
        lastText = text;
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm != null) nm.notify(7, build(text));
    }

    /** headless run finished (or timed out) */
    void bgDone() {
        bg = null;
        stopSelf();
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) { if (bg == null) stopSelf(); }

    /** Android 14+: a dataSync service ran out of its daily time budget */
    @Override
    public void onTimeout(int startId) { if (bg != null) BgRunner.stopIfRunning(); stopSelf(); }

    @Override
    public void onTimeout(int startId, int fgsType) { if (bg != null) BgRunner.stopIfRunning(); stopSelf(); }

    @Override
    public void onDestroy() {
        main.removeCallbacks(autoStop);
        if (bg != null) { BgRunner.stopIfRunning(); bg = null; }
        if (lock != null && lock.isHeld()) lock.release();
        lock = null;
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }
}

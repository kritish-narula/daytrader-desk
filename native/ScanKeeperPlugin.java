package com.boomai.daytraderdesk;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import com.getcapacitor.JSArray;
import org.json.JSONArray;
import android.view.WindowManager;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

@CapacitorPlugin(name = "ScanKeeper", permissions = { @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS }) })
public class ScanKeeperPlugin extends Plugin {
    private static ScanKeeperPlugin instance;

    @Override
    public void load() { instance = this; }

    @Override
    protected void handleOnDestroy() { if (instance == this) instance = null; super.handleOnDestroy(); }

    /** Local mode: an alarm fired while the app's WebView is alive → JS event 'localWake' {kind, key}. false = no live WebView. */
    static boolean wake(String kind, String key) {
        ScanKeeperPlugin p = instance;
        if (p == null || p.getBridge() == null || p.getActivity() == null || p.getActivity().isDestroyed()) return false;
        JSObject d = new JSObject(); d.put("kind", kind == null ? "" : kind); d.put("key", key == null ? "" : key);
        p.notifyListeners("localWake", d, true);
        return true;
    }

    /** Local mode: the next ~14 days of slots [{at, kind, key}] from www/local.js; native arms them one after another */
    @PluginMethod
    public void schedule(PluginCall call) {
        JSArray a = call.getArray("slots", new JSArray());
        LocalAlarms.saveSlots(getContext(), a == null ? new JSONArray() : a);
        JSObject r = new JSObject(); r.put("exact", LocalAlarms.canExact(getContext())); r.put("armedAt", LocalAlarms.prefs(getContext()).getLong("armedAt", 0));
        call.resolve(r);
    }

    @PluginMethod
    public void perms(PluginCall call) {
        JSObject r = new JSObject();
        r.put("notify", Build.VERSION.SDK_INT < 33 || ContextCompat.checkSelfPermission(getContext(), Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED);
        r.put("exact", LocalAlarms.canExact(getContext()));
        r.put("battery", LocalAlarms.ignoringBattery(getContext()));
        r.put("armedAt", LocalAlarms.prefs(getContext()).getLong("armedAt", 0));
        r.put("lastWakeError", LocalAlarms.prefs(getContext()).getString("lastWakeError", ""));
        call.resolve(r);
    }

    @PluginMethod
    public void requestExact(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 31 && !LocalAlarms.canExact(getContext())) {
            try {
                Intent i = new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, Uri.parse("package:" + getContext().getPackageName()));
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(i);
            } catch (Exception ignored) {}
        }
        call.resolve();
    }

    @PluginMethod
    public void requestBattery(PluginCall call) {
        if (!LocalAlarms.ignoringBattery(getContext())) {
            try {
                Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getContext().getPackageName()));
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(i);
            } catch (Exception e) {
                try { Intent j = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS); j.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK); getContext().startActivity(j); } catch (Exception ignored) {}
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void power(PluginCall call) {
        JSObject r = new JSObject(); r.put("charging", LocalAlarms.charging(getContext())); r.put("unmetered", LocalAlarms.unmetered(getContext())); call.resolve(r);
    }

    @PluginMethod
    public void start(PluginCall call) {
        Intent i = new Intent(getContext(), ScanService.class);
        i.putExtra("text", call.getString("text", "Scanning stocks…"));
        ContextCompat.startForegroundService(getContext(), i);
        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        getContext().stopService(new Intent(getContext(), ScanService.class));
        call.resolve();
    }

    @PluginMethod
    public void requestNotify(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 33 && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", call, "permCb");
            return;
        }
        JSObject r = new JSObject(); r.put("granted", true); call.resolve(r);
    }

    @PermissionCallback
    private void permCb(PluginCall call) {
        JSObject r = new JSObject(); r.put("granted", getPermissionState("notifications") == PermissionState.GRANTED); call.resolve(r);
    }

    @PluginMethod
    public void notify(PluginCall call) {
        NotificationManager nm = (NotificationManager) getContext().getSystemService(android.content.Context.NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel("alerts") == null)
            nm.createNotificationChannel(new NotificationChannel("alerts", "Trade alerts", NotificationManager.IMPORTANCE_HIGH));
        if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(getContext(), Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            call.reject("Notification permission not granted"); return;
        }
        Intent open = getContext().getPackageManager().getLaunchIntentForPackage(getContext().getPackageName());
        if (open != null) open.putExtra("sym", call.getString("sym", ""));
        int id = call.getInt("id", (int) (System.currentTimeMillis() & 0x7fffffff));
        PendingIntent pi = PendingIntent.getActivity(getContext(), id, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        NotificationManagerCompat.from(getContext()).notify(id, new NotificationCompat.Builder(getContext(), "alerts")
            .setSmallIcon(getContext().getApplicationInfo().icon).setContentTitle(call.getString("title", "DayTrader Desk"))
            .setContentText(call.getString("body", "")).setStyle(new NotificationCompat.BigTextStyle().bigText(call.getString("body", "")))
            .setAutoCancel(true).setContentIntent(pi).setPriority(NotificationCompat.PRIORITY_HIGH).build());
        call.resolve();
    }

    /** Hide app content from Recents thumbnails and block screenshots. */
    @PluginMethod
    public void setSecure(PluginCall call) {
        boolean on = Boolean.TRUE.equals(call.getBoolean("on", false));
        getActivity().runOnUiThread(() -> {
            if (on) getActivity().getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
            else getActivity().getWindow().clearFlags(WindowManager.LayoutParams.FLAG_SECURE);
            call.resolve();
        });
    }
}

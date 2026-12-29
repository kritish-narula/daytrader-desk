package com.boomai.daytraderdesk;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.ConnectivityManager;
import android.os.BatteryManager;
import android.os.Build;
import android.os.PowerManager;
import org.json.JSONArray;
import org.json.JSONObject;
import java.security.SecureRandom;

/** Local-mode alarms. The JS side (www/local.js) computes the next ~14 days of slots (IST, NSE holidays) and hands them over;
 *  only the earliest future slot is armed at a time. When it fires, LocalAlarmReceiver re-arms the next one, so the chain keeps
 *  going without the app being opened. Exact alarms (setExactAndAllowWhileIdle) when permitted, else setAndAllowWhileIdle. */
public final class LocalAlarms {
    static final String PREFS = "dtd_local";
    static final String ACTION_WAKE = "com.boomai.daytraderdesk.LOCAL_WAKE";
    private static final int REQ = 7301;

    private LocalAlarms() {}

    static SharedPreferences prefs(Context c) { return c.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE); }

    /** random token carried by our own alarm intents; the receiver ignores wake intents without it */
    static String token(Context c) {
        SharedPreferences p = prefs(c);
        String t = p.getString("token", null);
        if (t == null) {
            byte[] b = new byte[16]; new SecureRandom().nextBytes(b);
            StringBuilder sb = new StringBuilder(); for (byte x : b) sb.append(String.format("%02x", x));
            t = sb.toString(); p.edit().putString("token", t).apply();
        }
        return t;
    }

    static void saveSlots(Context c, JSONArray slots) {
        prefs(c).edit().putString("slots", slots == null ? "[]" : slots.toString()).apply();
        armNext(c);
    }

    static boolean canExact(Context c) {
        if (Build.VERSION.SDK_INT < 31) return true;
        AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
        return am != null && am.canScheduleExactAlarms();
    }

    static boolean ignoringBattery(Context c) {
        PowerManager pm = (PowerManager) c.getSystemService(Context.POWER_SERVICE);
        return pm != null && pm.isIgnoringBatteryOptimizations(c.getPackageName());
    }

    /** Wi-Fi / unmetered network (F&O bhavcopy and other big downloads wait for it) */
    static boolean unmetered(Context c) {
        try {
            ConnectivityManager cm = (ConnectivityManager) c.getSystemService(Context.CONNECTIVITY_SERVICE);
            return cm != null && cm.getActiveNetwork() != null && !cm.isActiveNetworkMetered();
        } catch (Exception e) { return false; }
    }

    static boolean charging(Context c) {
        BatteryManager bm = (BatteryManager) c.getSystemService(Context.BATTERY_SERVICE);
        if (bm != null && Build.VERSION.SDK_INT >= 23) return bm.isCharging();
        return false;
    }

    private static PendingIntent pending(Context c, String kind, String key) {
        Intent i = new Intent(c, LocalAlarmReceiver.class);
        i.setAction(ACTION_WAKE);
        i.putExtra("kind", kind == null ? "" : kind);
        i.putExtra("key", key == null ? "" : key);
        i.putExtra("token", token(c));
        return PendingIntent.getBroadcast(c, REQ, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    /** arm the earliest slot after now (skips slots already in the past) */
    static void armNext(Context c) {
        AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;
        long now = System.currentTimeMillis();
        JSONObject best = null; long bestAt = Long.MAX_VALUE;
        try {
            JSONArray a = new JSONArray(prefs(c).getString("slots", "[]"));
            for (int k = 0; k < a.length(); k++) {
                JSONObject s = a.optJSONObject(k); if (s == null) continue;
                long at = s.optLong("at", 0);
                if (at > now + 5000 && at < bestAt) { bestAt = at; best = s; }
            }
        } catch (Exception e) { best = null; }
        PendingIntent old = pending(c, "", "");
        am.cancel(old);
        if (best == null) { prefs(c).edit().putLong("armedAt", 0).apply(); return; }
        arm(c, am, bestAt, best.optString("kind", ""), best.optString("key", ""));
    }

    /** one-off retry (nightly job waiting for the charger) */
    static void armRetry(Context c, long at, String kind, String key) {
        AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
        if (am != null) arm(c, am, at, kind, key);
    }

    private static void arm(Context c, AlarmManager am, long at, String kind, String key) {
        PendingIntent pi = pending(c, kind, key);
        try {
            if (canExact(c)) am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
            else am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
        } catch (SecurityException se) {
            am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
        }
        prefs(c).edit().putLong("armedAt", at).putString("armedKind", kind).putString("armedKey", key).apply();
    }
}

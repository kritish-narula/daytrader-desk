package com.boomai.daytraderdesk;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import androidx.core.content.ContextCompat;
import java.util.Calendar;
import java.util.TimeZone;

/** Alarm + boot receiver for Local mode.
 *  · BOOT_COMPLETED / MY_PACKAGE_REPLACED: only re-arm the next alarm (Android 15 forbids starting a dataSync foreground service
 *    from BOOT_COMPLETED, and nothing needs to run at boot).
 *  · LOCAL_WAKE (our own alarm, checked with a private token): re-arm the next slot, then
 *      – app process alive with its WebView → start ScanService (foreground) and send the JS a 'localWake' event;
 *      – otherwise → ScanService starts a headless background WebView (BgRunner) that runs the slot and stops itself.
 *    Nightly slots wait for the charger (re-checked every 30 min until 06:30 IST). */
public class LocalAlarmReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context ctx, Intent intent) {
        String action = intent == null ? null : intent.getAction();
        if (action == null) return;
        Context c = ctx.getApplicationContext();
        if (Intent.ACTION_BOOT_COMPLETED.equals(action) || Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)
                || "android.intent.action.QUICKBOOT_POWERON".equals(action)) {
            LocalAlarms.armNext(c);
            return;
        }
        if (!LocalAlarms.ACTION_WAKE.equals(action)) return;
        String tok = intent.getStringExtra("token");
        if (tok == null || !tok.equals(LocalAlarms.token(c))) return;
        String kind = intent.getStringExtra("kind");
        String key = intent.getStringExtra("key");
        if (kind == null) kind = "";
        if (key == null) key = "";
        LocalAlarms.armNext(c); // keep the chain going first, whatever happens below

        if ("nightly".equals(kind) && !LocalAlarms.charging(c)) {
            Calendar ist = Calendar.getInstance(TimeZone.getTimeZone("Asia/Kolkata"));
            int mins = ist.get(Calendar.HOUR_OF_DAY) * 60 + ist.get(Calendar.MINUTE);
            if (mins < 6 * 60) LocalAlarms.armRetry(c, System.currentTimeMillis() + 30 * 60 * 1000L, kind, key);
            return;
        }
        Intent s = new Intent(c, ScanService.class);
        s.putExtra("text", "nightly".equals(kind) ? "DayTrader Desk · training on this phone" : "DayTrader Desk · scanning");
        s.putExtra("kind", kind);
        s.putExtra("key", key);
        s.putExtra("wake", true);
        try {
            ContextCompat.startForegroundService(c, s);
        } catch (Exception e) {
            // foreground start not allowed (no exact-alarm / battery exemption): the app catches up the next time it is opened
            LocalAlarms.prefs(c).edit().putString("lastWakeError", String.valueOf(e.getMessage())).putLong("lastWakeErrorAt", System.currentTimeMillis()).apply();
        }
    }
}

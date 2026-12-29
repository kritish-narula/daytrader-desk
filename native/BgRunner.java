package com.boomai.daytraderdesk;

import android.annotation.SuppressLint;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.CookieHandler;
import java.net.CookieManager;
import java.net.CookiePolicy;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.HashMap;
import java.util.Map;

/** Headless background run for Local mode, used when an alarm fires and the app's own WebView is not alive.
 *  A plain WebView (no window) loads the same app from the APK assets at the SAME origin as Capacitor (https://localhost), so it
 *  shares IndexedDB (LDB) and localStorage with the app. Requests to the market-data hosts are fetched natively here (with NSE
 *  cookies) and returned with CORS headers, because the Capacitor native-HTTP bridge is not present in this WebView.
 *  The page runs the slot (www/local.js sees window.DTDBg) and calls DTDBg.done(); a hard timeout stops it anyway. */
public class BgRunner {
    private static BgRunner current;
    private final ScanService svc;
    private final String kind, key;
    private WebView web;
    private final Handler main = new Handler(Looper.getMainLooper());
    private boolean finished = false;
    private static final String[] HOSTS = { "query1.finance.yahoo.com", "query2.finance.yahoo.com", "nsearchives.nseindia.com", "archives.nseindia.com",
        "www.nseindia.com", "www.niftyindices.com", "news.google.com" };
    private static final String UA = "Mozilla/5.0 (Linux; Android 14; CPH2581) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

    BgRunner(ScanService svc, String kind, String key) { this.svc = svc; this.kind = kind == null ? "" : kind; this.key = key == null ? "" : key; }

    static synchronized boolean running() { return current != null; }

    /** the app was opened: hand over to its WebView (jobs are resumable) */
    static synchronized void stopIfRunning() { if (current != null) current.finish(); }

    @SuppressLint({ "SetJavaScriptEnabled", "JavascriptInterface" })
    void start() {
        synchronized (BgRunner.class) { if (current != null) { svc.bgDone(); return; } current = this; }
        if (CookieHandler.getDefault() == null) CookieHandler.setDefault(new CookieManager(null, CookiePolicy.ACCEPT_ALL));
        web = new WebView(svc.getApplicationContext());
        WebSettings ws = web.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setDatabaseEnabled(true);
        ws.setAllowFileAccess(false);
        ws.setAllowContentAccess(false);
        ws.setMediaPlaybackRequiresUserGesture(true);
        web.measure(1080, 2200);
        web.layout(0, 0, 1080, 2200);
        web.addJavascriptInterface(new Bridge(), "DTDBg");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
                try { return intercept(req); } catch (Exception e) { return null; }
            }
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) { return true; } // never navigate away
        });
        web.resumeTimers();
        web.loadUrl("https://localhost/index.html?bg=" + kind);
        long limit = ("nightly".equals(kind) ? 55 : 14) * 60 * 1000L;
        main.postDelayed(this::finish, limit);
    }

    void finish() {
        main.post(() -> {
            if (finished) return;
            finished = true;
            try { if (web != null) { web.stopLoading(); web.loadUrl("about:blank"); web.destroy(); } } catch (Exception ignored) {}
            web = null;
            synchronized (BgRunner.class) { if (current == BgRunner.this) current = null; }
            svc.bgDone();
        });
    }

    // ---------------------------------------------------------------- requests
    private WebResourceResponse intercept(WebResourceRequest req) throws Exception {
        android.net.Uri u = req.getUrl();
        String host = u.getHost() == null ? "" : u.getHost();
        if ("localhost".equals(host)) return asset(u.getPath());
        boolean allowed = false; for (String h : HOSTS) if (h.equals(host)) allowed = true;
        if (!allowed) return null;
        Map<String, String> cors = new HashMap<>();
        cors.put("Access-Control-Allow-Origin", "https://localhost");
        cors.put("Access-Control-Allow-Headers", "*");
        cors.put("Access-Control-Allow-Methods", "GET, OPTIONS");
        if ("OPTIONS".equalsIgnoreCase(req.getMethod())) return new WebResourceResponse("text/plain", "utf-8", 204, "No Content", cors, new ByteArrayInputStream(new byte[0]));
        if (!"GET".equalsIgnoreCase(req.getMethod())) return null;
        HttpURLConnection c = (HttpURLConnection) new URL(u.toString()).openConnection();
        c.setConnectTimeout(15000); c.setReadTimeout(30000); c.setInstanceFollowRedirects(true);
        c.setRequestProperty("User-Agent", UA);
        c.setRequestProperty("Accept", "*/*");
        c.setRequestProperty("Accept-Language", "en-IN,en;q=0.9");
        if (host.endsWith("nseindia.com")) c.setRequestProperty("Referer", "https://www.nseindia.com/");
        int code = c.getResponseCode();
        if (code >= 300 && code < 400) code = 502; // WebResourceResponse rejects 3xx (redirects are already followed)
        InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
        byte[] body = in == null ? new byte[0] : readAll(in);
        String ct = c.getContentType() == null ? "application/octet-stream" : c.getContentType();
        String mime = ct.split(";")[0].trim();
        String reason = c.getResponseMessage(); if (reason == null || reason.isEmpty()) reason = code == 200 ? "OK" : "Status";
        c.disconnect();
        return new WebResourceResponse(mime, "utf-8", code, reason, cors, new ByteArrayInputStream(body));
    }

    private WebResourceResponse asset(String path) {
        try {
            if (path == null || path.isEmpty() || "/".equals(path)) path = "/index.html";
            if (path.contains("..")) return null;
            InputStream in = svc.getAssets().open("public" + path);
            Map<String, String> h = new HashMap<>();
            h.put("Cache-Control", "no-cache");
            return new WebResourceResponse(mimeOf(path), "utf-8", 200, "OK", h, in);
        } catch (Exception e) {
            Map<String, String> h = new HashMap<>();
            return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", h, new ByteArrayInputStream(new byte[0]));
        }
    }

    private static String mimeOf(String p) {
        String s = p.toLowerCase();
        if (s.endsWith(".html")) return "text/html";
        if (s.endsWith(".js")) return "application/javascript";
        if (s.endsWith(".css")) return "text/css";
        if (s.endsWith(".json")) return "application/json";
        if (s.endsWith(".svg")) return "image/svg+xml";
        if (s.endsWith(".png")) return "image/png";
        return "application/octet-stream";
    }

    private static byte[] readAll(InputStream in) throws Exception {
        ByteArrayOutputStream bo = new ByteArrayOutputStream();
        byte[] b = new byte[16384]; int n;
        while ((n = in.read(b)) > 0) bo.write(b, 0, n);
        in.close();
        return bo.toByteArray();
    }

    // ---------------------------------------------------------------- JS bridge (window.DTDBg)
    private class Bridge {
        @JavascriptInterface public String kind() { return kind; }
        @JavascriptInterface public String key() { return key; }
        @JavascriptInterface public boolean charging() { return LocalAlarms.charging(svc); }
        @JavascriptInterface public boolean unmetered() { return LocalAlarms.unmetered(svc); }
        @JavascriptInterface public void progress(String text) { main.post(() -> svc.updateText(text)); }
        @JavascriptInterface public void done() { finish(); }
        @JavascriptInterface public void notify(String title, String body) {
            Context c = svc.getApplicationContext();
            NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
            if (Build.VERSION.SDK_INT >= 26 && nm != null && nm.getNotificationChannel("alerts") == null)
                nm.createNotificationChannel(new NotificationChannel("alerts", "Trade alerts", NotificationManager.IMPORTANCE_HIGH));
            Intent open = c.getPackageManager().getLaunchIntentForPackage(c.getPackageName());
            if (open == null) return;
            PendingIntent pi = PendingIntent.getActivity(c, 7402, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            try {
                NotificationManagerCompat.from(c).notify(7401, new NotificationCompat.Builder(c, "alerts")
                    .setSmallIcon(c.getApplicationInfo().icon).setContentTitle(title == null ? "DayTrader Desk" : title)
                    .setContentText(body == null ? "" : body).setStyle(new NotificationCompat.BigTextStyle().bigText(body == null ? "" : body))
                    .setAutoCancel(true).setContentIntent(pi).setPriority(NotificationCompat.PRIORITY_HIGH).build());
            } catch (SecurityException ignored) { /* notifications not allowed */ }
        }
    }
}

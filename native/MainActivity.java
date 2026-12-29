package com.boomai.daytraderdesk;

import android.os.Bundle;
import android.view.View;
import android.webkit.WebView;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    // how much of the WebView the system bars actually cover (CSS px), pushed to the page as --sat / --sab
    private static int sat = 0, sab = 0;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(ScanKeeperPlugin.class);
        super.onCreate(savedInstanceState);
        // Local mode: a headless background run (alarm while the app was closed) hands over to this WebView; jobs resume here
        BgRunner.stopIfRunning();
        watchInsets();
    }

    @Override
    public void onResume() {
        super.onResume();
        pushInsets(1200);
    }

    /** Android 15+ draws apps edge-to-edge: the WebView can sit under the status / navigation bars (the bottom tab bar was cut off).
     *  Measure the real overlap and hand it to CSS, which pads the top bar and the bottom tab bar by exactly that much. */
    private void watchInsets() {
        try {
            final WebView wv = getBridge().getWebView();
            final View root = wv.getRootView();
            ViewCompat.setOnApplyWindowInsetsListener(root, (v, insets) -> {
                measure(wv, insets);
                pushInsets(0);
                return ViewCompat.onApplyWindowInsets(v, insets);
            });
            wv.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> {
                WindowInsetsCompat w = ViewCompat.getRootWindowInsets(wv);
                if (w != null) { measure(wv, w); pushInsets(0); }
            });
            ViewCompat.requestApplyInsets(root);
            pushInsets(2500);
            pushInsets(6000);
        } catch (Exception ignored) { }
    }

    private static void measure(WebView wv, WindowInsetsCompat insets) {
        Insets s = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
        int[] loc = new int[2];
        wv.getLocationOnScreen(loc);
        int screenH = wv.getRootView().getHeight();
        float d = wv.getResources().getDisplayMetrics().density;
        int overB = Math.max(0, (loc[1] + wv.getHeight()) - (screenH - s.bottom));
        int overT = Math.max(0, s.top - loc[1]);
        sab = Math.round(overB / d);
        sat = Math.round(overT / d);
    }

    private void pushInsets(long delayMs) {
        try {
            final WebView wv = getBridge().getWebView();
            final String js = "(function(){var r=document.documentElement.style;r.setProperty('--sat','" + sat + "px');r.setProperty('--sab','" + sab + "px');try{localStorage.setItem('dtd_insets','" + sat + "," + sab + "')}catch(e){}})()";
            wv.postDelayed(() -> { try { wv.evaluateJavascript(js, null); } catch (Exception ignored) { } }, delayMs);
        } catch (Exception ignored) { }
    }
}

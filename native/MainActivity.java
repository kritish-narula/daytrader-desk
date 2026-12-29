package com.boomai.daytraderdesk;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(ScanKeeperPlugin.class);
        super.onCreate(savedInstanceState);
        // Local mode: a headless background run (alarm while the app was closed) hands over to this WebView; jobs resume here
        BgRunner.stopIfRunning();
    }
}

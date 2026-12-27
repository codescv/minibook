package dev.minibook.app;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.KeyEvent;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.ServiceWorkerClient;
import android.webkit.ServiceWorkerController;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import androidx.annotation.Nullable;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import com.getcapacitor.ServerPath;
import com.getcapacitor.WebViewListener;
import dev.minibook.app.ota.VibeOtaManager;
import dev.minibook.app.ota.VibeOtaWatchdog;
import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Edge-to-edge Capacitor `BridgeActivity` for Books (`dev.minibook.app`, `ARCHITECTURE.md` §6.3, §9.5, §10):
 *   - Registers `MiniBookPlugin` and routes `ACTION_VIEW` / `ACTION_SEND` book intents.
 *   - Injects constant hardware safe-area insets (`--m-safe-*` via `getInsetsIgnoringVisibility`)
 *     so immersive status/nav bar hiding in the reader causes zero page reflow (`UI_SPEC.md` §3.3).
 *   - Forces `WebSettings.setTextZoom(100)` so OS font scaling never breaks integer multicol geometry.
 *   - Enforces `FLAG_KEEP_SCREEN_ON` policy (never set on detected E-Ink displays).
 *   - Intercepts hardware Volume Up/Down in `dispatchKeyEvent` (`keyPolicy.volumePaging && !ReadAloudService.isAudible()`).
 *   - Routes Android back button/gesture to `window.__minibookHandleBack()`.
 */
public class MainActivity extends BridgeActivity {
    private static final int REQ_POST_NOTIFICATIONS = 1001;

    private final KeyPolicy keyPolicy = new KeyPolicy();
    private float safeTopDp = 0f;
    private float safeRightDp = 0f;
    private float safeBottomDp = 0f;
    private float safeLeftDp = 0f;
    private boolean einkDetected = false;
    private volatile boolean activityResumed = false;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final AtomicBoolean otaReadyConfirmed = new AtomicBoolean(false);
    @Nullable private Runnable otaReadyCallback;
    private final VibeOtaWatchdog otaWatchdog = new VibeOtaWatchdog(
        SystemClock::elapsedRealtime,
        new VibeOtaWatchdog.Scheduler() {
            @Override
            public void postDelayed(Runnable runnable, long delayMs) {
                mainHandler.postDelayed(runnable, delayMs);
            }

            @Override
            public void removeCallbacks(Runnable runnable) {
                mainHandler.removeCallbacks(runnable);
            }
        },
        this::handleOtaWatchdogTimeout
    );

    public KeyPolicy getKeyPolicy() {
        return keyPolicy;
    }

    public boolean isActivityResumed() {
        return activityResumed && !isFinishing() && !isDestroyed();
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        CrashLogRecorder.install(getApplicationContext(), MiniBookDiagLog.shared());
        // Override Capacitor's built-in `WebView` plugin before super.onCreate so JS cannot
        // point WebViewLocalServer at arbitrary directories or inspect vibe_ota paths.
        registerPlugin(LockedWebViewPlugin.class);
        registerPlugin(MiniBookPlugin.class);
        registerPlugin(MiniBookOtaPlugin.class);

        // Evaluate silent next-launch OTA state once per process (and read live state on Activity
        // recreate) before Capacitor mounts web root.
        VibeOtaManager.LaunchDecision otaLaunch =
            MiniBookOtaRuntime.prepareLaunchOnce(getApplicationContext());
        if (otaLaunch.otaDirectory != null) {
            bridgeBuilder.setServerPath(
                new ServerPath(ServerPath.PathType.BASE_PATH, otaLaunch.otaDirectory.getAbsolutePath())
            );
        } else {
            bridgeBuilder.setServerPath(
                new ServerPath(ServerPath.PathType.ASSET_PATH, Bridge.DEFAULT_WEB_ASSET_DIR)
            );
        }
        otaReadyConfirmed.set(!otaLaunch.needsConfirmation);
        if (otaLaunch.needsConfirmation) {
            otaReadyCallback = () -> {
                otaReadyConfirmed.set(true);
                mainHandler.post(otaWatchdog::disarm);
            };
            MiniBookOtaRuntime.setOnAppReadyCallback(otaReadyCallback);
        } else {
            MiniBookOtaRuntime.setOnAppReadyCallback(null);
        }

        super.onCreate(savedInstanceState);
        this.keepRunning = true;

        if (otaLaunch.needsConfirmation && !otaReadyConfirmed.get()) {
            otaWatchdog.arm(
                MiniBookOtaRuntime.getManager(getApplicationContext()).getConfig().watchdogTimeoutMs
            );
        }

        setVolumeControlStream(AudioManager.STREAM_MUSIC);
        EinkDetector.DetectionResult einkInfo = EinkDetector.detect(this);
        einkDetected = einkInfo.eink;
        MiniBookDiagLog.shared().log(
            "APP",
            "launch eink=" + einkInfo.eink + " vendor=" + einkInfo.vendor + " model=" + einkInfo.model
        );

        MiniBookPlugin.handleIncomingIntent(this, getIntent());
        MiniBookPlugin.scanDroppedInUserBooks(this);
        MiniBookPlugin.cleanupStaleUpdateFiles(this);
        requestNotificationPermissionIfNeeded();

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                dispatchBackToWebView();
            }
        });

        Window window = getWindow();
        if (window != null) {
            WindowCompat.setDecorFitsSystemWindows(window, false);
            window.setStatusBarColor(Color.TRANSPARENT);
            window.setNavigationBarColor(Color.TRANSPARENT);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                window.setStatusBarContrastEnforced(false);
                window.setNavigationBarContrastEnforced(false);
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                WindowManager.LayoutParams lp = window.getAttributes();
                lp.layoutInDisplayCutoutMode =
                    Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                        ? WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
                        : WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
                window.setAttributes(lp);
            }

            View decorView = window.getDecorView();
            WindowInsetsControllerCompat controller =
                WindowCompat.getInsetsController(window, decorView);
            if (controller != null) {
                controller.setSystemBarsBehavior(
                    WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                );
            }

            View content = findViewById(android.R.id.content);
            if (content != null) {
                content.setPadding(0, 0, 0, 0);
            }

            ViewCompat.setOnApplyWindowInsetsListener(decorView, (v, windowInsets) -> {
                // Ignore visibility so hiding status/nav bars in immersive Reader never mutates --m-safe-*!
                Insets bars = windowInsets.getInsetsIgnoringVisibility(
                    WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()
                );
                Insets ime = windowInsets.getInsets(WindowInsetsCompat.Type.ime());
                boolean kbVisible = windowInsets.isVisible(WindowInsetsCompat.Type.ime());
                float density = getResources().getDisplayMetrics().density;
                if (density <= 0f) density = 1f;

                safeTopDp = bars.top / density;
                safeRightDp = bars.right / density;
                // Keep --m-safe-bottom constant even when soft keyboard (IME) opens in Search sheet,
                // preventing reader pagination reflow (`UI_SPEC.md` §3.3).
                safeBottomDp = bars.bottom / density;
                safeLeftDp = bars.left / density;

                int imePadBottom = kbVisible && ime.bottom > bars.bottom ? ime.bottom : 0;
                v.setPadding(0, 0, 0, imePadBottom);
                if (content != null) {
                    content.setPadding(0, 0, 0, 0);
                }
                syncSafeAreaCssVars();

                return new WindowInsetsCompat.Builder(windowInsets)
                    .setInsets(
                        WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout(),
                        Insets.of(0, 0, 0, 0)
                    )
                    .build();
            });
            ViewCompat.requestApplyInsets(decorView);
        }

        if (getBridge() != null) {
            getBridge().addWebViewListener(new WebViewListener() {
                @Override
                public void onPageCommitVisible(WebView view, String url) {
                    syncSafeAreaCssVars();
                }

                @Override
                public void onPageLoaded(WebView view) {
                    syncSafeAreaCssVars();
                }
            });

            WebView webView = getBridge().getWebView();
            if (webView != null) {
                WebSettings webSettings = webView.getSettings();
                // Mandatory per ARCHITECTURE.md §6.3 & §10
                webSettings.setTextZoom(100);
                webSettings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
                webSettings.setMediaPlaybackRequiresUserGesture(false);
                webSettings.setDomStorageEnabled(true);
                webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
                getBridge().setWebViewClient(new BridgeWebViewClient(getBridge()) {
                    @Override
                    public WebResourceResponse shouldInterceptRequest(
                        WebView view,
                        WebResourceRequest request
                    ) {
                        WebResourceResponse blocked = interceptDisallowedLocalRequest(request);
                        if (blocked != null) {
                            return blocked;
                        }
                        return super.shouldInterceptRequest(view, request);
                    }
                });
                installServiceWorkerGuard();
                webView.postDelayed(this::syncSafeAreaCssVars, 150);
                webView.postDelayed(this::syncSafeAreaCssVars, 600);
            }
        }
    }

    private void installServiceWorkerGuard() {
        try {
            ServiceWorkerController.getInstance().setServiceWorkerClient(
                new ServiceWorkerClient() {
                    @Override
                    public WebResourceResponse shouldInterceptRequest(WebResourceRequest request) {
                        WebResourceResponse blocked = interceptDisallowedLocalRequest(request);
                        if (blocked != null) {
                            return blocked;
                        }
                        // ServiceWorker local-server interception is disabled; never delegate to
                        // WebViewLocalServer directly.
                        return null;
                    }
                }
            );
        } catch (Throwable ignored) {
            // Defensive guard for WebView implementations lacking ServiceWorkerController.
        }
    }

    @Nullable
    private WebResourceResponse interceptDisallowedLocalRequest(
        @Nullable WebResourceRequest request
    ) {
        if (request == null || request.getUrl() == null) return null;
        Uri url = request.getUrl();
        String host = url.getHost();
        String bridgeHost = getBridge() != null ? getBridge().getHost() : "localhost";
        boolean isLocalHost =
            host != null
                && ((bridgeHost != null && host.equalsIgnoreCase(bridgeHost))
                    || "localhost".equalsIgnoreCase(host)
                    || "127.0.0.1".equalsIgnoreCase(host));
        if (!isLocalHost) {
            return null;
        }
        if (!MiniBookFileAccessGuard.isAllowedWebViewLocalPath(
            url.getEncodedPath(),
            url.getPath(),
            getFilesDir(),
            MiniBookPlugin.getBooksExportRoot(getApplicationContext())
        )) {
            return buildForbiddenResponse();
        }
        return null;
    }

    private static WebResourceResponse buildForbiddenResponse() {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        return new WebResourceResponse(
            "text/plain",
            "UTF-8",
            403,
            "Forbidden",
            headers,
            new ByteArrayInputStream("Forbidden".getBytes(StandardCharsets.UTF_8))
        );
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        KeyPolicy.Decision decision = keyPolicy.decide(
            event.getKeyCode(),
            event.getAction(),
            event.getRepeatCount(),
            ReadAloudService.isAudible()
        );
        if (decision != KeyPolicy.Decision.PASS_TO_SYSTEM) {
            String keyName = KeyPolicy.hardwareKeyName(decision);
            if (keyName != null) {
                MiniBookPlugin plugin = MiniBookPlugin.peekActiveInstance();
                if (plugin != null) {
                    plugin.emitHardwareKey(keyName);
                }
            }
            return true;
        }
        return super.dispatchKeyEvent(event);
    }

    public void applyImmersiveMode(boolean enabled) {
        Window window = getWindow();
        if (window == null) return;
        WindowInsetsControllerCompat controller =
            WindowCompat.getInsetsController(window, window.getDecorView());
        if (controller == null) return;
        if (enabled) {
            controller.hide(WindowInsetsCompat.Type.systemBars());
        } else {
            controller.show(WindowInsetsCompat.Type.systemBars());
        }
    }

    public void applyKeepScreenOn(boolean enabled) {
        Window window = getWindow();
        if (window == null) return;
        // Never hold FLAG_KEEP_SCREEN_ON on E-Ink panels (`ARCHITECTURE.md` §10)
        if (enabled && !einkDetected) {
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        } else {
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        MiniBookPlugin.handleIncomingIntent(this, intent);
    }

    @Override
    public void onResume() {
        super.onResume();
        activityResumed = true;
        if (getWindow() != null) {
            ViewCompat.requestApplyInsets(getWindow().getDecorView());
        }
        syncSafeAreaCssVars();
        MiniBookPlugin.scanDroppedInUserBooks(this);
        MiniBookPlugin.resumePendingApkInstall(this);
    }

    @Override
    public void onStart() {
        super.onStart();
        if (!otaReadyConfirmed.get()) {
            otaWatchdog.resume();
        }
    }

    @Override
    public void onPause() {
        activityResumed = false;
        this.keepRunning = true;
        super.onPause();
        // Never stop ReadAloudService when leaving MainActivity
    }

    @Override
    public void onStop() {
        otaWatchdog.pause();
        this.keepRunning = true;
        super.onStop();
    }

    @Override
    public void onDestroy() {
        otaWatchdog.disarm();
        MiniBookOtaRuntime.clearOnAppReadyCallback(otaReadyCallback);
        otaReadyCallback = null;
        super.onDestroy();
    }

    private void handleOtaWatchdogTimeout() {
        if (otaReadyConfirmed.get() || isFinishing() || isDestroyed()) return;
        VibeOtaManager mgr = MiniBookOtaRuntime.getManager(getApplicationContext());
        VibeOtaManager.RollbackResult rb =
            MiniBookOtaRuntime.rollbackUnconfirmedLaunch(getApplicationContext(), "watchdog-timeout");
        if (rb.rolledBack && getBridge() != null) {
            WebView wv = getBridge().getWebView();
            if (wv != null) {
                wv.clearCache(true);
            }
            if (rb.targetDirectory != null) {
                getBridge().setServerBasePath(rb.targetDirectory.getAbsolutePath());
            } else {
                getBridge().setServerAssetPath(Bridge.DEFAULT_WEB_ASSET_DIR);
            }
            if (rb.needsConfirmation) {
                otaWatchdog.arm(mgr.getConfig().watchdogTimeoutMs);
            } else {
                otaReadyConfirmed.set(true);
                otaWatchdog.disarm();
                otaReadyCallback = null;
            }
        } else if (!rb.needsConfirmation) {
            otaReadyConfirmed.set(true);
            otaWatchdog.disarm();
            otaReadyCallback = null;
        }
    }

    private void requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(
                    this,
                    new String[] { Manifest.permission.POST_NOTIFICATIONS },
                    REQ_POST_NOTIFICATIONS
                );
            }
        }
    }

    private void syncSafeAreaCssVars() {
        if (getBridge() == null || getBridge().getWebView() == null) return;
        WebView webView = getBridge().getWebView();
        String js = String.format(
            Locale.US,
            "(function(){var r=document.documentElement.style;"
                + "r.setProperty('--m-safe-top','%.2fpx');"
                + "r.setProperty('--m-safe-right','%.2fpx');"
                + "r.setProperty('--m-safe-bottom','%.2fpx');"
                + "r.setProperty('--m-safe-left','%.2fpx');"
                + "})();",
            safeTopDp, safeRightDp, safeBottomDp, safeLeftDp
        );
        webView.post(() -> webView.evaluateJavascript(js, null));
    }

    private void dispatchBackToWebView() {
        if (getBridge() != null && getBridge().getWebView() != null) {
            WebView webView = getBridge().getWebView();
            webView.post(() -> webView.evaluateJavascript(
                "(function(){try{return typeof window.__minibookHandleBack==='function'?Boolean(window.__minibookHandleBack()):false;}catch(e){return false;}})()",
                result -> {
                    if (!"true".equals(result)) {
                        moveTaskToBack(true);
                    }
                }
            ));
        } else {
            moveTaskToBack(true);
        }
    }
}

package com.cchaha.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.JsResult;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceResponse;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.PopupMenu;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import java.util.Collections;
import org.json.JSONObject;

/** A browser shell. All account, machine and H5 screens remain owned by the gateway. */
public final class MainActivity extends Activity {
    private static final String ORIGIN = BuildConfig.GATEWAY_ORIGIN;
    private static final int FILE_CHOOSER_REQUEST = 4312;
    private WebView web;
    private ValueCallback<Uri[]> pendingFileChooser;
    private AppUpdater updater;
    private AttachmentDownloads downloads;
    private CachedReading reading;
    private CredentialStore vault;
    private ProgressBar progress;
    private TextView error;
    private JSONObject pendingLogin;
    private boolean switchingAccount;
    private String helper;
    private String backHelper;
    private String cursorDeviceHelper;
    private final AgentEntries presence = new AgentEntries();
    private TextView title;
    private Button history;
    private boolean mainFrameFailed;
    private boolean backPending;

    static boolean trusted(Uri uri) {
        Uri origin = Uri.parse(ORIGIN);
        return origin.getScheme().equals(uri.getScheme()) && origin.getHost().equals(uri.getHost())
            && origin.getPort() == uri.getPort();
    }

    /** Open http(s) URLs in an external browser. Same-origin gateway pages are allowed so H5 can hand off. */
    private void openExternal(Uri uri) {
        String scheme = uri.getScheme();
        if (!("https".equals(scheme) || "http".equals(scheme))) return;
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (android.content.ActivityNotFoundException ignored) {
            Toast.makeText(this, "未找到外部浏览器", Toast.LENGTH_SHORT).show();
        }
    }

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        vault = new CredentialStore(this);
        try (java.io.InputStream input = getAssets().open("login-helper.js")) {
            java.io.ByteArrayOutputStream bytes = new java.io.ByteArrayOutputStream();
            byte[] buffer = new byte[4096];
            int count;
            while ((count = input.read(buffer)) != -1) bytes.write(buffer, 0, count);
            helper = bytes.toString("UTF-8");
        } catch (java.io.IOException e) { helper = ""; }
        try (java.io.InputStream input = getAssets().open("back-helper.js")) {
            java.io.ByteArrayOutputStream bytes = new java.io.ByteArrayOutputStream();
            byte[] buffer = new byte[4096];
            int count;
            while ((count = input.read(buffer)) != -1) bytes.write(buffer, 0, count);
            backHelper = bytes.toString("UTF-8");
        } catch (java.io.IOException e) { backHelper = ""; }
        try (java.io.InputStream input = getAssets().open("cursor-device-helper.js")) {
            java.io.ByteArrayOutputStream bytes = new java.io.ByteArrayOutputStream();
            byte[] buffer = new byte[4096];
            int count;
            while ((count = input.read(buffer)) != -1) bytes.write(buffer, 0, count);
            cursorDeviceHelper = bytes.toString("UTF-8");
        } catch (java.io.IOException e) { cursorDeviceHelper = ""; }
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.setBackgroundColor(Color.rgb(255, 248, 236));
        // Target 35 draws edge-to-edge; apply system/keyboard insets without resizing the H5 itself.
        layout.setOnApplyWindowInsetsListener((view, insets) -> {
            view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            if (android.os.Build.VERSION.SDK_INT >= 30) {
                return new android.view.WindowInsets.Builder(insets)
                    .setInsets(android.view.WindowInsets.Type.systemBars() | android.view.WindowInsets.Type.displayCutout(), android.graphics.Insets.NONE)
                    .build();
            }
            android.view.WindowInsets remaining = insets.consumeSystemWindowInsets();
            return android.os.Build.VERSION.SDK_INT >= 28 ? remaining.consumeDisplayCutout() : remaining;
        });
        LinearLayout bar = new LinearLayout(this);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        title = new TextView(this);
        title.setGravity(Gravity.CENTER_VERTICAL); title.setText("cc-haha"); title.setTextSize(18); title.setTextColor(Color.rgb(64, 48, 38));
        title.setSingleLine(true); title.setEllipsize(TextUtils.TruncateAt.END);
        title.setPadding(dp(16), 0, 0, 0);
        bar.addView(title, new LinearLayout.LayoutParams(0, dp(48), 1));
        Button home = new Button(this, null, android.R.attr.borderlessButtonStyle); home.setText("管理页"); home.setContentDescription("返回设备管理页");
        home.setOnClickListener(v -> openManagement());
        bar.addView(home, new LinearLayout.LayoutParams(dp(78), dp(48)));
        history = new Button(this, null, android.R.attr.borderlessButtonStyle);
        history.setText("缓存");
        history.setContentDescription("会话缓存");
        history.setOnClickListener(v -> reading.showHistory());
        bar.addView(history, new LinearLayout.LayoutParams(dp(68), dp(48)));
        Button more = new Button(this, null, android.R.attr.borderlessButtonStyle); more.setText("⋮"); more.setContentDescription("更多操作");
        more.setOnClickListener(this::showMenu);
        bar.addView(more, new LinearLayout.LayoutParams(dp(48), dp(48)));
        layout.addView(bar);
        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progress.setVisibility(View.GONE);
        error = new TextView(this); error.setPadding(dp(16), dp(12), dp(16), dp(12));
        error.setText("连接失败，点击此处重试。也可从菜单返回管理页。");
        error.setVisibility(View.GONE); error.setOnClickListener(v -> { error.setVisibility(View.GONE); web.reload(); });
        layout.addView(error);
        web = new WebView(this);
        downloads = new AttachmentDownloads(this, web, layout);
        FrameLayout body = new FrameLayout(this);
        body.addView(web, new FrameLayout.LayoutParams(-1, -1));
        body.addView(progress, new FrameLayout.LayoutParams(-1, dp(2), Gravity.TOP));
        layout.addView(body, new LinearLayout.LayoutParams(-1, 0, 1));
        reading = new CachedReading(this, web, body, ORIGIN);
        setContentView(layout);
        updater = new AppUpdater(this);
        web.postDelayed(() -> updater.check(false), 1500);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true); settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false); settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSupportMultipleWindows(false); settings.setMediaPlaybackRequiresUserGesture(true);
        settings.setUserAgentString(settings.getUserAgentString() + " CcHahaMobile/1");
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true);
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(web, "ccHahaDownloads", Collections.singleton(ORIGIN),
                (view, message, sourceOrigin, mainFrame, reply) -> {
                    if (mainFrame && trusted(sourceOrigin) && !mainFrameFailed && !switchingAccount
                            && message.getType() == androidx.webkit.WebMessageCompat.TYPE_STRING)
                        downloads.request(message.getData());
                });
            WebViewCompat.addWebMessageListener(web, "ccHahaVault", Collections.singleton(ORIGIN),
                (view, message, sourceOrigin, mainFrame, reply) -> {
                    if (!mainFrame || !trusted(sourceOrigin) || view.getUrl() == null || !trusted(Uri.parse(view.getUrl()))) return;
                    try {
                        JSONObject value = new JSONObject(message.getData());
                        if ("logout".equals(value.optString("type"))) {
                            downloads.cancel();
                            reading.clearAccount();
                            clearLastCursor();
                            vault.clear(); pendingLogin = null;
                        } else if ("login".equals(value.optString("type"))
                            && "/gateway/login".equals(Uri.parse(view.getUrl()).getPath())
                            && !value.optString("username").isEmpty() && !value.optString("password").isEmpty()
                            && value.optString("username").length() <= 256
                            && value.optString("password").length() <= 4096) {
                            reading.clearAccount();
                            pendingLogin = value;
                        }
                    } catch (Exception ignored) { /* Malformed page messages never reach storage. */ }
                });
            // H5 "open in system browser": only from the gateway origin, only http(s).
            // Same-origin URLs are intentionally allowed; they used to stay inside the WebView.
            WebViewCompat.addWebMessageListener(web, "ccHahaOpenExternal", Collections.singleton(ORIGIN),
                (view, message, sourceOrigin, mainFrame, reply) -> {
                    if (!mainFrame || !trusted(sourceOrigin) || view.getUrl() == null || !trusted(Uri.parse(view.getUrl()))) return;
                    try {
                        JSONObject value = new JSONObject(message.getData());
                        if (!"open".equals(value.optString("type"))) return;
                        String raw = value.optString("url");
                        if (raw.isEmpty() || raw.length() > 8192) return;
                        Uri uri = Uri.parse(raw);
                        if (!("https".equals(uri.getScheme()) || "http".equals(uri.getScheme()))) return;
                        openExternal(uri);
                    } catch (Exception ignored) { /* Ignore malformed open requests. */ }
                });
        } else {
            Toast.makeText(this, "更新系统 Android WebView 后可保存账号密码；当前仍可保持网桥登录。", Toast.LENGTH_LONG).show();
        }
        web.setWebChromeClient(new WebChromeClient() {
            @Override public void onProgressChanged(WebView view, int value) {
                progress.setProgress(value); progress.setVisibility(value == 100 ? View.GONE : View.VISIBLE);
            }
            @Override public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
                new AlertDialog.Builder(MainActivity.this).setMessage(message)
                    .setPositiveButton("确定", (d, w) -> result.confirm())
                    .setNegativeButton("取消", (d, w) -> result.cancel())
                    .setOnCancelListener(d -> result.cancel()).show();
                return true;
            }
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (pendingFileChooser != null) {
                    pendingFileChooser.onReceiveValue(null);
                    pendingFileChooser = null;
                }
                String current = view.getUrl();
                if (current == null || !trusted(Uri.parse(current))) {
                    callback.onReceiveValue(null);
                    return false;
                }
                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                String[] accepted = params == null ? null : params.getAcceptTypes();
                java.util.ArrayList<String> mimeTypes = new java.util.ArrayList<>();
                if (accepted != null) {
                    for (String value : accepted) {
                        if (value == null) continue;
                        for (String part : value.split(",")) {
                            String mime = part.trim().toLowerCase(java.util.Locale.ROOT);
                            if (mime.contains("/") && !mimeTypes.contains(mime)) mimeTypes.add(mime);
                        }
                    }
                }
                if (mimeTypes.isEmpty()) {
                    intent.setType("*/*");
                } else if (mimeTypes.size() == 1) {
                    intent.setType(mimeTypes.get(0));
                } else {
                    intent.setType("*/*");
                    intent.putExtra(Intent.EXTRA_MIME_TYPES, mimeTypes.toArray(new String[0]));
                }
                boolean multiple = params != null && params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE;
                boolean photos = mimeTypes.size() == 1 && "image/*".equals(mimeTypes.get(0));
                pendingFileChooser = callback;
                try {
                    if (photos) {
                        // Try the system Photo Picker, including modular backports.
                        Intent picker = new Intent("android.provider.action.PICK_IMAGES").setType("image/*");
                        if (multiple) picker.putExtra("android.provider.extra.PICK_IMAGES_MAX", 6);
                        try {
                            startActivityForResult(picker, FILE_CHOOSER_REQUEST);
                            return true;
                        } catch (android.content.ActivityNotFoundException unavailable) {
                            intent = new Intent(Intent.ACTION_PICK).setType("image/*");
                        }
                    }
                    if (multiple) intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                    startActivityForResult(intent, FILE_CHOOSER_REQUEST);
                } catch (android.content.ActivityNotFoundException e) {
                    pendingFileChooser = null;
                    callback.onReceiveValue(null);
                    Toast.makeText(MainActivity.this, photos ? "未找到可用相册" : "未找到文件选择器", Toast.LENGTH_SHORT).show();
                    return false;
                }
                return true;
            }
        });
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (trusted(uri)) return false;
                if (request.isForMainFrame() && ("https".equals(uri.getScheme()) || "http".equals(uri.getScheme()))) {
                    openExternal(uri);
                }
                return true;
            }
            @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap icon) {
                downloads.cancel();
                presence.stop();
                mainFrameFailed = false;
                error.setVisibility(View.GONE);
            }
            @Override public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
                if (!request.isForMainFrame()) return;
                if (response.getStatusCode() >= 400) mainFrameFailed = true;
                if (reading.failed(request.getUrl().toString(), response.getStatusCode())) return;
                if (response.getStatusCode() == 401 && trusted(request.getUrl()) && !"/gateway/login".equals(request.getUrl().getPath())) {
                    view.post(() -> view.loadUrl(ORIGIN + "/gateway/login"));
                } else if (response.getStatusCode() >= 500) error.setVisibility(View.VISIBLE);
            }
            @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError failure) {
                if (request.isForMainFrame()) mainFrameFailed = true;
                if (request.isForMainFrame() && !reading.failed(request.getUrl().toString(), 0)) {
                    error.setVisibility(View.VISIBLE);
                }
            }
            @Override public void onPageFinished(WebView view, String url) {
                CookieManager.getInstance().flush();
                Uri uri = Uri.parse(url);
                if (!trusted(uri) || !url.equals(view.getUrl())) return;
                reading.finished(uri);
                String path = uri.getPath();
                if (pendingLogin != null && ("/gateway/devices".equals(path) || "/gateway/change-password".equals(path) || path.startsWith("/device/"))) {
                    try { vault.save(pendingLogin.getString("username"), pendingLogin.getString("password")); }
                    catch (Exception ignored) { Toast.makeText(MainActivity.this, "账号保存失败，下次仍可手动登录。", Toast.LENGTH_LONG).show(); }
                    pendingLogin = null;
                }
                view.evaluateJavascript(helper, null);
                if ("/gateway/devices".equals(path) || "/gateway/new-device".equals(path)) {
                    if ("/gateway/devices".equals(path) && !mainFrameFailed && !switchingAccount)
                        presence.start(view, cursorDeviceHelper);
                    else view.evaluateJavascript(cursorDeviceHelper, null);
                    title.setText("cc-haha");
                    history.setVisibility(View.VISIBLE);
                }
                if (!mainFrameFailed && path != null && devicePrefix(path) != null) {
                    if (path.equals(devicePrefix(path) + "/codex.html")) {
                        title.setText("Codex");
                        history.setVisibility(View.GONE);
                        saveLastCursor(path);
                        return;
                    }
                    view.evaluateJavascript("(()=>document.querySelector('meta[name=\"cursor-h5\"][content=\"1\"]')!==null)()", result -> {
                        if (!url.equals(view.getUrl())) return;
                        if (!"true".equals(result) && !"false".equals(result)) return;
                        boolean cursor = "true".equals(result);
                        title.setText(cursor ? "Cursor" : "cc-haha");
                        history.setVisibility(cursor ? View.GONE : View.VISIBLE);
                        if (cursor) saveLastCursor(devicePrefix(path)); else clearLastCursor();
                    });
                }
                if (switchingAccount && "/gateway/devices".equals(path)) {
                    switchingAccount = false;
                    view.evaluateJavascript("(()=>{const f=document.querySelector('form[action=\"/gateway/logout\"]');if(f){f.submit();return true;}return false;})()", found -> {
                        if (!"true".equals(found)) Toast.makeText(MainActivity.this, "请使用页面内的退出登录按钮", Toast.LENGTH_LONG).show();
                    });
                } else if (switchingAccount && "/gateway/login".equals(path)) { switchingAccount = false; }
                if ("/gateway/login".equals(path)) {
                    clearLastCursor();
                    title.setText("cc-haha"); history.setVisibility(View.VISIBLE);
                    // Never resubmit silently after a failed login. Prefill only; server still owns expiry and revocation.
                    JSONObject saved = vault.read();
                    if (saved != null) view.evaluateJavascript("(()=>{const f=document.querySelector('form[action=\"/gateway/login\"]');if(!f)return;const c=" + saved.toString()
                        + ";f.elements.username.value=c.username;f.elements.password.value=c.password;})()", null);
                    pendingLogin = null;
                }
            }
        });
        String lastCursor = getPreferences(MODE_PRIVATE).getString("last_cursor_device", "");
        if (lastCursor.matches("/device/cgk_[A-Za-z0-9_-]{16,64}(/codex[.]html)?")) {
            boolean codex = lastCursor.endsWith("/codex.html");
            title.setText(codex ? "Codex" : "Cursor"); history.setVisibility(View.GONE);
            if (state == null || web.restoreState(state) == null) web.loadUrl(ORIGIN + lastCursor + (codex ? "" : "/"));
        } else if (!reading.openLast() && (state == null || web.restoreState(state) == null)) openManagement();
    }

    @Override public void onUserInteraction() {
        super.onUserInteraction();
        if (downloads != null) downloads.userInput();
    }

    private void openManagement() {
        downloads.cancel();
        reading.close();
        web.loadUrl(ORIGIN + "/gateway/devices");
    }

    private void saveLastCursor(String device) {
        getPreferences(MODE_PRIVATE).edit().putString("last_cursor_device", device).apply();
    }

    private void clearLastCursor() {
        getPreferences(MODE_PRIVATE).edit().remove("last_cursor_device").apply();
    }

    private int dp(int value) { return (int) (value * getResources().getDisplayMetrics().density + .5f); }
    private void showMenu(View anchor) {
        PopupMenu menu = new PopupMenu(this, anchor);
        menu.getMenu().add(0, 4, 0, "检查更新（" + BuildConfig.VERSION_NAME + "）");
        menu.getMenu().add(0, 1, 1, "刷新页面");
        menu.getMenu().add(0, 2, 1, "退出并切换账号");
        menu.getMenu().add(0, 3, 2, "清除保存的账号密码");
        menu.setOnMenuItemClickListener(item -> {
            if (item.getItemId() == 4) updater.check(true);
            if (item.getItemId() == 1) reading.refresh();
            if (item.getItemId() == 2) new AlertDialog.Builder(this).setMessage("退出当前账号并清除本机保存的密码？")
                .setNegativeButton("取消", null).setPositiveButton("退出", (d, w) -> {
                    reading.clearAccount();
                    clearLastCursor();
                    vault.clear(); pendingLogin = null; switchingAccount = true;
                    openManagement();
                }).show();
            if (item.getItemId() == 3) { vault.clear(); Toast.makeText(this, "已清除保存的账号密码", Toast.LENGTH_SHORT).show(); }
            return true;
        });
        menu.show();
    }
    @Override public void onBackPressed() {
        if (reading.backFromArtifact()) return;
        if (reading.pending()) { openManagement(); return; }
        if (backPending) return;
        final String current = web.getUrl();
        if (current == null || !trusted(Uri.parse(current))) return;
        backPending = true;
        web.evaluateJavascript(backHelper, result -> {
            backPending = false;
            // A navigation may have completed while JavaScript was running.
            if (!java.util.Objects.equals(current, web.getUrl())) return;
            // On a script error or missing callback result, keep the page intact.
            if ("\"none\"".equals(result)) fallbackBack(current);
        });
    }

    private void fallbackBack(String current) {
        android.webkit.WebBackForwardList history = web.copyBackForwardList();
        int previousIndex = history.getCurrentIndex() - 1;
        if (previousIndex >= 0) {
            String previous = history.getItemAtIndex(previousIndex).getUrl();
            Uri now = current == null ? null : Uri.parse(current);
            Uri before = previous == null ? null : Uri.parse(previous);
            // A device session must never fall back into the gateway management page.
            // It can still navigate among pages belonging to the same device.
            String device = now == null ? null : devicePrefix(now.getPath());
            if (device == null || (before != null && trusted(before) && device.equals(devicePrefix(before.getPath())))) {
                web.goBack();
                return;
            }
        }
        // No safe previous page: keep the current screen in the foreground.
    }

    private static String devicePrefix(String path) {
        if (path == null) return null;
        String[] parts = path.split("/");
        return parts.length >= 3 && "device".equals(parts[1]) && !parts[2].isEmpty()
            ? "/device/" + parts[2] : null;
    }
    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == AttachmentDownloads.CREATE_DOCUMENT) {
            downloads.result(resultCode, data);
            return;
        }
        if (requestCode != FILE_CHOOSER_REQUEST) {
            super.onActivityResult(requestCode, resultCode, data);
            return;
        }
        ValueCallback<Uri[]> callback = pendingFileChooser;
        pendingFileChooser = null;
        if (callback == null) return;
        Uri[] results = null;
        if (resultCode == RESULT_OK && data != null) {
            ClipData clip = data.getClipData();
            if (clip != null && clip.getItemCount() > 0) {
                java.util.ArrayList<Uri> uris = new java.util.ArrayList<>();
                for (int i = 0; i < clip.getItemCount(); i++) {
                    Uri uri = clip.getItemAt(i).getUri();
                    if (uri != null) uris.add(uri);
                }
                if (!uris.isEmpty()) results = uris.toArray(new Uri[0]);
            } else if (data.getData() != null) {
                results = new Uri[] { data.getData() };
            }
        }
        callback.onReceiveValue(results);
    }

    @Override protected void onSaveInstanceState(Bundle state) { super.onSaveInstanceState(state); web.saveState(state); }
    @Override protected void onPause() {
        super.onPause();
        reading.paused();
        CookieManager.getInstance().flush();
        presence.stop();
        web.onPause();
    }
    @Override protected void onResume() {
        super.onResume();
        if (web != null) {
            web.onResume();
            if (!mainFrameFailed && !switchingAccount && AgentEntries.isList(web))
                presence.start(web, cursorDeviceHelper);
        }
        if (reading != null) reading.resumed();
        if (updater != null) updater.onResume();
    }
    @Override protected void onDestroy() {
        if (pendingFileChooser != null) {
            pendingFileChooser.onReceiveValue(null);
            pendingFileChooser = null;
        }
        downloads.cancel();
        if (updater != null) updater.close();
        presence.close();
        reading.destroy();
        web.destroy();
        super.onDestroy();
    }
}

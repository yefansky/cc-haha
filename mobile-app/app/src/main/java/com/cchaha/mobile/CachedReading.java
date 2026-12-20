package com.cchaha.mobile;

import android.app.AlertDialog;
import android.net.Uri;
import android.graphics.Color;
import android.graphics.Typeface;
import android.text.TextUtils;
import android.view.ViewGroup;
import android.widget.LinearLayout;
import android.view.Gravity;
import android.view.View;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.ArrayAdapter;
import android.widget.FrameLayout;
import android.widget.TextView;
import android.widget.Toast;
import androidx.webkit.WebViewAssetLoader;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** The local reader covers the existing live WebView until it has restored its reading position. */
final class CachedReading {
    private static final String READER_ORIGIN = "https://appassets.androidplatform.net";
    private static final String READER_PAGE = READER_ORIGIN + "/assets/reading.html";
    private static final String RESUME = "cc-haha-resume";
    private static final int RETRY_MS = 12_000;
    private static final int HANDOFF_TIMEOUT_MS = 30_000;

    private final MainActivity activity;
    private final WebView live;
    private final FrameLayout frame;
    private final String origin;
    private final ReadingCache cache;
    private final boolean enabled;
    private FrameLayout overlay;
    private TextView statusView;
    private WebView reader;
    private ReadingCache.Entry pending;
    private JSONObject content, position, restoringPosition, artifact;
    private boolean artifactOpen, synchronizedSession;
    private boolean readerReady, locked;
    private int readingGeneration;
    private String liveAttempt;
    private String viewedDevice = "", viewedSession = "";
    private ArrayAdapter<String> historyLabels;
    private List<ReadingCache.Entry> historyRows = Collections.emptyList();
    private int historyRequest;
    private final Runnable retry = () -> {
        setStatus("暂未同步 · 仍可查看缓存 · 点此重试");
        connect();
    };
    private final Runnable handoffFallback = () -> {
        if (pending == null || synchronizedSession) return;
        // A lost ready/restored event must never leave the old cache covering
        // the live page forever. The live H5 connection owns the next refresh.
        setStatus("实时同步未完成 · 已切回实时会话");
        close();
    };

    CachedReading(MainActivity activity, WebView live, FrameLayout frame, String origin) {
        this.activity = activity;
        this.live = live;
        this.frame = frame;
        this.origin = origin;
        cache = new ReadingCache(activity);
        locked = cache.isLoginRequired();
        enabled = WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER);
        if (enabled) {
            WebViewCompat.WebMessageListener receive = (view, message, source, mainFrame, reply) -> {
                if (!mainFrame || !MainActivity.trusted(source) || view.getUrl() == null) return;
                Uri page = Uri.parse(view.getUrl());
                String data = message.getData();
                if (data == null || data.length() > ReadingCache.MAX_PAYLOAD || !MainActivity.trusted(page)) return;
                try { receiveLive(page, new JSONObject(data)); }
                catch (JSONException ignored) { /* Ignore malformed messages from the page. */ }
            };
            WebViewCompat.addWebMessageListener(live, "ccHahaReading", Collections.singleton(origin), receive);
            WebViewCompat.addWebMessageListener(live, "ccHahaReadingVisual", Collections.singleton(origin), receive);
        }
    }

    boolean openLast() {
        if (!enabled || locked) return false;
        for (ReadingCache.Entry entry : cache.entries()) {
            if (open(entry)) return true;
        }
        return false;
    }

    void showHistory() {
        List<ReadingCache.Entry> items = enabled && !locked ? cache.entries() : Collections.emptyList();
        if (items.isEmpty()) {
            new AlertDialog.Builder(activity).setTitle("会话缓存")
                .setMessage(locked ? "登录后可查看本机的会话缓存。" : "在手机 App 打开会话后，会在这里保留最近 50 条。")
                .setPositiveButton("知道了", null).show();
            return;
        }
        historyLabels = new ArrayAdapter<String>(activity, android.R.layout.simple_list_item_1) {
            @Override public View getView(int position, View convertView, ViewGroup parent) {
                LinearLayout row = new LinearLayout(activity);
                row.setOrientation(LinearLayout.VERTICAL);
                row.setPadding(dp(18), dp(13), dp(18), dp(13));
                row.setMinimumHeight(dp(76));
                android.util.TypedValue selectable = new android.util.TypedValue();
                activity.getTheme().resolveAttribute(android.R.attr.selectableItemBackground, selectable, true);
                row.setBackgroundResource(selectable.resourceId);
                ReadingCache.Entry entry = historyRows.get(position);
                TextView title = new TextView(activity);
                title.setText(entry.title);
                title.setTextSize(16);
                title.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
                title.setTextColor(Color.rgb(45, 43, 40));
                title.setMaxLines(2);
                title.setEllipsize(TextUtils.TruncateAt.END);
                row.addView(title);
                TextView machine = new TextView(activity);
                machine.setText(cache.machine(entry.device));
                machine.setTextSize(13);
                machine.setTextColor(Color.rgb(105, 101, 95));
                machine.setMaxLines(1);
                machine.setEllipsize(TextUtils.TruncateAt.END);
                LinearLayout.LayoutParams meta = new LinearLayout.LayoutParams(-1, -2);
                meta.topMargin = dp(5);
                row.addView(machine, meta);
                return row;
            }
        };
        showHistoryRows(items);
        AlertDialog dialog = new AlertDialog.Builder(activity).setTitle("会话缓存").setAdapter(historyLabels, (view, index) -> {
            if (!open(historyRows.get(index))) toast("这条缓存暂时无法读取，请从原工作机进入。");
        }).setNegativeButton("关闭", null).create();
        dialog.setOnDismissListener(view -> {
            historyLabels = null;
            historyRows = Collections.emptyList();
            historyRequest++;
        });
        dialog.show();
        android.widget.ListView list = dialog.getListView();
        list.setDivider(new android.graphics.drawable.ColorDrawable(Color.rgb(235, 231, 225)));
        list.setDividerHeight(dp(1));
        list.setPadding(dp(6), 0, dp(6), 0);
        refreshHistoryTitles();
    }

    private int dp(int value) {
        return Math.round(value * activity.getResources().getDisplayMetrics().density);
    }

    private void showHistoryRows(List<ReadingCache.Entry> items) {
        if (historyLabels == null) return;
        historyRows = items;
        historyLabels.setNotifyOnChange(false);
        historyLabels.clear();
        for (ReadingCache.Entry item : items) historyLabels.add(item.title + "\n" + cache.machine(item.device));
        historyLabels.notifyDataSetChanged();
    }

    private void refreshHistoryTitles() {
        if (historyLabels == null || locked || live.getUrl() == null || !MainActivity.trusted(Uri.parse(live.getUrl()))) return;
        Map<String, List<String>> devices = new LinkedHashMap<>();
        for (ReadingCache.Entry entry : historyRows) {
            devices.computeIfAbsent(entry.device, key -> new ArrayList<>()).add(entry.session);
        }
        int request = ++historyRequest;
        for (Map.Entry<String, List<String>> device : devices.entrySet()) {
            String url = "/device/" + device.getKey() + "/api/sessions/reading-titles?ids=" + Uri.encode(String.join(",", device.getValue()));
            live.evaluateJavascript("fetch(" + JSONObject.quote(url) + ",{cache:'no-store',redirect:'error'})"
                + ".then(r=>r.ok?r.json():null).then(data=>{if(data?.titles)window.ccHahaReadingVisual?.postMessage(JSON.stringify({"
                + "type:'history-title-results',request:" + request + ",device:" + JSONObject.quote(device.getKey())
                + ",titles:data.titles}));}).catch(()=>{})", null);
        }
    }

    private void applyHistoryTitles(String device, JSONObject titles) {
        if (cache.updateTitles(device, titles) && historyLabels != null) showHistoryRows(cache.entries());
    }

    private void markViewed(String device, String session) {
        if (viewedDevice.equals(device) && viewedSession.equals(session)) return;
        viewedDevice = device;
        viewedSession = session;
        cache.markViewed(device, session);
    }

    private boolean open(ReadingCache.Entry entry) {
        JSONObject snapshot = cache.read(entry);
        if (snapshot == null || (snapshot.optJSONObject("view") == null && snapshot.optJSONArray("rows") == null)) return false;
        markViewed(entry.device, entry.session);
        pending = entry;
        liveAttempt = null;
        readingGeneration++;
        content = snapshot;
        position = entry.position;
        restoringPosition = null;
        synchronizedSession = false;
        artifact = cache.artifact(entry);
        artifactOpen = false; // Always start from the conversation, even after viewing a preview.
        ensureReader();
        // Keep the live view laid out under the opaque reader so it can paint before handoff.
        live.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        overlay.setVisibility(View.VISIBLE);
        if (readerReady) render();
        connect();
        live.removeCallbacks(handoffFallback);
        live.postDelayed(handoffFallback, HANDOFF_TIMEOUT_MS);
        return true;
    }

    private void ensureReader() {
        if (reader != null) return;
        overlay = new FrameLayout(activity);
        overlay.setBackgroundColor(0xfffff8ec);
        statusView = new TextView(activity);
        float density = activity.getResources().getDisplayMetrics().density;
        int space = Math.round(8 * density);
        statusView.setPadding(space, space / 2, space, space / 2);
        statusView.setTextSize(12);
        statusView.setTextColor(0xff60452f);
        statusView.setBackgroundColor(0xfff3e8d7);
        statusView.setOnClickListener(view -> {
            restoringPosition = null;
            connect();
        });
        reader = new WebView(activity);
        reader.getSettings().setJavaScriptEnabled(true);
        reader.getSettings().setAllowFileAccess(false);
        reader.getSettings().setAllowContentAccess(false);
        reader.getSettings().setBlockNetworkLoads(true);
        overlay.addView(reader, new FrameLayout.LayoutParams(-1, -1));
        FrameLayout.LayoutParams statusParams = new FrameLayout.LayoutParams(-2, -2, Gravity.BOTTOM | Gravity.END);
        statusParams.setMargins(space, space, space, space);
        overlay.addView(statusView, statusParams);
        frame.addView(overlay, new FrameLayout.LayoutParams(-1, -1));

        WebViewAssetLoader assets = new WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(activity)).build();
        reader.setWebViewClient(new WebViewClient() {
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return assets.shouldInterceptRequest(request.getUrl());
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) { return true; }
            @Override public void onPageFinished(WebView view, String url) {
                if (!READER_PAGE.equals(url)) return;
                readerReady = true;
                if (pending != null) {
                    render();
                    if (restoringPosition != null) restore();
                }
            }
        });
        WebViewCompat.addWebMessageListener(reader, "ccHahaOffline", Collections.singleton(READER_ORIGIN),
            (view, message, source, mainFrame, reply) -> {
                if (!mainFrame || pending == null || !READER_ORIGIN.equals(source.toString())) return;
                try {
                    String data = message.getData();
                    if (data == null || data.length() > 5000) return;
                    JSONObject event = new JSONObject(data);
                    if (event.optInt("generation", -1) != readingGeneration) return;
                    switch (event.optString("type")) {
                        case "activity-unavailable":
                            toast("活动内容没有保存在此缓存中。连接工作机后可查看。");
                            break;
                        case "link":
                            toast("此链接或产物没有可用的本地副本。同步会话后可在原页面打开。");
                            break;
                        case "position":
                            if (event.optJSONObject("position") != null) {
                                position = event.getJSONObject("position");
                                cache.savePosition(pending.device, pending.session, position);
                            }
                            break;
                        case "artifact-open":
                            showArtifact(event.optString("path"));
                            break;
                        case "artifact-close":
                            artifactOpen = false;
                            cache.setArtifactOpen(pending.device, pending.session, false);
                            if (synchronizedSession) finishHandoff();
                            break;
                        case "artifact-position":
                            cache.saveArtifactPosition(pending.device, pending.session, event.optString("path"),
                                event.optDouble("progress"));
                            break;
                        default: break;
                    }
                } catch (JSONException ignored) { /* The bundled reader may be closing. */ }
            });
        reader.loadUrl(READER_PAGE);
    }

    private void render() {
        try {
            JSONObject page = new JSONObject().put("title", pending.title)
                .put("machine", cache.machine(pending.device)).put("content", content)
                .put("position", position).put("generation", readingGeneration)
                .put("artifact", artifact).put("artifactOpen", artifactOpen)
                .put("previews", cache.artifactManifest(pending));
            reader.evaluateJavascript("showReading(" + JSONObject.quote(page.toString()) + ")", null);
        } catch (JSONException ignored) { /* The saved entry remains available. */ }
    }

    private void showArtifact(String path) {
        JSONObject next = cache.artifact(pending, path);
        if (next == null || next.optString("content").isEmpty()) {
            toast("此预览没有可用的本地副本。同步后可从原会话打开。");
            return;
        }
        artifactOpen = true;
        artifact = next;
        cache.openArtifact(pending.device, pending.session, path);
        reader.evaluateJavascript("showCachedArtifact(" + JSONObject.quote(next.toString()) + ")", null);
    }

    private void syncPreviews(ReadingCache.Entry entry) {
        JSONArray previews = cache.artifactManifest(entry);
        if (previews.length() == 0) return;
        try {
            JSONObject request = new JSONObject().put("sessionId", entry.session).put("items", previews);
            live.evaluateJavascript("window.dispatchEvent(new CustomEvent('cc-haha:sync-reading-previews',{detail:JSON.parse("
                + JSONObject.quote(request.toString()) + ")}))", null);
        } catch (JSONException ignored) { }
    }

    private void restoreArtifactPosition(String device, String session, String path) {
        JSONObject stored = cache.artifact(new ReadingCache.Entry(device, session, "", null), path);
        if (stored == null || stored.optDouble("progress", 0) <= 0) return;
        try {
            JSONObject value = new JSONObject().put("path", path).put("sessionId", session)
                .put("progress", stored.getDouble("progress"));
            live.evaluateJavascript("window.dispatchEvent(new CustomEvent('cc-haha:restore-preview-position',{detail:JSON.parse("
                + JSONObject.quote(value.toString()) + ")}))", null);
        } catch (JSONException ignored) { }
    }

    private void refreshArtifact(String device, String session, JSONObject value) {
        if (!cache.saveArtifact(device, session, value, false)) return;
        if (pending == null || !pending.matches(device, session) || !artifactOpen || artifact == null ||
            !artifact.optString("path").equals(value.optString("path"))) return;
        JSONObject next = cache.artifact(pending, value.optString("path"));
        if (next == null) return;
        artifact = next;
        reader.evaluateJavascript("refreshCachedArtifact(" + JSONObject.quote(next.toString()) + ")", null);
    }

    private void connect() {
        if (pending == null || synchronizedSession || restoringPosition != null) return;
        if (liveAttempt == null) setStatus("正在同步 · 缓存只读");
        restoringPosition = null;
        liveAttempt = Long.toString(android.os.SystemClock.elapsedRealtime());
        live.loadUrl(origin + "/device/" + pending.device + "/?app-resume=" + liveAttempt + "#" + RESUME + "=" + pending.session);
        scheduleRetry();
    }

    private void scheduleRetry() {
        live.removeCallbacks(retry);
        live.postDelayed(retry, RETRY_MS * 2L);
    }

    private boolean isPendingPage(String url) {
        if (pending == null || url == null) return false;
        Uri page = Uri.parse(url);
        String attempt = page.getQueryParameter("app-resume");
        return MainActivity.trusted(page) && pending.device.equals(device(page)) &&
            (attempt == null || attempt.equals(liveAttempt)) &&
            (RESUME + "=" + pending.session).equals(page.getFragment());
    }

    boolean pending() { return pending != null; }

    boolean backFromArtifact() {
        if (!artifactOpen || reader == null) return false;
        reader.evaluateJavascript("closeArtifact()", null);
        return true;
    }

    boolean failed(String url, int code) {
        if (pending == null || url == null) return false;
        Uri failed = Uri.parse(url);
        String attempt = failed.getQueryParameter("app-resume");
        if (!MainActivity.trusted(failed) || !pending.device.equals(device(failed)) ||
            (attempt != null && !attempt.equals(liveAttempt))) return false;
        if (code == 401) {
            setLocked(true);
            close();
            return false;
        }
        if (code == 404) {
            setStatus("工作机不可用 · 仍可查看缓存");
            live.removeCallbacks(retry);
        } else if (code == 503) {
            setStatus("工作机离线 · 仍可查看缓存 · 点此重试");
            scheduleRetry();
        } else {
            setStatus("连接未完成 · 仍可查看缓存 · 点此重试");
            scheduleRetry();
        }
        return true;
    }

    void finished(Uri page) {
        if ("/gateway/login".equals(page.getPath())) {
            setLocked(true);
            close();
        } else if (("/gateway/devices".equals(page.getPath()) || !device(page).isEmpty()) && locked) {
            setLocked(false);
        }
        if (device(page).isEmpty()) {
            viewedDevice = "";
            viewedSession = "";
        }
        refreshHistoryTitles();
    }

    // Called for the existing account actions before their forms leave the page.
    void clearAccount() {
        close();
        cache.clear();
        setLocked(true);
    }

    private void setLocked(boolean value) {
        locked = value;
        if (value) historyRequest++;
        cache.setLoginRequired(value);
    }

    void refresh() {
        if (pending != null) {
            restoringPosition = null;
            connect();
        } else live.reload();
    }

    void paused() {
        if (pending == null) {
            live.evaluateJavascript("window.dispatchEvent(new Event('cc-haha:save-reading-position'))", null);
        } else {
            live.removeCallbacks(retry);
            if (readerReady) reader.evaluateJavascript("saveReadingPosition()", null);
        }
    }

    void resumed() { if (pending != null && !synchronizedSession) scheduleRetry(); }

    void close() {
        live.removeCallbacks(retry);
        live.removeCallbacks(handoffFallback);
        pending = null;
        liveAttempt = null;
        content = null;
        position = null;
        artifact = null;
        artifactOpen = false;
        synchronizedSession = false;
        restoringPosition = null;
        if (overlay != null) overlay.setVisibility(View.GONE);
        live.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_AUTO);
    }

    void destroy() {
        close();
        if (reader != null) {
            overlay.removeView(reader);
            reader.destroy();
        }
    }

    private void receiveLive(Uri page, JSONObject event) {
        String type = event.optString("type");
        if ("history-title-results".equals(type)) {
            String machine = event.optString("device");
            if (!locked && historyLabels != null && event.optInt("request", -1) == historyRequest && ReadingCache.validDevice(machine)) {
                applyHistoryTitles(machine, event.optJSONObject("titles"));
            }
            return;
        }
        if ("machines".equals(type) && "/gateway/devices".equals(page.getPath()) && !locked) {
            JSONArray rows = event.optJSONArray("machines");
            if (rows == null) return;
            for (int i = 0; i < Math.min(rows.length(), 200); i++) {
                JSONObject row = rows.optJSONObject(i);
                if (row != null) cache.rememberMachine(row.optString("device"), row.optString("name"));
            }
            return;
        }
        String device = device(page), session = event.optString("sessionId");
        if (locked || device.isEmpty()) return;
        if ("history-titles".equals(type)) {
            if (device.equals(event.optString("device"))) applyHistoryTitles(device, event.optJSONObject("titles"));
            return;
        }
        if (!ReadingCache.validSession(session)) return;
        if (pending != null) {
            if (!isPendingPage(page.toString()) || !pending.matches(device, session)) return;
            switch (type) {
                case "status":
                    switch (event.optString("status")) {
                        case "deleted":
                            setStatus("会话已删除 · 仍可查看缓存");
                            live.removeCallbacks(retry);
                            break;
                        case "offline": failed(page.toString(), 503); break;
                        case "login":
                            setLocked(true);
                            close();
                            live.loadUrl(origin + "/gateway/login");
                            break;
                        default: failed(page.toString(), 0); break;
                    }
                    break;
                case "ready":
                    syncPreviews(pending);
                    restore();
                    break;
                case "artifact-refresh": refreshArtifact(device, session, event.optJSONObject("artifact")); break;
                case "restored":
                    if (restoringPosition == null) return;
                    synchronizedSession = true;
                    live.removeCallbacks(retry);
                    if (artifactOpen) {
                        setStatus("会话已同步 · 返回会话后可继续输入");
                        live.evaluateJavascript("window.dispatchEvent(new CustomEvent('cc-haha:save-reading-position',{detail:true}))", null);
                    } else {
                        finishHandoff();
                    }
                    break;
                case "snapshot":
                    if (synchronizedSession) cache.save(device, session, event);
                    break;
                default: break; // Unsynced background content cannot overwrite the visible cache.
            }
        } else {
            switch (type) {
                case "viewed": markViewed(device, session); break;
                case "snapshot":
                    cache.save(device, session, event);
                    markViewed(device, session);
                    break;
                case "position":
                    if (event.optJSONObject("position") != null) cache.savePosition(device, session, event.optJSONObject("position"));
                    break;
                case "artifact":
                    JSONObject value = event.optJSONObject("artifact");
                    cache.saveArtifact(device, session, value);
                    if (value != null && value.has("hash")) restoreArtifactPosition(device, session, value.optString("path"));
                    break;
                case "artifact-refresh": refreshArtifact(device, session, event.optJSONObject("artifact")); break;
                case "artifact-unavailable":
                    try { cache.saveArtifact(device, session, new JSONObject().put("path", event.optString("path"))); }
                    catch (JSONException ignored) { }
                    break;
                case "artifact-closed": cache.setArtifactOpen(device, session, false); break;
                case "artifact-position":
                    String path = event.optString("path");
                    if (path.isEmpty()) cache.saveArtifactPosition(device, session, event.optDouble("progress"));
                    else cache.saveArtifactPosition(device, session, path, event.optDouble("progress"));
                    break;
                default: break;
            }
        }
    }

    private void finishHandoff() {
        int generation = readingGeneration;
        live.postVisualStateCallback(generation, new WebView.VisualStateCallback() {
            @Override public void onComplete(long requestId) {
                if (pending == null || artifactOpen || requestId != readingGeneration ||
                    !isPendingPage(live.getUrl())) return;
                reader.evaluateJavascript("readingPositionForRestore()", now -> {
                    if (pending == null || artifactOpen || requestId != readingGeneration ||
                        !isPendingPage(live.getUrl())) return;
                    if ("null".equals(now) || (now != null && now.startsWith("{") &&
                        !now.equals(restoringPosition.toString()))) {
                        synchronizedSession = false;
                        restore();
                        return;
                    }
                    close();
                    live.evaluateJavascript("history.replaceState(history.state,'',location.pathname);"
                        + "window.dispatchEvent(new CustomEvent('cc-haha:save-reading-position',{detail:true}))", null);
                });
            }
        });
    }

    private void restore() {
        if (!readerReady) {
            // The asset load callback will restore after its first render.
            restoringPosition = position;
            return;
        }
        int generation = readingGeneration;
        restoringPosition = position;
        live.removeCallbacks(retry);
        reader.evaluateJavascript("readingPositionForRestore()", result -> {
            if (pending == null || generation != readingGeneration || !isPendingPage(live.getUrl())) return;
            if ("null".equals(result)) {
                live.postDelayed(() -> {
                    if (pending != null && generation == readingGeneration) restore();
                }, 220);
                return;
            }
            JSONObject placement = position;
            try {
                if (result != null && result.startsWith("{")) placement = new JSONObject(result);
            } catch (JSONException ignored) { /* Use the last reported reading position. */ }
            restoringPosition = placement;
            live.evaluateJavascript("window.dispatchEvent(new CustomEvent('cc-haha:restore-reading-position',"
                + "{detail:JSON.parse(" + JSONObject.quote(placement.toString()) + ")}))", null);
        });
    }

    private static String device(Uri page) {
        List<String> segments = page.getPathSegments();
        if (segments.size() != 2 || !"device".equals(segments.get(0))) return "";
        String id = segments.get(1);
        return ReadingCache.validDevice(id) ? id : "";
    }

    private void setStatus(String status) { if (statusView != null) statusView.setText(status); }
    private void toast(String message) { Toast.makeText(activity, message, Toast.LENGTH_LONG).show(); }
}

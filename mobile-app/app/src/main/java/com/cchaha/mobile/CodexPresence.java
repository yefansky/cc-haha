package com.cchaha.mobile;

import android.os.Handler;
import android.os.Looper;
import android.webkit.CookieManager;
import android.webkit.WebView;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONObject;

/** Read only fixed per-device status URLs. Never expose cookies to page scripts. */
final class CodexPresence {
    private static final String ORIGIN = BuildConfig.GATEWAY_ORIGIN;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private volatile int generation;

    static boolean isList(WebView view) {
        return (ORIGIN + "/gateway/devices").equals(view.getUrl());
    }

    void stop() {
        generation++;
        main.removeCallbacksAndMessages(null);
    }

    void close() {
        stop();
        worker.shutdownNow();
    }

    void start(WebView view, String helper) {
        stop();
        int ticket = generation;
        if (!isList(view)) return;
        view.evaluateJavascript(helper, result -> {
            if (ticket != generation || !isList(view)) return;
            try {
                JSONArray ids = new JSONArray(result);
                if (ids.length() > 0) poll(view, ticket, ids);
            } catch (Exception ignored) { /* Older gateway or no device list. */ }
        });
    }

    private void poll(WebView view, int ticket, JSONArray ids) {
        if (ticket != generation || !isList(view)) return;
        String cookie = CookieManager.getInstance().getCookie(ORIGIN + "/gateway/devices");
        if (cookie == null || cookie.isEmpty()) return;
        worker.execute(() -> {
            for (int i = 0; i < ids.length() && ticket == generation; i++) {
                String id = ids.optString(i);
                if (!id.matches("cgk_[A-Za-z0-9_-]{16,64}")) continue;
                int count = read(id, cookie);
                main.post(() -> {
                    if (ticket == generation && isList(view))
                        view.evaluateJavascript("window.showCodexStatus && window.showCodexStatus('"
                                + id + "'," + count + ")", null);
                });
            }
            if (ticket == generation) main.postDelayed(() -> poll(view, ticket, ids), 15000);
        });
    }

    private static int read(String id, String cookie) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(ORIGIN + "/device/" + id + "/api/codex/status").openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setUseCaches(false);
            conn.setConnectTimeout(3000);
            conn.setReadTimeout(4000);
            conn.setRequestProperty("Cookie", cookie);
            conn.setRequestProperty("X-Cursor-H5", "1");
            conn.setRequestProperty("Accept", "application/json");
            if (conn.getResponseCode() != 200 || conn.getContentType() == null
                    || !conn.getContentType().startsWith("application/json")) return 0;
            try (InputStream in = conn.getInputStream()) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buf = new byte[512];
                int n;
                while ((n = in.read(buf)) != -1) {
                    if (out.size() + n > 1024) return 0;
                    out.write(buf, 0, n);
                }
                JSONObject info = new JSONObject(out.toString("UTF-8"));
                return "online".equals(info.optString("state")) ? info.optInt("windows", 0) : 0;
            }
        } catch (Exception unavailable) {
            return 0;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }
}

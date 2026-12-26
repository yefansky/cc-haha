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
final class AgentEntries {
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
                JSONArray entries = read(id, cookie, false);
                main.post(() -> {
                    if (ticket == generation && isList(view))
                        view.evaluateJavascript("window.showAgentEntries && window.showAgentEntries('"
                                + id + "'," + entries + ")", null);
                });
            }
            if (ticket == generation) main.postDelayed(() -> poll(view, ticket, ids), 15000);
        });
    }

    private static JSONArray read(String id, String cookie, boolean legacy) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(ORIGIN + "/device/" + id + (legacy ? "/api/identity" : "/api/agents")).openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setUseCaches(false);
            conn.setConnectTimeout(3000);
            conn.setReadTimeout(4000);
            conn.setRequestProperty("Cookie", cookie);
            conn.setRequestProperty("X-Cursor-H5", "1");
            conn.setRequestProperty("Accept", "application/json");
            if (!legacy && conn.getResponseCode() == 404) {
                conn.disconnect();
                return read(id, cookie, true);
            }
            if (conn.getResponseCode() != 200 || conn.getContentType() == null
                    || !conn.getContentType().startsWith("application/json")) return null;
            try (InputStream in = conn.getInputStream()) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buf = new byte[512];
                int n;
                while ((n = in.read(buf)) != -1) {
                    if (out.size() + n > 4096) return null;
                    out.write(buf, 0, n);
                }
                JSONObject info = new JSONObject(out.toString("UTF-8"));
                if (legacy && "cursor-h5".equals(info.optString("product")))
                    return new JSONArray().put(new JSONObject().put("id", "cursor").put("name", "Cursor"));
                if (!"code-agent-bridge".equals(info.optString("product"))) return null;
                JSONArray tools = info.getJSONArray("agents");
                JSONArray safe = new JSONArray();
                for (int i = 0; i < tools.length(); i++) {
                    JSONObject tool = tools.getJSONObject(i);
                    String key = tool.getString("id"), name = tool.getString("name");
                    if (key.matches("[a-z][a-z0-9-]{0,31}") && name.matches("[a-zA-Z0-9 ._-]{1,40}"))
                        safe.put(new JSONObject().put("id", key).put("name", name));
                }
                return safe;
            }
        } catch (Exception unavailable) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }
}

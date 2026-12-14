package com.cchaha.mobile;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Intent;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebView;
import androidx.test.platform.app.InstrumentationRegistry;
import junit.framework.TestCase;
import java.io.OutputStream;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/** Exercises Android's actual BACK key and a real WebView with an isolated HTTP fixture. */
public class MobileBackTest extends TestCase {
    private Instrumentation instrumentation;
    private Activity activity;
    private WebView web;
    private ServerSocket server;

    @Override protected void setUp() throws Exception {
        super.setUp();
        assertEquals("http://127.0.0.1:18765", BuildConfig.GATEWAY_ORIGIN);
        instrumentation = InstrumentationRegistry.getInstrumentation();
        // This fixture starts from management even if the isolated test app has been used before.
        new ReadingCache(instrumentation.getTargetContext()).clear();
        server = new ServerSocket(18765);
        final ServerSocket listenerSocket = server;
        Thread listener = new Thread(() -> {
            while (!listenerSocket.isClosed()) {
                try {
                    Socket client = listenerSocket.accept();
                    Thread worker = new Thread(() -> serve(client));
                    worker.setDaemon(true);
                    worker.start();
                } catch (Exception error) {
                    if (!listenerSocket.isClosed()) android.util.Log.e("MobileBackTest", "fixture listener", error);
                }
            }
        });
        listener.setDaemon(true); listener.start();
        Intent intent = new Intent(instrumentation.getTargetContext(), MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        activity = instrumentation.startActivitySync(intent);
        AtomicReference<WebView> found = new AtomicReference<>();
        instrumentation.runOnMainSync(() -> found.set(findWebView(activity.findViewById(android.R.id.content))));
        web = found.get(); assertNotNull(web);
        waitFor("location.pathname", "\"/gateway/devices\"");
    }

    private void serve(Socket socket) {
        try (Socket client = socket) {
            client.setSoTimeout(3000);
            java.io.BufferedReader in = new java.io.BufferedReader(new java.io.InputStreamReader(client.getInputStream(), StandardCharsets.US_ASCII));
            String line = in.readLine();
            if (line == null) return;
            while ((line = in.readLine()) != null && !line.isEmpty()) { }
            String body = "<!doctype html><meta name=viewport content='width=device-width'><div id=status>ready</div>"
                + "<script>window.overlay=location.pathname.endsWith('/detail');window.ccHahaHandleBack=function(){"
                + "if(!window.overlay)return false;window.overlay=false;document.getElementById('status').textContent='closed';return true;}</script>";
            byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
            OutputStream out = client.getOutputStream();
            out.write(("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: " + bytes.length + "\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
            out.write(bytes); out.flush();
        } catch (Exception ignored) { /* Browser may abandon speculative connections. */ }
    }

    private WebView findWebView(View view) {
        if (view instanceof WebView) return (WebView) view;
        if (view instanceof ViewGroup) for (int i = 0; i < ((ViewGroup) view).getChildCount(); i++) {
            WebView found = findWebView(((ViewGroup) view).getChildAt(i));
            if (found != null) return found;
        }
        return null;
    }

    private String js(String script) throws Exception {
        CountDownLatch done = new CountDownLatch(1);
        AtomicReference<String> result = new AtomicReference<>();
        instrumentation.runOnMainSync(() -> web.evaluateJavascript(script, value -> { result.set(value); done.countDown(); }));
        assertTrue("JavaScript callback timed out", done.await(5, TimeUnit.SECONDS));
        return result.get();
    }

    private void waitFor(String expression, String expected) throws Exception {
        long end = System.currentTimeMillis() + 10000;
        String actual = null;
        do { actual = js(expression); if (expected.equals(actual)) return; Thread.sleep(100); } while (System.currentTimeMillis() < end);
        assertEquals("url=" + js("location.href"), expected, actual);
    }

    private void load(String path) throws Exception {
        instrumentation.runOnMainSync(() -> web.loadUrl(BuildConfig.GATEWAY_ORIGIN + path));
        waitFor("location.pathname", "\"" + path + "\"");
        waitFor("document.readyState", "\"complete\"");
        waitFor("!!document.getElementById('status')", "true");
    }

    public void testBackClosesLayerThenSameDeviceHistoryWithoutReturningToManagement() throws Exception {
        load("/device/alpha/");
        load("/device/alpha/detail");
        pressSystemBack();
        waitFor("document.getElementById('status').textContent", "\"closed\"");
        assertEquals("\"/device/alpha/detail\"", js("location.pathname"));
        js("window.ccHahaHandleBack=()=>{throw new Error('fixture');}");
        instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_BACK);
        Thread.sleep(300);
        assertEquals("\"/device/alpha/detail\"", js("location.pathname"));
        js("delete window.ccHahaHandleBack");
        instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_BACK);
        waitFor("location.pathname", "\"/device/alpha/\"");
        instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_BACK);
        Thread.sleep(500);
        assertEquals("\"/device/alpha/\"", js("location.pathname"));
    }

    private void pressSystemBack() throws Exception {
        int mode = android.provider.Settings.Secure.getInt(activity.getContentResolver(), "navigation_mode", 0);
        if (mode == 2) {
            android.util.DisplayMetrics metrics = activity.getResources().getDisplayMetrics();
            int center = metrics.heightPixels / 2;
            instrumentation.getUiAutomation().executeShellCommand("input swipe " + (metrics.widthPixels - 2)
                + " " + center + " " + (metrics.widthPixels * 2 / 5) + " " + center + " 350").close();
        } else {
            instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_BACK);
        }
    }

    private void assertForeground() throws Exception {
        Thread.sleep(300);
        AtomicReference<Boolean> focused = new AtomicReference<>(false);
        instrumentation.runOnMainSync(() -> focused.set(activity.hasWindowFocus()));
        assertTrue("App was sent to the background", focused.get());
    }

    public void testLegacyMarkdownBackAndNoBackStayInForeground() throws Exception {
        load("/device/alpha/");
        js("(()=>{delete window.ccHahaHandleBack;document.getElementById('status').textContent='markdown';"
            + "const reader=document.createElement('div');reader.id='reader';reader.setAttribute('role','dialog');reader.setAttribute('aria-modal','true');"
            + "const header=document.createElement('header');header.dataset.testid='workbench-navigation';const button=document.createElement('button');"
            + "button.textContent='返回对话';button.onclick=()=>{document.getElementById('status').textContent='conversation';reader.remove()};"
            + "header.appendChild(button);reader.appendChild(header);document.body.appendChild(reader);return true})()");
        waitFor("document.getElementById('status').textContent", "\"markdown\"");
        pressSystemBack();
        waitFor("document.getElementById('status').textContent", "\"conversation\"");
        assertEquals("\"/device/alpha/\"", js("location.pathname"));
        assertForeground();
        // No page button and no safe device history: do not minimize the app.
        instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_BACK);
        assertForeground();
        assertEquals("\"conversation\"", js("document.getElementById('status').textContent"));
    }

    public void testLegacyBackDoesNotClickThroughAnotherDialog() throws Exception {
        load("/device/alpha/");
        js("(()=>{delete window.ccHahaHandleBack;document.getElementById('status').textContent='markdown';"
            + "const reader=document.createElement('div');reader.setAttribute('role','dialog');reader.setAttribute('aria-modal','true');"
            + "const header=document.createElement('header');header.dataset.testid='workbench-navigation';const button=document.createElement('button');"
            + "button.textContent='返回对话';button.onclick=()=>{document.getElementById('status').textContent='wrong'};header.appendChild(button);reader.appendChild(header);document.body.appendChild(reader);"
            + "const top=document.createElement('div');top.id='top';top.setAttribute('role','dialog');top.setAttribute('aria-modal','false');top.textContent='当前对话框';document.body.appendChild(top);return true})()");
        waitFor("document.getElementById('status').textContent", "\"markdown\"");
        pressSystemBack();
        Thread.sleep(300);
        assertEquals("\"markdown\"", js("document.getElementById('status').textContent"));
        assertForeground();
        assertEquals("true", js("!!document.getElementById('top')"));
    }

    @Override protected void tearDown() throws Exception {
        if (activity != null) instrumentation.runOnMainSync(activity::finish);
        if (server != null) server.close();
        super.tearDown();
    }
}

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
import java.io.InputStream;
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
        server = new ServerSocket(18765);
        Thread listener = new Thread(() -> {
            while (!server.isClosed()) {
                try (Socket client = server.accept()) {
                    client.setSoTimeout(500);
                    InputStream in = client.getInputStream();
                    int requestByte;
                    while ((requestByte = in.read()) != -1 && requestByte != '\n') { }
                    if (requestByte == -1) continue;
                    String body = "<!doctype html><meta name=viewport content='width=device-width'><div id=status>ready</div>"
                        + "<script>window.overlay=location.pathname.endsWith('/detail');window.ccHahaHandleBack=function(){"
                        + "if(!window.overlay)return false;window.overlay=false;document.getElementById('status').textContent='closed';return true;}</script>";
                    byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                    OutputStream out = client.getOutputStream();
                    out.write(("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: " + bytes.length + "\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
                    out.write(bytes); out.flush();
                } catch (Exception error) { android.util.Log.e("MobileBackTest", "fixture", error); }
            }
        });
        listener.setDaemon(true); listener.start();
        instrumentation = InstrumentationRegistry.getInstrumentation();
        Intent intent = new Intent(instrumentation.getTargetContext(), MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        activity = instrumentation.startActivitySync(intent);
        AtomicReference<WebView> found = new AtomicReference<>();
        instrumentation.runOnMainSync(() -> found.set(findWebView(activity.findViewById(android.R.id.content))));
        web = found.get(); assertNotNull(web);
        waitFor("location.pathname", "\"/gateway/devices\"");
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
    }

    public void testBackClosesLayerThenSameDeviceHistoryWithoutReturningToManagement() throws Exception {
        load("/device/alpha/");
        load("/device/alpha/detail");
        instrumentation.getUiAutomation().executeShellCommand("input swipe 1078 960 430 960 350").close();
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

    @Override protected void tearDown() throws Exception {
        if (activity != null) instrumentation.runOnMainSync(activity::finish);
        if (server != null) server.close();
        super.tearDown();
    }
}

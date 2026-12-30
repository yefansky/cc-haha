package com.cchaha.mobile;

import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** One attachment from the current device. Never follow a redirect with the WebView cookie. */
final class AttachmentTransfer {
    private static final int PART = 2 * 1024 * 1024;
    private static final int SINGLE_LIMIT = 30 * 1024 * 1024;
    private static final Pattern PAGE = Pattern.compile("(/device/cgk_[a-zA-Z0-9_-]{16,64})/codex\\.html");
    private static final Pattern FILE = Pattern.compile(
        "api/codex/sessions/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/(files|images)/[0-9]{1,12}/[0-9]{1,12}");
    private static final Pattern RANGE = Pattern.compile("bytes ([0-9]{1,16})-([0-9]{1,16})/([0-9]{1,16})");
    private final String route;
    final String name;
    final String extension;
    private volatile boolean cancelled;
    private volatile HttpURLConnection active;

    interface Progress { void update(long written, long size); }

    static final class Refused extends IOException {
        final int status;
        Refused(int status) { this.status = status; }
    }

    AttachmentTransfer(String page, String path, String filename) {
        Matcher device = PAGE.matcher(page);
        Matcher file = FILE.matcher(path);
        if (!device.matches() || !file.matches() || filename.contains("/") || filename.contains("\\"))
            throw new IllegalArgumentException();
        route = device.group(1) + "/" + path;
        name = filename.replaceAll("[\\p{Cntrl}\\p{Cf}/\\\\:*?\"<>|]", "_").trim();
        int dot = name.lastIndexOf('.');
        if (dot < 1 || name.startsWith(".") || name.getBytes(StandardCharsets.UTF_8).length > 255)
            throw new IllegalArgumentException();
        extension = name.substring(dot+1).toLowerCase(Locale.ROOT);
        boolean image = extension.matches("png|jpe?g|webp|gif");
        if (!image && (file.group(1).equals("images") ||
                !extension.matches("html?|txt|md|csv|json|pdf|zip|docx|xlsx|pptx|mp4|webm|mp3|wav")))
            throw new IllegalArgumentException();
    }

    String url() { return BuildConfig.GATEWAY_ORIGIN + route; }

    void cancel() {
        cancelled = true;
        HttpURLConnection running = active;
        if (running != null) new Thread(() -> {
            try { running.disconnect(); }
            catch (RuntimeException ignored) { /* The worker may have just closed the connection. */ }
        }, "cancel-attachment").start();
    }

    boolean isCancelled() { return cancelled; }

    private void check() throws InterruptedIOException {
        if (cancelled) throw new InterruptedIOException();
    }

    private HttpURLConnection open(String cookie) throws IOException {
        check();
        HttpURLConnection connection = (HttpURLConnection) new URL(url()).openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setUseCaches(false);
        connection.setConnectTimeout(10000);
        connection.setReadTimeout(30000);
        connection.setRequestProperty("Cookie", cookie);
        connection.setRequestProperty("Accept-Encoding", "identity");
        connection.setRequestProperty("X-Cursor-H5", "1");
        active = connection;
        return connection;
    }

    private void release() {
        HttpURLConnection running = active;
        active = null;
        if (running != null) running.disconnect();
    }

    void writeTo(OutputStream out, String cookie, Progress progress) throws IOException {
        check();
        if (cookie == null || cookie.isEmpty()) throw new Refused(401);
        if ("mp4".equals(extension)) {
            video(out, cookie, progress);
            return;
        }
        try {
            HttpURLConnection conn = open(cookie);
            check();
            int code = conn.getResponseCode();
            if (code != 200) throw new Refused(code);
            String type = conn.getContentType();
            if (type == null || !(type.equals("application/octet-stream") || type.matches("image/(png|jpeg|webp|gif)")))
                throw new Refused(0);
            long expected = conn.getContentLengthLong(), written = 0;
            if (expected > SINGLE_LIMIT) throw new Refused(413);
            try (InputStream in = conn.getInputStream()) {
                byte[] buf = new byte[65536];
                for (int n; (n = in.read(buf)) != -1;) {
                    check();
                    written += n;
                    if (written > SINGLE_LIMIT) throw new Refused(413);
                    out.write(buf, 0, n);
                    if (written / PART != (written - n) / PART) progress.update(written, expected);
                }
                if (expected >= 0 && written != expected) throw new IOException();
            }
        } finally {
            release();
        }
    }

    private void video(OutputStream out, String cookie, Progress progress) throws IOException {
        byte[] buffer = new byte[PART];
        long offset = 0, size = -1;
        String version = null;
        while (offset != size) {
            int count;
            for (int attempt = 0; ; attempt++) {
                try {
                    HttpURLConnection conn = open(cookie);
                    conn.setRequestProperty("Range", "bytes=" + offset + "-" + (offset + PART - 1));
                    if (version != null) conn.setRequestProperty("If-Match", version);
                    check();
                    int status = conn.getResponseCode();
                    if (status >= 500 || status == 408) throw new IOException();
                    if (status != 206) throw new Refused(status);
                    String range = conn.getHeaderField("Content-Range");
                    String tag = conn.getHeaderField("ETag");
                    Matcher m = RANGE.matcher(range == null ? "" : range);
                    if (!"video/mp4".equals(conn.getContentType()) || !m.matches() ||
                            tag == null || !tag.matches("\"[a-f0-9]{64}\"") ||
                            Long.parseLong(m.group(1)) != offset) throw new Refused(0);
                    long end = Long.parseLong(m.group(2)), length = Long.parseLong(m.group(3));
                    if (end < offset || end >= length || end - offset >= PART) throw new Refused(0);
                    if (version != null && (!version.equals(tag) || length != size)) throw new Refused(412);
                    version = tag;
                    size = length;
                    count = (int)(end - offset + 1);
                    try (InputStream in = conn.getInputStream()) {
                        int received = 0;
                        while (received < count) {
                            check();
                            int n = in.read(buffer, received, count - received);
                            if (n < 0) throw new IOException();
                            received += n;
                        }
                        if (in.read() != -1) throw new Refused(0);
                    }
                    break;
                } catch (IOException failure) {
                    if (cancelled || failure instanceof Refused || attempt >= 2) throw failure;
                    try { Thread.sleep(500L * (attempt + 1)); }
                    catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                        throw new InterruptedIOException();
                    }
                } finally {
                    release();
                }
            }
            // A failed read never reaches the destination. A failed write must not be retried in place.
            check();
            out.write(buffer, 0, count);
            offset += count;
            progress.update(offset, size);
        }
    }
}

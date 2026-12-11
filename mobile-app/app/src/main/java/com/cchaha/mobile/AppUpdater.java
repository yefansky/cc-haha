package com.cchaha.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;
import androidx.core.content.FileProvider;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/** Updates only the Android release channel; never consumes the desktop 'latest' release. */
final class AppUpdater {
    static final String DOWNLOAD_PREFIX = "https://github.com/yefansky/cc-haha/releases/download/";
    static final long MAX_APK_BYTES = 100L * 1024 * 1024;
    private final Activity activity;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final AtomicBoolean busy = new AtomicBoolean();
    private final AtomicBoolean canceled = new AtomicBoolean();
    private AlertDialog progressDialog;
    private File pendingApk;
    private Update pendingUpdate;
    private boolean awaitingPermission;
    private volatile boolean closed;

    AppUpdater(Activity activity) { this.activity = activity; }

    static final class Update {
        final int code;
        final String version, url, sha256;
        final long size;
        final String metadata;
        Update(JSONObject json) throws Exception {
            metadata = json.toString();
            code = json.getInt("versionCode");
            version = json.getString("versionName");
            url = json.getString("apkUrl");
            sha256 = json.getString("sha256");
            size = json.getLong("size");
            if (code <= 0 || version.isEmpty() || version.length() > 64 || size <= 0 || size > MAX_APK_BYTES
                || !sha256.matches("[a-f0-9]{64}") || !BuildConfig.APPLICATION_ID.equals(json.getString("packageName"))
                || json.getInt("minSdk") > Build.VERSION.SDK_INT || !assetUrl(url, true))
                throw new IOException("更新信息不适用于此应用或设备");
        }
    }

    // Initial links must belong to this repository. Redirects may only use GitHub's download CDN.
    static boolean assetUrl(String value, boolean apk) {
        try {
            URL url = new URL(value);
            if (BuildConfig.DEBUG && BuildConfig.UPDATE_RELEASE_URL.startsWith("http://127.0.0.1:")
                && "http".equals(url.getProtocol()) && "127.0.0.1".equals(url.getHost()) && url.getPort() == 18766)
                return url.getUserInfo() == null && (!apk || url.getPath().endsWith(".apk"));
            String path = url.getPath();
            return "https".equals(url.getProtocol()) && "github.com".equals(url.getHost()) && url.getUserInfo() == null
                && (url.getPort() == -1 || url.getPort() == 443) && value.startsWith(DOWNLOAD_PREFIX)
                && !path.contains("..") && !path.contains("%")
                && (apk ? path.matches("/yefansky/cc-haha/releases/download/android-v[0-9.]+/cc-haha-android\\.apk")
                        : path.equals("/yefansky/cc-haha/releases/download/android-latest/android-update.json"));
        } catch (Exception ignored) { return false; }
    }

    private HttpURLConnection open(String address) throws Exception {
        for (int redirect = 0; redirect < 6; redirect++) {
            URL url = new URL(address);
            String host = url.getHost();
            boolean localTest = BuildConfig.DEBUG && BuildConfig.UPDATE_RELEASE_URL.startsWith("http://127.0.0.1:")
                && "127.0.0.1".equals(host) && url.getPort() == 18766 && "http".equals(url.getProtocol());
            if (!localTest && (!"https".equals(url.getProtocol()) || url.getUserInfo() != null || (url.getPort() != -1 && url.getPort() != 443)
                || !(host.equals("api.github.com") || host.equals("github.com")
                     || host.equals("release-assets.githubusercontent.com") || host.equals("objects.githubusercontent.com"))))
                throw new IOException("更新下载地址不受信任");
            HttpURLConnection connection = (HttpURLConnection) url.openConnection();
            connection.setConnectTimeout(15000); connection.setReadTimeout(30000);
            connection.setInstanceFollowRedirects(false);
            connection.setRequestProperty("User-Agent", "CcHahaAndroid/" + BuildConfig.VERSION_NAME);
            connection.setRequestProperty("Accept", host.equals("api.github.com") ? "application/vnd.github+json" : "application/octet-stream");
            int status = connection.getResponseCode();
            if (status >= 300 && status < 400) {
                String location = connection.getHeaderField("Location"); connection.disconnect();
                if (location == null) throw new IOException("更新下载重定向无效");
                address = new URL(url, location).toString(); continue;
            }
            if (status != 200) {
                connection.disconnect();
                if (status == 404) throw new IOException("安卓更新尚未发布，请稍后再试");
                if (status == 403 || status == 429) throw new IOException("检查过于频繁，请稍后重试");
                throw new IOException("更新服务暂不可用（" + status + "）");
            }
            return connection;
        }
        throw new IOException("更新下载重定向次数过多");
    }

    private JSONObject json(String url) throws Exception {
        HttpURLConnection connection = open(url);
        try (InputStream in = connection.getInputStream(); ByteArrayOutputStream bytes = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[4096]; int count;
            while ((count = in.read(buffer)) != -1) {
                if (bytes.size() + count > 512 * 1024) throw new IOException("更新信息过大");
                bytes.write(buffer, 0, count);
            }
            return new JSONObject(bytes.toString(StandardCharsets.UTF_8.name()));
        } finally { connection.disconnect(); }
    }

    void check(boolean manual) {
        if (closed) return;
        android.content.SharedPreferences prefs = activity.getSharedPreferences("app-updates", 0);
        long now = System.currentTimeMillis();
        if (!manual && now - prefs.getLong("lastAttempt", 0) < 24 * 60 * 60 * 1000L) return;
        if (!busy.compareAndSet(false, true)) { if (manual) toast("正在检查或下载更新…"); return; }
        prefs.edit().putLong("lastAttempt", now).apply();
        if (manual) toast("正在检查更新…");
        worker.execute(() -> {
            try {
                JSONObject release = json(BuildConfig.UPDATE_RELEASE_URL);
                if (release.optBoolean("draft") || release.optBoolean("prerelease")) throw new IOException("暂无正式安卓更新");
                JSONArray assets = release.getJSONArray("assets"); String manifest = null;
                for (int i = 0; i < assets.length(); i++) {
                    JSONObject asset = assets.getJSONObject(i);
                    if ("android-update.json".equals(asset.optString("name"))) manifest = asset.getString("browser_download_url");
                }
                if (manifest == null || !assetUrl(manifest, false)) throw new IOException("安卓更新信息暂不可用");
                Update update = new Update(json(manifest));
                ui(() -> {
                    if (update.code <= BuildConfig.VERSION_CODE) {
                        if (manual) new AlertDialog.Builder(activity).setTitle("已是最新版本")
                            .setMessage("当前版本 " + BuildConfig.VERSION_NAME).setPositiveButton("确定", null).show();
                    } else new AlertDialog.Builder(activity).setTitle("发现新版本 " + update.version)
                        .setMessage("当前版本 " + BuildConfig.VERSION_NAME + "\n下载后将打开系统安装界面，覆盖升级并保留登录数据。")
                        .setNegativeButton("稍后", null).setPositiveButton("下载安装", (d, w) -> download(update)).show();
                });
            } catch (Exception error) { if (manual) ui(() -> failure("检查更新失败", error)); }
            finally { busy.set(false); }
        });
    }

    private void download(Update update) {
        if (!busy.compareAndSet(false, true)) return;
        canceled.set(false);
        LinearLayout content = new LinearLayout(activity); content.setOrientation(LinearLayout.VERTICAL); content.setPadding(40, 20, 40, 20);
        TextView status = new TextView(activity); status.setText("准备下载…"); content.addView(status);
        ProgressBar progress = new ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal); content.addView(progress);
        progressDialog = new AlertDialog.Builder(activity).setTitle("下载更新 " + update.version).setView(content)
            .setNegativeButton("取消", (d, w) -> canceled.set(true)).setOnCancelListener(d -> canceled.set(true)).create();
        progressDialog.show();
        worker.execute(() -> {
            File directory = new File(activity.getCacheDir(), "updates");
            File part = new File(directory, "download.apk"), apk = new File(directory, "update.apk");
            try {
                if (!directory.isDirectory() && !directory.mkdirs()) throw new IOException("无法创建更新目录");
                HttpURLConnection connection = open(update.url);
                try (InputStream in = connection.getInputStream(); FileOutputStream out = new FileOutputStream(part)) {
                    byte[] buffer = new byte[32768]; int count, last = -1; long total = 0;
                    while ((count = in.read(buffer)) != -1) {
                        if (canceled.get() || closed) throw new IOException("下载已取消");
                        total += count;
                        if (total > update.size || total > MAX_APK_BYTES) throw new IOException("安装包大小不正确");
                        out.write(buffer, 0, count);
                        int percent = (int) (total * 100 / update.size);
                        if (percent != last) { last = percent; ui(() -> { progress.setProgress(percent); status.setText(percent + "%"); }); }
                    }
                } finally { connection.disconnect(); }
                if (canceled.get() || closed) throw new IOException("下载已取消");
                if (part.length() != update.size || !digest(part).equals(update.sha256)) throw new IOException("安装包校验失败，请重新下载");
                validateApk(part, update);
                if (apk.exists() && !apk.delete()) throw new IOException("无法替换旧安装包");
                if (!part.renameTo(apk)) throw new IOException("无法保存安装包");
                pendingApk = apk; pendingUpdate = update;
                ui(() -> { dismissProgress(); requestInstall(); });
            } catch (Exception error) {
                part.delete();
                ui(() -> { dismissProgress(); if (!canceled.get()) failure("更新下载失败", error); });
            } finally { busy.set(false); }
        });
    }

    static String digest(File file) throws Exception {
        MessageDigest hash = MessageDigest.getInstance("SHA-256");
        try (InputStream in = new FileInputStream(file)) {
            byte[] bytes = new byte[32768]; int count;
            while ((count = in.read(bytes)) != -1) hash.update(bytes, 0, count);
        }
        StringBuilder result = new StringBuilder();
        for (byte value : hash.digest()) result.append(String.format(java.util.Locale.ROOT, "%02x", value & 255));
        return result.toString();
    }

    void validateApk(File apk, Update update) throws Exception {
        PackageManager manager = activity.getPackageManager();
        int flags = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        PackageInfo candidate = manager.getPackageArchiveInfo(apk.getAbsolutePath(), flags);
        PackageInfo installed = manager.getPackageInfo(activity.getPackageName(), flags);
        if (candidate == null || !activity.getPackageName().equals(candidate.packageName)
            || candidate.versionCode != update.code || candidate.versionCode <= installed.versionCode)
            throw new IOException("安装包不是此应用的新版本");
        Signature[] current = Build.VERSION.SDK_INT >= 28 ? installed.signingInfo.getApkContentsSigners() : installed.signatures;
        Signature[] incoming = Build.VERSION.SDK_INT >= 28 && candidate.signingInfo != null ? candidate.signingInfo.getApkContentsSigners() : candidate.signatures;
        if (current == null || incoming == null || current.length != 1 || incoming.length != 1
            || !Arrays.equals(current[0].toByteArray(), incoming[0].toByteArray()))
            throw new IOException("安装包签名与当前应用不同，已停止更新");
    }

    private void requestInstall() {
        if (pendingApk == null || !pendingApk.isFile()) return;
        if (!activity.getPackageManager().canRequestPackageInstalls()) {
            new AlertDialog.Builder(activity).setTitle("允许安装应用更新")
                .setMessage("首次更新需要在系统设置中允许 cc-haha 安装应用。授权后返回即可继续。")
                .setNegativeButton("取消", null).setPositiveButton("去设置", (d, w) -> {
                    try {
                        // Changing this app-op may kill our process. Persist only this user-approved handoff.
                        if (pendingUpdate == null || !activity.getSharedPreferences("app-updates", 0).edit()
                            .putString("pendingInstall", pendingUpdate.metadata).commit())
                            throw new IOException("无法保存安装进度，请重试");
                        awaitingPermission = true;
                        activity.startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + activity.getPackageName())));
                    } catch (Exception error) { awaitingPermission = false; failure("无法打开安装设置", error); }
                }).show();
            return;
        }
        try {
            Uri uri = FileProvider.getUriForFile(activity, activity.getPackageName() + ".updates", pendingApk);
            activity.startActivity(new Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION));
            pendingApk = null;
        } catch (Exception error) { failure("无法打开系统安装器", error); }
    }

    void onResume() {
        android.content.SharedPreferences prefs = activity.getSharedPreferences("app-updates", 0);
        String saved = prefs.getString("pendingInstall", null);
        if (!awaitingPermission && saved == null) return;
        awaitingPermission = false;
        prefs.edit().remove("pendingInstall").commit();
        if (!activity.getPackageManager().canRequestPackageInstalls()) {
            toast("尚未允许安装更新，可在菜单中重新检查更新"); return;
        }
        if (saved == null) { requestInstall(); return; }
        if (!busy.compareAndSet(false, true)) return;
        worker.execute(() -> {
            try {
                Update update = new Update(new JSONObject(saved));
                File apk = new File(activity.getCacheDir(), "updates/update.apk");
                if (!apk.isFile() || apk.length() != update.size || !digest(apk).equals(update.sha256))
                    throw new IOException("安装包已失效，请重新检查更新");
                validateApk(apk, update);
                pendingApk = apk; pendingUpdate = update;
                ui(this::requestInstall);
            } catch (Exception error) { ui(() -> failure("无法继续安装更新", error)); }
            finally { busy.set(false); }
        });
    }
    private void ui(Runnable task) { main.post(() -> { if (!closed && !activity.isFinishing() && !activity.isDestroyed()) task.run(); }); }
    private void toast(String message) { Toast.makeText(activity, message, Toast.LENGTH_SHORT).show(); }
    private void failure(String title, Exception error) { new AlertDialog.Builder(activity).setTitle(title).setMessage(error.getMessage() == null ? "网络暂不可用，请稍后重试" : error.getMessage()).setPositiveButton("确定", null).show(); }
    private void dismissProgress() { if (progressDialog != null) { progressDialog.dismiss(); progressDialog = null; } }
    void close() { closed = true; canceled.set(true); worker.shutdownNow(); dismissProgress(); }
}

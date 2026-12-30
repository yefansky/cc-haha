package com.cchaha.mobile;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.SystemClock;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.MimeTypeMap;
import android.webkit.WebView;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;
import java.io.IOException;
import java.io.OutputStream;
import org.json.JSONException;
import org.json.JSONObject;

/** One user-initiated download at a time. The page never receives cookies or a destination URI. */
final class AttachmentDownloads {
    static final int CREATE_DOCUMENT = 4313;
    private final Activity activity;
    private final WebView web;
    private final LinearLayout row;
    private final TextView label;
    private AttachmentTransfer current;
    private boolean choosing;
    private long lastInput;

    AttachmentDownloads(Activity activity, WebView web, LinearLayout layout) {
        this.activity = activity;
        this.web = web;
        row = new LinearLayout(activity);
        row.setGravity(Gravity.CENTER_VERTICAL);
        label = new TextView(activity);
        label.setSingleLine(true);
        label.setEllipsize(TextUtils.TruncateAt.MIDDLE);
        int pad = Math.round(16 * activity.getResources().getDisplayMetrics().density);
        label.setPadding(pad, 0, 0, 0);
        row.addView(label, new LinearLayout.LayoutParams(0, -2, 1));
        Button cancel = new Button(activity, null, android.R.attr.borderlessButtonStyle);
        cancel.setText(R.string.attachment_cancel);
        cancel.setOnClickListener(v -> cancel());
        row.addView(cancel);
        row.setVisibility(View.GONE);
        layout.addView(row);
    }

    void userInput() { lastInput = SystemClock.elapsedRealtime(); }

    void request(String data) {
        String url = web.getUrl();
        if (url == null || !web.hasWindowFocus() || data == null || data.length() > 2048) return;
        Uri page = Uri.parse(url);
        if (!MainActivity.trusted(page) || page.getEncodedPath() == null) return;
        if (lastInput == 0 || SystemClock.elapsedRealtime() - lastInput > 5000) {
            toast("请再次点按下载");
            return;
        }
        lastInput = 0;
        if (current != null || choosing) {
            toast("已有文件正在下载");
            return;
        }
        try {
            JSONObject request = new JSONObject(data);
            if (request.length() != 2 || !(request.opt("name") instanceof String)
                    || !(request.opt("path") instanceof String)) throw new IllegalArgumentException();
            current = new AttachmentTransfer(page.getEncodedPath(), request.getString("path"), request.getString("name"));
        } catch (JSONException | IllegalArgumentException e) {
            toast("无法识别此附件");
            return;
        }
        if (Build.VERSION.SDK_INT >= 29) {
            start(null);
            return;
        }
        Intent create = new Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE).setType(mime(current))
            .putExtra(Intent.EXTRA_TITLE, current.name);
        choosing = true;
        try {
            activity.startActivityForResult(create, CREATE_DOCUMENT);
        } catch (RuntimeException e) {
            choosing = false;
            current = null;
            toast("无法打开系统文件选择器");
        }
    }

    void result(int result, Intent data) {
        if (!choosing) return;
        choosing = false;
        Uri uri = result == Activity.RESULT_OK && data != null ? data.getData() : null;
        if (uri == null || !"content".equals(uri.getScheme()) || !DocumentsContract.isDocumentUri(activity, uri)) {
            current = null;
            if (result == Activity.RESULT_OK) toast("无法写入所选位置");
            return;
        }
        // A navigation can cancel a request while the system picker is in front.
        if (current == null) {
            new Thread(() -> discard(uri), "discard-document").start();
            return;
        }
        start(uri);
    }

    private static String mime(AttachmentTransfer transfer) {
        String type = MimeTypeMap.getSingleton().getMimeTypeFromExtension(transfer.extension);
        return type != null ? type : "application/octet-stream";
    }

    private void start(Uri document) {
        AttachmentTransfer task = current;
        String cookie = CookieManager.getInstance().getCookie(task.url());
        row.setVisibility(View.VISIBLE);
        label.setText(activity.getString(R.string.attachment_start, task.name));
        new Thread(() -> {
            String message;
            try {
                save(task, cookie, document);
                message = document == null ? "已保存到「下载」" : "文件已保存";
            } catch (AttachmentTransfer.Refused e) {
                message = switch (e.status) {
                    case 401 -> "登录已过期，请在 App 内重新登录";
                    case 403 -> "当前账号无权访问这台电脑";
                    case 404 -> "找不到附件或文件超出允许范围";
                    case 409, 412 -> "设备或文件已变更，请重新下载";
                    case 413 -> "附件超过大小限制";
                    case 416 -> "视频为空或无法读取";
                    default -> "无法下载此文件，请检查工作机版本";
                };
            } catch (IOException | RuntimeException e) {
                message = "保存失败，请检查网络和剩余空间后重试";
            }
            String status = message;
            activity.runOnUiThread(() -> {
                if (current != task) return;
                current = null;
                row.setVisibility(View.GONE);
                toast(status);
            });
        }, "save-attachment").start();
    }

    private void save(AttachmentTransfer task, String cookie, Uri document) throws IOException {
        ContentResolver resolver = activity.getContentResolver();
        Uri target = document;
        if (Build.VERSION.SDK_INT >= 29 && target == null) {
            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.DISPLAY_NAME, task.name);
            values.put(MediaStore.MediaColumns.MIME_TYPE, mime(task));
            values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
            values.put(MediaStore.MediaColumns.IS_PENDING, 1);
            target = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
        }
        if (target == null) throw new IOException();
        boolean complete = false;
        try {
            try (OutputStream out = resolver.openOutputStream(target, "wt")) {
                if (out == null) throw new IOException();
                task.writeTo(out, cookie, (bytes, total) -> activity.runOnUiThread(() -> {
                    if (current == task && total > 0)
                        label.setText(activity.getString(R.string.attachment_progress, bytes * 100 / total, task.name));
                }));
            }
            if (task.isCancelled()) return;
            if (Build.VERSION.SDK_INT >= 29 && document == null) {
                ContentValues values = new ContentValues();
                values.put(MediaStore.MediaColumns.IS_PENDING, 0);
                if (resolver.update(target, values, null, null) != 1) throw new IOException();
            }
            complete = !task.isCancelled();
        } finally {
            if (!complete) discard(target);
        }
    }

    private void discard(Uri target) {
        try {
            if (Build.VERSION.SDK_INT >= 29) activity.getContentResolver().delete(target, null, null);
            else DocumentsContract.deleteDocument(activity.getContentResolver(), target);
        } catch (IOException | RuntimeException ignored) {
            // Pending MediaStore rows expire automatically. A document provider can refuse deletion.
        }
    }

    void cancel() {
        lastInput = 0;
        if (current != null) current.cancel();
        current = null;
        row.setVisibility(View.GONE);
    }

    private void toast(String message) {
        Toast.makeText(activity, message, Toast.LENGTH_LONG).show();
    }
}

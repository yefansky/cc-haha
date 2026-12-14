package com.cchaha.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.AtomicFile;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** The index is small enough to update on scroll. Transcript files change only with content. */
final class ReadingCache {
    static final int LIMIT = 50;
    static final int MAX_PAYLOAD = 512_000;
    private final SharedPreferences prefs;
    private final File directory;

    ReadingCache(Context context) {
        prefs = context.getSharedPreferences("reading-history-v1", Context.MODE_PRIVATE);
        directory = new File(context.getNoBackupFilesDir(), "reading-history-v1");
    }

    static boolean validDevice(String id) { return id.matches("cgk_[A-Za-z0-9_-]{16,64}"); }
    static boolean validSession(String id) { return id.matches("[A-Za-z0-9_.-]{1,128}"); }

    static final class Entry {
        final String device, session, title;
        final JSONObject position;

        Entry(String device, String session, String title, JSONObject position) {
            this.device = device;
            this.session = session;
            this.title = title;
            this.position = position;
        }

        boolean matches(String device, String session) {
            return this.device.equals(device) && this.session.equals(session);
        }
    }

    List<Entry> entries() {
        List<Entry> items = new ArrayList<>();
        try {
            JSONArray index = new JSONArray(prefs.getString("index", "[]"));
            for (int i = 0; i < Math.min(index.length(), LIMIT); i++) {
                JSONObject row = index.optJSONObject(i);
                if (row == null) continue;
                String device = row.optString("device"), session = row.optString("session");
                if (validDevice(device) && validSession(session) && file(device, session).getBaseFile().isFile()) {
                    items.add(new Entry(device, session, row.optString("title", "会话"),
                        position(row.optJSONObject("position"))));
                }
            }
        } catch (JSONException ignored) { /* A corrupt index behaves like an empty cache. */ }
        return items;
    }

    JSONObject read(Entry entry) {
        return read(file(entry.device, entry.session));
    }

    private JSONObject read(AtomicFile file) {
        if (file.getBaseFile().length() > 3L * MAX_PAYLOAD) return null;
        try { return new JSONObject(new String(file.readFully(), StandardCharsets.UTF_8)); }
        catch (IOException | JSONException ignored) { return null; }
    }

    void save(String device, String session, JSONObject snapshot) {
        JSONArray rows = snapshot.optJSONArray("rows");
        if (rows == null) return;
        try {
            String content = new JSONObject().put("rows", rows)
                .put("clipped", snapshot.optBoolean("clipped")).toString();
            if (content.length() > MAX_PAYLOAD || (!directory.isDirectory() && !directory.mkdirs())) return;
            AtomicFile cache = file(device, session);
            FileOutputStream output = null;
            try {
                output = cache.startWrite();
                output.write(content.getBytes(StandardCharsets.UTF_8));
                cache.finishWrite(output);
            } catch (IOException error) {
                cache.failWrite(output);
                return;
            }
            String title = snapshot.optString("title", "会话");
            if (title.length() > 300) title = title.substring(0, 300);
            touch(new Entry(device, session, title, position(snapshot.optJSONObject("position"))));
        } catch (JSONException ignored) { /* Preserve the last valid snapshot. */ }
    }

    JSONObject artifact(Entry entry) {
        JSONObject value = read(artifactFile(entry.device, entry.session));
        if (value == null) return null;
        String key = artifactKey(entry.device, entry.session);
        try {
            value.put("open", prefs.getBoolean(key + ":open", false));
            value.put("progress", prefs.getFloat(key + ":progress", 0));
            return value;
        } catch (JSONException ignored) { return null; }
    }

    void saveArtifact(String device, String session, JSONObject value) {
        if (value == null || value.toString().length() > 220_000) return;
        if (!directory.isDirectory() && !directory.mkdirs()) return;
        AtomicFile file = artifactFile(device, session);
        JSONObject previous = read(file);
        if (previous != null && !previous.optString("path").equals(value.optString("path"))) {
            saveArtifactPosition(device, session, 0);
        }
        FileOutputStream output = null;
        try {
            output = file.startWrite();
            output.write(value.toString().getBytes(StandardCharsets.UTF_8));
            file.finishWrite(output);
            setArtifactOpen(device, session, true);
        } catch (IOException error) { file.failWrite(output); }
    }

    void setArtifactOpen(String device, String session, boolean open) {
        prefs.edit().putBoolean(artifactKey(device, session) + ":open", open).apply();
    }

    void saveArtifactPosition(String device, String session, double progress) {
        if (Double.isFinite(progress)) {
            prefs.edit().putFloat(artifactKey(device, session) + ":progress",
                (float) Math.min(1, Math.max(0, progress))).apply();
        }
    }

    void touch(Entry entry) {
        List<Entry> items = entries();
        items.removeIf(item -> item.matches(entry.device, entry.session));
        items.add(0, entry);
        while (items.size() > LIMIT) {
            Entry evicted = items.remove(items.size() - 1);
            file(evicted.device, evicted.session).delete();
            artifactFile(evicted.device, evicted.session).delete();
            String key = artifactKey(evicted.device, evicted.session);
            prefs.edit().remove(key + ":open").remove(key + ":progress").apply();
        }
        writeIndex(items);
    }

    void savePosition(String device, String session, JSONObject value) {
        List<Entry> items = entries();
        for (int i = 0; i < items.size(); i++) {
            Entry entry = items.get(i);
            if (entry.matches(device, session)) {
                items.set(i, new Entry(device, session, entry.title, position(value)));
                writeIndex(items);
                return;
            }
        }
    }

    String machine(String device) {
        return prefs.getString("machine:" + device, "工作机 " + device.substring(device.length() - 6));
    }

    void rememberMachine(String device, String name) {
        if (validDevice(device) && !name.isEmpty()) {
            prefs.edit().putString("machine:" + device, name.substring(0, Math.min(160, name.length()))).apply();
        }
    }

    boolean isLoginRequired() { return prefs.getBoolean("loginRequired", false); }

    void setLoginRequired(boolean required) { prefs.edit().putBoolean("loginRequired", required).apply(); }

    void clear() {
        prefs.edit().clear().apply();
        File[] files = directory.listFiles();
        if (files != null) for (File file : files) file.delete();
    }

    private static String artifactKey(String device, String session) { return device + ":" + session; }

    private AtomicFile file(String device, String session) {
        return new AtomicFile(new File(directory, artifactKey(device, session) + ".json"));
    }

    private AtomicFile artifactFile(String device, String session) {
        return new AtomicFile(new File(directory, artifactKey(device, session) + ".artifact.json"));
    }

    private void writeIndex(List<Entry> entries) {
        JSONArray index = new JSONArray();
        try {
            for (Entry item : entries) {
                index.put(new JSONObject().put("device", item.device).put("session", item.session)
                    .put("title", item.title).put("position", item.position));
            }
            prefs.edit().putString("index", index.toString()).apply();
        } catch (JSONException ignored) { /* The previous index is still usable. */ }
    }

    private static JSONObject position(JSONObject value) {
        JSONObject normalized = new JSONObject();
        try {
            String key = value == null ? "" : value.optString("key");
            normalized.put("key", key.length() <= 256 ? key : "");
            normalized.put("fraction", fraction(value, "fraction"));
            normalized.put("progress", fraction(value, "progress"));
            double offset = value == null ? -1 : value.optDouble("offset", -1);
            if (Double.isFinite(offset) && offset >= 0) normalized.put("offset", offset);
            normalized.put("bottom", value == null || value.optBoolean("bottom"));
        } catch (JSONException ignored) { /* These normalized fields always encode. */ }
        return normalized;
    }

    private static double fraction(JSONObject value, String key) {
        double number = value == null ? 0 : value.optDouble(key, 0);
        return Double.isFinite(number) ? Math.max(0, Math.min(1, number)) : 0;
    }
}

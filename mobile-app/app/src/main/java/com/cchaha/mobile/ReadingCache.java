package com.cchaha.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.AtomicFile;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** The index is small enough to update on scroll. Transcript files change only with content. */
final class ReadingCache {
    static final int LIMIT = 50;
    static final int MAX_PAYLOAD = 3_200_000;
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
        Set<String> seen = new HashSet<>();
        try {
            JSONArray index = new JSONArray(prefs.getString("index", "[]"));
            for (int i = 0; i < index.length() && items.size() < LIMIT; i++) {
                JSONObject row = index.optJSONObject(i);
                if (row == null) continue;
                String device = row.optString("device"), session = row.optString("session");
                if (validDevice(device) && validSession(session) && seen.add(artifactKey(device, session))
                    && file(device, session).getBaseFile().isFile()) {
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
        JSONObject view = snapshot.optJSONObject("view");
        if (view == null && rows == null) return;
        try {
            JSONObject saved = new JSONObject();
            if (view != null) {
                if (view.optString("html").isEmpty() || view.optString("css").isEmpty()) return;
                saved.put("view", view);
                if (rows != null) saved.put("rows", rows).put("clipped", snapshot.optBoolean("clipped"));
            } else {
                AtomicFile previous = file(device, session);
                JSONObject old = read(previous);
                // An older desktop must not replace a faithfully rendered copy.
                if (old != null && old.optJSONObject("view") != null) return;
                saved.put("rows", rows).put("clipped", snapshot.optBoolean("clipped"));
            }
            String content = saved.toString();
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
            Entry savedEntry = new Entry(device, session, title, position(snapshot.optJSONObject("position")));
            List<Entry> items = entries();
            for (int i = 0; i < items.size(); i++) {
                Entry existing = items.get(i);
                if (existing.matches(device, session)) {
                    // Rendered snapshots carry a display title; independent title updates can be newer.
                    items.set(i, view == null ? savedEntry : new Entry(device, session, existing.title, savedEntry.position));
                    writeIndex(items);
                    return;
                }
            }
            items.add(0, savedEntry);
            writeHistory(items);
        } catch (JSONException ignored) { /* Preserve the last valid snapshot. */ }
    }

    private static final int PREVIEW_LIMIT = 16;

    private JSONObject artifacts(String device, String session) {
        JSONObject stored = read(artifactFile(device, session));
        if (stored == null) return new JSONObject();
        JSONObject values = stored.optJSONObject("items");
        if (values != null) return values;
        // Previously a session kept just one preview.
        String path = stored.optString("path");
        JSONObject migrated = new JSONObject();
        if (!path.isEmpty()) {
            try { migrated.put(path, stored); }
            catch (JSONException ignored) { }
        }
        return migrated;
    }

    private String currentArtifactPath(String device, String session, JSONObject values) {
        String path = prefs.getString(artifactKey(device, session) + ":path", "");
        if (values.has(path)) return path;
        Iterator<String> keys = values.keys();
        return keys.hasNext() ? keys.next() : "";
    }

    JSONObject artifact(Entry entry) {
        JSONObject values = artifacts(entry.device, entry.session);
        return artifact(entry, currentArtifactPath(entry.device, entry.session, values), values);
    }

    JSONObject artifact(Entry entry, String path) {
        return artifact(entry, path, artifacts(entry.device, entry.session));
    }

    private JSONObject artifact(Entry entry, String path, JSONObject values) {
        JSONObject value = values.optJSONObject(path);
        if (value == null) return null;
        String key = artifactKey(entry.device, entry.session);
        try {
            JSONObject result = new JSONObject(value.toString());
            result.put("open", prefs.getBoolean(key + ":open", false)
                && currentArtifactPath(entry.device, entry.session, values).equals(path));
            result.put("progress", prefs.getFloat(key + ":progress:" + path, prefs.getFloat(key + ":progress", 0)));
            return result;
        } catch (JSONException ignored) { return null; }
    }

    JSONArray artifactManifest(Entry entry) {
        JSONArray result = new JSONArray();
        JSONObject values = artifacts(entry.device, entry.session);
        Iterator<String> keys = values.keys();
        while (keys.hasNext() && result.length() < PREVIEW_LIMIT) {
            JSONObject value = artifact(entry, keys.next(), values);
            if (value == null) continue;
            value.remove("content");
            result.put(value);
        }
        return result;
    }

    void saveArtifact(String device, String session, JSONObject value) {
        saveArtifact(device, session, value, true);
    }

    boolean saveArtifact(String device, String session, JSONObject value, boolean opened) {
        if (value == null || value.toString().length() > 280_000) return false;
        String path = value.optString("path");
        if (path.isEmpty() || path.length() > 4096) return false;
        if (!directory.isDirectory() && !directory.mkdirs()) return false;
        JSONObject values = artifacts(device, session);
        JSONObject previous = values.optJSONObject(path);
        if (opened) openArtifact(device, session, path);
        String hash = value.optString("hash");
        if (!hash.isEmpty() && previous != null && hash.equals(previous.optString("hash"))
            && value.optString("format").equals(previous.optString("format"))) return false;
        if (!opened && previous == null) return false;
        AtomicFile file = artifactFile(device, session);
        FileOutputStream output = null;
        try {
            values.remove(path);
            values.put(path, value);
            while (values.length() > PREVIEW_LIMIT || values.toString().length() > MAX_PAYLOAD) {
                String evicted = values.keys().next();
                values.remove(evicted);
                prefs.edit().remove(artifactKey(device, session) + ":progress:" + evicted).apply();
            }
            output = file.startWrite();
            output.write(new JSONObject().put("items", values).toString().getBytes(StandardCharsets.UTF_8));
            file.finishWrite(output);
            return true;
        } catch (IOException | JSONException error) {
            if (output != null) file.failWrite(output);
            return false;
        }
    }

    void openArtifact(String device, String session, String path) {
        String key = artifactKey(device, session);
        prefs.edit().putString(key + ":path", path).putBoolean(key + ":open", true).apply();
    }

    void setArtifactOpen(String device, String session, boolean open) {
        prefs.edit().putBoolean(artifactKey(device, session) + ":open", open).apply();
    }

    void saveArtifactPosition(String device, String session, double progress) {
        saveArtifactPosition(device, session, currentArtifactPath(device, session, artifacts(device, session)), progress);
    }

    void saveArtifactPosition(String device, String session, String path, double progress) {
        if (!path.isEmpty() && path.length() <= 4096 && Double.isFinite(progress)) {
            prefs.edit().putFloat(artifactKey(device, session) + ":progress:" + path,
                (float) Math.min(1, Math.max(0, progress))).apply();
        }
    }
    void markViewed(String device, String session) {
        List<Entry> items = entries();
        for (int i = 1; i < items.size(); i++) {
            if (items.get(i).matches(device, session)) {
                items.add(0, items.remove(i));
                writeIndex(items);
                return;
            }
        }
    }

    boolean updateTitles(String device, JSONObject titles) {
        if (titles == null) return false;
        List<Entry> items = entries();
        boolean changed = false;
        for (int i = 0; i < items.size(); i++) {
            Entry entry = items.get(i);
            if (!entry.device.equals(device)) continue;
            String title = titles.optString(entry.session, "");
            if (title.isEmpty()) continue;
            if (title.length() > 300) title = title.substring(0, 300);
            if (title.equals(entry.title)) continue;
            items.set(i, new Entry(entry.device, entry.session, title, entry.position));
            changed = true;
        }
        if (changed) writeIndex(items);
        return changed;
    }

    private void writeHistory(List<Entry> items) {
        while (items.size() > LIMIT) {
            Entry evicted = items.remove(items.size() - 1);
            file(evicted.device, evicted.session).delete();
            artifactFile(evicted.device, evicted.session).delete();
            String key = artifactKey(evicted.device, evicted.session);
            SharedPreferences.Editor edit = prefs.edit().remove(key + ":open").remove(key + ":path").remove(key + ":progress");
            for (String field : prefs.getAll().keySet()) {
                if (field.startsWith(key + ":progress:")) edit.remove(field);
            }
            edit.apply();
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


package com.cchaha.mobile;

import android.content.Context;
import android.content.ContextWrapper;
import android.content.SharedPreferences;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.File;
import junit.framework.TestCase;
import org.json.JSONArray;
import org.json.JSONObject;

public class ReadingCacheTest extends TestCase {
    private static final String WORK = "cgk_fixture_work_machine";
    private static final String HOME = "cgk_fixture_home_machine";
    private ReadingCache cache;
    private Context fixtureContext;

    @Override protected void setUp() {
        Context target = InstrumentationRegistry.getInstrumentation().getTargetContext();
        fixtureContext = new ContextWrapper(target) {
            @Override public File getNoBackupFilesDir() {
                File root = new File(target.getNoBackupFilesDir(), "test-reading");
                if (!root.isDirectory() && !root.mkdir()) throw new IllegalStateException("Could not create cache fixture directory");
                return root;
            }

            @Override public SharedPreferences getSharedPreferences(String name, int mode) {
                return target.getSharedPreferences("test-" + name, mode);
            }
        };
        cache = new ReadingCache(fixtureContext);
        cache.clear();
    }

    @Override protected void tearDown() { cache.clear(); }

    public void testCapsHistoryAndScopesSessionIdsToTheMachine() throws Exception {
        cache.rememberMachine(WORK, "Work computer");
        cache.save(WORK, "session", snapshot("At work"));
        cache.save(HOME, "session", snapshot("At home"));
        assertEquals(2, cache.entries().size());
        assertEquals("At home", cache.entries().get(0).title);
        assertEquals("Work computer", cache.machine(WORK));
        for (int i = 0; i < 49; i++) cache.save(WORK, "next-" + i, snapshot("Next " + i));
        assertEquals(50, cache.entries().size());
        assertEquals("next-48", cache.entries().get(0).session);
        assertTrue(cache.entries().get(49).matches(HOME, "session"));
        assertFalse(cache.entries().stream().anyMatch(entry -> entry.matches(WORK, "session")));
        cache.save(HOME, "session", snapshot("At home renamed"));
        assertEquals(50, cache.entries().size());
        assertEquals("At home renamed", cache.entries().get(49).title);
        cache.markViewed(HOME, "session");
        assertEquals("At home renamed", cache.entries().get(0).title);
    }

    public void testDeduplicatesOldIndexAndKeepsBrowseOrderWhenTitlesChange() throws Exception {
        cache.save(WORK, "session", snapshot("Work title"));
        cache.save(HOME, "session", snapshot("Home title"));
        SharedPreferences preferences = fixtureContext.getSharedPreferences("reading-history-v1", Context.MODE_PRIVATE);
        JSONArray legacy = new JSONArray(preferences.getString("index", "[]"));
        legacy.put(new JSONObject(legacy.getJSONObject(0).toString()).put("title", "Duplicate"));
        preferences.edit().putString("index", legacy.toString()).apply();

        assertEquals(2, cache.entries().size());
        assertTrue(cache.updateTitles(WORK, new JSONObject().put("session", "Work title renamed").put("uncached", "Ignore")));
        assertEquals("Home title", cache.entries().get(0).title);
        assertEquals("Work title renamed", cache.entries().get(1).title);
        cache.markViewed(WORK, "session");
        cache.markViewed(WORK, "session");
        assertEquals(2, cache.entries().size());
        assertEquals("Work title renamed", cache.entries().get(0).title);
        assertEquals("Home title", cache.entries().get(1).title);
    }

    public void testPersistsPositionsArtifactsAndExactReplacementOfRolledBackMessages() throws Exception {
        JSONObject snapshot = snapshot("Title");
        snapshot.getJSONArray("rows").put(row("deleted"));
        cache.save(WORK, "session", snapshot);
        cache.savePosition(WORK, "session", new JSONObject().put("key", "m1").put("offset", 28));
        cache.saveArtifact(WORK, "session", new JSONObject().put("path", "report.md").put("format", "text").put("content", "preview"));
        cache.saveArtifactPosition(WORK, "session", .7);

        ReadingCache reopened = new ReadingCache(fixtureContext);
        ReadingCache.Entry entry = reopened.entries().get(0);
        assertEquals(28, entry.position.getInt("offset"));
        assertEquals("m1", entry.position.getString("key"));
        assertTrue(reopened.artifact(entry).getBoolean("open"));
        assertEquals(.7, reopened.artifact(entry).getDouble("progress"), .001);
        reopened.setArtifactOpen(WORK, "session", false);
        assertFalse(reopened.artifact(entry).getBoolean("open"));
        reopened.save(WORK, "session", snapshot("Title"));
        assertEquals(1, reopened.read(entry).getJSONArray("rows").length());
        assertEquals("preview", reopened.artifact(entry).getString("content"));
        reopened.clear();
        assertTrue(reopened.entries().isEmpty());
        assertNull(reopened.read(entry));
        assertNull(reopened.artifact(entry));
    }

    public void testVisualAndTextSnapshotsReplaceTogetherAfterRollback() throws Exception {
        JSONObject first = snapshot("Title");
        first.put("view", new JSONObject().put("html", "<main>before</main>").put("css", "main{}"));
        first.getJSONArray("rows").put(row("removed"));
        cache.save(WORK, "session", first);
        ReadingCache.Entry entry = cache.entries().get(0);
        assertEquals(2, cache.read(entry).getJSONArray("rows").length());
        JSONObject after = snapshot("Title");
        after.put("view", new JSONObject().put("html", "<main>after</main>").put("css", "main{}"));
        cache.save(WORK, "session", after);
        assertEquals(1, cache.read(entry).getJSONArray("rows").length());
        assertEquals("<main>after</main>", cache.read(entry).getJSONObject("view").getString("html"));
    }

    public void testPreviewUpdatesLeaveOtherPathsAndPositionsIntact() throws Exception {
        cache.save(WORK, "session", snapshot("Title"));
        ReadingCache.Entry entry = cache.entries().get(0);
        cache.saveArtifact(WORK, "session", new JSONObject().put("path", "docs/report.md")
            .put("format", "markdown").put("content", "<p>Report</p>").put("hash", "report-v1"));
        cache.saveArtifact(WORK, "session", new JSONObject().put("path", "web/report.html")
            .put("format", "html").put("content", "<h1>Web</h1>").put("hash", "html-v1"));
        cache.saveArtifactPosition(WORK, "session", "docs/report.md", .7);
        cache.saveArtifactPosition(WORK, "session", "web/report.html", .3);
        assertEquals(2, cache.artifactManifest(entry).length());
        assertFalse(cache.saveArtifact(WORK, "session", new JSONObject().put("path", "docs/report.md")
            .put("format", "markdown").put("content", "must not replace identical hash").put("hash", "report-v1"), false));
        assertTrue(cache.saveArtifact(WORK, "session", new JSONObject().put("path", "docs/report.md")
            .put("format", "text").put("content", "Raw Markdown").put("hash", "report-v1"), false));
        assertTrue(cache.saveArtifact(WORK, "session", new JSONObject().put("path", "docs/report.md")
            .put("format", "markdown").put("content", "Updated").put("hash", "report-v2"), false));
        assertEquals("Updated", cache.artifact(entry, "docs/report.md").getString("content"));
        assertEquals(.7, cache.artifact(entry, "docs/report.md").getDouble("progress"), .001);
        assertEquals("<h1>Web</h1>", cache.artifact(entry, "web/report.html").getString("content"));
        assertEquals(.3, cache.artifact(entry, "web/report.html").getDouble("progress"), .001);
        assertEquals("web/report.html", cache.artifact(entry).getString("path"));
    }

    private static JSONObject snapshot(String title) throws Exception {
        return new JSONObject().put("title", title).put("rows", new JSONArray().put(row("m1")));
    }

    private static JSONObject row(String key) throws Exception {
        return new JSONObject().put("key", key).put("role", "assistant").put("text", "Output");
    }
}

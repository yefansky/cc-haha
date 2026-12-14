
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
        assertEquals("At home renamed", cache.entries().get(0).title);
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

    private static JSONObject snapshot(String title) throws Exception {
        return new JSONObject().put("title", title).put("rows", new JSONArray().put(row("m1")));
    }

    private static JSONObject row(String key) throws Exception {
        return new JSONObject().put("key", key).put("role", "assistant").put("text", "Output");
    }
}

package com.cchaha.mobile;

import junit.framework.TestCase;
import androidx.test.platform.app.InstrumentationRegistry;
import android.app.Activity;
import org.json.JSONObject;
import java.io.File;
import java.io.FileOutputStream;

public class UpdateValidationTest extends TestCase {
    private JSONObject metadata() throws Exception {
        return new JSONObject().put("packageName", BuildConfig.APPLICATION_ID).put("versionCode", 9999)
            .put("versionName", "1.0.9999").put("minSdk", 26).put("size", 123)
            .put("sha256", "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
            .put("apkUrl", "https://github.com/yefansky/cc-haha/releases/download/android-v1.0.9999/cc-haha-android.apk");
    }
    public void testAcceptsOwnAndroidRelease() throws Exception { assertEquals(9999, new AppUpdater.Update(metadata()).code); }
    public void testRejectsDesktopRelease() throws Exception { assertFalse(AppUpdater.assetUrl("https://github.com/yefansky/cc-haha/releases/download/v0.6.999/windows.exe", true)); }
    public void testRejectsOtherRepository() throws Exception { assertFalse(AppUpdater.assetUrl("https://github.com/other/cc-haha/releases/download/android-v1.0.9999/cc-haha-android.apk", true)); }
    public void testRejectsCleartextPublicDownload() throws Exception { assertFalse(AppUpdater.assetUrl("http://github.com/yefansky/cc-haha/releases/download/android-v1.0.9999/cc-haha-android.apk", true)); }
    public void testRejectsEncodedTraversal() throws Exception { assertFalse(AppUpdater.assetUrl("https://github.com/yefansky/cc-haha/releases/download/android-v1.0.9999/%2e%2e/cc-haha-android.apk", true)); }
    public void testRejectsWrongPackage() throws Exception { reject(metadata().put("packageName", "other.app")); }
    public void testRejectsInvalidHash() throws Exception { reject(metadata().put("sha256", "bad")); }
    public void testRejectsOversizedApk() throws Exception { reject(metadata().put("size", AppUpdater.MAX_APK_BYTES + 1)); }
    public void testRejectsUnsupportedAndroidVersion() throws Exception { reject(metadata().put("minSdk", 1000)); }
    public void testOnlyAllowsAndroidManifestChannel() throws Exception {
        assertTrue(AppUpdater.assetUrl("https://github.com/yefansky/cc-haha/releases/download/android-latest/android-update.json", false));
        assertFalse(AppUpdater.assetUrl("https://github.com/yefansky/cc-haha/releases/latest/download/android-update.json", false));
    }
    public void testFileProviderDoesNotExposeOtherCacheFiles() throws Exception {
        android.content.Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        File privateFile = new File(context.getCacheDir(), "outside-update-cache.txt");
        try {
            try (FileOutputStream out = new FileOutputStream(privateFile)) { out.write(1); }
            try { androidx.core.content.FileProvider.getUriForFile(context, context.getPackageName()+".updates", privateFile); fail("Unrelated cache file exposed"); }
            catch (IllegalArgumentException expected) { }
        } finally { privateFile.delete(); }
    }
    private void reject(JSONObject json) throws Exception {
        try { new AppUpdater.Update(json); fail("Invalid release accepted"); }
        catch (java.io.IOException expected) { }
    }
}

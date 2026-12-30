package com.cchaha.mobile;

import java.io.ByteArrayOutputStream;
import java.io.InterruptedIOException;
import junit.framework.TestCase;

/** Isolated input and lifecycle checks. These tests never require an account or a network. */
public class AttachmentValidationTest extends TestCase {
    private static final String DEVICE = "/device/cgk_abcdefghijklmnop";
    private static final String PAGE = DEVICE + "/codex.html";
    private static final String PATH = "api/codex/sessions/aaaaaaaa-0000-4000-8000-000000000000/files/1/0";

    private void reject(String page, String path, String filename) {
        try {
            new AttachmentTransfer(page, path, filename);
            fail("Unsupported attachment");
        } catch (IllegalArgumentException expected) {}
    }

    public void testDestinationComesFromDevicePage() {
        AttachmentTransfer file = new AttachmentTransfer(PAGE, PATH, "海边 01.MP4");
        assertEquals(BuildConfig.GATEWAY_ORIGIN + DEVICE + "/" + PATH, file.url());
        assertEquals("mp4", file.extension);
        assertEquals("海边 01.MP4", file.name);
        assertEquals("image.png", new AttachmentTransfer(PAGE, PATH.replace("/files/", "/images/"), "image.png").name);
    }

    public void testOnlyRelativeAttachmentRoutes() {
        reject("/gateway/devices", PATH, "demo.mp4");
        reject(DEVICE + "/preview.html", PATH, "demo.mp4");
        reject(PAGE, "/" + PATH, "demo.mp4");
        reject(PAGE, "../" + PATH, "demo.mp4");
        reject(PAGE, PATH + "?replaced", "demo.mp4");
        reject(PAGE, PATH.replace("/files/", "/images/"), "demo.mp4");
    }

    public void testOnlyPlainAttachmentNames() {
        reject(PAGE, PATH, "../item.txt");
        reject(PAGE, PATH, "folder\\item.txt");
        reject(PAGE, PATH, ".hidden.mp4");
        reject(PAGE, PATH, "demo.mp4.apk");
        assertEquals("title_1.txt", new AttachmentTransfer(PAGE, PATH, "title:1.txt").name);
    }

    public void testMissingLoginAndCancellationWriteNothing() throws Exception {
        AttachmentTransfer file = new AttachmentTransfer(PAGE, PATH, "demo.mp4");
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        try {
            file.writeTo(out, null, (a, b) -> fail());
            fail("Missing login");
        } catch (AttachmentTransfer.Refused expected) {
            assertEquals(401, expected.status);
        }
        file.cancel();
        try {
            file.writeTo(out, null, (a, b) -> fail());
            fail("Already cancelled");
        } catch (InterruptedIOException expected) {}
        assertEquals(0, out.size());
    }
}

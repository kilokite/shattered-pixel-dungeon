package com.github.xpenatan.gdx.teavm.backends.web;

import com.badlogic.gdx.Gdx;
import com.github.xpenatan.gdx.teavm.backends.web.filesystem.MemoryFileStorage;

/**
 * Package-private helper in gdx-teavm's web backend package.
 * Allows skipping the artificial 60-frame blank delay on startup and injecting
 * unpacked binary assets directly into InternalStorage without extra copies.
 */
public final class WebFastBootHelper {

    public static void skipStartupFrameDelay() {
        if (Gdx.graphics instanceof WebGraphics) {
            WebGraphics wg = (WebGraphics) Gdx.graphics;
            if (wg.frameId < 60) {
                wg.frameId = 60;
            }
        }
    }

    public static void putInternalFile(String path, byte[] data) {
        if (Gdx.files instanceof WebFiles) {
            WebFiles wf = (WebFiles) Gdx.files;
            WebFileHandle handle = new WebFileHandle(wf, path, com.badlogic.gdx.Files.FileType.Internal);
            try (java.io.OutputStream out = wf.internalStorage.write(handle, false, data.length)) {
                out.write(data);
            } catch (java.io.IOException e) {
                throw new RuntimeException(e);
            }
        }
    }

    public static boolean hasInternalFile(String path) {
        if (Gdx.files instanceof WebFiles) {
            WebFiles wf = (WebFiles) Gdx.files;
            WebFileHandle handle = new WebFileHandle(wf, path, com.badlogic.gdx.Files.FileType.Internal);
            return wf.internalStorage.exists(handle);
        }
        return false;
    }

    public static MemoryFileStorage getInternalStorage() {
        if (Gdx.files instanceof WebFiles) {
            return ((WebFiles) Gdx.files).internalStorage;
        }
        return null;
    }
}

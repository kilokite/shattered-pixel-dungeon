package com.shatteredpixel.shatteredpixeldungeon.web;

import com.badlogic.gdx.Gdx;
import com.badlogic.gdx.graphics.g2d.BitmapFont;
import com.badlogic.gdx.graphics.g2d.freetype.FreeTypeFontGenerator;
import com.shatteredpixel.shatteredpixeldungeon.SPDSettings;
import com.watabou.utils.PlatformSupport;
import org.teavm.jso.JSBody;

import java.util.ArrayList;

/**
 * Web PlatformSupport implementation:
 * - Single-threaded execution hooks (eliminates all Thread/wait/notify from TeaVM call graph!)
 * - Browser-native Canvas2D font rasterizer (eliminates FreeType Wasm and 4.15MB droid_sans.ttf!)
 * - Zero-regex text block splitter (fast & 100% compatible with JS/WasmGC)
 * - Lazy on-demand language pack fetcher
 * - Browser Fullscreen API integration
 */
public class WebPlatformSupport extends PlatformSupport {

    private final CanvasFontManager fontManager = new CanvasFontManager();
    private Boolean cachedMobileBrowser = null;

    @Override
    public boolean isMobileBrowser() {
        if (cachedMobileBrowser == null) {
            cachedMobileBrowser = detectMobileBrowser();
        }
        return cachedMobileBrowser;
    }

    @JSBody(script = "return /android|iphone|ipad|ipod|mobile|tablet/i.test(navigator.userAgent || '') && (navigator.maxTouchPoints > 0);")
    private static native boolean detectMobileBrowser();

    @Override
    public void updateDisplaySize() {
        // Browser canvas auto-resizes via WebApplication resize listener
    }

    @Override
    public boolean supportsFullScreen() {
        return isFullscreenSupported();
    }

    @Override
    public void updateSystemUI() {
        // Only enter/exit browser fullscreen if explicitly requested by user gesture
        if (SPDSettings.fullscreen()) {
            // Note: Browsers reject fullscreen requests outside user gestures; ignore errors silently
            if (!isCurrentlyFullscreen() && hasUserInteracted()) {
                requestBrowserFullscreen();
            }
        } else {
            if (isCurrentlyFullscreen()) {
                exitBrowserFullscreen();
            }
        }
    }

    @Override
    public boolean connectedToUnmeteredNetwork() {
        return true;
    }

    @Override
    public boolean supportsVibration() {
        return hasVibrateApi();
    }

    @Override
    public void vibrate(int millis) {
        browserVibrate(millis);
    }

    @Override
    public boolean openURI(String uri) {
        openNewTab(uri);
        return true;
    }

    // ==================== Canvas2D Font Overrides (FreeType completely bypassed!) ====================

    @Override
    public void setupFontGenerators(int pageSize, boolean systemFont) {
        this.pageSize = pageSize;
        this.systemfont = systemFont;
        fontManager.setup(pageSize, systemFont);
    }

    @Override
    protected FreeTypeFontGenerator getGeneratorForString(String input) {
        return null;
    }

    @Override
    public void resetGenerators(boolean setupAfter) {
        fontManager.reset(setupAfter);
    }

    @Override
    public void reloadGenerators() {
        fontManager.reload();
    }

    @Override
    public BitmapFont getFont(int size, String text, boolean flipped, boolean border) {
        return fontManager.getFont(size, text, flipped, border);
    }

    /**
     * Zero-regex replacement for DesktopPlatformSupport.splitforTextBlock.
     * Splits cleanly around: '\n', '_', '**', '(', ')', ' ' (if multiline), and CJK/Japanese chars.
     */
    @Override
    public String[] splitforTextBlock(String text, boolean multiline) {
        if (text == null || text.isEmpty()) {
            return new String[]{""};
        }
        ArrayList<String> tokens = new ArrayList<>();
        StringBuilder cur = new StringBuilder();
        int len = text.length();

        for (int i = 0; i < len; i++) {
            char c = text.charAt(i);

            // Check '**' two-char highlight token
            if (c == '*' && i + 1 < len && text.charAt(i + 1) == '*') {
                if (cur.length() > 0) {
                    tokens.add(cur.toString());
                    cur.setLength(0);
                }
                tokens.add("**");
                i++;
                continue;
            }

            boolean isSingleDelim = (c == '\n') || (c == '_') || (c == '(') || (c == ')')
                    || (multiline && c == ' ')
                    || CanvasFontManager.isCjkBreakableChar(c);

            if (isSingleDelim) {
                if (cur.length() > 0) {
                    tokens.add(cur.toString());
                    cur.setLength(0);
                }
                tokens.add(String.valueOf(c));
            } else {
                cur.append(c);
            }
        }
        if (cur.length() > 0) {
            tokens.add(cur.toString());
        }
        return tokens.toArray(new String[0]);
    }

    // ==================== Single-Threaded Hooks ====================

    @Override
    public boolean isSingleThreaded() {
        return true;
    }

    @Override
    public boolean isCurrentThreadActorThread() {
        return false;
    }

    @Override
    public void waitOnMonitor(Object monitor) {
        // Never called in single-threaded mode
    }

    @Override
    public void waitOnMonitor(Object monitor, long timeoutMs) {
        // Never called in single-threaded mode
    }

    @Override
    public void notifyMonitor(Object monitor) {
        // No-op in single-threaded mode
    }

    @Override
    public void notifyAllMonitor(Object monitor) {
        // No-op in single-threaded mode
    }

    @Override
    public Thread startThread(String name, Runnable task, boolean lowerPriorityOnSingleCore) {
        // Never called in single-threaded mode; returning null keeps java.lang.Thread unreachable
        return null;
    }

    @Override
    public void setCurrentThreadName(String name) {
        // No-op
    }

    @Override
    public void interruptThread(Thread t) {
        // No-op
    }

    @Override
    public boolean checkThreadInterrupted() {
        return false;
    }

    // ==================== Lazy Language & First-Paint Hooks ====================

    @Override
    public void prepareLanguage(String langCode, Runnable onReady) {
        WebAssetManager.ensureLanguagePack(langCode, onReady);
    }

    @Override
    public void onFirstFrameRendered() {
        WebAssetManager.hideLoadingUI();
        // Kick off non-blocking background fetch for sounds-pack (0.4MB) and splashes-pack (2.4MB)
        WebAssetManager.fetchAndUnpack("assets/sounds-pack.bin", () -> {
            if (Gdx.audio instanceof StreamingWebAudio) {
                ((StreamingWebAudio) Gdx.audio).preloadDecodedSoundsIfNeeded();
            }
        });
        WebAssetManager.fetchAndUnpack("assets/splashes-pack.bin", null);
    }

    // ==================== Live Spectate Hooks ====================

    @Override
    public boolean isSpectatorMode() {
        return WebLiveBridge.isSpectatorMode();
    }

    @Override
    public void onGameTurnReady() {
        WebLiveBridge.onGameTurnReady();
    }

    @Override
    public void onCharVisualEvent(String type, int actorId, int fromCell, int toCell, int color, int icon, String text) {
        WebLiveBridge.onCharVisualEvent(type, actorId, fromCell, toCell, color, icon, text);
    }

    // ==================== Browser JS Helpers ====================

    @JSBody(script = "return !!(document.fullscreenEnabled || document.webkitFullscreenEnabled);")
    private static native boolean isFullscreenSupported();

    @JSBody(script = "return !!(document.fullscreenElement || document.webkitFullscreenElement);")
    private static native boolean isCurrentlyFullscreen();

    @JSBody(script = "return !!(window.__shpdAudio && window.__shpdAudio.unlocked);")
    private static native boolean hasUserInteracted();

    @JSBody(script = ""
            + "try {"
            + "  var el = document.documentElement;"
            + "  if (el.requestFullscreen) { var p = el.requestFullscreen(); if (p && p.catch) p.catch(function(){}); }"
            + "  else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();"
            + "} catch(e) {}")
    private static native void requestBrowserFullscreen();

    @JSBody(script = ""
            + "try {"
            + "  if (document.exitFullscreen) { var p = document.exitFullscreen(); if (p && p.catch) p.catch(function(){}); }"
            + "  else if (document.webkitExitFullscreen) document.webkitExitFullscreen();"
            + "} catch(e) {}")
    private static native void exitBrowserFullscreen();

    @JSBody(script = "return !!(navigator && navigator.vibrate);")
    private static native boolean hasVibrateApi();

    @JSBody(params = {"ms"}, script = "try { if (navigator && navigator.vibrate) navigator.vibrate(ms); } catch(e) {}")
    private static native void browserVibrate(int ms);

    @JSBody(params = {"url"}, script = "try { window.open(url, '_blank', 'noopener,noreferrer'); } catch(e) {}")
    private static native void openNewTab(String url);
}

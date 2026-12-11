package com.shatteredpixel.shatteredpixeldungeon.web;

import com.badlogic.gdx.Gdx;
import com.github.xpenatan.gdx.teavm.backends.web.WebFastBootHelper;
import org.teavm.jso.JSBody;
import org.teavm.jso.JSFunctor;
import org.teavm.jso.JSObject;
import org.teavm.jso.typedarrays.Uint8Array;

import java.nio.charset.StandardCharsets;
import java.util.HashSet;

/**
 * Fast packed asset fetcher & unpacker for Web.
 * Unpacks binary packs ([int32 count]{[uint16 pathLen][utf8][int32 len][bytes]}*)
 * directly into gdx-teavm's InternalStorage in ~2ms, cutting 469 HTTP requests down to 2-3!
 */
public final class WebAssetManager {

    private static final HashSet<String> loadedPacks = new HashSet<>();

    @JSFunctor
    public interface BytesCallback extends JSObject {
        void onDone(Uint8Array data, boolean ok);
    }

    public static void fetchAndUnpack(final String packUrl, final Runnable onComplete) {
        if (loadedPacks.contains(packUrl)) {
            if (onComplete != null) onComplete.run();
            return;
        }
        fetchBytes(packUrl, (data, ok) -> {
            if (ok && data != null && data.getByteLength() >= 4) {
                unpackIntoInternalStorage(data);
                loadedPacks.add(packUrl);
            }
            if (onComplete != null) {
                onComplete.run();
            }
        });
    }

    public static void unpackIntoInternalStorage(Uint8Array buf) {
        int len = buf.getByteLength();
        if (len < 4) return;

        int pos = 0;
        int count = readIntBE(buf, pos);
        pos += 4;

        for (int i = 0; i < count && pos + 2 <= len; i++) {
            int pathLen = readUShortBE(buf, pos);
            pos += 2;
            if (pos + pathLen + 4 > len) break;

            byte[] pathBytes = new byte[pathLen];
            for (int j = 0; j < pathLen; j++) {
                pathBytes[j] = (byte) buf.get(pos + j);
            }
            pos += pathLen;
            String path = new String(pathBytes, StandardCharsets.UTF_8);

            int dataLen = readIntBE(buf, pos);
            pos += 4;
            if (pos + dataLen > len) break;

            byte[] dataBytes = new byte[dataLen];
            for (int j = 0; j < dataLen; j++) {
                dataBytes[j] = (byte) buf.get(pos + j);
            }
            pos += dataLen;

            WebFastBootHelper.putInternalFile(path, dataBytes);
        }
    }

    /** Registers fonts/pixel_font.ttf directly from already-unpacked RAM bytes (zero extra HTTP request). */
    public static void registerPixelFontFromInternal(final Runnable onDone) {
        if (!WebFastBootHelper.hasInternalFile("fonts/pixel_font.ttf")) {
            if (onDone != null) onDone.run();
            return;
        }
        byte[] bytes = Gdx.files.internal("fonts/pixel_font.ttf").readBytes();
        Uint8Array arr = new Uint8Array(bytes.length);
        for (int i = 0; i < bytes.length; i++) {
            arr.set(i, bytes[i]);
        }
        loadFontFace("SHPDPixelFont", arr, (ignored, ok) -> {
            if (onDone != null) onDone.run();
        });
    }

    /** Loads a language pack lazily if not yet in InternalStorage. */
    public static void ensureLanguagePack(String langCode, final Runnable onReady) {
        if (langCode == null || langCode.isEmpty() || "en".equals(langCode)) {
            onReady.run();
            return;
        }
        String normalized = "id".equals(langCode) ? "in" : langCode;
        final String url = "assets/lang/" + normalized + ".bin";
        if (loadedPacks.contains(url)) {
            onReady.run();
            return;
        }
        fetchAndUnpack(url, () -> Gdx.app.postRunnable(onReady));
    }

    /** Detects browser language code mapped to SPD's supported language pack codes. */
    public static String detectBrowserLanguageCode() {
        String raw = getBrowserLanguage();
        if (raw == null) return "en";
        String lower = raw.toLowerCase();
        if (lower.startsWith("zh-tw") || lower.startsWith("zh-hk") || lower.startsWith("zh-mo") || lower.contains("hant")) {
            return "zh-hant";
        }
        if (lower.startsWith("zh")) return "zh";
        if (lower.startsWith("ja")) return "ja";
        if (lower.startsWith("ko")) return "ko";
        if (lower.startsWith("ru")) return "ru";
        if (lower.startsWith("es")) return "es";
        if (lower.startsWith("pt")) return "pt";
        if (lower.startsWith("fr")) return "fr";
        if (lower.startsWith("de")) return "de";
        if (lower.startsWith("pl")) return "pl";
        if (lower.startsWith("it")) return "it";
        if (lower.startsWith("tr")) return "tr";
        if (lower.startsWith("vi")) return "vi";
        if (lower.startsWith("uk")) return "uk";
        if (lower.startsWith("id") || lower.startsWith("in")) return "in";
        if (lower.startsWith("cs")) return "cs";
        if (lower.startsWith("ar")) return "ar";
        if (lower.startsWith("nl")) return "nl";
        if (lower.startsWith("sv")) return "sv";
        if (lower.startsWith("hu")) return "hu";
        if (lower.startsWith("el")) return "el";
        if (lower.startsWith("be")) return "be";
        if (lower.startsWith("eo")) return "eo";
        return "en";
    }

    private static int readUShortBE(Uint8Array buf, int pos) {
        return ((buf.get(pos) & 0xFF) << 8) | (buf.get(pos + 1) & 0xFF);
    }

    private static int readIntBE(Uint8Array buf, int pos) {
        return ((buf.get(pos) & 0xFF) << 24)
                | ((buf.get(pos + 1) & 0xFF) << 16)
                | ((buf.get(pos + 2) & 0xFF) << 8)
                | (buf.get(pos + 3) & 0xFF);
    }

    // ==================== JS Bridges ====================

    @JSBody(params = {"url", "cb"}, script = ""
            + "fetch(url).then(function(resp) {"
            + "  if (!resp.ok) { cb(null, false); return null; }"
            + "  return resp.arrayBuffer();"
            + "}).then(function(ab) {"
            + "  if (ab) cb(new Uint8Array(ab), true);"
            + "}).catch(function(err) {"
            + "  console.warn('Asset fetch failed:', url, err);"
            + "  cb(null, false);"
            + "});")
    private static native void fetchBytes(String url, BytesCallback cb);

    @JSBody(params = {"family", "bytes", "cb"}, script = ""
            + "if (typeof FontFace === 'undefined' || !document.fonts) { cb(null, false); return; }"
            + "try {"
            + "  var copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);"
            + "  var face = new FontFace(family, copy);"
            + "  face.load().then(function(loaded) {"
            + "    document.fonts.add(loaded);"
            + "    cb(null, true);"
            + "  }).catch(function() { cb(null, false); });"
            + "} catch(e) { cb(null, false); }")
    private static native void loadFontFace(String family, Uint8Array bytes, BytesCallback cb);

    @JSBody(script = "return (navigator.language || navigator.userLanguage || 'en');")
    private static native String getBrowserLanguage();

    @JSBody(params = {"pct", "label"}, script = ""
            + "if (window.__shpdLoading) window.__shpdLoading.progress(pct, label);")
    public static native void updateLoadingUI(int pct, String label);

    @JSBody(script = ""
            + "if (window.__shpdLoading) window.__shpdLoading.hide();")
    public static native void hideLoadingUI();
}

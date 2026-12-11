package com.shatteredpixel.shatteredpixeldungeon.web;

import com.badlogic.gdx.graphics.Pixmap;
import com.badlogic.gdx.graphics.Texture;
import com.badlogic.gdx.graphics.g2d.Batch;
import com.badlogic.gdx.graphics.g2d.BitmapFont;
import com.badlogic.gdx.graphics.g2d.BitmapFontCache;
import com.badlogic.gdx.graphics.g2d.GlyphLayout;
import com.badlogic.gdx.graphics.g2d.TextureRegion;
import com.badlogic.gdx.utils.Array;
import org.teavm.jso.JSBody;

import java.util.HashMap;

/**
 * Browser-native HTML5 Canvas2D dynamic glyph rasterizer + WebGL texture atlas.
 * Replaces gdx-freetype + 4.15MB droid_sans.ttf with:
 *   - 0 bytes of FreeType Wasm
 *   - 0 bytes of CJK font download (uses native OS/browser system fonts via Canvas2D)
 *   - 65KB pixel_font.ttf loaded from core-pack.bin into document.fonts as "SHPDPixelFont"
 *   - Direct GPU-to-GPU upload via WebGL texSubImage2D(canvas) without getImageData stalls!
 *   - Immune to browser minimum-font-size clamping (scales down cleanly from 32px reference)
 *   - Safe multi-page atlas growth via dynamic BitmapFontCache refresh
 */
public class CanvasFontManager {

    private static final String PIXEL_FONT_FAMILY = "'SHPDPixelFont', monospace";
    private static final String SMOOTH_FONT_FAMILY =
            "'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans CJK SC', 'Apple SD Gothic Neo', 'Segoe UI', system-ui, sans-serif";

    private int pageSize = 2048;
    private boolean systemFont = false;

    private final Array<AtlasPage> pages = new Array<>();
    private final Array<TextureRegion> sharedRegions = new Array<>();
    private final HashMap<Integer, BitmapFont> fontCache = new HashMap<>();

    public void setup(int pageSize, boolean systemFont) {
        // Prefer 2048px pages on WebGL so thousands of CJK glyphs fit comfortably on Page 0
        int effectivePageSize = Math.max(1024, Math.min(2048, pageSize * 2));
        if (!fontCache.isEmpty() && this.pageSize == effectivePageSize && this.systemFont == systemFont) {
            return;
        }
        reset(false);
        this.pageSize = effectivePageSize;
        this.systemFont = systemFont;
        allocatePage();
    }

    public void reset(boolean setupAfter) {
        for (BitmapFont f : fontCache.values()) {
            f.setOwnsTexture(false);
            f.dispose();
        }
        fontCache.clear();
        for (int i = 0; i < pages.size; i++) {
            pages.get(i).texture.dispose();
        }
        pages.clear();
        sharedRegions.clear();
        if (setupAfter) {
            setup(pageSize, systemFont);
        }
    }

    public void reload() {
        reset(true);
    }

    public BitmapFont getFont(int size, String text, boolean flipped, boolean border) {
        // Match FreeTypeFontGenerator: size <= 0 returns null so shrink-to-fit loops always terminate!
        if (size <= 0) {
            return null;
        }
        if (pages.size == 0) {
            allocatePage();
        }
        boolean useSmooth = systemFont || needsSmoothFont(text);
        int key = (size << 3)
                | (useSmooth ? 4 : 0)
                | (flipped ? 2 : 0)
                | (border ? 1 : 0);

        BitmapFont cached = fontCache.get(key);
        if (cached != null) {
            return cached;
        }

        String fontFamily = useSmooth ? SMOOTH_FONT_FAMILY : PIXEL_FONT_FAMILY;
        WebBitmapFontData data = new WebBitmapFontData(size, fontFamily, useSmooth, flipped, border);
        BitmapFont font = new WebBitmapFont(data, sharedRegions);
        fontCache.put(key, font);
        return font;
    }

    public static boolean needsSmoothFont(String input) {
        if (input == null || input.isEmpty()) return false;
        int len = input.length();
        for (int i = 0; i < len; i++) {
            char c = input.charAt(i);
            if (isSmoothScriptChar(c)) {
                return true;
            }
        }
        return false;
    }

    public static boolean isSmoothScriptChar(char c) {
        // CJK Unified Ideographs, Symbols/Punctuation, Hiragana, Katakana, Halfwidth/Fullwidth, Hangul, Arabic
        return (c >= 0x3000 && c <= 0x30FF)
                || (c >= 0x4E00 && c <= 0x9FFF)
                || (c >= 0xAC00 && c <= 0xD7AF)
                || (c >= 0xFF00 && c <= 0xFFEF)
                || (c >= 0x0600 && c <= 0x06FF)
                || (c >= 0xFE70 && c <= 0xFEFF);
    }

    public static boolean isCjkBreakableChar(char c) {
        return (c >= 0x3000 && c <= 0x30FF)
                || (c >= 0x4E00 && c <= 0x9FFF)
                || (c >= 0xFF00 && c <= 0xFFEF);
    }

    private AtlasPage allocatePage() {
        Pixmap blank = new Pixmap(pageSize, pageSize, Pixmap.Format.RGBA8888);
        Texture tex = new Texture(blank);
        blank.dispose();
        tex.setFilter(Texture.TextureFilter.Linear, Texture.TextureFilter.Linear);
        tex.setWrap(Texture.TextureWrap.ClampToEdge, Texture.TextureWrap.ClampToEdge);
        com.watabou.glwrap.Texture.clear();

        int index = pages.size;
        AtlasPage page = new AtlasPage(index, tex, pageSize);
        pages.add(page);
        sharedRegions.add(new TextureRegion(tex));
        return page;
    }

    private AtlasPage packAndUpload(int glyphW, int glyphH, int[] outPos) {
        final int pad = 1;
        int needW = glyphW + pad;
        int needH = glyphH + pad;

        AtlasPage page = pages.peek();
        if (page.curX + needW > page.size) {
            page.curX = 1;
            page.curY += page.rowHeight + pad;
            page.rowHeight = 0;
        }
        if (page.curY + needH > page.size) {
            page = allocatePage();
        }

        int x = page.curX;
        int y = page.curY;
        page.curX += needW;
        if (needH > page.rowHeight) {
            page.rowHeight = needH;
        }

        // Bind page texture via libGDX, then upload scratch canvas straight to GPU!
        page.texture.bind();
        uploadGlyphCanvasToBoundTexture(x, y);
        com.watabou.glwrap.Texture.clear();

        outPos[0] = x;
        outPos[1] = y;
        return page;
    }

    /**
     * BitmapFont subclass that transparently rebuilds its BitmapFontCache if the shared
     * glyph atlas allocates an additional texture page, preventing ArrayIndexOutOfBoundsException.
     */
    private static final class WebBitmapFont extends BitmapFont {
        private BitmapFontCache dynamicCache;
        private int cachedPageCount;

        WebBitmapFont(BitmapFontData data, Array<TextureRegion> regions) {
            super(data, regions, true);
            setOwnsTexture(false);
            this.dynamicCache = newFontCache();
            this.cachedPageCount = regions.size;
        }

        @Override
        public GlyphLayout draw(Batch batch, CharSequence str, float x, float y) {
            if (getRegions().size != cachedPageCount) {
                dynamicCache = newFontCache();
                cachedPageCount = getRegions().size;
            }
            GlyphLayout layout = dynamicCache.setText(str, x, y);
            dynamicCache.draw(batch);
            return layout;
        }
    }

    private static final class AtlasPage {
        final int index;
        final Texture texture;
        final int size;
        int curX = 1;
        int curY = 1;
        int rowHeight = 0;

        AtlasPage(int index, Texture texture, int size) {
            this.index = index;
            this.texture = texture;
            this.size = size;
        }
    }

    private final class WebBitmapFontData extends BitmapFont.BitmapFontData {
        private final int pixelSize;
        private final String cssFont;
        private final float canvasScale;
        private final boolean smooth;
        private final boolean border;
        private final int borderPad;
        private final int baselineY;
        private final int capTop;
        private final int cellHeight;
        private final int[] tmpPos = new int[2];

        WebBitmapFontData(int size, String fontFamily, boolean smooth, boolean flipped, boolean border) {
            this.pixelSize = Math.max(1, size);
            this.smooth = smooth;
            this.border = border;
            this.flipped = flipped;

            // Slightly adjust CJK/smooth font optical size to match Shattered's FreeType proportions.
            // For small sizes (<16px), measure/draw from a 32px font scaled down via ctx.scale()
            // so Chrome's minimum-font-size setting can never prevent small text from shrinking!
            float targetPx = smooth ? Math.max(1f, pixelSize * 0.92f) : (float) pixelSize;
            if (targetPx < 16f) {
                this.cssFont = "32px " + fontFamily;
                this.canvasScale = targetPx / 32f;
            } else {
                this.cssFont = Math.round(targetPx) + "px " + fontFamily;
                this.canvasScale = 1f;
            }

            this.borderPad = Math.max(1, (int) Math.ceil(pixelSize / 10f));
            this.capHeight = Math.max(1f, Math.round(pixelSize * 0.75f));
            this.lineHeight = Math.max(1f, Math.round(pixelSize * 1.15f));
            this.ascent = Math.round(pixelSize * 0.15f);
            this.descent = -Math.round(pixelSize * 0.25f);
            this.down = flipped ? lineHeight : -lineHeight;
            this.spaceXadvance = Math.max(1f, Math.round(pixelSize * 0.35f));

            this.baselineY = Math.max(1, Math.round(pixelSize * 0.85f)) + borderPad;
            this.capTop = Math.max(0, baselineY - Math.round(capHeight));
            this.cellHeight = Math.max(2, Math.round(pixelSize * 1.15f)) + borderPad * 2;

            // Pre-initialize missing glyph so RenderedText never complains
            this.missingGlyph = createGlyph('\uFFFD');
            setGlyph('\uFFFD', this.missingGlyph);
        }

        @Override
        public BitmapFont.Glyph getGlyph(char ch) {
            BitmapFont.Glyph g = super.getGlyph(ch);
            if (g == null) {
                g = createGlyph(ch);
                setGlyph(ch, g);
            }
            return g;
        }

        private BitmapFont.Glyph createGlyph(char ch) {
            BitmapFont.Glyph g = new BitmapFont.Glyph();
            g.id = ch;

            if (ch == '\r' || ch == '\n') {
                g.width = 0;
                g.height = 0;
                g.xadvance = 0;
                return g;
            }

            if (ch == ' ' || ch == '\t') {
                int adv = Math.max(1, Math.round(measureCharAdvance(cssFont, " ") * canvasScale));
                g.width = 0;
                g.height = 0;
                g.xadvance = (ch == '\t') ? adv * 4 : adv;
                return g;
            }

            String s = String.valueOf(ch);
            float borderWidth = border ? Math.max(1.2f, pixelSize / 6.5f) : 0f;
            int advance = Math.max(1, Math.round(measureCharAdvance(cssFont, s) * canvasScale));
            int glyphW = Math.min(pageSize - 4, advance + borderPad * 2 + 2);
            int glyphH = Math.min(pageSize - 4, cellHeight);

            renderGlyphToCanvas(cssFont, canvasScale, s, glyphW, glyphH, borderPad, baselineY, borderWidth, border, !smooth);

            AtlasPage page = packAndUpload(glyphW, glyphH, tmpPos);
            g.page = page.index;
            g.srcX = tmpPos[0];
            g.srcY = tmpPos[1];
            g.width = glyphW;
            g.height = glyphH;
            g.xoffset = -borderPad;
            if (flipped) {
                g.yoffset = -capTop;
            } else {
                g.yoffset = -(glyphH - capTop);
            }
            g.xadvance = advance;

            setGlyphRegion(g, sharedRegions.get(page.index));
            return g;
        }
    }

    // ==================== JS Canvas2D + WebGL Upload Bridge ====================

    @JSBody(params = {"cssFont", "ch"}, script = ""
            + "var st = window.__shpdFont || (window.__shpdFont = {});"
            + "if (!st.canvas) {"
            + "  st.canvas = document.createElement('canvas');"
            + "  st.ctx = st.canvas.getContext('2d', { willReadFrequently: false });"
            + "}"
            + "st.ctx.font = cssFont;"
            + "var m = st.ctx.measureText(ch);"
            + "return m.width > 0 ? m.width : 4;")
    private static native float measureCharAdvance(String cssFont, String ch);

    @JSBody(params = {"cssFont", "scale", "ch", "w", "h", "padX", "baseY", "strokeW", "drawBorder", "crisp"}, script = ""
            + "var st = window.__shpdFont || (window.__shpdFont = {});"
            + "if (!st.canvas) {"
            + "  st.canvas = document.createElement('canvas');"
            + "  st.ctx = st.canvas.getContext('2d', { willReadFrequently: false });"
            + "}"
            + "var c = st.canvas;"
            + "if (c.width !== w) c.width = w;"
            + "if (c.height !== h) c.height = h;"
            + "var ctx = st.ctx;"
            + "ctx.setTransform(1, 0, 0, 1, 0, 0);"
            + "ctx.clearRect(0, 0, w, h);"
            + "ctx.scale(scale, scale);"
            + "ctx.font = cssFont;"
            + "ctx.textBaseline = 'alphabetic';"
            + "ctx.textAlign = 'left';"
            + "ctx.imageSmoothingEnabled = !crisp;"
            + "var sx = padX / scale;"
            + "var sy = baseY / scale;"
            + "if (drawBorder && strokeW > 0) {"
            + "  ctx.lineJoin = 'round';"
            + "  ctx.miterLimit = 2;"
            + "  ctx.lineWidth = strokeW / scale;"
            + "  ctx.strokeStyle = '#000000';"
            + "  ctx.strokeText(ch, sx, sy);"
            + "}"
            + "ctx.fillStyle = '#ffffff';"
            + "ctx.fillText(ch, sx, sy);"
            + "ctx.setTransform(1, 0, 0, 1, 0, 0);")
    private static native void renderGlyphToCanvas(
            String cssFont, float scale, String ch, int w, int h, int padX, int baseY,
            float strokeW, boolean drawBorder, boolean crisp);

    @JSBody(params = {"dstX", "dstY"}, script = ""
            + "var st = window.__shpdFont;"
            + "if (!st || !st.canvas) return;"
            + "if (!st.gl) {"
            + "  var gameCanvas = document.getElementById('canvas');"
            + "  st.gl = gameCanvas && (gameCanvas.getContext('webgl2') || gameCanvas.getContext('webgl'));"
            + "}"
            + "var gl = st.gl;"
            + "if (!gl) return;"
            + "gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);"
            + "gl.texSubImage2D(gl.TEXTURE_2D, 0, dstX, dstY, gl.RGBA, gl.UNSIGNED_BYTE, st.canvas);")
    private static native void uploadGlyphCanvasToBoundTexture(int dstX, int dstY);
}

package com.shatteredpixel.shatteredpixeldungeon.web;

import com.badlogic.gdx.ApplicationAdapter;
import com.badlogic.gdx.Files;
import com.badlogic.gdx.Gdx;
import com.badlogic.gdx.Preferences;
import com.github.xpenatan.gdx.teavm.backends.web.WebApplication;
import com.github.xpenatan.gdx.teavm.backends.web.WebFastBootHelper;
import com.shatteredpixel.shatteredpixeldungeon.SPDSettings;
import com.shatteredpixel.shatteredpixeldungeon.messages.Languages;
import com.watabou.utils.FileUtils;

import java.util.Locale;

/**
 * Ultra-fast preload listener that fetches ONLY 2-3 compact binary packs (~1MB total over the wire):
 *   1. assets/core-pack.bin   (all sprites, UI, effects, environment, gdx skin, pixel_font.ttf -> ~0.64MB)
 *   2. assets/lang/en.bin     (English fallback strings -> ~160KB gzip)
 *   3. assets/lang/<lang>.bin (active user/browser language strings, e.g. zh -> ~200KB gzip)
 * Then immediately boots ShatteredPixelDungeon on the very next frame (skipping gdx-teavm's 60-frame delay)!
 */
public class FastPreloadListener extends ApplicationAdapter {

    private int pendingTasks = 0;
    private int totalTasks = 0;
    private boolean finished = false;
    private boolean started = false;

    @Override
    public void create() {
        WebFastBootHelper.skipStartupFrameDelay();

        // Configure Preferences and FileUtils BEFORE ShatteredPixelDungeon initializes!
        Preferences prefs = Gdx.app.getPreferences(SPDSettings.DEFAULT_PREFS_FILE);
        SPDSettings.set(prefs);
        FileUtils.setDefaultFileProperties(Files.FileType.Local, "");

        // Determine active language (saved pref takes priority, otherwise match browser language)
        String savedLang = prefs.getString(SPDSettings.KEY_LANG, "");
        String activeLangCode;
        if (savedLang != null && !savedLang.isEmpty()) {
            activeLangCode = savedLang;
        } else {
            activeLangCode = WebAssetManager.detectBrowserLanguageCode();
            // Persist detected browser language as default if it matches a supported language
            if (!"en".equals(activeLangCode)) {
                prefs.putString(SPDSettings.KEY_LANG, activeLangCode);
                prefs.flush();
            }
        }

        // Default fullscreen to false on first web boot so browser doesn't reject fullscreen request
        if (!prefs.contains(SPDSettings.KEY_FULLSCREEN)) {
            prefs.putBoolean(SPDSettings.KEY_FULLSCREEN, false);
            prefs.flush();
        }

        boolean needSecondLang = activeLangCode != null && !activeLangCode.isEmpty() && !"en".equals(activeLangCode);
        String normalizedLang = "id".equals(activeLangCode) ? "in" : activeLangCode;

        totalTasks = needSecondLang ? 3 : 2;
        pendingTasks = totalTasks;
        started = true;

        WebAssetManager.updateLoadingUI(35, "Loading core assets...");

        // 1. Fetch core-pack.bin + register pixel font from RAM bytes
        WebAssetManager.fetchAndUnpack("assets/core-pack.bin", () -> {
            WebAssetManager.registerPixelFontFromInternal(this::onTaskComplete);
        });

        // 2. Fetch English base strings
        WebAssetManager.fetchAndUnpack("assets/lang/en.bin", this::onTaskComplete);

        // 3. Fetch active locale strings (if non-English)
        if (needSecondLang) {
            WebAssetManager.fetchAndUnpack("assets/lang/" + normalizedLang + ".bin", this::onTaskComplete);
        }
    }

    private void onTaskComplete() {
        pendingTasks--;
        int done = totalTasks - pendingTasks;
        int pct = 35 + (int) ((done / (float) totalTasks) * 55);
        WebAssetManager.updateLoadingUI(pct, "Starting dungeon...");

        if (pendingTasks <= 0 && !finished) {
            finished = true;
            WebApplication.get().setPreloadReady();
        }
    }

    @Override
    public void render() {
        WebFastBootHelper.skipStartupFrameDelay();
        if (started && pendingTasks <= 0 && !finished) {
            finished = true;
            WebApplication.get().setPreloadReady();
        }
    }
}

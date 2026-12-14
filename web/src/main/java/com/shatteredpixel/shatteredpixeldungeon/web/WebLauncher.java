package com.shatteredpixel.shatteredpixeldungeon.web;

import com.github.xpenatan.gdx.teavm.backends.web.WebApplicationConfiguration;
import com.github.xpenatan.gdx.teavm.backends.web.WebFastBootHelper;
import com.shatteredpixel.shatteredpixeldungeon.ShatteredPixelDungeon;
import com.shatteredpixel.shatteredpixeldungeon.services.news.News;
import com.shatteredpixel.shatteredpixeldungeon.services.news.NewsImpl;
import com.shatteredpixel.shatteredpixeldungeon.services.updates.UpdateImpl;
import com.shatteredpixel.shatteredpixeldungeon.services.updates.Updates;
import com.watabou.noosa.Game;
import com.watabou.utils.Bundle;
import com.watabou.utils.Reflection;

/**
 * Web entry point for Shattered Pixel Dungeon (TeaVM JS & WasmGC).
 */
public class WebLauncher {

    public static void main(String[] args) {
        WebAssetManager.updateLoadingUI(25, "Initializing engine...");

        // Install compile-time generated reflection registry (zero reflection failures & native speed)
        Reflection.provider = new WebReflectionProvider();

        // Store saves as uncompressed JSON in IndexedDB for instant, stutter-free saves
        // (Bundle.read still transparently reads GZIP-compressed desktop .dat saves!)
        Bundle.compressByDefault = false;

        Game.version = "4.0.3-WEB";
        Game.versionCode = 932;

        if (UpdateImpl.supportsUpdates()) {
            Updates.service = UpdateImpl.getUpdateService();
        }
        if (NewsImpl.supportsNews()) {
            News.service = NewsImpl.getNewsService();
        }

        WebApplicationConfiguration config = new WebApplicationConfiguration();
        config.canvasID = "canvas";
        // Auto-size to fill browser viewport cleanly
        config.width = 0;
        config.height = 0;
        config.usePhysicalPixels = true;
        config.useGL30 = true;
        config.antialiasing = false;
        config.alpha = false;
        config.stencil = false;
        config.powerPreference = "high-performance";
        config.storagePrefix = "shpd_web";
        config.localStoragePrefix = "shpd_web_saves";

        ShatteredPixelDungeon game = new ShatteredPixelDungeon(new WebPlatformSupport()) {
            @Override
            public void create() {
                // Skip gdx-teavm's 60-frame startup wait so TitleScene renders on frame 1!
                WebFastBootHelper.skipStartupFrameDelay();
                WebLiveBridge.init();
                super.create();
            }

            @Override
            protected void update() {
                super.update();
                WebLiveBridge.tick();
            }
        };

        new ShpdWebApplication(game, new FastPreloadListener(), config);
    }
}

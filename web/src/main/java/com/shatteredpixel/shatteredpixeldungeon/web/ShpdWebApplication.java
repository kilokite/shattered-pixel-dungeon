package com.shatteredpixel.shatteredpixeldungeon.web;

import com.badlogic.gdx.ApplicationListener;
import com.badlogic.gdx.Gdx;
import com.github.xpenatan.gdx.teavm.backends.web.WebApplication;
import com.github.xpenatan.gdx.teavm.backends.web.WebApplicationConfiguration;

/**
 * Custom WebApplication subclass that replaces gdx-teavm's default Howler.js audio
 * (which requires preloading 17.6MB of .ogg music into memory and downloading howler.js)
 * with StreamingWebAudio (zero-preload HTML5 streaming music + WebAudio SFX).
 */
public class ShpdWebApplication extends WebApplication {

    public ShpdWebApplication(ApplicationListener appListener, ApplicationListener preloadListener, WebApplicationConfiguration config) {
        super(appListener, preloadListener, config);
    }

    @Override
    protected void initAudio() {
        // Install our zero-preload streaming WebAudio immediately without fetching howler.js!
        Gdx.audio = new StreamingWebAudio();
    }
}

package com.shatteredpixel.shatteredpixeldungeon.web;

import com.github.xpenatan.gdx.teavm.backends.shared.config.reflection.GdxReflectionHelper;
import org.teavm.extension.Autoregistered;
import org.teavm.extension.spi.reflection.SimpleReflectionPolicy;

/**
 * Minimal TeaVM reflection policy for libGDX internal Skin / Json (used by TextInput).
 * All game classes are instantiated via compile-time generated WebReflectionRegistry.
 */
@Autoregistered
public class WebReflectionPolicy extends SimpleReflectionPolicy {
    @Override
    protected void setup() {
        GdxReflectionHelper.applyDefaults(this::selectClasses);
    }
}

package com.shatteredpixel.shatteredpixeldungeon.web;

import com.badlogic.gdx.Audio;
import com.badlogic.gdx.audio.AudioDevice;
import com.badlogic.gdx.audio.AudioRecorder;
import com.badlogic.gdx.audio.Music;
import com.badlogic.gdx.audio.Sound;
import com.badlogic.gdx.files.FileHandle;
import com.badlogic.gdx.utils.GdxRuntimeException;
import com.github.xpenatan.gdx.teavm.backends.web.WebAudio;
import com.github.xpenatan.gdx.teavm.backends.web.WebFastBootHelper;
import org.teavm.jso.JSBody;
import org.teavm.jso.JSFunctor;
import org.teavm.jso.JSObject;
import org.teavm.jso.typedarrays.Uint8Array;

import java.util.HashMap;

/**
 * High-performance zero-preload WebAudio backend:
 * - Music streams directly on demand via HTML5 <audio> (0 bytes preloaded at startup!).
 * - Sound effects decode lazily via Web Audio API from unpacked sounds-pack.bin or fetch fallback.
 * - Handles browser autoplay restrictions smoothly by unlocking on first user gesture.
 * - Safely accepts null in setOnCompletionListener(null).
 */
public class StreamingWebAudio implements WebAudio {

    private final HashMap<String, WebSfxSound> soundCache = new HashMap<>();

    public StreamingWebAudio() {
        initAudioUnlockHooks();
    }

    @Override
    public AudioDevice newAudioDevice(int samplingRate, boolean isMono) {
        throw new GdxRuntimeException("AudioDevice not supported on web");
    }

    @Override
    public AudioRecorder newAudioRecorder(int samplingRate, boolean isMono) {
        throw new GdxRuntimeException("AudioRecorder not supported on web");
    }

    @Override
    public Sound newSound(FileHandle fileHandle) {
        String path = fileHandle.path();
        WebSfxSound existing = soundCache.get(path);
        if (existing != null) {
            return existing;
        }
        WebSfxSound sound = new WebSfxSound(path);
        soundCache.put(path, sound);
        return sound;
    }

    @Override
    public Music newMusic(FileHandle file) {
        return new StreamingWebMusic(file.path());
    }

    @Override
    public boolean switchOutputDevice(String deviceIdentifier) {
        return true;
    }

    @Override
    public String[] getAvailableOutputDevices() {
        return new String[0];
    }

    @Override
    public void dispose() {
        soundCache.clear();
    }

    /** Called once sounds-pack.bin finishes downloading in the background. */
    public void preloadDecodedSoundsIfNeeded() {
        for (WebSfxSound s : soundCache.values()) {
            s.ensureDecoded();
        }
    }

    // ==================== Streaming HTML5 Music ====================

    private static class StreamingWebMusic implements Music {
        private final JSObject handle;
        private OnCompletionListener completionListener;

        StreamingWebMusic(String assetPath) {
            String url = "assets/" + assetPath;
            this.handle = createMusicHandle(url, () -> {
                if (completionListener != null) {
                    completionListener.onCompletion(StreamingWebMusic.this);
                }
            });
        }

        @Override
        public void play() {
            musicPlay(handle);
        }

        @Override
        public void pause() {
            musicPause(handle);
        }

        @Override
        public void stop() {
            musicStop(handle);
        }

        @Override
        public boolean isPlaying() {
            return musicIsPlaying(handle);
        }

        @Override
        public void setLooping(boolean isLooping) {
            musicSetLooping(handle, isLooping);
        }

        @Override
        public boolean isLooping() {
            return musicIsLooping(handle);
        }

        @Override
        public void setVolume(float volume) {
            musicSetVolume(handle, Math.max(0f, Math.min(1f, volume)));
        }

        @Override
        public float getVolume() {
            return musicGetVolume(handle);
        }

        @Override
        public void setPan(float pan, float volume) {
            setVolume(volume);
        }

        @Override
        public void setPosition(float position) {
            musicSetPosition(handle, position);
        }

        @Override
        public float getPosition() {
            return musicGetPosition(handle);
        }

        @Override
        public void dispose() {
            completionListener = null;
            musicDispose(handle);
        }

        @Override
        public void setOnCompletionListener(OnCompletionListener listener) {
            this.completionListener = listener;
        }
    }

    // ==================== Web Audio API SFX ====================

    private static class WebSfxSound implements Sound {
        private final String assetPath;
        private final JSObject handle;
        private boolean decodeRequested = false;

        WebSfxSound(String assetPath) {
            this.assetPath = assetPath;
            this.handle = createSfxHandle();
            ensureDecoded();
        }

        void ensureDecoded() {
            if (decodeRequested) return;
            if (WebFastBootHelper.hasInternalFile(assetPath)) {
                decodeRequested = true;
                byte[] bytes = com.badlogic.gdx.Gdx.files.internal(assetPath).readBytes();
                Uint8Array arr = new Uint8Array(bytes.length);
                for (int i = 0; i < bytes.length; i++) {
                    arr.set(i, bytes[i]);
                }
                decodeSfxFromBytes(handle, arr);
            }
        }

        private void ensureLoadedOrFetch() {
            if (!decodeRequested) {
                ensureDecoded();
                if (!decodeRequested) {
                    decodeRequested = true;
                    decodeSfxFromUrl(handle, "assets/" + assetPath);
                }
            }
        }

        @Override
        public long play() {
            return play(1f, 1f, 0f);
        }

        @Override
        public long play(float volume) {
            return play(volume, 1f, 0f);
        }

        @Override
        public long play(float volume, float pitch, float pan) {
            ensureLoadedOrFetch();
            return sfxPlay(handle, volume, pitch, pan, false);
        }

        @Override
        public long loop() {
            return loop(1f, 1f, 0f);
        }

        @Override
        public long loop(float volume) {
            return loop(volume, 1f, 0f);
        }

        @Override
        public long loop(float volume, float pitch, float pan) {
            ensureLoadedOrFetch();
            return sfxPlay(handle, volume, pitch, pan, true);
        }

        @Override
        public void stop() {
            sfxStopAll(handle);
        }

        @Override
        public void pause() {
            // Short SFX don't need suspend beyond global AudioContext
        }

        @Override
        public void resume() {
        }

        @Override
        public void dispose() {
            sfxStopAll(handle);
        }

        @Override
        public void stop(long soundId) {
            sfxStopOne(handle, (int) soundId);
        }

        @Override
        public void pause(long soundId) {
            sfxStopOne(handle, (int) soundId);
        }

        @Override
        public void resume(long soundId) {
        }

        @Override
        public void setLooping(long soundId, boolean looping) {
        }

        @Override
        public void setPitch(long soundId, float pitch) {
        }

        @Override
        public void setVolume(long soundId, float volume) {
        }

        @Override
        public void setPan(long soundId, float pan, float volume) {
        }
    }

    // ==================== JS Audio Bridge ====================

    @JSFunctor
    public interface EndCallback extends JSObject {
        void onEnded();
    }

    @JSBody(script = ""
            + "if (!window.__shpdAudio) {"
            + "  var AC = window.AudioContext || window.webkitAudioContext;"
            + "  var state = {"
            + "    ctx: null,"
            + "    unlocked: false,"
            + "    pendingMusic: null,"
            + "    nextId: 1,"
            + "    getCtx: function() {"
            + "      if (!state.ctx && AC) { state.ctx = new AC(); }"
            + "      return state.ctx;"
            + "    },"
            + "    unlock: function() {"
            + "      state.unlocked = true;"
            + "      var c = state.getCtx();"
            + "      if (c && c.state === 'suspended') { try { c.resume(); } catch(e) {} }"
            + "      if (state.pendingMusic && state.pendingMusic.wantPlay && !state.pendingMusic.disposed) {"
            + "        var p = state.pendingMusic.el.play();"
            + "        if (p && p.catch) p.catch(function(){});"
            + "      }"
            + "    }"
            + "  };"
            + "  window.__shpdAudio = state;"
            + "  var evts = ['pointerdown', 'keydown', 'touchstart', 'click'];"
            + "  evts.forEach(function(e){ window.addEventListener(e, state.unlock, { passive: true }); });"
            + "}")
    private static native void initAudioUnlockHooks();

    @JSBody(params = {"url", "onEnd"}, script = ""
            + "var el = new Audio();"
            + "el.preload = 'none';"
            + "el.src = url;"
            + "var h = { el: el, wantPlay: false, disposed: false, vol: 1.0 };"
            + "el.addEventListener('ended', function() {"
            + "  if (!h.disposed && !el.loop) { h.wantPlay = false; onEnd(); }"
            + "});"
            + "return h;")
    private static native JSObject createMusicHandle(String url, EndCallback onEnd);

    @JSBody(params = {"h"}, script = ""
            + "if (h.disposed) return;"
            + "h.wantPlay = true;"
            + "window.__shpdAudio.pendingMusic = h;"
            + "var p = h.el.play();"
            + "if (p && p.catch) { p.catch(function(){}); }")
    private static native void musicPlay(JSObject h);

    @JSBody(params = {"h"}, script = "h.wantPlay = false; try { h.el.pause(); } catch(e) {}")
    private static native void musicPause(JSObject h);

    @JSBody(params = {"h"}, script = ""
            + "h.wantPlay = false;"
            + "try { h.el.pause(); h.el.currentTime = 0; } catch(e) {}")
    private static native void musicStop(JSObject h);

    @JSBody(params = {"h"}, script = "return !h.disposed && (!h.el.paused || h.wantPlay);")
    private static native boolean musicIsPlaying(JSObject h);

    @JSBody(params = {"h", "loop"}, script = "h.el.loop = !!loop;")
    private static native void musicSetLooping(JSObject h, boolean loop);

    @JSBody(params = {"h"}, script = "return !!h.el.loop;")
    private static native boolean musicIsLooping(JSObject h);

    @JSBody(params = {"h", "vol"}, script = "h.vol = vol; try { h.el.volume = vol; } catch(e) {}")
    private static native void musicSetVolume(JSObject h, float vol);

    @JSBody(params = {"h"}, script = "return h.vol;")
    private static native float musicGetVolume(JSObject h);

    @JSBody(params = {"h", "pos"}, script = "try { h.el.currentTime = pos; } catch(e) {}")
    private static native void musicSetPosition(JSObject h, float pos);

    @JSBody(params = {"h"}, script = "return h.el.currentTime || 0;")
    private static native float musicGetPosition(JSObject h);

    @JSBody(params = {"h"}, script = ""
            + "h.disposed = true; h.wantPlay = false;"
            + "try { h.el.pause(); h.el.removeAttribute('src'); h.el.load(); } catch(e) {}")
    private static native void musicDispose(JSObject h);

    @JSBody(script = "return { buf: null, active: {} };")
    private static native JSObject createSfxHandle();

    @JSBody(params = {"h", "bytes"}, script = ""
            + "var c = window.__shpdAudio && window.__shpdAudio.getCtx();"
            + "if (!c) return;"
            + "var copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);"
            + "try { c.decodeAudioData(copy, function(decoded){ h.buf = decoded; }, function(){}); } catch(e) {}")
    private static native void decodeSfxFromBytes(JSObject h, Uint8Array bytes);

    @JSBody(params = {"h", "url"}, script = ""
            + "var c = window.__shpdAudio && window.__shpdAudio.getCtx();"
            + "if (!c) return;"
            + "fetch(url).then(function(r){ return r.ok ? r.arrayBuffer() : null; }).then(function(ab){"
            + "  if (ab) c.decodeAudioData(ab, function(decoded){ h.buf = decoded; }, function(){});"
            + "}).catch(function(){});")
    private static native void decodeSfxFromUrl(JSObject h, String url);

    @JSBody(params = {"h", "vol", "pitch", "pan", "loop"}, script = ""
            + "var st = window.__shpdAudio;"
            + "if (!st || !h.buf) return -1;"
            + "var c = st.getCtx();"
            + "if (!c || c.state !== 'running') return -1;"
            + "try {"
            + "  var src = c.createBufferSource();"
            + "  src.buffer = h.buf;"
            + "  src.loop = !!loop;"
            + "  if (pitch > 0) src.playbackRate.value = pitch;"
            + "  var gain = c.createGain();"
            + "  gain.gain.value = Math.max(0, Math.min(2, vol));"
            + "  if (c.createStereoPanner && pan !== 0) {"
            + "    var p = c.createStereoPanner();"
            + "    p.pan.value = Math.max(-1, Math.min(1, pan));"
            + "    src.connect(gain); gain.connect(p); p.connect(c.destination);"
            + "  } else {"
            + "    src.connect(gain); gain.connect(c.destination);"
            + "  }"
            + "  var id = st.nextId++;"
            + "  h.active[id] = src;"
            + "  src.onended = function(){ delete h.active[id]; };"
            + "  src.start(0);"
            + "  return id;"
            + "} catch(e) { return -1; }")
    private static native int sfxPlay(JSObject h, float vol, float pitch, float pan, boolean loop);

    @JSBody(params = {"h", "id"}, script = ""
            + "var s = h.active[id];"
            + "if (s) { try { s.stop(); } catch(e) {} delete h.active[id]; }")
    private static native void sfxStopOne(JSObject h, int id);

    @JSBody(params = {"h"}, script = ""
            + "for (var k in h.active) { try { h.active[k].stop(); } catch(e) {} }"
            + "h.active = {};")
    private static native void sfxStopAll(JSObject h);
}

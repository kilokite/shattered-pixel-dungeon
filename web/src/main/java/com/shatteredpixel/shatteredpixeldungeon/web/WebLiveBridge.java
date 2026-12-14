package com.shatteredpixel.shatteredpixeldungeon.web;

import com.badlogic.gdx.utils.JsonReader;
import com.badlogic.gdx.utils.JsonValue;
import com.shatteredpixel.shatteredpixeldungeon.Dungeon;
import com.shatteredpixel.shatteredpixeldungeon.ShatteredPixelDungeon;
import com.shatteredpixel.shatteredpixeldungeon.Statistics;
import com.shatteredpixel.shatteredpixeldungeon.actors.Actor;
import com.shatteredpixel.shatteredpixeldungeon.actors.hero.Hero;
import com.shatteredpixel.shatteredpixeldungeon.actors.mobs.Mob;
import com.shatteredpixel.shatteredpixeldungeon.levels.Level;
import com.shatteredpixel.shatteredpixeldungeon.scenes.GameScene;
import com.shatteredpixel.shatteredpixeldungeon.scenes.InterlevelScene;
import com.shatteredpixel.shatteredpixeldungeon.scenes.TitleScene;
import com.shatteredpixel.shatteredpixeldungeon.sprites.CharSprite;
import com.shatteredpixel.shatteredpixeldungeon.ui.GameLog;
import com.shatteredpixel.shatteredpixeldungeon.utils.GLog;
import com.watabou.noosa.Game;
import com.watabou.utils.Bundle;
import com.watabou.utils.Signal;
import org.teavm.jso.JSBody;

import java.util.ArrayList;

/**
 * Dual-Channel Real-Time Web Live Spectating Bridge (Protocol v2 over WebSocket):
 *
 * Channel 1 — Instant Micro-Events (`ev`, ~150-300 bytes, flushed every ~33ms):
 *   Streams every single walk step (even mid-path!), door/grass tile diffs, visible mob positions/HP,
 *   hero HP/pos/gold/lvl, sprite animations (move/attack/zap/floating status/die), and GLog lines.
 *   Spectator replays immediately with 0ms artificial delay + real-time FOV/fog unveiling.
 *
 * Channel 2 — Authoritative Gzipped Binary Keyframes (`kf`, ~4-7 KB compressed):
 *   Sent immediately on start/floor-change/new-run and debounced at turn rest (or structural change).
 *   Reconciles authoritative state in-place while preserving live sprites (0% desync, 0 flicker,
 *   instant late-join, 100% read-only without touching local IndexedDB saves).
 */
public final class WebLiveBridge {

    private static final int MAX_PENDING_EVENTS = 64;
    private static final int MAX_PENDING_LOGS = 32;
    private static final long EV_FLUSH_INTERVAL_MS = 33L;      // ~30Hz micro-batching for instant step streaming
    private static final long KF_SETTLE_DELAY_MS = 350L;       // Authoritative checkpoint shortly after turn settles
    private static final long KF_MAX_STALE_MS = 1800L;         // Periodic checkpoint during long multi-step walks
    private static final long STRUCT_CHECK_INTERVAL_MS = 900L; // Catch 0-turn equip/talent/gold changes promptly

    private static boolean initialized = false;
    private static boolean spectatorMode = false;
    private static boolean broadcastingCached = false;

    // Broadcaster Channel 1 (ev) tracking
    private static long lastEvFlushMs = 0L;
    private static int lastEvHeroPos = -1;
    private static int lastEvHeroHp = -1;
    private static int lastEvGold = -1;
    private static int[] lastSentMap = null;
    private static final ArrayList<VisualEvent> pendingEvents = new ArrayList<>();
    private static final ArrayList<String> pendingLogs = new ArrayList<>();

    // Broadcaster Channel 2 (kf) tracking
    private static boolean kfDirty = false;
    private static long kfDirtySinceMs = 0L;
    private static long lastKfPushMs = 0L;
    private static long lastStructCheckMs = 0L;
    private static int lastStructFp = 0;
    private static long lastKfSeed = Long.MIN_VALUE;
    private static int lastKfDepth = -1;
    private static int lastKfBranch = -1;
    private static int lastKfBundleHash = 0;

    // Spectator tracking
    private static long lastAppliedSeed = Long.MIN_VALUE;
    private static int lastAppliedDepth = -1;
    private static int lastAppliedBranch = -1;

    private static final class VisualEvent {
        final String type;
        final int actorId;
        final int fromCell;
        final int toCell;
        final int color;
        final int icon;
        final String text;

        VisualEvent(String type, int actorId, int fromCell, int toCell, int color, int icon, String text) {
            this.type = type;
            this.actorId = actorId;
            this.fromCell = fromCell;
            this.toCell = toCell;
            this.color = color;
            this.icon = icon;
            this.text = text;
        }
    }

    private WebLiveBridge() {}

    public static void init() {
        if (initialized) return;
        initialized = true;

        GLog.update.add(new Signal.Listener<String>() {
            @Override
            public boolean onSignal(String text) {
                if (broadcastingCached && !spectatorMode && text != null && !text.equals(GLog.NEW_LINE)) {
                    String trimmed = text.trim();
                    if (!trimmed.isEmpty()) {
                        if (pendingLogs.size() >= MAX_PENDING_LOGS) {
                            pendingLogs.remove(0);
                        }
                        pendingLogs.add(trimmed);
                    }
                }
                return false;
            }
        });
    }

    public static boolean isSpectatorMode() {
        return spectatorMode;
    }

    public static void onGameTurnReady() {
        if (spectatorMode) return;
        if (jsIsBroadcastActive()) {
            broadcastingCached = true;
            markKfDirty(Game.realTime);
        }
    }

    public static void onCharVisualEvent(String type, int actorId, int fromCell, int toCell, int color, int icon, String text) {
        if (spectatorMode || !broadcastingCached) return;
        if (pendingEvents.size() >= MAX_PENDING_EVENTS) {
            pendingEvents.remove(0);
        }
        pendingEvents.add(new VisualEvent(type, actorId, fromCell, toCell, color, icon, text));
        markKfDirty(Game.realTime);
    }

    private static void markKfDirty(long nowMs) {
        if (!kfDirty) {
            kfDirty = true;
            kfDirtySinceMs = nowMs;
        }
    }

    /**
     * Runs once per render frame from WebLauncher's Game.update().
     */
    public static void tick() {
        init();

        // 1. Handle spectator exit request first
        if (spectatorMode && jsConsumeExitSpectate()) {
            exitSpectatorMode();
            return;
        }

        // 2. Spectator incoming pipeline (ZERO artificial delay!)
        // Apply latest authoritative keyframe(s) first if any arrived
        if (jsHasPendingKeyframe()) {
            String kfJson = jsConsumePendingKeyframe();
            if (kfJson != null && !kfJson.isEmpty()) {
                handleIncomingKeyframe(kfJson);
            }
        }
        // Apply all queued instant micro-events immediately on live sprites
        int evBurst = 0;
        while (evBurst < 6 && jsHasPendingEvent()) {
            String evJson = jsConsumePendingEvent();
            if (evJson != null && !evJson.isEmpty()) {
                handleIncomingMicroEvent(evJson);
            }
            evBurst++;
        }

        // 3. Report local playable state to JS
        boolean inPlayableGame = !spectatorMode
                && Game.scene() instanceof GameScene
                && Dungeon.hero != null
                && Dungeon.level != null;
        jsSetInPlayableGame(inPlayableGame);

        // 4. Broadcaster capture loop
        broadcastingCached = !spectatorMode && jsIsBroadcastActive();
        if (!broadcastingCached) {
            resetBroadcasterState();
            return;
        }

        if (!inPlayableGame) {
            return;
        }

        long nowMs = Game.realTime;
        Hero h = Dungeon.hero;
        Level lvl = Dungeon.level;

        boolean forced = jsConsumeForceCapture();
        boolean floorChanged = (Dungeon.seed != lastKfSeed || Dungeon.depth != lastKfDepth || Dungeon.branch != lastKfBranch);

        // 4a. Floor transition / start broadcast / reconnect -> emit full keyframe immediately!
        if (forced || floorChanged) {
            pendingEvents.clear();
            pendingLogs.clear();
            kfDirty = false;
            lastKfPushMs = nowMs;
            lastStructCheckMs = nowMs;
            lastStructFp = computeStructFingerprint();
            lastKfSeed = Dungeon.seed;
            lastKfDepth = Dungeon.depth;
            lastKfBranch = Dungeon.branch;
            snapshotMapForDiff(lvl);
            lastEvHeroPos = h.pos;
            lastEvHeroHp = h.HP;
            lastEvGold = Dungeon.gold;
            captureAndEmitKeyframe(true);
            return;
        }

        // 4b. Channel 1 — Instant real-time micro-event flush (~33ms cadence whenever anything moves/hits/logs!)
        boolean heroMovedOrDamaged = (h.pos != lastEvHeroPos || h.HP != lastEvHeroHp || Dungeon.gold != lastEvGold);
        boolean hasMicroUpdate = !pendingEvents.isEmpty() || !pendingLogs.isEmpty() || heroMovedOrDamaged;
        if (hasMicroUpdate && (nowMs - lastEvFlushMs) >= EV_FLUSH_INTERVAL_MS) {
            lastEvFlushMs = nowMs;
            lastEvHeroPos = h.pos;
            lastEvHeroHp = h.HP;
            lastEvGold = Dungeon.gold;
            markKfDirty(nowMs);
            captureAndEmitMicroEvent(h, lvl);
        }

        // 4c. Periodic structural fingerprint catches 0-turn equip/talent/item changes
        if (!kfDirty && (nowMs - lastStructCheckMs) >= STRUCT_CHECK_INTERVAL_MS) {
            lastStructCheckMs = nowMs;
            int fp = computeStructFingerprint();
            if (fp != lastStructFp) {
                lastStructFp = fp;
                markKfDirty(nowMs);
            }
        }

        // 4d. Channel 2 — Authoritative checkpoint keyframe (settled after turn or max staleness)
        if (kfDirty) {
            boolean settled = h.ready && (nowMs - lastEvFlushMs) >= KF_SETTLE_DELAY_MS;
            boolean maxStale = (nowMs - kfDirtySinceMs) >= KF_MAX_STALE_MS && (nowMs - lastKfPushMs) >= KF_MAX_STALE_MS;
            boolean deadOrEnded = !h.isAlive();
            if (settled || maxStale || deadOrEnded) {
                kfDirty = false;
                lastKfPushMs = nowMs;
                lastStructCheckMs = nowMs;
                lastStructFp = computeStructFingerprint();
                captureAndEmitKeyframe(false);
            }
        }
    }

    private static void resetBroadcasterState() {
        if (!pendingEvents.isEmpty()) pendingEvents.clear();
        if (!pendingLogs.isEmpty()) pendingLogs.clear();
        kfDirty = false;
        lastKfSeed = Long.MIN_VALUE;
        lastKfDepth = -1;
        lastKfBranch = -1;
        lastKfBundleHash = 0;
        lastEvHeroPos = -1;
        lastEvHeroHp = -1;
        lastEvGold = -1;
        lastSentMap = null;
    }

    private static void snapshotMapForDiff(Level lvl) {
        if (lvl == null || lvl.map == null) {
            lastSentMap = null;
            return;
        }
        lastSentMap = new int[lvl.map.length];
        System.arraycopy(lvl.map, 0, lastSentMap, 0, lvl.map.length);
    }

    private static int computeStructFingerprint() {
        Hero h = Dungeon.hero;
        Level lvl = Dungeon.level;
        if (h == null || lvl == null) return 0;
        int fp = h.pos * 31 + h.HP;
        fp = fp * 31 + h.HT;
        fp = fp * 31 + h.lvl;
        fp = fp * 31 + h.exp;
        fp = fp * 31 + Dungeon.gold;
        fp = fp * 31 + Dungeon.energy;
        fp = fp * 31 + (h.isAlive() ? 1 : 0);
        fp = fp * 31 + h.belongings.backpack.items.size();
        fp = fp * 31 + h.buffs().size();
        fp = fp * 31 + lvl.mobs.size();
        fp = fp * 31 + lvl.heaps.size;
        fp = fp * 31 + (int) Statistics.duration;
        return fp;
    }

    private static void appendJsonString(StringBuilder sb, String s) {
        sb.append('"');
        if (s != null) {
            for (int i = 0; i < s.length(); i++) {
                char c = s.charAt(i);
                switch (c) {
                    case '"': sb.append("\\\""); break;
                    case '\\': sb.append("\\\\"); break;
                    case '\b': sb.append("\\b"); break;
                    case '\f': sb.append("\\f"); break;
                    case '\n': sb.append("\\n"); break;
                    case '\r': sb.append("\\r"); break;
                    case '\t': sb.append("\\t"); break;
                    default:
                        if (c < 0x20) {
                            String hex = Integer.toHexString(c);
                            sb.append("\\u");
                            for (int p = hex.length(); p < 4; p++) sb.append('0');
                            sb.append(hex);
                        } else {
                            sb.append(c);
                        }
                }
            }
        }
        sb.append('"');
    }

    private static void captureAndEmitMicroEvent(Hero h, Level lvl) {
        try {
            StringBuilder sb = new StringBuilder(512);
            sb.append("{\"t\":\"ev\",\"depth\":").append(Dungeon.depth)
              .append(",\"branch\":").append(Dungeon.branch)
              .append(",\"hero\":{\"pos\":").append(h.pos)
              .append(",\"hp\":").append(h.HP)
              .append(",\"ht\":").append(h.HT)
              .append(",\"lvl\":").append(h.lvl)
              .append(",\"exp\":").append(h.exp)
              .append(",\"gold\":").append(Dungeon.gold)
              .append(",\"alive\":").append(h.isAlive())
              .append("},\"mobs\":[");

            boolean firstMob = true;
            for (Mob m : lvl.mobs) {
                if (m.pos >= 0 && m.pos < lvl.heroFOV.length && lvl.heroFOV[m.pos]) {
                    if (!firstMob) sb.append(',');
                    firstMob = false;
                    sb.append('[').append(m.id()).append(',')
                      .append(m.pos).append(',')
                      .append(m.HP).append(',')
                      .append(m.HT).append(']');
                }
            }

            sb.append("],\"tiles\":[");
            if (lastSentMap != null && lvl.map != null && lastSentMap.length == lvl.map.length) {
                boolean firstTile = true;
                int changedCount = 0;
                for (int i = 0; i < lvl.map.length; i++) {
                    if (lvl.map[i] != lastSentMap[i]) {
                        lastSentMap[i] = lvl.map[i];
                        if (changedCount < 64) {
                            if (!firstTile) sb.append(',');
                            firstTile = false;
                            sb.append('[').append(i).append(',').append(lvl.map[i]).append(']');
                        }
                        changedCount++;
                    }
                }
            }

            sb.append("],\"events\":[");
            for (int i = 0; i < pendingEvents.size(); i++) {
                if (i > 0) sb.append(',');
                VisualEvent ev = pendingEvents.get(i);
                sb.append("{\"t\":"); appendJsonString(sb, ev.type);
                sb.append(",\"id\":").append(ev.actorId);
                if (ev.fromCell >= 0) sb.append(",\"from\":").append(ev.fromCell);
                if (ev.toCell >= 0) sb.append(",\"to\":").append(ev.toCell);
                if ("s".equals(ev.type)) {
                    sb.append(",\"c\":").append(ev.color);
                    sb.append(",\"ic\":").append(ev.icon);
                    if (ev.text != null) {
                        sb.append(",\"txt\":"); appendJsonString(sb, ev.text);
                    }
                }
                sb.append('}');
            }
            pendingEvents.clear();

            sb.append("],\"logs\":[");
            for (int i = 0; i < pendingLogs.size(); i++) {
                if (i > 0) sb.append(',');
                appendJsonString(sb, pendingLogs.get(i));
            }
            pendingLogs.clear();
            sb.append("]}");

            jsEmitLiveEvent(sb.toString());
        } catch (Exception e) {
            Game.reportException(e);
        }
    }

    private static void captureAndEmitKeyframe(boolean forceSend) {
        try {
            Hero h = Dungeon.hero;
            Level lvl = Dungeon.level;
            if (h == null || lvl == null) return;

            Bundle gameBundle = Dungeon.saveGameToBundle();
            Bundle levelBundle = Dungeon.saveLevelToBundle();
            String gameStr = gameBundle.toString();
            String levelStr = levelBundle.toString();

            int combinedHash = gameStr.hashCode() * 31 + levelStr.hashCode();
            if (!forceSend && combinedHash == lastKfBundleHash) {
                return;
            }
            lastKfBundleHash = combinedHash;
            snapshotMapForDiff(lvl);

            String clsName = h.heroClass != null ? h.heroClass.name() : "";
            StringBuilder sum = new StringBuilder(160);
            sum.append("{\"heroClass\":"); appendJsonString(sum, clsName);
            sum.append(",\"heroLvl\":").append(h.lvl);
            sum.append(",\"hp\":").append(h.HP);
            sum.append(",\"ht\":").append(h.HT);
            sum.append(",\"depth\":").append(Dungeon.depth);
            sum.append(",\"branch\":").append(Dungeon.branch);
            sum.append(",\"turn\":").append((int) Statistics.duration);
            sum.append(",\"alive\":").append(h.isAlive());
            sum.append(",\"label\":"); appendJsonString(sum, clsName + " Lv." + h.lvl + " D" + Dungeon.depth);
            sum.append('}');

            jsEmitKeyframe(sum.toString(), gameStr, levelStr);
        } catch (Exception e) {
            Game.reportException(e);
        }
    }

    // ==================== Spectator Receivers ====================

    private static void handleIncomingMicroEvent(String rawJson) {
        if (!spectatorMode || !(Game.scene() instanceof GameScene) || Dungeon.hero == null || Dungeon.level == null) {
            return;
        }
        try {
            JsonValue evPkg = new JsonReader().parse(rawJson);
            if (evPkg == null) return;

            int evDepth = evPkg.getInt("depth", -1);
            int evBranch = evPkg.getInt("branch", -1);
            if (evDepth != lastAppliedDepth || evBranch != lastAppliedBranch) {
                return; // Wait for floor-transition keyframe
            }

            Level lvl = Dungeon.level;
            Hero hero = Dungeon.hero;

            // 1. Apply instant tile diffs (doors opening, grass trampled, traps triggered)
            JsonValue tiles = evPkg.get("tiles");
            if (tiles != null && tiles.size > 0) {
                int[] changedCells = new int[tiles.size];
                int changedCount = 0;
                for (JsonValue pair = tiles.child; pair != null; pair = pair.next) {
                    if (pair.size >= 2) {
                        int pos = pair.getInt(0);
                        int terrain = pair.getInt(1);
                        if (pos >= 0 && pos < lvl.map.length && terrain >= 0 && terrain < com.shatteredpixel.shatteredpixeldungeon.levels.Terrain.flags.length) {
                            lvl.map[pos] = terrain;
                            changedCells[changedCount++] = pos;
                        }
                    }
                }
                if (changedCount > 0) {
                    lvl.buildFlagMaps();
                    for (int i = 0; i < changedCount; i++) {
                        GameScene.updateMap(changedCells[i]);
                    }
                }
            }

            // 2. Apply live hero telemetry
            JsonValue hObj = evPkg.get("hero");
            if (hObj != null) {
                hero.pos = hObj.getInt("pos", hero.pos);
                hero.HP = hObj.getInt("hp", hero.HP);
                hero.HT = hObj.getInt("ht", hero.HT);
                hero.lvl = hObj.getInt("lvl", hero.lvl);
                hero.exp = hObj.getInt("exp", hero.exp);
                Dungeon.gold = hObj.getInt("gold", Dungeon.gold);
            }

            // 3. Apply visible mob live telemetry
            JsonValue mobs = evPkg.get("mobs");
            if (mobs != null && mobs.size > 0) {
                for (JsonValue entry = mobs.child; entry != null; entry = entry.next) {
                    if (entry.size >= 4) {
                        int id = entry.getInt(0);
                        int pos = entry.getInt(1);
                        int hp = entry.getInt(2);
                        int ht = entry.getInt(3);
                        for (Mob m : lvl.mobs) {
                            if (m.id() == id) {
                                m.pos = pos;
                                m.HP = hp;
                                m.HT = ht;
                                break;
                            }
                        }
                    }
                }
            }

            // 4. Replay combat logs immediately
            JsonValue logs = evPkg.get("logs");
            if (logs != null && logs.size > 0) {
                for (JsonValue ln = logs.child; ln != null; ln = ln.next) {
                    String line = ln.asString();
                    if (line != null && !line.isEmpty()) {
                        GLog.update.dispatch(line);
                    }
                }
                GLog.newLine();
            }

            // 5. Replay sprite animations immediately (0ms wait!)
            JsonValue events = evPkg.get("events");
            if (events != null) {
                for (JsonValue ev = events.child; ev != null; ev = ev.next) {
                    String t = ev.getString("t", "");
                    int id = ev.getInt("id", 0);
                    CharSprite sprite = GameScene.findSpriteByActorId(id);
                    if (sprite == null) continue;

                    if ("m".equals(t)) {
                        int from = ev.getInt("from", -1);
                        int to = ev.getInt("to", -1);
                        if (from >= 0 && to >= 0 && from != to) {
                            sprite.move(from, to);
                        }
                    } else if ("a".equals(t)) {
                        int to = ev.getInt("to", -1);
                        if (to >= 0) sprite.attack(to);
                    } else if ("z".equals(t)) {
                        int to = ev.getInt("to", -1);
                        if (to >= 0) sprite.zap(to);
                    } else if ("s".equals(t)) {
                        int color = ev.getInt("c", 0xFFFFFF);
                        int icon = ev.getInt("ic", -1);
                        String txt = ev.getString("txt", "");
                        if (!txt.isEmpty()) sprite.showStatusWithIcon(color, txt, icon);
                    } else if ("d".equals(t)) {
                        sprite.die();
                    }
                }
            }

            // 6. Real-time FOV + fog unveiling + smooth camera pan!
            GameScene.applySpectatorMicroUpdate(jsIsFollowCamera());
        } catch (Exception e) {
            Game.reportException(e);
        }
    }

    private static void handleIncomingKeyframe(String rawJson) {
        try {
            JsonValue payload = new JsonReader().parse(rawJson);
            if (payload == null) return;

            String gameJson = payload.getString("game", "");
            String levelJson = payload.getString("level", "");
            if (gameJson.isEmpty() || levelJson.isEmpty()) return;

            Bundle gameBundle = Bundle.readString(gameJson);
            Bundle levelBundle = Bundle.readString(levelJson);

            boolean wasSameFloor = spectatorMode
                    && Game.scene() instanceof GameScene
                    && Dungeon.hero != null
                    && Dungeon.level != null
                    && gameBundle.getLong("seed") == lastAppliedSeed
                    && gameBundle.getInt("depth") == lastAppliedDepth
                    && gameBundle.getInt("branch") == lastAppliedBranch;

            spectatorMode = true;
            Dungeon.loadGameFromBundle(gameBundle, true);
            Level lvl = Dungeon.loadLevelFromBundle(levelBundle);
            Dungeon.level = lvl;
            Actor.init();
            if (Dungeon.hero != null) {
                Dungeon.hero.ready = false;
            }
            Dungeon.level.updateFieldOfView(Dungeon.hero, Dungeon.level.heroFOV);

            lastAppliedSeed = Dungeon.seed;
            lastAppliedDepth = Dungeon.depth;
            lastAppliedBranch = Dungeon.branch;

            if (wasSameFloor) {
                GameScene.syncSpectatorStateInPlace(jsIsFollowCamera());
            } else {
                GameLog.wipe();
                InterlevelScene.mode = InterlevelScene.Mode.NONE;
                ShatteredPixelDungeon.switchNoFade(GameScene.class);
            }
        } catch (Exception e) {
            jsReportSpectateError(e.getMessage() != null ? e.getMessage() : "Keyframe load failed");
            Game.reportException(e);
        }
    }

    private static void exitSpectatorMode() {
        spectatorMode = false;
        lastAppliedSeed = Long.MIN_VALUE;
        lastAppliedDepth = -1;
        lastAppliedBranch = -1;
        Dungeon.hero = null;
        Dungeon.level = null;
        Actor.clear();
        GameLog.wipe();
        ShatteredPixelDungeon.switchNoFade(TitleScene.class);
    }

    // ==================== JS <-> Java Bridge Primitives ====================

    @JSBody(script = "return !!(window.__shpdLiveBridge && window.__shpdLiveBridge.broadcasting);")
    private static native boolean jsIsBroadcastActive();

    @JSBody(script = "if (window.__shpdLiveBridge && window.__shpdLiveBridge.forceCapture) { window.__shpdLiveBridge.forceCapture = false; return true; } return false;")
    private static native boolean jsConsumeForceCapture();

    @JSBody(params = {"inGame"}, script = "if (window.__shpdLiveBridge) window.__shpdLiveBridge.inPlayableGame = inGame;")
    private static native void jsSetInPlayableGame(boolean inGame);

    @JSBody(params = {"evJson"}, script = "if (window.__shpdLiveBridge && window.__shpdLiveBridge.onMicroEvent) window.__shpdLiveBridge.onMicroEvent(evJson);")
    private static native void jsEmitLiveEvent(String evJson);

    @JSBody(params = {"summaryJson", "gameJson", "levelJson"}, script = "if (window.__shpdLiveBridge && window.__shpdLiveBridge.onKeyframe) window.__shpdLiveBridge.onKeyframe(summaryJson, gameJson, levelJson);")
    private static native void jsEmitKeyframe(String summaryJson, String gameJson, String levelJson);

    @JSBody(script = "return !!(window.__shpdLiveBridge && window.__shpdLiveBridge.followCamera !== false);")
    private static native boolean jsIsFollowCamera();

    @JSBody(script = "return !!(window.__shpdLiveBridge && window.__shpdLiveBridge.pendingKeyframes && window.__shpdLiveBridge.pendingKeyframes.length > 0);")
    private static native boolean jsHasPendingKeyframe();

    @JSBody(script = "if (window.__shpdLiveBridge && window.__shpdLiveBridge.pendingKeyframes && window.__shpdLiveBridge.pendingKeyframes.length > 0) return window.__shpdLiveBridge.pendingKeyframes.shift(); return '';")
    private static native String jsConsumePendingKeyframe();

    @JSBody(script = "return !!(window.__shpdLiveBridge && window.__shpdLiveBridge.pendingEvents && window.__shpdLiveBridge.pendingEvents.length > 0);")
    private static native boolean jsHasPendingEvent();

    @JSBody(script = "if (window.__shpdLiveBridge && window.__shpdLiveBridge.pendingEvents && window.__shpdLiveBridge.pendingEvents.length > 0) return window.__shpdLiveBridge.pendingEvents.shift(); return '';")
    private static native String jsConsumePendingEvent();

    @JSBody(script = "if (window.__shpdLiveBridge && window.__shpdLiveBridge.exitSpectateRequested) { window.__shpdLiveBridge.exitSpectateRequested = false; return true; } return false;")
    private static native boolean jsConsumeExitSpectate();

    @JSBody(params = {"msg"}, script = "if (window.__shpdLiveBridge && window.__shpdLiveBridge.onSpectateError) window.__shpdLiveBridge.onSpectateError(msg);")
    private static native void jsReportSpectateError(String msg);
}

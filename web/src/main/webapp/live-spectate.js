(function () {
    'use strict';

    function computeDefaultWsUrl() {
        if (typeof window.SHPD_LIVE_WS === 'string' && window.SHPD_LIVE_WS) {
            return window.SHPD_LIVE_WS;
        }
        const proto = window.location.protocol === 'https:' ? 'wss://' : 'ws://';
        return proto + window.location.host + '/ws/live';
    }

    const DEFAULT_WS = computeDefaultWsUrl();
    const WS_PREF_KEY = 'shpd_live_ws_v2';

    const isZh = /^zh\b/i.test(navigator.language || '');
    const T = isZh ? {
        title: '实况观战',
        startHint: 'WebSocket 逐格实时同步走位、迷雾与战斗演出，观众可自由缩放并只读查看背包与属性',
        notInGameHint: '请先进入地牢后再发起直播',
        titlePlaceholder: '房间标题（可选）',
        publicLabel: '公开',
        privateTag: '私密',
        publicTag: '公开',
        startBtn: '开始直播',
        liveListTitle: '正在直播',
        refresh: '刷新',
        loadingRooms: '正在获取直播列表...',
        emptyRooms: '当前暂无公开直播',
        roomsErr: '无法获取直播列表（请检查 WS 服务）',
        watchTag: '观战',
        deadTag: '已阵亡',
        watchPlaceholder: '输入房间码 XXXX-XXXX',
        watchBtn: '进入观战',
        roomLabel: '房间码',
        copyLink: '复制链接',
        copyCode: '复制码',
        copied: '已复制',
        stopBtn: '结束直播',
        exitBtn: '退出观战',
        liveBadge: '直播中',
        watchBadge: '观战中',
        endedBadge: '直播已结束',
        connecting: '正在连接 WS...',
        reconnecting: '断线重连中...',
        viewersFmt: function (n) { return n + ' 人'; },
        viewersFullFmt: function (n) { return n + ' 人观看'; },
        followOn: '镜头: 跟随',
        followOff: '镜头: 自由',
        followShortOn: '跟随',
        followShortOff: '自由',
        exitShort: '退出',
        invalidRoom: '房间码格式应为 8 位字符（XXXX-XXXX）',
        roomNotFound: '未找到该直播间或已关闭',
        netErr: '无法连接 WebSocket 观战服务，请检查服务是否启动',
        apiToggle: 'WS 地址',
        apiSave: '保存',
        readonlyTip: '只读观战：可点击怪物/地形/头像/背包查看详情，不影响本地存档',
        depthFmt: function (d) { return '第' + d + '层'; }
    } : {
        title: 'LIVE SPECTATE',
        startHint: 'Real-time WebSocket streaming of every step, fog reveal, and combat event',
        notInGameHint: 'Enter a dungeon run first to start broadcasting',
        titlePlaceholder: 'Room title (optional)',
        publicLabel: 'Public',
        privateTag: 'Private',
        publicTag: 'Public',
        startBtn: 'Start Broadcast',
        liveListTitle: 'Live Rooms',
        refresh: 'Refresh',
        loadingRooms: 'Loading live rooms...',
        emptyRooms: 'No public streams right now',
        roomsErr: 'Cannot load rooms (check WS server)',
        watchTag: 'Watch',
        deadTag: 'Fallen',
        watchPlaceholder: 'Room code XXXX-XXXX',
        watchBtn: 'Watch',
        roomLabel: 'Room Code',
        copyLink: 'Copy Link',
        copyCode: 'Copy Code',
        copied: 'Copied',
        stopBtn: 'End Broadcast',
        exitBtn: 'Leave',
        liveBadge: 'LIVE',
        watchBadge: 'WATCHING',
        endedBadge: 'STREAM ENDED',
        connecting: 'Connecting WS...',
        reconnecting: 'Reconnecting...',
        viewersFmt: function (n) { return n + ' live'; },
        viewersFullFmt: function (n) { return n + ' watching'; },
        followOn: 'Camera: Follow',
        followOff: 'Camera: Free',
        followShortOn: 'Follow',
        followShortOff: 'Free',
        exitShort: 'Exit',
        invalidRoom: 'Room code must be 8 chars (XXXX-XXXX)',
        roomNotFound: 'Room not found or ended',
        netErr: 'Cannot connect to Live WebSocket server',
        apiToggle: 'WS URL',
        apiSave: 'Save',
        readonlyTip: 'Read-only spectator: tap mobs/tiles/hero/bag to inspect without touching local saves',
        depthFmt: function (d) { return 'Floor ' + d; }
    };

    const HERO_NAMES_ZH = {
        WARRIOR: '战士', MAGE: '法师', ROGUE: '盗贼',
        HUNTRESS: '女猎手', DUELIST: '决斗家', CLERIC: '牧师'
    };

    // ==================== Shared JS <-> TeaVM Bridge (Protocol v2) ====================

    const bridge = window.__shpdLiveBridge = {
        broadcasting: false,
        forceCapture: false,
        inPlayableGame: false,
        followCamera: true,
        pendingKeyframes: [],
        pendingEvents: [],
        exitSpectateRequested: false,
        onMicroEvent: null,
        onKeyframe: null,
        onSpectateError: null
    };

    // ==================== Gzip Binary Frame Codec ====================

    const hasCompressionStream = typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';
    const textEncoder = new TextEncoder();
    const textDecoder = new TextDecoder('utf-8');

    async function encodeBinaryKeyframe(obj) {
        const rawBytes = textEncoder.encode(JSON.stringify(obj));
        if (hasCompressionStream) {
            try {
                const cs = new CompressionStream('gzip');
                const writer = cs.writable.getWriter();
                writer.write(rawBytes);
                writer.close();
                const compressed = new Uint8Array(await new Response(cs.readable).arrayBuffer());
                const frame = new Uint8Array(1 + compressed.length);
                frame[0] = 0x01; // gzip marker
                frame.set(compressed, 1);
                return frame;
            } catch (e) {}
        }
        const frame = new Uint8Array(1 + rawBytes.length);
        frame[0] = 0x00; // plain UTF-8 fallback
        frame.set(rawBytes, 1);
        return frame;
    }

    async function decodeBinaryKeyframe(arrayBuffer) {
        const bytes = new Uint8Array(arrayBuffer);
        if (bytes.length < 2) return null;
        const flag = bytes[0];
        const body = bytes.subarray(1);
        if (flag === 0x01 && hasCompressionStream) {
            const ds = new DecompressionStream('gzip');
            const writer = ds.writable.getWriter();
            writer.write(body);
            writer.close();
            const raw = await new Response(ds.readable).arrayBuffer();
            return textDecoder.decode(raw);
        }
        if (flag === 0x00) {
            return textDecoder.decode(body);
        }
        return null;
    }

    // ==================== State ====================

    let mode = 'idle'; // idle | broadcasting | spectating
    let connState = 'closed'; // closed | connecting | open | reconnecting
    let roomId = '';
    let roomTitle = '';
    let isPublicRoom = true;
    let draftTitle = '';
    let token = '';
    let seq = 0;
    let kfCount = 0;
    let evCount = 0;
    let lastKfBytes = 0;
    let viewerCount = 0;
    let rttMs = -1;
    let streamEnded = false;
    let lastSummary = null;
    let statusMsg = '';
    let modalOpen = false;
    let showApiConfig = false;
    let uiBuilt = false;

    // Live lobby list state
    let roomList = [];
    let roomListState = 'idle'; // idle | loading | loaded | error
    let browseWs = null;
    let browseTimer = null;

    let ws = null;
    let pingTimer = null;
    let reconnectTimer = null;
    let reconnectAttempt = 0;
    let intentionalClose = false;
    let kfEncodeInFlight = false;
    let queuedKf = null;

    function getWsUrl() {
        try {
            const saved = localStorage.getItem(WS_PREF_KEY);
            if (saved && saved.trim()) return saved.trim();
        } catch (e) {}
        return DEFAULT_WS;
    }

    function setWsUrl(v) {
        try {
            const trimmed = String(v || '').trim();
            if (!trimmed || trimmed === DEFAULT_WS) {
                localStorage.removeItem(WS_PREF_KEY);
            } else {
                localStorage.setItem(WS_PREF_KEY, trimmed);
            }
        } catch (e) {}
    }

    function normalizeRoom(raw) {
        const clean = String(raw || '').toUpperCase().replace(/[\s\-_]+/g, '');
        if (!/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/.test(clean)) return null;
        return clean.slice(0, 4) + '-' + clean.slice(4, 8);
    }

    function formatRoomInput(raw) {
        const clean = String(raw || '').toUpperCase().replace(/[^23456789ABCDEFGHJKLMNPQRSTUVWXYZ]/g, '').slice(0, 8);
        if (clean.length <= 4) return clean;
        return clean.slice(0, 4) + '-' + clean.slice(4);
    }

    function formatHeroSummary(sum) {
        if (!sum || !sum.heroClass) return '';
        const cls = isZh ? (HERO_NAMES_ZH[sum.heroClass] || sum.heroClass) : sum.heroClass;
        const hpStr = sum.alive === false
            ? (' · ' + T.deadTag)
            : (sum.ht ? (' · HP ' + (sum.hp || 0) + '/' + sum.ht) : '');
        return cls + ' Lv.' + (sum.heroLvl || 1) + ' ' + T.depthFmt(sum.depth || 1) + hpStr;
    }

    function formatHeroShort(sum) {
        if (!sum || !sum.heroClass) return '';
        const cls = isZh ? (HERO_NAMES_ZH[sum.heroClass] || sum.heroClass) : sum.heroClass;
        return cls + ' Lv.' + (sum.heroLvl || 1) + ' ' + T.depthFmt(sum.depth || 1);
    }

    function buildShareLink(rid) {
        try {
            const u = new URL(window.location.href);
            u.searchParams.set('watch', rid);
            return u.toString();
        } catch (e) {
            return window.location.origin + window.location.pathname + '?watch=' + encodeURIComponent(rid);
        }
    }

    function copyText(text, btn) {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).catch(function () {});
        } else {
            const ta = document.createElement('textarea');
            ta.value = text;
            document.body.appendChild(ta);
            ta.select();
            try { document.execCommand('copy'); } catch (e) {}
            ta.remove();
        }
        if (btn) {
            const orig = btn.textContent;
            btn.textContent = T.copied;
            setTimeout(function () { if (btn) btn.textContent = orig; }, 1400);
        }
    }

    // ==================== Live Room List Fetcher (via WS { t: "list" }) ====================

    function closeBrowseWs() {
        if (browseTimer) { clearTimeout(browseTimer); browseTimer = null; }
        if (browseWs) {
            const old = browseWs;
            browseWs = null;
            try {
                old.onopen = old.onmessage = old.onerror = old.onclose = null;
                if (old.readyState === WebSocket.OPEN || old.readyState === WebSocket.CONNECTING) {
                    old.close(1000, 'list_done');
                }
            } catch (e) {}
        }
    }

    function fetchRoomList() {
        closeBrowseWs();
        roomListState = 'loading';
        updateRoomListDom();

        // Reuse active open socket if already connected
        if (ws && ws.readyState === WebSocket.OPEN) {
            sendJson({ t: 'list' });
            browseTimer = setTimeout(function () {
                if (roomListState === 'loading') {
                    roomListState = 'error';
                    updateRoomListDom();
                }
            }, 4000);
            return;
        }

        let sock;
        try {
            sock = new WebSocket(getWsUrl());
        } catch (e) {
            roomListState = 'error';
            updateRoomListDom();
            return;
        }
        browseWs = sock;

        browseTimer = setTimeout(function () {
            if (browseWs === sock && roomListState === 'loading') {
                closeBrowseWs();
                roomListState = 'error';
                updateRoomListDom();
            }
        }, 4500);

        sock.onopen = function () {
            if (browseWs !== sock) return;
            try { sock.send(JSON.stringify({ t: 'list' })); } catch (e) {}
        };

        sock.onmessage = function (ev) {
            if (browseWs !== sock || typeof ev.data !== 'string') return;
            try {
                const msg = JSON.parse(ev.data);
                if (msg && msg.t === 'rooms' && Array.isArray(msg.rooms)) {
                    roomList = msg.rooms;
                    roomListState = 'loaded';
                    closeBrowseWs();
                    updateRoomListDom();
                }
            } catch (e) {}
        };

        sock.onerror = function () {
            if (browseWs !== sock) return;
            closeBrowseWs();
            roomListState = 'error';
            updateRoomListDom();
        };

        sock.onclose = function () {
            if (browseWs !== sock) return;
            closeBrowseWs();
            if (roomListState === 'loading') {
                roomListState = 'error';
                updateRoomListDom();
            }
        };
    }

    // ==================== WebSocket Connection Management ====================

    function clearTimers() {
        if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    }

    function closeSocket(intentional) {
        intentionalClose = !!intentional;
        clearTimers();
        if (ws) {
            const old = ws;
            ws = null;
            try {
                old.onopen = old.onmessage = old.onerror = old.onclose = null;
                if (old.readyState === WebSocket.OPEN || old.readyState === WebSocket.CONNECTING) {
                    old.close(1000, 'bye');
                }
            } catch (e) {}
        }
        connState = 'closed';
    }

    function sendJson(obj) {
        if (ws && ws.readyState === WebSocket.OPEN) {
            try {
                ws.send(JSON.stringify(obj));
                return true;
            } catch (e) {}
        }
        return false;
    }

    function startPingLoop() {
        if (pingTimer) clearInterval(pingTimer);
        sendJson({ t: 'ping', ts: Date.now() });
        pingTimer = setInterval(function () {
            sendJson({ t: 'ping', ts: Date.now() });
        }, 5000);
    }

    function connectWs(onOpenAction) {
        closeBrowseWs();
        closeSocket(true);
        intentionalClose = false;
        connState = reconnectAttempt > 0 ? 'reconnecting' : 'connecting';
        updatePillAndModal();

        let sock;
        try {
            sock = new WebSocket(getWsUrl());
            sock.binaryType = 'arraybuffer';
        } catch (e) {
            statusMsg = T.netErr;
            connState = 'closed';
            updatePillAndModal();
            return;
        }
        ws = sock;

        sock.onopen = function () {
            if (ws !== sock) return;
            connState = 'open';
            reconnectAttempt = 0;
            statusMsg = '';
            startPingLoop();
            if (typeof onOpenAction === 'function') {
                onOpenAction();
            }
            updatePillAndModal();
        };

        sock.onmessage = function (event) {
            if (ws !== sock) return;
            if (event.data instanceof ArrayBuffer) {
                handleIncomingBinary(event.data);
                return;
            }
            if (typeof event.data === 'string') {
                handleIncomingText(event.data);
            }
        };

        sock.onerror = function () {
            if (ws !== sock) return;
            statusMsg = T.netErr;
            updatePillAndModal();
        };

        sock.onclose = function () {
            if (ws !== sock) return;
            ws = null;
            clearTimers();
            if (intentionalClose || mode === 'idle' || streamEnded) {
                connState = 'closed';
                updatePillAndModal();
                return;
            }
            connState = 'reconnecting';
            reconnectAttempt++;
            const delay = Math.min(4000, 400 * Math.pow(1.8, Math.min(reconnectAttempt - 1, 4)));
            updatePillAndModal();
            reconnectTimer = setTimeout(function () {
                reconnectTimer = null;
                if (mode === 'broadcasting') {
                    connectWs(function () {
                        if (roomId && token) {
                            sendJson({ t: 'resume', room: roomId, token: token });
                        } else {
                            sendJson({ t: 'create', public: isPublicRoom, title: roomTitle });
                        }
                    });
                } else if (mode === 'spectating' && roomId && !streamEnded) {
                    connectWs(function () {
                        sendJson({ t: 'join', room: roomId });
                    });
                }
            }, delay);
        };
    }

    async function handleIncomingBinary(arrayBuffer) {
        if (mode !== 'spectating') return;
        try {
            lastKfBytes = arrayBuffer.byteLength;
            const jsonText = await decodeBinaryKeyframe(arrayBuffer);
            if (!jsonText) return;
            try {
                const parsed = JSON.parse(jsonText);
                if (parsed && parsed.summary) {
                    lastSummary = parsed.summary;
                }
            } catch (e) {}
            kfCount++;
            bridge.pendingKeyframes.length = 0;
            bridge.pendingKeyframes.push(jsonText);
            updatePillAndModal();
        } catch (e) {
            statusMsg = 'Keyframe decode error';
            updatePillAndModal();
        }
    }

    function handleIncomingText(rawText) {
        let msg;
        try {
            msg = JSON.parse(rawText);
        } catch (e) {
            return;
        }
        if (!msg || typeof msg.t !== 'string') return;

        switch (msg.t) {
            case 'pong':
                if (typeof msg.ts === 'number' && msg.ts > 0) {
                    rttMs = Math.max(1, Date.now() - msg.ts);
                    updatePillOnly();
                }
                break;

            case 'rooms':
                if (Array.isArray(msg.rooms)) {
                    roomList = msg.rooms;
                    roomListState = 'loaded';
                    if (browseTimer) { clearTimeout(browseTimer); browseTimer = null; }
                    updateRoomListDom();
                }
                break;

            case 'created':
                roomId = msg.room || '';
                token = msg.token || '';
                roomTitle = typeof msg.title === 'string' ? msg.title : roomTitle;
                isPublicRoom = msg.public !== false;
                seq = 0;
                kfCount = 0;
                evCount = 0;
                viewerCount = 0;
                streamEnded = false;
                statusMsg = '';
                bridge.broadcasting = true;
                bridge.forceCapture = true;
                updatePillAndModal();
                break;

            case 'resumed':
                viewerCount = typeof msg.viewers === 'number' ? msg.viewers : viewerCount;
                statusMsg = '';
                bridge.broadcasting = true;
                bridge.forceCapture = true;
                updatePillAndModal();
                break;

            case 'ack':
                if (typeof msg.seq === 'number') seq = msg.seq;
                if (typeof msg.viewers === 'number') viewerCount = msg.viewers;
                if (typeof msg.size === 'number') lastKfBytes = msg.size;
                updatePillAndModal();
                break;

            case 'viewers':
                if (typeof msg.count === 'number') {
                    viewerCount = msg.count;
                    updatePillAndModal();
                }
                break;

            case 'joined':
                roomId = msg.room || roomId;
                roomTitle = typeof msg.title === 'string' ? msg.title : '';
                seq = typeof msg.seq === 'number' ? msg.seq : seq;
                viewerCount = typeof msg.viewers === 'number' ? msg.viewers : 1;
                streamEnded = !!msg.ended;
                if (msg.summary && msg.summary.heroClass) lastSummary = msg.summary;
                statusMsg = '';
                updatePillAndModal();
                break;

            case 'ev':
                if (mode !== 'spectating') return;
                if (typeof msg.seq === 'number') seq = msg.seq;
                evCount++;
                if (msg.hero) {
                    lastSummary = Object.assign({}, lastSummary || {}, {
                        hp: msg.hero.hp,
                        ht: msg.hero.ht,
                        heroLvl: msg.hero.lvl,
                        depth: typeof msg.depth === 'number' ? msg.depth : (lastSummary ? lastSummary.depth : 1),
                        alive: msg.hero.alive
                    });
                }
                if (bridge.pendingEvents.length >= 24) {
                    bridge.pendingEvents.shift();
                }
                bridge.pendingEvents.push(rawText);
                if (modalOpen) renderModal();
                break;

            case 'ended':
                streamEnded = true;
                closeSocket(true);
                updatePillAndModal();
                break;

            case 'error':
                if (msg.code === 'room_not_found' || msg.code === 'invalid_room') {
                    statusMsg = T.roomNotFound;
                    streamEnded = true;
                    closeSocket(true);
                } else if (msg.code === 'resume_failed') {
                    if (mode === 'broadcasting') {
                        sendJson({ t: 'create', public: isPublicRoom, title: roomTitle });
                        return;
                    }
                } else {
                    statusMsg = msg.code || T.netErr;
                }
                updatePillAndModal();
                break;
        }
    }

    // ==================== Broadcaster Outgoing Hooks ====================

    bridge.onMicroEvent = function (evJson) {
        if (mode !== 'broadcasting' || !ws || ws.readyState !== WebSocket.OPEN) return;
        try {
            ws.send(evJson);
            evCount++;
            seq++;
        } catch (e) {}
    };

    bridge.onKeyframe = function (summaryJson, gameJson, levelJson) {
        if (mode !== 'broadcasting') return;
        if (kfEncodeInFlight) {
            queuedKf = { summaryJson: summaryJson, gameJson: gameJson, levelJson: levelJson };
            return;
        }
        flushKeyframe(summaryJson, gameJson, levelJson);
    };

    async function flushKeyframe(summaryJson, gameJson, levelJson) {
        kfEncodeInFlight = true;
        try {
            let summary = {};
            try { summary = JSON.parse(summaryJson); } catch (e) {}
            lastSummary = summary;

            const binFrame = await encodeBinaryKeyframe({
                summary: summary,
                game: gameJson,
                level: levelJson
            });
            lastKfBytes = binFrame.byteLength;
            if (mode === 'broadcasting' && ws && ws.readyState === WebSocket.OPEN) {
                sendJson({ t: 'kf_meta', summary: summary });
                ws.send(binFrame);
                kfCount++;
            }
            updatePillAndModal();
        } catch (e) {
            statusMsg = T.netErr;
            updatePillAndModal();
        } finally {
            kfEncodeInFlight = false;
            if (queuedKf && mode === 'broadcasting') {
                const next = queuedKf;
                queuedKf = null;
                flushKeyframe(next.summaryJson, next.gameJson, next.levelJson);
            }
        }
    }

    bridge.onSpectateError = function (msg) {
        statusMsg = msg || 'Spectator error';
        updatePillAndModal();
    };

    function startBroadcast(customTitle, pubFlag) {
        if (!bridge.inPlayableGame) {
            statusMsg = T.notInGameHint;
            updatePillAndModal();
            return;
        }
        roomTitle = typeof customTitle === 'string' ? customTitle.trim().slice(0, 24) : draftTitle.trim().slice(0, 24);
        if (typeof pubFlag === 'boolean') isPublicRoom = pubFlag;

        mode = 'broadcasting';
        roomId = '';
        token = '';
        seq = 0;
        kfCount = 0;
        evCount = 0;
        viewerCount = 0;
        rttMs = -1;
        streamEnded = false;
        statusMsg = '';
        reconnectAttempt = 0;
        connectWs(function () {
            sendJson({ t: 'create', public: isPublicRoom, title: roomTitle });
        });
    }

    function stopBroadcast(silent) {
        if (ws && ws.readyState === WebSocket.OPEN && roomId) {
            sendJson({ t: 'close' });
        }
        closeSocket(true);
        mode = 'idle';
        roomId = '';
        roomTitle = '';
        token = '';
        seq = 0;
        kfCount = 0;
        evCount = 0;
        viewerCount = 0;
        rttMs = -1;
        streamEnded = false;
        queuedKf = null;
        bridge.broadcasting = false;
        bridge.forceCapture = false;
        if (!silent) {
            statusMsg = '';
            updatePillAndModal();
            if (modalOpen) fetchRoomList();
        }
    }

    window.addEventListener('pagehide', function () {
        if (mode === 'broadcasting') {
            stopBroadcast(true);
        }
    });

    // ==================== Spectator Controls ====================

    function startSpectating(rawRoom) {
        const norm = normalizeRoom(rawRoom);
        if (!norm) {
            statusMsg = T.invalidRoom;
            updatePillAndModal();
            return;
        }
        if (mode === 'broadcasting') {
            stopBroadcast(true);
        }
        closeBrowseWs();
        closeSocket(true);

        mode = 'spectating';
        roomId = norm;
        roomTitle = '';
        token = '';
        seq = 0;
        kfCount = 0;
        evCount = 0;
        viewerCount = 1;
        rttMs = -1;
        streamEnded = false;
        lastSummary = null;
        statusMsg = '';
        reconnectAttempt = 0;
        bridge.pendingKeyframes.length = 0;
        bridge.pendingEvents.length = 0;
        bridge.exitSpectateRequested = false;

        try {
            const u = new URL(window.location.href);
            if (u.searchParams.get('watch') !== norm) {
                u.searchParams.set('watch', norm);
                history.replaceState(null, '', u.toString());
            }
        } catch (e) {}

        closeModal();
        connectWs(function () {
            sendJson({ t: 'join', room: norm });
        });
    }

    function exitSpectating() {
        closeBrowseWs();
        closeSocket(true);
        mode = 'idle';
        roomId = '';
        roomTitle = '';
        seq = 0;
        kfCount = 0;
        evCount = 0;
        viewerCount = 0;
        rttMs = -1;
        streamEnded = false;
        lastSummary = null;
        statusMsg = '';
        bridge.pendingKeyframes.length = 0;
        bridge.pendingEvents.length = 0;
        bridge.exitSpectateRequested = true;

        try {
            const u = new URL(window.location.href);
            if (u.searchParams.has('watch')) {
                u.searchParams.delete('watch');
                history.replaceState(null, '', u.toString());
            }
        } catch (e) {}

        closeModal();
        updatePillAndModal();
    }

    // ==================== Restrained Pixel-Art UI ====================

    function injectStyles() {
        if (document.getElementById('shpd-live-css')) return;
        const style = document.createElement('style');
        style.id = 'shpd-live-css';
        style.textContent = `
            #shpd-live-btn {
                position: fixed;
                top: 6px;
                left: calc(50% + 18px);
                transform: translateX(-50%);
                z-index: 900;
                width: 28px;
                height: 22px;
                padding: 0;
                display: flex;
                align-items: center;
                justify-content: center;
                background: #232621;
                border: none;
                cursor: pointer;
                opacity: 0.42;
                transition: opacity 0.15s linear;
                box-shadow:
                    0 -2px 0 0 #5b6156,
                    0 2px 0 0 #141612,
                    -2px 0 0 0 #454a41,
                    2px 0 0 0 #2e322c;
            }
            #shpd-live-btn:hover, #shpd-live-btn:focus-visible, #shpd-live-btn.active {
                opacity: 1;
                outline: none;
            }
            #shpd-live-btn .dot {
                position: absolute;
                right: 2px;
                bottom: 2px;
                width: 4px;
                height: 4px;
                background: #6f756a;
            }
            #shpd-live-btn .dot.broadcasting { background: #e05252; }
            #shpd-live-btn .dot.spectating { background: #66bd55; }
            #shpd-live-btn .dot.ended { background: #e6c24c; }

            #shpd-live-pill {
                position: fixed;
                top: 34px;
                left: 50%;
                transform: translateX(-50%);
                z-index: 900;
                display: none;
                align-items: center;
                gap: 8px;
                padding: 3px 8px;
                background: rgba(31, 34, 29, 0.92);
                color: #e2e5de;
                font-family: ui-monospace, "Cascadia Mono", "Consolas", "PingFang SC", "Microsoft YaHei", monospace;
                font-size: 11px;
                white-space: nowrap;
                box-shadow:
                    0 -2px 0 0 #5b6156,
                    0 2px 0 0 #141612,
                    -2px 0 0 0 #454a41,
                    2px 0 0 0 #2e322c;
            }
            #shpd-live-pill.show { display: flex; }
            #shpd-live-pill .pdot {
                width: 6px;
                height: 6px;
                display: inline-block;
                background: #66bd55;
            }
            #shpd-live-pill .pdot.live { background: #e05252; }
            #shpd-live-pill .pdot.ended { background: #e6c24c; }
            #shpd-live-pill .pbtn {
                height: 18px;
                padding: 0 6px;
                background: #3d4239;
                border: none;
                color: #e6e9e2;
                font: inherit;
                font-size: 10px;
                cursor: pointer;
                box-shadow: inset 0 1px 0 #5f6659, inset 0 -1px 0 #232620;
            }
            #shpd-live-pill .pbtn:hover { background: #4d5349; }
            #shpd-live-pill .pbtn.danger { background: #6b2f2f; }

            #shpd-live-backdrop {
                position: fixed;
                inset: 0;
                z-index: 1000;
                display: none;
                align-items: center;
                justify-content: center;
                background: rgba(0, 0, 0, 0.72);
                padding: 16px;
                font-family: ui-monospace, "Cascadia Mono", "Consolas", "PingFang SC", "Microsoft YaHei", monospace;
            }
            #shpd-live-backdrop.open { display: flex; }

            .shpd-rooms-head {
                display: flex;
                align-items: center;
                justify-content: space-between;
                margin-top: 12px;
                margin-bottom: 6px;
            }
            .shpd-rooms-label {
                color: #d8dcd3;
                font-size: 12px;
                font-weight: 700;
            }
            .shpd-rooms-box {
                background: #171915;
                border: 2px solid #454a41;
                max-height: 176px;
                overflow-y: auto;
                padding: 4px;
            }
            .shpd-rooms-empty {
                padding: 12px 8px;
                text-align: center;
                color: #8f968a;
                font-size: 12px;
            }
            .shpd-room-item {
                width: 100%;
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 8px;
                padding: 7px 8px;
                margin-bottom: 4px;
                background: #252822;
                border: none;
                color: #e6e9e2;
                font: inherit;
                text-align: left;
                cursor: pointer;
                box-shadow:
                    inset 0 2px 0 #383d34,
                    inset 0 -2px 0 #181a16;
            }
            .shpd-room-item:last-child { margin-bottom: 0; }
            .shpd-room-item:hover {
                background: #30352c;
                box-shadow:
                    inset 0 2px 0 #4d5447,
                    inset 0 -2px 0 #1e211b;
            }
            .shpd-room-item:active { background: #1f221d; }
            .shpd-room-main {
                min-width: 0;
                flex: 1;
            }
            .shpd-room-top {
                display: flex;
                align-items: center;
                gap: 6px;
                font-size: 12px;
                font-weight: 700;
                color: #eef1ea;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            .shpd-room-dot {
                width: 6px;
                height: 6px;
                flex: none;
                background: #e05252;
            }
            .shpd-room-sub {
                margin-top: 2px;
                font-size: 11px;
                color: #9aa195;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            .shpd-room-right {
                display: flex;
                align-items: center;
                gap: 6px;
                flex: none;
            }
            .shpd-room-viewers {
                font-size: 11px;
                color: #b7beb1;
            }
            .shpd-room-go {
                padding: 2px 6px;
                background: #336e2f;
                color: #edf0e9;
                font-size: 11px;
                box-shadow: inset 0 1px 0 #57a350, inset 0 -1px 0 #1d421a;
            }
            .shpd-chk {
                display: inline-flex;
                align-items: center;
                gap: 4px;
                color: #c2c7bd;
                font-size: 12px;
                cursor: pointer;
                white-space: nowrap;
            }
            .shpd-chk input {
                accent-color: #4f9948;
                margin: 0;
                cursor: pointer;
            }
            .shpd-tag {
                display: inline-block;
                padding: 0 5px;
                margin-left: 6px;
                background: #393e35;
                color: #cfd4ca;
                font-size: 10px;
                vertical-align: middle;
            }
        `;
        document.head.appendChild(style);
    }

    function escapeHtml(s) {
        return String(s || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function ensureUI() {
        if (uiBuilt || !document.body) return;
        uiBuilt = true;
        injectStyles();

        const btn = document.createElement('button');
        btn.id = 'shpd-live-btn';
        btn.type = 'button';
        btn.title = T.title;
        btn.setAttribute('aria-label', T.title);
        btn.innerHTML =
            '<svg width="14" height="10" viewBox="0 0 14 10" shape-rendering="crispEdges" aria-hidden="true">' +
            '<path fill="#cfd4ca" d="M4 2h6v1h2v1h1v2h-1v1h-2v1H4V7H2V6H1V4h1V3h2V2z"/>' +
            '<path fill="#232621" d="M5 3h4v4H5z"/>' +
            '<path fill="#f3e07c" d="M6 4h2v2H6z"/>' +
            '</svg><span class="dot" id="shpd-live-dot"></span>';

        btn.addEventListener('click', function (e) {
            e.stopPropagation();
            openModal();
        });
        ['pointerdown', 'mousedown', 'touchstart'].forEach(function (ev) {
            btn.addEventListener(ev, function (e) { e.stopPropagation(); });
        });
        document.body.appendChild(btn);

        const pill = document.createElement('div');
        pill.id = 'shpd-live-pill';
        ['pointerdown', 'mousedown', 'touchstart', 'click'].forEach(function (ev) {
            pill.addEventListener(ev, function (e) { e.stopPropagation(); });
        });
        document.body.appendChild(pill);

        const backdrop = document.createElement('div');
        backdrop.id = 'shpd-live-backdrop';
        backdrop.innerHTML = '<div class="shpd-win" id="shpd-live-win"></div>';
        ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'wheel', 'keydown', 'keyup', 'keypress'].forEach(function (ev) {
            backdrop.addEventListener(ev, function (e) {
                e.stopPropagation();
                if (ev === 'keydown' && e.key === 'Escape') {
                    closeModal();
                }
            });
        });
        backdrop.addEventListener('click', function (e) {
            e.stopPropagation();
            if (e.target === backdrop) closeModal();
        });
        document.body.appendChild(backdrop);

        updatePillAndModal();
    }

    function openModal() {
        ensureUI();
        modalOpen = true;
        const backdrop = document.getElementById('shpd-live-backdrop');
        if (backdrop) backdrop.classList.add('open');
        renderModal();
        if (mode === 'idle') {
            fetchRoomList();
        }
    }

    function closeModal() {
        modalOpen = false;
        closeBrowseWs();
        const backdrop = document.getElementById('shpd-live-backdrop');
        if (backdrop) backdrop.classList.remove('open');
    }

    function updatePillOnly() {
        const pill = document.getElementById('shpd-live-pill');
        if (!pill) return;

        const rttTag = rttMs > 0 ? (' · ' + rttMs + 'ms') : '';

        if (mode === 'idle') {
            pill.classList.remove('show');
            pill.innerHTML = '';
        } else if (mode === 'broadcasting') {
            pill.classList.add('show');
            const label = !roomId
                ? (connState === 'reconnecting' ? T.reconnecting : T.connecting)
                : (T.liveBadge + ' · ' + roomId + ' · ' + T.viewersFmt(viewerCount) + rttTag);
            pill.innerHTML =
                '<span class="pdot live"></span>' +
                '<span>' + escapeHtml(label) + '</span>' +
                (roomId ? '<button class="pbtn" id="shpd-lp-copy" type="button">' + escapeHtml(T.copyLink) + '</button>' : '') +
                '<button class="pbtn danger" id="shpd-lp-stop" type="button">' + escapeHtml(T.stopBtn) + '</button>';
            if (document.getElementById('shpd-lp-copy')) {
                document.getElementById('shpd-lp-copy').onclick = function (e) { copyText(buildShareLink(roomId), e.target); };
            }
            document.getElementById('shpd-lp-stop').onclick = function () { stopBroadcast(false); };
        } else if (mode === 'spectating') {
            pill.classList.add('show');
            const label = streamEnded
                ? T.endedBadge
                : (connState === 'reconnecting'
                    ? T.reconnecting
                    : (kfCount === 0 ? T.connecting : (T.watchBadge + ' · ' + roomId + ' · ' + T.viewersFmt(viewerCount) + rttTag)));
            pill.innerHTML =
                '<span class="pdot ' + (streamEnded ? 'ended' : '') + '"></span>' +
                '<span>' + escapeHtml(label) + '</span>' +
                '<button class="pbtn" id="shpd-lp-cam" type="button">' + escapeHtml(bridge.followCamera ? T.followShortOn : T.followShortOff) + '</button>' +
                '<button class="pbtn danger" id="shpd-lp-exit" type="button">' + escapeHtml(T.exitShort) + '</button>';
            document.getElementById('shpd-lp-cam').onclick = function () {
                bridge.followCamera = !bridge.followCamera;
                updatePillAndModal();
            };
            document.getElementById('shpd-lp-exit').onclick = exitSpectating;
        }
    }

    function updatePillAndModal() {
        const btn = document.getElementById('shpd-live-btn');
        const dot = document.getElementById('shpd-live-dot');
        if (btn && dot) {
            const cls = mode === 'broadcasting' ? 'broadcasting' : (mode === 'spectating' ? (streamEnded ? 'ended' : 'spectating') : '');
            dot.className = 'dot ' + cls;
            if (mode !== 'idle') btn.classList.add('active');
            else btn.classList.remove('active');
        }
        updatePillOnly();
        if (modalOpen) renderModal();
    }

    function buildRoomListHtml() {
        if (roomListState === 'loading') {
            return '<div class="shpd-rooms-empty">' + escapeHtml(T.loadingRooms) + '</div>';
        }
        if (roomListState === 'error') {
            return '<div class="shpd-rooms-empty" style="color:#eb7373;">' + escapeHtml(T.roomsErr) + '</div>';
        }
        if (!roomList || roomList.length === 0) {
            return '<div class="shpd-rooms-empty">' + escapeHtml(T.emptyRooms) + '</div>';
        }
        let html = '';
        for (let i = 0; i < roomList.length; i++) {
            const r = roomList[i];
            if (!r || !r.room) continue;
            const sum = r.summary || {};
            const heroShort = formatHeroShort(sum);
            const heroFull = formatHeroSummary(sum);
            const mainTitle = r.title ? r.title : (heroShort || r.room);
            const subLine = r.title
                ? ((heroFull ? heroFull + ' · ' : '') + r.room)
                : ((sum.ht ? ('HP ' + (sum.hp || 0) + '/' + sum.ht + ' · ') : '') + r.room);

            html += '<button class="shpd-room-item" type="button" data-room="' + escapeHtml(r.room) + '">' +
                '<span class="shpd-room-main">' +
                '<span class="shpd-room-top"><span class="shpd-room-dot"></span><span>' + escapeHtml(mainTitle) + '</span></span>' +
                '<span class="shpd-room-sub">' + escapeHtml(subLine) + '</span>' +
                '</span>' +
                '<span class="shpd-room-right">' +
                '<span class="shpd-room-viewers">' + escapeHtml(T.viewersFmt(r.viewers || 0)) + '</span>' +
                '<span class="shpd-room-go">' + escapeHtml(T.watchTag) + '</span>' +
                '</span>' +
                '</button>';
        }
        return html;
    }

    function updateRoomListDom() {
        if (!modalOpen || mode !== 'idle') return;
        const box = document.getElementById('shpd-l-rooms-box');
        const cnt = document.getElementById('shpd-l-rooms-count');
        if (cnt) {
            cnt.textContent = roomListState === 'loaded' ? (' (' + roomList.length + ')') : '';
        }
        if (!box) return;
        box.innerHTML = buildRoomListHtml();
        const items = box.querySelectorAll('.shpd-room-item');
        for (let i = 0; i < items.length; i++) {
            items[i].onclick = function () {
                const rid = this.getAttribute('data-room');
                if (rid) startSpectating(rid);
            };
        }
    }

    function renderModal() {
        const win = document.getElementById('shpd-live-win');
        if (!win) return;

        let html = '<div class="shpd-win-head">' +
            '<span class="shpd-win-title">' + escapeHtml(T.title) + '</span>' +
            '<button class="shpd-close" id="shpd-l-close" type="button">&times;</button>' +
            '</div>';

        const rttStr = rttMs > 0 ? (' · WS ' + rttMs + 'ms') : '';
        const kbStr = lastKfBytes > 0 ? (' · KF ' + (lastKfBytes / 1024).toFixed(1) + 'KB') : '';

        if (mode === 'idle') {
            html += '<div class="shpd-muted">' + escapeHtml(T.startHint) + '</div>';
            if (!bridge.inPlayableGame) {
                html += '<div class="shpd-muted" style="margin-top:5px;color:#c9b87a;">' + escapeHtml(T.notInGameHint) + '</div>';
            }
            html += '<div class="shpd-row">' +
                '<input class="shpd-input" id="shpd-l-title" type="text" maxlength="24" autocomplete="off" placeholder="' + escapeHtml(T.titlePlaceholder) + '" value="' + escapeHtml(draftTitle) + '"' + (bridge.inPlayableGame ? '' : ' disabled') + '>' +
                '<label class="shpd-chk"><input type="checkbox" id="shpd-l-pub"' + (isPublicRoom ? ' checked' : '') + (bridge.inPlayableGame ? '' : ' disabled') + '>' + escapeHtml(T.publicLabel) + '</label>' +
                '<button class="shpd-btn primary" id="shpd-l-start" type="button"' + (bridge.inPlayableGame ? '' : ' disabled') + '>' + escapeHtml(T.startBtn) + '</button>' +
                '</div>';

            // Live lobby list
            html += '<div class="shpd-rooms-head">' +
                '<span class="shpd-rooms-label">' + escapeHtml(T.liveListTitle) + '<span id="shpd-l-rooms-count">' + (roomListState === 'loaded' ? (' (' + roomList.length + ')') : '') + '</span></span>' +
                '<button class="shpd-link" id="shpd-l-refresh" type="button">' + escapeHtml(T.refresh) + '</button>' +
                '</div>';
            html += '<div class="shpd-rooms-box" id="shpd-l-rooms-box">' + buildRoomListHtml() + '</div>';

            // Direct room code input (for private rooms)
            html += '<div class="shpd-row">' +
                '<input class="shpd-input" id="shpd-l-input" type="text" maxlength="9" autocomplete="off" spellcheck="false" placeholder="' + escapeHtml(T.watchPlaceholder) + '">' +
                '<button class="shpd-btn" id="shpd-l-watch" type="button">' + escapeHtml(T.watchBtn) + '</button>' +
                '</div>';
        } else if (mode === 'broadcasting') {
            const visTag = '<span class="shpd-tag">' + escapeHtml(isPublicRoom ? T.publicTag : T.privateTag) + '</span>';
            html += '<div class="shpd-muted">' + escapeHtml(T.roomLabel) + visTag + (roomTitle ? (' · ' + escapeHtml(roomTitle)) : '') + '</div>';
            html += '<div class="shpd-code-box">' +
                '<span class="shpd-code-val" id="shpd-l-room">' + escapeHtml(roomId || '...') + '</span>' +
                '<div style="display:flex;gap:4px;">' +
                '<button class="shpd-btn" style="height:24px;padding:0 7px;" id="shpd-l-copy-code" type="button"' + (roomId ? '' : ' disabled') + '>' + escapeHtml(T.copyCode) + '</button>' +
                '<button class="shpd-btn primary" style="height:24px;padding:0 7px;" id="shpd-l-copy-link" type="button"' + (roomId ? '' : ' disabled') + '>' + escapeHtml(T.copyLink) + '</button>' +
                '</div></div>';
            const liveStatusCls = roomId && connState === 'open' ? 'shpd-ok' : 'shpd-err';
            const liveStatusTxt = !roomId
                ? (connState === 'reconnecting' ? T.reconnecting : T.connecting)
                : (T.liveBadge + ' · ' + T.viewersFullFmt(viewerCount) + rttStr + kbStr);
            html += '<div class="' + liveStatusCls + '" style="margin-top:8px;">● ' + escapeHtml(liveStatusTxt) + '</div>';
            const sumTxt = formatHeroSummary(lastSummary);
            if (sumTxt) {
                html += '<div class="shpd-muted" style="margin-top:4px;">' + escapeHtml(sumTxt) + '</div>';
            }
            html += '<div class="shpd-row">' +
                '<button class="shpd-btn danger full" id="shpd-l-stop" type="button">' + escapeHtml(T.stopBtn) + '</button>' +
                '</div>';
        } else if (mode === 'spectating') {
            html += '<div class="shpd-muted">' + escapeHtml(T.roomLabel + ': ' + roomId + (roomTitle ? (' · ' + roomTitle) : '')) + '</div>';
            html += '<div class="' + (streamEnded ? 'shpd-err' : 'shpd-ok') + '" style="margin-top:6px;">● ' +
                escapeHtml((streamEnded ? T.endedBadge : T.watchBadge) + ' · ' + T.viewersFullFmt(viewerCount) + rttStr + kbStr) + '</div>';
            const sumTxt = formatHeroSummary(lastSummary);
            if (sumTxt) {
                html += '<div class="shpd-muted" style="margin-top:4px;">' + escapeHtml(sumTxt) + '</div>';
            }
            html += '<div class="shpd-muted" style="margin-top:6px;">' + escapeHtml(T.readonlyTip) + '</div>';
            html += '<div class="shpd-row">' +
                '<button class="shpd-btn" style="flex:1;" id="shpd-l-cam" type="button">' + escapeHtml(bridge.followCamera ? T.followOn : T.followOff) + '</button>' +
                '<button class="shpd-btn danger" style="flex:1;" id="shpd-l-exit" type="button">' + escapeHtml(T.exitBtn) + '</button>' +
                '</div>';
        }

        if (statusMsg) {
            html += '<div class="shpd-err">' + escapeHtml(statusMsg) + '</div>';
        }

        html += '<div class="shpd-sep"></div>';
        html += '<div class="shpd-foot">' +
            '<span class="shpd-muted" style="font-size:11px;">WebSocket v2</span>' +
            '<button class="shpd-link" id="shpd-l-api-toggle" type="button">' + escapeHtml(T.apiToggle) + '</button>' +
            '</div>';

        if (showApiConfig) {
            html += '<div class="shpd-row">' +
                '<input class="shpd-input" id="shpd-l-api-input" type="text" value="' + escapeHtml(getWsUrl()) + '">' +
                '<button class="shpd-btn" id="shpd-l-api-save" type="button">' + escapeHtml(T.apiSave) + '</button>' +
                '</div>';
        }

        win.innerHTML = html;

        const byId = function (id) { return document.getElementById(id); };
        byId('shpd-l-close').onclick = closeModal;
        byId('shpd-l-api-toggle').onclick = function () { showApiConfig = !showApiConfig; renderModal(); };
        if (byId('shpd-l-api-save')) {
            byId('shpd-l-api-save').onclick = function () {
                setWsUrl(byId('shpd-l-api-input').value);
                showApiConfig = false;
                statusMsg = '';
                renderModal();
                if (mode === 'idle') fetchRoomList();
            };
        }

        if (mode === 'idle') {
            const titleInp = byId('shpd-l-title');
            const pubChk = byId('shpd-l-pub');
            if (titleInp) {
                titleInp.addEventListener('input', function () { draftTitle = titleInp.value; });
            }
            if (pubChk) {
                pubChk.addEventListener('change', function () { isPublicRoom = !!pubChk.checked; });
            }
            byId('shpd-l-start').onclick = function () {
                startBroadcast(titleInp ? titleInp.value : '', pubChk ? !!pubChk.checked : true);
            };
            byId('shpd-l-refresh').onclick = fetchRoomList;

            // Wire click-to-watch on any already-rendered room rows
            const box = byId('shpd-l-rooms-box');
            if (box) {
                const items = box.querySelectorAll('.shpd-room-item');
                for (let i = 0; i < items.length; i++) {
                    items[i].onclick = function () {
                        const rid = this.getAttribute('data-room');
                        if (rid) startSpectating(rid);
                    };
                }
            }

            const inp = byId('shpd-l-input');
            inp.addEventListener('input', function () {
                const f = formatRoomInput(inp.value);
                if (inp.value !== f) inp.value = f;
            });
            inp.addEventListener('keydown', function (e) {
                if (e.key === 'Enter') startSpectating(inp.value);
            });
            byId('shpd-l-watch').onclick = function () { startSpectating(inp.value); };
        } else if (mode === 'broadcasting') {
            byId('shpd-l-copy-code').onclick = function (e) { copyText(roomId, e.target); };
            byId('shpd-l-copy-link').onclick = function (e) { copyText(buildShareLink(roomId), e.target); };
            byId('shpd-l-stop').onclick = function () { stopBroadcast(false); };
        } else if (mode === 'spectating') {
            byId('shpd-l-cam').onclick = function () {
                bridge.followCamera = !bridge.followCamera;
                updatePillAndModal();
            };
            byId('shpd-l-exit').onclick = exitSpectating;
        }
    }

    function bootInit() {
        ensureUI();
        try {
            const params = new URLSearchParams(window.location.search);
            const watchParam = params.get('watch');
            if (watchParam && normalizeRoom(watchParam)) {
                startSpectating(watchParam);
            }
        } catch (e) {}
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bootInit);
    } else {
        bootInit();
    }

    window.__shpdLive = {
        open: openModal,
        fetchRooms: fetchRoomList,
        startBroadcast: startBroadcast,
        stopBroadcast: function () { stopBroadcast(false); },
        watch: startSpectating,
        exitWatch: exitSpectating,
        getState: function () {
            return {
                mode: mode,
                connState: connState,
                roomId: roomId,
                roomTitle: roomTitle,
                isPublic: isPublicRoom,
                seq: seq,
                kfCount: kfCount,
                evCount: evCount,
                lastKfBytes: lastKfBytes,
                rttMs: rttMs,
                viewers: viewerCount,
                ended: streamEnded,
                roomListCount: roomList.length,
                inPlayableGame: bridge.inPlayableGame,
                followCamera: bridge.followCamera
            };
        }
    };
})();

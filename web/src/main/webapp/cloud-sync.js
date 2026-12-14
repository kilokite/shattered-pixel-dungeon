(function () {
    'use strict';

    const DB_NAME = 'shpd_web_saves';
    const DB_VERSION = 1;
    const STORE_NAME = 'FILE_DATA';
    const PREF_PREFIX = 'pref:shpd_web:';
    const EXCLUDED_PREF_SUFFIXES = [
        ':fullscreenb',
        ':window_widthi',
        ':window_heighti',
        ':window_maximizedb',
        ':fullscreen_monitori'
    ];
    const META_KEY = 'shpd_cloud_sync_v1';
    const DEFAULT_API = (typeof window.SHPD_CLOUD_API === 'string' && window.SHPD_CLOUD_API)
        ? window.SHPD_CLOUD_API
        : './api/cloud/index.php';

    const isZh = /^zh\b/i.test(navigator.language || '');
    const T = isZh ? {
        title: '云存档',
        unboundHint: '使用 16 位同步码在不同设备间自动同步存档',
        genBtn: '生成同步码',
        bindPlaceholder: '输入同步码 XXXX-XXXX-XXXX-XXXX',
        bindBtn: '绑定',
        codeLabel: '同步码',
        copy: '复制',
        copied: '已复制',
        show: '显示',
        hide: '隐藏',
        pushNow: '立即上传',
        pullNow: '拉取云端',
        unbind: '解绑',
        exportLocal: '导出备份',
        importLocal: '导入备份',
        apiToggle: '接口地址',
        apiSave: '保存',
        statusUnbound: '未绑定',
        statusSynced: '已同步',
        statusSyncing: '同步中...',
        statusDirty: '待上传',
        statusConflict: '本地与云端存在冲突',
        statusOffline: '云端暂不可用（本地正常）',
        conflictTitle: '检测到双端存档不一致',
        localLabel: '本地',
        cloudLabel: '云端',
        useCloud: '用云端覆盖本地',
        useLocal: '用本地覆盖云端',
        emptySave: '无游戏存档',
        invalidCode: '同步码格式应为 16 位字母数字（XXXX-XXXX-XXXX-XXXX）',
        notFoundCode: '云端未找到该同步码，请检查是否输入有误',
        netErr: '无法连接云存档接口，请检查 PHP 后端是否已部署',
        confirmUnbind: '解绑后本地存档仍会保留，仅停止云端同步。确认解绑？',
        confirmPull: '拉取云端存档将覆盖当前浏览器存档并刷新页面，确认继续？',
        importOk: '导入成功，正在刷新...',
        importBad: '备份文件格式无效',
        justNow: '刚刚',
        minsAgo: function (m) { return m + ' 分钟前'; },
        hoursAgo: function (h) { return h + ' 小时前'; },
        daysAgo: function (d) { return d + ' 天前'; },
        slotsSummary: function (n, hero) { return n + ' 个存档' + (hero ? ' · ' + hero : ''); },
        filesOnly: function (n) { return n + ' 个数据文件'; },
        depthFmt: function (d) { return '第' + d + '层'; }
    } : {
        title: 'CLOUD SAVE',
        unboundHint: 'Sync saves across devices with a 16-char sync code',
        genBtn: 'New Sync Code',
        bindPlaceholder: 'Enter code XXXX-XXXX-XXXX-XXXX',
        bindBtn: 'Link',
        codeLabel: 'Sync Code',
        copy: 'Copy',
        copied: 'Copied',
        show: 'Show',
        hide: 'Hide',
        pushNow: 'Upload',
        pullNow: 'Download',
        unbind: 'Unlink',
        exportLocal: 'Export File',
        importLocal: 'Import File',
        apiToggle: 'API URL',
        apiSave: 'Save',
        statusUnbound: 'Not linked',
        statusSynced: 'Synced',
        statusSyncing: 'Syncing...',
        statusDirty: 'Pending upload',
        statusConflict: 'Sync conflict',
        statusOffline: 'Cloud offline (local OK)',
        conflictTitle: 'Local & cloud saves differ',
        localLabel: 'Local',
        cloudLabel: 'Cloud',
        useCloud: 'Use Cloud Save',
        useLocal: 'Keep Local & Upload',
        emptySave: 'No saves',
        invalidCode: 'Sync code must be 16 chars (XXXX-XXXX-XXXX-XXXX)',
        notFoundCode: 'Sync code not found on server',
        netErr: 'Cannot reach cloud save PHP API',
        confirmUnbind: 'Unlink sync code? Local browser saves will remain untouched.',
        confirmPull: 'Overwrite local browser saves with cloud data and reload?',
        importOk: 'Imported, reloading...',
        importBad: 'Invalid backup file',
        justNow: 'just now',
        minsAgo: function (m) { return m + 'm ago'; },
        hoursAgo: function (h) { return h + 'h ago'; },
        daysAgo: function (d) { return d + 'd ago'; },
        slotsSummary: function (n, hero) { return n + ' run(s)' + (hero ? ' · ' + hero : ''); },
        filesOnly: function (n) { return n + ' data file(s)'; },
        depthFmt: function (d) { return 'Floor ' + d; }
    };

    const HERO_NAMES_ZH = {
        WARRIOR: '战士', MAGE: '法师', ROGUE: '盗贼',
        HUNTRESS: '女猎手', DUELIST: '决斗家', CLERIC: '牧师'
    };

    // ==================== Config & State ====================

    function loadMeta() {
        try {
            const raw = localStorage.getItem(META_KEY);
            if (raw) {
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed === 'object') return parsed;
            }
        } catch (e) {}
        return { code: '', apiUrl: '', rev: 0, syncedHash: '', updatedAt: 0, cloudSummary: null };
    }

    function saveMeta(m) {
        try {
            localStorage.setItem(META_KEY, JSON.stringify(m));
        } catch (e) {}
    }

    let state = loadMeta();
    let syncStatus = state.code ? 'idle' : 'unbound'; // unbound | idle | syncing | synced | dirty | conflict | offline
    let conflictInfo = null; // { rev, updatedAt, summary, localSummary }
    let statusMessage = '';
    let isCodeVisible = false;
    let debounceTimer = null;
    let pushInFlight = false;
    let pendingPushAgain = false;
    let restoringInternal = false;
    let modalOpen = false;
    let uiBuilt = false;

    function getApiUrl() {
        return (state.apiUrl && state.apiUrl.trim()) ? state.apiUrl.trim() : DEFAULT_API;
    }

    function buildActionUrl(action) {
        const base = getApiUrl();
        const sep = base.indexOf('?') >= 0 ? '&' : '?';
        return base + sep + 'action=' + encodeURIComponent(action);
    }

    function normalizeCode(raw) {
        const clean = String(raw || '').toUpperCase().replace(/[\s\-_]+/g, '');
        if (!/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{16}$/.test(clean)) return null;
        return clean.slice(0, 4) + '-' + clean.slice(4, 8) + '-' + clean.slice(8, 12) + '-' + clean.slice(12, 16);
    }

    function formatCodeInput(raw) {
        const clean = String(raw || '').toUpperCase().replace(/[^23456789ABCDEFGHJKLMNPQRSTUVWXYZ]/g, '').slice(0, 16);
        const parts = [];
        for (let i = 0; i < clean.length; i += 4) {
            parts.push(clean.slice(i, i + 4));
        }
        return parts.join('-');
    }

    function maskCode(code) {
        if (!code || code.length < 19) return code || '';
        return code.slice(0, 4) + '-****-****-' + code.slice(15);
    }

    function formatTimeAgo(tsMs) {
        if (!tsMs) return '';
        const diff = Math.max(0, Date.now() - tsMs);
        if (diff < 60000) return T.justNow;
        if (diff < 3600000) return T.minsAgo(Math.floor(diff / 60000));
        if (diff < 86400000) return T.hoursAgo(Math.floor(diff / 3600000));
        return T.daysAgo(Math.floor(diff / 86400000));
    }

    // ==================== Binary / Hash Helpers ====================

    function bytesToBase64(bytes) {
        const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        let binary = '';
        const chunk = 0x8000;
        for (let i = 0; i < u8.length; i += chunk) {
            binary += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
        }
        return btoa(binary);
    }

    function base64ToInt8Array(b64) {
        const binary = atob(b64);
        const len = binary.length;
        const arr = new Int8Array(len);
        for (let i = 0; i < len; i++) {
            arr[i] = binary.charCodeAt(i);
        }
        return arr;
    }

    function fastHashString(str) {
        // Deterministic 64-bit dual FNV-1a hex digest (works even on non-HTTPS localhost without crypto.subtle)
        let h1 = 0x811c9dc5;
        let h2 = 0x9e3779b9;
        for (let i = 0; i < str.length; i++) {
            const c = str.charCodeAt(i);
            h1 ^= c;
            h1 = Math.imul(h1, 0x01000193);
            h2 ^= c;
            h2 = Math.imul(h2, 0x85ebca6b);
        }
        return ((h1 >>> 0).toString(16).padStart(8, '0')) + ((h2 >>> 0).toString(16).padStart(8, '0'));
    }

    // ==================== IndexedDB & LocalStorage I/O ====================

    function openSaveDB() {
        return new Promise(function (resolve, reject) {
            const req = indexedDB.open(DB_NAME, DB_VERSION);
            req.onupgradeneeded = function () {
                const db = req.result;
                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    db.createObjectStore(STORE_NAME);
                }
            };
            req.onsuccess = function () { resolve(req.result); };
            req.onerror = function () { reject(req.error || new Error('IndexedDB open failed')); };
        });
    }

    async function readLocalSnapshot() {
        const db = await openSaveDB();
        const files = {};
        const parsedSlots = [];

        await new Promise(function (resolve, reject) {
            const tx = db.transaction(STORE_NAME, 'readonly');
            const store = tx.objectStore(STORE_NAME);
            const curReq = store.openCursor();
            curReq.onsuccess = function () {
                const cursor = curReq.result;
                if (!cursor) return;
                const key = String(cursor.key);
                const val = cursor.value;
                if (val && val.type === 1) {
                    files[key] = { t: 1 };
                } else if (val && val.contents) {
                    const b64 = bytesToBase64(val.contents);
                    files[key] = { t: 2, d: b64 };
                    // Extract lightweight hero/depth summary from uncompressed JSON game.dat
                    if (/^\/?game\d+\/game\.dat\/?$/i.test(key)) {
                        try {
                            const u8 = new Uint8Array(val.contents.buffer, val.contents.byteOffset, val.contents.byteLength);
                            if (u8.length > 2 && u8[0] === 0x7B) { // starts with '{'
                                const txt = new TextDecoder('utf-8').decode(u8);
                                const json = JSON.parse(txt);
                                const hero = json.hero || {};
                                parsedSlots.push({
                                    depth: json.depth || 1,
                                    lvl: hero.lvl || 1,
                                    cls: hero.class || '',
                                    lastPlayed: json.last_played || 0
                                });
                            }
                        } catch (e) {}
                    }
                }
                cursor.continue();
            };
            tx.oncomplete = function () { db.close(); resolve(); };
            tx.onerror = function () { db.close(); reject(tx.error); };
        });

        // Sort keys canonically so hash is 100% stable across browsers
        const sortedFiles = {};
        Object.keys(files).sort().forEach(function (k) { sortedFiles[k] = files[k]; });

        const prefs = {};
        const prefKeys = [];
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (!k || !k.startsWith(PREF_PREFIX)) continue;
            const excluded = EXCLUDED_PREF_SUFFIXES.some(function (suf) { return k.endsWith(suf); });
            if (!excluded) prefKeys.push(k);
        }
        prefKeys.sort().forEach(function (k) { prefs[k] = localStorage.getItem(k); });

        const snapshot = { version: 1, files: sortedFiles, prefs: prefs };
        const canonical = JSON.stringify(snapshot);
        const hash = fastHashString(canonical);

        // Build human-readable summary
        parsedSlots.sort(function (a, b) { return (b.lastPlayed || 0) - (a.lastPlayed || 0); });
        let heroLabel = '';
        if (parsedSlots.length > 0) {
            const top = parsedSlots[0];
            const clsName = isZh ? (HERO_NAMES_ZH[top.cls] || top.cls) : top.cls;
            heroLabel = (clsName ? clsName + ' ' : '') + 'Lv.' + top.lvl + ' ' + T.depthFmt(top.depth);
        }
        const fileCount = Object.keys(sortedFiles).filter(function (k) { return sortedFiles[k].t === 2; }).length;
        const summary = {
            slotCount: parsedSlots.length,
            fileCount: fileCount,
            label: parsedSlots.length > 0 ? T.slotsSummary(parsedSlots.length, heroLabel) : (fileCount > 0 ? T.filesOnly(fileCount) : T.emptySave),
            device: (navigator.platform || '').slice(0, 32)
        };

        return { snapshot: snapshot, hash: hash, summary: summary, hasData: fileCount > 0 };
    }

    async function writeLocalSnapshot(snapshot) {
        if (!snapshot || typeof snapshot !== 'object' || !snapshot.files) {
            throw new Error('Invalid snapshot');
        }
        restoringInternal = true;
        try {
            const db = await openSaveDB();
            await new Promise(function (resolve, reject) {
                const tx = db.transaction(STORE_NAME, 'readwrite');
                const store = tx.objectStore(STORE_NAME);
                store.clear();
                const now = new Date();
                const keys = Object.keys(snapshot.files);
                for (let i = 0; i < keys.length; i++) {
                    const key = keys[i];
                    const entry = snapshot.files[key];
                    if (!entry) continue;
                    if (entry.t === 1) {
                        store.put({ type: 1, date: now }, key);
                    } else if (entry.t === 2 && typeof entry.d === 'string') {
                        store.put({ type: 2, date: now, contents: base64ToInt8Array(entry.d) }, key);
                    }
                }
                tx.oncomplete = function () { db.close(); resolve(); };
                tx.onerror = function () { db.close(); reject(tx.error); };
            });

            if (snapshot.prefs && typeof snapshot.prefs === 'object') {
                // Remove old synced prefs while preserving excluded device-local keys
                const toRemove = [];
                for (let i = 0; i < localStorage.length; i++) {
                    const k = localStorage.key(i);
                    if (!k || !k.startsWith(PREF_PREFIX)) continue;
                    const excluded = EXCLUDED_PREF_SUFFIXES.some(function (suf) { return k.endsWith(suf); });
                    if (!excluded) toRemove.push(k);
                }
                toRemove.forEach(function (k) { localStorage.removeItem(k); });
                Object.keys(snapshot.prefs).forEach(function (k) {
                    if (k.startsWith(PREF_PREFIX)) {
                        localStorage.setItem(k, String(snapshot.prefs[k]));
                    }
                });
            }
        } finally {
            restoringInternal = false;
        }
    }

    // ==================== HTTP API Calls ====================

    async function apiRequest(action, options) {
        const opts = options || {};
        const method = opts.method || 'GET';
        const headers = {};
        if (opts.code) headers['X-Sync-Code'] = opts.code;
        let body = undefined;

        if (opts.body !== undefined) {
            headers['Content-Type'] = 'application/json; charset=utf-8';
            body = JSON.stringify(opts.body);
        }

        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = controller && opts.timeoutMs ? setTimeout(function () { controller.abort(); }, opts.timeoutMs) : null;

        const useKeepalive = !!opts.keepalive && (!body || body.length < 60000);
        try {
            const resp = await fetch(buildActionUrl(action), {
                method: method,
                headers: headers,
                body: body,
                keepalive: useKeepalive,
                signal: controller ? controller.signal : undefined
            });
            let data = null;
            try { data = await resp.json(); } catch (e) {}
            return { status: resp.status, ok: resp.ok, data: data || {} };
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    // ==================== Core Sync Flows ====================

    async function pushToCloud(force, keepalive) {
        if (!state.code) return { ok: false, error: 'unbound' };
        if (pushInFlight) {
            pendingPushAgain = true;
            return { ok: true, queued: true };
        }

        pushInFlight = true;
        setSyncStatus('syncing', '');
        try {
            const local = await readLocalSnapshot();
            if (!force && state.syncedHash && local.hash === state.syncedHash && state.rev > 0) {
                setSyncStatus('synced', '');
                return { ok: true, unchanged: true };
            }

            const res = await apiRequest('push', {
                method: 'POST',
                code: state.code,
                keepalive: !!keepalive,
                timeoutMs: 12000,
                body: {
                    baseRev: state.rev || 0,
                    force: !!force,
                    summary: local.summary,
                    snapshot: local.snapshot
                }
            });

            if (res.status === 409 && res.data && res.data.error === 'conflict') {
                conflictInfo = {
                    rev: res.data.rev,
                    updatedAt: res.data.updatedAt,
                    summary: res.data.summary || {},
                    localSummary: local.summary
                };
                setSyncStatus('conflict', '');
                return { ok: false, error: 'conflict' };
            }

            if (!res.ok || !res.data.ok) {
                setSyncStatus('offline', res.data.message || T.netErr);
                return { ok: false, error: res.data.error || 'push_failed' };
            }

            conflictInfo = null;
            state.rev = res.data.rev;
            state.updatedAt = res.data.updatedAt;
            state.syncedHash = local.hash;
            state.cloudSummary = res.data.summary || local.summary;
            saveMeta(state);
            setSyncStatus('synced', '');
            return { ok: true, rev: state.rev };
        } catch (err) {
            setSyncStatus('offline', T.netErr);
            return { ok: false, error: 'network' };
        } finally {
            pushInFlight = false;
            if (pendingPushAgain) {
                pendingPushAgain = false;
                scheduleAutoPush(1500);
            }
        }
    }

    async function pullFromCloud(code, shouldReload) {
        const useCode = code || state.code;
        if (!useCode) return { ok: false, error: 'unbound' };

        setSyncStatus('syncing', '');
        try {
            const res = await apiRequest('pull', {
                method: 'GET',
                code: useCode,
                timeoutMs: 12000
            });
            if (res.status === 404) {
                setSyncStatus(state.code ? 'idle' : 'unbound', T.notFoundCode);
                return { ok: false, error: 'not_found' };
            }
            if (!res.ok || !res.data.ok || !res.data.snapshot) {
                setSyncStatus('offline', T.netErr);
                return { ok: false, error: 'pull_failed' };
            }

            await writeLocalSnapshot(res.data.snapshot);
            const after = await readLocalSnapshot();
            conflictInfo = null;
            state.code = useCode;
            state.rev = res.data.rev;
            state.updatedAt = res.data.updatedAt;
            state.syncedHash = after.hash;
            state.cloudSummary = res.data.summary || after.summary;
            saveMeta(state);
            setSyncStatus('synced', '');

            if (shouldReload) {
                location.reload();
            }
            return { ok: true };
        } catch (err) {
            setSyncStatus('offline', T.netErr);
            return { ok: false, error: 'network' };
        }
    }

    async function createNewSyncCode() {
        setSyncStatus('syncing', '');
        try {
            const local = await readLocalSnapshot();
            const res = await apiRequest('create', {
                method: 'POST',
                timeoutMs: 10000,
                body: {
                    summary: local.summary,
                    snapshot: local.snapshot
                }
            });
            if (!res.ok || !res.data.ok || !res.data.code) {
                setSyncStatus('offline', res.data.message || T.netErr);
                return { ok: false };
            }
            conflictInfo = null;
            state.code = res.data.code;
            state.rev = res.data.rev;
            state.updatedAt = res.data.updatedAt;
            state.syncedHash = local.hash;
            state.cloudSummary = res.data.summary || local.summary;
            isCodeVisible = true; // show newly generated code immediately so player can copy it
            saveMeta(state);
            setSyncStatus('synced', '');
            return { ok: true, code: state.code };
        } catch (err) {
            setSyncStatus('offline', T.netErr);
            return { ok: false };
        }
    }

    async function bindExistingCode(rawCode) {
        const code = normalizeCode(rawCode);
        if (!code) {
            statusMessage = T.invalidCode;
            renderModal();
            return;
        }
        setSyncStatus('syncing', '');
        try {
            const metaRes = await apiRequest('meta', { method: 'GET', code: code, timeoutMs: 8000 });
            if (metaRes.status === 404) {
                setSyncStatus(state.code ? 'idle' : 'unbound', T.notFoundCode);
                return;
            }
            if (!metaRes.ok || !metaRes.data.ok) {
                setSyncStatus('offline', metaRes.data.message || T.netErr);
                return;
            }

            const local = await readLocalSnapshot();
            state.code = code;
            state.cloudSummary = metaRes.data.summary || {};
            state.updatedAt = metaRes.data.updatedAt || 0;
            saveMeta(state);

            if (!local.hasData) {
                // Local has no saves: pull cloud immediately and reload!
                await pullFromCloud(code, true);
            } else {
                // Both local and cloud have data: let player explicitly choose!
                conflictInfo = {
                    rev: metaRes.data.rev,
                    updatedAt: metaRes.data.updatedAt,
                    summary: metaRes.data.summary || {},
                    localSummary: local.summary
                };
                setSyncStatus('conflict', '');
            }
        } catch (err) {
            setSyncStatus('offline', T.netErr);
        }
    }

    /**
     * Runs BEFORE TeaVM starts so cloud saves land in IndexedDB before LocalDBStorage reads it.
     * Strict 2.5s timeout so slow/offline servers never delay game launch.
     */
    async function beforeBoot() {
        installIDBWatcher();
        if (!state.code) {
            setSyncStatus('unbound', '');
            return;
        }
        try {
            const local = await readLocalSnapshot();
            const metaRes = await apiRequest('meta', {
                method: 'GET',
                code: state.code,
                timeoutMs: 2500
            });
            if (!metaRes.ok || !metaRes.data.ok) {
                setSyncStatus('offline', '');
                return;
            }

            const cloudRev = metaRes.data.rev || 0;
            const localDirty = !state.syncedHash || local.hash !== state.syncedHash;
            const cloudNewer = cloudRev > (state.rev || 0);

            if (cloudNewer && (!localDirty || !local.hasData)) {
                // Safe auto-pull before game opens IndexedDB!
                await pullFromCloud(state.code, false);
            } else if (cloudNewer && localDirty) {
                // Both sides diverged while offline -> surface conflict dot cleanly
                conflictInfo = {
                    rev: cloudRev,
                    updatedAt: metaRes.data.updatedAt || 0,
                    summary: metaRes.data.summary || {},
                    localSummary: local.summary
                };
                setSyncStatus('conflict', '');
            } else if (!cloudNewer && localDirty && local.hasData) {
                // Local ahead -> boot immediately and push in background
                setSyncStatus('dirty', '');
                scheduleAutoPush(2500);
            } else {
                state.cloudSummary = metaRes.data.summary || state.cloudSummary;
                state.updatedAt = metaRes.data.updatedAt || state.updatedAt;
                saveMeta(state);
                setSyncStatus('synced', '');
            }
        } catch (e) {
            setSyncStatus('offline', '');
        }
    }

    // ==================== Auto-Save Watcher ====================

    function scheduleAutoPush(delayMs) {
        if (!state.code || syncStatus === 'conflict') return;
        if (debounceTimer) clearTimeout(debounceTimer);
        if (syncStatus !== 'syncing') {
            setSyncStatus('dirty', '');
        }
        debounceTimer = setTimeout(function () {
            debounceTimer = null;
            pushToCloud(false, false);
        }, delayMs || 3000);
    }

    let idbPatched = false;
    function installIDBWatcher() {
        if (idbPatched || typeof IDBObjectStore === 'undefined') return;
        idbPatched = true;

        const origPut = IDBObjectStore.prototype.put;
        const origDelete = IDBObjectStore.prototype.delete;

        IDBObjectStore.prototype.put = function () {
            const req = origPut.apply(this, arguments);
            if (!restoringInternal && this.transaction && this.transaction.db && this.transaction.db.name === DB_NAME) {
                scheduleAutoPush(3000);
            }
            return req;
        };

        IDBObjectStore.prototype.delete = function () {
            const req = origDelete.apply(this, arguments);
            if (!restoringInternal && this.transaction && this.transaction.db && this.transaction.db.name === DB_NAME) {
                scheduleAutoPush(3000);
            }
            return req;
        };

        document.addEventListener('visibilitychange', function () {
            if (document.visibilityState === 'hidden' && state.code && syncStatus !== 'conflict') {
                if (debounceTimer) {
                    clearTimeout(debounceTimer);
                    debounceTimer = null;
                }
                pushToCloud(false, true);
            }
        });

        window.addEventListener('pagehide', function () {
            if (state.code && syncStatus !== 'conflict') {
                pushToCloud(false, true);
            }
        });
    }

    // ==================== Local File Export / Import ====================

    async function exportLocalBackup() {
        const local = await readLocalSnapshot();
        const blob = new Blob([JSON.stringify(local.snapshot)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        const ts = new Date().toISOString().slice(0, 10);
        a.href = url;
        a.download = 'shpd-save-' + ts + '.json';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
    }

    function triggerImportBackup() {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.json,application/json';
        input.onchange = async function () {
            const file = input.files && input.files[0];
            if (!file) return;
            try {
                const txt = await file.text();
                const parsed = JSON.parse(txt);
                if (!parsed || typeof parsed !== 'object' || !parsed.files) {
                    throw new Error('bad format');
                }
                await writeLocalSnapshot(parsed);
                statusMessage = T.importOk;
                renderModal();
                setTimeout(function () { location.reload(); }, 400);
            } catch (e) {
                statusMessage = T.importBad;
                renderModal();
            }
        };
        input.click();
    }

    // ==================== Restrained Pixel-Art UI ====================

    function injectStyles() {
        if (document.getElementById('shpd-cloud-css')) return;
        const style = document.createElement('style');
        style.id = 'shpd-cloud-css';
        style.textContent = `
            #shpd-cloud-btn {
                position: fixed;
                top: 6px;
                left: calc(50% - 18px);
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
            #shpd-cloud-btn:hover, #shpd-cloud-btn:focus-visible, #shpd-cloud-btn.alert {
                opacity: 1;
                outline: none;
            }
            #shpd-cloud-btn .dot {
                position: absolute;
                right: 2px;
                bottom: 2px;
                width: 4px;
                height: 4px;
                background: #6f756a;
            }
            #shpd-cloud-btn .dot.synced { background: #66bd55; }
            #shpd-cloud-btn .dot.syncing, #shpd-cloud-btn .dot.dirty { background: #e6c24c; }
            #shpd-cloud-btn .dot.conflict { background: #e69d3c; }
            #shpd-cloud-btn .dot.offline { background: #d96666; }

            #shpd-cloud-backdrop {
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
            #shpd-cloud-backdrop.open { display: flex; }

            .shpd-win {
                width: min(360px, 92vw);
                background: #2b2e28;
                color: #e2e5de;
                padding: 16px;
                font-size: 13px;
                line-height: 1.5;
                box-shadow:
                    0 -3px 0 0 #6f7669,
                    0 3px 0 0 #181a16,
                    -3px 0 0 0 #565c51,
                    3px 0 0 0 #393d35,
                    inset 0 3px 0 0 #3a3e36,
                    inset 0 -3px 0 0 #1f221d;
            }
            .shpd-win-head {
                display: flex;
                align-items: center;
                justify-content: space-between;
                margin-bottom: 12px;
                padding-bottom: 8px;
                border-bottom: 2px solid #1b1d19;
            }
            .shpd-win-title {
                color: #ffff44;
                font-weight: 700;
                font-size: 14px;
                letter-spacing: 0.5px;
            }
            .shpd-close {
                width: 24px;
                height: 24px;
                padding: 0;
                background: #3d413a;
                border: none;
                color: #d8dcd3;
                font: inherit;
                font-size: 14px;
                line-height: 24px;
                cursor: pointer;
                box-shadow: inset 0 2px 0 #5c6257, inset 0 -2px 0 #232621;
            }
            .shpd-close:active { background: #2c2f29; }

            .shpd-muted { color: #9ea499; font-size: 12px; }
            .shpd-err { color: #eb7373; font-size: 12px; margin-top: 8px; }
            .shpd-ok { color: #75cc63; font-size: 12px; }

            .shpd-row {
                display: flex;
                gap: 8px;
                margin-top: 10px;
                align-items: center;
            }
            .shpd-input {
                flex: 1;
                min-width: 0;
                height: 32px;
                padding: 0 8px;
                background: #171915;
                border: 2px solid #4e534a;
                color: #eef1ea;
                font: inherit;
                font-size: 13px;
                outline: none;
                user-select: text;
                -webkit-user-select: text;
            }
            .shpd-input:focus { border-color: #8c9485; }

            .shpd-btn {
                height: 32px;
                padding: 0 10px;
                background: #42473e;
                border: none;
                color: #edf0e9;
                font: inherit;
                font-size: 12px;
                cursor: pointer;
                white-space: nowrap;
                box-shadow:
                    inset 0 2px 0 #62695c,
                    inset 0 -2px 0 #252822,
                    inset 2px 0 0 #52584d,
                    inset -2px 0 0 #2f332c;
            }
            .shpd-btn:hover { background: #4d5349; }
            .shpd-btn:active { background: #333730; }
            .shpd-btn:disabled { opacity: 0.5; cursor: default; }
            .shpd-btn.primary {
                background: #336e2f;
                box-shadow:
                    inset 0 2px 0 #57a350,
                    inset 0 -2px 0 #1d421a,
                    inset 2px 0 0 #458a3f,
                    inset -2px 0 0 #255222;
            }
            .shpd-btn.primary:hover { background: #3c7f37; }
            .shpd-btn.danger {
                background: #6b2f2f;
                box-shadow:
                    inset 0 2px 0 #994949,
                    inset 0 -2px 0 #421b1b;
            }
            .shpd-btn.full { width: 100%; }

            .shpd-code-box {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 6px;
                padding: 8px 10px;
                background: #171915;
                border: 2px solid #494e45;
                margin-top: 6px;
            }
            .shpd-code-val {
                font-size: 13px;
                font-weight: 700;
                color: #f3e07c;
                letter-spacing: 0.6px;
                user-select: text;
                -webkit-user-select: text;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            .shpd-conflict {
                margin-top: 10px;
                padding: 10px;
                background: #231e16;
                border: 2px solid #8a6428;
            }
            .shpd-conflict-head {
                color: #f0bc5e;
                font-weight: 700;
                font-size: 12px;
                margin-bottom: 6px;
            }
            .shpd-sep {
                margin: 12px 0 8px;
                border-top: 2px solid #1b1d19;
            }
            .shpd-foot {
                display: flex;
                justify-content: space-between;
                align-items: center;
                gap: 6px;
                margin-top: 8px;
            }
            .shpd-link {
                background: none;
                border: none;
                padding: 2px 0;
                color: #8f968a;
                font: inherit;
                font-size: 11px;
                cursor: pointer;
                text-decoration: underline;
            }
            .shpd-link:hover { color: #d8dcd3; }
        `;
        document.head.appendChild(style);
    }

    function ensureUI() {
        if (uiBuilt || !document.body) return;
        uiBuilt = true;
        injectStyles();

        const btn = document.createElement('button');
        btn.id = 'shpd-cloud-btn';
        btn.type = 'button';
        btn.title = T.title;
        btn.setAttribute('aria-label', T.title);
        btn.innerHTML =
            '<svg width="14" height="10" viewBox="0 0 14 10" shape-rendering="crispEdges" aria-hidden="true">' +
            '<path fill="#cfd4ca" d="M4 1h5v1h1v1h2v1h1v4h-1v1H2V8H1V5h1V4h1V2h1V1z"/>' +
            '<path fill="#9aa195" d="M2 7h10v1H2z"/>' +
            '</svg><span class="dot" id="shpd-cloud-dot"></span>';

        btn.addEventListener('click', function (e) {
            e.stopPropagation();
            openModal();
        });
        // Prevent canvas from seeing pointer events on the tiny button
        ['pointerdown', 'mousedown', 'touchstart'].forEach(function (ev) {
            btn.addEventListener(ev, function (e) { e.stopPropagation(); });
        });
        document.body.appendChild(btn);

        const backdrop = document.createElement('div');
        backdrop.id = 'shpd-cloud-backdrop';
        backdrop.innerHTML = '<div class="shpd-win" id="shpd-cloud-win"></div>';

        // Block all pointer/key events from leaking to WebGL canvas while dialog is open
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

        updateTriggerDot();
    }

    function updateTriggerDot() {
        const btn = document.getElementById('shpd-cloud-btn');
        const dot = document.getElementById('shpd-cloud-dot');
        if (!btn || !dot) return;
        dot.className = 'dot ' + syncStatus;
        if (syncStatus === 'conflict' || syncStatus === 'offline') {
            btn.classList.add('alert');
        } else {
            btn.classList.remove('alert');
        }
    }

    function setSyncStatus(next, msg) {
        syncStatus = next;
        if (msg !== undefined) statusMessage = msg;
        updateTriggerDot();
        if (modalOpen) renderModal();
    }

    async function openModal() {
        ensureUI();
        modalOpen = true;
        statusMessage = '';
        const backdrop = document.getElementById('shpd-cloud-backdrop');
        if (backdrop) backdrop.classList.add('open');
        await renderModal();
    }

    function closeModal() {
        modalOpen = false;
        const backdrop = document.getElementById('shpd-cloud-backdrop');
        if (backdrop) backdrop.classList.remove('open');
    }

    function escapeHtml(s) {
        return String(s || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    let showApiConfig = false;

    async function renderModal() {
        const win = document.getElementById('shpd-cloud-win');
        if (!win) return;

        let localSummary = null;
        try {
            localSummary = (await readLocalSnapshot()).summary;
        } catch (e) {}

        const statusTextMap = {
            unbound: T.statusUnbound,
            idle: T.statusSynced,
            syncing: T.statusSyncing,
            synced: T.statusSynced + (state.updatedAt ? ' · ' + formatTimeAgo(state.updatedAt) : ''),
            dirty: T.statusDirty,
            conflict: T.statusConflict,
            offline: T.statusOffline
        };
        const busy = syncStatus === 'syncing';

        let html = '<div class="shpd-win-head">' +
            '<span class="shpd-win-title">' + escapeHtml(T.title) + '</span>' +
            '<button class="shpd-close" id="shpd-c-close" type="button">&times;</button>' +
            '</div>';

        if (!state.code) {
            html += '<div class="shpd-muted">' + escapeHtml(T.unboundHint) + '</div>';
            if (localSummary) {
                html += '<div class="shpd-muted" style="margin-top:6px;">' + escapeHtml(T.localLabel + ': ' + localSummary.label) + '</div>';
            }
            html += '<div class="shpd-row">' +
                '<button class="shpd-btn primary full" id="shpd-c-gen" type="button"' + (busy ? ' disabled' : '') + '>' + escapeHtml(T.genBtn) + '</button>' +
                '</div>';
            html += '<div class="shpd-row">' +
                '<input class="shpd-input" id="shpd-c-input" type="text" maxlength="19" autocomplete="off" spellcheck="false" placeholder="' + escapeHtml(T.bindPlaceholder) + '">' +
                '<button class="shpd-btn" id="shpd-c-bind" type="button"' + (busy ? ' disabled' : '') + '>' + escapeHtml(T.bindBtn) + '</button>' +
                '</div>';
        } else {
            const shownCode = isCodeVisible ? state.code : maskCode(state.code);
            html += '<div class="shpd-muted">' + escapeHtml(T.codeLabel) + '</div>';
            html += '<div class="shpd-code-box">' +
                '<span class="shpd-code-val" id="shpd-c-code">' + escapeHtml(shownCode) + '</span>' +
                '<div style="display:flex;gap:4px;">' +
                '<button class="shpd-btn" style="height:24px;padding:0 7px;" id="shpd-c-toggle" type="button">' + escapeHtml(isCodeVisible ? T.hide : T.show) + '</button>' +
                '<button class="shpd-btn" style="height:24px;padding:0 7px;" id="shpd-c-copy" type="button">' + escapeHtml(T.copy) + '</button>' +
                '</div></div>';

            const statusCls = syncStatus === 'synced' ? 'shpd-ok' : (syncStatus === 'offline' || syncStatus === 'conflict' ? 'shpd-err' : 'shpd-muted');
            html += '<div class="' + statusCls + '" style="margin-top:8px;">' + escapeHtml(statusTextMap[syncStatus] || '') + '</div>';

            if (localSummary) {
                html += '<div class="shpd-muted" style="margin-top:4px;">' + escapeHtml(T.localLabel + ': ' + localSummary.label) + '</div>';
            }
            if (state.cloudSummary && state.cloudSummary.label) {
                html += '<div class="shpd-muted">' + escapeHtml(T.cloudLabel + ': ' + state.cloudSummary.label + (state.rev ? ' (v' + state.rev + ')' : '')) + '</div>';
            }

            if (conflictInfo) {
                html += '<div class="shpd-conflict">' +
                    '<div class="shpd-conflict-head">' + escapeHtml(T.conflictTitle) + '</div>' +
                    '<div class="shpd-muted">' + escapeHtml(T.localLabel + ': ' + ((conflictInfo.localSummary && conflictInfo.localSummary.label) || T.emptySave)) + '</div>' +
                    '<div class="shpd-muted">' + escapeHtml(T.cloudLabel + ': ' + ((conflictInfo.summary && conflictInfo.summary.label) || T.emptySave) + ' · ' + formatTimeAgo(conflictInfo.updatedAt)) + '</div>' +
                    '<div class="shpd-row">' +
                    '<button class="shpd-btn primary" style="flex:1;" id="shpd-c-use-cloud" type="button"' + (busy ? ' disabled' : '') + '>' + escapeHtml(T.useCloud) + '</button>' +
                    '<button class="shpd-btn" style="flex:1;" id="shpd-c-use-local" type="button"' + (busy ? ' disabled' : '') + '>' + escapeHtml(T.useLocal) + '</button>' +
                    '</div>' +
                    '<div class="shpd-row" style="justify-content:flex-end;margin-top:6px;">' +
                    '<button class="shpd-link" id="shpd-c-unbind" type="button">' + escapeHtml(T.unbind) + '</button>' +
                    '</div></div>';
            } else {
                html += '<div class="shpd-row">' +
                    '<button class="shpd-btn primary" style="flex:1;" id="shpd-c-push" type="button"' + (busy ? ' disabled' : '') + '>' + escapeHtml(T.pushNow) + '</button>' +
                    '<button class="shpd-btn" style="flex:1;" id="shpd-c-pull" type="button"' + (busy ? ' disabled' : '') + '>' + escapeHtml(T.pullNow) + '</button>' +
                    '<button class="shpd-btn danger" id="shpd-c-unbind" type="button"' + (busy ? ' disabled' : '') + '>' + escapeHtml(T.unbind) + '</button>' +
                    '</div>';
            }
        }

        if (statusMessage) {
            html += '<div class="shpd-err">' + escapeHtml(statusMessage) + '</div>';
        }

        html += '<div class="shpd-sep"></div>';
        html += '<div class="shpd-foot">' +
            '<div style="display:flex;gap:10px;">' +
            '<button class="shpd-link" id="shpd-c-export" type="button">' + escapeHtml(T.exportLocal) + '</button>' +
            '<button class="shpd-link" id="shpd-c-import" type="button">' + escapeHtml(T.importLocal) + '</button>' +
            '</div>' +
            '<button class="shpd-link" id="shpd-c-api-toggle" type="button">' + escapeHtml(T.apiToggle) + '</button>' +
            '</div>';

        if (showApiConfig) {
            html += '<div class="shpd-row">' +
                '<input class="shpd-input" id="shpd-c-api-input" type="text" value="' + escapeHtml(getApiUrl()) + '">' +
                '<button class="shpd-btn" id="shpd-c-api-save" type="button">' + escapeHtml(T.apiSave) + '</button>' +
                '</div>';
        }

        win.innerHTML = html;

        // Wire events
        const byId = function (id) { return document.getElementById(id); };
        byId('shpd-c-close').onclick = closeModal;
        byId('shpd-c-export').onclick = exportLocalBackup;
        byId('shpd-c-import').onclick = triggerImportBackup;
        byId('shpd-c-api-toggle').onclick = function () { showApiConfig = !showApiConfig; renderModal(); };

        if (byId('shpd-c-api-save')) {
            byId('shpd-c-api-save').onclick = function () {
                const v = byId('shpd-c-api-input').value.trim();
                state.apiUrl = v === DEFAULT_API ? '' : v;
                saveMeta(state);
                showApiConfig = false;
                statusMessage = '';
                renderModal();
            };
        }

        if (!state.code) {
            const inp = byId('shpd-c-input');
            inp.addEventListener('input', function () {
                const formatted = formatCodeInput(inp.value);
                if (inp.value !== formatted) inp.value = formatted;
            });
            inp.addEventListener('keydown', function (e) {
                if (e.key === 'Enter') bindExistingCode(inp.value);
            });
            byId('shpd-c-gen').onclick = function () { createNewSyncCode(); };
            byId('shpd-c-bind').onclick = function () { bindExistingCode(inp.value); };
        } else {
            byId('shpd-c-toggle').onclick = function () { isCodeVisible = !isCodeVisible; renderModal(); };
            byId('shpd-c-copy').onclick = function () {
                const copyBtn = byId('shpd-c-copy');
                if (navigator.clipboard && navigator.clipboard.writeText) {
                    navigator.clipboard.writeText(state.code).catch(function () {});
                } else {
                    const ta = document.createElement('textarea');
                    ta.value = state.code;
                    document.body.appendChild(ta);
                    ta.select();
                    try { document.execCommand('copy'); } catch (e) {}
                    ta.remove();
                }
                copyBtn.textContent = T.copied;
                setTimeout(function () { if (copyBtn) copyBtn.textContent = T.copy; }, 1400);
            };

            const doUnbind = function () {
                if (!confirm(T.confirmUnbind)) return;
                if (debounceTimer) clearTimeout(debounceTimer);
                state = { code: '', apiUrl: state.apiUrl || '', rev: 0, syncedHash: '', updatedAt: 0, cloudSummary: null };
                conflictInfo = null;
                isCodeVisible = false;
                saveMeta(state);
                setSyncStatus('unbound', '');
            };

            if (conflictInfo) {
                byId('shpd-c-use-cloud').onclick = function () { pullFromCloud(state.code, true); };
                byId('shpd-c-use-local').onclick = function () { pushToCloud(true, false); };
                byId('shpd-c-unbind').onclick = doUnbind;
            } else {
                byId('shpd-c-push').onclick = function () { pushToCloud(false, false); };
                byId('shpd-c-pull').onclick = function () {
                    if (confirm(T.confirmPull)) pullFromCloud(state.code, true);
                };
                byId('shpd-c-unbind').onclick = doUnbind;
            }
        }
    }

    // Build discreet cloud button once DOM is ready
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', ensureUI);
    } else {
        ensureUI();
    }

    // Export public bridge used by index.html boot()
    window.__shpdCloud = {
        beforeBoot: beforeBoot,
        open: openModal,
        pushNow: function () { return pushToCloud(false, false); },
        pullNow: function () { return pullFromCloud(state.code, true); }
    };
})();

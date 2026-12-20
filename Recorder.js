// ==UserScript==
// @name            Starblast Game Recorder
// @name:ru         Starblast Game Recorder
// @namespace       https://greasyfork.org/ru/users/1252274-julia1233
// @version         2.0.1
// @description     Recording + faithful replay of Starblast.io (clips, highlights, protocol-aware)
// @description:ru  Запись и достоверное воспроизведение Starblast.io: клипы, авто-моменты, понимание протокола
// @author          Julia1233
// @license         GPL-3.0-or-later; https://www.gnu.org/licenses/gpl-3.0.txt
// @homepage        https://greasyfork.org/ru/scripts/554572-starblast-game-recorder/
// @supportURL      https://greasyfork.org/ru/scripts/554572-starblast-game-recorder/feedback
// @match           https://starblast.io/*
// @grant           none
// @icon            https://starblast.io/static/img/icon64.png
// @run-at          document-start
// ==/UserScript==

/*
 * Starblast Game Recorder 2.0.1
 * Copyright (c) 2025 Julia1233
 *
 * This program is free software: you can redistribute it and/or modify it
 * under the terms of the GNU General Public License as published by the Free
 * Software Foundation, either version 3 of the License, or (at your option)
 * any later version.
 *
 * ---------------------------------------------------------------------------
 * USAGE
 *
 *   1. Tampermonkey -> "Create a new script" -> paste this file -> save.
 *   2. Open https://starblast.io/ - recording already runs: the ring buffer
 *      keeps the last minutes, so a clip can be taken after the fight.
 *   3. Panel: ~ (or F2), clip of the last N seconds - F3, start recording
 *      from here - F4, replay the loaded recording - F9 (the game starts
 *      itself). A recording file can also be dropped onto the page.
 *   4. Settings (buffer size, pre-roll, auto clips, name masking, gzip,
 *      offline lobby, password) live in the panel, stored in localStorage.
 *
 * Hotkeys respect the game's own bindings: Shift (secondary weapon),
 * Ctrl (RCS), Alt (fire secondary), R/C/V/U/W/Z/Tab/Esc and the number row
 * are taken, so no modifiers are used at all: ~, F2, F3, F4, F9.
 *
 * Self-contained: no dependencies, only browser APIs (WebSocket,
 * CompressionStream, IndexedDB, Blob, WebCrypto).
 *
 * DESIGN NOTES
 *
 *   - Frames are stored exactly as they arrive (ArrayBuffer, never a Blob),
 *     so a replay reproduces byte order and types.
 *   - Every frame gets a seq number; Blob frames are unwrapped through a queue
 *     that preserves order instead of interleaving.
 *   - Recording never stops: the ring buffer is trimmed by time and size, and
 *     the boot frames (join/welcome/entered) are kept aside so a clip that
 *     started mid-battle still replays into the world.
 *   - Replay waits for the real client join and only then serves the file,
 *     exactly like the server does (welcome after ojct:4).
 *   - Each packet is delivered once: the recorder listens on its own handler
 *     instead of wrapping the game's callbacks.
 *   - Pause/speed never "catch up" - position comes from an absolute clock and
 *     the epoch is recomputed. Seek is reload + fast-forward to a keyframe,
 *     because the stream is delta coded.
 *   - Protocol awareness (kills, deaths, levels, aliens, chat) produces marks
 *     and auto clips.
 *   - Privacy: ecp_key / ecp_custom / steamid are stripped from the join frame;
 *     an optional password encrypts the saved file (AES-GCM + PBKDF2).
 *   - Format sbrec v2: base64 + gzip, metadata, v1 import compatibility.
 */

(function () {
    'use strict';

    if (window.__sbrec2) return;
    window.__sbrec2 = {};

    /* =====================================================================
     * 0. UTILITIES
     * ================================================================== */

    const VERSION = '2.0.1';
    const LOGP = '%c[SBREC]';
    const LOGC = 'color:#37f28d;font-weight:bold';
    const log = (...a) => console.log(LOGP, LOGC, ...a);
    const warn = (...a) => console.warn(LOGP, LOGC, ...a);
    const nowMs = () => performance.now();
    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

    const CFG = {
        ringMs: 120000,          // ring buffer length, ms
        maxBytes: 192 * 1024 * 1024,
        autoClipOnKill: true,    // auto clip on kill/death/level-up
        autoClipScore: 40,       // minimal event weight for an auto clip
        preRoll: 12,             // seconds kept before the event
        postRoll: 6,             // seconds after the event
        mouseHz: 20,             // mousemove sampling rate
        maskNames: false,        // replace player names with player#N
        compress: true,          // gzip the saved file
        offlineLobby: false,     // stub simstatus.json so the lobby works offline
        blockInputOnReplay: true,
        recordInput: true,
    };

    const store = {
        load(key, def) {
            try {
                const v = localStorage.getItem('sbrec_' + key);
                return v === null ? def : JSON.parse(v);
            } catch (e) { return def; }
        },
        save(key, val) {
            try { localStorage.setItem('sbrec_' + key, JSON.stringify(val)); }
            catch (e) { /* приватный режим */ }
        },
    };
    for (const k of ['ringMs', 'autoClipOnKill', 'autoClipScore', 'preRoll',
        'postRoll', 'maskNames', 'compress', 'offlineLobby',
        'blockInputOnReplay', 'recordInput']) {
        CFG[k] = store.load(k, CFG[k]);
    }

    const IS_GAME_URL = (u) => {
        try {
            const url = new URL(String(u), location.href);
            return /(^|\.)starblast\.io$/i.test(url.hostname) &&
                (url.protocol === 'wss:' || url.protocol === 'ws:');
        } catch (e) { return false; }
    };

    function fmtTime(ms) {
        const s = Math.max(0, ms) / 1000;
        const m = Math.floor(s / 60);
        const r = s - m * 60;
        return m > 0 ? m + ':' + (r < 10 ? '0' : '') + r.toFixed(1)
                     : r.toFixed(1) + 'с';
    }
    function fmtBytes(n) {
        if (n > 1048576) return (n / 1048576).toFixed(1) + ' МБ';
        if (n > 1024) return (n / 1024).toFixed(0) + ' КБ';
        return n + ' Б';
    }
    const b64 = (bytes) => {
        let s = '';
        const CH = 0x8000;
        for (let i = 0; i < bytes.length; i += CH) {
            s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
        }
        return btoa(s);
    };
    const unb64 = (str) => {
        const bin = atob(str);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
    };
    async function gzipBytes(bytes) {
        if (typeof CompressionStream === 'undefined') return null;
        try {
            const cs = new CompressionStream('gzip');
            const stream = new Blob([bytes]).stream().pipeThrough(cs);
            return new Uint8Array(await new Response(stream).arrayBuffer());
        } catch (e) { return null; }
    }
    async function gunzipBytes(bytes) {
        if (typeof DecompressionStream === 'undefined') return null;
        try {
            const ds = new DecompressionStream('gzip');
            const stream = new Blob([bytes]).stream().pipeThrough(ds);
            return new Uint8Array(await new Response(stream).arrayBuffer());
        } catch (e) { return null; }
    }

    /*
     * Optional password protection.
     *
     * AES-GCM with a PBKDF2-SHA-256 key (250k iterations), random salt and IV
     * per save. The payload is the usual recording JSON (gzipped when possible),
     * wrapped into a small envelope that still starts with "format": "sbrec",
     * so import can tell an encrypted file from a plain one and ask for the
     * password only then. The password is never stored anywhere.
     */
    const ENC = {
        iter: 250000,
        async key(pass, salt, iter, usage) {
            const base = await crypto.subtle.importKey(
                'raw', new TextEncoder().encode(pass),
                { name: 'PBKDF2' }, false, ['deriveKey']);
            return crypto.subtle.deriveKey({
                name: 'PBKDF2', salt, iterations: iter || this.iter,
                hash: 'SHA-256',
            }, base, { name: 'AES-GCM', length: 256 }, false, [usage]);
        },

        /** text -> envelope object (ready to be JSON.stringify'd). */
        async seal(text, pass) {
            if (!crypto || !crypto.subtle) throw new Error('нет WebCrypto');
            const raw = new TextEncoder().encode(text);
            const packed = await gzipBytes(raw);
            const body = packed && packed.length < raw.length ? packed : raw;
            const salt = crypto.getRandomValues(new Uint8Array(16));
            const iv = crypto.getRandomValues(new Uint8Array(12));
            const key = await this.key(pass, salt, this.iter, 'encrypt');
            const ct = await crypto.subtle.encrypt(
                { name: 'AES-GCM', iv }, key, body);
            return {
                format: 'sbrec', v: 2,
                enc: {
                    alg: 'AES-GCM', kdf: 'PBKDF2', hash: 'SHA-256',
                    iter: this.iter, salt: b64(salt), iv: b64(iv),
                    gz: body !== raw,
                },
                data: b64(new Uint8Array(ct)),
            };
        },

        /** envelope object -> text (throws on a wrong password). */
        async open(env, pass) {
            if (!crypto || !crypto.subtle) throw new Error('нет WebCrypto');
            const e = env.enc || {};
            const key = await this.key(pass, unb64(e.salt || ''),
                Number(e.iter) || this.iter, 'decrypt');
            let plain;
            try {
                plain = await crypto.subtle.decrypt(
                    { name: 'AES-GCM', iv: unb64(e.iv || '') },
                    key, unb64(env.data || ''));
            } catch (err) {
                throw new Error('Неверный пароль или файл повреждён');
            }
            let bytes = new Uint8Array(plain);
            if (e.gz) {
                const un = await gunzipBytes(bytes);
                if (un) bytes = un;
            }
            return new TextDecoder().decode(bytes);
        },
    };

    /* =====================================================================
     * 1. PROTOCOL - mini codec (only what a recording needs)
     *
     * All numbers are little-endian, the first byte is the packet type.
     * 255 is a container: [uint8 len][len bytes of packet]... (recursive)
     * ================================================================== */

    const PT = {
        SHIP: 0, SURVIVAL: 71, LASER: 100, KILL: 150, MODULE: 155,
        SCOREBOARD: 200, SCOREBOARD_SURV: 201, WAVE: 206, CHAT: 240,
        ALIEN_KILL: 222, COUNT: 250, BATCH: 255,
    };

    function splitBatch(bytes) {
        const out = [];
        const walk = (u8) => {
            if (!u8 || !u8.length) return;
            if (u8[0] === PT.BATCH) {
                let o = 1;
                while (o < u8.length) {
                    const len = u8[o];
                    o += 1;
                    if (!len || o + len > u8.length) break;
                    walk(u8.subarray(o, o + len));
                    o += len;
                }
            } else {
                out.push(u8);
            }
        };
        walk(bytes);
        return out;
    }

    const dv = (u8) => new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const u16 = (v, o) => v.getUint16(o, true);
    const u32 = (v, o) => v.getUint32(o, true);
    const f32 = (v, o) => v.getFloat32(o, true);

    /** Разбор полезной нагрузки одного пакета в «факт». */
    function readPacket(u8) {
        const type = u8[0];
        const len = u8.length;
        const v = dv(u8);
        switch (type) {
            case PT.SHIP: {
                if (len < 56) return { type, truncated: true };
                const flags = u8[2];
                const typeFlags = u16(v, 14);
                return {
                    type, kind: 'ship', shipId: u8[1], alive: !!(flags & 1),
                    lives: (flags >> 2) & 7, hue: u8[3],
                    serverTick: u32(v, 4), angle: u16(v, 12),
                    shipType: typeFlags & 0x3FF, glide: !!(typeFlags & 0x4000),
                    x: f32(v, 16), y: f32(v, 20),
                    stun: u8[40], rank: u8[41], shield: u16(v, 42),
                    generator: u16(v, 44), crystals: u16(v, 46),
                    score: u32(v, 48), levels: u32(v, 52),
                };
            }
            case PT.KILL: {
                if (len < 12) return { type, truncated: true };
                const packed = u32(v, 8);
                return {
                    type, kind: 'kill', victim: u8[1], killer: u8[2],
                    bonus: u32(v, 4), revenge: !!(packed & 0x80000000),
                    killerScore: packed & 0x7FFFFFFF,
                    rank: len > 12 ? u8[12] : 100,
                };
            }
            case PT.ALIEN_KILL: {
                if (len < 8) return { type, truncated: true };
                return {
                    type, kind: 'alienKill', alienId: u16(v, 2),
                    killer: u16(v, 4), score: u16(v, 6),
                };
            }
            case PT.SCOREBOARD:
            case PT.SCOREBOARD_SURV: {
                const n = len > 1 ? u8[1] : 0;
                const ships = [];
                for (let i = 0, o = 2; i < n && o + 8 <= len; i++, o += 8) {
                    const fl = u8[o + 3];
                    ships.push({
                        id: u8[o], alive: !!(fl & 1),
                        level: ((fl >> 5) & 7) + 1,
                        score: u32(v, o + 4) & 0xFFFFFF,
                        model: (u32(v, o + 4) >> 24) + 1,
                    });
                }
                return { type, kind: 'scoreboard', survival: type === PT.SCOREBOARD_SURV, ships };
            }
            case PT.CHAT: {
                let text = '';
                for (let i = 2; i < len; i++) text += String.fromCharCode(u8[i]);
                return { type, kind: 'chat', sender: u8[1], text };
            }
            case PT.MODULE: {
                if (len < 10) return { type, truncated: true };
                return { type, kind: 'module', station: u8[1], module: u8[2] };
            }
            case PT.WAVE: {
                if (len < 10) return { type, truncated: true };
                return {
                    type, kind: 'wave', wave: u8[1], startTick: u32(v, 2),
                    asteroids: u16(v, 6), aliens: u16(v, 8),
                };
            }
            case PT.SURVIVAL: {
                if (len < 5) return { type, truncated: true };
                return { type, kind: 'survival', startTick: u32(v, 1) };
            }
            case PT.COUNT: {
                if (len < 6) return { type, truncated: true };
                return {
                    type, kind: 'count', system: u8[1], total: u32(v, 2),
                };
            }
            default:
                return { type, kind: 'other' };
        }
    }

    /** Разбор текстового кадра: control-сообщение / ping / статус ввода. */
    function readText(text) {
        const t = String(text).trim();
        if (t === 'ping') return { kind: 'ping' };
        if (t === 'pong') return { kind: 'pong' };
        if (t[0] === '{') {
            try {
                const obj = JSON.parse(t);
                if (obj && typeof obj.name === 'string') {
                    return { kind: 'control', name: obj.name, data: obj.data, obj };
                }
                return { kind: 'json', obj };
            } catch (e) { return { kind: 'text', raw: t }; }
        }
        if (/^\d+$/.test(t)) return { kind: 'status', raw: Number(t) };
        return { kind: 'text', raw: t };
    }

    /* =====================================================================
     * 2. STORAGE: ring buffer of frames, counters and marks
     * ================================================================== */

    let frameSeq = 0;

    class Ring {
        constructor() {
            this.frames = [];
            this.bytes = 0;
            this.startMs = null;      // performance.now of the first frame
            this.t0 = null;           // monotonic timestamp of the session start
        }
        reset() {
            this.frames = [];
            this.bytes = 0;
            this.startMs = null;
            this.t0 = null;
        }
        get durationMs() {
            if (!this.frames.length) return 0;
            return this.frames[this.frames.length - 1].t;
        }
        add(frame) {
            if (this.t0 === null) this.t0 = frame.rawMs;
            frame.t = Math.max(0, Math.round(frame.rawMs - this.t0));
            delete frame.rawMs;
            this.frames.push(frame);
            this.bytes += frame.size || 0;
            this.trim();
            return frame;
        }
        /** Оставить только кадры после `t` и сдвинуть их к нулю. */
        cutTo(t) {
            if (!this.frames.length) return 0;
            const kept = [];
            let bytes = 0;
            for (const f of this.frames) {
                if (f.t >= t) {
                    f.t -= t;
                    kept.push(f);
                    bytes += f.size || 0;
                }
            }
            const dropped = this.frames.length - kept.length;
            this.frames = kept;
            this.bytes = bytes;
            // move the base so new frames keep counting from zero
            if (this.t0 !== null) this.t0 += t;
            return dropped;
        }

        trim() {
            const maxMs = CFG.ringMs;
            let dropped = 0;
            while (this.frames.length > 2 &&
                   (this.durationMs - this.frames[0].t > maxMs ||
                    this.bytes > CFG.maxBytes)) {
                const f = this.frames.shift();
                this.bytes -= f.size || 0;
                dropped++;
            }
            if (dropped && this.frames.length) {
                // re-base so the live window starts at t=0; the shift is
                // reported to the outside world so marks can follow it
                const base = this.frames[0].t;
                if (base > 0) {
                    for (const f of this.frames) f.t -= base;
                    this.t0 += base;
                    this.lastShift = base;
                }
            }
            return dropped;
        }
        slice(t0, t1) {
            const out = [];
            for (const f of this.frames) {
                if (f.t >= t0 && f.t <= t1) {
                    out.push(Object.assign({}, f, { t: f.t - t0 }));
                }
            }
            return out;
        }
    }

    class Session {
        constructor() {
            this.ring = new Ring();
            this.marks = [];
            this.localId = null;
            this.ownName = '';
            this.mode = null;
            this.counters = {
                in: 0, out: 0, input: 0, packets: 0, unknown: 0,
                truncated: 0, kills: 0, deaths: 0, level: 1, drops: 0,
            };
            this.levels = 0;
            this.meta = {};
            this.lastGapAt = 0;
            this.connected = false;
            this.startedAt = Date.now();
            this.socketInfo = null;
            this.pendingClips = new Map();
            this._mouseAt = 0;
            // boot frames (join/welcome/entered) are kept aside: a clip that
            // started mid-battle must still replay into the world
            this.bootstrapFrames = [];
        }

        /** Запомнить кадр входа в мир (до 4 штук, без дублей). */
        rememberBootstrap(item) {
            const key = item.d + '|' + item.k + '|' + (item.text || '');
            if (this.bootstrapFrames.some((x) => x.key === key)) return;
            this.bootstrapFrames.push(Object.assign({ key }, item));
            if (this.bootstrapFrames.length > 4) this.bootstrapFrames.shift();
        }

        /**
         * Start recording from the current moment: everything before is
         * dropped and timing restarts at zero. Boot frames are kept aside and
         * injected on save, otherwise the replay could not enter the game.
         */
        startHere() {
            if (!this.ring.frames.length) {
                UI.notice('Буфер пуст — записывать пока нечего', 'warn');
                return false;
            }
            const t = this.ring.durationMs;
            const dropped = this.ring.cutTo(t);
            for (const m of this.marks) m.t -= t;
            this.marks = this.marks.filter((m) => m.t > 0);
            this.counters.kills = 0;
            this.counters.deaths = 0;
            this.counters.level = 1;
            this._markSig = null;
            this.mark({
                kind: 'start', label: 'начало записи', icon: 'flag',
                weight: 0, noAutoClip: true, t: 0,
            });
            UI.notice('Запись идёт с этого момента · убрано ' + dropped + ' кадров');
            UI.toast({ icon: 'flag', label: 'Запись начинается здесь',
                detail: 'всё, что было раньше, не попадёт в файл' });
            return true;
        }

        noteSocket(info) {
            if (!this.socketInfo) this.socketInfo = info;
            this.meta.server = this.meta.server || info.host;
        }

        pushIn(payload, isBinary) {
            this.counters.in++;
            if (isBinary) {
                const bytes = payload instanceof Uint8Array ? payload
                    : new Uint8Array(payload);
                const frame = this.ring.add({
                    rawMs: nowMs(), d: 'in', k: 'bin', bytes,
                    size: bytes.length + 24,
                });
                this.counters.packets++;
                this.applyShift();
                this.scan(bytes, frame.t);
                return frame;
            }
            const text = String(payload);
            this.ring.add({
                rawMs: nowMs(), d: 'in', k: 'txt', text,
                size: text.length + 24,
            });
            const info = readText(text);
            if (info.kind === 'control') {
                if (info.name === 'welcome') {
                    this.rememberBootstrap({ d: 'in', k: 'txt', text });
                    this.meta.bootstrap = true;
                    this.meta.mode = this.meta.mode ||
                        (info.data && info.data.mode && (info.data.mode.id ||
                            info.data.mode)) || null;
                    this.meta.version = info.data && info.data.version;
                    this.meta.seed = info.data && info.data.seed;
                    this.meta.size = info.data && info.data.size;
                    this.mark({ kind: 'welcome', label: 'Комната создана',
                        icon: '🏠', weight: 0, silent: true });
                } else if (info.name === 'entered') {
                    this.rememberBootstrap({ d: 'in', k: 'txt', text });
                    const id = info.data && info.data.shipid;
                    if (typeof id === 'number') this.localId = id;
                    this.mark({ kind: 'entered', label: 'Вход в игру',
                        icon: '🚀', weight: 0, silent: true });
                } else if (info.name === 'player_name') {
                    const d = info.data || {};
                    if (typeof d.id === 'number') {
                        this.names = this.names || {};
                        this.names[d.id] = String(d.player_name || '');
                    }
                }
            }
            return null;
        }

        pushOut(payload) {
            this.counters.out++;
            let text = null, bytes = null, isBin = false;
            if (typeof payload === 'string') {
                text = payload;
            } else if (payload instanceof ArrayBuffer ||
                       ArrayBuffer.isView(payload)) {
                bytes = payload instanceof Uint8Array ? payload
                    : new Uint8Array(payload);
                isBin = true;
            } else {
                text = String(payload);
            }
            if (text !== null) {
                text = sanitizeOut(text);
                const info = readText(text);
                if (info.kind === 'control' && info.name === 'ojct:4') {
                    this.rememberBootstrap({ d: 'out', k: 'txt', text });
                    this.ownName = (info.data && info.data.player_name) || '';
                    this.meta.joinSeen = this.meta.joinSeen === undefined
                        ? this.ring.durationMs : this.meta.joinSeen;
                    if (Replay) Replay.onJoin(info, this);
                }
            }
            this.ring.add({
                rawMs: nowMs(), d: 'out',
                k: isBin ? 'bin' : 'txt',
                bytes, text,
                size: (isBin ? bytes.length : text.length) + 24,
            });
            this.applyShift();
            return text;
        }

        addInput(event, data) {
            if (!CFG.recordInput) return;
            this.counters.input++;
            this.ring.add({
                rawMs: nowMs(), d: 'inp', k: 'inp', event, data,
                size: 40,
            });
            this.applyShift();
        }

        /** Кольцо выбросило старые кадры — сдвигаем метки на столько же. */
        applyShift() {
            const shift = this.ring.lastShift;
            if (!shift) return;
            this.ring.lastShift = 0;
            for (const m of this.marks) m.t -= shift;
            this.marks = this.marks.filter((m) => m.t >= 0);
        }

        mark(m) {
            const anchor = m.t !== undefined ? m.t : this.ring.durationMs;
            const item = Object.assign({
                t: anchor,
                kind: m.kind || 'mark',
                label: m.label || '',
                icon: m.icon || '•',
                weight: m.weight === undefined ? 10 : m.weight,
                detail: m.detail || '',
            }, m);
            this.marks.push(item);
            if (!m.silent) {
                UI.toast({
                    icon: TOAST_ICON[item.kind] || 'rec',
                    label: item.label, detail: item.detail,
                    kind: item.kind === 'death' ? 'warn' : 'ok',
                });
            }
            if (CFG.autoClipOnKill && item.weight >= CFG.autoClipScore &&
                !m.noAutoClip) {
                this.scheduleAutoClip(item);
            }
            UI.refresh();
            return item;
        }

        scheduleAutoClip(mark) {
            const key = mark.kind;
            const last = this.pendingClips.get(key);
            if (last && mark.t - last.t < CFG.postRoll * 1000) return;
            this.pendingClips.set(key, mark);
            const post = CFG.postRoll * 1000;
            setTimeout(() => {
                this.pendingClips.delete(key);
                const t0 = Math.max(0, mark.t - CFG.preRoll * 1000);
                const t1 = Math.min(this.ring.durationMs, mark.t + post);
                if (t1 - t0 < 1000) return;
                Saver.clip({ t0, t1, title: mark.label });
            }, post + 250);
        }

        /** Разбор бинарного кадра: обновляет счётчики и ставит метки. */
        scan(bytes, t) {
            let pks;
            try { pks = splitBatch(bytes); } catch (e) { return; }
            for (const u8 of pks) {
                let pk;
                try { pk = readPacket(u8); } catch (e) { continue; }
                if (pk.truncated) { this.counters.truncated++; continue; }
                if (pk.kind === 'other') {
                    if (u8[0] > 0 && u8[0] !== PT.BATCH) this.counters.unknown++;
                    continue;
                }
                if (pk.kind === 'kill') this.onKill(pk, t);
                else if (pk.kind === 'alienKill') this.onAlienKill(pk, t);
                else if (pk.kind === 'scoreboard') this.onScoreboard(pk, t);
                else if (pk.kind === 'chat') this.onChat(pk, t);
                else if (pk.kind === 'wave' && !this.meta.wave) {
                    this.meta.wave = pk.wave;
                    this.mark({ kind: 'wave', label: 'Волна ' + pk.wave,
                        icon: '🌊', weight: 24, t });
                } else if (pk.kind === 'module') {
                    this.mark({ kind: 'module', label: 'Модуль станции уничтожен',
                        icon: '💥', weight: 40, t });
                } else if (pk.kind === 'survival') {
                    this.mark({ kind: 'survival', label: 'Режим выживания',
                        icon: '☠️', weight: 26, t });
                }
            }
        }

        onKill(pk, t) {
            const me = this.localId;
            const isKill = me !== null && pk.killer === me;
            const isDeath = me !== null && pk.victim === me;
            if (isKill) {
                this.counters.kills++;
                const prev = this.lastKillAt || -1e9;
                this.lastKillAt = t;
                const chain = (t - prev) < 4500 ? (this.killChain || 1) + 1 : 1;
                this.killChain = chain;
                const label = chain >= 2 ? chain + '× убийство' : 'Убийство';
                this.mark({
                    kind: chain >= 2 ? 'multikill' : 'kill',
                    label, icon: chain >= 2 ? '🔥' : '⚔️',
                    weight: 45 + (chain - 1) * 8 + Math.min(30, (pk.bonus || 0) / 25),
                    detail: 'бонус ' + (pk.bonus || 0) +
                        (pk.revenge ? ' · реванш' : '') + ' · t=' + fmtTime(t),
                    t,
                });
            } else if (isDeath) {
                this.counters.deaths++;
                this.killChain = 0;
                this.mark({
                    kind: 'death', label: 'Смерть', icon: '💀',
                    weight: 32, detail: 't=' + fmtTime(t), t,
                });
            }
        }

        onAlienKill(pk, t) {
            if (this.localId !== null && pk.killer === this.localId) {
                const big = pk.score >= 100;
                this.mark({
                    kind: 'alien', label: big ? 'Убит крупный пришелец'
                        : 'Пришелец уничтожен',
                    icon: '👾', weight: big ? 48 : 18,
                    detail: 'награда ' + pk.score, t,
                });
            }
        }

        onScoreboard(pk, t) {
            if (this.localId === null) return;
            const row = pk.ships.find(s => s.id === this.localId);
            if (!row) return;
            if (row.level > this.counters.level) {
                this.counters.level = row.level;
                this.mark({
                    kind: 'level', label: 'Уровень ' + row.level,
                    icon: '⭐', weight: 21 + row.level * 2,
                    detail: 'счёт ' + row.score, t,
                });
            }
        }

        onChat(pk, t) {
            const me = (this.ownName || '').toLowerCase();
            const hit = me && pk.text.toLowerCase().includes(me);
            if (hit) {
                this.mark({
                    kind: 'chat', label: 'Упоминание в чате',
                    icon: '💬', weight: 30, detail: pk.text.slice(0, 80), t,
                });
            }
        }

        estimateBytes() { return this.ring.bytes; }
    }

    /** Вычищаем секреты из исходящего join-кадра. */
    function sanitizeOut(text) {
        if (text.indexOf('ecp') === -1 && text.indexOf('steamid') === -1 &&
            text.indexOf('key') === -1) return text;
        try {
            const obj = JSON.parse(text);
            const d = obj && obj.data;
            if (d && typeof d === 'object') {
                let changed = false;
                for (const k of ['ecp_key', 'ecpKey', 'ecp_custom', 'steamid',
                    'key', 'token', 'hash']) {
                    if (k in d) {
                        d[k] = (k === 'ecp_custom') ? null : '';
                        changed = true;
                    }
                }
                if (changed) return JSON.stringify(obj);
            }
            return text;
        } catch (e) { return text; }
    }

    /* =====================================================================
     * 3. WebSocket INTERCEPTION
     *
     * Key principle: never touch the page. We add our own native 'message'
     * listener on the socket (independent of the game's handlers) and replace
     * only send/close on the instance. No wrapping of foreign callbacks means
     * no double delivery and no leaks.
     * ================================================================== */

    const NativeWS = window.WebSocket;
    if (!NativeWS) return;

    const NativeAdd = NativeWS.prototype.addEventListener;
    const NativeRemove = NativeWS.prototype.removeEventListener;
    const NativeSend = NativeWS.prototype.send;
    const NativeClose = NativeWS.prototype.close;

    const Session_ = new Session();
    const sockets = new WeakMap();

    // Declared early (var): a WebSocket may be created before the Replay
    // object below is assigned.
    var Replay;
    let REPLAY_WANTED = store.load('replayArmed', false);
    const fakeSockets = [];

    function socketState(ws, url) {
        let st = sockets.get(ws);
        if (!st) {
            st = {
                url: String(url || ''),
                host: (() => {
                    try { return new URL(String(url)).host; } catch (e) { return ''; }
                })(),
                game: IS_GAME_URL(url),
                open: false,
                joined: false,
                pending: [],
                pendingSeq: 0,
                flushedSeq: 0,
                closed: false,
            };
            sockets.set(ws, st);
        }
        return st;
    }

    /**
     * Blob frames arrive asynchronously, so they are stored in a map
     * "seq -> frame" and flushed strictly in order by flushUpTo().
     */
    function enqueueBlob(st, seq, blob, cb) {
        const item = { seq, ready: false };
        st.pending.push(item);
        blob.arrayBuffer().then((buf) => {
            item.buf = buf;
            item.ready = true;
            st.pending.sort((a, b) => a.seq - b.seq);
            while (st.pending.length && st.pending[0].ready) {
                const it = st.pending.shift();
                cb(it.buf);
            }
        }).catch(() => {});
    }

    function attachRecorder(ws, url) {
        const st = socketState(ws, url);
        if (!st.game) return st;

        // 1) our own listener, independent of the game code
        NativeAdd.call(ws, 'open', () => {
            st.open = true;
            Session_.connected = true;
            Session_.noteSocket(st);
            UI.refresh();
        });
        NativeAdd.call(ws, 'close', () => {
            st.closed = true;
            Session_.connected = false;
            UI.refresh();
        });

        let seq = 0;
        NativeAdd.call(ws, 'message', (ev) => {
            const data = ev.data;
            const mySeq = ++seq;
            if (data instanceof Blob) {
                enqueueBlob(st, mySeq, data, (buf) => {
                    Session_.pushIn(new Uint8Array(buf), true);
                });
            } else if (data instanceof ArrayBuffer) {
                Session_.pushIn(new Uint8Array(data), true);
            } else if (ArrayBuffer.isView(data)) {
                Session_.pushIn(new Uint8Array(
                    data.buffer.slice(data.byteOffset,
                        data.byteOffset + data.byteLength)), true);
            } else {
                Session_.pushIn(data, false);
            }
        });

        // 2) send replaced on the instance, not globally
        try {
            Object.defineProperty(ws, 'send', {
                configurable: true,
                writable: true,
                value: function (data) {
                    try {
                        if (!this.__sbrecMuted) Session_.pushOut(data);
                    } catch (e) { warn('send hook', e); }
                    return NativeSend.call(this, data);
                },
            });
        } catch (e) { warn('не удалось обернуть send', e); }

        try {
            Object.defineProperty(ws, 'close', {
                configurable: true,
                writable: true,
                value: function () {
                    st.closed = true;
                    return NativeClose.apply(this, arguments);
                },
            });
        } catch (e) { /* не критично */ }

        log('сокет под наблюдением:', st.host);
        return st;
    }

    function FakeWSWrapper(url, protocols) {
        if ((Replay && Replay.shouldIntercept(url)) ||
            (REPLAY_WANTED && IS_GAME_URL(url))) {
            return new FakeSocket(String(url));
        }
        const ws = protocols === undefined
            ? new NativeWS(url)
            : new NativeWS(url, protocols);
        try { attachRecorder(ws, url); } catch (e) { warn('attach', e); }
        return ws;
    }
    FakeWSWrapper.prototype = NativeWS.prototype;
    try {
        Object.defineProperty(FakeWSWrapper, 'name', { value: 'WebSocket' });
        for (const k of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) {
            Object.defineProperty(FakeWSWrapper, k, { value: NativeWS[k] });
        }
        Object.setPrototypeOf(FakeWSWrapper, NativeWS);
    } catch (e) { /* ignore */ }
    window.WebSocket = FakeWSWrapper;

    /* =====================================================================
     * 4. LOCAL INPUT (for the overlay and for understanding a recording)
     * ================================================================== */

    function setupInputCapture() {
        const isTyping = (el) => el && (
            el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' ||
            el.isContentEditable);

        const record = () => CFG.recordInput && Session_.connected;
        document.addEventListener('keydown', (e) => {
            if (!record() || isTyping(e.target)) return;
            Session_.addInput('key', { code: e.code, key: e.key,
                down: 1, shift: e.shiftKey, ctrl: e.ctrlKey });
        }, true);
        document.addEventListener('keyup', (e) => {
            if (!record() || isTyping(e.target)) return;
            Session_.addInput('key', { code: e.code, key: e.key, down: 0 });
        }, true);
        for (const type of ['mousedown', 'mouseup']) {
            document.addEventListener(type, (e) => {
                if (!record()) return;
                Session_.addInput('button', { button: e.button, down: type === 'mousedown' });
            }, true);
        }
        document.addEventListener('wheel', (e) => {
            if (!record()) return;
            Session_.addInput('wheel', { dy: Math.sign(e.deltaY) });
        }, { capture: true, passive: true });
        // The game holds pointer lock: real motion comes as movementX/Y while
        // clientX/Y stay frozen, so movement is what gets recorded.
        document.addEventListener('mousemove', (e) => {
            if (!record()) return;
            const t = nowMs();
            if (t - Session_._mouseAt < 1000 / CFG.mouseHz) return;
            Session_._mouseAt = t;
            Session_.addInput('mouse', {
                mx: e.movementX || 0, my: e.movementY || 0,
                x: e.clientX, y: e.clientY,
                w: window.innerWidth, h: window.innerHeight,
            });
        }, { capture: true, passive: true });
        document.addEventListener('pointerlockchange', () => {
            if (!CFG.recordInput) return;
            Session_.addInput('pointerlock', {
                locked: document.pointerLockElement !== null,
            });
        });

        // During a replay live input must not fight the recorded world: user
        // events are swallowed on the canvas only, the panel and hotkeys keep
        // working.
        const shield = (e) => {
            if (!e.isTrusted || !CFG.blockInputOnReplay) return;
            if (Replay && (Replay.state === 'playing' || Replay.state === 'ff')) {
                const t = e.target;
                const onCanvas = t && (t.tagName === 'CANVAS' ||
                    t.id === 'game' || t.tagName === 'BODY');
                if (onCanvas) {
                    e.stopImmediatePropagation();
                    e.preventDefault();
                }
            }
        };
        for (const type of ['mousedown', 'mouseup', 'mousemove', 'keydown',
            'keyup', 'wheel', 'contextmenu']) {
            window.addEventListener(type, shield, true);
        }
    }

    /* =====================================================================
     * 5. SAVING (sbrec v2 format, v1 import compatibility)
     * ================================================================== */

    const ClipStore = {
        items: [],
        max: 10,
        add(entry) {
            this.items.push(entry);
            while (this.items.length > this.max) this.items.shift();
            if (UI.el) UI.renderClips();
        },
        remove(id) {
            this.items = this.items.filter((x) => x.id !== id);
            if (UI.el) UI.renderClips();
        },
    };

    const Saver = {
        /** Скрыть имена игроков в текстовых кадрах (если включено). */
        maskText(text) {
            if (!CFG.maskNames) return text;
            try {
                const obj = JSON.parse(text);
                if (obj && obj.data && typeof obj.data === 'object' &&
                    typeof obj.data.player_name === 'string') {
                    obj.data.player_name = 'player#' +
                        (obj.data.id !== undefined ? obj.data.id : 'x');
                    return JSON.stringify(obj);
                }
            } catch (e) { /* не JSON — не трогаем */ }
            return text;
        },

        build(t0, t1, title) {
            const frames = [];
            let inC = 0, outC = 0, inpC = 0, raw = 0;
            for (const f of Session_.ring.frames) {
                if (f.t < t0 || f.t > t1) continue;
                const out = { t: f.t - t0, d: f.d, k: f.k };
                if (f.k === 'bin') {
                    out.b = b64(f.bytes);
                    raw += f.bytes.length;
                    if (f.d === 'in') inC++; else outC++;
                } else if (f.k === 'txt') {
                    out.s = this.maskText(f.text);
                    raw += f.text.length;
                    if (f.d === 'in') inC++; else outC++;
                } else {
                    out.e = f.event;
                    out.i = f.data;
                    inpC++;
                }
                frames.push(out);
            }
            // The clip may have started mid-battle ("record from here"), so
            // there is no welcome/entered in the window and the replay would
            // not enter the game. Boot frames are prepended, the rest shifted.
            if (!frames.some(f => f.k === 'txt' && f.d === 'in' &&
                /welcome/.test(f.s || ''))) {
                const boot = Session_.bootstrapFrames || [];
                if (boot.length) {
                    const shift = 3;
                    for (const f of frames) f.t += shift;
                    const pre = boot.map((b, i) => {
                        const o = { t: i, d: b.d, k: 'txt' };
                        o.s = b.d === 'out' ? this.maskText(b.text)
                            : b.text;
                        raw += (b.text || '').length;
                        return o;
                    });
                    frames.unshift(...pre);
                }
            }

            const marks = Session_.marks
                .filter(m => m.t >= t0 && m.t <= t1 && m.weight > 0)
                .map(m => ({ t: m.t - t0, kind: m.kind, label: m.label }));
            // "recording started before joining": without welcome/entered the
            // replay cannot bind the local ship
            let bootstrap = false;
            for (const f of frames) {
                if (f.k === 'txt' && f.d === 'in' && /welcome/.test(f.s || '')) {
                    bootstrap = true;
                    break;
                }
            }
            const meta = Object.assign({}, Session_.meta, {
                name: (title || Session_.ownName || 'session') +
                    ' · ' + fmtTime(t1 - t0),
                player: CFG.maskNames ? 'player' : (Session_.ownName || null),
                local_id: Session_.localId,
                server: (Session_.socketInfo || {}).host || null,
                duration_ms: Math.max(0, Math.round(t1 - t0)),
                frame_count: frames.length,
                recorded_by: 'Recorder.js ' + VERSION,
                created: new Date().toISOString(),
                bootstrap,
                clip: { from_ms: Math.round(t0), to_ms: Math.round(t1) },
                stats: {
                    in: inC, out: outC, input: inpC,
                    kills: Session_.counters.kills,
                    deaths: Session_.counters.deaths,
                },
            });
            return {
                format: 'sbrec', v: 2, meta, frames, marks,
                highlights: marks,
                __rawBytes: raw,
            };
        },

        /** Клип в память (без скачивания): список в панели. */
        async clip({ t0 = 0, t1 = null, title = '' } = {}) {
            if (!Session_.ring.frames.length) return;
            t1 = t1 === null ? Session_.ring.durationMs : t1;
            t0 = clamp(t0, 0, Math.max(0, t1 - 1));
            const obj = this.build(t0, t1, title);
            if (!obj.frames.length) return;
            const { bytes, gz } = await this.serialize(obj);
            const name = String(obj.meta.name)
                .replace(/[^\w\-. а-яА-ЯёЁ]+/gi, '_').slice(0, 60) +
                (gz ? '.sbrec' : '.json');
            const entry = {
                id: 'c' + Date.now() + Math.floor(Math.random() * 1e4),
                title: title || 'клип',
                t: t0,
                dur: t1 - t0,
                bytes, gz, name, obj,
                size: bytes.length,
                createdAt: Date.now(),
            };
            ClipStore.add(entry);
            UI.notice('Клип «' + entry.title + '» · ' + fmtTime(entry.dur) +
                ' · ' + fmtBytes(entry.size) + ' — в разделе «клипы»');
            return entry;
        },

        download(entry) {
            const blob = new Blob([entry.bytes], {
                type: entry.gz ? 'application/gzip' : 'application/json',
            });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = entry.name;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 4000);
        },

        async serialize(obj, compress) {
            if (compress === undefined) compress = CFG.compress;
            // service field, never written to the file
            let rawBytes = obj.__rawBytes || 0;
            const clean = Object.assign({}, obj);
            delete clean.__rawBytes;
            const text = JSON.stringify(clean);
            let bytes = new TextEncoder().encode(text);
            let gz = false;
            if (compress && CFG.compress) {
                const packed = await gzipBytes(bytes);
                if (packed && packed.length < bytes.length) {
                    bytes = packed;
                    gz = true;
                }
            }
            return { bytes, gz, rawBytes, textSize: text.length };
        },

        async save({ t0 = 0, t1 = null, title = '', auto = false } = {}) {
            if (!Session_.ring.frames.length) {
                UI.notice('Буфер пуст — сохранять пока нечего', 'warn');
                return;
            }
            t1 = t1 === null ? Session_.ring.durationMs : t1;
            t0 = clamp(t0, 0, Math.max(0, t1 - 1));
            const obj = this.build(t0, t1, title);
            if (!obj.frames.length) {
                UI.notice('В этом окне нет кадров', 'warn');
                return;
            }
            const { bytes, gz, rawBytes } = await this.serialize(obj);
            const name = String(obj.meta.name)
                .replace(/[^\w\-. а-яА-ЯёЁ]+/gi, '_').slice(0, 60) +
                (gz ? '.sbrec' : '.json');
            const blob = new Blob([bytes], {
                type: gz ? 'application/gzip' : 'application/json',
            });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = name;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 4000);
            const info = name + ' · ' + fmtBytes(bytes.length) +
                ' (данные ' + fmtBytes(rawBytes) + ')' + (gz ? ' · gzip' : '');
            UI.notice('Сохранено: ' + info);
            if (!auto) console.debug('[SBREC] meta', obj.meta);
            if (auto) UI.flash('Клип сохранён', info);
        },

        /**
         * The same recording, but sealed with a password (AES-GCM/PBKDF2).
         * The file keeps the sbrec envelope, so import asks for the password
         * instead of failing, and the password itself is never stored.
         */
        async saveSealed({ t0 = 0, t1 = null, title = '', password } = {}) {
            if (!Session_.ring.frames.length) {
                UI.notice('Буфер пуст — шифровать нечего', 'warn');
                return;
            }
            if (!password) throw new Error('нет пароля');
            t1 = t1 === null ? Session_.ring.durationMs : t1;
            t0 = clamp(t0, 0, Math.max(0, t1 - 1));
            const obj = this.build(t0, t1, title);
            if (!obj.frames.length) {
                UI.notice('В этом окне нет кадров', 'warn');
                return;
            }
            const clean = Object.assign({}, obj);
            delete clean.__rawBytes;
            const envelope = await ENC.seal(JSON.stringify(clean), password);
            const bytes = new TextEncoder().encode(JSON.stringify(envelope));
            const name = String(obj.meta.name)
                .replace(/[^\w\-. а-яА-ЯёЁ]+/gi, '_').slice(0, 60) + '.sbrec';
            this.download({ bytes, name, gz: false });
            UI.notice('Зашифровано: ' + name + ' · ' + fmtBytes(bytes.length));
            UI.toast({ icon: 'lock', label: 'Запись зашифрована',
                detail: name + ' · пароль не сохраняется', kind: 'ok' });
        },
    };

    /* =====================================================================
     * 6. REPLAY
     * ================================================================== */

    class FakeSocket {
        constructor(url) {
            // url/readyState/bufferedAmount/extensions/protocol are getters
            // without setters on the native prototype and the class runs in
            // strict mode, so own properties are declared instead.
            const own = (obj, key, value) => Object.defineProperty(obj, key, {
                value, writable: true, configurable: true, enumerable: true,
            });
            own(this, 'url', url);
            own(this, 'readyState', 0);         // CONNECTING
            own(this, 'bufferedAmount', 0);
            own(this, 'extensions', '');
            own(this, 'protocol', '');
            own(this, 'binaryType', 'arraybuffer');
            this._listeners = new Map();
            // onopen/onmessage/onclose/onerror are accessors with a brand
            // check too (assigning throws Illegal invocation), so own fields
            // are declared - they shadow the prototype ones.
            own(this, 'onopen', null);
            own(this, 'onmessage', null);
            own(this, 'onclose', null);
            own(this, 'onerror', null);
            this.__sbrecMuted = true;    // never record our own replay
            this._closed = false;
            this._openedAt = nowMs();
            fakeSockets.push(this);
            if (fakeSockets.length > 8) fakeSockets.shift();

            setTimeout(() => {
                if (this._closed) return;
                this.readyState = 1;     // OPEN
                this._emit('open', new Event('open'));
                if (Replay) Replay.onFakeOpen(this);
            }, 30);
        }

        // --- EventTarget compatibility ---
        addEventListener(type, fn, opts) {
            if (!fn) return;
            if (!this._listeners.has(type)) this._listeners.set(type, []);
            const list = this._listeners.get(type);
            if (!list.some(x => x.fn === fn)) {
                list.push({ fn, once: !!(opts && opts.once) });
            }
        }
        removeEventListener(type, fn) {
            const list = this._listeners.get(type);
            if (!list) return;
            const i = list.findIndex(x => x.fn === fn);
            if (i >= 0) list.splice(i, 1);
        }
        dispatchEvent(ev) {
            this._emit(ev.type, ev);
            return true;
        }
        _emit(type, ev) {
            const list = this._listeners.get(type) || [];
            for (const item of list.slice()) {
                try { item.fn.call(this, ev); } catch (e) { warn('listener', e); }
                if (item.once) this.removeEventListener(type, item.fn);
            }
            const prop = this['on' + type];
            if (typeof prop === 'function') {
                try { prop.call(this, ev); } catch (e) { warn('on' + type, e); }
            }
        }

        // --- socket API ---
        send(data) {
            let text = null;
            if (typeof data === 'string') text = data;
            else if (typeof data === 'number') text = String(data);
            if (text !== null) {
                const info = readText(text);
                if (info.kind === 'control' && info.name === 'ojct:4') {
                    Replay.onJoin(info, Session_);
                } else if (info.kind === 'ping') {
                    setTimeout(() => this._deliverText('pong'), 1);
                } else if (info.kind === 'control' &&
                           (info.name === 'enter' || info.name === 'respawn' ||
                            info.name === 'say')) {
                    /* серверные ответы уже есть в записи */
                }
            }
        }
        close(code, reason) {
            if (this._closed) return;
            this._closed = true;
            this.readyState = 3;
            const ev = new CloseEvent('close', {
                code: code || 1000, reason: reason || '', wasClean: true,
            });
            this._emit('close', ev);
        }
        _deliverText(text) {
            if (this._closed) return;
            const ev = new MessageEvent('message', { data: text });
            this._emit('message', ev);
        }
        _deliverBinary(bytes) {
            if (this._closed) return;
            let data;
            if (this.binaryType === 'blob') data = new Blob([bytes]);
            else {
                data = bytes.buffer.slice(
                    bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
            }
            const ev = new MessageEvent('message', { data });
            this._emit('message', ev);
        }
    }

    Replay = {
        state: 'idle',           // idle | armed | waiting-join | ff | playing | paused | done
        armed: false,            // recording loaded, waiting for the game
        recording: null,         // {meta, frames: [...], marks}
        socket: null,
        idx: 0,
        epoch: 0,
        pos: 0,
        speed: 1,
        timer: null,
        frameTimes: [],
        fastForwardTo: 0,
        ffChunk: 0,
        _delivered: 0,

        // -------- preparation --------
        analyzeFrames(frames) {
            let joinAt = null, injectAt = null, enteredAt = null;
            for (let i = 0; i < frames.length; i++) {
                const f = frames[i];
                if (f.k === 'txt') {
                    const info = readText(f.s);
                    if (info.kind === 'control') {
                        if (joinAt === null && info.name === 'ojct:4') joinAt = f.t;
                        if (info.name === 'welcome') injectAt = f.t;
                        if (info.name === 'entered') {
                            enteredAt = f.t;
                            if (injectAt === null) injectAt = f.t;
                        }
                    } else if (info.kind === 'status' && joinAt === null) {
                        joinAt = f.t;
                    }
                }
            }
            const outT = frames.length ? frames[frames.length - 1].t : 0;
            return {
                joinAt, injectAt, enteredAt,
                duration: outT,
                hasBootstrap: injectAt !== null,
            };
        },

        prepare(rec) {
            if (!rec || !rec.frames || !rec.frames.length) {
                UI.notice('В файле нет кадров', 'err');
                return false;
            }
            this.recording = rec;
            this.info = this.analyzeFrames(rec.frames);
            this.recording.meta = this.recording.meta || {};
            if (!this.info.hasBootstrap) {
                UI.notice('В записи нет welcome — клиент не войдёт в мир', 'warn');
            }
            return true;
        },

        shouldIntercept(url) {
            if (this.state === 'idle' && !this.armed) return false;
            if (!IS_GAME_URL(url)) return false;
            return this.armed || this.state !== 'idle';
        },

        // -------- arm: set BEFORE the socket exists (usually after reload) --------
        arm(rec, opts) {
            this.prepare(rec);
            this.armed = true;
            this.state = 'armed';
            this.speed = 1;
            this.idx = 0;
            this.pos = 0;
            this._delivered = 0;
            this.fastForwardTo = (opts && opts.seekTo) || 0;
            this.autoStart = !opts || opts.autoStart !== false;
            store.save('replayArmed', true);
            REPLAY_WANTED = true;
            log('воспроизведение взведено, ждём Play/сокет');
            UI.setReplayUI();
            // the socket may exist before the recording is loaded from IDB
            for (const s of fakeSockets.slice().reverse()) {
                if (s.readyState === 1 || s.readyState === 0) {
                    this.onFakeOpen(s);
                    break;
                }
            }
            if (this.autoStart) this.tryAutoPlay(0);
        },

        /**
         * Open a recording without a human: find and press whatever leads into
         * the battle (Play, then a mode/server card in the lobby). Each element
         * is clicked at most twice to avoid spamming it.
         */
        tryAutoPlay(attempt) {
            const tries = attempt || 0;
            if (!this.armed) return;
            if (this.state !== 'armed' && this.state !== 'waiting-join') return;
            if (tries > 100) {                     // ~35 seconds
                UI.notice('Не нашёл кнопку игры — нажми «Играть» сам', 'warn');
                return;
            }
            const hit = this.autoClick();
            if (hit) log('авто-запуск игры:', hit);
            setTimeout(() => this.tryAutoPlay(tries + 1), 350);
        },

        /** Один шаг автозапуска: что нажать прямо сейчас (или null). */
        autoClick() {
            if (!this._clicks) this._clicks = new Map();
            const seen = this._clicks;
            const visible = (el) => {
                if (!el || !el.getBoundingClientRect) return false;
                const r = el.getBoundingClientRect();
                if (r.width < 4 || r.height < 4) return false;
                const cs = getComputedStyle(el);
                return cs.visibility !== 'hidden' && cs.display !== 'none' &&
                    cs.opacity !== '0';
            };
            const press = (el, what) => {
                // at most once per 6 s and twice per element: a button that is
                // not wired yet must not be spammed
                const st = seen.get(el) || { n: 0, at: 0 };
                if (st.n >= 2) return null;
                if (Date.now() - st.at < 6000) return null;
                st.n++; st.at = Date.now();
                seen.set(el, st);
                try { el.click(); } catch (e) { return null; }
                return what;
            };

            // 1) Play - by id, class or text
            const play = document.querySelector('#play') ||
                Array.from(document.querySelectorAll(
                    'button, a, [role=button], [class*=play], [class*=Play]'))
                    .find((el) => visible(el) && /^(play|играть|старт|start|launch|join|войти)$/i
                        .test((el.textContent || '').trim()));
            if (visible(play)) {
                const r = press(play, 'play');
                if (r) return r;
            }

            // 2) lobby: a mode or server card
            const card = Array.from(document.querySelectorAll(
                '[class*=mode], [class*=Mode], [class*=server], [class*=Server], ' +
                '[data-mode], [data-server]'))
                .find((el) => visible(el) && !el.closest('#sbrec-ui'));
            if (card) {
                const r = press(card, 'mode');
                if (r) return r;
            }
            return null;
        },

        onFakeOpen(socket) {
            this.socket = socket;
            if (this.state === 'armed') {
                this.state = 'waiting-join';
                // if the game never sends join, start on a timeout
                setTimeout(() => {
                    if (this.state === 'waiting-join') this.start();
                }, 2500);
            }
        },

        onJoin() {
            if (this.state === 'waiting-join' || this.state === 'armed') {
                this.start();
            }
        },

        // -------- start / stream --------
        start() {
            if (!this.recording) return;
            const injected = this.recording.frames.filter(f => f.d === 'in');
            this.queue = injected;
            this.idx = 0;
            this.pos = 0;
            this.state = this.fastForwardTo > 0 ? 'ff' : 'playing';
            this.epoch = nowMs();
            UI.setReplayUI();
            if (this.fastForwardTo > 0) {
                this.ffStep();
            } else {
                this.tick();
            }
        },

        ffStep() {
            // fast-forward: deliver frames in batches so the page stays alive
            const CH = 600;
            let n = 0;
            while (this.idx < this.queue.length &&
                   this.queue[this.idx].t <= this.fastForwardTo && n < CH) {
                this.deliver(this.queue[this.idx]);
                this.idx++;
                n++;
            }
            UI.setReplayProgress(this.fastForwardTo, this.info.duration);
            if (this.idx < this.queue.length &&
                this.queue[this.idx].t <= this.fastForwardTo) {
                setTimeout(() => this.ffStep(), 0);
                return;
            }
            // seek finished - continue in real time from this point
            this.pos = this.fastForwardTo;
            this.epoch = nowMs() - this.pos / this.speed;
            this.state = 'playing';
            UI.setReplayUI();
            this.tick();
        },

        tick() {
            if (this.state !== 'playing') return;
            const now = nowMs();
            this.pos = (now - this.epoch) * this.speed;
            let budget = 800;   // guard against a stall after backgrounding
            while (this.idx < this.queue.length &&
                   this.queue[this.idx].t <= this.pos && budget-- > 0) {
                this.deliver(this.queue[this.idx]);
                this.idx++;
            }
            UI.setReplayProgress(this.pos, this.info.duration);
            if (this.idx >= this.queue.length) {
                this.finish();
                return;
            }
            const next = this.queue[this.idx];
            let delay = (next.t - this.pos) / this.speed;
            if (budget <= 0) delay = 0;
            this.timer = setTimeout(() => this.tick(),
                clamp(delay, 0, 200));
        },

        deliver(frame) {
            if (!this.socket || this.socket._closed) return;
            this._delivered++;
            try {
                if (frame.k === 'bin') {
                    this.socket._deliverBinary(unb64(frame.b));
                } else if (frame.k === 'txt') {
                    this.socket._deliverText(frame.s);
                }
            } catch (e) { warn('deliver', e); }
        },

        pause() {
            if (this.state !== 'playing') return;
            this.pos = (nowMs() - this.epoch) * this.speed;
            this.state = 'paused';
            clearTimeout(this.timer);
            UI.setReplayUI();
        },

        resume() {
            if (this.state !== 'paused') return;
            this.epoch = nowMs() - this.pos / this.speed;
            this.state = 'playing';
            UI.setReplayUI();
            this.tick();
        },

        setSpeed(v) {
            v = clamp(Number(v) || 1, 0.25, 8);
            if (this.state === 'playing' || this.state === 'paused') {
                this.pos = this.state === 'paused' ? this.pos
                    : (nowMs() - this.epoch) * this.speed;
                this.epoch = nowMs() - this.pos / v;
            }
            this.speed = v;
            UI.setReplayUI();
        },

        seek(seconds) {
            const t = clamp(seconds * 1000, 0, this.info.duration);
            UI.notice('Перемотка на ' + fmtTime(t) + ' — страница перезагрузится');
            try { sessionStorage.setItem('sbrec_seek', String(t)); } catch (e) {}
            this.arm(this.recording, { seekTo: t, autoStart: true });
            Idb.saveReplay(this.recording).then(() => location.reload());
        },

        finish() {
            this.state = 'done';
            clearTimeout(this.timer);
            UI.setReplayUI();
            UI.notice('Запись закончилась · отдано ' + this._delivered + ' кадров');
            log('replay finished', {
                delivered: this._delivered, total: this.queue.length,
            });
            if (this.socket) this.socket.close(1000, 'replay-end');
        },

        stop(reload) {
            this.state = 'idle';
            this.armed = false;
            REPLAY_WANTED = false;
            store.save('replayArmed', false);
            clearTimeout(this.timer);
            if (this.socket && !this.socket._closed) this.socket.close();
            this.socket = null;
            UI.setReplayUI();
            if (reload !== false) location.reload();
        },
    };

    // The fake socket must look like a real WebSocket: constants, statics and
    // a working instanceof.
    for (const [k, v] of Object.entries({ CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 })) {
        FakeSocket[k] = v;
        FakeSocket.prototype[k] = v;
    }
    try {
        Object.setPrototypeOf(FakeSocket.prototype, NativeWS.prototype);
    } catch (e) { /* ignore */ }

    /* =====================================================================
     * 7. IMPORT (v1 and v2)
     * ================================================================== */

    function parseRecordingObject(obj) {
        if (!obj || typeof obj !== 'object') throw new Error('не JSON-объект');
        // --- v2 ---
        if (obj.format === 'sbrec' || Array.isArray(obj.frames)) {
            const frames = (obj.frames || []).map((f) => ({
                t: Number(f.t) || 0,
                d: f.d || 'in',
                k: f.k || (f.b ? 'bin' : f.s ? 'txt' : 'inp'),
                b: f.b, s: f.s, e: f.e, i: f.i,
            }));
            return { meta: obj.meta || {}, frames: frames,
                marks: obj.marks || obj.highlights || [], v: 2 };
        }
        // --- v1 (1.x) ---
        const msgs = obj.m || obj.messages || [];
        const frames = [];
        for (const m of msgs) {
            const t = Number(m.r !== undefined ? m.r : m.relativeTime) || 0;
            const kind = m.t !== undefined ? m.t : m.type;
            if (kind === 'm' || kind === 'mousemove') {
                frames.push({ t, d: 'inp', k: 'inp', e: 'mouse',
                    i: { x: m.x, y: m.y, w: m.w, h: m.h } });
                continue;
            }
            const dir = (kind === 'in' || kind === 'i') ? 'in' : 'out';
            const payload = (m.data && typeof m.data === 'object') ? m.data
                : { type: m.type, value: m.value };
            if (payload.type === 'buffer' || Array.isArray(payload.value)) {
                const arr = payload.value || [];
                const view = Array.isArray(arr) ? Uint8Array.from(arr)
                    : unb64(String(arr));
                frames.push({ t, d: dir, k: 'bin', b: b64(view) });
            } else {
                frames.push({ t, d: dir, k: 'txt', s: String(payload.value) });
            }
        }
        return {
            meta: { name: obj.n || obj.name || 'imported', v1: true },
            frames, marks: [], v: 1,
        };
    }

    async function importFromText(text, password) {
        let obj = JSON.parse(text);
        if (obj && obj.enc) {
            let pass = password;
            if (pass === undefined) {
                pass = await UI.modal({
                    title: 'Запись зашифрована',
                    text: 'Введите пароль, которым её сохраняли. Восстановить его нельзя.',
                    placeholder: 'пароль', password: true, ok: 'Открыть',
                });
                if (pass === null) throw new Error('импорт отменён');
            }
            obj = JSON.parse(await ENC.open(obj, pass));
        }
        const rec = parseRecordingObject(obj);
        rec.frames.sort((a, b) => a.t - b.t);
        return rec;
    }

    async function importFile(file) {
        let bytes = new Uint8Array(await file.arrayBuffer());
        if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
            const un = await gunzipBytes(bytes);
            if (!un) throw new Error('gzip: браузер не поддерживает DecompressionStream');
            bytes = un;
        }
        const text = new TextDecoder().decode(bytes);
        const rec = await importFromText(text);
        rec.meta = rec.meta || {};
        rec.meta.name = rec.meta.name || file.name;
        Replay.prepare(rec);
        await Idb.saveReplay(rec);
        UI.notice('Импортировано: ' + rec.frames.length + ' кадров · ' +
            fmtTime(rec.frames.length ? rec.frames[rec.frames.length - 1].t : 0));
        UI.setReplayUI();
        return rec;
    }

    /* =====================================================================
     * 8. IndexedDB - so a recording survives the reload done by a seek
     * ================================================================== */

    const Idb = {
        _db: null,
        open() {
            if (this._db) return Promise.resolve(this._db);
            return new Promise((resolve, reject) => {
                const req = indexedDB.open('sbrec', 1);
                req.onupgradeneeded = () => {
                    const db = req.result;
                    if (!db.objectStoreNames.contains('replays')) {
                        db.createObjectStore('replays');
                    }
                };
                req.onsuccess = () => { this._db = req.result; resolve(this._db); };
                req.onerror = () => reject(req.error);
            });
        },
        async saveReplay(rec) {
            try {
                const db = await this.open();
                await new Promise((res, rej) => {
                    const tx = db.transaction('replays', 'readwrite');
                    tx.objectStore('replays').put(rec, 'last');
                    tx.oncomplete = res;
                    tx.onerror = () => rej(tx.error);
                });
                return true;
            } catch (e) { warn('idb save', e); return false; }
        },
        async loadReplay() {
            try {
                const db = await this.open();
                return await new Promise((res, rej) => {
                    const tx = db.transaction('replays', 'readonly');
                    const rq = tx.objectStore('replays').get('last');
                    rq.onsuccess = () => res(rq.result || null);
                    rq.onerror = () => rej(rq.error);
                });
            } catch (e) { return null; }
        },
    };

    /* =====================================================================
     * 9. INTERFACE
     *
     * Principles:
     *   • minimal: expanded it is a row of icon buttons plus metrics, collapsed
     *     it is a "● 2:00" pill;
     *   • never in the way: while pointer lock is held the panel is faded and
     *     click-through, and the space around buttons is pointer-events:none
     *     (auto only on real controls);
     *   • draggable by the header/pill, position remembered;
     *   • icons come from the Remix CDN and fall back to the same glyphs as
     *     inline SVG when the CDN is blocked (CSP, offline);
     *   • anything that would eat interface space lives in an overlay dialog
     *     (password, confirmation) instead of the panel.
     * ================================================================== */

    const REMIX_CSS = 'https://cdn.jsdelivr.net/npm/remixicon@4.6.0/fonts/remixicon.css';

    /* Имена классов Remix Icon и те же самые глифы на случай, если шрифт
     * failed to load (path data from the remixicon package, Apache-2.0). */
    const ICONS = {
        rec: ['ri-record-circle-fill',
            'M12 22C6.47715 22 2 17.5228 2 12C2 6.47715 6.47715 2 12 2C17.5228 2 ' +
            '22 6.47715 22 12C22 17.5228 17.5228 22 12 22ZM12 15C13.6569 15 15 ' +
            '13.6569 15 12C15 10.3431 13.6569 9 12 9C10.3431 9 9 10.3431 9 12C9 ' +
            '13.6569 10.3431 15 12 15Z'],
        flag: ['ri-flag-2-fill',
            'M2 3H21.1384C21.4146 3 21.6385 3.22386 21.6385 3.5C21.6385 3.58701 ' +
            '21.6157 3.67252 21.5725 3.74807L18 10L21.5725 16.2519C21.7095 ' +
            '16.4917 21.6262 16.7971 21.3865 16.9341C21.3109 16.9773 21.2254 17 ' +
            '21.1384 17H4V22H2V3Z'],
        save: ['ri-save-3-line',
            'M18 19H19V6.82843L17.1716 5H16V9H7V5H5V19H6V12H18V19ZM4 3H18L20.7071 ' +
            '5.70711C20.8946 5.89464 21 6.149 21 6.41421V20C21 20.5523 20.5523 21 ' +
            '20 21H4C3.44772 21 3 20.5523 3 20V4C3 3.44772 3.44772 3 4 3ZM8 ' +
            '14V19H16V14H8Z'],
        lock: ['ri-lock-line',
            'M6 8V7C6 3.68629 8.68629 1 12 1C15.3137 1 18 3.68629 18 7V8H20C20.5523 8 ' +
            '21 8.44772 21 9V21C21 21.5523 20.5523 22 20 22H4C3.44772 22 3 21.5523 3 21V9C3 ' +
            '8.44772 3.44772 8 4 8H6ZM19 10H5V20H19V10ZM11 15.7324C10.4022 15.3866 10 ' +
            '14.7403 10 14C10 12.8954 10.8954 12 12 12C13.1046 12 14 12.8954 14 14C14 ' +
            '14.7403 13.5978 15.3866 13 15.7324V18H11V15.7324ZM8 8H16V7C16 4.79086 ' +
            '14.2091 3 12 3C9.79086 3 8 4.79086 8 7V8Z'],
        folder: ['ri-folder-open-line',
            'M3 21C2.44772 21 2 20.5523 2 20V4C2 3.44772 2.44772 3 3 3H10.4142L' +
            '12.4142 5H20C20.5523 5 21 5.44772 21 6V9H19V7H11.5858L9.58579 5H4V' +
            '16.998L5.5 11H22.5L20.1894 20.2425C20.0781 20.6877 19.6781 21 ' +
            '19.2192 21H3ZM19.9384 13H7.06155L5.56155 19H18.4384L19.9384 13Z'],
        play: ['ri-play-fill',
            'M19.376 12.4161L8.77735 19.4818C8.54759 19.635 8.23715 19.5729 ' +
            '8.08397 19.3432C8.02922 19.261 8 19.1645 8 19.0658V4.93433C8 ' +
            '4.65818 8.22386 4.43433 8.5 4.43433C8.59871 4.43433 8.69522 ' +
            '4.46355 8.77735 4.5183L19.376 11.584C19.6057 11.7372 19.6678 ' +
            '12.0477 19.5146 12.2774C19.478 12.3323 19.4309 12.3795 19.376 12.4161Z'],
        pause: ['ri-pause-fill',
            'M6 4H10V20H6V4ZM14 4H18V20H14V4Z'],
        stop: ['ri-stop-fill',
            'M5 5H19V19H5V5Z'],
        down: ['ri-arrow-down-s-line',
            'M11.9999 13.1714L16.9497 8.22168L18.3639 9.63589L11.9999 15.9999L5.63599 ' +
            '9.63589L7.0502 8.22168L11.9999 13.1714Z'],
        close: ['ri-close-line',
            'M11.9997 10.5865L16.9495 5.63672L18.3637 7.05093L13.4139 12.0007L18.3637 ' +
            '16.9504L16.9495 18.3646L11.9997 13.4149L7.04996 18.3646L5.63574 ' +
            '16.9504L10.5855 12.0007L5.63574 7.05093L7.04996 5.63672L11.9997 10.5865Z'],
    };

    /** Какая иконка во всплывашке для типа события (все — из Remix набора). */
    const TOAST_ICON = {
        kill: 'rec', multikill: 'rec', alien: 'rec', wave: 'play',
        death: 'close', level: 'flag', module: 'flag', station: 'flag',
        welcome: 'play', entered: 'play', chat: 'folder', start: 'flag',
    };

    let remixReady = false;

    /** Загрузить CSS Remix Icon с CDN и дождаться шрифта (иначе — SVG). */
    function loadRemix() {
        return new Promise((resolve) => {
            let settled = false;
            const done = (v) => { if (!settled) { settled = true; resolve(v); } };
            try {
                const link = document.createElement('link');
                link.rel = 'stylesheet';
                link.href = REMIX_CSS;
                link.dataset.sbrecRemix = '1';
                link.onerror = () => done(false);
                link.onload = () => {
                    const fonts = document.fonts;
                    if (!fonts || !fonts.load) return done(true);
                    fonts.load('16px remixicon').then(
                        () => done(!!fonts.check('16px remixicon')),
                        () => done(false));
                };
                (document.head || document.documentElement).appendChild(link);
                setTimeout(() => done(remixReady), 2500);
            } catch (e) { done(false); }
        });
    }

    /** Иконка: класс Remix, если шрифт есть, иначе тот же глиф как SVG. */
    function icon(name, cls) {
        const def = ICONS[name];
        if (!def) return '';
        if (remixReady) {
            return '<i class="ri ' + def[0] + (cls ? ' ' + cls : '') + '"></i>';
        }
        return '<svg class="ic' + (cls ? ' ' + cls : '') + '" viewBox="0 0 24 24" ' +
            'fill="currentColor" aria-hidden="true"><path d="' + def[1] + '"/></svg>';
    }

    function fmtClock(ms) {
        const total = Math.max(0, Math.round((ms || 0) / 1000));
        return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0');
    }

    const UI = {
        el: null,
        open: false,
        visible: true,
        _toastEl: null,
        _hover: false,
        _drag: null,
        _idleUntil: 0,

        init() {
            if (this.el) return;
            const root = document.createElement('div');
            root.id = 'sbrec-ui';
            root.innerHTML = this.html();
            document.body.appendChild(root);
            this.el = root;

            // The toast lives outside the panel: its overflow:hidden and
            // backdrop-filter would clip a fixed child.
            if (!this._toastEl) {
                this._toastEl = document.createElement('div');
                this._toastEl.id = 'sbrec-toast';
                document.body.appendChild(this._toastEl);
            }
            this.restorePos();
            this.paintIcons();
            this.bind();
            this.applyOpen(this.open);
            this.refresh();
            this.loop();

            loadRemix().then((ok) => {
                if (!ok) return;
                remixReady = true;
                this.paintIcons();
                this.renderMarks();
                this.renderClips();
            });
        },

        html() {
            return `
<style>
#sbrec-ui{--line:#1b3427;--line2:#152a21;--fg:#d7e8dd;--dim:#7b9a8a;
 --ac:#37f28d;--warn:#ffbe5c;--err:#ff8080;
 position:fixed;top:12px;right:12px;z-index:2147483000;
 display:flex;flex-direction:column;width:auto;
 background:rgba(8,13,18,.94);border:1px solid var(--line);border-radius:12px;
 color:var(--fg);overflow:hidden;pointer-events:none;user-select:none;
 font:12px/1.45 Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
 font-variant-numeric:tabular-nums;
 box-shadow:0 10px 30px rgba(0,0,0,.45);backdrop-filter:blur(8px);
 opacity:.5;transition:opacity .2s,width .14s,border-radius .14s}
#sbrec-ui.hover{opacity:1}
#sbrec-ui.open{width:246px;opacity:1}
#sbrec-ui.hide{display:none}
#sbrec-ui.locked{opacity:.22}
#sbrec-ui.locked .hd,#sbrec-ui.locked .bd,#sbrec-ui.locked .bd *{pointer-events:none!important}
#sbrec-ui *{box-sizing:border-box}
#sbrec-ui .hd{display:flex;align-items:center;gap:6px;padding:5px 8px;
 min-height:26px;cursor:grab;pointer-events:auto}
#sbrec-ui .hd:active{cursor:grabbing}
#sbrec-ui .dot{width:7px;height:7px;border-radius:50%;background:#33504a;flex:0 0 auto}
#sbrec-ui .dot.on{background:var(--ac);box-shadow:0 0 7px var(--ac)}
#sbrec-ui .dot.rp{background:#ffd166;box-shadow:0 0 7px #ffd166}
#sbrec-ui .t{font:11px/1 ui-monospace;color:#d6efe2;letter-spacing:.2px}
#sbrec-ui .hd .sp{flex:1}
#sbrec-ui .ttl{display:none;font:10px ui-monospace;color:#5c7d6c;letter-spacing:.6px}
#sbrec-ui.open .ttl{display:inline}
#sbrec-ui .bd{display:none;flex-direction:column;gap:6px;padding:0 8px 8px;
 pointer-events:none}
#sbrec-ui.open .bd{display:flex}
#sbrec-ui .b{display:inline-flex;align-items:center;justify-content:center;gap:5px;
 height:28px;min-width:30px;padding:0 7px;border-radius:8px;cursor:pointer;
 border:1px solid var(--line2);background:#0d1b14;color:#bcd9c9;font:inherit;
 pointer-events:auto;transition:background .12s,border-color .12s,color .12s}
#sbrec-ui .b:hover{background:#12291f;border-color:#2c6b4b;color:#e9fff4}
#sbrec-ui .b:active{transform:translateY(1px)}
#sbrec-ui .b:focus-visible{outline:2px solid var(--ac);outline-offset:1px}
#sbrec-ui .b.primary{border-color:#2b7d52;background:#12331f;color:#d8ffe9}
#sbrec-ui .b.primary:hover{background:#17462a}
#sbrec-ui .b.danger{border-color:#542a2a;background:#1d1212;color:#ffc9c9}
#sbrec-ui .b .ri,#sbrec-ui .b .ic{font-size:16px;line-height:1;width:16px;height:16px}
#sbrec-ui .b.wide{flex:1;justify-content:flex-start;padding:0 10px}
#sbrec-ui .row{display:flex;gap:5px}
#sbrec-ui .row>*{pointer-events:auto}
#sbrec-ui .meta{display:flex;gap:7px;align-items:center;font:10.5px/1.3 ui-monospace;
 color:var(--dim);white-space:nowrap;overflow:hidden}
#sbrec-ui .meta b{color:#c4e3d3;font-weight:500}
#sbrec-ui .marks{display:flex;flex-direction:column;gap:1px;max-height:78px;
 overflow:auto;pointer-events:auto;margin:1px 0}
#sbrec-ui .marks:empty{display:none}
#sbrec-ui .mk{display:flex;align-items:center;gap:6px;padding:1px 3px;border-radius:5px;
 font-size:10.5px;color:#c6e2d3;cursor:pointer}
#sbrec-ui .mk:hover{background:#10241b}
#sbrec-ui .mk i{font:10px ui-monospace;font-style:normal;color:#6b8a7c;min-width:34px}
#sbrec-ui .mk .k{width:5px;height:5px;border-radius:50%;background:#4f6a5c;flex:0 0 auto}
#sbrec-ui .mk .k.kill{background:#ff7d6b}
#sbrec-ui .mk .k.death{background:#b48cff}
#sbrec-ui .mk .k.level{background:#ffd166}
#sbrec-ui .mk .k.chat{background:#6fb2ff}
#sbrec-ui .mk .k.alien{background:#7ef0c0}
#sbrec-ui .mk .k.module{background:#9ad0ff}
#sbrec-ui .mk .k.wave{background:#ffa8d0}
#sbrec-ui .mk .k.multikill{background:#ff9f43}
#sbrec-ui .mk .k.start{background:#37f28d}
#sbrec-ui .mk span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#sbrec-ui .rp{display:none;flex-direction:column;gap:4px;pointer-events:auto}
#sbrec-ui .rp.show{display:flex}
#sbrec-ui .rp-top{display:flex;align-items:center;gap:6px;font:10.5px ui-monospace;
 color:var(--dim)}
#sbrec-ui .rp-top b{color:var(--ac);font-weight:500}
#sbrec-ui .rp-top .sp{flex:1}
#sbrec-ui input[type=range]{-webkit-appearance:none;appearance:none;width:100%;height:12px;
 background:transparent;cursor:pointer;margin:0;pointer-events:auto}
#sbrec-ui input[type=range]::-webkit-slider-runnable-track{height:3px;border-radius:2px;
 background:#1b3729}
#sbrec-ui input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;width:10px;
 height:10px;margin-top:-3.5px;border-radius:50%;background:var(--ac)}
#sbrec-ui input[type=range]::-moz-range-track{height:3px;border-radius:2px;background:#1b3729}
#sbrec-ui input[type=range]::-moz-range-thumb{width:10px;height:10px;border:0;
 border-radius:50%;background:var(--ac)}
#sbrec-ui details{pointer-events:auto}
#sbrec-ui summary{list-style:none;cursor:pointer;display:flex;align-items:center;gap:5px;
 font:10px ui-monospace;letter-spacing:.5px;color:#6d8d7d;padding:1px 0}
#sbrec-ui summary::-webkit-details-marker{display:none}
#sbrec-ui summary .ri,#sbrec-ui summary .ic{width:14px;height:14px;font-size:14px;
 transition:transform .12s}
#sbrec-ui details[open] summary .ri,#sbrec-ui details[open] summary .ic{
 transform:rotate(180deg)}
#sbrec-ui summary:hover{color:#a9d8bf}
#sbrec-ui summary:focus-visible{outline:2px solid var(--ac);outline-offset:1px}
#sbrec-ui .clip{display:flex;align-items:center;gap:5px;padding:2px 0;font-size:10.5px}
#sbrec-ui .clip .nm{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#sbrec-ui .clip .tm{color:#6d8d7d;font:10px ui-monospace}
#sbrec-ui .clip button{background:none;border:0;color:#93bfa9;cursor:pointer;
 padding:0 2px;font:11px ui-monospace;pointer-events:auto}
#sbrec-ui .clip button:hover{color:var(--ac)}
#sbrec-ui label.opt{display:flex;align-items:center;gap:6px;font-size:10.5px;
 color:#b9d8c7;padding:2px 0;pointer-events:auto}
#sbrec-ui label.opt input[type=checkbox]{accent-color:var(--ac);width:12px;height:12px;
 margin:0}
#sbrec-ui .num{width:48px;background:#0a1a13;border:1px solid var(--line2);color:#d8f2e4;
 border-radius:5px;padding:1px 4px;font:10.5px ui-monospace;pointer-events:auto}
#sbrec-ui .note{margin:1px 0;font-size:10px;line-height:1.4;color:#7fa694;
 min-height:13px;pointer-events:none;overflow:hidden;text-overflow:ellipsis;
 white-space:nowrap}
#sbrec-ui .note.warn{color:#ffd7a0}
#sbrec-ui .note.err{color:#ffbdbd}
#sbrec-toast{position:fixed;left:50%;bottom:18px;z-index:2147483001;max-width:min(360px,72vw);
 display:flex;align-items:center;gap:8px;padding:8px 11px;border-radius:10px;
 background:rgba(8,20,14,.96);border:1px solid #2b7d52;color:#e6fff2;
 box-shadow:0 8px 24px rgba(0,0,0,.5);font:12px/1.35 Inter,system-ui,sans-serif;
 opacity:0;transform:translateX(-50%) translateY(8px);pointer-events:none;
 transition:opacity .16s,transform .16s}
#sbrec-toast.on{opacity:1;transform:translateX(-50%)}
#sbrec-toast .ic{display:flex;font-size:15px;line-height:1}
#sbrec-toast .ic .ri,#sbrec-toast .ic .ic{font-size:15px;width:15px;height:15px}
#sbrec-toast .tx{display:flex;flex-direction:column;gap:1px;min-width:0}
#sbrec-toast .tx small{color:#8fb8a2;font-size:10.5px}
#sbrec-toast.warn{border-color:#7d5b22;color:#ffe6bd}
#sbrec-toast.err{border-color:#7d2b2b;color:#ffd0d0}
@media (prefers-reduced-motion:reduce){#sbrec-ui *,#sbrec-toast{transition:none!important;
 animation:none!important}}
#sbrec-modal{position:fixed;inset:0;z-index:2147483002;display:none;
 align-items:center;justify-content:center;padding:16px;
 background:rgba(3,9,6,.62);backdrop-filter:blur(3px)}
#sbrec-modal.on{display:flex}
#sbrec-modal .card{width:min(320px,100%);background:#08150f;border:1px solid #2b7d52;
 border-radius:12px;padding:14px 15px 12px;color:#e6fff2;
 box-shadow:0 18px 44px rgba(0,0,0,.6);font:12.5px/1.45 Inter,system-ui,sans-serif}
#sbrec-modal .card h4{margin:0 0 6px;font-size:13px;font-weight:600;display:flex;
 align-items:center;gap:7px}
#sbrec-modal .card h4 .ri,#sbrec-modal .card h4 .ic{color:var(--ac);font-size:15px;
 width:15px;height:15px}
#sbrec-modal .card p{margin:0 0 10px;color:#9dc0ae;font-size:11.5px}
#sbrec-modal input{width:100%;box-sizing:border-box;background:#0a1a13;
 border:1px solid #264b39;border-radius:8px;padding:7px 9px;color:#e6fff2;
 font:13px ui-monospace;outline:none}
#sbrec-modal input:focus{border-color:var(--ac)}
#sbrec-modal .row{display:flex;justify-content:flex-end;gap:8px;margin-top:12px}
#sbrec-modal button{background:#0d1b14;border:1px solid #264b39;color:#bcd9c9;
 border-radius:8px;padding:6px 13px;font:12px Inter,system-ui,sans-serif;cursor:pointer}
#sbrec-modal button:hover{background:#12291f;color:#e9fff4}
#sbrec-modal button.ok{background:#12351f;border-color:#2f7a4f;color:#d8ffe9}
#sbrec-modal .err{color:#ffbdbd;font-size:11px;min-height:14px;margin-top:6px}
#sbrec-drop{position:fixed;inset:0;z-index:2147482999;display:none;
 align-items:center;justify-content:center;flex-direction:column;gap:4px;
 background:rgba(3,9,6,.8);backdrop-filter:blur(3px);border:2px dashed #37f28d;
 color:#37f28d;font:13px/1.6 Inter,system-ui,sans-serif;text-align:center}
#sbrec-drop.on{display:flex}
#sbrec-drop small{color:#8fb8a2;font-size:11px}
</style>
<div class="hd" id="sbrec-hd">
  <span class="dot" id="sbrec-dot"></span>
  <span class="t" id="sbrec-buf">0:00</span>
  <span class="sp"></span>
  <span class="ttl">SB REC ${VERSION}</span>
  <button class="b" id="sbrec-min" data-ic="down" title="Свернуть (~)"></button>
</div>
<div class="bd">
  <div class="row">
    <button class="b primary wide" id="sbrec-clip" data-ic="rec"
      title="Клип: последние ${CFG.preRoll} с (F3)"><span id="sbrec-clip-lbl">КЛИП</span></button>
    <button class="b" id="sbrec-start" data-ic="flag"
      title="Начать запись с этого момента (F4)"></button>
    <button class="b" id="sbrec-save" data-ic="save" title="Сохранить всю запись"></button>
  </div>
  <div class="row">
    <button class="b" id="sbrec-import" data-ic="folder"
      title="Импорт записи (или перетащить файл)"></button>
    <button class="b" id="sbrec-replay" data-ic="play"
      title="Реплей записи (F9)"></button>
    <button class="b" id="sbrec-lock" data-ic="lock"
      title="Сохранить с паролем — файл будет зашифрован"></button>
  </div>
  <div class="note" id="sbrec-msg" title=""></div>
  <div class="meta">
    <span><b id="sbrec-fr">0</b> кдр</span>
    <span><b id="sbrec-sz">0 КБ</b></span>
    <span><b id="sbrec-k">0</b>⚔<b id="sbrec-d">0</b></span>
    <span id="sbrec-note">в меню</span>
  </div>

  <div class="rp" id="sbrec-rp">
    <div class="rp-top">
      <b id="sbrec-rp-state">—</b><span class="sp"></span>
      <span id="sbrec-rp-time">0:00 / 0:00</span>
    </div>
    <input type="range" id="sbrec-rp-seek" min="0" max="1000" value="0"
      aria-label="позиция реплея">
    <div class="row">
      <button class="b" id="sbrec-rp-pause" data-ic="pause" title="Пауза / продолжить"></button>
      <button class="b" id="sbrec-rp-speed" title="Скорость 0.5×…8×">1×</button>
      <button class="b danger" id="sbrec-rp-stop" data-ic="stop" title="Остановить"></button>
    </div>
  </div>

  <div class="marks" id="sbrec-marks"></div>

  <details id="sbrec-clips-wrap">
    <summary data-ic="down">клипы <span id="sbrec-clipn">0</span></summary>
    <div id="sbrec-clips"></div>
  </details>

  <details>
    <summary data-ic="down">настройки</summary>
    <label class="opt"><input type="checkbox" id="sbrec-o-autoclip"> авто-клипы</label>
    <label class="opt">клип <input type="number" class="num" id="sbrec-o-preroll"
      min="2" max="120" step="1"> с</label>
    <label class="opt">буфер <input type="number" class="num" id="sbrec-o-buffer"
      min="30" max="1800" step="30"> с</label>
    <label class="opt"><input type="checkbox" id="sbrec-o-gzip"> gzip</label>
    <label class="opt"><input type="checkbox" id="sbrec-o-mask"> скрывать имена</label>
    <label class="opt"><input type="checkbox" id="sbrec-o-offline"> оффлайн-лобби</label>
  </details>
</div>`;
        },

        /**
         * Paint icons for every [data-ic] element.
         *
         * The glyph is inserted first and the existing content (a label like
         * a clip label or a section counter) is preserved - replacing
         * innerHTML used to wipe the text away.
         */
        paintIcons() {
            if (!this.el) return;
            for (const root of [this.el, this._toastEl].filter(Boolean)) {
                root.querySelectorAll('[data-ic]').forEach((el) => {
                    const name = el.dataset.ic;
                    const old = el.querySelector(':scope > [data-glyph]');
                    if (old) old.remove();
                    const box = document.createElement('span');
                    box.innerHTML = icon(name);
                    const glyph = box.firstElementChild;
                    if (!glyph) return;
                    glyph.dataset.glyph = '';
                    el.insertBefore(glyph, el.firstChild);
                    if (el.dataset.label) {
                        let lb = el.querySelector(':scope > [data-lb]');
                        if (!lb) {
                            lb = document.createElement('span');
                            lb.dataset.lb = '';
                            el.appendChild(lb);
                        }
                        lb.textContent = el.dataset.label;
                    }
                });
            }
        },

        restorePos() {
            const pos = store.load('uiPos', null);
            if (!pos) return;
            this.el.style.left = clamp(pos.x, 0, window.innerWidth - 60) + 'px';
            this.el.style.top = clamp(pos.y, 0, window.innerHeight - 40) + 'px';
            this.el.style.right = 'auto';
        },

        savePos() {
            const r = this.el.getBoundingClientRect();
            store.save('uiPos', { x: Math.round(r.left), y: Math.round(r.top) });
        },

        bind() {
            const $ = (id) => this.el.querySelector('#' + id);
            this.$ = $;

            $('sbrec-min').onclick = (e) => {
                e.stopPropagation();
                this.setOpen(!this.open);
            };
            $('sbrec-clip').onclick = () => Saver.save({
                t0: Math.max(0, Session_.ring.durationMs - CFG.preRoll * 1000),
                title: 'клип',
            });
            $('sbrec-start').onclick = () => Session_.startHere();
            $('sbrec-save').onclick = () => Saver.save({ title: 'сессия' });
            $('sbrec-import').onclick = () => this.pickFile();
            $('sbrec-replay').onclick = () => this.startReplay();
            $('sbrec-lock').onclick = () => this.sealSession();
            $('sbrec-rp-pause').onclick = () => {
                if (Replay.state === 'paused') Replay.resume(); else Replay.pause();
            };
            $('sbrec-rp-speed').onclick = () => {
                const steps = [0.5, 1, 2, 4, 8];
                const i = steps.indexOf(Replay.speed);
                Replay.setSpeed(steps[(i + 1) % steps.length]);
            };
            $('sbrec-rp-stop').onclick = () => Replay.stop(true);
            $('sbrec-rp-seek').onchange = (e) => {
                const sec = (Number(e.target.value) / 1000) *
                    (Replay.info ? Replay.info.duration / 1000 : 0);
                Replay.seek(sec);
            };

            const opts = {
                'sbrec-o-autoclip': 'autoClipOnKill',
                'sbrec-o-gzip': 'compress',
                'sbrec-o-mask': 'maskNames',
                'sbrec-o-offline': 'offlineLobby',
            };
            for (const [id, key] of Object.entries(opts)) {
                const el = $(id);
                if (!el) continue;
                el.checked = !!CFG[key];
                el.onchange = () => {
                    CFG[key] = el.checked;
                    store.save(key, CFG[key]);
                };
            }
            const pre = $('sbrec-o-preroll');
            pre.value = CFG.preRoll;
            pre.onchange = () => {
                CFG.preRoll = clamp(Number(pre.value) || 12, 2, 120);
                store.save('preRoll', CFG.preRoll);
                this.refresh();
            };
            const buf = $('sbrec-o-buffer');
            buf.value = Math.round(CFG.ringMs / 1000);
            buf.onchange = () => {
                CFG.ringMs = clamp(Number(buf.value) || 120, 30, 1800) * 1000;
                store.save('ringMs', CFG.ringMs);
                Session_.ring.trim();
            };

            this.bindDrag();
            this.bindDrop();

            // While the game holds pointer lock the panel is faded and does not
            // catch clicks; it comes back after Esc.
            document.addEventListener('pointerlockchange', () => {
                const locked = !!document.pointerLockElement;
                if (this.el) this.el.classList.toggle('locked', locked);
            }, true);

            this.el.addEventListener('mouseenter', () => {
                this._hover = true;
                this.el.classList.add('hover');
            });
            this.el.addEventListener('mouseleave', () => {
                this._hover = false;
                this.el.classList.remove('hover');
            });
            // a click on the pill expands the panel (unless it was a drag)
            this.el.addEventListener('click', (e) => {
                if (this.open) return;
                // it was just dragged: not an expand click
                if (this._dragMoved) { this._dragMoved = false; return; }
                if (e.target.closest('.b') && e.target.id !== 'sbrec-min') return;
                this.setOpen(true);
            });
        },

        bindDrag() {
            const hd = this.el.querySelector('#sbrec-hd');
            let start = null;

            const move = (e) => {
                if (!start) return;
                const dx = e.clientX - start.x;
                const dy = e.clientY - start.y;
                if (!start.moved && Math.abs(dx) + Math.abs(dy) < 3) return;
                start.moved = true;
                const w = this.el.offsetWidth;
                const h = this.el.offsetHeight;
                const left = clamp(start.left + dx, 0, Math.max(0, innerWidth - w));
                const top = clamp(start.top + dy, 0, Math.max(0, innerHeight - h));
                this.el.style.left = left + 'px';
                this.el.style.top = top + 'px';
                this.el.style.right = 'auto';
            };
            const up = () => {
                if (!start) return;
                const moved = start.moved;
                start = null;
                document.body.style.cursor = '';
                if (moved) {
                    this.savePos();
                    // a drag must not turn into an expand click
                    this._dragMoved = true;
                    setTimeout(() => { this._dragMoved = false; }, 80);
                }
            };

            hd.addEventListener('pointerdown', (e) => {
                if (e.button !== 0) return;
                if (e.target.closest('.b')) return;
                const r = this.el.getBoundingClientRect();
                start = { x: e.clientX, y: e.clientY, left: r.left, top: r.top, moved: false };
                document.body.style.cursor = 'grabbing';
                e.preventDefault();
            });
            window.addEventListener('pointermove', move, true);
            window.addEventListener('pointerup', up, true);
            window.addEventListener('pointercancel', up, true);
        },

        bindDrop() {
            const drop = document.createElement('div');
            drop.id = 'sbrec-drop';
            drop.innerHTML = '<b>Отпусти файл записи</b>' +
                '<small>.sbrec · .sbrec.gz · .json · зашифрованный тоже</small>';
            document.body.appendChild(drop);
            let depth = 0;
            window.addEventListener('dragenter', (e) => {
                if (!e.dataTransfer ||
                    !Array.from(e.dataTransfer.types).includes('Files')) return;
                depth++;
                drop.classList.add('on');
            });
            window.addEventListener('dragleave', () => {
                depth = Math.max(0, depth - 1);
                if (!depth) drop.classList.remove('on');
            });
            window.addEventListener('dragover', (e) => e.preventDefault());
            window.addEventListener('drop', async (e) => {
                if (!e.dataTransfer || !e.dataTransfer.files.length) return;
                e.preventDefault();
                depth = 0;
                drop.classList.remove('on');
                try { await importFile(e.dataTransfer.files[0]); }
                catch (err) {
                    if (/отменён/.test(err.message)) return;
                    this.notice('Не удалось прочитать файл: ' + err.message, 'err');
                }
            });
        },

        /**
         * Small overlay dialog, kept out of the panel so nothing bulky sits in
         * the interface. Resolves with the value (string) or null on cancel.
         */
        modal(opts) {
            const o = opts || {};
            return new Promise((resolve) => {
                const root = document.createElement('div');
                root.id = 'sbrec-modal';
                root.innerHTML =
                    '<div class="card" role="dialog" aria-modal="true">' +
                    '<h4>' + icon('lock') + '<span>' + this.esc(o.title || '') +
                    '</span></h4>' +
                    (o.text ? '<p>' + this.esc(o.text) + '</p>' : '') +
                    '<input type="' + (o.password ? 'password' : 'text') +
                    '" placeholder="' + this.esc(o.placeholder || '') +
                    '" autocomplete="off" spellcheck="false">' +
                    '<div class="err" id="sbrec-modal-err"></div>' +
                    '<div class="row"><button id="sbrec-modal-cancel">Отмена' +
                    '</button><button class="ok" id="sbrec-modal-ok">' +
                    this.esc(o.ok || 'Готово') + '</button></div></div>';
                document.body.appendChild(root);
                const input = root.querySelector('input');
                const err = root.querySelector('#sbrec-modal-err');
                let done = false;
                const close = (value) => {
                    if (done) return;
                    done = true;
                    document.removeEventListener('keydown', onKey, true);
                    root.remove();
                    resolve(value);
                };
                const onKey = (e) => {
                    // the dialog owns the keyboard while it is open
                    e.stopPropagation();
                    if (e.key === 'Escape') close(null);
                    else if (e.key === 'Enter') {
                        if (o.verify && !o.verify(input.value)) {
                            err.textContent = o.verifyHint || 'Неверный пароль';
                            input.select();
                            return;
                        }
                        close(input.value);
                    }
                };
                root.querySelector('#sbrec-modal-cancel').onclick = () => close(null);
                root.querySelector('#sbrec-modal-ok').onclick = () => {
                    if (o.verify && !o.verify(input.value)) {
                        err.textContent = o.verifyHint || 'Неверный пароль';
                        input.select();
                        return;
                    }
                    close(input.value);
                };
                root.onclick = (e) => { if (e.target === root) close(null); };
                document.addEventListener('keydown', onKey, true);
                root.classList.add('on');
                setTimeout(() => input.focus(), 30);
            });
        },

        /** "Save with password": asked in an overlay, never stored. */
        async sealSession() {
            if (!Session_.ring.frames.length) {
                this.notice('Буфер пуст — шифровать нечего', 'warn');
                return;
            }
            const pass = await this.modal({
                title: 'Пароль для записи',
                text: 'Файл будет зашифрован (AES-GCM, PBKDF2). ' +
                    'Пароль нигде не сохраняется: забыли — запись не открыть.',
                placeholder: 'пароль (мин. 4 символа)', password: true,
                ok: 'Зашифровать',
                verify: (v) => String(v || '').length >= 4,
                verifyHint: 'Пароль короче 4 символов',
            });
            if (pass === null) return;
            try {
                await Saver.saveSealed({ title: 'сессия', password: pass });
            } catch (e) {
                this.notice('Не удалось зашифровать: ' + e.message, 'err');
            }
        },

        pickFile() {
            const input = document.createElement('input');
            input.type = 'file';
            input.accept = '.sbrec,.json,.sbrec.gz,.gz,application/json';
            input.onchange = async () => {
                if (!input.files || !input.files[0]) return;
                try { await importFile(input.files[0]); }
                catch (e) {
                    if (/отменён/.test(e.message)) return;
                    this.notice('Не удалось прочитать файл: ' + e.message, 'err');
                }
            };
            input.click();
        },

        startReplay() {
            const rec = Replay.recording;
            if (!rec) {
                this.notice('Сначала импортируй запись: «Импорт» или файл в окно',
                    'warn');
                return;
            }
            if (!rec.frames.some((f) => f.d === 'in')) {
                this.notice('В этой записи нет кадров от сервера — играть нечего',
                    'warn');
                return;
            }
            if (!this.confirmReplay(rec)) return;
            Replay.arm(rec, { autoStart: true });
            Idb.saveReplay(rec).then(() => {
                this.notice('Открываю запись — страница перезагрузится');
                setTimeout(() => location.reload(), 600);
            });
        },

        confirmReplay(rec) {
            const info = Replay.analyzeFrames(rec.frames);
            if (!info.hasBootstrap) {
                return confirm('В записи нет welcome/entered: игра не войдёт ' +
                    'в мир. Всё равно запустить?');
            }
            return true;
        },

        /** Всплывающее сообщение: {icon, label, detail, kind: ok|warn|err}. */
        toast(item) {
            const o = item || {};
            if (!this._toastEl) { log(o.label || ''); return; }
            const el = this._toastEl;
            const kind = o.kind === 'warn' || o.kind === 'err' ? o.kind : 'ok';
            const ic = ICONS[o.icon] ? icon(o.icon)
                : '<span>' + this.esc(o.icon || '•') + '</span>';
            el.className = 'toast on ' + kind;
            el.innerHTML = '<span class="ic">' + ic + '</span>' +
                '<span class="tx"><span>' + this.esc(o.label || '') + '</span>' +
                (o.detail ? '<small>' + this.esc(o.detail) + '</small>' : '') +
                '</span>';
            // toast at the bottom centre: that area is empty in game, so the
            // leaderboard and minimap stay visible
            el.style.left = '50%';
            clearTimeout(this._toastT);
            this._toastT = setTimeout(() => el.classList.remove('on'),
                kind === 'err' ? 4200 : 2400);
        },

        /** Строка-подсказка внизу панели: kind = ok|warn|err. */
        notice(text, kind) {
            log(text);
            if (!this.el) return;
            const el = this.$('sbrec-msg');
            if (!el) return;
            el.textContent = text;
            el.title = text;
            el.classList.toggle('warn', kind === 'warn');
            el.classList.toggle('err', kind === 'err');
            clearTimeout(this._noteT);
            if (!this.open) {
                // collapsed: the hint is still needed, so show it as a toast
                this.toast({ icon: 'rec', label: text, kind });
            }
        },

        flash(text, detail) {
            this.toast({ icon: 'save', label: text, detail, kind: 'ok' });
        },

        setOpen(v) {
            this.open = !!v;
            store.save('uiOpen', this.open);
            // opening the panel mid-fight releases pointer lock, otherwise the
            // buttons cannot be clicked
            if (this.open && document.pointerLockElement) {
                try { document.exitPointerLock(); } catch (e) { /* */ }
            }
            this.applyOpen(this.open);
        },

        applyOpen(v) {
            if (!this.el) return;
            this.el.classList.toggle('open', !!v);
            this.el.classList.toggle('hide', !this.visible);
        },

        setVisible(v) {
            this.visible = !!v;
            store.save('uiVisible', this.visible);
            this.applyOpen(this.open);
        },

        toggle() {
            if (!this.visible) { this.setVisible(true); this.setOpen(true); return; }
            this.setOpen(!this.open);
        },

        refresh() {
            if (!this.el) return;
            const c = Session_.counters;
            const buf = this.$('sbrec-buf');
            if (!buf) return;
            const t = fmtClock(Session_.ring.durationMs);
            buf.textContent = t;
            // during a replay the buffer does not grow: zeros would look like a
            // failure, so dashes are shown instead
            const rec = Replay.state === 'idle';
            this.$('sbrec-fr').textContent = rec ? Session_.ring.frames.length : '—';
            this.$('sbrec-sz').textContent = rec ? fmtBytes(Session_.ring.bytes) : '—';
            this.$('sbrec-k').textContent = c.kills;
            this.$('sbrec-d').textContent = c.deaths;
            const st = this.$('sbrec-note');
            if (st) {
                st.textContent = Replay.state !== 'idle' ? 'реплей'
                    : (Session_.connected
                        ? (Session_.meta.mode ? String(Session_.meta.mode) : 'в игре')
                        : 'в меню');
            }
            const dot = this.$('sbrec-dot');
            const rep = Replay.state !== 'idle';
            dot.classList.toggle('on', Session_.connected && !rep);
            dot.classList.toggle('rp', rep);
            const lbl = this.$('sbrec-clip-lbl');
            if (lbl) lbl.textContent = 'КЛИП ' + CFG.preRoll + 'с';
            this.renderMarks();
            if (ClipStore.items.length !== this._clipCount) {
                this._clipCount = ClipStore.items.length;
                this.renderClips();
            }
        },

        renderClips() {
            if (!this.el) return;
            const box = this.el.querySelector('#sbrec-clips');
            const cnt = this.el.querySelector('#sbrec-clipn');
            if (!box) return;
            if (cnt) cnt.textContent = ClipStore.items.length;
            box.innerHTML = ClipStore.items.slice().reverse().map((c) =>
                `<div class="clip" data-id="${c.id}">` +
                `<span class="tm">${fmtTime(c.t)}</span>` +
                `<span class="nm">${this.esc(c.title)}</span>` +
                `<button data-act="play" title="проиграть">${icon('play')}</button>` +
                `<button data-act="save" title="скачать">${icon('down')}</button>` +
                `<button data-act="del" title="убрать">${icon('close')}</button>` +
                `</div>`).join('');
            box.querySelectorAll('.clip').forEach((row) => {
                const id = row.dataset.id;
                const entry = ClipStore.items.find((x) => x.id === id);
                row.querySelectorAll('button').forEach((btn) => {
                    btn.onclick = (e) => {
                        e.stopPropagation();
                        const act = btn.dataset.act;
                        if (!entry) return;
                        if (act === 'save') Saver.download(entry);
                        else if (act === 'del') ClipStore.remove(id);
                        else if (act === 'play') {
                            Replay.arm(entry.obj, { autoStart: true });
                            Idb.saveReplay(entry.obj).then(() => location.reload());
                        }
                    };
                });
            });
        },

        renderMarks() {
            const box = this.el.querySelector('#sbrec-marks');
            if (!box) return;
            const marks = Session_.marks.slice(-6).reverse();
            const sig = marks.length + ':' +
                (marks[0] ? marks[0].t + marks[0].label : '');
            if (sig === this._markSig) return;
            this._markSig = sig;
            box.innerHTML = marks.map((m) =>
                `<div class="mk" data-t="${m.t}"><i>${fmtTime(m.t)}</i>` +
                `<em class="k ${this.esc(m.kind || 'mark')}"></em>` +
                `<span>${this.esc(m.label)}</span></div>`).join('');
            box.querySelectorAll('.mk').forEach((n) => {
                n.onclick = () => {
                    const t = Number(n.dataset.t) / 1000;
                    if (Replay.state === 'idle') {
                        this.notice('Момент на ' + fmtTime(Number(n.dataset.t)));
                    } else {
                        Replay.seek(t);
                    }
                };
            });
        },

        esc(s) {
            return String(s).replace(/[&<>"]/g, (c) => ({
                '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
            }[c]));
        },

        setReplayProgress(pos, dur) {
            if (!this.$) return;
            const p = dur ? clamp(pos / dur, 0, 1) : 0;
            const seek = this.$('sbrec-rp-seek');
            if (seek && document.activeElement !== seek) {
                seek.value = String(Math.round(p * 1000));
            }
            this.$('sbrec-rp-time').textContent =
                fmtClock(Math.min(pos, dur)) + ' / ' + fmtClock(dur);
        },

        setReplayUI() {
            if (!this.$) return;
            const rp = this.$('sbrec-rp');
            if (!rp) return;
            rp.classList.toggle('show', Replay.state !== 'idle');
            const names = {
                armed: 'ждём сокет', 'waiting-join': 'ждём вход',
                ff: 'перемотка', playing: 'идёт', paused: 'пауза',
                done: 'готово', idle: '—',
            };
            this.$('sbrec-rp-state').textContent = names[Replay.state] || Replay.state;
            const pause = this.$('sbrec-rp-pause');
            pause.dataset.ic = Replay.state === 'paused' ? 'play' : 'pause';
            pause.innerHTML = icon(pause.dataset.ic);
            this.$('sbrec-rp-speed').textContent = Replay.speed + '×';
            if (Replay.info) {
                this.setReplayProgress(Replay.state === 'ff'
                    ? Replay.fastForwardTo : Replay.pos, Replay.info.duration);
            }
            this.refresh();
        },

        loop() {
            const step = () => {
                this.refresh();
                this._raf = setTimeout(step, 500);
            };
            step();
        },
    };

    /* =====================================================================
     * 10. HOTKEYS
     *
     * The game already uses Shift (secondary weapon), Ctrl (RCS), Alt (fire
     * secondary), R (radar), C (chat), V (gems), U (upgrades), W (shop), Z
     * (screenshot), Tab (leaderboard), Esc (menu), the number row and every
     * latin letter for chat commands. So no modifiers are used at all:
     *
     *   ~ (Backquote)  toggle the panel   (console association)
     *   F2             the same, if ~ is awkward on the layout
     *   F3             clip of the last N seconds
     *   F4             start recording from this moment
     *   F9             replay the loaded recording (the game starts itself)
     * ================================================================== */

    function setupKeys() {
        document.addEventListener('keydown', (e) => {
            const t = e.target;
            const tag = (t && t.tagName) || '';
            if (tag === 'INPUT' || tag === 'TEXTAREA' ||
                (t && t.isContentEditable)) return;
            if (e.ctrlKey || e.altKey || e.metaKey) return;

            switch (e.code) {
            case 'Backquote':           // ~
            case 'F2':
                e.preventDefault();
                UI.toggle();
                return;
            case 'F3':
                e.preventDefault();
                Saver.save({
                    t0: Math.max(0, Session_.ring.durationMs - CFG.preRoll * 1000),
                    title: 'клип',
                });
                return;
            case 'F4':
                e.preventDefault();
                Session_.startHere();
                return;
            case 'F9':
                e.preventDefault();
                UI.startReplay();
                return;
            default:
                return;
            }
        }, true);
    }

    /* =====================================================================
     * 11. OFFLINE LOBBY (optional): stub simstatus.json
     * ================================================================== */

    function setupOfflineLobby() {
        // fetch is always patched: the stub switches on the fly while a replay
        // is armed (otherwise a lobby without network shows no servers and
        // auto-start has nothing to click) or when the user enabled it.
        const realFetch = window.fetch;
        window.fetch = function (input, init) {
            const url = typeof input === 'string' ? input : (input && input.url) || '';
            const want = CFG.offlineLobby || REPLAY_WANTED;
            if (want && url.indexOf('simstatus.json') !== -1) {
                const fake = [{
                    address: '127.0.0.1:443', location: 'Offline',
                    systems: [{
                        id: 0, mode: 'survival', name: 'Replay',
                        players: 1, max: 60, freq: 0, modding: false,
                    }],
                    usage: { cpu: 0, memory: 0 }, modding: false,
                }];
                return Promise.resolve(new Response(JSON.stringify(fake), {
                    status: 200, headers: { 'Content-Type': 'application/json' },
                }));
            }
            return realFetch.apply(this, arguments);
        };
        if (CFG.offlineLobby) log('оффлайн-лобби включено');
    }

    /* =====================================================================
     * 12. BOOT
     * ================================================================== */

    function boot() {
        setupKeys();
        setupInputCapture();
        setupOfflineLobby();
        const firstRun = localStorage.getItem('sbrec_uiVisible') === null;
        UI.init();
        UI.setVisible(true);
        UI.setOpen(firstRun ? true : store.load('uiOpen', false));
        if (firstRun) {
            UI.toast({
                icon: 'rec', label: 'Запись уже идёт',
                detail: '~ — панель · F3 — клип · F9 — реплей',
            });
            // first run: show the whole panel, then let it collapse itself
            setTimeout(() => {
                if (!UI._hover) UI.setOpen(false);
            }, 9000);
        }

        // restore after the reload done by a replay/seek. The flag is ONE-SHOT:
        // a closed tab must not resurrect an old replay on the next visit.
        const armed = store.load('replayArmed', false);
        if (armed) store.save('replayArmed', false);
        if (armed) {
            Idb.loadReplay().then((rec) => {
                if (!rec) {
                    REPLAY_WANTED = false;
                    store.save('replayArmed', false);
                    return;
                }
                const seekTo = Number(sessionStorage.getItem('sbrec_seek') || 0);
                sessionStorage.removeItem('sbrec_seek');
                Replay.prepare(rec);
                Replay.arm(rec, { seekTo, autoStart: true });
                UI.notice(seekTo
                    ? 'Перемотка к ' + fmtTime(seekTo) + ': нажмите «Играть»'
                    : 'Реплей готов: нажмите «Играть»');
            });
        }

        // surface panel-side failures that happen during an import
        window.addEventListener('error', (e) => {
            if (e && e.message && /sbrec/i.test(String(e.message))) {
                warn('ошибка', e.message);
            }
        });

        log('v' + VERSION + ' запущен · ~ панель, F3 клип, F9 реплей');
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot, { once: true });
    } else {
        boot();
    }

    // small public API for debugging from the console
    window.__sbrec2 = {
        session: Session_,
        replay: Replay,
        saver: Saver,
        clips: ClipStore,
        cfg: CFG,
        importFromText,
        importFile,
        save: (o) => Saver.save(o),
        ui: UI,
        startHere: () => Session_.startHere(),
        version: VERSION,
    };
})();

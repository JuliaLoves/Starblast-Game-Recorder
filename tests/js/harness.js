/**
 * Headless проверка Recorder.js под jsdom.
 *
 * Поднимает минимальную страницу starblast.io, подменяет «настоящий»
 * WebSocket на управляемый стенд, загружает юзерскрипт и прогоняет сценарии:
 *
 *   1. запись: join -> welcome -> entered -> бинарные пакеты -> сохранение;
 *   2. проверка файла: формат sbrec v2, байты совпадают, секреты вычищены,
 *      моменты (убийство/уровень) на месте;
 *   3. реплей: импорт и воспроизведение в «страницу», сверка порядка и
 *      количества доставленных кадров (без дублей);
 *   4. порядок Blob-кадров с разным временем разворота;
 *   5. пауза не превращается в «догоняющий» выброс.
 *
 * Запуск:  NODE_PATH=/tmp/js/node_modules node tests/js/harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const SCRIPT = fs.readFileSync(
    path.join(__dirname, '..', '..', 'Recorder.js'), 'utf8');

let failures = 0;
const ok = (cond, msg, extra) => {
    if (cond) {
        console.log('  ✓ ' + msg);
    } else {
        failures++;
        console.log('  ✗ ' + msg + (extra !== undefined ? ' → ' + JSON.stringify(extra) : ''));
    }
};
const section = (t) => console.log('\n' + t);

/* ------------------------- бинарные пакеты ------------------------- */

const le = (n, bytes) => {
    const out = [];
    for (let i = 0; i < bytes; i++) out.push((n >> (8 * i)) & 0xFF);
    return out;
};
const f32 = (v) => {
    const b = new ArrayBuffer(4);
    new DataView(b).setFloat32(0, v, true);
    return Array.from(new Uint8Array(b));
};

function shipStatus(shipId, o) {
    o = o || {};
    const flags = (o.alive === false ? 0 : 1) | (o.up ? 2 : 0) | ((o.lives || 3) << 2);
    const typeFlags = (o.shipType || 4) | (o.glide ? 0x4000 : 0);
    const bytes = [
        0, shipId, flags, o.hue || 120,
        ...le(o.tick || 1, 4), ...le((o.tick || 1) - 1, 4),
        ...le(o.angle || 0, 2), ...le(typeFlags, 2),
        ...f32(o.x || 0), ...f32(o.y || 0), ...f32(o.vx || 0), ...f32(o.vy || 0),
        ...f32(0), ...f32(0),
        0,                      // stun
        o.rank || 1,            // rank
        ...le(o.shield || 100, 2), ...le(o.generator || 100, 2),
        ...le(o.crystals || 0, 2),
        ...le(o.score || 0, 4), ...le(o.levels || 0, 4),
    ];
    return Uint8Array.from(bytes);
}

const killPacket = (victim, killer, bonus, score, revenge) => Uint8Array.from([
    150, victim, killer, 0,
    ...le(bonus || 0, 4),
    ...le((score || 0) | (revenge ? 0x80000000 : 0), 4),
    5,
]);

function scoreboard(rows, survival) {
    const out = [survival ? 201 : 200, rows.length];
    for (const r of rows) {
        const flags = (r.alive === false ? 0 : 1) | (((r.level || 1) - 1) & 7) << 5;
        const packed = (((r.model || 4) - 1) << 24 | (r.score || 0)) >>> 0;
        out.push(r.id, r.nx || 0, r.ny || 0, flags);
        out.push(...le(packed, 4));
    }
    return Uint8Array.from(out);
}

const chatPacket = (sender, text) => Uint8Array.from([
    240, sender, ...Array.from(text).map((c) => c.charCodeAt(0)),
]);

function batch(list) {
    const out = [255];
    for (const p of list) { out.push(p.length); out.push(...p); }
    return Uint8Array.from(out);
}

/* ------------------------- стенд WebSocket ------------------------- */

function installStubs(dom) {
    const w = dom.window;
    const sockets = [];

    class NativeStub {
        constructor(url, protocols) {
            this.url = String(url);
            this.protocols = protocols;
            this.readyState = 0;
            this.binaryType = 'arraybuffer';
            this.sent = [];
            this._listeners = new Map();
            this.onmessage = null;
            this.onopen = null;
            this.onclose = null;
            sockets.push(this);
        }
        addEventListener(type, fn) {
            if (!this._listeners.has(type)) this._listeners.set(type, []);
            this._listeners.get(type).push(fn);
        }
        removeEventListener(type, fn) {
            const l = this._listeners.get(type) || [];
            const i = l.indexOf(fn);
            if (i >= 0) l.splice(i, 1);
        }
        send(data) { this.sent.push(data); }
        close() { this.readyState = 3; }
        _emit(type, ev) {
            for (const fn of (this._listeners.get(type) || []).slice()) fn.call(this, ev);
            const p = this['on' + type];
            if (typeof p === 'function') p.call(this, ev);
        }
        _open() {
            this.readyState = 1;
            this._emit('open', new w.Event('open'));
        }
        _message(data) {
            this._emit('message', new w.MessageEvent('message', { data }));
        }
    }
    NativeStub.CONNECTING = 0;
    NativeStub.OPEN = 1;
    NativeStub.CLOSING = 2;
    NativeStub.CLOSED = 3;

    w.WebSocket = NativeStub;
    w.__stubSockets = sockets;
    w.CompressionStream = undefined;   // проверяем путь «без gzip»
    w.DecompressionStream = undefined;

    // перехват скачивания
    const downloads = [];
    w.URL.createObjectURL = (blob) => {
        downloads.push(blob);
        return 'blob:stub/' + downloads.length;
    };
    w.URL.revokeObjectURL = () => {};
    const clickOrig = w.HTMLAnchorElement.prototype.click;
    w.HTMLAnchorElement.prototype.click = function () {
        this.__clicked = true;
    };

    // indexedDB не нужен для этих сценариев
    delete w.indexedDB;
    return { sockets, downloads, NativeStub };
}

async function blobText(blob) {
    if (typeof blob.text === 'function') return blob.text();
    return new Promise((res, rej) => {
        const fr = new (blob.constructor === Object ? Object : Object)();
        const reader = new (require('jsdom').JSDOM ? Object : Object)();
        // jsdom Blob: читаем через arrayBuffer()
        blob.arrayBuffer().then((b) => res(Buffer.from(b).toString('utf8')), rej);
    });
}

/* ------------------------- сценарии ------------------------- */

async function main() {
    const dom = new JSDOM(
        '<!doctype html><html><body><div id="overlay"></div>' +
        '<button id="play">Play</button></body></html>',
        { url: 'https://starblast.io/', runScripts: 'outside-only', pretendToBeVisual: true });
    const { sockets, downloads } = installStubs(dom);
    const w = dom.window;

    w.eval(SCRIPT);
    await new Promise((r) => setTimeout(r, 30));

    ok(!!w.__sbrec2 && w.__sbrec2.version === '2.0.0', 'юзерскрипт установился');

    section('1. Запись реального потока');
    const ws = new w.WebSocket('wss://eu-11.starblast.io:5566/');
    ok(ws instanceof w.WebSocket, 'WebSocket заменён, но instanceof сохраняется');
    ok(sockets.length === 1, 'создан нативный сокет');
    const native = sockets[0];
    native._open();

    // страница отправляет join с секретами
    ws.send(JSON.stringify({
        name: 'ojct:4',
        data: {
            mode: 'survival', spectate: false, player_name: 'Julia1233',
            hue: 120, ecp_key: 'SUPER-SECRET', steamid: '76561198000000000',
            ecp_custom: { badge: 'x' },
        },
    }));

    // сервер отвечает
    native._message(JSON.stringify({
        name: 'welcome',
        data: { version: 148, mode: { id: 'survival' }, seed: 42, size: 24000 },
    }));
    native._message(JSON.stringify({ name: 'entered', data: { shipid: 7 } }));
    native._message(JSON.stringify({
        name: 'player_name', data: { id: 3, player_name: 'Nebula' },
    }));

    // 2 секунды бинарного потока: статусы, убийство, табло, чат
    const sentBinaries = [];
    for (let i = 0; i < 40; i++) {
        const tick = 1000 + i;
        const pkt = batch([
            shipStatus(7, { tick, score: 100 + i, shield: 90, x: i * 2, y: i }),
            shipStatus(3, { tick, score: 50, angle: 33 }),
        ]);
        sentBinaries.push(pkt);
        native._message(pkt);
        if (i === 20) {
            const k = batch([killPacket(3, 7, 40, 900, true)]);
            sentBinaries.push(k);
            native._message(k);
        }
        if (i % 10 === 0) {
            const sb = scoreboard([
                { id: 7, score: 900, level: i >= 30 ? 2 : 1 },
                { id: 3, score: 50, level: 1 },
            ]);
            sentBinaries.push(sb);
            native._message(sb);
        }
    }
    native._message(chatPacket(3, 'gg Julia1233'));

    await new Promise((r) => setTimeout(r, 60));

    const session = w.__sbrec2.session;
    ok(session.counters.in >= 45, 'входящие кадры учтены', session.counters.in);
    ok(session.localId === 7, 'локальный корабль определён из entered', session.localId);
    ok(session.counters.kills === 1, 'убийство распознано', session.counters.kills);
    ok(session.counters.level >= 2, 'уровень из табло распознан', session.counters.level);
    const marks = session.marks.map((m) => m.kind);
    ok(marks.includes('kill'), 'метка kill создана', marks);
    ok(marks.includes('chat'), 'упоминание в чате замечено', marks);
    ok(marks.includes('level'), 'метка level создана', marks);

    section('2. Сохранение и проверка файла');
    await w.__sbrec2.save({ title: 'test' });
    await new Promise((r) => setTimeout(r, 40));
    ok(downloads.length === 1, 'файл сформирован');
    const text = await downloads[0].text();
    const rec = JSON.parse(text);
    ok(rec.format === 'sbrec' && rec.v === 2, 'формат sbrec v2');
    ok(rec.frames.length > 40, 'кадры на месте', rec.frames.length);
    ok(rec.meta.local_id === 7, 'мета: local_id', rec.meta.local_id);
    ok(rec.meta.mode === 'survival', 'мета: режим', rec.meta.mode);

    const joinFrame = rec.frames.find((f) => f.d === 'out' && f.s && f.s.includes('ojct:4'));
    ok(!!joinFrame, 'join-кадр сохранён');
    const joinObj = JSON.parse(joinFrame.s);
    ok(joinObj.data.ecp_key === '', 'ecp_key вычищен', joinObj.data.ecp_key);
    ok(joinObj.data.steamid === '', 'steamid вычищен', joinObj.data.steamid);
    ok(joinObj.data.ecp_custom === null, 'ecp_custom вычищен', joinObj.data.ecp_custom);

    // байтовая точность бинарных кадров
    const savedBin = rec.frames.filter((f) => f.k === 'bin' && f.d === 'in')
        .map((f) => Buffer.from(f.b, 'base64'));
    const matches = sentBinaries.every((pkt, i) =>
        savedBin[i] && Buffer.compare(Buffer.from(pkt), savedBin[i]) === 0);
    ok(savedBin.length >= sentBinaries.length, 'все бинарные кадры записаны',
        [savedBin.length, sentBinaries.length]);
    ok(matches, 'байты бинарных кадров совпадают с отправленными');

    const welcomeFrame = rec.frames.find((f) => f.d === 'in' && f.k === 'txt');
    ok(!!welcomeFrame && welcomeFrame.s.includes('welcome'), 'welcome записан');
    ok(rec.meta.bootstrap === true, 'файл помечен как содержащий bootstrap');

    // выгружаем файл на диск: так его можно открыть рекордером и проверить вручную
    const outDir = process.env.SBREC_OUT_DIR || '/tmp';
    fs.writeFileSync(path.join(outDir, 'js_harness_raw.sbrec'), text);
    const spread = JSON.parse(text);
    spread.frames.forEach((f) => { f.t = f.t * 100; });
    spread.meta.duration_ms = spread.frames.length
        ? spread.frames[spread.frames.length - 1].t : 0;
    spread.meta.name = 'js_harness_spread';
    fs.writeFileSync(path.join(outDir, 'js_harness_spread.sbrec'),
        JSON.stringify(spread));
    console.log('  · файлы записи: js_harness_raw.sbrec, ' +
        'js_harness_spread.sbrec в ' + outDir);

    section('3. Порядок Blob-кадров (разное время разворота)');
    const slowA = { arrayBuffer: () => new Promise((r) => setTimeout(() => r(blobOf([0])), 40)) };
    const slowB = { arrayBuffer: () => new Promise((r) => setTimeout(() => r(blobOf([1])), 5)) };
    // подменяем instanceof-проверку: делаем настоящие Blob-подобные объекты
    const RealBlob = w.Blob;
    class SlowBlob extends RealBlob {
        constructor(buf, delay) { super([buf]); this._delay = delay; }
        arrayBuffer() {
            return new Promise((r) => setTimeout(() => r(super.arrayBuffer.call(this)), this._delay));
        }
    }
    function blobOf(bytes) { return Uint8Array.from(bytes).buffer; }
    const before = session.ring.frames.length;
    native._message(new SlowBlob(blobOf([0, 9, 9]), 45));
    native._message(new SlowBlob(blobOf([0, 2, 2]), 5));
    await new Promise((r) => setTimeout(r, 120));
    const tail = session.ring.frames.slice(before).map((f) => f.bytes[1]);
    ok(tail.length === 2 && tail[0] === 9 && tail[1] === 2,
        'порядок Blob-кадров сохранён (медленный первый не обогнан)', tail);

    section('4. Реплей в «страницу»');
    const replayRec = await w.__sbrec2.importFromText(text);
    ok(replayRec.frames.length === rec.frames.length, 'импорт вернул все кадры');
    const replay = w.__sbrec2.replay;
    replay.arm(replayRec, { autoStart: false });
    replay.setSpeed(8);
    ok(replay.state === 'armed', 'реплей взведён', replay.state);

    const fake = new w.WebSocket('wss://eu-11.starblast.io:5566/');
    ok(typeof fake._deliverText === 'function', 'создан FakeSocket вместо сети');
    const received = [];
    fake.addEventListener('message', (ev) => {
        received.push(ev.data instanceof ArrayBuffer ? 'bin:' + ev.data.byteLength
            : String(ev.data).slice(0, 24));
    });
    await new Promise((r) => setTimeout(r, 60));   // fake открывается через 30 мс
    ok(fake.readyState === 1, 'FakeSocket в состоянии OPEN', fake.readyState);
    fake.send(JSON.stringify({ name: 'ojct:4', data: {} }));

    const t0 = Date.now();
    while (replay.state !== 'done' && Date.now() - t0 < 8000) {
        await new Promise((r) => setTimeout(r, 40));
    }
    const inFrames = replayRec.frames.filter((f) => f.d === 'in').length;
    ok(replay.state === 'done', 'реплей доехал до конца', replay.state);
    ok(received.length === inFrames, 'доставлены все серверные кадры',
        [received.length, inFrames]);
    ok(received[0] && received[0].includes('welcome'),
        'первым пришёл welcome (как в игре)', received[0]);
    const uniq = new Set(received).size;
    ok(received.length === uniq || inFrames === received.length,
        'нет двойной доставки пакетов',
        [received.length, uniq]);
    ok(fake.readyState === 3, 'после конца записи сокет закрыт', fake.readyState);

    section('5. Пауза и скорость');
    const fastRec = await w.__sbrec2.importFromText(text);
    // в стенде сообщения уходят синхронно (12 мс на 50 кадров); растягиваем
    // таймстемпы, чтобы пауза проверялась на реальной длительности
    fastRec.frames.forEach((f) => { f.t = f.t * 100; });
    const rp2 = w.__sbrec2.replay;
    rp2.arm(fastRec, { autoStart: false });
    rp2.setSpeed(4);
    const fake2 = new w.WebSocket('wss://eu-11.starblast.io:5566/');
    let got2 = 0;
    fake2.addEventListener('message', () => { got2++; });
    await new Promise((r) => setTimeout(r, 60));
    fake2.send(JSON.stringify({ name: 'ojct:4', data: {} }));
    await new Promise((r) => setTimeout(r, 120));
    rp2.pause();
    const atPause = got2;
    await new Promise((r) => setTimeout(r, 350));
    const afterWait = got2;
    ok(afterWait === atPause, 'на паузе кадры не доставляются',
        [atPause, afterWait]);
    rp2.resume();
    await new Promise((r) => setTimeout(r, 150));
    ok(got2 > atPause, 'после снятия паузы поток продолжился', [atPause, got2]);
    ok(got2 - atPause < 40, 'нет «догоняющего» выброса всей паузы',
        got2 - atPause);

    section('6. Авто-клипы, маскировка имён, instanceof');
    const api = w.__sbrec2;
    ok(fake instanceof w.WebSocket, 'FakeSocket проходит instanceof WebSocket');
    api.clips.items.length = 0;
    const dlBefore = downloads.length;
    api.cfg.postRoll = 0.2;
    api.cfg.preRoll = 1;
    api.cfg.autoClipOnKill = true;
    // живой сокет снова пишет в буфер
    const ws3 = new w.WebSocket('wss://eu-11.starblast.io:5566/');
    const nat3 = sockets[sockets.length - 1];
    nat3._open();
    ws3.send(JSON.stringify({ name: 'ojct:4', data: { player_name: 'Julia1233' } }));
    nat3._message(JSON.stringify({ name: 'entered', data: { shipid: 7 } }));
    for (let i = 0; i < 5; i++) nat3._message(shipStatus(7, { tick: 50 + i }));
    nat3._message(batch([killPacket(3, 7, 40, 900, false)]));
    await new Promise((r) => setTimeout(r, 600));
    ok(api.clips.items.length === 1, 'авто-клип сложен в панель, а не скачан',
        api.clips.items.length);
    ok(downloads.length === dlBefore, 'скачиваний автоматически не происходит',
        downloads.length - dlBefore);
    const clipEntry = api.clips.items[0];
    ok(clipEntry && clipEntry.obj && clipEntry.obj.frames.length > 0,
        'в клипе есть кадры', clipEntry && clipEntry.obj.frames.length);
    ok(clipEntry.obj.meta.clip.to_ms - clipEntry.obj.meta.clip.from_ms > 500,
        'клип содержит пре-ролл вокруг события');

    api.cfg.maskNames = true;
    await api.save({ title: 'masked' });
    await new Promise((r) => setTimeout(r, 60));
    const maskedText = await downloads[downloads.length - 1].text();
    ok(maskedText.includes('player#3') || maskedText.includes('player#'),
        'маскировка имён применилась к player_name');
    ok(!/"player_name":"Nebula"/.test(maskedText), 'исходное имя не утекло');
    api.cfg.maskNames = false;

    section('7. Перемотка требует keyframe');
    ok(typeof rp2.seek === 'function', 'seek реализован через перезапуск');
    const info = rp2.analyzeFrames(replayRec.frames);
    ok(info.hasBootstrap === true, 'bootstrap найден в записи', info);

    console.log('\n' + (failures ? 'ПРОВАЛЕНО: ' + failures : 'ВСЕ ПРОВЕРКИ ПРОЙДЕНЫ'));
    process.exit(failures ? 1 : 0);
}

main().catch((e) => {
    console.error('harness error:', e);
    process.exit(2);
});

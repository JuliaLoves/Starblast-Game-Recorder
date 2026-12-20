/**
 * Чтение и проверка записанного `.sbrec` — общий модуль для JS-тестов.
 *
 * Используется:
 *   • tests/browser/run.js  — после записи в настоящем Chromium;
 *   • tests/js/format.js    — на эталонном demo.sbrec (быстрый уровень).
 *
 * Проверки повторяют то, что нужно для «проигрываемости» записи: обязательные
 * кадры (join/welcome/bootstrap), порядок по времени, отсутствие двойной
 * доставки, монотонные тики внутри сессии, приватность (ecp_key/steamid),
 * наличие табло и статусов кораблей, наличие ввода. Реконнект (новый
 * `welcome`) считается новой сессией, тики в нём начинаются заново.
 */

'use strict';

const fs = require('fs');
const zlib = require('zlib');

const FORMAT = 'sbrec';
const VERSION = 2;

/** Прочитать `.sbrec`: gzip или plain JSON. */
function loadRec(file) {
    const bytes = fs.readFileSync(file);
    const gz = bytes[0] === 0x1f && bytes[1] === 0x8b;
    const raw = gz ? zlib.gunzipSync(bytes) : bytes;
    const text = raw.toString('utf8');
    const obj = JSON.parse(text);
    const frames = obj.frames || [];
    return {
        bytes, gz, obj, text, frames,
        b64: bytes.toString('base64'),       // для импорта файла в браузере
        binCount: frames.filter((f) => f.d === 'in' && f.k === 'bin').length,
        inCount: frames.filter((f) => f.d === 'in').length,
    };
}

/** Развернуть контейнеры 255 в список типов верхнего уровня. */
function packetTypes(buf) {
    const out = [];
    const walk = (b) => {
        if (!b.length) return;
        if (b[0] === 255) {
            let o = 1;
            while (o < b.length) {
                const n = b[o];
                o += 1;
                if (!n || o + n > b.length) break;
                walk(b.subarray(o, o + n));
                o += n;
            }
        } else out.push(b[0]);
    };
    walk(buf);
    return out;
}

/** Обойти все пакеты кадра (включая содержимое батчей). */
function walkPackets(buf, fn) {
    if (!buf.length) return;
    if (buf[0] === 255) {
        let o = 1;
        while (o < buf.length) {
            const n = buf[o];
            o += 1;
            if (!n || o + n > buf.length) break;
            walkPackets(buf.subarray(o, o + n), fn);
            o += n;
        }
        return;
    }
    fn(buf);
}

function countWelcomes(rec) {
    return (rec.frames || []).filter((f) => f.k === 'txt' &&
        (f.s || '').includes('welcome')).length;
}

/**
 * Проверки записи. Возвращает `{ fail, warn, stats }`:
 * `fail` — запись не проигрывается, `warn` — подозрительно, но играбельно.
 */
function validateRecording(rec) {
    const fail = [];
    const warn = [];
    const obj = rec.obj || {};
    const frames = rec.frames || [];
    const meta = obj.meta || {};

    if (obj.format !== FORMAT || obj.v !== VERSION) fail.push('формат не sbrec v2');
    if (!meta.bootstrap) fail.push('нет bootstrap (join/welcome не записаны)');

    const txt = frames.filter((f) => f.k === 'txt').map((f) => f.s || '');
    if (!txt.some((t) => t.includes('ojct:4') || t.includes('create_object'))) {
        fail.push('нет join-кадра');
    }
    if (!txt.some((t) => t.includes('welcome'))) fail.push('нет welcome');

    const ins = frames.filter((f) => f.d === 'in');
    const outs = frames.filter((f) => f.d === 'out');
    const bins = frames.filter((f) => f.k === 'bin');
    if (!ins.length) fail.push('нет серверных кадров');
    if (!outs.length) fail.push('нет ввода клиента (out)');
    for (let i = 1; i < frames.length; i++) {
        if (frames[i].t < frames[i - 1].t) { fail.push('время идёт назад'); break; }
    }

    // двойная доставка: один и тот же бинарный кадр два раза подряд
    for (let i = 1; i < bins.length; i++) {
        if (bins[i].b && bins[i].b === bins[i - 1].b) {
            fail.push('двойная доставка кадра');
            break;
        }
    }

    // тики сервера: монотонны внутри сессии, сброс на welcome (реконнект)
    const lastTick = new Map();
    let back = 0;
    for (const f of frames) {
        if (f.k === 'txt' && (f.s || '').includes('welcome')) {
            lastTick.clear();
            continue;
        }
        if (f.k !== 'bin') continue;
        walkPackets(Buffer.from(f.b || '', 'base64'), (pk) => {
            if (pk[0] !== 0 || pk.length < 12) return;      // статус корабля
            const sid = pk[1];
            const tick = pk.readUInt32LE(8);
            const prev = lastTick.get(sid);
            if (prev !== undefined && tick + 30 < prev) back++;
            lastTick.set(sid, tick);
        });
    }
    if (back) warn.push(back + ' скачков тиков назад');

    // приватность: секреты из join не должны попадать в файл
    if ((rec.text || '').includes('SECRET-ECP-KEY')) fail.push('ecp_key не вычищен');
    if ((rec.text || '').includes('76561198000000000')) fail.push('steamid не вычищен');

    // содержимое
    const types = new Map();
    for (const f of bins) {
        for (const t of packetTypes(Buffer.from(f.b || '', 'base64'))) {
            types.set(t, (types.get(t) || 0) + 1);
        }
    }
    if (!types.get(200) && !types.get(201)) fail.push('нет табло (200/201)');
    if (!(types.get(0) > 20)) fail.push('мало статусов кораблей');

    return {
        fail, warn,
        stats: {
            frames: frames.length,
            in: ins.length,
            out: outs.length,
            bin: bins.length,
            scoreboard: types.get(200) || 0,
            shipStatus: types.get(0) || 0,
        },
    };
}

module.exports = {
    FORMAT, VERSION, loadRec, packetTypes, walkPackets, countWelcomes,
    validateRecording,
};

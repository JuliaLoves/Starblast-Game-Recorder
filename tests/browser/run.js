/**
 * E2E-проверка Recorder.js в НАСТОЯЩЕМ Chromium.
 *
 * Что поднимается:
 *   • python-риг (tests/browser/mock_site.py): HTTPS-сайт starblast.io и
 *     WSS-сервер игры с настоящим TLS и настоящим протоколом;
 *   • Chromium с --host-resolver-rules (домены starblast.io → 127.0.0.1);
 *   • юзерскрипт внедряется на document-start, как это делает Tampermonkey.
 *
 * Сценарии:
 *   1. запись реального потока (binaryType=arraybuffer) → файл → проверка Python;
 *   2. реплей: клиент получает welcome/entered и все пакеты, сеть не трогается;
 *   3. binaryType=blob: запись Blob-кадров и выдача Blob при реплее;
 *   4. реконнект посреди записи (как переподключение в игре);
 *   5. пауза не «догоняет», перемотка через reload + IndexedDB.
 *
 * Запуск:
 *   LD_LIBRARY_PATH=/tmp/albins/lib node tests/browser/run.js
 *   CHROME_PATH=/usr/bin/google-chrome node tests/browser/run.js   # свой браузер
 */

'use strict';

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const zlib = require('zlib');
const os = require('os');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..');
const SCRIPT = fs.readFileSync(path.join(REPO, 'Recorder.js'), 'utf8');
const OUT = process.env.SBREC_OUT_DIR || path.join(os.tmpdir(), 'sbrec-e2e');
const CHROME = process.env.CHROME_PATH || '/tmp/chromium';

fs.mkdirSync(OUT, { recursive: true });

let failures = 0;
let checks = 0;
const ok = (cond, msg, extra) => {
    checks++;
    if (cond) console.log('  ✓ ' + msg);
    else {
        failures++;
        console.log('  ✗ ' + msg +
            (extra !== undefined ? ' → ' + JSON.stringify(extra) : ''));
    }
};
const section = (t) => console.log('\n' + t);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------- риг ------------------------- */

const pageUrl = (rig, bt) =>
    'https://starblast.io:' + rig.http_port + '/?bt=' + bt +
    '&url=' + encodeURIComponent('wss://eu-11.starblast.io:' + rig.ws_port + '/');

function startRig() {
    return new Promise((resolve, reject) => {
        const proc = spawn('python3',
            [path.join(__dirname, 'mock_site.py')],
            { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        const timer = setTimeout(() => reject(new Error('rig timeout: ' + err)),
            20000);
        proc.stdout.on('data', (d) => {
            out += d.toString();
            const line = out.split('\n').find((l) => l.trim().startsWith('{'));
            if (line) {
                clearTimeout(timer);
                const info = JSON.parse(line);
                info.proc = proc;
                resolve(info);
            }
        });
        proc.stderr.on('data', (d) => { err += d.toString(); });
        proc.on('exit', (code) => {
            if (code) reject(new Error('rig exited ' + code + ': ' + err));
        });
    });
}

/** require с запасным путём (модули стенда лежат вне репозитория). */
function req(name) {
    const candidates = [name, path.join(process.env.SBREC_MODULES || '', name),
        path.join('/tmp/js/node_modules', name)];
    for (const c of candidates) {
        try { return require(c); } catch (e) { /* next */ }
    }
    throw new Error('нет модуля ' + name +
        ': npm i puppeteer-core @sparticuz/chromium');
}

async function launch() {
    const puppeteer = req('puppeteer-core');
    let executablePath = CHROME;
    const extraArgs = [
        '--disable-background-networking', '--disable-breakpad',
        '--disable-component-update', '--disable-default-apps',
        '--disable-features=Translate,BackForwardCache,AcceptCHFrame,' +
        'MediaRouter,OptimizationHints',
        '--disable-sync', '--hide-scrollbars', '--mute-audio',
        '--no-first-run', '--no-zygote', '--metrics-recording-only',
        '--safebrowsing-disable-auto-update', '--disable-software-rasterizer',
    ];
    if (!fs.existsSync(executablePath)) {
        // бинарник не распакован — просим его у @sparticuz/chromium (ESM)
        const { pathToFileURL } = require('url');
        const pkg = path.join(process.env.SBREC_MODULES || '/tmp/js/node_modules',
            '@sparticuz', 'chromium', 'build', 'index.js');
        const mod = await import(pathToFileURL(pkg).href);
        const chromium = mod.default || mod;
        executablePath = await chromium.executablePath();
    }
    return puppeteer.launch({
        executablePath,
        headless: true,
        args: [
            ...extraArgs,
            '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
            '--ignore-certificate-errors', '--allow-insecure-localhost',
            '--host-resolver-rules=MAP starblast.io 127.0.0.1, ' +
            'MAP eu-11.starblast.io 127.0.0.1',
            '--window-size=900,700',
        ],
    });
}

/* ------------------------- страница ------------------------- */

async function newPage(context, url) {
    const page = await context.newPage();
    page.on('console', (m) => {
        const t = m.text();
        if (/SBREC|error|Error/.test(t) && process.env.VERBOSE) {
            console.log('    [page] ' + t.slice(0, 160));
        }
    });
    page.on('pageerror', (e) => console.log('    [pageerror] ' + (e.stack || e.message)));

    // перехват «скачивания»: сохраняем Blob, который отдал рекордер
    await page.evaluateOnNewDocument(() => {
        const orig = URL.createObjectURL.bind(URL);
        window.__captured = [];
        window.__downloadNames = [];
        URL.createObjectURL = (blob) => {
            window.__captured.push(blob);
            return orig(blob);
        };
        const click = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function () {
            if (this.download) window.__downloadNames.push(this.download);
            return click.apply(this, arguments);
        };
    });
    // юзерскрипт — на document-start, как @run-at document-start
    await page.evaluateOnNewDocument(SCRIPT);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForFunction('window.__sbrec2 && window.__sbrec2.version',
        { timeout: 15000 });
    return page;
}

const clientState = (page) => page.evaluate(() => {
    const c = window.__client;
    return {
        state: c.state, packets: c.packets, bytes: c.bytes, texts: c.texts,
        playerId: c.playerId, errors: c.errors.slice(0, 5), pongs: c.pongs,
        pings: c.pings, opens: c.opens, closes: c.closes, frames: c.frames,
        wrongDataType: c.wrongDataType, byType: c.byType,
        firstPacketBytes: c.firstPacketBytes, closedCleanly: c.closedCleanly,
        order: c.order.slice(0, 40),
    };
});

const recorderState = (page) => page.evaluate(() => {
    const s = window.__sbrec2.session;
    const r = window.__sbrec2.replay;
    return {
        frames: s.ring.frames.length, inFrames: s.counters.in,
        outFrames: s.counters.out, kills: s.counters.kills,
        level: s.counters.level, marks: s.marks.length,
        bootstrap: !!s.meta.bootstrap, mode: s.meta.mode,
        replayState: r.state, replayPos: Math.round(r.pos || 0),
        delivered: r._delivered || 0,
    };
});

async function waitFor(page, fn, timeout, label) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
        if (await page.evaluate(fn)) return true;
        await sleep(100);
    }
    if (label) console.log('    (таймаут: ' + label + ')');
    return false;
}

/** Прочитать .sbrec (gzip или plain) и посчитать кадры. */
function loadRec(file) {
    const bytes = fs.readFileSync(file);
    const gz = bytes[0] === 0x1f && bytes[1] === 0x8b;
    const raw = gz ? zlib.gunzipSync(bytes) : bytes;
    const obj = JSON.parse(raw.toString('utf8'));
    const inFrames = obj.frames.filter((f) => f.d === 'in');
    return {
        bytes, gz, obj,
        b64: bytes.toString('base64'),
        binCount: inFrames.filter((f) => f.k === 'bin').length,
        inCount: inFrames.length,
    };
}

/** Импорт как у пользователя: File → importFile (включая gunzip в браузере). */
async function importInPage(page, rec, binaryType) {
    return page.evaluate(async ({ b64, bt }) => {
        const bin = atob(b64);
        const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        const file = new File([u8], 'e2e.sbrec');
        const rec = await window.__sbrec2.importFile(file);
        window.__sbrec2.replay.arm(rec, { autoStart: false });
        return { frames: rec.frames.length, bt };
    }, { b64: rec.b64, bt: binaryType });
}

async function saveRecording(page, title) {
    await page.evaluate((t) => window.__sbrec2.save({ title: t }), title);
    await sleep(400);
    const data = await page.evaluate(async () => {
        const list = window.__captured || [];
        const blob = list[list.length - 1];
        if (!blob) return null;
        const buf = await blob.arrayBuffer();
        const u8 = new Uint8Array(buf);
        let s = '';
        const CH = 0x8000;
        for (let i = 0; i < u8.length; i += CH) {
            s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
        }
        return {
            b64: btoa(s), size: u8.length,
            name: (window.__downloadNames || []).slice(-1)[0] || '',
            magic: [u8[0], u8[1]],
        };
    });
    if (!data) return null;
    const buf = Buffer.from(data.b64, 'base64');
    return { buf, name: data.name, magic: data.magic, size: buf.length };
}

function py(args) {
    try {
        return execFileSync('python3', args, { cwd: REPO, encoding: 'utf8' });
    } catch (e) {
        return String(e.stdout || '') + String(e.stderr || '');
    }
}

/* ------------------------- сценарии ------------------------- */

async function scenarioRecord(browser, rig, bt) {
    console.log('\n=== запись (' + bt + ') ===');
    const ctx = await browser.createBrowserContext();
    const page = await newPage(ctx, pageUrl(rig, bt));
    await page.click('#play');
    const playing = await waitFor(page,
        () => window.__client.state === 'playing', 10000, 'entered');
    ok(playing, 'клиент вошёл в игру (welcome → enter → entered)');

    await sleep(4500);
    const c = await clientState(page);
    const r = await recorderState(page);
    ok(c.packets > 60, 'клиент получил пакеты', c.packets);
    ok(c.wrongDataType === 0, 'все бинарные кадры пришли ArrayBuffer/Blob',
        c.wrongDataType);
    ok(r.inFrames > c.packets * 0.8, 'рекордер записал серверные кадры',
        [r.inFrames, c.packets]);
    ok(r.outFrames > 20, 'ввод игры записан (out)', r.outFrames);
    ok(r.bootstrap === true, 'мета: bootstrap=true', r.bootstrap);
    ok(r.kills >= 0 && r.level >= 2, 'уровень из табло распознан', r.level);
    ok(c.pongs > 0, 'ping → pong работает', [c.pings, c.pongs]);

    const saved = await saveRecording(page, 'e2e-' + bt);
    ok(saved && saved.size > 0, 'файл сформирован', saved && saved.size);
    const file = path.join(OUT, 'record-' + bt + '.sbrec');
    fs.writeFileSync(file, saved.buf);

    const gz = saved.magic[0] === 0x1f && saved.magic[1] === 0x8b;
    ok(gz, 'файл сжат gzip (CompressionStream)', saved.magic);

    const info = py(['-m', 'sbrec', 'info', file]);
    ok(/формат\s*:\s*sbrec/.test(info), 'Python читает файл (sbrec)',
        info.split('\n')[1]);
    const val = py(['-m', 'sbrec', 'validate', file]);
    ok(!/FAIL/.test(val), 'Python: проверки без ошибок',
        val.split('\n').filter((l) => l.includes('FAIL')).slice(0, 3).join(' | '));

    // приватность: секреты из join-кадра не должны попасть в файл
    const raw = execFileSync('python3', ['-c',
        'import gzip,sys,json;' +
        'd=open(sys.argv[1],"rb").read();' +
        'd=gzip.decompress(d) if d[:2]==b"\\x1f\\x8b" else d;' +
        'sys.stdout.write(d.decode())', file], { encoding: 'utf8' });
    ok(!raw.includes('SECRET-ECP-KEY'), 'ecp_key вычищен из файла');
    ok(!raw.includes('76561198000000000'), 'steamid вычищен из файла');
    ok(raw.includes('ojct:4'), 'join-кадр сохранён (для синхронизации)');
    ok(raw.includes('"welcome"') || raw.includes('welcome'),
        'welcome сохранён');

    await page.close();
    await ctx.close();
    return file;
}

async function scenarioReplay(browser, rig, file, bt) {
    console.log('\n=== реплей (' + bt + ') ===');
    const rec = loadRec(file);
    ok(rec.gz, 'файл на диске в gzip — импорт проверяет DecompressionStream');

    const before = await rigStats(browser, rig, file);
    const ctx = await browser.createBrowserContext();
    const page = await newPage(ctx, pageUrl(rig, bt));
    await importInPage(page, rec, bt);
    await page.evaluate(() => window.__sbrec2.replay.setSpeed(4));
    await page.click('#play');

    const reached = await waitFor(page,
        () => window.__client.state === 'playing', 8000, 'replay entered');
    ok(reached, 'реплей: клиент получил entered и вошёл в игру');

    const finished = await waitFor(page, () => {
        const r = window.__sbrec2.replay;
        return r.state === 'done' || r.state === 'playing' && r._delivered > 10;
    }, 15000, 'replay progress');
    ok(finished, 'реплей доставляет поток');

    await waitFor(page, () => window.__sbrec2.replay.state === 'done',
        15000, 'replay end');
    const c = await clientState(page);
    const r = await recorderState(page);
    ok(c.wrongDataType === 0, 'тип данных соответствует binaryType',
        c.wrongDataType);
    ok(c.playerId === 1, 'локальный корабль привязан (entered → shipid=1)',
        c.playerId);
    ok(c.closes === 1 && c.closedCleanly,
        'по концу записи сокет закрыт корректно', [c.closes, c.closedCleanly]);

    const after = await rigStats(browser, rig, file);
    ok(after.ws_connections === before.ws_connections,
        'во время реплея реальных подключений к серверу не было',
        [before.ws_connections, after.ws_connections]);

    ok(c.packets === rec.binCount,
        'клиент получил РОВНО столько бинарных кадров, сколько в записи',
        [c.packets, rec.binCount]);
    ok(c.frames > 30, 'страница продолжала крутить rAF (клиент жив)', c.frames);

    await page.close();
    await ctx.close();
    return { client: c, recorder: r, binCount: rec.binCount };
}

async function rigStats(browser, rig, file) {
    const page = await browser.newPage();
    await page.goto('https://starblast.io:' + rig.http_port + '/stats',
        { waitUntil: 'domcontentloaded' });
    const stats = await page.evaluate(async () => (await fetch('/stats')).json());
    await page.close();
    return stats;
}

async function rigReset(browser, rig) {
    const page = await browser.newPage();
    await page.goto('https://starblast.io:' + rig.http_port + '/reset',
        { waitUntil: 'domcontentloaded' });
    await page.evaluate(async () => fetch('/reset'));
    await page.close();
}

function recQuery(file, what) {
    return execFileSync('python3',
        [path.join(__dirname, 'rec_query.py'), file, what],
        { cwd: REPO, encoding: 'utf8' }).trim();
}

async function scenarioReconnect(browser, rig) {
    console.log('\n=== реконнект посреди записи ===');
    const ctx = await browser.createBrowserContext();
    const page = await newPage(ctx, pageUrl(rig, 'arraybuffer'));
    await page.click('#play');
    await waitFor(page, () => window.__client.state === 'playing', 8000, 'c1');
    await sleep(1200);

    await page.evaluate(() => window.__client.ws.close());
    await sleep(400);
    const closed = await page.evaluate(() => window.__client.state === 'closed');
    ok(closed, 'первое соединение закрыто');

    await page.click('#play');
    const re = await waitFor(page, () => window.__client.opens === 2 &&
        window.__client.state === 'playing', 10000, 'reconnect');
    ok(re, 'клиент переподключился и снова в игре',
        await page.evaluate(() => window.__client.opens));

    await sleep(1500);
    const saved = await saveRecording(page, 'e2e-reconnect');
    const file = path.join(OUT, 'reconnect.sbrec');
    fs.writeFileSync(file, saved.buf);
    const val = py(['-m', 'sbrec', 'validate', file]);
    ok(!/FAIL/.test(val), 'запись с реконнектом проходит проверки',
        val.split('\n').filter((l) => l.includes('FAIL')).slice(0, 2).join(' | '));
    const r = await recorderState(page);
    ok(r.inFrames > 40, 'кадры обеих сессий в одном буфере', r.inFrames);
    const welcomes = Number(recQuery(file, 'welcomes'));
    ok(welcomes === 2, 'в записи обе сессии (2 welcome)', welcomes);
    await page.close();
    await ctx.close();
    return file;
}

async function scenarioPauseSeek(browser, rig, file) {
    console.log('\n=== пауза и перемотка (reload + IndexedDB) ===');
    const rec = loadRec(file);
    const ctx = await browser.createBrowserContext();
    const page = await newPage(ctx, pageUrl(rig, 'arraybuffer'));
    await importInPage(page, rec, 'arraybuffer');
    await page.evaluate(() => window.__sbrec2.replay.setSpeed(1));
    await page.click('#play');
    await waitFor(page, () => window.__sbrec2.replay._delivered > 10,
        8000, 'replay started');

    const p1 = await page.evaluate(() => window.__sbrec2.replay._delivered);
    await page.evaluate(() => window.__sbrec2.replay.pause());
    await sleep(700);
    const p2 = await page.evaluate(() => window.__sbrec2.replay._delivered);
    ok(p2 === p1, 'на паузе новые кадры не доставляются', [p1, p2]);
    await page.evaluate(() => window.__sbrec2.replay.resume());
    await sleep(400);
    const p3 = await page.evaluate(() => window.__sbrec2.replay._delivered);
    ok(p3 > p2, 'после паузы поток продолжился', [p2, p3]);
    ok(p3 - p2 < 60, 'нет выброса всей паузы', p3 - p2);

    // перемотка: setItem + reload + fast-forward
    const nav = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 20000 })
        .catch(() => null);
    await page.evaluate(() => window.__sbrec2.replay.seek(2.5));
    await nav;
    await waitFor(page, () => window.__sbrec2 && window.__sbrec2.version,
        15000, 'after reload');
    const armed = await waitFor(page, () => {
        const r = window.__sbrec2.replay;
        return r.state === 'armed' || r.state === 'waiting-join';
    }, 10000, 'rearm');
    ok(armed, 'после reload реплей снова взведён (IndexedDB)');

    // авто-клик по Play: ждём, что страница сама начнёт воспроизведение
    const resumed = await waitFor(page, () => {
        const r = window.__sbrec2.replay;
        return (r.state === 'playing' || r.state === 'ff' ||
                r.state === 'done') && r._delivered > 5;
    }, 15000, 'seek resume');
    ok(resumed, 'после перемотки воспроизведение продолжилось автоматически');
    const pos = await page.evaluate(() => Math.round(window.__sbrec2.replay.pos));
    ok(pos >= 2200, 'позиция перемотки достигнута (~2.5 с)', pos);
    await page.close();
    await ctx.close();
}

/* ------------------------- main ------------------------- */

async function main() {
    console.log('Стенд: реальный Chromium + HTTPS/WSS на доменах starblast.io');
    const rig = await startRig();
    console.log('  риг: https://starblast.io:' + rig.http_port +
        '  игра: wss://eu-11.starblast.io:' + rig.ws_port);
    const browser = await launch();
    console.log('  браузер: ' + await browser.version());

    try {
        const fileAb = await scenarioRecord(browser, rig, 'arraybuffer');
        await scenarioReplay(browser, rig, fileAb, 'arraybuffer');
        await rigReset(browser, rig);
        const fileBlob = await scenarioRecord(browser, rig, 'blob');
        await scenarioReplay(browser, rig, fileBlob, 'blob');
        await rigReset(browser, rig);
        await scenarioReconnect(browser, rig);
        await scenarioPauseSeek(browser, rig, fileAb);
    } finally {
        await browser.close();
        rig.proc.kill('SIGTERM');
    }

    console.log('\n' + (failures
        ? 'ПРОВАЛЕНО ' + failures + ' из ' + checks
        : 'ВСЕ ' + checks + ' ПРОВЕРОК ПРОЙДЕНЫ (реальный браузер)'));
    process.exit(failures ? 1 : 0);
}

main().catch((e) => {
    console.error('\nОШИБКА СТЕНДА:', e && e.stack || e);
    process.exit(2);
});

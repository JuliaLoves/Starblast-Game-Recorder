/**
 * Риг «как настоящий starblast.io» для e2e в настоящем Chromium.
 * Чистый Node: ни npm-зависимостей, ни Python.
 *
 * Поднимает два настоящих сетевых сервиса на **настоящих доменах** (Chromium
 * запускается с `--host-resolver-rules=MAP starblast.io 127.0.0.1, MAP
 * eu-11.starblast.io 127.0.0.1`):
 *
 *   • HTTPS-сайт `https://starblast.io:<port>/` — страница с canvas, кнопкой
 *     Play и клиентом игры (`site_client.js`): join → welcome → enter →
 *     entered → бинарный поток, ping/pong, статус ввода ~30 Гц;
 *   • WSS-игра `wss://eu-11.starblast.io:<port>/` — настоящий TLS-хендшейк,
 *     настоящий WebSocket, настоящий формат пакетов Starblast (те же байты,
 *     что разбирает рекордер: батчи 255, статусы кораблей 56 байт, табло,
 *     убийства, чат, лазеры).
 *
 * TLS — self-signed с SAN `starblast.io` / `*.starblast.io`, генерируется
 * openssl'ом в `/tmp/sbrec_rig` (браузер идёт с `--ignore-certificate-errors`).
 *
 * Запуск вручную: `node tests/browser/rig.js` — печатает JSON с портами.
 * Обычно запускается из `run.js` и гасится им же.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const tls = require('tls');
const { execFileSync } = require('child_process');

const { serveUpgrade } = require('./ws_server');

const CERT_DIR = process.env.SBREC_CERT_DIR || path.join(os.tmpdir(), 'sbrec_rig');
const CERT = path.join(CERT_DIR, 'cert.pem');
const KEY = path.join(CERT_DIR, 'key.pem');
const WS_PORT = Number(process.env.SBREC_WS_PORT || 5566);
const HTTP_PORT = Number(process.env.SBREC_HTTP_PORT || 0);

/* --------------------------- TLS-сертификат --------------------------- */

function ensureCert() {
    if (fs.existsSync(CERT) && fs.existsSync(KEY)) return;
    fs.mkdirSync(CERT_DIR, { recursive: true });
    try {
        execFileSync('openssl', [
            'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
            '-keyout', KEY, '-out', CERT, '-days', '3',
            '-subj', '/CN=starblast.io',
            '-addext', 'subjectAltName=DNS:starblast.io,DNS:*.starblast.io,' +
                'DNS:localhost,IP:127.0.0.1',
        ], { stdio: 'ignore' });
    } catch (e) {
        throw new Error('нужен openssl для self-signed сертификата стенда: ' +
            e.message);
    }
}

/* ----------------------------- пакеты ----------------------------- */

/*
 * Формат Starblast: первый байт — тип; контейнер 255 содержит [len][пакет]...
 * Числа little-endian, координаты — float32, как в настоящем протоколе.
 * Ниже — только те пакеты, которые нужны стенду, байт в байт как в игре.
 */

const TYPE = {
    LASER_VOLLEY: 100, KILL: 150, SCOREBOARD: 200,
    SCOREBOARD_TEAMS: 201, CHAT: 240, BATCH: 255,
};

function u8(v) { return Buffer.from([v & 0xFF]); }

/** Статус корабля (тип 0, 56 байт) — самый частый пакет в игре. */
function encodeShipStatus(o) {
    const opt = o || {};
    const alive = opt.alive !== false;
    const up = !!opt.up;
    const lives = opt.lives === undefined ? 3 : opt.lives;
    const hue = opt.hue === undefined ? 0 : opt.hue;
    const shipType = opt.shipType === undefined ? 1 : opt.shipType;
    const flags = (alive ? 1 : 0) | (up ? 2 : 0) | ((lives & 7) << 2);
    let tf = shipType & 0x3FF;
    if (opt.healing) tf |= 0x400;
    if (opt.dash) tf |= 0x800;
    if (opt.hasEcp) tf |= 0x1000;
    if (opt.guided) tf |= 0x2000;
    if (opt.glide) tf |= 0x4000;
    if (opt.invulnerable) tf |= 0x8000;

    const b = Buffer.alloc(56);
    let p = 0;
    b.writeUInt8(0, p); p += 1;                       // тип 0
    b.writeUInt8((opt.shipId || 0) & 0xFF, p); p += 1;
    b.writeUInt8(flags, p); p += 1;
    b.writeUInt8(hue & 0xFF, p); p += 1;
    b.writeUInt32LE((opt.serverTick || 0) >>> 0, p); p += 4;
    b.writeUInt32LE((opt.lastTick || 0) >>> 0, p); p += 4;
    b.writeUInt16LE((opt.angle || 0) & 0xFFFF, p); p += 2;
    b.writeUInt16LE(tf & 0xFFFF, p); p += 2;
    b.writeFloatLE(opt.x || 0, p); p += 4;
    b.writeFloatLE(opt.y || 0, p); p += 4;
    b.writeFloatLE(opt.vx || 0, p); p += 4;
    b.writeFloatLE(opt.vy || 0, p); p += 4;
    b.writeFloatLE(opt.rot || 0, p); p += 4;
    b.writeFloatLE(opt.angularVelocity || 0, p); p += 4;
    b.writeUInt8((opt.stun || 0) & 0xFF, p); p += 1;
    b.writeUInt8((opt.rank === undefined ? 100 : opt.rank) & 0xFF, p); p += 1;
    b.writeUInt16LE((opt.shield === undefined ? 100 : opt.shield) & 0xFFFF, p); p += 2;
    b.writeUInt16LE((opt.generator === undefined ? 100 : opt.generator) & 0xFFFF, p); p += 2;
    b.writeUInt16LE((opt.crystals || 0) & 0xFFFF, p); p += 2;
    b.writeUInt32LE((opt.score || 0) >>> 0, p); p += 4;
    b.writeUInt32LE((opt.levels || 0) >>> 0, p); p += 4;
    return b;                                          // p === 56
}

/** Залп лазеров (тип 100). */
function encodeLaserVolley(shipId, ownerField, spawnTick, lasers) {
    const b = Buffer.alloc(8 + 32 * lasers.length);
    b.writeUInt8(TYPE.LASER_VOLLEY, 0);
    b.writeUInt8(shipId & 0xFF, 1);
    b.writeUInt16LE(ownerField & 0xFFFF, 2);
    b.writeUInt32LE(spawnTick >>> 0, 4);
    lasers.forEach((l, i) => {
        const p = 8 + i * 32;
        b.writeFloatLE(l.x || 0, p);
        b.writeFloatLE(l.y || 0, p + 4);
        b.writeFloatLE(l.z || 0, p + 8);
        b.writeFloatLE(l.vx || 0, p + 12);
        b.writeFloatLE(l.vy || 0, p + 16);
        b.writeFloatLE(l.speed || 0, p + 20);
        b.writeUInt16LE((l.id || 0) & 0xFFFF, p + 24);
        b.writeFloatLE(l.angle || 0, p + 26);
        b.writeUInt8((l.type || 0) & 0xFF, p + 30);
        b.writeUInt8((l.damage || 0) & 0xFF, p + 31);
    });
    return b;
}

/** Убийство (тип 150) — из него рекордер делает метку. */
function encodeKill(victim, killer, bonus, score, revenge, rank) {
    const b = Buffer.alloc(13);
    const packed = ((score || 0) & 0x7FFFFFFF) | (revenge ? 0x80000000 : 0);
    b.writeUInt8(TYPE.KILL, 0);
    b.writeUInt8(victim & 0xFF, 1);
    b.writeUInt8(killer & 0xFF, 2);
    b.writeUInt8(0, 3);
    b.writeUInt32LE((bonus || 0) >>> 0, 4);
    b.writeUInt32LE(packed >>> 0, 8);
    b.writeUInt8((rank === undefined ? 100 : rank) & 0xFF, 12);
    return b;
}

/** Табло (тип 200/201) — из него рекордер берёт уровень и счёт. */
function encodeScoreboard(ships, survival) {
    const out = [Buffer.from([survival ? TYPE.SCOREBOARD_TEAMS : TYPE.SCOREBOARD,
        ships.length & 0xFF])];
    for (const s of ships) {
        const b = Buffer.alloc(8);
        let flags = s.alive === false ? 0 : 1;
        const level = Math.max(1, Math.min(8, Math.round(s.level || 1)));
        flags |= ((level - 1) & 7) << 5;
        const model = Math.max(0, (s.shipModel === undefined ? 1 : s.shipModel) - 1) & 0xFF;
        b.writeUInt8(s.shipId & 0xFF, 0);
        b.writeInt8(s.nx || 0, 1);
        b.writeInt8(s.ny || 0, 2);
        b.writeUInt8(flags & 0xFF, 3);
        b.writeUInt32LE((((model << 24) >>> 0) +
            ((s.score || 0) & 0xFFFFFF)) >>> 0, 4);
        out.push(b);
    }
    return Buffer.concat(out);
}

/** Чат (тип 240). */
function encodeChat(sender, text) {
    return Buffer.concat([Buffer.from([TYPE.CHAT, sender & 0xFF]),
        Buffer.from(String(text), 'latin1')]);
}

/** Контейнер 255: [len][пакет]... — так сервер шлёт пачку за кадр. */
function encodeBatch(packets) {
    const parts = [u8(TYPE.BATCH)];
    for (const pk of packets) {
        if (pk.length > 255) throw new Error('пакет длиннее 255 байт: ' + pk.length);
        parts.push(u8(pk.length), pk);
    }
    return Buffer.concat(parts);
}

/* --------------------------- игровой сервер --------------------------- */

class GameConn {
    constructor(conn, index, rig) {
        this.ws = conn;
        this.index = index;
        this.rig = rig;
        this.join = null;
        this.entered = false;
        this.tick = 1000;
        this.timer = null;
        this.rnd = crypto.createHash('sha256')
            .update('rig' + index).digest();
        this.rndPos = 0;
    }

    nextRandom() {                            // детерминированный «рандом»
        this.rndPos = (this.rndPos + 1) % this.rnd.length;
        return this.rnd[this.rndPos] / 255;
    }

    sendText(s) { this.ws.sendText(s); }
    sendBinary(b) { this.ws.sendBinary(b); }

    onText(text) {
        this.rig.note('client_text', text.slice(0, 120));
        if (text === 'ping') {
            this.ws.sendText('pong');
            this.rig.statsData.pongs_sent += 1;
            return;
        }
        if (text === 'pong') return;
        if (text.startsWith('{')) {
            let obj;
            try { obj = JSON.parse(text); } catch (e) { return; }
            const name = obj && obj.name;
            if (name === 'ojct:4' || name === 'create_object') {
                this.join = (obj && obj.data) || {};
                this.rig.statsData.joins += 1;
                const keep = ['mode', 'spectate', 'player_name', 'hue',
                    'ecp_key', 'steamid', 'ecp_custom'];
                const last = {};
                for (const k of keep) {
                    if (k in this.join) last[k] = this.join[k];
                }
                this.rig.statsData.last_join = last;
                this.sendText(JSON.stringify({
                    name: 'welcome',
                    data: {
                        version: 148,
                        mode: { id: this.join.mode || 'survival' },
                        seed: 4242, size: 24000,
                    },
                }));
                this.rig.statsData.welcomes_sent += 1;
                this.sendText(JSON.stringify({
                    name: 'entered', data: { shipid: 1 },
                }));
                this.entered = true;
                this.rig.statsData.entered_sent += 1;
                this.sendText(JSON.stringify({
                    name: 'player_name',
                    data: { id: 2, player_name: 'Nebula' },
                }));
                return;
            }
            if (name === 'say') {
                this.rig.note('chat', String((obj.data && obj.data.text) || obj.data).slice(0, 80));
            }
            return;
        }
        if (/^\d+$/.test(text.trim())) this.rig.statsData.status_frames += 1;
    }

    /** Поток серверных пакетов, как в настоящей игре: ~20 батчей в секунду. */
    startSender() {
        const started = Date.now();
        let lastBoard = -1;
        let lastKill = 3;
        let lastChat = 2;
        let shot = 0;
        const now = () => (Date.now() - started) / 1000;

        this.timer = setInterval(() => {
            if (this.ws.closed) { this.stop(); return; }
            const t = now();
            this.tick += 1;
            const paks = [];
            [1, 2].forEach((sid, idx) => {
                paks.push(encodeShipStatus({
                    shipId: sid, alive: true, up: idx === 0, lives: 3,
                    hue: 120 + idx * 40,
                    serverTick: this.tick, lastTick: this.tick - 1,
                    angle: Math.floor(t * 60 + idx * 90) % 360,
                    shipType: 4 + idx,
                    x: 2000 + idx * 100 + t * 30, y: 1800 + idx * 80,
                    vx: 30, vy: 12, rot: t, rank: idx + 1,
                    shield: 90 - idx * 10, generator: 80, crystals: idx,
                    score: Math.floor(t * 20) + idx * 5, levels: idx,
                }));
            });
            shot += 1;
            if (shot % 8 === 0) {
                paks.push(encodeLaserVolley(1, 0, this.tick, [{
                    x: 2000, y: 1800, vx: 200, vy: 100, speed: 240,
                    id: shot % 65535, angle: 1.2, type: 1, damage: 10,
                }]));
            }
            this.sendBinary(encodeBatch(paks));
            this.rig.statsData.batches_sent += 1;
            this.rig.statsData.packets_sent += paks.length;

            if (t - lastBoard >= 1) {
                lastBoard = t;
                this.sendBinary(encodeScoreboard([
                    { shipId: 1, nx: 10, ny: 12, alive: true, level: 2,
                        score: Math.floor(t * 20), shipModel: 4 },
                    { shipId: 2, nx: -4, ny: 3, alive: true, level: 1,
                        score: Math.floor(t * 8), shipModel: 5 },
                ]));
            }
            if (t - lastKill >= 4) {
                lastKill = t;
                if (this.nextRandom() < 0.9) {
                    this.sendBinary(encodeKill(2, 1, 10 + Math.floor(this.nextRandom() * 50),
                        Math.floor(t * 20), this.nextRandom() < 0.3));
                    this.rig.statsData.kills_sent += 1;
                }
            }
            if (t - lastChat >= 5) {
                lastChat = t;
                this.sendBinary(encodeChat(2, 'gg TestPilot'));
            }
        }, 50);
    }

    stop() {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        if (!this.ws.closed) this.ws.close(1000);
    }
}

/* ------------------------------- сайт ------------------------------- */

const CLIENT_JS = fs.readFileSync(path.join(__dirname, 'site_client.js'), 'utf8');
const INDEX_HTML = fs.readFileSync(path.join(__dirname, 'site.html'), 'utf8')
    .replace('/* CLIENT_JS */', CLIENT_JS);

function siteHandler(rig) {
    return (req, res) => {
        const url = req.url || '/';
        const send = (code, body, ctype) => {
            res.writeHead(code, {
                'Content-Type': ctype,
                'Content-Length': Buffer.byteLength(body),
                'Cache-Control': 'no-store',
            });
            res.end(body);
        };
        if (url.startsWith('/stats')) {
            return send(200, JSON.stringify(rig.stats()), 'application/json');
        }
        if (url.startsWith('/reset')) {
            rig.resetStats();
            return send(200, '{"ok":true}', 'application/json');
        }
        if (url === '/client.js') {
            return send(200, CLIENT_JS, 'application/javascript; charset=utf-8');
        }
        return send(200, INDEX_HTML, 'text/html; charset=utf-8');
    };
}

/* -------------------------------- риг -------------------------------- */

class Rig {
    constructor() {
        ensureCert();
        const tlsOpts = {
            key: fs.readFileSync(KEY),
            cert: fs.readFileSync(CERT),
        };
        this.tlsOpts = tlsOpts;
        this.connections = [];
        this.log = [];
        this.statsData = {};
        this.resetStats();
        this.httpPort = 0;
        this.wsPort = 0;
    }

    resetStats() {
        this.connections = [];
        this.statsData = {
            ws_connections: 0, joins: 0, welcomes_sent: 0, entered_sent: 0,
            batches_sent: 0, packets_sent: 0, kills_sent: 0, pongs_sent: 0,
            status_frames: 0, last_join: null, conn_errors: 0,
        };
        this.log = [];
    }

    note(kind, detail) {
        if (this.log.length < 400) {
            this.log.push({
                t: Number((Date.now() % 100000) / 1000).toFixed(3),
                kind, detail: String(detail === undefined ? '' : detail),
            });
        }
    }

    stats() {
        const out = Object.assign({}, this.statsData);
        out.log = this.log.slice(-30);
        out.connections = this.connections.length;
        return out;
    }

    url(binaryType) {
        return 'https://starblast.io:' + this.httpPort + '/?bt=' +
            (binaryType || 'arraybuffer');
    }

    start() {
        return new Promise((resolve, reject) => {
            this.http = https.createServer(this.tlsOpts, siteHandler(this));
            this.http.on('error', reject);
            this.http.listen(HTTP_PORT, '0.0.0.0', () => {
                this.httpPort = this.http.address().port;
                this._startGame().then(resolve, reject);
            });
        });
    }

    _startGame() {
        return new Promise((resolve, reject) => {
            this.game = tls.createServer(this.tlsOpts, (socket) => this._onSocket(socket));
            this.game.on('tlsClientError', (e) => this.note('tls_error', e.message));
            const listen = (port, retry) => {
                this.game.listen(port, '0.0.0.0', () => {
                    this.wsPort = this.game.address().port;
                    resolve(this);
                });
                this.game.once('error', (e) => {
                    if (e.code === 'EADDRINUSE' && !retry) {
                        this.game.removeAllListeners('error');
                        listen(0, true);          // порт занят прошлым прогоном
                        return;
                    }
                    reject(e);
                });
            };
            listen(WS_PORT, false);
        });
    }

    _onSocket(socket) {
        this.statsData.ws_connections += 1;
        let gc = null;
        serveUpgrade(socket, {
            onOpen: (c) => {
                gc = new GameConn(c, this.connections.length + 1, this);
                this.connections.push(gc);
                gc.startSender();
            },
            onText: (c, text) => { if (gc) gc.onText(text); },
            onBinary: (c, buf) => this.note('client_binary', buf.length + ' байт'),
            onClose: () => {
                if (gc && gc.timer) { clearInterval(gc.timer); gc.timer = null; }
                this.note('conn_close', '');
            },
        });
    }

    stop() {
        for (const gc of this.connections) {
            if (gc.timer) clearInterval(gc.timer);
            gc.timer = null;
        }
        if (this.game) this.game.close();
        if (this.http) this.http.close();
    }
}

module.exports = { Rig, encodeBatch, encodeShipStatus, encodeScoreboard,
    encodeKill, encodeChat, encodeLaserVolley, TYPE };

if (require.main === module) {
    const rig = new Rig();
    rig.start().then(() => {
        process.stdout.write(JSON.stringify({
            http_port: rig.httpPort,
            ws_port: rig.wsPort,
            url: rig.url(),
        }) + '\n');
    }, (e) => {
        process.stderr.write('риг не поднялся: ' + (e && e.stack || e) + '\n');
        process.exit(1);
    });
    const bye = () => { rig.stop(); process.exit(0); };
    process.on('SIGINT', bye);
    process.on('SIGTERM', bye);
}

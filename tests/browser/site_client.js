/**
 * Мини-клиент игры для e2e-стенда.
 *
 * Это НЕ рекордер и не игра: клиент делает ровно то, что делает настоящий
 * клиент starblast.io в сетевом смысле — открывает WebSocket на игровой сервер,
 * на `open` отправляет `join` (`ojct:4`), на `welcome` отвечает `enter`,
 * на `entered` запоминает свой корабль, ~30 раз в секунду шлёт статус ввода,
 * раз в 1.5 с — `ping`, и складывает всё, что пришло, в `window.__client`,
 * чтобы тест мог спросить: сколько пакетов, какие типы, чистый ли close.
 *
 * Параметры страницы: `?bt=arraybuffer|blob` (binaryType) и `?url=wss://…`.
 * Состояние видно снаружи как `window.__client`.
 */

'use strict';

(function () {
    const params = new URLSearchParams(location.search);
    const BT = params.get('bt') || 'arraybuffer';
    const WS_URL = params.get('url') || 'wss://eu-11.starblast.io:5566/';

    const C = window.__client = {
        state: 'menu', binaryType: BT, packets: 0, bytes: 0, byType: {},
        order: [], playerId: null, errors: [], pongs: 0, pings: 0,
        frames: 0, opens: 0, closes: 0, texts: 0, sentStatus: 0,
        lastPacketAt: 0, wrongDataType: 0, firstPacketBytes: null,
        closedCleanly: false,
    };

    const canvas = document.getElementById('game');
    const ctx = canvas.getContext('2d');
    let angle = 0;
    let ws = null;
    let statusTimer = null;
    let pingTimer = null;

    /** Развернуть контейнер 255 в список типов верхнего уровня. */
    function splitBatch(u8) {
        const out = [];
        const walk = (a) => {
            if (!a.length) return;
            if (a[0] === 255) {
                let o = 1;
                while (o < a.length) {
                    const n = a[o];
                    o += 1;
                    if (!n || o + n > a.length) break;
                    walk(a.subarray(o, o + n));
                    o += n;
                }
            } else out.push(a[0]);
        };
        walk(u8);
        return out;
    }

    function loop() {
        C.frames++;
        angle = (angle + 0.7) % 360;
        ctx.fillStyle = '#050a10';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.strokeStyle = '#37f28d';
        ctx.beginPath();
        ctx.arc(160, 120, 40 + Math.sin(C.frames / 20) * 4, 0, Math.PI * 2);
        ctx.stroke();
        requestAnimationFrame(loop);
    }
    requestAnimationFrame(loop);

    async function onMessage(ev) {
        let data = ev.data;
        if (data instanceof Blob) {
            if (C.binaryType !== 'blob') C.wrongDataType++;
            data = await data.arrayBuffer();
        }
        if (typeof data === 'string') {
            C.texts++;
            if (data === 'pong') { C.pongs++; return; }
            let msg;
            try { msg = JSON.parse(data); } catch (e) {
                C.errors.push('bad json');
                return;
            }
            if (msg.name === 'welcome') {
                C.state = 'lobby';
                ws.send(JSON.stringify({ name: 'enter', data: { spectate: false } }));
                return;
            }
            if (msg.name === 'entered') {
                C.state = 'playing';
                C.playerId = msg.data && msg.data.shipid;
                return;
            }
            if (msg.name === 'player_name') {
                C.names = C.names || {};
                C.names[msg.data.id] = msg.data.player_name;
                return;
            }
            if (msg.name === 'error' || msg.name === 'cannot_join') {
                C.errors.push(msg.name);
            }
            return;
        }
        if (!(data instanceof ArrayBuffer)) {
            C.wrongDataType++;
            C.errors.push('binary not ArrayBuffer: ' +
                Object.prototype.toString.call(data));
            return;
        }
        const u8 = new Uint8Array(data);
        if (!C.firstPacketBytes) C.firstPacketBytes = Array.from(u8.slice(0, 8));
        C.packets++;
        C.bytes += u8.length;
        C.lastPacketAt = performance.now();
        for (const t of splitBatch(u8)) {
            C.byType[t] = (C.byType[t] || 0) + 1;
            C.order.push(t);
        }
    }

    function play() {
        if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
        C.state = 'connecting';
        ws = C.ws = new WebSocket(WS_URL);
        ws.binaryType = BT;
        C.opens++;
        ws.addEventListener('open', () => {
            C.state = 'joining';
            ws.send(JSON.stringify({
                name: 'ojct:4',
                data: {
                    mode: 'survival', mod_id: null, spectate: false,
                    spectate_ship: false, player_name: 'TestPilot', hue: 120,
                    preferred: 0, bonus: 0,
                    // намеренно «секретные» поля: тест проверяет, что рекордер
                    // вычищает их из файла (privacy)
                    ecp_key: 'SECRET-ECP-KEY',
                    steamid: '76561198000000000',
                    ecp_custom: { badge: 'youtube', finish: 'carbon', hue: 276 },
                    client_ship_id: null, client_tr: 0,
                },
            }));
            statusTimer = setInterval(() => {
                if (ws.readyState !== 1) return;
                ws.send(String(((angle | 0) % 360) + 8192 +
                    (C.frames % 2 ? 4096 : 0)));
                C.sentStatus++;
            }, 33);
            pingTimer = setInterval(() => {
                if (ws.readyState !== 1) return;
                ws.send('ping');
                C.pings++;
            }, 1500);
        });
        ws.addEventListener('message', onMessage);
        ws.addEventListener('close', (ev) => {
            C.closes++;
            C.state = 'closed';
            C.closedCleanly = ev.wasClean;
            clearInterval(statusTimer);
            clearInterval(pingTimer);
        });
        ws.addEventListener('error', () => C.errors.push('ws error'));
    }

    document.getElementById('play').addEventListener('click', play);
    window.__play = play;
    document.getElementById('status').textContent = 'ready (' + BT + ')';
}());

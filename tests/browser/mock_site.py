"""Риг «как настоящий starblast.io» для браузерных тестов.

Поднимает:

* HTTPS-сайт на ``https://starblast.io:<port>/`` с мини-клиентом игры
  (canvas, кнопка Play, тот же порядок сообщений: join → welcome → enter →
  entered → бинарный поток, ping/pong, статус ввода);
* WSS-сервер игры на ``wss://eu-11.starblast.io:5566/`` — настоящий TLS и
  настоящий протокол Starblast (пакеты собираются тем же кодеком, что и в
  остальном проекте).

Домены указывают на 127.0.0.1 через chromium ``--host-resolver-rules``,
поэтому со стороны страницы всё выглядит как продакшен: https, wss,
``binaryType``, IndexedDB, CompressionStream.

Запуск вручную::

    python tests/browser/mock_site.py            # печатает порты
"""

from __future__ import annotations

import json
import os
import random
import socket
import ssl
import struct
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List, Optional

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, ROOT)

from sbrec import protocol as P          # noqa: E402
from sbrec import ws                     # noqa: E402

CERT_DIR = "/tmp/sbrec_rig"
CERT = os.path.join(CERT_DIR, "cert.pem")
KEY = os.path.join(CERT_DIR, "key.pem")
WS_PORT = int(os.environ.get("SBREC_WS_PORT", "5566"))


def ensure_cert() -> None:
    os.makedirs(CERT_DIR, exist_ok=True)
    if os.path.exists(CERT) and os.path.exists(KEY):
        return
    subprocess.check_call([
        "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
        "-keyout", KEY, "-out", CERT, "-days", "3",
        "-subj", "/CN=starblast.io",
        "-addext",
        "subjectAltName=DNS:starblast.io,DNS:*.starblast.io,"
        "DNS:localhost,IP:127.0.0.1",
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def ssl_ctx(server: bool = True) -> ssl.SSLContext:
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER if server else ssl.PROTOCOL_TLS_CLIENT)
    ctx.load_cert_chain(CERT, KEY)
    if not server:
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
    return ctx


# --------------------------------------------------------------------------
# страница-клиент
# --------------------------------------------------------------------------

CLIENT_JS = r"""
'use strict';
const params = new URLSearchParams(location.search);
const BT = params.get('bt') || 'arraybuffer';
const WS_URL = params.get('url') || 'wss://eu-11.starblast.io:5566/';

const C = window.__client = {
  state: 'menu', binaryType: BT, packets: 0, bytes: 0, byType: {}, order: [],
  playerId: null, errors: [], pongs: 0, pings: 0, frames: 0, opens: 0,
  closes: 0, texts: 0, sentStatus: 0, lastPacketAt: 0, wrongDataType: 0,
  firstPacketBytes: null, closedCleanly: false,
};

const canvas = document.getElementById('game');
const ctx = canvas.getContext('2d');
let angle = 0, ws = null, statusTimer = null, pingTimer = null;

function splitBatch(u8) {
  const out = [];
  const walk = (a) => {
    if (!a.length) return;
    if (a[0] === 255) {
      let o = 1;
      while (o < a.length) {
        const n = a[o]; o += 1;
        if (!n || o + n > a.length) break;
        walk(a.subarray(o, o + n)); o += n;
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
    if (C.binaryType !== 'blob' && C.binaryType !== 'arraybuffer') {
      C.wrongDataType++;
    }
    data = await data.arrayBuffer();
  }
  if (typeof data === 'string') {
    C.texts++;
    if (data === 'pong') { C.pongs++; return; }
    let msg;
    try { msg = JSON.parse(data); } catch (e) { C.errors.push('bad json'); return; }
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
      return;
    }
    return;
  }
  // бинарный кадр
  if (!(data instanceof ArrayBuffer)) {
    C.wrongDataType++;
    C.errors.push('binary not ArrayBuffer: ' + Object.prototype.toString.call(data));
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
        preferred: 0, bonus: 0, ecp_key: 'SECRET-ECP-KEY',
        steamid: '76561198000000000',
        ecp_custom: { badge: 'youtube', finish: 'carbon', hue: 276 },
        client_ship_id: null, client_tr: 0,
      },
    }));
    statusTimer = setInterval(() => {
      if (ws.readyState !== 1) return;
      ws.send(String(((angle | 0) % 360) + 8192 + (C.frames % 2 ? 4096 : 0)));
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
"""

INDEX_HTML = """<!doctype html>
<html lang="ru"><head><meta charset="utf-8">
<title>Starblast (test rig)</title>
<style>
html,body{margin:0;background:#050a10;color:#9fe8c4;font:13px ui-monospace}
canvas{display:block;margin:0 auto;border:1px solid #123}
#bar{padding:8px 12px;display:flex;gap:12px;align-items:center}
button{background:#123523;color:#d5ffe8;border:1px solid #2b7d52;
border-radius:6px;padding:6px 14px;cursor:pointer;font:13px ui-monospace}
</style></head>
<body>
<div id="bar"><button id="play">Play</button><span id="status">…</span></div>
<canvas id="game" width="640" height="360"></canvas>
<script>__CLIENT_JS__</script>
</body></html>
"""


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):  # тишина в логах
        pass

    def _send(self, code: int, body: bytes, ctype: str) -> None:
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):  # noqa: N802
        rig: "Rig" = self.server.rig  # type: ignore[attr-defined]
        if self.path.startswith("/stats"):
            body = json.dumps(rig.stats()).encode()
            return self._send(200, body, "application/json")
        if self.path.startswith("/reset"):
            rig.reset_stats()
            return self._send(200, b'{"ok":true}', "application/json")
        if self.path == "/client.js":
            return self._send(200, CLIENT_JS.encode(), "application/javascript")
        page = INDEX_HTML.replace("__CLIENT_JS__", CLIENT_JS)
        return self._send(200, page.encode(), "text/html; charset=utf-8")


class HTTPSRigServer(ThreadingHTTPServer):
    daemon_threads = True


# --------------------------------------------------------------------------
# сервер игры
# --------------------------------------------------------------------------

class GameConn:
    def __init__(self, conn: ws.WSConn, index: int, rig: "Rig"):
        self.ws = conn
        self.index = index
        self.rig = rig
        self.join: Optional[dict] = None
        self.entered = False
        self.received: List[str] = []
        self.stop = threading.Event()
        self.tick = 1000

    def run(self) -> None:
        sender = threading.Thread(target=self._sender, daemon=True)
        sender.start()
        try:
            for kind, payload in self.ws.messages(timeout=30.0):
                if kind == "text":
                    text = payload.decode("utf-8", "replace")
                    self.rig.note("client_text", text[:120])
                    self._on_text(text)
        except Exception as exc:  # pragma: no cover
            self.rig.note("conn_error", str(exc))
        finally:
            self.stop.set()
            try:
                self.ws.close()
            except Exception:
                pass

    def _on_text(self, text: str) -> None:
        if text == "ping":
            self.ws.send_text("pong")
            self.rig.stats_data["pongs_sent"] += 1
            return
        if text == "pong":
            return
        if text.startswith("{"):
            try:
                obj = json.loads(text)
            except ValueError:
                return
            name = obj.get("name")
            if name == P.MSG_CREATE_OBJECT or name == "ojct:4":
                self.join = obj.get("data") or {}
                self.rig.stats_data["joins"] += 1
                self.rig.stats_data["last_join"] = {
                    k: v for k, v in self.join.items()
                    if k in ("mode", "spectate", "player_name", "hue",
                             "ecp_key", "steamid", "ecp_custom")
                }
                self.ws.send_text(json.dumps({
                    "name": "welcome",
                    "data": {"version": 148,
                             "mode": {"id": (self.join or {}).get("mode",
                                                                  "survival")},
                             "seed": 4242, "size": 24000},
                }, separators=(",", ":")))
                self.rig.stats_data["welcomes_sent"] += 1
                self.ws.send_text(json.dumps(
                    {"name": "entered", "data": {"shipid": 1}},
                    separators=(",", ":")))
                self.entered = True
                self.rig.stats_data["entered_sent"] += 1
                self.ws.send_text(json.dumps(
                    {"name": "player_name",
                     "data": {"id": 2, "player_name": "Nebula"}},
                    separators=(",", ":")))
                return
            if name == "say":
                self.rig.note("chat", str(obj.get("data"))[:80])
            return
        # статус ввода — просто число
        try:
            int(text)
            self.rig.stats_data["status_frames"] += 1
        except ValueError:
            pass

    def _sender(self) -> None:
        """Поток серверных пакетов, как в настоящей игре."""
        rnd = random.Random(7)
        started = time.monotonic()
        last_board = -1.0
        last_kill = 3.0
        last_chat = 2.0
        shot = 0
        while not self.stop.is_set():
            time.sleep(0.05)                     # 20 батчей/с
            if self.ws.closed:
                break
            now = time.monotonic() - started
            self.tick += 1
            paks = []
            for idx, sid in enumerate((1, 2)):
                paks.append(P.encode_ship_status(
                    sid, alive=True, up=idx == 0, lives=3, hue=120 + idx * 40,
                    server_tick=self.tick, last_tick=self.tick - 1,
                    angle=int(now * 60 + idx * 90) % 360,
                    ship_type=4 + idx, x=2000 + idx * 100 + now * 30,
                    y=1800 + idx * 80, vx=30, vy=12, rot=now, rank=idx + 1,
                    shield=90 - idx * 10, generator=80, crystals=idx,
                    score=int(now * 20) + idx * 5, levels=idx))
            shot += 1
            if shot % 8 == 0:
                paks.append(P.encode_laser_volley(
                    1, 0, self.tick,
                    [{"x": 2000, "y": 1800, "vx": 200, "vy": 100, "speed": 240,
                      "id": shot % 65535, "angle": 1.2, "type": 1,
                      "damage": 10}]))
            self.ws.send_binary(P.encode_batch(paks))
            self.rig.stats_data["batches_sent"] += 1
            self.rig.stats_data["packets_sent"] += len(paks)

            if now - last_board >= 1.0:
                last_board = now
                self.ws.send_binary(P.encode_scoreboard([
                    {"ship_id": 1, "nx": 10, "ny": 12, "alive": True,
                     "level": 2, "score": int(now * 20), "ship_model": 4},
                    {"ship_id": 2, "nx": -4, "ny": 3, "alive": True,
                     "level": 1, "score": int(now * 8), "ship_model": 5},
                ]))
            if now - last_kill >= 4.0:
                last_kill = now
                if rnd.random() < 0.9:
                    self.ws.send_binary(P.encode_kill(
                        2, 1, bonus=rnd.randint(10, 60),
                        score=int(now * 20), revenge=rnd.random() < 0.3))
                    self.rig.stats_data["kills_sent"] += 1
            if now - last_chat >= 5.0:
                last_chat = now
                self.ws.send_binary(P.encode_chat(2, "gg TestPilot"))

        self.stop.set()


class GameServer:
    def __init__(self, rig: "Rig", port: int = WS_PORT):
        self.rig = rig
        self.port = port
        self.sock: Optional[socket.socket] = None
        self.thread: Optional[threading.Thread] = None
        self.running = False

    def start(self) -> int:
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            srv.bind(("0.0.0.0", self.port))
        except OSError:
            # порт занят (остался прошлый риг) — берём любой свободный
            srv.bind(("0.0.0.0", 0))
        srv.listen(16)
        srv.settimeout(0.5)
        self.sock = srv
        self.ctx = ssl_ctx(True)
        self.running = True
        self.thread = threading.Thread(target=self._accept_loop, daemon=True)
        self.thread.start()
        return srv.getsockname()[1]

    def _accept_loop(self) -> None:
        while self.running:
            try:
                raw, addr = self.sock.accept()  # type: ignore[union-attr]
            except socket.timeout:
                continue
            except OSError:
                break
            threading.Thread(target=self._handle, args=(raw, addr),
                             daemon=True).start()

    def _handle(self, raw: socket.socket, addr: Any) -> None:
        self.rig.stats_data["ws_connections"] += 1
        try:
            tls = self.ctx.wrap_socket(raw, server_side=True)
        except Exception as exc:
            self.rig.note("tls_error", str(exc))
            return
        try:
            head = ws.read_request_head(tls)
            conn = ws.accept(tls, head)
        except Exception as exc:
            self.rig.note("handshake_error", str(exc))
            try:
                tls.close()
            except OSError:
                pass
            return
        self.rig.connections.append(GameConn(conn, len(self.rig.connections) + 1,
                                             self.rig))
        self.rig.connections[-1].run()

    def stop(self) -> None:
        self.running = False
        try:
            if self.sock:
                self.sock.close()
        except OSError:
            pass


# --------------------------------------------------------------------------
# общий риг
# --------------------------------------------------------------------------

class Rig:
    def __init__(self, http_port: int = 0, ws_port: int = WS_PORT):
        ensure_cert()
        self.http = HTTPSRigServer(("0.0.0.0", http_port), Handler)
        self.http.rig = self  # type: ignore[attr-defined]
        ctx = ssl_ctx(True)
        self.http.socket = ctx.wrap_socket(self.http.socket, server_side=True)
        self.http_port = self.http.socket.getsockname()[1]
        self.game = GameServer(self, ws_port)
        self.ws_port = self.game.start()
        self.connections: List[GameConn] = []
        self.log: List[Dict[str, Any]] = []
        self.stats_data: Dict[str, Any] = {}
        self.reset_stats()
        self._thread: Optional[threading.Thread] = None

    def reset_stats(self) -> None:
        self.connections = []
        self.stats_data = {
            "ws_connections": 0, "joins": 0, "welcomes_sent": 0,
            "entered_sent": 0, "batches_sent": 0, "packets_sent": 0,
            "kills_sent": 0, "pongs_sent": 0, "status_frames": 0,
            "last_join": None,
        }
        self.log = []

    def note(self, kind: str, detail: str = "") -> None:
        if len(self.log) < 400:
            self.log.append({"t": round(time.monotonic() % 10000, 3),
                             "kind": kind, "detail": detail})

    def stats(self) -> Dict[str, Any]:
        out = dict(self.stats_data)
        out["log"] = self.log[-30:]
        out["connections"] = len(self.connections)
        return out

    def start(self) -> "Rig":
        self._thread = threading.Thread(target=self.http.serve_forever,
                                        kwargs={"poll_interval": 0.2},
                                        daemon=True)
        self._thread.start()
        return self

    def url(self, binary_type: str = "arraybuffer") -> str:
        return ("https://starblast.io:%d/?bt=%s"
                % (self.http_port, binary_type))

    def stop(self) -> None:
        self.game.stop()
        self.http.shutdown()
        self.http.server_close()


def main() -> None:
    rig = Rig().start()
    print(json.dumps({"http_port": rig.http_port, "ws_port": rig.ws_port,
                      "url": rig.url()}), flush=True)
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        rig.stop()


if __name__ == "__main__":
    main()

"""Live capture of a real Starblast.io game, for protocol verification.

The userscript records *your* game from inside the page.  This module does the
independent thing: it connects to a public game server as a spectator, with a
plain Python WebSocket client, and stores exactly the bytes the server sends.
Comparing a live capture with a browser recording is the strongest possible
check that the userscript's format and packet handling match reality.

    python -m sbrec live --mode survival --seconds 60 -o real.sbrec
    python -m sbrec analyze real.sbrec --html real.html

Requires outbound internet access to starblast.io (the sandbox used for
development has none, so this path is exercised against a local mock server in
the test-suite instead).
"""

from __future__ import annotations

import json
import time
from typing import Any, Dict, List, Optional
from urllib.error import URLError
from urllib.request import Request, urlopen

from . import protocol as P
from . import ws
from .recording import DIR_IN, DIR_OUT, Recording, RecordingWriter

SIMSTATUS = "https://starblast.io/simstatus.json"
SPECTATOR_NAME = "sbrec spectator"


def fetch_simstatus(timeout: float = 12.0) -> List[Dict[str, Any]]:
    req = Request(SIMSTATUS, headers={
        "User-Agent": "Mozilla/5.0 (sbrec)",
        "Origin": "https://starblast.io",
        "Accept": "application/json",
    })
    with urlopen(req, timeout=timeout) as resp:      # noqa: S310 (intentional)
        return json.loads(resp.read().decode("utf-8", "replace"))


def build_ws_url(address: str) -> str:
    ip, _, port = address.partition(":")
    host = ip.replace(".", "-")
    return "wss://%s.starblast.io:%s/" % (host, port or "443")


def find_game(simstatus: List[Dict[str, Any]], mode: Optional[str] = None,
              game_id: Optional[int] = None,
              prefer_region: Optional[str] = None) -> Dict[str, Any]:
    best = None
    for server in simstatus:
        systems = server.get("systems") or []
        if not systems:
            continue
        if prefer_region and prefer_region.lower() not in \
                str(server.get("location", "")).lower():
            continue
        for sysinfo in systems:
            if game_id is not None and sysinfo.get("id") != game_id:
                continue
            if game_id is None and mode and sysinfo.get("mode") != mode:
                continue
            players = int(sysinfo.get("players", 0) or 0)
            maxp = int(sysinfo.get("max", 0) or 0)
            crowd = players / maxp if maxp else 0.0
            score = (crowd, players)
            cand = {
                "ws_url": build_ws_url(str(server.get("address", ""))),
                "address": server.get("address"),
                "location": server.get("location"),
                "game_id": sysinfo.get("id"),
                "mode": sysinfo.get("mode"),
                "name": sysinfo.get("name"),
                "players": players,
                "max": maxp,
                "modding": bool(server.get("modding")),
                "score": score,
            }
            if best is None or score > best["score"]:
                best = cand
    if best is None:
        raise RuntimeError("подходящая игра не найдена (mode=%s, id=%s)"
                           % (mode, game_id))
    return best


class LiveCapture:
    def __init__(self, mode: Optional[str] = None,
                 game_id: Optional[int] = None,
                 spectate: bool = True,
                 follow: Optional[str] = None,
                 region: Optional[str] = None):
        self.mode = mode
        self.game_id = game_id
        self.spectate = spectate
        self.follow = follow
        self.region = region
        self.conn: Optional[ws.WSConn] = None
        self.frames = 0
        self.bytes = 0
        self.events: List[Dict[str, Any]] = []
        self.player_id: Optional[int] = None
        self.follow_id: Optional[int] = None
        self.names: Dict[int, str] = {}
        self._last_ping = 0.0

    # ---- bookkeeping -----------------------------------------------------
    def _note(self, ev: Dict[str, Any]) -> None:
        self.events.append(ev)

    def _inspect(self, payload: bytes) -> None:
        """Live-decode just enough to label the capture (not a full replay)."""
        for pk in P.decode_binary(payload):
            f = pk.fields
            if pk.type == 150:
                killer, victim = f.get("killer_id"), f.get("victim_id")
                self._note({"t": self.rel_ms(), "kind": "kill",
                            "killer": killer, "victim": victim})
            elif pk.type == 222:
                self._note({"t": self.rel_ms(), "kind": "alien_kill",
                            "score": f.get("score")})
            elif pk.type == 155:
                self._note({"t": self.rel_ms(), "kind": "module_destroyed"})
            elif pk.type == 0 and f.get("ship_id") == self.follow_id:
                pass

    def rel_ms(self) -> int:
        return int((time.monotonic() - self.started) * 1000)

    # ---- main ------------------------------------------------------------
    def connect(self) -> Dict[str, Any]:
        info = find_game(fetch_simstatus(), self.mode, self.game_id,
                         self.region)
        self.info = info
        self.conn = ws.connect(info["ws_url"], timeout=15.0)
        join = {"name": P.MSG_CREATE_OBJECT,
                "data": {"mode": info.get("mode"),
                         "spectate": bool(self.spectate),
                         "player_name": SPECTATOR_NAME,
                         "hue": 200,
                         "preferred": info.get("game_id")}}
        self.conn.send_text(json.dumps(join, separators=(",", ":")))
        return info

    def run(self, seconds: float = 60.0, out: str = "live.sbrec",
            auto_clips: bool = False, quiet: bool = False) -> str:
        info = self.connect()
        if not quiet:
            print("сервер: %s (%s) игра #%s режим %s, игроков %s/%s" %
                  (info["address"], info["location"], info["game_id"],
                   info["mode"], info["players"], info["max"]))
        meta = {
            "name": "live_%s_%s" % (info["mode"], info["game_id"]),
            "mode": info["mode"], "server": info["address"],
            "location": info["location"], "game_id": info["game_id"],
            "spectator": self.spectate,
            "recorded_by": "sbrec.live",
            "client": "python",
        }
        writer = RecordingWriter(out, meta)
        self.started = time.monotonic()
        entered_sent = False
        stop_at = self.started + seconds
        while time.monotonic() < stop_at and not self.conn.closed:
            for kind, payload in self.conn.messages(timeout=0.5):
                rel = self.rel_ms()
                writer.add(rel, DIR_IN, payload)
                self.frames += 1
                self.bytes += len(payload)
                if kind == "binary":
                    self._inspect(payload)
                else:
                    self._handle_text(payload, writer, rel)
                    if not entered_sent:
                        pass
                if not quiet and self.frames % 200 == 0:
                    print("  %6.1fs  кадров %d  %.0f KB" %
                          (rel / 1000.0, self.frames, self.bytes / 1024.0))
            now = time.monotonic()
            if now - self._last_ping > 5.0:
                self._last_ping = now
                try:
                    self.conn.send_text("ping")
                    writer.add(self.rel_ms(), DIR_OUT, "ping")
                except Exception:
                    break
            if not entered_sent and getattr(self, "_welcomed", False):
                entered_sent = True
        try:
            self.conn.send_close()
        except Exception:
            pass
        path = writer.close({"game": info})
        if not quiet:
            print("готово: %s (%.1f с, %d кадров, %.0f KB)" %
                  (path, (time.monotonic() - self.started), self.frames,
                   self.bytes / 1024.0))
        if auto_clips:
            self._auto_clips(path, quiet)
        return path

    def _handle_text(self, payload: bytes, writer: RecordingWriter,
                     rel: int) -> None:
        text = payload.decode("utf-8", "replace")
        info = P.decode_text(text)
        if info.get("kind") != "control":
            return
        name = info.get("name")
        if name == "welcome":
            self._welcomed = True
            enter = {"name": "enter", "data": {"spectate": bool(self.spectate)}}
            self.conn.send_text(json.dumps(enter, separators=(",", ":")))
            writer.add(self.rel_ms(), DIR_OUT, json.dumps(enter,
                                                         separators=(",", ":")))
            self._note({"t": rel, "kind": "welcome"})
        elif name == "entered":
            data = info.get("data") or {}
            if isinstance(data, dict):
                self.player_id = data.get("shipid")
        elif name == "player_name":
            data = info.get("data") or {}
            if isinstance(data, dict):
                self.names[int(data.get("id", -1))] = str(
                    data.get("player_name", ""))
                if self.follow and self.follow.lower() in \
                        str(data.get("player_name", "")).lower():
                    self.follow_id = int(data.get("id", -1))
                    self._note({"t": rel, "kind": "follow_found",
                                "ship_id": self.follow_id})

    def _auto_clips(self, path: str, quiet: bool) -> None:
        from . import clips as C
        from . import moments as M
        from .state import analyze
        rec = Recording.load(path) if hasattr(Recording, "load") else None
        from .recording import load as load_rec
        rec = load_rec(path)
        an = analyze(rec)
        mts = M.detect(an)
        specs = C.from_moment_ranges(M.merge_ranges(mts, 1500, 10))
        base = path.rsplit(".", 1)[0]
        for i, (name, clip) in enumerate(C.cut_many(rec, specs,
                                                    playable=True)):
            out = "%s_clip%02d.sbrec" % (base, i + 1)
            clip.save(out)
            if not quiet:
                print("клип: %s (%s)" % (out, name))

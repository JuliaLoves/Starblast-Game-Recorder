"""Headless replay of a recorded game stream.

This is a Python re-implementation of what the *real client* does with the
socket: it walks the frames in order, decodes every packet, and maintains the
same state the browser maintains (ships, scoreboard, lasers, aliens, chat...).

Two uses:

1. ``analyze(rec)`` -- answers "what actually happened in this recording":
   ships, kills, level-ups, score curve, packet mix, plus a diagnostics block
   that tells you whether the file is *playable* (past the first join, has a
   bootstrap, ticks are sane, no gaps).
2. ``WorldState`` is the reference model the JS replayer is checked against
   (see :mod:`sbrec.playback`).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Tuple

from . import protocol as P
from .recording import DIR_IN, DIR_INP, DIR_OUT, Frame, Recording

EVENT_KINDS = (
    "welcome", "entered", "kill", "death", "alien_kill", "crystal",
    "level_up", "respawn", "chat_in", "chat_out", "wave", "survival_start",
    "module_destroyed", "low_shield", "station_hit", "mark", "error",
    "player_count", "session",
)


@dataclass
class Event:
    t: int                      # ms
    kind: str
    data: Dict[str, Any] = field(default_factory=dict)

    def as_dict(self) -> Dict[str, Any]:
        return {"t": self.t, "kind": self.kind, **self.data}


@dataclass
class ShipState:
    id: int
    name: str = ""
    ship_type: int = 0
    x: float = 0.0
    y: float = 0.0
    vx: float = 0.0
    vy: float = 0.0
    score: int = 0
    shield: int = 0
    generator: int = 0
    crystals: int = 0
    alive: bool = True
    lives: int = 0
    rank: int = 100
    level: int = 1
    kills: int = 0
    deaths: int = 0
    damage_dealt: int = 0
    damage_taken: int = 0
    first_t: int = 0
    last_t: int = 0
    packets: int = 0
    last_tick: int = 0
    ship_changes: int = 0
    score_max: int = 0
    max_level: int = 1

    def label(self) -> str:
        return self.name or P.ship_name(self.ship_type)


@dataclass
class Diagnostics:
    frames: int = 0
    binary_frames: int = 0
    text_frames: int = 0
    input_frames: int = 0
    packets: int = 0
    unknown_types: Dict[int, int] = field(default_factory=dict)
    truncated: int = 0
    tick_backwards: int = 0
    tick_resets: int = 0
    gaps: List[Tuple[int, int]] = field(default_factory=list)   # (t_start, ms)
    has_welcome: bool = False
    has_entered: bool = False
    bootstrapped: bool = False
    first_in_t: Optional[int] = None
    last_in_t: Optional[int] = None
    estimated_tick_rate: float = 0.0
    missing_bootstrap_frames: int = 0

    def as_dict(self) -> Dict[str, Any]:
        d = dict(self.__dict__)
        d["unknown_types"] = {P.PACKET_NAMES.get(k, "type_%d" % k): v
                              for k, v in self.unknown_types.items()}
        d["gaps"] = [{"at_ms": a, "ms": b} for a, b in self.gaps]
        return d


class WorldState:
    """Consumes frames one at a time, mirroring the browser client."""

    def __init__(self) -> None:
        self.ships: Dict[int, ShipState] = {}
        self.local_id: Optional[int] = None
        self.events: List[Event] = []
        self.diag = Diagnostics()
        self.tick_rate = float(P.TICK_RATE)
        self.last_major_tick: Optional[int] = None
        self.server_tick: Optional[int] = None
        self.t: int = 0
        self.mode: Dict[str, Any] = {}
        self.world_size: Optional[int] = None
        self.chat: List[Dict[str, Any]] = []
        self.lasers: Dict[int, Dict[str, Any]] = {}
        self.alien_kills = 0
        self.packet_hist: Dict[str, int] = {}
        self.scoreboard: List[Dict[str, Any]] = []
        self.wave = 0
        self.survival = False
        self.tick_samples: List[Tuple[int, int]] = []   # (t_ms, server_tick)
        self._last_in_t: Optional[int] = None
        self._prev_alive: Dict[int, bool] = {}
        self._prev_level: Dict[int, int] = {}
        self._prev_lives: Dict[int, int] = {}
        self._prev_shield: Dict[int, int] = {}
        self._seen_join = False
        self.marks: List[Dict[str, Any]] = []
        self.input_events = 0

    # ------------------------------------------------------------------
    def feed(self, frame: Frame) -> None:
        self.t = frame.t
        d = self.diag
        d.frames += 1
        if frame.d == DIR_INP:
            d.input_frames += 1
            self.input_events += 1
            if frame.extra.get("event") == "mark":
                label = str((frame.data or {}).get("label", ""))
                self.marks.append({"t": frame.t, "label": label})
                self.events.append(Event(frame.t, "mark", {"label": label}))
            return
        if frame.d == DIR_IN:
            d.binary_frames += 1 if frame.k == "bin" else 0
            d.text_frames += 1 if frame.k == "txt" else 0
            if d.first_in_t is None:
                d.first_in_t = frame.t
            if self._last_in_t is not None and frame.t - self._last_in_t > 1000:
                d.gaps.append((self._last_in_t, frame.t - self._last_in_t))
            self._last_in_t = frame.t
            d.last_in_t = frame.t
        if frame.k == "bin":
            for pk in P.decode_binary(frame.bytes()):
                self._packet(pk, frame.t)
        elif frame.k == "txt":
            self._text(str(frame.data), frame.t, frame.d)
        else:
            self.input_events += 1

    # ------------------------------------------------------------------
    def _ship(self, sid: int, t: int) -> ShipState:
        s = self.ships.get(sid)
        if s is None:
            s = ShipState(sid, first_t=t, last_t=t)
            self.ships[sid] = s
            self._prev_alive[sid] = True
        s.last_t = t
        return s

    def _text(self, text: str, t: int, direction: str) -> None:
        info = P.decode_text(text)
        kind = info.get("kind")
        if kind == "ping":
            return
        if kind == "status":
            if direction == DIR_OUT:
                self.input_events += 1
            return
        if kind != "control":
            return
        name = info.get("name")
        data = info.get("data")
        if name == "welcome":
            self.diag.has_welcome = True
            if isinstance(data, dict):
                self.mode = data.get("mode") if isinstance(data.get("mode"),
                                                            dict) else {
                    "id": data.get("mode")}
                self.world_size = data.get("size")
                self.events.append(Event(t, "welcome", {
                    "mode": (self.mode or {}).get("id"),
                    "size": data.get("size"),
                    "seed": data.get("seed"),
                    "version": data.get("version"),
                }))
        elif name == "entered":
            self.diag.has_entered = True
            if isinstance(data, dict) and "shipid" in data:
                self.local_id = int(data["shipid"])
                self._ship(self.local_id, t)
            self.events.append(Event(t, "entered",
                                     {"ship_id": self.local_id}))
        elif name == "player_name":
            if isinstance(data, dict) and "id" in data:
                sid = int(data["id"])
                s = self._ship(sid, t)
                s.name = str(data.get("player_name") or s.name)
        elif name in ("say",):
            self.chat.append({"t": t, "dir": direction, "text": str(data)})
            self.events.append(Event(t, "chat_out" if direction == DIR_OUT
                                     else "chat_in", {"text": str(data)}))
        elif name == "cannot_join":
            self.events.append(Event(t, "error", {"what": "cannot_join"}))
        elif name == "error":
            self.events.append(Event(t, "error", {"what": "server_error",
                                                  "data": data}))

    # ------------------------------------------------------------------
    def _packet(self, pk: P.Packet, t: int) -> None:
        self.packet_hist[pk.name] = self.packet_hist.get(pk.name, 0) + 1
        self.diag.packets += 1
        if pk.name.startswith("unknown_"):
            self.diag.unknown_types[pk.type] = \
                self.diag.unknown_types.get(pk.type, 0) + 1
            return
        if not pk.ok:
            self.diag.truncated += 1
        f = pk.fields
        if pk.type == 0:
            self._ship_status(f, t)
        elif pk.type == 150:
            self._kill(f, t)
        elif pk.type == 200 or pk.type == 201:
            self._scoreboard(f, t, pk.type == 201)
        elif pk.type == 100:
            for l in f.get("lasers", []):
                self.lasers[l["id"]] = l
            if len(f.get("lasers", [])) >= 3:
                self.events.append(Event(t, "crystal", {}))  # not a highlight
        elif pk.type in (101, 103):
            self.lasers.pop(f.get("laser_id"), None)
            if pk.type == 101:
                sid = f.get("ship_id")
                if sid is not None:
                    s = self._ship(sid, t)
                    s.damage_taken += 1
        elif pk.type == 110:
            sid = f.get("ship_id")
            if sid is not None:
                s = self._ship(sid, t)
                s.score = max(s.score, int(f.get("score", 0)))
            self.events.append(Event(t, "crystal", {
                "ship_id": sid, "bonus": f.get("bonus"),
                "score": f.get("score")}))
        elif pk.type == 141:
            self.events.append(Event(t, "crystal", {"crystals": f.get("crystals")}))
        elif pk.type == 147:
            self.events.append(Event(t, "crystal", {"gems": f.get("gems"),
                                                    "ship_id": f.get("ship_id")}))
        elif pk.type == 222:
            self.alien_kills += 1
            self.events.append(Event(t, "alien_kill", {
                "alien_id": f.get("alien_id"), "killer_id": f.get("killer_id"),
                "score": f.get("score")}))
        elif pk.type == 240:
            self.chat.append({"t": t, "sender": f.get("sender_id"),
                              "text": f.get("text")})
            self.events.append(Event(t, "chat_in", {
                "sender_id": f.get("sender_id"), "text": f.get("text")}))
        elif pk.type == 206 and "wave" in f:
            if f["wave"] != self.wave:
                self.wave = int(f["wave"])
                self.events.append(Event(t, "wave", {"wave": self.wave}))
        elif pk.type == 71:
            self.survival = True
            self.events.append(Event(t, "survival_start",
                                     {"tick": f.get("survival_start")}))
        elif pk.type == 155:
            self.events.append(Event(t, "module_destroyed", {
                "station": f.get("station_index"),
                "module": f.get("module_index")}))
        elif pk.type == 130:
            self.events.append(Event(t, "station_hit", {
                "station": f.get("station_index"),
                "module": f.get("module_index")}))
        elif pk.type == 250:
            self.events.append(Event(t, "player_count", {
                "system": f.get("system_players"),
                "total": f.get("total_players")}))

    def _ship_status(self, f: Dict[str, Any], t: int) -> None:
        sid = int(f["ship_id"])
        s = self._ship(sid, t)
        s.packets += 1
        if not s.ship_type or s.ship_type != f["ship_type"]:
            if s.ship_type and s.first_t != t:
                s.ship_changes += 1
            s.ship_type = int(f["ship_type"])
        s.x, s.y = f["x"], f["y"]
        s.vx, s.vy = f["vx"], f["vy"]
        s.shield = int(f["shield"])
        s.generator = int(f["generator"])
        s.crystals = int(f["crystals"])
        s.rank = int(f["rank"])
        s.lives = int(f["lives"])
        prev_alive = self._prev_alive.get(sid, False)
        s.alive = bool(f["alive"])
        if s.score != int(f["score"]):
            s.score = int(f["score"])
        s.score_max = max(s.score_max, s.score)

        tick = int(f["server_tick"])
        if self.last_major_tick is not None:
            if tick < self.last_major_tick:
                if self.last_major_tick - tick > 600:
                    self.diag.tick_resets += 1
                else:
                    self.diag.tick_backwards += 1
        self.last_major_tick = tick
        self.server_tick = tick
        s.last_tick = int(f["last_tick"])
        if len(self.tick_samples) < 4000:
            self.tick_samples.append((t, tick))

        # level from the type-0 packet is only "spent levels"; the scoreboard
        # gives the authoritative level, so only fall back here.
        spent = int(f.get("levels_spent", 0))
        if spent and s.level < 2 and spent > 0:
            pass  # handled by scoreboard

        if prev_alive is False and s.alive:
            self.events.append(Event(t, "respawn", {"ship_id": sid}))
        self._prev_alive[sid] = s.alive

        prev_shield = self._prev_shield.get(sid, s.shield)
        if prev_shield >= 40 and s.shield <= 15 and s.alive:
            self.events.append(Event(t, "low_shield", {
                "ship_id": sid, "shield": s.shield}))
        self._prev_shield[sid] = s.shield

        prev_lives = self._prev_lives.get(sid, s.lives)
        if s.lives > prev_lives and prev_lives:
            self.events.append(Event(t, "respawn", {"ship_id": sid,
                                                    "lives": s.lives}))
        self._prev_lives[sid] = s.lives

    def _kill(self, f: Dict[str, Any], t: int) -> None:
        victim = int(f.get("victim_id", 0))
        killer = int(f.get("killer_id", 0))
        vs = self._ship(victim, t)
        vs.deaths += 1
        vs.alive = False
        self._prev_alive[victim] = False
        if killer:
            ks = self._ship(killer, t)
            ks.kills += 1
            if f.get("killer_score"):
                ks.score = max(ks.score, int(f["killer_score"]))
        self.events.append(Event(t, "kill", {
            "victim": victim, "killer": killer,
            "victim_name": vs.label(), "killer_name": ks.label() if killer else "",
            "bonus": f.get("bonus_points"), "revenge": f.get("revenge", False),
            "victim_ship": vs.ship_type,
            "victim_score": vs.score,
            "killer_score": f.get("killer_score"),
        }))
        if self.local_id is not None:
            if killer == self.local_id:
                self.events.append(Event(t, "kill", {"local": "killer",
                                                     "victim": victim}))
            elif victim == self.local_id:
                self.events.append(Event(t, "death", {"killer": killer}))

    def _scoreboard(self, f: Dict[str, Any], t: int, survival: bool) -> None:
        self.scoreboard = f.get("ships", [])
        if survival:
            self.survival = True
        for row in self.scoreboard:
            sid = int(row["ship_id"])
            s = self._ship(sid, t)
            lvl = int(row.get("level", 1))
            if lvl > s.level:
                s.level = lvl
                s.max_level = max(s.max_level, lvl)
                self.events.append(Event(t, "level_up", {
                    "ship_id": sid, "level": lvl,
                    "ship": P.ship_name(int(row.get("ship_model", 1)))}))
            s.score_max = max(s.score_max, int(row.get("score", 0)))
            if row.get("alive") is False:
                s.alive = False

    # ------------------------------------------------------------------
    def finish(self) -> None:
        d = self.diag
        d.bootstrapped = d.has_welcome or d.has_entered
        # empirical tick rate from (Δms, Δtick) pairs
        pts = [(t, tk) for t, tk in self.tick_samples if tk]
        if len(pts) >= 3:
            t0, k0 = pts[0]
            t1, k1 = pts[-1]
            dk = k1 - k0
            dt = (t1 - t0) / 1000.0
            if dk > 0 and dt > 0:
                d.estimated_tick_rate = round(dk / dt, 2)
        if d.first_in_t is not None and not d.has_welcome:
            d.missing_bootstrap_frames = 1


# --------------------------------------------------------------------------
# analysis entry point
# --------------------------------------------------------------------------

@dataclass
class Analysis:
    rec: Recording
    world: WorldState
    series: Dict[str, Any] = field(default_factory=dict)

    # convenience ---------------------------------------------------------
    @property
    def events(self) -> List[Event]:
        return self.world.events

    @property
    def sounds_playable(self) -> bool:
        w = self.world
        if not w.diag.has_welcome:
            return False
        if w.diag.first_in_t is None or w.diag.first_in_t > 2500:
            return False
        hard = [g for g in w.diag.gaps if g[1] > 3000]
        return not hard

    def as_dict(self) -> Dict[str, Any]:
        w = self.world
        ships = []
        for s in sorted(w.ships.values(), key=lambda s: -s.score):
            ships.append({
                "id": s.id, "name": s.label(), "ship": P.ship_name(s.ship_type),
                "tier": P.ship_tier(s.ship_type),
                "score": s.score, "kills": s.kills, "deaths": s.deaths,
                "level": s.level, "alive": s.alive,
                "first_s": round(s.first_t / 1000.0, 2),
                "last_s": round(s.last_t / 1000.0, 2),
                "packets": s.packets,
                "local": s.id == w.local_id,
            })
        return {
            "name": self.rec.name(),
            "duration_s": round(self.rec.duration, 2),
            "mode": (w.mode or {}).get("id"),
            "local_player": w.local_id,
            "ships": ships,
            "chat": w.chat[:200],
            "events": [e.as_dict() for e in w.events],
            "diagnostics": w.diag.as_dict(),
            "packet_histogram": dict(sorted(w.packet_hist.items(),
                                            key=lambda kv: -kv[1])),
            "playable": self.sounds_playable,
            "world": {
                "size": w.world_size,
                "wave": w.wave,
                "survival": w.survival,
                "alien_kills": w.alien_kills,
            },
        }


def analyze(rec: Recording, with_series: bool = True) -> Analysis:
    w = WorldState()
    for frame in rec.frames:
        w.feed(frame)
    w.finish()
    an = Analysis(rec, w)
    if with_series:
        an.series = build_series(rec, w)
    return an


def build_series(rec: Recording, w: WorldState, bucket_ms: int = 1000
                 ) -> Dict[str, Any]:
    """Per-second time series for charts."""
    dur = max(rec.duration_ms, 1)
    n = min(int(dur // bucket_ms) + 1, 3600)
    packets = [0] * n
    bytes_per = [0] * n
    for f in rec.frames:
        i = min(n - 1, f.t // bucket_ms)
        if f.d == DIR_IN:
            packets[i] += 1
            bytes_per[i] += len(f.bytes())
    local = w.ships.get(w.local_id) if w.local_id is not None else None
    ship_tracks: Dict[int, List[List[float]]] = {}
    for s in w.ships.values():
        idx = min(n - 1, s.first_t // bucket_ms)
        ship_tracks.setdefault(s.id, []).append([idx, s.score])
    kills = [0] * n
    deaths = [0] * n
    damage = [0] * n
    for e in w.events:
        i = min(n - 1, e.t // bucket_ms)
        if e.kind == "kill":
            kills[i] += 1
        elif e.kind == "death":
            deaths[i] += 1
        elif e.kind in ("low_shield",):
            damage[i] += 1
    score_curve: List[int] = []
    if local is not None:
        # reconstruct local score over time from its own status packets
        running = 0
        samples: Dict[int, int] = {}
        for f in rec.frames:
            if f.d != DIR_IN or f.k != "bin":
                continue
            for pk in P.decode_binary(f.bytes()):
                if pk.type == 0 and pk.fields.get("ship_id") == local.id:
                    running = max(running, int(pk.fields.get("score", 0)))
                    samples[min(n - 1, f.t // bucket_ms)] = running
        score_curve = [samples.get(i, 0) for i in range(n)]
    return {
        "bucket_ms": bucket_ms,
        "buckets": n,
        "packets": packets,
        "bytes": bytes_per,
        "kills": kills,
        "deaths": deaths,
        "damage_hits": damage,
        "local_score": score_curve,
        "ships": [{"id": s.id, "name": s.label(), "score": s.score,
                   "track": ship_tracks.get(s.id, [])}
                  for s in w.ships.values()],
        "events": [{"t": e.t, "kind": e.kind} for e in w.events
                   if e.kind in ("kill", "death", "level_up", "alien_kill",
                                 "wave", "survival_start", "module_destroyed",
                                 "mark")],
    }

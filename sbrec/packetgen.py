"""Synthetic game traffic generator.

Produces a realistic recording (join -> welcome -> entered -> 20 Hz status
stream with batching -> kills/level-ups/chat -> teardown) without touching the
network.  Used for:

* the unit tests of the decoder / analyzer / highlight detector,
* ``python -m sbrec demo`` -- a demo file you can immediately feed to the
  report/moments/clip tools,
* smoke-testing Recorder.js playback in a browser: the generated file is a
  perfectly valid recording, so if replay breaks, the userscript is at fault.
"""

from __future__ import annotations

import json
import math
import random
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

from . import protocol as P
from .recording import DIR_IN, DIR_OUT, Frame, Recording

NAMES = ["Julia1233", "void_walker", "Nebula", "kAos", "SlyFox", "m0rph"]


@dataclass
class Bot:
    id: int
    name: str
    ship_type: int
    hue: int
    x: float = 0.0
    y: float = 0.0
    angle: float = 0.0
    orbit: float = 300.0
    phase: float = 0.0
    speed: float = 0.35
    score: int = 0
    level: int = 1
    shield: int = 100
    crystals: int = 0
    alive: bool = True
    lives: int = 3
    kills: int = 0
    deaths: int = 0

    def step(self, dt: float) -> None:
        self.phase += self.speed * dt
        self.orbit += math.sin(self.phase * 0.7) * 4 * dt
        self.x = 2000 + self.orbit * math.cos(self.phase)
        self.y = 2000 + self.orbit * 0.8 * math.sin(self.phase)
        self.angle = (math.degrees(self.phase) + 90) % 360


def _welcome(mode: str = "team", size: int = 24000, seed: int = 12345) -> str:
    return json.dumps({
        "name": "welcome",
        "data": {"version": 148, "mode": {"id": mode, "team": True},
                 "seed": seed, "size": size},
    }, separators=(",", ":"))


def _entered(ship_id: int) -> str:
    return json.dumps({"name": "entered", "data": {"shipid": ship_id}},
                      separators=(",", ":"))


def _player_name(ship_id: int, name: str) -> str:
    return json.dumps({"name": "player_name",
                       "data": {"id": ship_id, "player_name": name}},
                      separators=(",", ":"))


def _say(text: str) -> str:
    return json.dumps({"name": "say", "data": text}, separators=(",", ":"))


def make_demo(duration_s: float = 90.0, seed: int = 7,
              fps: float = 20.0, mode: str = "team",
              with_input: bool = True) -> Recording:
    """Build a playable synthetic match of ``duration_s`` seconds."""
    rnd = random.Random(seed)
    bots: List[Bot] = [
        Bot(1, NAMES[0], 4, 120, phase=0.0, speed=0.30),
        Bot(2, NAMES[1], 11, 10, phase=2.1, speed=0.42),
        Bot(3, NAMES[2], 16, 200, phase=4.0, speed=0.25),
        Bot(4, NAMES[3], 24, 60, phase=5.2, speed=0.5),
    ]
    frames: List[Frame] = []
    tick = 1000

    def add(ms: int, direction: str, payload: bytes | str,
            extra: Optional[Dict[str, Any]] = None) -> None:
        if isinstance(payload, str):
            frames.append(Frame(int(ms), direction, "txt", payload, extra or {}))
        else:
            frames.append(Frame(int(ms), direction, "bin", payload, extra or {}))

    # ---- handshake -------------------------------------------------------
    add(0, DIR_IN, _welcome(mode))
    join = json.dumps({"name": "ojct:4",
                       "data": {"mode": mode, "spectate": False,
                                "player_name": NAMES[0], "preferred": 0}},
                      separators=(",", ":"))
    add(30, DIR_OUT, join)
    add(60, DIR_IN, _entered(1))
    for b in bots[1:]:
        add(70, DIR_IN, _player_name(b.id, b.name))

    # ---- scheduled drama ------------------------------------------------
    dur_ms = int(duration_s * 1000)
    queue: List[Dict[str, Any]] = []

    def at(ms: int, kind: str, **kw: Any) -> None:
        if 0 < ms < dur_ms:
            queue.append({"t": int(ms), "kind": kind, **kw})

    t = 5000
    while t < dur_ms - 3000:
        at(t, "kill")
        if t + 1800 < dur_ms:          # occasional double kill
            at(t + 1800, "kill")
            if rnd.random() < 0.35 and t + 3400 < dur_ms:
                at(t + 3400, "kill")   # triple
        t += rnd.randint(6000, 11000)
    t = 7000
    while t < dur_ms - 3000:
        at(t, "level")
        t += rnd.randint(7000, 13000)
    at(int(dur_ms * 0.40), "chat")
    at(int(dur_ms * 0.62), "wave")
    at(int(dur_ms * 0.80), "module")
    at(int(dur_ms * 0.55), "respawn_all")
    queue.sort(key=lambda e: e["t"])
    qpos = 0

    status_out_ms = 0.0
    last_scoreboard = -999
    dt = 1.0 / fps
    shot_count = 0

    for step in range(int(duration_s * fps)):
        ms = int(step * dt * 1000)
        tick += 1
        for b in bots:
            b.step(dt)
            if b.alive:
                b.score += rnd.randint(0, 3)
                b.crystals = min(99, b.crystals + rnd.randint(0, 1))
                if b.crystals >= 10 and b.score > b.level * 120:
                    b.level = min(8, b.level + 1)
                    b.crystals = 0
                b.shield = max(20, min(140, b.shield + rnd.randint(-3, 2)))

        # one or two ships per frame, sometimes batched (like the real server)
        group = [bots[(step + i) % len(bots)] for i in range(2)]
        packets = [P.encode_ship_status(
            b.id, alive=b.alive, up=rnd.random() < 0.6, lives=b.lives,
            hue=b.hue, server_tick=tick, last_tick=tick - 1,
            angle=int(b.angle), ship_type=b.ship_type,
            x=b.x, y=b.y, vx=math.cos(b.phase) * 40,
            vy=math.sin(b.phase) * 40, rot=b.phase,
            angular_velocity=0.4, rank=idx + 1, shield=b.shield,
            generator=90, crystals=b.crystals, score=b.score,
            levels=b.level)
            for idx, b in enumerate(group)]
        add(ms, DIR_IN, P.encode_batch(packets) if len(packets) > 1
            else packets[0])

        # input status ~ 1/3 of the frames (the real client sends every input tick)
        if with_input and ms >= status_out_ms:
            status_out_ms = ms + 50
            ang = int(math.degrees(bots[0].phase)) % 360
            add(ms + 5, DIR_OUT,
                P.encode_status(ang, up=rnd.random() < 0.7, alive=True))
            if rnd.random() < 0.03:
                add(ms + 6, DIR_OUT, "ping")

        # scoreboard ~1 Hz
        if ms - last_scoreboard >= 1000:
            last_scoreboard = ms
            rows = []
            for b in sorted(bots, key=lambda b: -b.score):
                rows.append({
                    "ship_id": b.id, "nx": int(b.x / 128) % 100,
                    "ny": int(b.y / 128) % 100, "alive": b.alive,
                    "level": b.level, "score": b.score,
                    "ship_model": b.ship_type,
                })
            add(ms + 10, DIR_IN, P.encode_scoreboard(rows))

        # lasers for flavour
        if step % 7 == 0:
            shot_count += 1
            owner = rnd.choice(bots)
            add(ms + 2, DIR_IN, P.encode_laser_volley(
                owner.id, 0, tick,
                [{"x": owner.x, "y": owner.y, "vx": 200, "vy": 200,
                  "speed": 240, "id": shot_count % 65535,
                  "angle": owner.phase, "type": 1, "damage": 12}]))

        while qpos < len(queue) and queue[qpos]["t"] <= ms:
            ev = queue[qpos]
            qpos += 1
            kind = ev["kind"]
            if kind == "kill":
                victim = rnd.choice(bots[1:])
                killer = bots[0] if rnd.random() < 0.65 else rnd.choice(bots[1:])
                if killer is victim:
                    killer = bots[0]
                victim.alive = False
                victim.deaths += 1
                killer.kills += 1
                killer.score += rnd.randint(20, 90)
                add(ms + 3, DIR_IN, P.encode_kill(
                    victim.id, killer.id, bonus=rnd.randint(10, 80),
                    score=killer.score, revenge=rnd.random() < 0.2,
                    rank=rnd.randint(1, 30)))

                at(ms + 2200, "respawn", ship=victim.id)
            elif kind == "level":
                b = bots[0]
                b.level = min(8, b.level + 1)
                add(ms + 4, DIR_IN, P.encode_map_tile_bonus(
                    rnd.randint(-40, 40), rnd.randint(-40, 40), tick + 600,
                    b.id, 1, b.score))
            elif kind == "chat":
                b = rnd.choice(bots[1:])
                add(ms, DIR_IN, P.encode_chat(b.id, "gg %s" % NAMES[0]))
                add(ms + 200, DIR_OUT, _say("gl hf"))
            elif kind == "wave":
                import struct as _st
                add(ms, DIR_IN, _st.pack("<BBIIHH", 206, 3, tick, 40, 12, 0))
            elif kind == "module":
                import struct
                add(ms, DIR_IN, struct.pack("<BBBBff", 155, 1, 3, 0, 1200.0,
                                            900.0))
            elif kind == "respawn":
                for b in bots:
                    if b.id == ev.get("ship"):
                        b.alive = True
                        b.shield = 100
                        b.lives = max(0, b.lives - 1)

    add(dur_ms, DIR_OUT, json.dumps({"name": "end_transfer"},
                                    separators=(",", ":")))
    frames.sort(key=lambda f: f.t)
    meta = {
        "name": "demo_%s_%ds" % (mode, int(duration_s)),
        "mode": mode,
        "server": "synthetic",
        "client": "packetgen",
        "recorded_by": "sbrec.packetgen",
        "local_player": 1,
        "note": "синтетическая запись для тестов и демонстрации",
    }
    return Recording(meta, frames)


def to_v1_dict(rec: Recording) -> Dict[str, Any]:
    """Render a recording in the legacy 1.8.8 layout (tests the v1 loader)."""
    msgs: List[Dict[str, Any]] = []
    for f in rec.frames:
        if f.d == "inp":
            continue
        base = {"t": f.d, "r": f.t}
        if f.k == "bin":
            base["type"] = "buffer"
            base["value"] = list(f.data)          # type: ignore[arg-type]
        else:
            base["type"] = "string"
            base["value"] = str(f.data)
        msgs.append(base)
    return {
        "n": rec.name(), "m": msgs,
        "d": rec.duration_ms, "c": len(msgs), "v": 1,
    }

"""Starblast.io wire-protocol codec (server <-> client).

Everything here is derived from the *real* game traffic format:

* text frames  - JSON envelopes ``{"name": ..., "data": ...}``, plus the bare
  strings ``ping`` / ``pong`` and the raw *input status* number (a bitfield
  built from aim angle + control flags, sent as a plain string).
* binary frames - little-endian structs, first byte = packet type.
  Type 255 is a container that batches several packets into one frame.

The decoder is deliberately defensive: a truncated or unknown packet never
raises, it returns a Packet with ``ok=False`` and the raw bytes preserved, so a
recorder file can always be inspected even if the game protocol changes.

Reference offsets are the ones used by the real client (DataView, little
endian).  See docs/PROTOCOL.md for the full table.
"""

from __future__ import annotations

import struct
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Sequence, Union

# --------------------------------------------------------------------------
# constants
# --------------------------------------------------------------------------

TICK_RATE = 60  # the game simulates (and ships status) at 60 Hz

MSG_CREATE_OBJECT = "ojct:4"   # join request
MSG_SET_TYPE = "afhy!rru"      # buy weapon
MSG_UNKNOWN = "1gjk3"          # activate weapon
MSG_SELECT_SHIP = "UF10l"      # select ship in the ship tree

PACKET_NAMES: Dict[int, str] = {
    0: "ship_status",
    71: "survival_start",
    100: "laser_volley",
    101: "laser_hit_ship",
    102: "big_explosion",
    103: "laser_hit_terrain",
    110: "map_tile_bonus",
    111: "asteroid_status",
    112: "asteroid_explosion",
    120: "crystal_spawn",
    121: "crystal_eaten",
    130: "station_shield_hit",
    141: "crystal_bonus",
    147: "team_gem",
    150: "ship_killed",
    155: "station_module_destroyed",
    175: "weapons",
    180: "pods",
    181: "pod_hit",
    182: "pod_destroyed",
    183: "collectible_eaten",
    184: "collectible_spawn",
    185: "projectile_status",
    186: "projectile_hit",
    187: "projectile_gone",
    190: "damage_event",
    200: "scoreboard",
    201: "scoreboard_survival",
    205: "team_stations",
    206: "wave_or_radar_objects",
    207: "radar_ships",
    210: "map_respawn_schedule",
    220: "alien_status",
    221: "alien_laser_hit",
    222: "alien_killed",
    240: "chat",
    250: "player_count",
    255: "batch",
}

# Ship type codes -> display names.  Codes are stable; names cover the classic
# ship tree, unknown codes are rendered as "ship #N".
SHIP_NAMES: Dict[int, str] = {
    1: "Fly", 2: "Delta-Fighter", 3: "Trident", 4: "Pioneer", 5: "Vega",
    6: "Gemini", 7: "Orion",
    8: "Aetos", 9: "Defcom", 10: "Pulsar", 11: "FuryStar", 12: "Nautic",
    13: "Aries", 14: "Scout",
    15: "X-Warrior", 16: "Zenith", 17: "Raven", 18: "Disruptor",
    19: "Corsair", 20: "Bat-Defender", 21: "Vanguard",
    22: "Odyssey", 23: "Saber", 24: "Merlin", 25: "Rock-Tower",
    26: "Martha C", 27: "Bubble", 28: "Falson",
    29: "Howler", 30: "U-Sniper",
}


def ship_name(code: int) -> str:
    return SHIP_NAMES.get(code, "ship #%d" % code)


def ship_tier(code: int) -> int:
    """Best-effort tier (1..5) from the ship code."""
    if code <= 0:
        return 0
    return min(5, (code - 1) // 7 + 1)


# --------------------------------------------------------------------------
# data model
# --------------------------------------------------------------------------

@dataclass
class Packet:
    type: int
    name: str
    size: int
    fields: Dict[str, Any] = field(default_factory=dict)
    ok: bool = True
    error: str = ""
    raw: bytes = b""
    children: List["Packet"] = field(default_factory=list)

    # ---- convenience -----------------------------------------------------
    def get(self, key: str, default: Any = None) -> Any:
        return self.fields.get(key, default)

    def __repr__(self) -> str:  # pragma: no cover - debug helper
        return "<Packet %s(%d) %s%s>" % (
            self.name, self.type,
            "" if self.ok else "ERROR:" + self.error,
            self.fields if len(str(self.fields)) < 120 else "{...}",
        )


class _Reader:
    """Bounds-checked little-endian reader over a byte buffer."""

    __slots__ = ("b", "o", "n")

    def __init__(self, buf: bytes, offset: int = 0):
        self.b = buf
        self.o = offset
        self.n = len(buf)

    def left(self) -> int:
        return self.n - self.o

    def _need(self, k: int) -> None:
        if self.o + k > self.n:
            raise ValueError("truncated packet: need %d more bytes at %d/%d"
                             % (k, self.o, self.n))

    def u8(self) -> int:
        self._need(1)
        v = self.b[self.o]
        self.o += 1
        return v

    def i8(self) -> int:
        v = self.u8()
        return v - 256 if v > 127 else v

    def u16(self) -> int:
        self._need(2)
        (v,) = struct.unpack_from("<H", self.b, self.o)
        self.o += 2
        return v

    def u32(self) -> int:
        self._need(4)
        (v,) = struct.unpack_from("<I", self.b, self.o)
        self.o += 4
        return v

    def f32(self) -> float:
        self._need(4)
        (v,) = struct.unpack_from("<f", self.b, self.o)
        self.o += 4
        return v

    def take(self, k: int) -> bytes:
        self._need(k)
        v = self.b[self.o:self.o + k]
        self.o += k
        return v


# --------------------------------------------------------------------------
# input status ("sendStatus")
# --------------------------------------------------------------------------

STATUS_UP = 4096
STATUS_ALIVE = 8192
STATUS_GLIDE = 16384
STATUS_STRAFE_LEFT = 32768
STATUS_STRAFE_RIGHT = 65536
STATUS_RELEASE_CRYSTAL = 131072


def decode_status(text: str) -> Optional[Dict[str, Any]]:
    """Decode the plain-string input status the client sends every input tick."""
    try:
        v = int(text.strip())
    except (TypeError, ValueError):
        return None
    if v < 0 or v > 0x3FFFF:
        return None
    return {
        "angle": v & 0xFFF,
        "up": bool(v & STATUS_UP),
        "alive": bool(v & STATUS_ALIVE),
        "glide": bool(v & STATUS_GLIDE),
        "strafe_left": bool(v & STATUS_STRAFE_LEFT),
        "strafe_right": bool(v & STATUS_STRAFE_RIGHT),
        "release_crystal": bool(v & STATUS_RELEASE_CRYSTAL),
        "raw": v,
    }


def encode_status(angle: int, up: bool = False, alive: bool = True,
                  glide: bool = False, strafe_left: bool = False,
                  strafe_right: bool = False,
                  release_crystal: bool = False) -> str:
    """Inverse of :func:`decode_status` (used by the replay engine + tests)."""
    v = (int(round(angle)) + 360) % 360
    if up:
        v += STATUS_UP
    if alive:
        v += STATUS_ALIVE
    if glide:
        v += STATUS_GLIDE
    if strafe_left:
        v += STATUS_STRAFE_LEFT
    if strafe_right:
        v += STATUS_STRAFE_RIGHT
    if release_crystal:
        v += STATUS_RELEASE_CRYSTAL
    return str(v)


# --------------------------------------------------------------------------
# JSON control frames
# --------------------------------------------------------------------------

def decode_text(text: str) -> Dict[str, Any]:
    """Classify a text frame: control message / ping / input status / other."""
    t = text.strip()
    if t == "ping":
        return {"kind": "ping"}
    if t == "pong":
        return {"kind": "pong"}
    if t.startswith("{"):
        import json
        try:
            obj = json.loads(t)
        except ValueError:
            return {"kind": "text", "raw": text}
        if isinstance(obj, dict) and "name" in obj:
            return {"kind": "control", "name": str(obj.get("name")),
                    "data": obj.get("data"), "obj": obj}
        return {"kind": "json", "obj": obj}
    st = decode_status(t)
    if st is not None:
        st["kind"] = "status"
        return st
    return {"kind": "text", "raw": text}


# --------------------------------------------------------------------------
# binary packets
# --------------------------------------------------------------------------

def _flags_byte(v: int) -> Dict[str, Any]:
    return {
        "alive": bool(v & 1),
        "up": bool(v & 2),
        "lives": (v >> 2) & 7,
        "strafe_left": bool(v & 32),
        "strafe_right": bool(v & 64),
    }


def _type_flags(v: int) -> Dict[str, Any]:
    return {
        "ship_type": v & 0x3FF,
        "ship_name": ship_name(v & 0x3FF),
        "healing": bool(v & 0x400),
        "dash": bool(v & 0x800),
        "has_ecp": bool(v & 0x1000),
        "guided": bool(v & 0x2000),
        "glide": bool(v & 0x4000),
        "invulnerable": bool(v & 0x8000),
    }


def _levels(value: int) -> Dict[str, Any]:
    """Upgrade levels are packed in a uint32.

    The exact bit layout is client-internal; what matters for replay analysis
    is (a) that it changes when a player spends an upgrade and (b) the total
    number of spent levels.  We expose both plus the four raw bytes.
    """
    raw = list(struct.pack("<I", value & 0xFFFFFFFF))
    return {"levels_raw": value, "levels_bytes": raw,
            "levels_spent": sum(((b >> 4) & 0xF) + (b & 0xF) for b in raw)}


def _decode_laser_volley(r: _Reader, p: Packet) -> None:
    p.fields["ship_id"] = r.u8()
    p.fields["owner_field"] = r.u16()
    p.fields["spawn_tick"] = r.u32()
    lasers = []
    while r.left() >= 32:
        rec = {
            "x": r.f32(), "y": r.f32(), "z": r.f32(),
            "vx": r.f32(), "vy": r.f32(), "speed": r.f32(),
        }
        rec["id"] = r.u16()
        rec["angle"] = r.f32()
        rec["type"] = r.u8()
        rec["damage"] = r.u8()
        lasers.append(rec)
    p.fields["lasers"] = lasers
    p.fields["count"] = len(lasers)
    if r.left():
        p.fields["trailing"] = r.left()


def _decode_ship_status(r: _Reader, p: Packet) -> None:
    f = p.fields
    f["ship_id"] = r.u8()
    fb = r.u8()
    f["flags_raw"] = fb
    f.update(_flags_byte(fb))
    f["hue256"] = r.u8()
    f["hue"] = (360 * f["hue256"]) // 256
    f["server_tick"] = r.u32()
    f["last_tick"] = r.u32()
    f["angle_raw"] = r.u16()
    tf = r.u16()
    f["type_flags"] = tf
    f.update(_type_flags(tf))
    f["x"] = r.f32()
    f["y"] = r.f32()
    f["vx"] = r.f32()
    f["vy"] = r.f32()
    f["rot"] = r.f32()
    f["angular_velocity"] = r.f32()
    f["stun"] = r.u8()
    f["rank"] = r.u8()
    f["shield"] = r.u16()
    f["generator"] = r.u16()
    f["crystals"] = r.u16()
    f["score"] = r.u32()
    f["levels"] = r.u32()
    f.update(_levels(f["levels"]))
    f["speed"] = (f["vx"] ** 2 + f["vy"] ** 2) ** 0.5


def _decode_laser_volley_hit(r: _Reader, p: Packet, with_ship: bool) -> None:
    r.u8()  # padding / unused
    p.fields["laser_id"] = r.u16()
    p.fields["x"] = r.f32()
    p.fields["y"] = r.f32()
    if with_ship:
        p.fields["ship_id"] = r.u8()


def _decode_scoreboard(r: _Reader, p: Packet) -> None:
    n = r.u8()
    ships = []
    for _ in range(n):
        if r.left() < 8:
            break
        sid = r.u8()
        nx = r.i8()
        ny = r.i8()
        fl = r.u8()
        score_model = r.u32()
        ships.append({
            "ship_id": sid,
            "nx": nx, "ny": ny,
            "alive": bool(fl & 1),
            "level": ((fl >> 5) & 7) + 1,
            "score": score_model & 0xFFFFFF,
            "ship_model": (score_model >> 24) + 1,
        })
    p.fields["ships"] = ships
    p.fields["count"] = len(ships)
    p.fields["alive_count"] = sum(1 for s in ships if s["alive"])


def _decode_weapons(r: _Reader, p: Packet) -> None:
    p.fields["credits"] = r.u32()
    slots = []
    while r.left() >= 3:
        slots.append({"code": r.u8(), "ammo": r.u8(), "delay": r.u8()})
    p.fields["slots"] = slots


def _decode_projectile_status(r: _Reader, p: Packet) -> None:
    f = p.fields
    f["typeid"] = r.u8()
    f["id"] = r.u16()
    f["ship_id"] = r.u16()
    f["tick"] = r.u32()
    f["x"] = r.f32()
    f["y"] = r.f32()
    f["vx"] = r.f32()
    f["vy"] = r.f32()
    if f["typeid"] in (10, 11, 12):  # rocket variants carry rotation
        f["kind"] = "rocket"
        f["rot"] = r.f32()
        f["target_rot"] = r.f32()
        if r.left() >= 1:
            f["hue256"] = r.u8()
    else:  # mine variants
        f["kind"] = "mine"
        if r.left() >= 1:
            f["hue256"] = r.u8()
    if "hue256" in f:
        f["hue"] = (360 * f["hue256"]) // 256


def _decode_alien_status(r: _Reader, p: Packet) -> None:
    f = p.fields
    f["code"] = r.u8()
    f["id"] = r.u16()
    f["shield"] = r.u8()
    f["level"] = r.u8()
    f["tick"] = r.u32()
    for k in ("x", "y", "vx", "vy", "rot", "angular_velocity", "target_rot"):
        f[k] = r.f32()
    f["extra"] = r.u8()


def _decode_team_stations(r: _Reader, p: Packet) -> None:
    """Team-mode stations.

    The block layout depends on how many modules each station has, which is a
    server-side mode option and is *not* encoded in the packet.  We keep the
    raw tail so the analyser can still show it; structured decoding is opt-in
    via ``module_counts`` passed on the reader (see decode_packet).
    """
    p.fields["raw_tail"] = r.take(r.left())
    p.fields["note"] = "team stations; variable layout (needs module counts)"


def _decode_station_module_destroyed(r: _Reader, p: Packet) -> None:
    p.fields["station_index"] = r.u8()
    p.fields["module_index"] = r.u8()
    p.fields["x"] = r.f32()
    p.fields["y"] = r.f32()


_DECODERS = {}


def _simple(t, spec):
    """Register a fixed-layout decoder from a (name, kind) spec list."""
    def dec(r: _Reader, p: Packet) -> None:
        for name, kind in spec:
            if kind == "u8":
                p.fields[name] = r.u8()
            elif kind == "i8":
                p.fields[name] = r.i8()
            elif kind == "u16":
                p.fields[name] = r.u16()
            elif kind == "u32":
                p.fields[name] = r.u32()
            elif kind == "f32":
                p.fields[name] = r.f32()
            elif kind == "skip":
                r.take(1)
    _DECODERS[t] = dec
    return dec


_simple(71, [("survival_start", "u32")])
_simple(102, [("scale_byte", "u8"), ("x", "f32"), ("y", "f32")])
_simple(103, [("pad", "u8"), ("laser_id", "u16"), ("x", "f32"), ("y", "f32")])
_simple(110, [("grid_x", "i8"), ("grid_y", "i8"), ("respawn_tick", "u32"),
              ("ship_id", "u8"), ("bonus", "u8"), ("score", "u32")])
_simple(111, [("size", "u8"), ("id", "u16"), ("tick", "u32"),
              ("x", "f32"), ("y", "f32"), ("vx", "f32"), ("vy", "f32")])
_simple(112, [("pad", "u8"), ("id", "u16")])
_simple(121, [("ship_id", "u8"), ("crystal_id", "u16")])
_simple(130, [("pad", "u8"), ("laser_id", "u16"), ("x", "f32"), ("y", "f32"),
              ("station_index", "u8"), ("module_index", "u8"),
              ("shield_hit", "u8"), ("shield_now", "u16"), ("shield_max", "u16")])
_simple(141, [("crystals", "u8"), ("x", "f32"), ("y", "f32")])
_simple(147, [("ship_id", "u8"), ("gems", "u32")])
_simple(181, [("pad", "u8"), ("laser_id", "u16"), ("x", "f32"), ("y", "f32"),
              ("extra", "f32"), ("pod_type", "u8")])
_simple(182, [("pad", "u8"), ("laser_id", "u16"), ("x", "f32"), ("y", "f32"),
              ("ship_id", "u16"), ("pod_type", "u8"), ("pod_index", "u8"),
              ("extra", "f32")])
_simple(183, [("ship_id", "u8"), ("collectible_id", "u16")])
_simple(184, [("collectible_type", "u8"), ("spawn_tick", "u32"),
              ("id", "u16"), ("x", "f32"), ("y", "f32"),
              ("vx", "f32"), ("vy", "f32")])
_simple(186, [("pad", "u8"), ("laser_id", "u16"), ("x", "f32"), ("y", "f32")])
_simple(187, [("proj_type", "u8"), ("proj_id", "u16")])
_simple(190, [("damage", "u16"), ("x", "f32"), ("y", "f32"), ("angle", "f32")])
_simple(250, [("system_players", "u8"), ("total_players", "u32")])
_simple(221, [("pad", "u8"), ("laser_id", "u16"), ("x", "f32"), ("y", "f32")])
_simple(222, [("pad", "u8"), ("alien_id", "u16"), ("killer_id", "u16"),
              ("score", "u16")])
_simple(207, [("_radar", "u8")])  # handled specially below


def _decode_kill(r: _Reader, p: Packet) -> None:
    f = p.fields
    f["victim_id"] = r.u8()
    f["killer_id"] = r.u8()
    r.u8()                      # offset 3 is unused by the client
    f["bonus_points"] = r.u32()
    packed = r.u32()
    f["score_and_flag"] = packed
    f["revenge"] = bool(packed & 0x80000000)
    f["killer_score"] = packed & 0x7FFFFFFF
    if r.left() >= 1:
        f["rank"] = r.u8()


def _decode_chat(r: _Reader, p: Packet) -> None:
    p.fields["sender_id"] = r.u8()
    p.fields["text"] = r.take(r.left()).decode("latin-1", "replace")


def _decode_crystals(r: _Reader, p: Packet) -> None:
    p.fields["spawn_tick"] = r.u32()
    items = []
    while r.left() >= 19:
        items.append({
            "crystal_type": r.u8(), "id": r.u16(),
            "x": r.f32(), "y": r.f32(), "vx": r.f32(), "vy": r.f32(),
        })
    p.fields["crystals"] = items
    p.fields["count"] = len(items)


def _decode_radar_ships(r: _Reader, p: Packet) -> None:
    ships = []
    while r.left() >= 3:
        ships.append({"ship_id": r.u8(), "nx": r.i8(), "ny": r.i8()})
    p.fields["ships"] = ships


def _decode_wave_radar(r: _Reader, p: Packet) -> None:
    f = p.fields
    f["wave"] = r.u8()
    f["wave_start_tick"] = r.u32()
    f["asteroid_count"] = r.u16()
    f["alien_count"] = r.u16()
    objs = []
    for i in range(f["asteroid_count"] + f["alien_count"]):
        if r.left() < 5:
            break
        objs.append({
            "kind": "asteroid" if i < f["asteroid_count"] else "alien",
            "id": r.u16(), "size": r.u8(), "nx": r.i8(), "ny": r.i8(),
        })
    f["objects"] = objs


def _decode_respawn_schedule(r: _Reader, p: Packet) -> None:
    base = r.u32()
    p.fields["base_tick"] = base
    items = []
    while r.left() >= 3:
        items.append({"gx": r.i8(), "gy": r.i8(),
                      "respawn_tick": base + r.u8()})
    p.fields["tiles"] = items
    p.fields["count"] = len(items)


_DECODERS.update({
    0: _decode_ship_status,
    100: _decode_laser_volley,
    101: lambda r, p: _decode_laser_volley_hit(r, p, True),
    120: _decode_crystals,
    150: _decode_kill,
    155: _decode_station_module_destroyed,
    175: _decode_weapons,
    185: _decode_projectile_status,
    200: _decode_scoreboard,
    201: _decode_scoreboard,
    205: _decode_team_stations,
    206: _decode_wave_radar,
    207: _decode_radar_ships,
    210: _decode_respawn_schedule,
    220: _decode_alien_status,
    240: _decode_chat,
})


def decode_packet(data: bytes) -> Packet:
    """Decode one binary packet (may recursively contain a type-255 batch)."""
    if not data:
        return Packet(-1, "empty", 0, ok=False, error="empty frame")
    t = data[0]
    p = Packet(t, PACKET_NAMES.get(t, "unknown_%d" % t), len(data), raw=bytes(data))
    if t == 255:
        # container: repeated [uint8 length][length bytes]
        off = 1
        children = []
        while off < len(data):
            ln = data[off]
            off += 1
            chunk = data[off:off + ln]
            if len(chunk) != ln:
                p.ok = False
                p.error = "truncated batch element at %d" % (off - 1)
                break
            children.append(decode_packet(chunk))
            off += ln
        p.children = children
        p.fields["count"] = len(children)
        return p

    dec = _DECODERS.get(t)
    r = _Reader(data)
    r.o = 1
    try:
        if dec is None:
            p.fields["hex"] = bytes(data[:48]).hex()
            p.fields["note"] = "unknown packet type"
            p.ok = False
            p.error = "unknown packet type 0x%02x" % t
        else:
            dec(r, p)
        if r.left() and "trailing" not in p.fields:
            p.fields["trailing"] = r.left()
    except ValueError as exc:
        p.ok = False
        p.error = str(exc)
    except Exception as exc:  # pragma: no cover - paranoia
        p.ok = False
        p.error = "%s: %s" % (type(exc).__name__, exc)
    return p


def decode_binary(data: bytes) -> List[Packet]:
    """Decode a binary frame, flattening type-255 batches."""
    first = decode_packet(data)
    out: List[Packet] = []

    def walk(pk: Packet) -> None:
        if pk.type == 255:
            for ch in pk.children:
                walk(ch)
        else:
            out.append(pk)

    walk(first)
    return out


def all_packets(data: bytes) -> List[Packet]:
    """Like decode_binary but keeps the batch wrapper too (diagnostics)."""
    first = decode_packet(data)
    if first.type != 255:
        return [first]
    return [first] + [p for ch in first.children for p in all_packets(ch.raw)]


# --------------------------------------------------------------------------
# encoders (tests, replay engine, synthetic recordings)
# --------------------------------------------------------------------------

def encode_ship_status(ship_id: int, *, alive: bool = True, up: bool = False,
                       lives: int = 3, hue: int = 0,
                       server_tick: int = 0, last_tick: int = 0,
                       angle: int = 0, ship_type: int = 1,
                       healing: bool = False, dash: bool = False,
                       glide: bool = False, invulnerable: bool = False,
                       has_ecp: bool = False, guided: bool = False,
                       x: float = 0.0, y: float = 0.0,
                       vx: float = 0.0, vy: float = 0.0,
                       rot: float = 0.0, angular_velocity: float = 0.0,
                       stun: int = 0, rank: int = 100,
                       shield: int = 100, generator: int = 100,
                       crystals: int = 0, score: int = 0,
                       levels: int = 0) -> bytes:
    fb = (1 if alive else 0) | (2 if up else 0) | ((lives & 7) << 2)
    tf = (ship_type & 0x3FF)
    if healing:
        tf |= 0x400
    if dash:
        tf |= 0x800
    if has_ecp:
        tf |= 0x1000
    if guided:
        tf |= 0x2000
    if glide:
        tf |= 0x4000
    if invulnerable:
        tf |= 0x8000
    body = struct.pack(
        "<BBBBIIHHffffffBBHHHII",
        0, ship_id & 0xFF, fb, hue & 0xFF,
        server_tick & 0xFFFFFFFF, last_tick & 0xFFFFFFFF,
        angle & 0xFFFF, tf,
        x, y, vx, vy, rot, angular_velocity,
        stun & 0xFF, rank & 0xFF,
        shield & 0xFFFF, generator & 0xFFFF, crystals & 0xFFFF,
        score & 0xFFFFFFFF, levels & 0xFFFFFFFF,
    )
    return body


def encode_kill(victim: int, killer: int, bonus: int = 0,
                score: int = 0, revenge: bool = False, rank: int = 100) -> bytes:
    packed = (score & 0x7FFFFFFF) | (0x80000000 if revenge else 0)
    return struct.pack("<BBBBII B", 150, victim & 0xFF, killer & 0xFF, 0,
                       bonus & 0xFFFFFFFF, packed, rank & 0xFF)


def encode_scoreboard(ships: Sequence[Dict[str, Any]], survival: bool = False
                      ) -> bytes:
    out = bytearray([201 if survival else 200, len(ships)])
    for s in ships:
        flags = (1 if s.get("alive", True) else 0)
        flags |= ((max(1, min(8, int(s.get("level", 1)))) - 1) & 7) << 5
        model = max(0, int(s.get("ship_model", 1)) - 1) & 0xFF
        out += struct.pack("<BbbBI", int(s["ship_id"]) & 0xFF,
                           int(s.get("nx", 0)), int(s.get("ny", 0)),
                           flags & 0xFF,
                           ((model << 24) | (int(s.get("score", 0)) & 0xFFFFFF))
                           & 0xFFFFFFFF)
    return bytes(out)


def encode_chat(sender: int, text: str) -> bytes:
    return struct.pack("<BB", 240, sender & 0xFF) + text.encode("latin-1", "replace")


def encode_laser_volley(ship_id: int, owner_field: int, spawn_tick: int,
                        lasers: Sequence[Dict[str, Any]]) -> bytes:
    out = bytearray(struct.pack("<BBHI", 100, ship_id & 0xFF,
                                owner_field & 0xFFFF, spawn_tick & 0xFFFFFFFF))
    for l in lasers:
        out += struct.pack("<ffffffHfBB",
                           float(l.get("x", 0)), float(l.get("y", 0)),
                           float(l.get("z", 0)), float(l.get("vx", 0)),
                           float(l.get("vy", 0)), float(l.get("speed", 0)),
                           int(l.get("id", 0)) & 0xFFFF,
                           float(l.get("angle", 0)),
                           int(l.get("type", 0)) & 0xFF,
                           int(l.get("damage", 0)) & 0xFF)
    return bytes(out)


def encode_batch(packets: Sequence[bytes]) -> bytes:
    out = bytearray([255])
    for pk in packets:
        if len(pk) > 255:
            raise ValueError("batch element too long (%d bytes)" % len(pk))
        out.append(len(pk))
        out += pk
    return bytes(out)


def encode_laser_hit(laser_id: int, x: float, y: float, ship_id: int) -> bytes:
    return struct.pack("<BBHffB", 101, 0, laser_id & 0xFFFF, x, y,
                       ship_id & 0xFF)


def encode_team_gem(ship_id: int, gems: int) -> bytes:
    return struct.pack("<BBI", 147, ship_id & 0xFF, gems & 0xFFFFFFFF)


def encode_alien_kill(alien_id: int, killer_id: int, score: int) -> bytes:
    return struct.pack("<BBHHH", 222, 0, alien_id & 0xFFFF,
                       killer_id & 0xFFFF, score & 0xFFFF)


def encode_crystal_bonus(crystals: int, x: float, y: float) -> bytes:
    return struct.pack("<BBff", 141, crystals & 0xFF, x, y)


def encode_map_tile_bonus(gx: int, gy: int, respawn_tick: int,
                          ship_id: int, bonus: int, score: int) -> bytes:
    return struct.pack("<BbbIBBI", 110, gx, gy, respawn_tick & 0xFFFFFFFF,
                       ship_id & 0xFF, bonus & 0xFF, score & 0xFFFFFFFF)


def packet_type_histogram(packets: Sequence[Packet]) -> Dict[str, int]:
    hist: Dict[str, int] = {}
    for p in packets:
        hist[p.name] = hist.get(p.name, 0) + 1
    return dict(sorted(hist.items(), key=lambda kv: -kv[1]))


DataLike = Union[str, bytes, bytearray, memoryview]

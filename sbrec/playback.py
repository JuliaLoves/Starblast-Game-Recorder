"""Playback engine modelling + recording validation.

``simulate_v1`` is a faithful model of the replay loop shipped in
Recorder 1.8.8::

    elapsed = (Date.now() - start) / speed
    if elapsed >= messages[i].relativeTime: deliver(i); i++; setTimeout(0)
    else: setTimeout(min(max(1, (next - cur) / speed), 100))

Running it on a real file shows the concrete defects (burst-after-pause,
speed-change drift, double delivery of every packet, wall-clock overrun) with
numbers instead of opinions.

``simulate_v2`` models the corrected engine used by Recorder.js 2.x:
event-driven with absolute deadlines, pause/speed safe, requires the client's
join frame before injecting, never delivers twice.

``validate`` answers the question "can this file be replayed at all?" with an
explicit list of checks.  That list is the spec the recorder has to satisfy.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Sequence, Tuple

from . import protocol as P
from .recording import DIR_IN, DIR_OUT, Frame, Recording

JOIN_NAMES = (P.MSG_CREATE_OBJECT, "ojct", "join")


# --------------------------------------------------------------------------
# keyframes
# --------------------------------------------------------------------------

def keyframes(rec: Recording) -> List[Dict[str, Any]]:
    """Points from which the world can be rebuilt *without* earlier frames.

    The game stream is delta-coded: only changes are sent, and the local
    player binding (`player.status.id`) is set by the ``entered`` message.
    Therefore a true keyframe is "a fresh join inside this file".  Anything
    else is a *soft* anchor that only works if playback restarts from the file
    start and fast-forwards.
    """
    out: List[Dict[str, Any]] = [{"t": 0, "kind": "start",
                                  "note": "начало записи"}]
    pending_join = False
    for f in rec.frames:
        if f.d == DIR_OUT and f.k == "txt":
            info = P.decode_text(str(f.data))
            if info.get("kind") == "control" and str(info.get("name")) in JOIN_NAMES:
                pending_join = True
                continue
        if pending_join and f.d == DIR_IN and f.k == "txt":
            info = P.decode_text(str(f.data))
            if info.get("kind") == "control":
                if info.get("name") == "welcome":
                    out.append({"t": f.t, "kind": "hard",
                                "note": "welcome после join"})
                    pending_join = False
                elif info.get("name") == "entered":
                    out.append({"t": f.t, "kind": "hard",
                                "note": "entered: локальный корабль привязан"})
                    pending_join = False
    return out


def join_time(rec: Recording) -> Optional[int]:
    for f in rec.frames:
        if f.d == DIR_OUT and f.k == "txt":
            info = P.decode_text(str(f.data))
            if info.get("kind") == "control" and str(info.get("name")) in JOIN_NAMES:
                return f.t
    return None


def bootstrap_time(rec: Recording) -> Optional[int]:
    """First moment the client can show a world (welcome seen)."""
    for f in rec.frames:
        if f.d == DIR_IN and f.k == "txt":
            info = P.decode_text(str(f.data))
            if info.get("kind") == "control" and info.get("name") == "welcome":
                return f.t
    return None


# --------------------------------------------------------------------------
# simulations
# --------------------------------------------------------------------------

@dataclass
class Simulation:
    engine: str
    speed: float
    delivered: List[int] = field(default_factory=list)   # frame indices
    deliveries: List[Tuple[int, int]] = field(default_factory=list)  # (frame_idx, virtual_ms)
    duplicates: int = 0
    skipped_out: int = 0
    wall_ms: int = 0
    target_ms: int = 0
    local_bound: bool = False
    burst_after_pause: int = 0
    seek_state_ok: bool = True
    notes: List[str] = field(default_factory=list)

    def as_dict(self) -> Dict[str, Any]:
        return {
            "engine": self.engine, "speed": self.speed,
            "delivered": len(self.delivered),
            "duplicates": self.duplicates,
            "skipped_out": self.skipped_out,
            "wall_ms": self.wall_ms, "target_ms": self.target_ms,
            "wall_overrun_ms": self.wall_ms - self.target_ms,
            "local_bound": self.local_bound,
            "burst_after_pause": self.burst_after_pause,
            "seek_state_ok": self.seek_state_ok,
            "notes": self.notes,
        }


def _in_frames(rec: Recording) -> List[int]:
    return [i for i, f in enumerate(rec.frames) if f.d == DIR_IN]


def simulate_v1(rec: Recording, speed: float = 1.0,
                pause: Optional[Tuple[int, int]] = None,
                seek_to_ms: Optional[int] = None,
                timer_resolution_ms: float = 1.0) -> Simulation:
    """Model of the 1.8.8 loop (see module docstring)."""
    sim = Simulation("v1.8.8", speed)
    frames = rec.frames
    order = _in_frames(rec)
    if not order:
        return sim

    i = 0
    now = 0.0
    start = 0.0
    paused_at: Optional[float] = None
    pause_len_ms = 0.0
    pause_window = pause or (None, 0)
    delivered_at_end_pause = 0

    # seek only moves the index and the reference time (what 1.8.8 does)
    if seek_to_ms is not None:
        idx = 0
        for k, fi in enumerate(order):
            if frames[fi].t >= seek_to_ms:
                idx = k
                break
        i = idx
        start = -seek_to_ms / speed
        delivered_before = {frames[f].t for f in order[:idx]}
        sim.notes.append(
            "seek: пропущено %d кадров, состояние клиента не сброшено" % idx)
        sim.seek_state_ok = False
        _ = delivered_before

    guard = 0
    while i < len(order) and guard < 5_000_000:
        guard += 1
        fi = order[i]
        msg_t = frames[fi].t

        if pause_window[0] is not None and \
                pause_window[0] <= now < pause_window[0] + pause_window[1]:
            if paused_at is None:
                paused_at = now
                delivered_at_end_pause = len(sim.delivered)
            now += 50.0           # the 50 ms retry of the paused branch
            continue
        if paused_at is not None:
            pause_len_ms = now - paused_at
            paused_at = None
            sim.burst_after_pause = 0  # counted below
            # NOTE: 1.8.8 does NOT shift `start`, so elapsed keeps running.

        elapsed = (now - start) / speed
        if elapsed >= msg_t:
            # deliver() calls listener + ws.onmessage -> the game handler runs
            # twice for every message (double delivery).
            sim.delivered.append(fi)
            sim.duplicates += 1
            sim.deliveries.append((fi, int(now)))
            i += 1
            now = max(now, now + timer_resolution_ms)   # setTimeout(0) ~1ms
        else:
            nxt = frames[order[i + 1]].t if i + 1 < len(order) else None
            delay = (nxt - msg_t) / speed if nxt is not None else 16.0
            delay = min(100.0, max(1.0, delay))
            now += delay

    # how many frames were dumped in a burst right after the pause?
    if pause_window[0] is not None:
        after = sim.deliveries[delivered_at_end_pause:]
        if after:
            t_end = after[0][1]
            # everything that comes out in the first 100 ms after resume is a
            # catch-up burst caused by `start` not being shifted on unpause
            sim.burst_after_pause = sum(1 for _, t in after if t - t_end < 100)
            if sim.burst_after_pause:
                sim.notes.append(
                    "после паузы %d кадров вылетают очередью за <100 мс "
                    "(состояние проскакивает)" % sim.burst_after_pause)

    sim.wall_ms = int(now)
    sim.target_ms = frames[order[-1]].t
    sim.local_bound = any(
        f.d == DIR_IN and f.k == "txt" and
        P.decode_text(str(f.data)).get("name") == "entered"
        for f in (frames[i] for i in sim.delivered))
    sim.skipped_out = len(rec.frames) - len(order)
    return sim


def simulate_v2(rec: Recording, speed: float = 1.0,
                seek_to_ms: Optional[int] = None,
                timer_resolution_ms: float = 1.0) -> Simulation:
    """Model of the 2.x engine: absolute deadlines, no duplicates."""
    sim = Simulation("v2", speed)
    frames = rec.frames
    jt = join_time(rec)
    inject_from = bootstrap_time(rec)
    if inject_from is None:
        inject_from = 0
    order = [i for i, f in enumerate(frames)
             if f.d == DIR_IN and f.t >= inject_from]
    if jt is not None:
        sim.notes.append("инжект начинается после join (t=%d ms)" % jt)
    if seek_to_ms is not None:
        kf = max((k for k in keyframes(rec) if k["t"] <= seek_to_ms),
                 key=lambda k: k["t"], default={"t": 0, "kind": "start"})
        sim.notes.append(
            "seek %.1fs -> перезапуск с keyframe t=%.1fs (%s), затем "
            "ускоренная перемотка" % (seek_to_ms / 1000.0, kf["t"] / 1000.0,
                                      kf["kind"]))
        order = [i for i in order if frames[i].t >= kf["t"]]
        sim.seek_state_ok = True
        base = kf["t"]
    else:
        base = order[0] if order else 0
        base = frames[base].t if order else 0

    for fi in order:
        sim.delivered.append(fi)
        sim.deliveries.append((fi, int((frames[fi].t - base) / speed)))
    sim.wall_ms = int((frames[order[-1]].t - base) / speed) if order else 0
    sim.target_ms = frames[order[-1]].t - base if order else 0
    sim.local_bound = any(
        f.k == "txt" and P.decode_text(str(f.data)).get("name") == "entered"
        for f in (frames[i] for i in sim.delivered))
    sim.skipped_out = len(rec.frames) - len(order)
    return sim


# --------------------------------------------------------------------------
# validation: the checklist a recording must satisfy
# --------------------------------------------------------------------------

@dataclass
class Check:
    name: str
    ok: bool
    severity: str        # 'error' | 'warn' | 'info'
    message: str
    fix: str = ""

    def as_dict(self) -> Dict[str, Any]:
        return {"name": self.name, "ok": self.ok, "severity": self.severity,
                "message": self.message, "fix": self.fix}


def validate(rec: Recording) -> List[Check]:
    checks: List[Check] = []
    frames = rec.frames

    def add(name: str, ok: bool, severity: str, message: str, fix: str = "") -> None:
        checks.append(Check(name, ok, severity if not ok else "info", message, fix))

    in_frames = [f for f in frames if f.d == DIR_IN]
    welcome = bootstrap_time(rec)
    entered = any(f.d == DIR_IN and f.k == "txt" and
                  P.decode_text(str(f.data)).get("name") == "entered"
                  for f in frames)
    jt = join_time(rec)

    add("bootstrap", welcome is not None, "error",
        "welcome получен на t=%.2fs" % (welcome / 1000.0) if welcome is not None
        else "в записи нет welcome — клиент не создаст комнату",
        "включайте запись до входа в игру (pre-roll / auto-start)")
    add("local_player", entered, "error",
        "entered найден — локальный корабль привяжется" if entered
        else "нет entered: клиент не узнает свой shipid и будет только "
             "наблюдать",
        "начать запись до нажатия Enter/spawn")
    add("join_frame", jt is not None, "warn",
        "кадр join сохранён (t=%s ms): можно синхронизировать старт инжекта"
        % jt if jt is not None else
        "нет исходящего join: непонятно, когда сервер начал отвечать",
        "записывать обе стороны (in+out)")

    monotonic = all(frames[i].t <= frames[i + 1].t for i in range(len(frames) - 1))
    add("ordering", monotonic, "error",
        "таймстемпы монотонны" if monotonic else "таймстемпы идут назад",
        "использовать performance.now() и очередь с seq-номерами")

    # tick sanity inside ship status packets.
    # Переподключение в игре начинает новую сессию (новый welcome) — тики
    # сбрасываются, это нормально, поэтому считаем их отдельно по сегментам.
    last_tick: Dict[int, int] = {}
    back = 0
    for f in in_frames:
        if f.k == "txt":
            info = P.decode_text(str(f.data))
            if info.get("kind") == "control" and info.get("name") == "welcome":
                last_tick = {}
            continue
        if f.k != "bin":
            continue
        for pk in P.decode_binary(f.bytes()):
            if pk.type != 0:
                continue
            sid = pk.fields.get("ship_id")
            tk = pk.fields.get("server_tick", 0)
            if sid in last_tick and tk + 30 < last_tick[sid]:
                back += 1
            last_tick[sid] = max(tk, last_tick.get(sid, 0))
    add("server_ticks", back == 0, "warn",
        "тики сервера монотонны" if back == 0 else
        "%d скачков тиков назад (пакеты пришли не по порядку)" % back,
        "не переупорядочивать кадры при сохранении (Blob->ArrayBuffer async!)")

    gaps = []
    prev = None
    for f in in_frames:
        if prev is not None and f.t - prev > 3000:
            gaps.append((prev, f.t - prev))
        prev = f.t
    add("gaps", not gaps, "warn",
        "нет разрывов > 3 с" if not gaps else
        "разрывы: %s" % ", ".join("%.1fs" % (g[1] / 1000.0) for g in gaps[:5]),
        "сервер молчал / вкладка была в фоне (таймеры throttled)")

    has_scoreboard = any(pk.type in (200, 201)
                         for f in in_frames if f.k == "bin"
                         for pk in P.decode_binary(f.bytes()))
    add("scoreboard", has_scoreboard, "warn",
        "пакеты 200/201 есть — таблица и радар заполнятся" if has_scoreboard
        else "нет 200/201: табло и радар будут пустыми",
        "запись должна покрывать хотя бы 1 с игры")

    out_count = sum(1 for f in frames if f.d == DIR_OUT)
    add("inputs", out_count > 0, "warn",
        "%d исходящих кадров (ввод) — возможен локальный реплей ввода" % out_count
        if out_count else "ввод не записан: реплей только серверный",
        "записывать направление out")

    sanitized = True
    for f in frames:
        if f.d != DIR_OUT or f.k != "txt":
            continue
        try:
            import json
            obj = json.loads(str(f.data))
        except ValueError:
            continue
        data = obj.get("data") if isinstance(obj, dict) else None
        if isinstance(data, dict):
            if data.get("ecp_key") or data.get("ecp_custom") or data.get("steamid"):
                sanitized = False
    add("privacy", sanitized, "error",
        "секретов в файле нет" if sanitized
        else "в файле остались ecp_key/ecp_custom/steamid",
        "санитизация обязана вычищать весь join-кадр, не только data.key")

    size_mb = sum(len(f.bytes()) for f in frames) / 1048576.0
    add("size", size_mb < 50, "info",
        "%.1f МБ несжатых данных" % size_mb,
        "использовать base64+base64+gzip или кольцевой буфер")

    unknown: Dict[int, int] = {}
    for f in in_frames:
        if f.k != "bin":
            continue
        for pk in P.decode_binary(f.bytes()):
            if pk.name.startswith("unknown_"):
                unknown[pk.type] = unknown.get(pk.type, 0) + 1
    add("unknown_packets", not unknown, "info",
        "неизвестных пакетов нет" if not unknown else
        "неизвестные типы: %s (протокол мог обновиться)"
        % ", ".join("0x%02x×%d" % (k, v) for k, v in sorted(unknown.items())),
        "обновить таблицу пакетов в protocol.py")

    add("duration", rec.duration_ms > 2000, "info",
        "длительность %.1fs" % rec.duration, "")

    return checks


def report(rec: Recording) -> Dict[str, Any]:
    """Validate + simulate both engines, return a comparable dict."""
    v1 = simulate_v1(rec)
    v2 = simulate_v2(rec)
    return {
        "checks": [c.as_dict() for c in validate(rec)],
        "v1": v1.as_dict(),
        "v2": v2.as_dict(),
        "keyframes": keyframes(rec),
        "join_ms": join_time(rec),
    }

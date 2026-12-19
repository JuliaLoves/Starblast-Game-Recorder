"""Highlight ("определённые моменты") detection and ranking.

The recorder stores a raw byte stream; highlights are derived from it.  Every
rule below works on the events produced by :mod:`sbrec.state`, i.e. on facts
that come straight from the wire (packet 150 kill, 222 alien kill, 200 level,
chat 240, ...), not on heuristics over mouse movement.

A ``Moment`` carries an anchor time (the instant of the action) and a
*recommended clip window* (t0..t1) with pre-roll, because raw action footage
without the approach looks bad.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, Iterable, List, Optional, Sequence

from .state import Analysis, Event

# base weights - tuned so that a normal kill sits between "nice" and "epic"
BASE_WEIGHT = {
    "mark": 100.0,
    "penta_kill": 90.0,
    "quad_kill": 80.0,
    "triple_kill": 70.0,
    "double_kill": 55.0,
    "kill": 45.0,
    "revenge_kill": 60.0,
    "low_shield_escape": 50.0,
    "alien_boss_kill": 48.0,
    "module_destroyed": 40.0,
    "death": 32.0,
    "level_up": 21.0,
    "wave": 24.0,
    "survival_start": 30.0,
    "alien_kill": 18.0,
    "farming_streak": 20.0,
    "chat_mention": 22.0,
    "score_spike": 28.0,
}


@dataclass
class Moment:
    anchor: int                 # ms, the action itself
    kind: str
    title: str
    score: float
    detail: str = ""
    t0: Optional[int] = None    # recommended clip start (pre-roll applied later)
    t1: Optional[int] = None
    meta: Dict[str, Any] = field(default_factory=dict)

    def as_dict(self) -> Dict[str, Any]:
        return {
            "t": self.anchor, "t_s": round(self.anchor / 1000.0, 2),
            "kind": self.kind, "title": self.title,
            "score": round(self.score, 1), "detail": self.detail,
            "t0": self.t0, "t1": self.t1, **self.meta,
        }


def _local_events(an: Analysis) -> List[Event]:
    return an.events


def _kill_groups(events: Sequence[Event], local_id: Optional[int],
                 window_ms: int = 3800,
                 max_span_ms: int = 10000) -> List[Dict[str, Any]]:
    """Group consecutive kills by the same killer into multi-kill chains."""
    groups: List[Dict[str, Any]] = []
    for e in events:
        if e.kind != "kill":
            continue
        killer = e.data.get("killer")
        if local_id is not None and killer != local_id:
            continue
        victim = e.data.get("victim")
        if killer == 0 or killer == victim:
            continue
        if groups and groups[-1]["killer"] == killer and \
                e.t - groups[-1]["last"] <= window_ms and \
                e.t - groups[-1]["first"] <= max_span_ms:
            groups[-1]["kills"].append(e)
            groups[-1]["last"] = e.t
        else:
            groups.append({"killer": killer, "kills": [e], "first": e.t,
                           "last": e.t})
    return groups


def detect(an: Analysis, *, pre_roll_ms: int = 4000, post_roll_ms: int = 2500,
           min_score: float = 0.0) -> List[Moment]:
    """Turn an analysis into ranked moments."""
    w = an.world
    local = w.local_id
    ms: List[Moment] = []
    dur = an.rec.duration_ms

    def add(anchor: int, kind: str, title: str, detail: str = "",
            weight: Optional[float] = None, meta: Optional[Dict[str, Any]] = None
            ) -> None:
        weight = BASE_WEIGHT.get(kind, 20.0) if weight is None else weight
        ms.append(Moment(anchor, kind, title, weight, detail, meta=meta or {}))

    # ---- explicit marks from the recorder (highest priority) ------------
    for e in w.events:
        if e.kind == "mark":
            add(e.t, "mark", "Ручная метка", str(e.data.get("label", "")))

    # ---- kill chains ----------------------------------------------------
    for g in _kill_groups(w.events, local):
        n = len(g["kills"])
        last = g["kills"][-1]
        victim_names = ", ".join(k.data.get("victim_name", "?")
                                 for k in g["kills"][:4])
        names = {2: ("double_kill", "Двойное убийство"),
                 3: ("triple_kill", "Тройное убийство"),
                 4: ("quad_kill", "4 убийства подряд")}
        if n >= 5:
            kind, title = "penta_kill", "%d убийств подряд" % n
        elif n in names:
            kind, title = names[n]
        elif n == 1:
            kind = "revenge_kill" if last.data.get("revenge") else "kill"
            title = "Реванш" if kind == "revenge_kill" else "Убийство"
        else:
            continue
        span = (g["last"] - g["first"]) / 1000.0
        detail = "жертвы: %s" % victim_names
        if n > 1:
            detail += " за %.1f с" % span
        bonus = last.data.get("bonus") or 0
        weight = BASE_WEIGHT[kind] + min(40.0, bonus / 25.0) + (n - 1) * 6.0
        add(last.t, kind, title, detail, weight,
            {"kills": n, "victims": [k.data.get("victim") for k in g["kills"]],
             "victim_scores": [k.data.get("victim_score") for k in g["kills"]],
             "window_ms": g["last"] - g["first"]})

    # ---- deaths of the local player -------------------------------------
    for e in w.events:
        if e.kind == "death":
            killer = e.data.get("killer")
            name = w.ships[killer].label() if killer in w.ships else str(killer)
            add(e.t, "death", "Смерть", "убит: %s" % name)

    # ---- level ups of the local player ----------------------------------
    for e in w.events:
        if e.kind == "level_up" and (local is None
                                     or e.data.get("ship_id") == local):
            add(e.t, "level_up", "Новый уровень: %d" % e.data.get("level", 0),
                P_ship(e.data.get("ship")),
                BASE_WEIGHT["level_up"] + 4.0 * int(e.data.get("level", 1)))

    # ---- aliens ---------------------------------------------------------
    for e in w.events:
        if e.kind == "alien_kill":
            sc = int(e.data.get("score", 0) or 0)
            if sc >= 100:
                add(e.t, "alien_boss_kill", "Убит крупный пришелец",
                    "награда: %d" % sc, BASE_WEIGHT["alien_boss_kill"]
                    + min(30.0, sc / 20.0))
            else:
                add(e.t, "alien_kill", "Пришелец уничтожен", "-", 18.0)

    # ---- stations / modes ------------------------------------------------
    for e in w.events:
        if e.kind == "module_destroyed":
            add(e.t, "module_destroyed", "Модуль станции уничтожен",
                "станция %s, модуль %s" % (e.data.get("station"),
                                           e.data.get("module")))
        elif e.kind == "wave":
            add(e.t, "wave", "Волна %s" % e.data.get("wave"), "")
        elif e.kind == "survival_start":
            add(e.t, "survival_start", "Режим выживания начался", "")

    # ---- low shield escape ----------------------------------------------
    deaths = sorted(e.t for e in w.events if e.kind == "death")
    for e in w.events:
        if e.kind != "low_shield":
            continue
        nxt = next((d for d in deaths if d >= e.t), None)
        if nxt is not None and nxt - e.t < 4000:
            continue        # died anyway, the death moment covers it
        add(e.t, "low_shield_escape", "Выжил на грани",
            "щит упал до %s" % e.data.get("shield"),
            BASE_WEIGHT["low_shield_escape"])

    # ---- farming streaks (crystal packets) ------------------------------
    crystals = [e.t for e in w.events if e.kind == "crystal"]
    if crystals:
        start = crystals[0]
        run = 1
        for prev, cur in zip(crystals, crystals[1:]):
            if cur - prev <= 1500:
                run += 1
            else:
                if run >= 6:
                    add(cur, "farming_streak", "Быстрый фарм",
                        "%d кристаллов подряд" % run, 14.0 + run)
                start, run = cur, 1
        if run >= 6:
            add(crystals[-1], "farming_streak", "Быстрый фарм",
                "%d кристаллов подряд" % run, 14.0 + run)

    # ---- chat -----------------------------------------------------------
    local_name = ""
    if local is not None and local in w.ships:
        local_name = w.ships[local].name
    for e in w.events:
        if e.kind != "chat_in":
            continue
        text = str(e.data.get("text", ""))
        hit = local_name and local_name.lower() in text.lower()
        if hit or text.strip().endswith("?") or "gg" in text.lower():
            add(e.t, "chat_mention", "Сообщение в чате",
                text[:80], BASE_WEIGHT["chat_mention"] * (2.0 if hit else 0.6))

    # ---- score spikes ---------------------------------------------------
    if local is not None and local in w.ships:
        s = w.ships[local]
        if s.score >= 500 and s.score_max - min(s.score, s.score_max) >= 0:
            # a single huge jump is already covered by kills; only flag the
            # *end* of a very high scoring run
            if s.score >= 1500:
                add(s.last_t, "score_spike", "Богатая сессия",
                    "итоговый счёт %d" % s.score,
                    18.0 + min(30.0, s.score / 100.0))

    # ---- finalise windows ------------------------------------------------
    for m in ms:
        m.t0 = max(0, m.anchor - pre_roll_ms)
        m.t1 = min(dur, m.anchor + post_roll_ms)
    ms.sort(key=lambda m: -m.score)
    if min_score:
        ms = [m for m in ms if m.score >= min_score]
    return ms


def P_ship(name: Any) -> str:
    return ("корабль: %s" % name) if name else ""


def merge_ranges(moments: Iterable[Moment], merge_gap_ms: int = 1500,
                 max_clips: int = 20) -> List[Dict[str, Any]]:
    """Merge overlapping clip windows into clip ranges, best moments first."""
    ordered = sorted(moments, key=lambda m: -m.score)
    ranges: List[Dict[str, Any]] = []
    for m in ordered:
        if m.t0 is None or m.t1 is None:
            continue
        placed = False
        for r in ranges:
            if m.t0 <= r["t1"] + merge_gap_ms and m.t1 >= r["t0"] - merge_gap_ms:
                r["t0"] = min(r["t0"], m.t0)
                r["t1"] = max(r["t1"], m.t1)
                r["moments"].append(m.as_dict())
                r["score"] = max(r["score"], m.score)
                placed = True
                break
        if not placed:
            ranges.append({"t0": m.t0, "t1": m.t1, "score": m.score,
                           "moments": [m.as_dict()],
                           "title": m.title, "kind": m.kind})
    ranges.sort(key=lambda r: r["t0"])
    return ranges[:max_clips]


def top(moments: Sequence[Moment], n: int = 10) -> List[Moment]:
    return sorted(moments, key=lambda m: -m.score)[:n]


def summary(moments: Sequence[Moment]) -> Dict[str, int]:
    out: Dict[str, int] = {}
    for m in moments:
        out[m.kind] = out.get(m.kind, 0) + 1
    return dict(sorted(out.items(), key=lambda kv: -kv[1]))

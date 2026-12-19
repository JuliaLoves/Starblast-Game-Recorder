"""Cutting recordings into clips.

A clip is a slice of the frame stream.  There are two flavours and the
difference matters:

``partial`` (default for quick sharing)
    Exactly the requested window.  Playable only by *seeking* inside the full
    recording, because the stream is delta-coded -- there is no world state at
    the cut point.

``playable`` (``--keyframe``)
    The clip is extended backwards to the nearest hard keyframe (a
    ``join/welcome`` inside the file, usually the recording start), so it
    contains the full bootstrap: ``welcome`` + ``entered`` + first state
    packets.  Such a clip can be handed to somebody else and replayed from
    zero without the original file.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

from .playback import keyframes
from .recording import Frame, Recording


@dataclass
class ClipSpec:
    t0: int
    t1: int
    title: str = ""
    kind: str = "manual"


def _safe(name: str) -> str:
    name = re.sub(r"[^\w\-. ]+", "_", name, flags=re.UNICODE).strip()
    return name[:60] or "clip"


def cut(rec: Recording, spec: ClipSpec, *, playable: bool = False,
        reset_time: bool = True) -> Recording:
    t0, t1 = max(0, spec.t0), min(rec.duration_ms, spec.t1)
    if t1 <= t0:
        t1 = min(rec.duration_ms, t0 + 1000)
    head = t0
    if playable:
        kfs = [k["t"] for k in keyframes(rec) if k["t"] <= t0]
        head = max(kfs) if kfs else 0
    frames = [Frame(f.t - (head if reset_time else 0), f.d, f.k, f.data,
                    dict(f.extra)) for f in rec.frames if head <= f.t <= t1]
    meta = dict(rec.meta)
    meta.update({
        "name": "%s — %s" % (_safe(rec.name()), spec.title or
                             "%.1fs-%.1fs" % (t0 / 1000, t1 / 1000)),
        "clip": {
            "from_ms": t0, "to_ms": t1, "keyframe_ms": head,
            "playable_standalone": playable,
            "source": rec.source,
            "duration_ms": t1 - head,
        },
    })
    return Recording(meta, frames, list(rec.marks), [], rec.source, rec.raw_format)


def cut_many(rec: Recording, specs: Iterable[ClipSpec], *, playable: bool = False
             ) -> List[Tuple[str, Recording]]:
    out = []
    used: dict = {}
    for i, spec in enumerate(specs):
        label = spec.title or ("clip_%02d" % (i + 1))
        base = _safe("%02d_%s" % (i + 1, label))
        n = used.get(base, 0) + 1
        used[base] = n
        name = base if n == 1 else "%s_%d" % (base, n)
        out.append((name, cut(rec, spec, playable=playable)))
    return out


def from_moment_ranges(ranges: Sequence[Dict[str, Any]]) -> List[ClipSpec]:
    specs = []
    for r in ranges:
        title = r.get("title") or r.get("kind") or "clip"
        specs.append(ClipSpec(int(r["t0"]), int(r["t1"]), str(title),
                              str(r.get("kind", "moment"))))
    return specs


def parse_range(text: str) -> ClipSpec:
    """Parse ``12.5-20`` / ``12.5`` (seconds) into a ClipSpec."""
    parts = text.split("-")
    if len(parts) == 1:
        t0 = float(parts[0])
        return ClipSpec(int(t0 * 1000), int(t0 * 1000) + 5000)
    t0, t1 = float(parts[0]), float(parts[1])
    if t1 <= t0:
        raise ValueError("конец диапазона должен быть больше начала")
    return ClipSpec(int(t0 * 1000), int(t1 * 1000),
                    "%.1f-%.1fs" % (t0, t1))

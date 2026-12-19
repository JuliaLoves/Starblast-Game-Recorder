"""Recording containers.

Two formats are supported:

``v1`` -- what recorder <= 1.8.8 writes::

    {"n": name, "m": [ {"t":"in"|"out"|"m", "r": ms, "type":"buffer"|"string",
                        "value": [..bytes..] | "text"} ], "d": ms, "c": n, "v": 1}

``v2`` -- ``sbrec`` (this package, and Recorder.js >= 2.0)::

    {"format": "sbrec", "v": 2,
     "meta": {...},
     "frames": [ {"t": ms, "d": "in"|"out"|"inp", "k": "bin"|"txt"|"inp",
                  "b": "<base64>"          # k == bin
                  "s": "text"              # k == txt
                  "i": {...}, "e": "mouse" # k == inp
                 }, ... ],
     "marks": [...], "highlights": [...] }

A ``.sbrec`` file is either plain JSON, gzip-compressed JSON (magic 1f 8b), or
JSON-lines (``.sbrec.jsonl``: first line metadata, one frame per following
line) which is what the live proxy streams so a crash never loses the capture.

All timestamps in the file are integer milliseconds relative to the first
frame, exactly like v1 -- so old and new recordings can be compared directly.
"""

from __future__ import annotations

import base64
import gzip
import io
import json
import os
import time
from dataclasses import dataclass, field
from typing import Any, Dict, Iterable, List, Optional, Tuple, Union

FORMAT = "sbrec"
VERSION = 2

DIR_IN = "in"     # server -> client  (what replay must inject)
DIR_OUT = "out"   # client -> server  (input as the game sent it)
DIR_INP = "inp"   # extra local input recorded by the userscript (mouse/keys)


@dataclass
class Frame:
    t: int                      # ms since recording start
    d: str                      # DIR_IN / DIR_OUT / DIR_INP
    k: str                      # 'bin' | 'txt' | 'inp'
    data: Union[bytes, str, Dict[str, Any]]
    extra: Dict[str, Any] = field(default_factory=dict)

    def as_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"t": self.t, "d": self.d, "k": self.k}
        if self.k == "bin":
            out["b"] = base64.b64encode(self.data).decode("ascii")
        elif self.k == "txt":
            out["s"] = self.data
        else:
            out["e"] = self.extra.get("event", "input")
            out["i"] = self.data if isinstance(self.data, dict) else {"v": self.data}
        for key, val in self.extra.items():
            if key not in ("event",):
                out[key] = val
        return out

    @staticmethod
    def from_dict(obj: Dict[str, Any]) -> "Frame":
        k = obj.get("k") or ("bin" if "b" in obj else "txt" if "s" in obj else "inp")
        data: Union[bytes, str, Dict[str, Any]]
        if k == "bin":
            data = base64.b64decode(obj.get("b", ""))
        elif k == "txt":
            data = obj.get("s", "")
        else:
            data = obj.get("i", {})
        extra = {kk: vv for kk, vv in obj.items()
                 if kk not in ("t", "d", "k", "b", "s", "i")}
        return Frame(int(obj.get("t", 0)), obj.get("d", DIR_IN), k, data, extra)

    @property
    def is_binary(self) -> bool:
        return self.k == "bin"

    @property
    def is_text(self) -> bool:
        return self.k == "txt"

    def bytes(self) -> bytes:
        if self.k == "bin":
            return bytes(self.data)  # type: ignore[arg-type]
        if self.k == "txt":
            return str(self.data).encode("utf-8")
        return json.dumps(self.data, ensure_ascii=False).encode("utf-8")


@dataclass
class Recording:
    meta: Dict[str, Any] = field(default_factory=dict)
    frames: List[Frame] = field(default_factory=list)
    marks: List[Dict[str, Any]] = field(default_factory=list)
    highlights: List[Dict[str, Any]] = field(default_factory=list)
    source: str = ""
    raw_format: str = ""          # 'v1' | 'sbrec' | 'jsonl'

    # ---- basics ----------------------------------------------------------
    def __len__(self) -> int:
        return len(self.frames)

    @property
    def duration_ms(self) -> int:
        if not self.frames:
            return int(self.meta.get("duration_ms", 0) or 0)
        return self.frames[-1].t

    @property
    def duration(self) -> float:
        return self.duration_ms / 1000.0

    def name(self) -> str:
        return str(self.meta.get("name") or self.meta.get("n") or "recording")

    def filtered(self, directions: Iterable[str]) -> List[Frame]:
        keep = set(directions)
        return [f for f in self.frames if f.d in keep]

    def ws_frames(self) -> List[Frame]:
        """Frames that actually crossed the wire (in/out)."""
        return [f for f in self.frames if f.d in (DIR_IN, DIR_OUT)]

    def count_by_dir(self) -> Dict[str, int]:
        out: Dict[str, int] = {}
        for f in self.frames:
            out[f.d] = out.get(f.d, 0) + 1
        return out

    def slice(self, t0_ms: int, t1_ms: int, keep_absolute: bool = False
              ) -> "Recording":
        """Cut a [t0, t1] window. Timestamps are re-based unless asked not to."""
        part = [f for f in self.frames if t0_ms <= f.t <= t1_ms]
        base = t0_ms if keep_absolute else (part[0].t if part else 0)
        frames = [Frame(f.t - base, f.d, f.k, f.data, dict(f.extra)) for f in part]
        meta = dict(self.meta)
        meta["name"] = "%s @%.2fs-%.2fs" % (self.name(), t0_ms / 1000.0,
                                            t1_ms / 1000.0)
        meta["clip"] = {"from_ms": t0_ms, "to_ms": t1_ms,
                        "source": self.source,
                        "duration_ms": t1_ms - t0_ms}
        return Recording(meta, frames, [], [], self.source, FORMAT)

    # ---- io --------------------------------------------------------------
    def to_dict(self) -> Dict[str, Any]:
        meta = dict(self.meta)
        meta.setdefault("duration_ms", self.duration_ms)
        meta.setdefault("frame_count", len(self.frames))
        meta.setdefault("created", time.strftime("%Y-%m-%dT%H:%M:%SZ",
                                                 time.gmtime()))
        meta.setdefault("recorder", "sbrec/%d" % VERSION)
        return {
            "format": FORMAT,
            "v": VERSION,
            "meta": meta,
            "frames": [f.as_dict() for f in self.frames],
            "marks": self.marks,
            "highlights": self.highlights,
        }

    def save(self, path: str, compress: bool = True, indent: Optional[int] = None
             ) -> str:
        payload = json.dumps(self.to_dict(), ensure_ascii=False,
                             separators=(",", ":") if indent is None else None,
                             indent=indent).encode("utf-8")
        if compress or path.endswith(".gz"):
            payload = gzip.compress(payload, 6)
        with open(path, "wb") as fh:
            fh.write(payload)
        return path


# --------------------------------------------------------------------------
# loading
# --------------------------------------------------------------------------

def _bytes_from_v1_value(vtype: str, value: Any) -> Union[bytes, str]:
    if vtype == "buffer":
        if isinstance(value, list):
            return bytes(int(x) & 0xFF for x in value)
        if isinstance(value, str):
            return base64.b64decode(value)
        return b""
    return value if isinstance(value, str) else json.dumps(value)


def _frames_from_v1(obj: Dict[str, Any]) -> Tuple[Dict[str, Any], List[Frame]]:
    meta: Dict[str, Any] = {
        "name": obj.get("n") or obj.get("name") or "recording",
        "duration_ms": obj.get("d") or obj.get("totalDuration") or 0,
        "frame_count": obj.get("c") or obj.get("messageCount") or 0,
        "source_format": "v1",
        "recorder_version": "1.%s" % obj.get("v", 1),
    }
    frames: List[Frame] = []
    msgs = obj.get("m") or obj.get("messages") or []
    for m in msgs:
        t = int(m.get("r", m.get("relativeTime", 0)) or 0)
        kind = m.get("t", m.get("type"))
        if kind in ("m", "mousemove"):
            frames.append(Frame(t, DIR_INP, "inp",
                                {"x": m.get("x"), "y": m.get("y")},
                                {"event": "mouse",
                                 "w": m.get("w"), "h": m.get("h")}))
            continue
        direction = DIR_IN if kind in ("in", "i") else DIR_OUT
        payload_obj = m.get("data")
        if isinstance(payload_obj, dict) and "type" in payload_obj:
            vtype = payload_obj.get("type")
            value = payload_obj.get("value")
        else:
            vtype = m.get("type")
            value = m.get("value")
        if vtype in ("buffer", "B"):
            frames.append(Frame(t, direction, "bin",
                                _bytes_from_v1_value("buffer", value)))
        else:
            frames.append(Frame(t, direction, "txt",
                                _bytes_from_v1_value("string", value)
                                if not isinstance(value, str) else value))
    return meta, frames


def _load_json_lines(text: str) -> Recording:
    lines = [ln for ln in text.splitlines() if ln.strip()]
    if not lines:
        raise ValueError("empty jsonl recording")
    head = json.loads(lines[0])
    meta = head.get("meta", head)
    frames = [Frame.from_dict(json.loads(ln)) for ln in lines[1:]]
    marks = head.get("marks", [])
    return Recording(meta, frames, marks, head.get("highlights", []),
                     raw_format="jsonl")


def load(path: str) -> Recording:
    """Load a recording in any supported format."""
    with open(path, "rb") as fh:
        blob = fh.read()
    return loads(blob, source=os.path.basename(path))


def loads(blob: bytes, source: str = "") -> Recording:
    if blob[:2] == b"\x1f\x8b":
        blob = gzip.decompress(blob)
    text = blob.decode("utf-8", "replace").strip()
    if not text:
        raise ValueError("empty recording file")
    # JSON lines (streamed capture) vs one JSON document
    obj = None
    try:
        obj = json.loads(text)
    except ValueError:
        if text[0] == "{":
            rec = _load_json_lines(text)
            rec.source = source
            return rec
        raise
    if obj.get("format") == FORMAT:
        meta = obj.get("meta", {})
        frames = [Frame.from_dict(f) for f in obj.get("frames", [])]
        rec = Recording(meta, frames, obj.get("marks", []),
                        obj.get("highlights", []), source, raw_format=FORMAT)
        return rec
    # legacy v1
    meta, frames = _frames_from_v1(obj)
    rec = Recording(meta, frames, [], [], source, raw_format="v1")
    if not frames and obj.get("m"):
        raise ValueError("v1 file has messages but none could be decoded")
    return rec


# --------------------------------------------------------------------------
# writing (streaming / crash safe)
# --------------------------------------------------------------------------

class RecordingWriter:
    """Streams frames to ``<path>.part`` as JSON lines, finalises to ``.sbrec``.

    Frames are appended and flushed immediately, so killing the process (or a
    browser crash during a long capture) still leaves a readable file.
    """

    def __init__(self, path: str, meta: Optional[Dict[str, Any]] = None,
                 compress: bool = True):
        self.path = path
        self.compress = compress
        self.meta = dict(meta or {})
        self.started = time.monotonic()
        self.count = 0
        self.part_path = path + ".part"
        self._fh = open(self.part_path, "w", encoding="utf-8")
        head = {"format": FORMAT, "v": VERSION, "meta": self.meta, "marks": [],
                "streaming": True}
        self._fh.write(json.dumps(head, ensure_ascii=False) + "\n")
        self._fh.flush()

    # ---- low level -------------------------------------------------------
    def add_frame(self, frame: Frame) -> None:
        self._fh.write(json.dumps(frame.as_dict(), ensure_ascii=False,
                                  separators=(",", ":")) + "\n")
        self.count += 1
        if self.count % 32 == 0:
            self._fh.flush()

    def add(self, rel_ms: int, direction: str, payload: Union[bytes, str],
            extra: Optional[Dict[str, Any]] = None) -> None:
        if isinstance(payload, (bytes, bytearray, memoryview)):
            frame = Frame(int(rel_ms), direction, "bin", bytes(payload),
                          dict(extra or {}))
        else:
            frame = Frame(int(rel_ms), direction, "txt", payload,
                          dict(extra or {}))
        self.add_frame(frame)

    def add_input(self, rel_ms: int, event: str,
                  data: Dict[str, Any]) -> None:
        self.add_frame(Frame(int(rel_ms), DIR_INP, "inp", data,
                             {"event": event}))

    def mark(self, rel_ms: int, label: str, kind: str = "manual") -> None:
        self.add_frame(Frame(int(rel_ms), DIR_INP, "inp",
                             {"label": label}, {"event": "mark", "kind": kind}))

    def rel_now(self) -> int:
        return int((time.monotonic() - self.started) * 1000)

    # ---- finish ----------------------------------------------------------
    def close(self, extra_meta: Optional[Dict[str, Any]] = None) -> str:
        try:
            self._fh.flush()
            self._fh.close()
        except Exception:
            pass
        rec = load(self.part_path)
        rec.meta.update(self.meta)
        rec.meta.update(extra_meta or {})
        rec.meta["streaming"] = False
        rec.meta["frame_count"] = len(rec.frames)
        rec.meta["duration_ms"] = rec.duration_ms
        rec.save(self.path, compress=self.compress)
        try:
            os.unlink(self.part_path)
        except OSError:
            pass
        return self.path


def v1_to_v2(src: str, dst: Optional[str] = None, compress: bool = True) -> str:
    rec = load(src)
    dst = dst or (os.path.splitext(src)[0] + ".sbrec")
    return rec.save(dst, compress=compress)


def summarize(rec: Recording) -> Dict[str, Any]:
    counts = rec.count_by_dir()
    size = 0
    for f in rec.frames:
        if f.k == "bin":
            size += len(f.data)  # type: ignore[arg-type]
        elif f.k == "txt":
            size += len(str(f.data))
    return {
        "name": rec.name(),
        "format": rec.raw_format or FORMAT,
        "duration_s": round(rec.duration, 2),
        "frames": len(rec.frames),
        "in": counts.get(DIR_IN, 0),
        "out": counts.get(DIR_OUT, 0),
        "input_events": counts.get(DIR_INP, 0),
        "payload_kb": round(size / 1024.0, 1),
        "meta": rec.meta,
    }

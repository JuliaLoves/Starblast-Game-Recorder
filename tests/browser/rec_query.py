"""Быстрые запросы к записанному .sbrec из браузерных тестов.

Использование: ``python3 tests/browser/rec_query.py <file> [что]``

Печатает JSON-строку. Из ``run.js`` вызывается так, чтобы не тащить в JS
разбор gzip/JSON и не зависеть от ``python -m sbrec`` CLI:

    python3 tests/browser/rec_query.py out.sbrec welcomes   -> 2
    python3 tests/browser/rec_query.py out.sbrec summary    -> {...}
"""

from __future__ import annotations

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(
    os.path.abspath(__file__)))))

from sbrec import protocol as P          # noqa: E402
from sbrec import recording as R        # noqa: E402


def is_welcome(frame) -> bool:
    if frame.k != "txt":
        return False
    try:
        info = P.decode_text(str(frame.data))
    except Exception:
        return False
    return info.get("kind") == "control" and info.get("name") == "welcome"


def summary(path: str) -> dict:
    rec = R.load(path)
    ins = [f for f in rec.frames if f.d == "in"]
    outs = [f for f in rec.frames if f.d == "out"]
    return {
        "frames": len(rec.frames),
        "in": len(ins),
        "out": len(outs),
        "welcomes": sum(1 for f in rec.frames if is_welcome(f)),
        "duration_ms": rec.duration_ms,
        "bootstrap": bool(rec.meta.get("bootstrap")),
        "compressed": open(path, "rb").read(2) == b"\x1f\x8b",
        "format": rec.meta.get("format"),
    }


def main(argv) -> int:
    if len(argv) < 2:
        print("usage: rec_query.py <file> [welcomes|summary]", file=sys.stderr)
        return 2
    path = argv[1]
    what = argv[2] if len(argv) > 2 else "summary"
    data = summary(path)
    print(data.get(what, "") if what != "summary" else json.dumps(data))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))

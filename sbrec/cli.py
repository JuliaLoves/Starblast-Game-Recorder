"""Command line entry point: ``python -m sbrec ...``.

The Python side is a *verification bench* for the userscript: it decodes the
same bytes, replays the same stream, and models the same playback algorithm,
so bugs in the JS recorder can be reproduced and measured without guessing.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from typing import List, Optional

from . import clips as C
from . import moments as M
from . import packetgen as G
from . import playback as PB
from . import protocol as P
from . import recording as R
from . import report as REP
from .state import analyze


def _p(msg: str = "") -> None:
    print(msg)


def _human(ms: int) -> str:
    s = ms / 1000.0
    if s < 60:
        return "%.2fs" % s
    return "%d:%05.2f" % (int(s // 60), s % 60)


# --------------------------------------------------------------------------
# commands
# --------------------------------------------------------------------------

def cmd_info(args) -> int:
    rec = R.load(args.file)
    info = R.summarize(rec)
    _p("файл      : %s" % args.file)
    _p("формат    : %s" % info["format"])
    _p("название  : %s" % info["name"])
    _p("длит.     : %s (%d ms)" % (_human(rec.duration_ms), rec.duration_ms))
    _p("кадры     : %d (in=%d out=%d input=%d)" %
       (info["frames"], info["in"], info["out"], info["input_events"]))
    _p("нагрузка  : %.1f KB" % info["payload_kb"])
    kfs = PB.keyframes(rec)
    _p("keyframes : %s" % ", ".join("%s@%s" % (k["kind"], _human(k["t"]))
                                    for k in kfs[:6]))
    if rec.meta:
        _p("мета:")
        for k, v in rec.meta.items():
            _p("   %-14s %s" % (k, v))
    return 0


def cmd_validate(args) -> int:
    rec = R.load(args.file)
    checks = PB.validate(rec)
    bad = 0
    for c in checks:
        mark = "OK  " if c.ok else ("FAIL" if c.severity == "error" else "WARN")
        if not c.ok and c.severity == "error":
            bad += 1
        _p("[%s] %-16s %s" % (mark, c.name, c.message))
        if not c.ok and c.fix:
            _p("       → %s" % c.fix)
    _p()
    _p("итог: %d ошибок, %d предупреждений" %
       (bad, sum(1 for c in checks if not c.ok and c.severity != "error")))
    return 1 if bad else 0


def cmd_playback(args) -> int:
    rec = R.load(args.file)
    rep = PB.report(rec)
    _p("=== движок 1.8.8 (текущий юзерскрипт) ===")
    for k, v in rep["v1"].items():
        if k == "notes":
            for n in v:
                _p("   · %s" % n)
        else:
            _p("   %-16s %s" % (k, v))
    _p()
    _p("=== движок 2.x (исправленный) ===")
    for k, v in rep["v2"].items():
        if k == "notes":
            for n in v:
                _p("   · %s" % n)
        else:
            _p("   %-16s %s" % (k, v))
    _p()
    _p("keyframes: %s" % ", ".join("%s@%s" % (k["kind"], _human(k["t"]))
                                   for k in rep["keyframes"]))
    return 0


def cmd_analyze(args) -> int:
    rec = R.load(args.file)
    an = analyze(rec)
    d = an.as_dict()
    _p("Запись: %s (%s)" % (d["name"], _human(rec.duration_ms)))
    _p("Режим : %s   локальный игрок: %s" %
       (d["mode"] or "—", d["local_player"]))
    _p()
    _p("Игроки:")
    for s in d["ships"]:
        _p("  #%-3d %-14s %-14s счёт=%-6d у=%d с=%d ур=%d" %
           (s["id"], s["name"][:14], s["ship"][:14], s["score"], s["kills"],
            s["deaths"], s["level"]))
    _p()
    hist = d["packet_histogram"]
    _p("Пакеты: " + ", ".join("%s=%d" % (k, v) for k, v in
                              list(hist.items())[:12]))
    dg = d["diagnostics"]
    _p("Диагностика: битых=%d, тики-назад=%d, разрывов=%d, тик/с=%s" %
       (dg["truncated"], dg["tick_backwards"], len(dg["gaps"]),
        dg["estimated_tick_rate"] or "—"))
    _p()
    _p("Проверки:")
    for c in PB.validate(rec):
        _p("  [%s] %s" % ("ok" if c.ok else c.severity, c.message))
    if args.json:
        with open(args.json, "w", encoding="utf-8") as fh:
            json.dump(d, fh, ensure_ascii=False, indent=1)
        _p("\nJSON: %s" % args.json)
    if args.html:
        mts = M.detect(an)
        REP.build(rec, an, mts, args.html)
        _p("HTML: %s" % args.html)
    return 0


def cmd_moments(args) -> int:
    rec = R.load(args.file)
    an = analyze(rec)
    mts = M.detect(an, pre_roll_ms=args.pre * 1000,
                   post_roll_ms=args.post * 1000)
    if args.min_score:
        mts = [m for m in mts if m.score >= args.min_score]
    for m in M.top(mts, args.top):
        _p("%8s  %-18s %-28s %5.1f  %s" %
           (_human(m.anchor), m.kind, m.title[:28], m.score, m.detail))
    _p()
    _p("всего: %d; по типам: %s" %
       (len(mts), ", ".join("%s×%d" % kv for kv in M.summary(mts).items())))
    if args.json:
        with open(args.json, "w", encoding="utf-8") as fh:
            json.dump([m.as_dict() for m in mts], fh, ensure_ascii=False,
                      indent=1)
        _p("JSON: %s" % args.json)
    if args.clips:
        ranges = M.merge_ranges(mts, args.merge * 1000, args.max_clips)
        specs = C.from_moment_ranges(ranges)
        os.makedirs(args.clips, exist_ok=True)
        for name, clip in C.cut_many(rec, specs, playable=args.keyframe):
            out = os.path.join(args.clips, name + ".sbrec")
            clip.save(out, compress=True)
            _p("клип: %s (%s, %d кадров)" % (out, _human(clip.duration_ms),
                                             len(clip.frames)))
    return 0


def cmd_clip(args) -> int:
    rec = R.load(args.file)
    if args.auto:
        an = analyze(rec)
        mts = M.detect(an)
        ranges = M.merge_ranges(mts, args.merge * 1000, args.max_clips)
        specs = C.from_moment_ranges(ranges)
    else:
        if not args.range:
            _p("нужен --range 12.5-20 или --auto")
            return 2
        specs = [C.parse_range(r) for r in args.range]
    if args.out and len(specs) == 1:
        clip = C.cut(rec, specs[0], playable=args.keyframe)
        clip.save(args.out, compress=not args.plain)
        _p("сохранено: %s (%s, %d кадров, standalone=%s)" %
           (args.out, _human(clip.duration_ms), len(clip.frames),
            args.keyframe))
        return 0
    outdir = args.outdir or "clips"
    os.makedirs(outdir, exist_ok=True)
    for name, clip in C.cut_many(rec, specs, playable=args.keyframe):
        out = os.path.join(outdir, name + ".sbrec")
        clip.save(out, compress=not args.plain)
        _p("клип: %s (%s)" % (out, _human(clip.duration_ms)))
    return 0


def cmd_convert(args) -> int:
    rec = R.load(args.file)
    out = args.out or (os.path.splitext(args.file)[0] + ".sbrec")
    rec.meta.setdefault("converted_from", rec.raw_format or "unknown")
    rec.save(out, compress=not args.plain)
    _p("%s → %s (%d кадров, %s)" % (args.file, out, len(rec.frames),
                                    "gzip" if not args.plain else "plain"))
    return 0


def cmd_report(args) -> int:
    rec = R.load(args.file)
    an = analyze(rec)
    mts = M.detect(an)
    out = args.out or (os.path.splitext(args.file)[0] + "_report.html")
    REP.build(rec, an, mts, out)
    _p("отчёт: %s (%d моментов)" % (out, len(mts)))
    return 0


def cmd_demo(args) -> int:
    rec = G.make_demo(duration_s=args.seconds, mode=args.mode)
    out = args.out or "demo.sbrec"
    rec.save(out, compress=not args.plain)
    _p("демо-запись: %s (%d кадров, %s)" % (out, len(rec.frames),
                                            _human(rec.duration_ms)))
    if args.v1:
        v1 = out.replace(".sbrec", "_v1.json")
        with open(v1, "w", encoding="utf-8") as fh:
            json.dump(G.to_v1_dict(rec), fh)
        _p("v1-версия (для проверки загрузчика): %s" % v1)
    return 0


def cmd_packet(args) -> int:
    data = args.hex
    if os.path.exists(data):
        blob = open(data, "rb").read()
    else:
        blob = bytes.fromhex(data.replace(" ", "").replace("0x", ""))
    for pk in P.all_packets(blob):
        _p("%s (type=%d, %d байт)%s" % (pk.name, pk.type, pk.size,
                                        "" if pk.ok else "  ОШИБКА: " + pk.error))
        for k, v in pk.fields.items():
            _p("   %-18s %s" % (k, v))
        for ch in pk.children:
            _p("   └ %s type=%d" % (ch.name, ch.type))
    return 0


def cmd_live(args) -> int:
    from .live import LiveCapture
    cap = LiveCapture(mode=args.mode, game_id=args.game_id,
                      spectate=not args.play, follow=args.follow)
    try:
        cap.run(seconds=args.seconds, out=args.out,
                auto_clips=args.clips, quiet=args.quiet)
    except KeyboardInterrupt:
        _p("\nостановлено пользователем")
    return 0


# --------------------------------------------------------------------------

def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        prog="sbrec",
        description="Starblast Game Recorder — стенд проверки записи/воспроизведения")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("info", help="сводка по файлу")
    p.add_argument("file")
    p.set_defaults(func=cmd_info)

    p = sub.add_parser("analyze", help="разобрать поток как настоящий клиент")
    p.add_argument("file")
    p.add_argument("--json")
    p.add_argument("--html")
    p.set_defaults(func=cmd_analyze)

    p = sub.add_parser("validate", help="проверить пригодность к реплею")
    p.add_argument("file")
    p.set_defaults(func=cmd_validate)

    p = sub.add_parser("playback", help="сравнить движок 1.8.8 и 2.x")
    p.add_argument("file")
    p.set_defaults(func=cmd_playback)

    p = sub.add_parser("moments", help="найти яркие моменты")
    p.add_argument("file")
    p.add_argument("--top", type=int, default=15)
    p.add_argument("--pre", type=float, default=4.0)
    p.add_argument("--post", type=float, default=2.5)
    p.add_argument("--merge", type=float, default=1.5)
    p.add_argument("--max-clips", type=int, default=20)
    p.add_argument("--min-score", type=float, default=0.0)
    p.add_argument("--json")
    p.add_argument("--clips", help="каталог для нарезки клипов")
    p.add_argument("--keyframe", action="store_true",
                   help="клипы от ближайшего keyframe (самостоятельные)")
    p.set_defaults(func=cmd_moments)

    p = sub.add_parser("clip", help="нарезать клипы")
    p.add_argument("file")
    p.add_argument("--range", action="append")
    p.add_argument("--auto", action="store_true")
    p.add_argument("--keyframe", action="store_true")
    p.add_argument("--plain", action="store_true")
    p.add_argument("--merge", type=float, default=1.5)
    p.add_argument("--max-clips", type=int, default=20)
    p.add_argument("-o", "--out")
    p.add_argument("--outdir")
    p.set_defaults(func=cmd_clip)

    p = sub.add_parser("convert", help="v1 → sbrec v2")
    p.add_argument("file")
    p.add_argument("-o", "--out")
    p.add_argument("--plain", action="store_true")
    p.set_defaults(func=cmd_convert)

    p = sub.add_parser("report", help="HTML-отчёт")
    p.add_argument("file")
    p.add_argument("-o", "--out")
    p.set_defaults(func=cmd_report)

    p = sub.add_parser("demo", help="сгенерировать демо-запись")
    p.add_argument("-o", "--out")
    p.add_argument("--seconds", type=float, default=90)
    p.add_argument("--mode", default="team")
    p.add_argument("--plain", action="store_true")
    p.add_argument("--v1", action="store_true")
    p.set_defaults(func=cmd_demo)

    p = sub.add_parser("packet", help="декодировать hex одного пакета")
    p.add_argument("hex")
    p.set_defaults(func=cmd_packet)

    p = sub.add_parser("live", help="записать реальную игру (spectator)")
    p.add_argument("--mode")
    p.add_argument("--game-id", type=int)
    p.add_argument("--seconds", type=float, default=60)
    p.add_argument("--play", action="store_true",
                   help="не спектатор (корабль без управления — для тестов)")
    p.add_argument("--follow", help="следить за игроком по имени")
    p.add_argument("--clips", action="store_true", default=False,
                   help="нарезать клипы по моментам после записи")
    p.add_argument("--quiet", action="store_true")
    p.add_argument("-o", "--out", default="live.sbrec")
    p.set_defaults(func=cmd_live)

    return ap


def main(argv: Optional[List[str]] = None) -> int:
    ap = build_parser()
    args = ap.parse_args(argv)
    try:
        return args.func(args)
    except FileNotFoundError as exc:
        _p("файл не найден: %s" % exc)
        return 2
    except (ValueError, KeyError) as exc:
        _p("ошибка: %s" % exc)
        return 2


if __name__ == "__main__":
    sys.exit(main())

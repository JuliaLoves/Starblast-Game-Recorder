"""Self-checks for the verification bench (``python3 -m unittest discover``)."""

from __future__ import annotations

import json
import os
import socket
import struct
import sys
import tempfile
import threading
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from sbrec import clips as C          # noqa: E402
from sbrec import moments as M        # noqa: E402
from sbrec import packetgen as G      # noqa: E402
from sbrec import playback as PB      # noqa: E402
from sbrec import protocol as P       # noqa: E402
from sbrec import recording as R      # noqa: E402
from sbrec import ws                  # noqa: E402
from sbrec.state import analyze       # noqa: E402


class ProtocolTests(unittest.TestCase):
    def test_ship_status_roundtrip(self):
        raw = P.encode_ship_status(
            7, alive=True, up=True, lives=2, hue=170, server_tick=12345,
            last_tick=12344, angle=90, ship_type=11, x=1.5, y=-2.25,
            vx=10.0, vy=-4.0, rot=0.5, angular_velocity=0.1, stun=0,
            rank=3, shield=88, generator=77, crystals=4, score=1500,
            levels=0x0102, glide=True, invulnerable=True)
        pk = P.decode_packet(raw)
        self.assertTrue(pk.ok, pk.error)
        self.assertEqual(pk.type, 0)
        self.assertEqual(pk.size, 56)
        f = pk.fields
        self.assertEqual(f["ship_id"], 7)
        self.assertTrue(f["alive"] and f["up"])
        self.assertEqual(f["lives"], 2)
        self.assertEqual(f["ship_type"], 11)
        self.assertEqual(f["ship_name"], "FuryStar")
        self.assertAlmostEqual(f["x"], 1.5, places=3)
        self.assertAlmostEqual(f["vy"], -4.0, places=3)
        self.assertEqual(f["score"], 1500)
        self.assertEqual(f["rank"], 3)
        self.assertTrue(f["glide"] and f["invulnerable"])

    def test_kill_packet(self):
        raw = P.encode_kill(victim=3, killer=1, bonus=42, score=900,
                            revenge=True, rank=5)
        pk = P.decode_packet(raw)
        self.assertTrue(pk.ok)
        self.assertEqual(pk.fields["victim_id"], 3)
        self.assertEqual(pk.fields["killer_id"], 1)
        self.assertEqual(pk.fields["bonus_points"], 42)
        self.assertTrue(pk.fields["revenge"])
        self.assertEqual(pk.fields["killer_score"], 900)

    def test_scoreboard(self):
        rows = [{"ship_id": 1, "nx": -5, "ny": 7, "alive": True, "level": 3,
                 "score": 1234, "ship_model": 11},
                {"ship_id": 2, "nx": 1, "ny": 2, "alive": False, "level": 1,
                 "score": 20, "ship_model": 2}]
        pk = P.decode_packet(P.encode_scoreboard(rows, survival=True))
        self.assertTrue(pk.ok)
        self.assertEqual(pk.type, 201)
        self.assertEqual(pk.fields["alive_count"], 1)
        first = pk.fields["ships"][0]
        self.assertEqual(first["score"], 1234)
        self.assertEqual(first["level"], 3)
        self.assertEqual(first["nx"], -5)

    def test_batch_unwrap(self):
        a = P.encode_ship_status(1, server_tick=1)
        b = P.encode_kill(2, 1)
        c = P.encode_chat(1, "hi")
        frame = P.encode_batch([a, b, c])
        wrapper = P.decode_packet(frame)
        self.assertEqual(wrapper.type, 255)
        self.assertEqual(wrapper.fields["count"], 3)
        flat = P.decode_binary(frame)
        self.assertEqual([p.type for p in flat], [0, 150, 240])
        self.assertEqual(flat[2].fields["text"], "hi")

    def test_chat_latin1(self):
        pk = P.decode_packet(P.encode_chat(2, "privet"))
        self.assertEqual(pk.fields["text"], "privet")
        # the wire format is one byte per char: non-latin1 is replaced
        pk2 = P.decode_packet(P.encode_chat(2, "привет"))
        self.assertEqual(len(pk2.fields["text"]), 6)

    def test_truncated_is_safe(self):
        raw = P.encode_ship_status(1)[:20]
        pk = P.decode_packet(raw)
        self.assertFalse(pk.ok)
        self.assertIn("truncated", pk.error)
        self.assertEqual(pk.raw, raw)

    def test_unknown_type(self):
        pk = P.decode_packet(bytes([0xEE, 1, 2, 3]))
        self.assertFalse(pk.ok)
        self.assertTrue(pk.name.startswith("unknown"))

    def test_status_roundtrip(self):
        s = P.encode_status(123, up=True, alive=True, glide=True,
                            strafe_left=True)
        d = P.decode_status(s)
        self.assertEqual(d["angle"], 123)
        self.assertTrue(d["up"] and d["glide"] and d["strafe_left"])
        self.assertFalse(d["strafe_right"])

    def test_text_classification(self):
        self.assertEqual(P.decode_text("ping")["kind"], "ping")
        self.assertEqual(P.decode_text('{"name":"welcome","data":{}}')["name"],
                         "welcome")
        self.assertEqual(P.decode_text("12345")["kind"], "status")
        self.assertEqual(P.decode_text("hello world")["kind"], "text")


class RecordingTests(unittest.TestCase):
    def setUp(self):
        self.rec = G.make_demo(12.0, seed=3)
        self.tmp = tempfile.mkdtemp()

    def test_save_load_v2(self):
        path = os.path.join(self.tmp, "a.sbrec")
        self.rec.save(path, compress=True)
        back = R.load(path)
        self.assertEqual(len(back.frames), len(self.rec.frames))
        self.assertEqual(back.frames[0].t, self.rec.frames[0].t)
        self.assertEqual(back.frames[0].bytes(), self.rec.frames[0].bytes())
        self.assertEqual(back.raw_format, "sbrec")

    def test_plain_json(self):
        path = os.path.join(self.tmp, "a.json")
        self.rec.save(path, compress=False)
        back = R.load(path)
        self.assertEqual(len(back.frames), len(self.rec.frames))

    def test_v1_loader(self):
        path = os.path.join(self.tmp, "v1.json")
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(G.to_v1_dict(self.rec), fh)
        back = R.load(path)
        self.assertEqual(back.raw_format, "v1")
        self.assertGreater(len(back.frames), 10)
        self.assertTrue(any(f.k == "bin" for f in back.frames))
        self.assertTrue(any(f.k == "txt" for f in back.frames))

    def test_streaming_writer(self):
        path = os.path.join(self.tmp, "stream.sbrec")
        w = R.RecordingWriter(path, {"name": "stream"})
        w.add(0, "in", b"\x00\x01\x02")
        w.add(10, "txt" if False else "out", '{"name":"say","data":"x"}')
        w.add(20, "in", b"\x00")
        w.close()
        back = R.load(path)
        self.assertEqual(len(back.frames), 3)
        self.assertEqual(back.meta["name"], "stream")
        self.assertFalse(os.path.exists(path + ".part"))

    def test_slice(self):
        part = self.rec.slice(3000, 6000)
        self.assertLessEqual(part.duration_ms, 3000)
        self.assertEqual(part.frames[0].t, 0)
        self.assertEqual(part.meta["clip"]["from_ms"], 3000)


class AnalysisTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.rec = G.make_demo(45.0, seed=11)
        cls.an = analyze(cls.rec)

    def test_ships(self):
        self.assertGreaterEqual(len(self.an.world.ships), 4)
        self.assertEqual(self.an.world.local_id, 1)

    def test_kills_found(self):
        kills = [e for e in self.an.events if e.kind == "kill"]
        self.assertGreater(len(kills), 2)
        self.assertTrue(all("victim" in e.data for e in kills))

    def test_no_broken_packets(self):
        self.assertEqual(self.an.world.diag.truncated, 0)
        self.assertEqual(self.an.world.diag.unknown_types, {})

    def test_tick_rate(self):
        self.assertAlmostEqual(self.an.world.diag.estimated_tick_rate, 20.0,
                               delta=3.0)

    def test_playable(self):
        self.assertTrue(self.an.sounds_playable)

    def test_report_dict(self):
        d = self.an.as_dict()
        self.assertTrue(d["ships"])
        self.assertIn("ship_status", d["packet_histogram"])

    def test_html_report(self):
        from sbrec import report as REP
        html = REP.build(self.rec, self.an, M.detect(self.an))
        self.assertIn("sbrec", html)
        self.assertNotIn("{title}", html)
        self.assertIn("window.__DATA__", html)


class MomentTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.rec = G.make_demo(60.0, seed=5)
        cls.an = analyze(cls.rec)
        cls.mts = M.detect(cls.an)

    def test_finds_kills(self):
        kinds = {m.kind for m in self.mts}
        self.assertIn("double_kill", kinds)
        self.assertTrue(any(k.endswith("kill") for k in kinds))

    def test_windows_inside_recording(self):
        for m in self.mts:
            self.assertGreaterEqual(m.t0, 0)
            self.assertLessEqual(m.t1, self.rec.duration_ms)
            self.assertLessEqual(m.t0, m.anchor)

    def test_merge_ranges(self):
        ranges = M.merge_ranges(self.mts, 1500, 5)
        self.assertTrue(ranges)
        self.assertLessEqual(len(ranges), 5)
        for a, b in zip(ranges, ranges[1:]):
            self.assertLessEqual(a["t0"], b["t0"])
            self.assertGreaterEqual(b["t0"], a["t0"])

    def test_top_sorted(self):
        top = M.top(self.mts, 5)
        scores = [m.score for m in top]
        self.assertEqual(scores, sorted(scores, reverse=True))


class ClipTests(unittest.TestCase):
    def test_partial_and_playable(self):
        rec = G.make_demo(30.0, seed=2)
        spec = C.ClipSpec(20000, 24000, "test")
        partial = C.cut(rec, spec)
        playable = C.cut(rec, spec, playable=True)
        self.assertLess(len(partial.frames), len(playable.frames))
        self.assertGreater(len(partial.frames), 0)
        self.assertEqual(playable.frames[0].t, 0)
        self.assertTrue(playable.meta["clip"]["playable_standalone"])

    def test_parse_range(self):
        spec = C.parse_range("12.5-20")
        self.assertEqual((spec.t0, spec.t1), (12500, 20000))
        with self.assertRaises(ValueError):
            C.parse_range("20-10")


class PlaybackTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.rec = G.make_demo(20.0, seed=9)

    def test_v1_double_delivery(self):
        sim = PB.simulate_v1(self.rec)
        self.assertEqual(sim.duplicates, len(sim.delivered))
        self.assertTrue(sim.local_bound)

    def test_v2_no_duplicates(self):
        sim = PB.simulate_v2(self.rec)
        self.assertEqual(sim.duplicates, 0)
        self.assertTrue(sim.local_bound)

    def test_pause_burst(self):
        sim = PB.simulate_v1(self.rec, pause=(5000, 3000))
        self.assertGreater(sim.burst_after_pause, 0)

    def test_seek_needs_keyframe(self):
        self.assertFalse(PB.simulate_v1(self.rec, seek_to_ms=10000).seek_state_ok)
        self.assertTrue(PB.simulate_v2(self.rec, seek_to_ms=10000).seek_state_ok)

    META = {"format": "sbrec", "v": 2, "name": "t",
            "bootstrap": True, "started_at": 0}

    def test_reconnect_is_not_tick_reset(self):
        """Переподключение (новый welcome, тики с нуля) — не «скачок назад»."""
        def seg(t0, ticks):
            frames = [R.Frame(t0, 'in', 'txt',
                              '{"name":"welcome","data":{"player_id":1}}',
                              dict())]
            for i, tk in enumerate(ticks):
                data = P.encode_batch([P.encode_ship_status(
                    1, server_tick=tk, last_tick=tk, x=float(i), y=1.0)])
                frames.append(R.Frame(t0 + 50 * (i + 1), 'in', 'bin',
                                      data, dict()))
            return frames

        # одна сессия без реконнекта: тики 1000..1019
        one = R.Recording(dict(self.META), seg(0.0, range(1000, 1020)),
                          [], [], "", "sbrec")
        self.assertTrue({c.name: c for c in PB.validate(one)}
                        ["server_ticks"].ok)

        # две сессии: после welcome тики снова с 1000 — тоже валидно
        two = R.Recording(dict(self.META),
                          seg(0.0, range(1000, 1020)) +
                          seg(1200.0, range(1000, 1020)),
                          [], [], "", "sbrec")
        checks = {c.name: c for c in PB.validate(two)}
        self.assertTrue(checks["server_ticks"].ok,
                        checks["server_ticks"].message)

        # а внутри одной сессии скачок назад по-прежнему ловится
        bad = R.Recording(dict(self.META),
                          seg(0.0, [1000, 1100, 1050]), [], [], "", "sbrec")
        self.assertFalse({c.name: c for c in PB.validate(bad)}
                         ["server_ticks"].ok)

    def test_validate_flags_missing_bootstrap(self):
        mid = self.rec.slice(6000, 12000)
        checks = {c.name: c for c in PB.validate(mid)}
        self.assertFalse(checks["bootstrap"].ok)

    def test_keyframes(self):
        kfs = PB.keyframes(self.rec)
        self.assertEqual(kfs[0]["kind"], "start")
        self.assertTrue(any(k["kind"] == "hard" for k in kfs))


class WSTests(unittest.TestCase):
    """Loopback test of the hand-rolled WebSocket (both directions)."""

    def _server(self, ready, result):
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind(("127.0.0.1", 0))
        srv.listen(1)
        result["port"] = srv.getsockname()[1]
        ready.set()
        conn, _ = srv.accept()
        head = ws.read_request_head(conn)
        link = ws.accept(conn, head)
        link.send_text("welcome")
        link.send_binary(b"\xff\x02\x00\x00")
        link.send_ping()
        for kind, payload in link.messages(timeout=2.0):
            result["got"] = (kind, payload)
            break
        result["in"] = link.frames_in
        link.close()
        srv.close()

    def test_roundtrip(self):
        ready = threading.Event()
        result = {}
        t = threading.Thread(target=self._server, args=(ready, result),
                             daemon=True)
        t.start()
        ready.wait(3)
        conn = ws.connect("ws://127.0.0.1:%d/" % result["port"], timeout=3)
        msgs = []
        for kind, payload in conn.messages(timeout=2.0):
            msgs.append((kind, payload))
            if kind == "binary":
                conn.send_text("hello")
                break
        self.assertEqual(msgs[0], ("text", b"welcome"))
        self.assertEqual(msgs[1], ("binary", b"\xff\x02\x00\x00"))
        t.join(3)
        self.assertEqual(result["got"], ("text", b"hello"))


if __name__ == "__main__":
    unittest.main(verbosity=2)

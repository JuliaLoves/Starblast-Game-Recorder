## File format

JSON `sbrec v2`: metadata, base64 frames, marks and gzip — 3–5× smaller than the raw stream. Older `v1` files still import.

```jsonc
{
  "format": "sbrec", "v": 2,
  "meta": { "server": "eu-11.starblast.io:5566", "mode": "survival",
            "duration_ms": 41230, "frame_count": 1240, "bootstrap": true,
            "recorded_by": "Recorder.js 2.0.1" },
  "frames": [ { "t": 0, "d": "out", "k": "txt", "s": "{...ojct:4...}" },
              { "t": 34, "d": "in", "k": "bin", "b": "AAECAwQ..." } ],
  "marks": [ { "t": 4100, "kind": "kill", "label": "Kill" } ]
}
```

**Password-protected** files keep the same `sbrec` format, but the frames are replaced by an envelope:

```jsonc
{ "format": "sbrec", "v": 2,
  "enc": { "alg": "AES-GCM", "kdf": "PBKDF2", "hash": "SHA-256",
           "iter": 250000, "salt": "…", "iv": "…", "gz": true },
  "data": "…base64 ciphertext…" }
```

## How replay works

A frame is delivered at its recorded timestamp relative to the moment the socket opens; the local ship is bound by the `entered` frame; the stream is delta-coded, so seeking reloads the page and fast-forwards to a keyframe. Pause and speed never "catch up" afterwards: the position comes from an absolute clock and the epoch is recomputed.

## Limitations

- Only what the server sent is recorded — this is not a video, so the game client is needed to play it back.
- Seeking takes a couple of seconds (reload + fast-forward).
- After a big game update, older recordings may not replay.

## Changelog

- **2.0.1** — password-protected recordings (AES-GCM + PBKDF2), dialogs moved into an overlay, code comments in English.
- **2.0** — recording from any moment, self-starting replay, minimal collapsible UI on Remix Icon, modifier-free hotkeys.
- **1.8.8** — basic stream recording and replay.

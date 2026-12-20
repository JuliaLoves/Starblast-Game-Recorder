# Starblast Game Recorder

[![Русский](https://img.shields.io/badge/язык-Русский-red)](README.ru.md)
[![version](https://img.shields.io/badge/version-2.0.1-37f28d)](Recorder.js)
[![Tampermonkey](https://img.shields.io/badge/Tampermonkey-userscript-black)](Recorder.js)
[![dependencies](https://img.shields.io/badge/dependencies-none-brightgreen)](Recorder.js)
[![license](https://img.shields.io/badge/license-GPL--3.0-blue)](LICENSE)

A single-file userscript for [starblast.io](https://starblast.io): it **always records** the game
stream into a ring buffer, lets you grab a clip of the last seconds at any moment, marks kills,
deaths and levels automatically, and then **replays a recording deterministically** — the same
bytes, in the same order, with the game opening itself.

## Why it is not "just a video"

The recorder works at the **protocol level**: it keeps the WebSocket frames exactly as the server
sent them (binary types included, never converted to Blob) plus your input events. A replay feeds
that stream back into the game client, so the game plays *itself* — no screen capture, no server
needed, no quality loss, and the file is a few hundred kilobytes instead of a gigabyte of video.

## Features

- **Always-on ring buffer** — recording starts with the page. Default window is 2 minutes
  (30 s … 30 min in settings), so a clip is always already recorded when something cool happens.
- **Clip the last N seconds** — one click or `F3`; clips live in memory, can be replayed
  instantly or downloaded.
- **Record from this moment** (`F4`) — the buffer is trimmed at the current frame, timing restarts
  from zero, while the join/welcome/entered frames are kept aside and injected into the file, so a
  replay of that clip still enters the world.
- **Self-starting replay** — the recorder finds and presses “Play” (and the mode card in the lobby)
  on its own, and the lobby works without network while a replay is armed.
- **Moments** — kills, multikills, deaths, level-ups, aliens, waves, station modules, chat mentions:
  they are parsed from the protocol and become markers with colours and timecodes.
- **Human-readable format** — JSON `sbrec v2` with metadata, base64 frames and gzip (3–5×
  smaller), plus import of the old `v1` files.
- **Password-locked recordings** — save the file encrypted (AES-GCM with a PBKDF2-derived key): an
  encrypted file asks for the password on import and contains no plain JSON. The password is never
  stored anywhere.
- **Privacy** — `ecp_key`, `ecp_custom` and `steamid` are stripped from the join frame; player names
  can be masked optionally.
- **Minimal UI that gets out of the way** — a small pill in the corner, three-state: collapsed,
  expanded, and *invisible for the mouse* while the game holds pointer lock; the panel can be
  dragged anywhere and remembers its position.
- **Remix Icon** glyphs from the jsDelivr CDN with a built-in SVG fallback of the same glyphs.
- **Nothing bulky in the panel** — anything that would eat interface space (password prompt,
  confirmations) opens in a small overlay dialog instead.

<!-- screenshots: add yours here -->

## Install

1. Install [Tampermonkey](https://www.tampermonkey.net/) (or Violentmonkey).
2. Tampermonkey → **Create a new script** → replace everything with the contents of
   [`Recorder.js`](Recorder.js) → save (`Ctrl+S`).
3. Open <https://starblast.io> — recording is already running.

No build step, no dependencies: the script only uses what the browser already has (WebSocket,
`CompressionStream`, IndexedDB, Blob, WebCrypto).

## Hotkeys

The game already uses `Shift`, `Ctrl`, `Alt`, `R`, `C`, `V`, `U`, `W`, `Z`, `Tab`, `Esc`, the number
row and almost every latin letter (chat commands), so all combinations with modifiers would
interfere with combat. The recorder therefore uses only keys the game ignores:

| Key | Action |
|---|---|
| `~` (backquote) or `F2` | show / collapse the panel |
| `F3` | clip of the last N seconds |
| `F4` | start recording from this moment |
| `F9` | replay the loaded recording (the game opens itself) |

Everything is also available with the mouse in the panel.

## File format

```jsonc
{
  "format": "sbrec",
  "v": 2,
  "meta": {
    "server": "eu-11.starblast.io:5566",
    "mode": "survival",
    "local_id": 7,
    "duration_ms": 41230,
    "frame_count": 1240,
    "bootstrap": true,          // join/welcome/entered are present
    "player": "player",         // masked when "hide names" is on
    "recorded_by": "Recorder.js 2.0.1",
    "stats": { "in": 980, "out": 240, "input": 20, "kills": 7, "deaths": 1 }
  },
  "frames": [
    { "t": 0,    "d": "out", "k": "txt", "s": "{\"name\":\"ojct:4\",...}" },
    { "t": 12,   "d": "in",  "k": "txt", "s": "{\"name\":\"welcome\",...}" },
    { "t": 34,   "d": "in",  "k": "bin", "b": "AAECAwQ..." }
  ],
  "marks": [{ "t": 4100, "kind": "kill", "label": "Village destroyed" }]
}
```

`d` is the direction (`in` from the server, `out` from the client, `inp` for input events),
`k` is the kind (`bin` / `txt` / `inp`), `t` is milliseconds from the clip start. With gzip on,
the file is written as `.sbrec` (a gzipped JSON) and still imports by drag & drop.

## Password-protected recordings

The lock button in the panel opens a small overlay: type a password and the recording is saved
encrypted (AES-GCM 256, key derived from the password with PBKDF2-SHA-256, 250 000 iterations, fresh
salt and IV per save, the payload is gzipped before encryption).

The file keeps the `sbrec` format — the frames are replaced by an `enc` envelope:

```jsonc
{
  "format": "sbrec",
  "v": 2,
  "enc": {
    "alg": "AES-GCM", "kdf": "PBKDF2", "hash": "SHA-256", "iter": 250000,
    "salt": "…base64…", "iv": "…base64…", "gz": true
  },
  "data": "…base64 ciphertext…"
}
```

On import the recorder notices `enc`, asks for the password in an overlay and opens the recording; a
wrong password is rejected, cancel just closes the import. The password is never written to the file
or to localStorage — forget it and the recording is gone.

## How replay works

A frame is delivered at its recorded timestamp, relative to the moment the client opens the
socket; the local ship is bound by the `entered` frame; the stream is delta-coded, so seeking
reloads the page and fast-forwards to a keyframe instead of jumping blindly. Pause and speed
never “catch up” afterwards: the position is computed from an absolute clock and the epoch is
recalculated.

## Limitations

- Only what the server sent is recorded — this is not a video, so a replay looks exactly like the
  game did for you, but it needs the game client to play it back.
- Seeking is a reload plus fast-forward, so it takes a moment.
- The recording is tied to the game protocol version it was made with; after a big game update old
  files may not replay.

## License

[GPL-3.0](LICENSE). Unofficial fan tool, not affiliated with Neuronality or starblast.io.

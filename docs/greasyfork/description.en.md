# Starblast Game Recorder

Recording and **faithful** replay of a battle in [starblast.io](https://starblast.io) — one file, no dependencies.

This is not a screen recorder: it works at the **protocol level**. WebSocket frames are stored exactly as the server sent them, so a replay feeds the same stream back in the same order — the game plays itself, and a file is a few hundred kilobytes instead of gigabytes of video.

## Features

- **Always recording** — a 2-minute ring buffer (configurable 30 s … 30 min), so the clip is already there after the fight.
- **Clip the last N seconds** — one button or `F3`; clips stay in memory, ready to replay or download.
- **Record from this moment** (`F4`) — the buffer is trimmed at the current frame and timing restarts at zero, while the join/welcome/entered frames are kept aside and injected into the file, so that clip still replays into the world.
- **Self-starting replay** — the script finds and presses "Play" (and the mode card in the lobby), and the lobby works without network while a replay is armed.
- **Moments** — kills, multikills, deaths, level-ups, aliens, waves, station modules and chat mentions are parsed from the protocol into timecoded, coloured marks.
- **Password-locked files** — save a recording encrypted (AES-GCM with a PBKDF2-derived key). Import asks for the password itself, the file contains no plain JSON, and the password is never stored anywhere.
- **Privacy** — `ecp_key`, `ecp_custom` and `steamid` are stripped from the join frame, player names can be masked.
- **Never in the way** — a small pill in the corner; faded and click-through while the game holds pointer lock; draggable by the header, its position is remembered.

## Hotkeys

The game already uses `Shift`, `Ctrl`, `Alt`, `R`, `C`, `V`, `U`, `W`, `Z`, `Tab`, `Esc`, the number row and most latin letters (chat commands), so only keys the game ignores are used:

- `~` or `F2` — show / collapse the panel
- `F3` — clip of the last N seconds
- `F4` — start recording from this moment
- `F9` — replay the loaded recording (the game opens itself)

## Install

1. Install Tampermonkey (or Violentmonkey).
2. Open https://starblast.io — recording already runs.
3. Clip — `F3`, panel — `~`. A recording file can also be dropped onto the page.

Runs on `https://starblast.io/*` and makes no outbound requests. The only external resource is the Remix Icon font from jsDelivr; when it is unavailable, the same glyphs are drawn as inline SVG.

License: GPL-3.0. Unofficial fan tool, not affiliated with Neuronality or starblast.io.

# Формат записи

## v2 (`sbrec`) — то, что пишет Recorder.js 2.0

Один JSON-документ, обычно сжатый gzip (магия `1f 8b`), расширение
`.sbrec`. Без сжатия — обычный `.json`.

```jsonc
{
  "format": "sbrec",
  "v": 2,
  "meta": {
    "name": "Julia1233 · 1:12.4",
    "player": "Julia1233",          // ник из join-кадра
    "local_id": 7,                  // shipid из entered
    "mode": "survival",             // из welcome
    "server": "eu-11.starblast.io:5566",
    "version": 148,                 // версия протокола из welcome
    "seed": 42, "size": 24000,
    "bootstrap": true,              // есть welcome/entered → реплей войдёт в мир
    "duration_ms": 72400,
    "frame_count": 5210,
    "created": "2025-12-19T21:00:00.000Z",
    "recorded_by": "Recorder.js 2.0.0",
    "clip": { "from_ms": 0, "to_ms": 72400 },
    "stats": { "in": 2900, "out": 2310, "input": 900, "kills": 7, "deaths": 1 }
  },
  "frames": [
    { "t": 0,    "d": "out", "k": "txt", "s": "{\"name\":\"ojct:4\",\"data\":{...}}" },
    { "t": 41,   "d": "in",  "k": "txt", "s": "{\"name\":\"welcome\",\"data\":{...}}" },
    { "t": 44,   "d": "in",  "k": "bin", "b": "AAcC…" },
    { "t": 1200, "d": "inp", "k": "inp", "e": "key",  "i": { "code": "KeyW", "down": 1 } },
    { "t": 1204, "d": "inp", "k": "inp", "e": "mouse","i": { "mx": 3, "my": -1 } }
  ],
  "marks": [
    { "t": 15320, "kind": "kill", "label": "Убийство" }
  ],
  "highlights": [ /* то же, что marks: для совместимости с читателями */ ]
}
```

Правила:

* `t` — **целые миллисекунды от первого кадра** (как в v1, чтобы файлы
  сравнивались напрямую);
* `d` — направление: `in` (сервер → клиент, это и воспроизводится),
  `out` (клиент → сервер, ввод игры), `inp` (локальный ввод для оверлея);
* `k` — тип полезной нагрузки: `bin` (`b`, base64), `txt` (`s`, строка),
  `inp` (`e` — имя события, `i` — данные);
* кадры идут в порядке поступления; `t` не убывает;
* секреты из `out`-кадров удаляются: `ecp_key`, `ecpCustom`, `ecp_custom`,
  `steamid`, `key`, `token`, `hash`.

Потоковая запись может писать **JSON Lines** (`.sbrec.jsonl`):
первая строка — `{format, v, meta, marks, streaming:true}`, далее по одному
кадру на строку; при завершении файл конвертируется в обычный `.sbrec`.

## v1 — то, что писал Recorder 1.x

```jsonc
{
  "n": "session_21:30",
  "v": 1,
  "d": 12400,          // длительность, мс
  "c": 980,            // количество кадров
  "m": [
    { "t": "in",  "r": 0,   "type": "string", "value": "{\"name\":\"welcome\"…}" },
    { "t": "in",  "r": 41,  "type": "buffer", "value": [0, 7, 2, 120, …] },
    { "t": "out", "r": 60,  "type": "string", "value": "12345" },
    { "t": "m",   "r": 61,  "x": 640, "y": 360, "w": 1920, "h": 1080 }
  ]
}
```

Особенности v1, которые учитывает загрузчик:

* `t: "m"` — движение мыши, не кадр сокета;
* `value` для буфера — массив чисел (раздувает файл в 4–6 раз);
* «нормализованные» старые файлы могут содержать `type`, `relativeTime`,
  `data: {type, value}` — этот вариант тоже читается.

## Чтение/запись в коде

| операция | где реализовано |
|---|---|
| чтение v2 | `parseRecordingObject` в `Recorder.js`, `tests/lib/rec_check.js` |
| чтение v1 | `parseRecordingObject` (ветка v1) |
| запись | `Saver.build` + `serialize` (gzip через `CompressionStream`) |
| потоковая | кольцевой буфер в памяти |

Проверка соответствия: `tests/js/harness.js` пишет файл юзерскриптом и тут же
читает его обратно, `tests/js/format.js` проверяет эталонную запись
(`tests/fixtures/demo.sbrec`), а `tests/browser/run.js` — файл, записанный в
настоящем Chromium.

# E2E-стенд в настоящем браузере

Здесь рекордер проверяется **не под jsdom, а в настоящем Chromium**: живой
браузерный движок, настоящий TLS, настоящий `WebSocket`, настоящий IndexedDB и
`CompressionStream`/`DecompressionStream`. Клиент игры крутится в том же
браузере, что и юзерскрипт, — как на starblast.io.

Всё на JavaScript: ни Python, ни npm-зависимостей внутри самого стенда
(`puppeteer-core` нужен только для запуска браузера и лежит вне репозитория).

```
tests/browser/
  rig.js          HTTPS-«сайт starblast.io» + WSS-игра (чистый node)
  ws_server.js    рукопожатие и кадры WebSocket на голом node:tls
  site.html       страница стенда (canvas + кнопка Play)
  site_client.js  клиент игры: join → welcome → enter → entered → поток
  run.js          61 проверка через puppeteer-core
```

## Зачем это отдельно от `tests/js`

jsdom не воспроизводит три класса проблем, которые реальный движок ловит
сразу:

* свойства-`getter` на прототипе (`WebSocket.prototype.url`, `readyState`,
  `bufferedAmount`, `extensions`, `protocol`, `binaryType`) — в strict mode
  присваивание бросает `TypeError`,
* accessor'ы `onopen/onmessage/onclose/onerror` с brand-check — присваивание
  бросает `Illegal invocation`,
* `CompressionStream`, `Blob.arrayBuffer()`, `requestPointerLock`, реальный
  TLS-хендшейк, реальные таймеры браузера.

Ровно эти ошибки стенд и нашёл в первой же версии 2.0 (см. «Найденные баги»).

## Запуск

```bash
make test-browser            # всё: поднять риг, прогнать, погасить
# или вручную:
node tests/browser/run.js    # сам поднимает и гасит риг

# отдельно риг (печатает JSON с портами и URL):
node tests/browser/rig.js
# -> {"http_port": 45757, "ws_port": 5566,
#     "url": "https://starblast.io:45757/?bt=arraybuffer"}
```

Переменные окружения:

| Переменная | По умолчанию | Что задаёт |
|---|---|---|
| `CHROME_PATH` | `/tmp/chromium` | бинарь Chromium/Chrome |
| `SBREC_MODULES` | `/tmp/js/node_modules` | где лежит `puppeteer-core` |
| `SBREC_OUT_DIR` | `/tmp/sbrec-e2e` | куда складывать `.sbrec` прогона |
| `SBREC_HTTP_PORT` | `0` (любой) | порт HTTPS-сайта |
| `SBREC_WS_PORT` | `5566` | порт игрового WSS (занят → берётся любой) |
| `LD_LIBRARY_PATH` | — | нужен, если Chromium собран под другую glibc |

### Что нужно поставить

```bash
# Chromium без системного браузера (в песочницах, CI):
npm i --prefix /tmp/js puppeteer-core @sparticuz/chromium
node --input-type=module -e "
  import chrom from '/tmp/js/node_modules/@sparticuz/chromium/build/index.js';
  console.log(await chrom.executablePath())"    # -> /tmp/chromium
# в песочнице al2023 может понадобиться распаковать недостающие .so в /tmp/albins/lib,
# тогда: LD_LIBRARY_PATH=/tmp/albins/lib node tests/browser/run.js
```

`openssl` нужен один раз — риг сам делает self-signed сертификат с SAN
`starblast.io` / `*.starblast.io` (`/tmp/sbrec_rig/cert.pem`).

## Как устроен риг

Задача — чтобы страница была максимально похожа на настоящую игру, **не имея
сети до starblast.io**:

* Chromium запускается с
  `--host-resolver-rules=MAP starblast.io 127.0.0.1, MAP eu-11.starblast.io 127.0.0.1`,
  так что адреса в коде рекордера — настоящие домены, а не `localhost`;
* «сайт» — HTTPS с настоящим TLS-хендшейком и self-signed сертификатом
  (`--ignore-certificate-errors`), страница с canvas, кнопкой Play и тем же
  порядком действий: Play → join → welcome → entered;
* игровой сервер — WSS на `wss://eu-11.starblast.io:<port>/`, пакеты
  собираются настоящим кодеком (`tests/browser/rig.js`): контейнер 255,
  56-байтовые статусы кораблей, табло 200, убийства 150, лазеры 100, чат 240,
  ~20 батчей в секунду, как у живого сервера;
* `/stats` отдаёт счётчики рига (соединения, кадры, закрытия), `/reset` —
  сброс между сценариями.

Что проверяется (61 проверка):

| Сценарий | Проверки |
|---|---|
| запись, `binaryType=arraybuffer` | клиент вошёл в игру, кадры `in`/`out` пишутся, `bootstrap`, уровень из табло, ping→pong, файл создан, **gzip**, формат `sbrec` v2, свои проверки записи без ошибок, приватность (`ecp_key`, `steamid`), join/welcome в файле |
| реплей, arraybuffer и blob | файл читается через `DecompressionStream`, клиент входит в игру из файла, ровно столько кадров, сколько в записи, правильный тип данных под `binaryType`, `entered → shipid`, сокет закрыт по концу, **ни одного реального подключения к серверу**, страница жива (rAF) |
| запись, `binaryType=blob` | те же 16 проверок, что для arraybuffer (Blob→ArrayBuffer async не должен ломать порядок и приватность) |
| реконнект посреди записи | первое соединение закрыто, клиент переподключился, проверки файла проходят, кадры **обеих** сессий в одном буфере, `2 welcome` |
| пауза и перемотка | на паузе кадры не доставляются, поток продолжается, нет «выброса» всей паузы, после `reload` реплей снова взведён из IndexedDB, seek → автозапуск, позиция достигнута |

Проверки самой записи (`validateRecording` в `tests/lib/rec_check.js`) — те же,
что гоняются на эталонном файле в `tests/js/format.js`: обязательные кадры,
порядок по времени, отсутствие двойной доставки, монотонные тики внутри сессии
(реконнект = новая сессия), приватность, наличие табло и статусов кораблей.

## Чего стенд не проверяет

* **Настоящий starblast.io недоступен из песочницы** (egress закрыт), поэтому
  риг эмулирует его на тех же доменах по тому же протоколу. Это максимум,
  достижимый без сетевого доступа; на машине с интернетом достаточно открыть
  `https://starblast.io/`, поставить юзерскрипт и сыграть матч — код записи и
  реплея идентичен.
* Полная физика/рендер игры: мини-клиент воспроизводит сетевой слой, а не игру.
* `requestPointerLock` в headless отсутствует (`undefined`) — рекордер это
  учитывает и не падает.
* Производительность на 60 fps с реальным рендером (headless её не показывает).

## Найденные баги

Первый же прогон в настоящем Chromium дал четыре бага, которые jsdom скрывал:

1. `FakeSocket`: `url`/`readyState`/`bufferedAmount`/`extensions`/`protocol`/
   `binaryType` — `getter`-only на `WebSocket.prototype`, strict mode бросает
   `TypeError` на присваивании → собственные свойства через
   `Object.defineProperty`.
2. `onopen/onmessage/onclose/onerror` — accessor'ы с brand-check, присваивание
   бросает `Illegal invocation` → тоже собственные поля.
3. `serialize()` игнорировал `CFG.compress` → файл получался plain JSON
   (вшестеро больше) вместо gzip.
4. `meta.bootstrap` не выставлялся на `welcome` → реплей не мог
   синхронизироваться.

Плюс поведенческий: флаг `replayArmed` в localStorage оставался после
реплея, и новая вкладка вместо игры начинала реплей. Флаг сделан
одноразовым — читается на старте и сразу снимается.

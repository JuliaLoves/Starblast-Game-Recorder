/**
 * Быстрые проверки формата `.sbrec` на эталонной записи — без браузера.
 *
 * Это уровень ниже e2e: здесь проверяется, что файл вообще читается, gzip
 * распознаётся, обязательные кадры на месте, тайминги не едут, приватность
 * не течёт и проверки умеют отличать хорошую запись от плохой.
 *
 *   node tests/js/format.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const REPO = path.resolve(__dirname, '..', '..');
const { loadRec, validateRecording, countWelcomes } =
    require(path.join(REPO, 'tests', 'lib', 'rec_check'));

let failures = 0;
let checks = 0;
const ok = (cond, msg, extra) => {
    checks++;
    if (cond) {
        console.log('  ✓ ' + msg);
    } else {
        failures++;
        console.log('  ✗ ' + msg +
            (extra !== undefined ? ' → ' + JSON.stringify(extra) : ''));
    }
};

const demo = path.join(REPO, 'tests', 'fixtures', 'demo.sbrec');
if (!fs.existsSync(demo)) {
    console.log('нет tests/fixtures/demo.sbrec — пропускаю');
    process.exit(0);
}

console.log('эталонная запись: ' + path.basename(demo));
const rec = loadRec(demo);

ok(rec.obj.format === 'sbrec' && rec.obj.v === 2, 'формат sbrec v2',
    [rec.obj.format, rec.obj.v]);
ok(rec.frames.length > 100, 'в записи есть кадры', rec.frames.length);
ok(rec.gz || Buffer.isBuffer(rec.bytes), 'файл прочитан (gzip или plain)', rec.gz);

const v = validateRecording(rec);
ok(v.fail.length === 0, 'проверки записи без ошибок', v.fail);
ok(v.warn.length === 0, 'без предупреждений', v.warn);
ok(countWelcomes(rec) >= 1, 'welcome на месте', countWelcomes(rec));
ok(v.stats.shipStatus > 20, 'статусы кораблей разобраны', v.stats.shipStatus);
ok(v.stats.scoreboard > 0, 'табло разобрано', v.stats.scoreboard);
ok(v.stats.out > 0, 'ввод клиента записан', v.stats.out);

// тайминги: первый кадр 0, дальше по возрастанию
const t = rec.frames.map((f) => f.t);
ok(t[0] === 0, 'первый кадр с нуля', t[0]);
ok(t.every((x, i) => i === 0 || x >= t[i - 1]), 'время не идёт назад');

// плохая запись должна ловиться: портим копию и проверяем, что fail не пуст
const broken = JSON.parse(JSON.stringify(rec.obj));
broken.frames = broken.frames.filter((f) => f.k !== 'bin');
const bad = validateRecording({ obj: broken, frames: broken.frames, text: '' });
ok(bad.fail.length > 0, 'битая запись отвергается', bad.fail);

// приватность: секреты в тексте должны ловиться
const leaky = JSON.parse(JSON.stringify(rec.obj));
leaky.frames.push({ t: 1, d: 'out', k: 'txt', s: '{"ecp_key":"SECRET-ECP-KEY"}' });
const leak = validateRecording({
    obj: leaky, frames: leaky.frames, text: JSON.stringify(leaky),
});
ok(leak.fail.includes('ecp_key не вычищен'), 'утечка ecp_key ловится', leak.fail);

// gzip-обёртка читается так же, как plain
const gzFile = path.join(require('os').tmpdir(), 'sbrec-format-check.sbrec');
fs.writeFileSync(gzFile, zlib.gzipSync(Buffer.from(JSON.stringify(rec.obj))));
const gzRec = loadRec(gzFile);
ok(gzRec.gz && gzRec.frames.length === rec.frames.length,
    'gzip-файл читается (DecompressionStream-совместимо)', gzRec.frames.length);
fs.unlinkSync(gzFile);

console.log('\n' + (failures
    ? 'ПРОВАЛЕНО ' + failures + ' из ' + checks
    : 'ВСЕ ' + checks + ' ПРОВЕРОК ПРОЙДЕНЫ'));
process.exit(failures ? 1 : 0);

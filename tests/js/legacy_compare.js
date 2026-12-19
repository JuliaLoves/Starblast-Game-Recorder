/**
 * Сравнение старого (1.8.8) и нового (2.0) перехвата на одном стенде.
 *
 * Проверяем ровно те места, из-за которых в 1.8.8 запись/реплей ведут себя
 * не так, как игра:
 *   1) подписка на onmessage: при повторной установке старый обработчик
 *      остаётся жить и продолжает получать пакеты;
 *   2) deliverMessage() вызывает и onmessage, и зарегистрированные
 *      слушатели — один серверный пакет приходит обработчику дважды;
 *   3) новый 2.0 ничего из этого не делает.
 *
 * Запуск: NODE_PATH=/tmp/js/node_modules node tests/js/legacy_compare.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const LEGACY = fs.readFileSync(
    path.join(__dirname, '..', '..', 'Recorder(disabled).js'), 'utf8');
const MODERN = fs.readFileSync(
    path.join(__dirname, '..', '..', 'Recorder.js'), 'utf8');

let failures = 0;
const ok = (cond, msg, extra) => {
    if (cond) console.log('  ✓ ' + msg);
    else {
        failures++;
        console.log('  ✗ ' + msg + (extra !== undefined ? ' → ' + JSON.stringify(extra) : ''));
    }
};

function makeDom() {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
        url: 'https://starblast.io/', runScripts: 'outside-only',
        pretendToBeVisual: true,
    });
    const w = dom.window;
    const sockets = [];
    class NativeStub {
        constructor(url) {
            this.url = String(url);
            this.readyState = 0;
            this.binaryType = 'arraybuffer';
            this.sent = [];
            this._l = new Map();
            sockets.push(this);
        }
        addEventListener(t, fn) {
            if (!this._l.has(t)) this._l.set(t, []);
            this._l.get(t).push(fn);
        }
        removeEventListener(t, fn) {
            const a = this._l.get(t) || [];
            const i = a.indexOf(fn);
            if (i >= 0) a.splice(i, 1);
        }
        send(d) { this.sent.push(d); }
        close() { this.readyState = 3; }
        _emit(t, ev) {
            for (const fn of (this._l.get(t) || []).slice()) fn.call(this, ev);
            const p = this['on' + t];
            if (typeof p === 'function') p.call(this, ev);
        }
        _open() { this.readyState = 1; this._emit('open', new w.Event('open')); }
        _message(d) { this._emit('message', new w.MessageEvent('message', { data: d })); }
    }
    NativeStub.CONNECTING = 0; NativeStub.OPEN = 1;
    NativeStub.CLOSING = 2; NativeStub.CLOSED = 3;
    w.WebSocket = NativeStub;
    w.alert = () => {};
    w.URL.createObjectURL = () => 'blob:x';
    w.URL.revokeObjectURL = () => {};
    w.HTMLAnchorElement.prototype.click = function () {};
    return { dom, w, sockets };
}

const welcome = JSON.stringify({
    name: 'welcome', data: { mode: { id: 'survival' }, seed: 1, size: 100 },
});
const entered = JSON.stringify({ name: 'entered', data: { shipid: 5 } });

console.log('Стенд A: старый Recorder 1.8.8');
{
    const { w, sockets } = makeDom();
    w.eval(LEGACY);
    const rec = w.__gameRecorder;
    ok(!!rec, '1.8.8 инициализирован');

    const ws = new w.WebSocket('wss://eu.starblast.io:5566/');
    sockets[0]._open();

    // страница подписывается дважды — так делают при переподключении
    let a = 0, b = 0;
    ws.onmessage = () => { a++; };
    ws.onmessage = () => { b++; };
    sockets[0]._message(welcome);

    // Здесь мы фиксируем ФАКТ поведения 1.8.8, а не «правильное» поведение:
    // подписка реализована через глобальный onmessageHandler + накопление
    // обёрток в __wsListeners, поэтому старый обработчик остаётся живым,
    // а новый срабатывает дважды.
    ok(a === 1, '1.8.8: снятый onmessage продолжает получать кадры (утечка)', a);
    ok(b === 2, '1.8.8: новый onmessage получает кадр ДВАЖДЫ', b);
    // Настоящая причина дублей: на сокете остаются нативные обёртки,
    // по одной на каждое присваивание onmessage, и они не снимаются.
    ok(sockets[0]._l.get('message').length === 2,
        '1.8.8: на сокете осталось 2 нативных обёртки (не снимаются)',
        sockets[0]._l.get('message').length);

    // теперь серверный пакет через deliverMessage (как в реплее)
    let direct = 0, viaListener = 0;
    ws.onmessage = () => { direct++; };
    ws.addEventListener('message', () => { viaListener++; });
    w.__playingRecording = { messages: [] };
    rec.fakeWs = null;
    rec.deliverMessage({
        type: 'in',
        data: { type: 'string', value: entered },
    });
    ok(direct === 1, '1.8.8 deliverMessage: onmessage получил пакет', direct);
    ok(viaListener === 1, '1.8.8 deliverMessage: addEventListener получил пакет',
        viaListener);
    ok(sockets[0]._l.get('message').length >= 3,
        '1.8.8: подписки продолжают накапливаться дальше',
        sockets[0]._l.get('message').length);

    // запись стартует только по кнопке: до неё кадры в файл не попадают
    rec.startRecording();
    ok(rec.isRecording === true, 'запись включена вручную');
    sockets[0]._message(welcome);
    const first = rec.recordedMessages[0];
    ok(!!first && String(first.rawData).indexOf('welcome') !== -1,
        'первый кадр после старта записан', first && String(first.rawData).slice(0, 40));

    // тип данных в записи: Blob остаётся Blob'ом до сохранения
    const blob = new w.Blob([new Uint8Array([0, 1, 2])]);
    sockets[0]._message(blob);
    const last = rec.recordedMessages[rec.recordedMessages.length - 1];
    ok(last.rawData instanceof w.Blob, '1.8.8 хранит Blob как Blob', typeof last.rawData);
}

console.log('\nСтенд B: новый Recorder 2.0');
{
    const { w, sockets } = makeDom();
    w.eval(MODERN);
    await0();
    function await0() {}

    const ws = new w.WebSocket('wss://eu.starblast.io:5566/');
    sockets[0]._open();
    let a = 0, b = 0;
    ws.onmessage = () => { a++; };
    ws.onmessage = () => { b++; };
    sockets[0]._message(welcome);
    ok(a === 0, '2.0: старый обработчик не вызывается (нет утечки)', a);
    ok(b === 1, '2.0: новый обработчик получает кадр ровно один раз', b);

    // 2.0 не переписывает чужие колбэки: добавляет собственный слушатель
    const native = sockets[0];
    const listeners = (native._l.get('message') || []).length;
    ok(listeners === 1, '2.0: ровно один собственный слушатель, без обёрток',
        listeners);

    const session = w.__sbrec2.session;
    ok(session.counters.in >= 1, 'кадры пишутся без нажатия Start', session.counters.in);
    ok(session.ring.frames.some(f => f.k === 'bin' || f.k === 'txt'),
        'в кольцевом буфере есть кадры (пре-ролл)');
}

console.log('\n' + (failures ? 'ПРОВАЛЕНО: ' + failures : 'ВСЕ ПРОВЕРКИ ПРОЙДЕНЫ'));
process.exit(failures ? 1 : 0);

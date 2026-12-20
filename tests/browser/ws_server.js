/**
 * Минимальный WebSocket-сервер на голом `node:tls` — без npm-зависимостей.
 *
 * Нужен ровно для стенда: принять рукопожатие (RFC 6455), разобрать маскированные
 * кадры клиента и отправить обратно текстовые/бинарные кадры. Никаких сжатий,
 * расширений и подпротоколов — как у игрового сервера Starblast.
 *
 *   const { serveUpgrade } = require('./ws_server');
 *   tlsServer.on('secureConnection', (socket) => serveUpgrade(socket, {
 *       onOpen:   (conn) => conn.sendText('hi'),
 *       onText:   (conn, s) => ...,
 *       onBinary: (conn, buf) => ...,
 *       onClose:  (conn) => ...,
 *   }));
 */

'use strict';

const crypto = require('crypto');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const OP_TEXT = 0x1;
const OP_BIN = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xA;

function acceptKey(key) {
    return crypto.createHash('sha1').update(key + GUID).digest('base64');
}

class Conn {
    constructor(socket, handlers) {
        this.socket = socket;
        this.handlers = handlers || {};
        this.closed = false;
        this._buf = Buffer.alloc(0);
        this._fragOp = 0;
        this._frag = [];
        socket.on('data', (d) => this._feed(d));
        socket.on('close', () => this._finish());
        socket.on('error', () => this._finish());
    }

    _finish() {
        if (this.closed) return;
        this.closed = true;
        if (this.handlers.onClose) this.handlers.onClose(this);
    }

    /* ------------------------------ отправка ------------------------------ */

    _send(op, payload) {
        if (this.closed || this.socket.destroyed) return;
        const len = payload.length;
        let head;
        if (len < 126) {
            head = Buffer.alloc(2);
            head[1] = len;
        } else if (len < 65536) {
            head = Buffer.alloc(4);
            head[1] = 126;
            head.writeUInt16BE(len, 2);
        } else {
            head = Buffer.alloc(10);
            head[1] = 127;
            head.writeBigUInt64BE(BigInt(len), 2);
        }
        head[0] = 0x80 | op;                    // FIN + opcode, без маски
        try {
            this.socket.write(Buffer.concat([head, payload]));
        } catch (e) {
            this._finish();
        }
    }

    sendText(text) { this._send(OP_TEXT, Buffer.from(String(text), 'utf8')); }

    sendBinary(data) {
        this._send(OP_BIN, Buffer.isBuffer(data) ? data : Buffer.from(data));
    }

    close(code, reason) {
        if (this.closed) return;
        const p = Buffer.alloc(2 + (reason ? Buffer.byteLength(reason) : 0));
        p.writeUInt16BE(code || 1000, 0);
        if (reason) p.write(reason, 2);
        this._send(OP_CLOSE, p);
        this.closed = true;
        try { this.socket.end(); } catch (e) { /* уже закрыт */ }
        if (this.handlers.onClose) this.handlers.onClose(this);
    }

    /* ------------------------------ приём ------------------------------ */

    _feed(chunk) {
        this._buf = Buffer.concat([this._buf, chunk]);
        for (;;) {
            const frame = this._frame();
            if (!frame) break;
            this._handle(frame);
        }
    }

    _frame() {
        const b = this._buf;
        if (b.length < 2) return null;
        const fin = (b[0] & 0x80) !== 0;
        const opcode = b[0] & 0x0F;
        const masked = (b[1] & 0x80) !== 0;
        let len = b[1] & 0x7F;
        let off = 2;
        if (len === 126) {
            if (b.length < 4) return null;
            len = b.readUInt16BE(2);
            off = 4;
        } else if (len === 127) {
            if (b.length < 10) return null;
            len = Number(b.readBigUInt64BE(2));
            off = 10;
        }
        let mask = null;
        if (masked) {
            if (b.length < off + 4) return null;
            mask = b.subarray(off, off + 4);
            off += 4;
        }
        if (b.length < off + len) return null;
        let payload = b.subarray(off, off + len);
        if (mask) {
            const out = Buffer.allocUnsafe(len);
            for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i & 3];
            payload = out;
        }
        this._buf = b.subarray(off + len);
        return { fin, opcode, payload };
    }

    _handle(frame) {
        const { fin, opcode, payload } = frame;
        if (opcode === OP_CLOSE) {
            this.close(1000);
            return;
        }
        if (opcode === OP_PING) { this._send(OP_PONG, payload); return; }
        if (opcode === OP_PONG) return;

        if (opcode === OP_TEXT || opcode === OP_BIN) {
            if (!fin) {
                this._fragOp = opcode;
                this._frag = [payload];
                return;
            }
            this._deliver(opcode, payload);
            return;
        }
        if (opcode === 0x0) {                    // продолжение фрагмента
            this._frag.push(payload);
            if (!fin) return;
            const all = Buffer.concat(this._frag);
            const op = this._fragOp;
            this._frag = [];
            this._fragOp = 0;
            this._deliver(op, all);
            return;
        }
        // неизвестный opcode — молча игнорируем (как разрешает RFC)
    }

    _deliver(opcode, payload) {
        if (opcode === OP_TEXT) {
            if (this.handlers.onText) this.handlers.onText(this, payload.toString('utf8'));
        } else if (opcode === OP_BIN) {
            if (this.handlers.onBinary) this.handlers.onBinary(this, payload);
        }
    }
}

/**
 * Прочитать HTTP-заголовки рукопожатия и ответить 101 Switching Protocols.
 * Возвращает `Conn` (через `handlers.onOpen`) или `null`, если запрос не
 * является апгрейдом на WebSocket.
 */
function serveUpgrade(socket, handlers) {
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) {
            if (buf.length > 64 * 1024) {
                socket.destroy();
                return 'too big';
            }
            return null;
        }
        socket.removeListener('data', onData);
        const head = buf.subarray(0, end).toString('latin1');
        const rest = buf.subarray(end + 4);
        const key = /sec-websocket-key:\s*(\S+)/i.exec(head);
        if (!key) {
            socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
            return 'no key';
        }
        socket.write([
            'HTTP/1.1 101 Switching Protocols',
            'Upgrade: websocket',
            'Connection: Upgrade',
            'Sec-WebSocket-Accept: ' + acceptKey(key[1]),
            '', '',
        ].join('\r\n'));
        const conn = new Conn(socket, handlers);
        if (rest.length) conn._feed(rest);
        if (handlers.onOpen) handlers.onOpen(conn);
        return conn;
    };
    socket.on('data', onData);
    return null;
}

module.exports = { serveUpgrade, Conn, acceptKey };

"""Minimal WebSocket implementation (stdlib only) used to talk to the game.

Why hand-rolled: the project must run on a bare Python 3.8+ with no pip
install, and the game server needs two non-default behaviours anyway --
a forged ``Origin`` header and clean access to *raw* frames (text vs binary,
plus ping/pong) for recording.

Implements RFC 6455 for what the game uses: text/binary frames, client
masking, fragmentation, ping/pong, close handshake, TLS for wss://.
"""

from __future__ import annotations

import base64
import hashlib
import os
import socket
import ssl
import struct
import threading
import time
from typing import Dict, Iterator, List, Optional, Tuple
from urllib.parse import urlsplit

GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

OP_CONT = 0x0
OP_TEXT = 0x1
OP_BINARY = 0x2
OP_CLOSE = 0x8
OP_PING = 0x9
OP_PONG = 0xA

MAX_PAYLOAD = 16 * 1024 * 1024
DEFAULT_ORIGIN = "https://starblast.io"


class WSError(Exception):
    pass


def accept_key(key: str) -> str:
    return base64.b64encode(hashlib.sha1((key + GUID).encode()).digest()).decode()


# --------------------------------------------------------------------------
# connection
# --------------------------------------------------------------------------

class WSConn:
    """A connected WebSocket, either client or server side."""

    def __init__(self, sock: socket.socket, *, client_side: bool,
                 host: str = "", path: str = "/"):
        self.sock = sock
        self.client_side = client_side
        self.host = host
        self.path = path
        self._buf = b""
        self.closed = False
        self.close_code: Optional[int] = None
        self.close_reason = ""
        self.bytes_in = 0
        self.bytes_out = 0
        self.frames_in = 0
        self.frames_out = 0
        self._lock = threading.Lock()

    # ---- raw io ---------------------------------------------------------
    def _fill(self, timeout: Optional[float]) -> bool:
        if timeout is not None:
            self.sock.settimeout(timeout)
        try:
            chunk = self.sock.recv(65536)
        except socket.timeout:
            return False
        except OSError:
            self.closed = True
            return False
        if not chunk:
            self.closed = True
            return False
        self._buf += chunk
        self.bytes_in += len(chunk)
        return True

    def _read_exact(self, n: int, timeout: Optional[float]) -> bytes:
        deadline = None if timeout is None else time.monotonic() + timeout
        while len(self._buf) < n:
            tmo = None
            if deadline is not None:
                tmo = max(0.001, deadline - time.monotonic())
            if not self._fill(tmo):
                if deadline is not None and time.monotonic() >= deadline:
                    raise socket.timeout("read timeout")
                if self.closed:
                    raise WSError("connection closed")
        out, self._buf = self._buf[:n], self._buf[n:]
        return out

    # ---- frame io -------------------------------------------------------
    def recv_frame(self, timeout: Optional[float] = None
                   ) -> Optional[Tuple[int, bool, bytes]]:
        """Return ``(opcode, fin, payload)`` or ``None`` on timeout."""
        try:
            head = self._read_exact(2, timeout)
        except socket.timeout:
            return None
        except WSError:
            return None
        b1, b2 = head[0], head[1]
        fin = bool(b1 & 0x80)
        opcode = b1 & 0x0F
        masked = bool(b2 & 0x80)
        ln = b2 & 0x7F
        if ln == 126:
            ln = struct.unpack(">H", self._read_exact(2, timeout))[0]
        elif ln == 127:
            ln = struct.unpack(">Q", self._read_exact(8, timeout))[0]
        if ln > MAX_PAYLOAD:
            raise WSError("payload too large: %d" % ln)
        mask = self._read_exact(4, timeout) if masked else b""
        payload = self._read_exact(ln, timeout) if ln else b""
        if masked and payload:
            payload = bytes(payload[i] ^ mask[i & 3] for i in range(len(payload)))
        return opcode, fin, payload

    def _send_frame(self, opcode: int, payload: bytes) -> None:
        if self.closed:
            return
        mask = os.urandom(4) if self.client_side else b""
        ln = len(payload)
        header = bytearray([0x80 | opcode])
        if ln < 126:
            header.append((0x80 if mask else 0) | ln)
        elif ln < 65536:
            header.append((0x80 if mask else 0) | 126)
            header += struct.pack(">H", ln)
        else:
            header.append((0x80 if mask else 0) | 127)
            header += struct.pack(">Q", ln)
        body = payload
        if mask:
            header += mask
            body = bytes(payload[i] ^ mask[i & 3] for i in range(ln))
        with self._lock:
            try:
                self.sock.sendall(bytes(header) + body)
                self.bytes_out += len(header) + ln
                self.frames_out += 1
            except OSError:
                self.closed = True

    def send_text(self, text: str) -> None:
        self._send_frame(OP_TEXT, text.encode("utf-8"))

    def send_binary(self, data: bytes) -> None:
        self._send_frame(OP_BINARY, bytes(data))

    def send_ping(self, data: bytes = b"") -> None:
        self._send_frame(OP_PING, data)

    def send_pong(self, data: bytes = b"") -> None:
        self._send_frame(OP_PONG, data)

    def send_close(self, code: int = 1000, reason: str = "") -> None:
        try:
            self._send_frame(OP_CLOSE, struct.pack(">H", code) + reason.encode())
        finally:
            self.closed = True

    # ---- message level --------------------------------------------------
    def messages(self, timeout: Optional[float] = None
                 ) -> Iterator[Tuple[str, bytes]]:
        """Yield ``('text'|'binary', payload)`` until the socket closes.

        Handles ping/pong transparently and reassembles fragmented frames.
        """
        parts: List[bytes] = []
        parts_op: Optional[int] = None
        while not self.closed:
            try:
                fr = self.recv_frame(timeout)
            except (WSError, OSError):
                break
            if fr is None:
                continue
            opcode, fin, payload = fr
            self.frames_in += 1
            if opcode == OP_PING:
                self.send_pong(payload)
                continue
            if opcode == OP_PONG:
                continue
            if opcode == OP_CLOSE:
                if len(payload) >= 2:
                    self.close_code = struct.unpack(">H", payload[:2])[0]
                    self.close_reason = payload[2:].decode("utf-8", "replace")
                if not self.closed:
                    self.send_close(self.close_code or 1000)
                self.closed = True
                break
            if opcode == OP_CONT:
                parts.append(payload)
                if fin:
                    data = b"".join(parts)
                    kind = "text" if parts_op == OP_TEXT else "binary"
                    parts, parts_op = [], None
                    yield kind, data
                continue
            if opcode in (OP_TEXT, OP_BINARY):
                if fin:
                    yield ("text" if opcode == OP_TEXT else "binary"), payload
                else:
                    parts = [payload]
                    parts_op = opcode
        return

    def close(self) -> None:
        try:
            if not self.closed:
                self.send_close()
        finally:
            self.closed = True
            try:
                self.sock.close()
            except OSError:
                pass


# --------------------------------------------------------------------------
# handshakes
# --------------------------------------------------------------------------

def _read_http_head(sock: socket.socket, limit: int = 65536) -> bytes:
    data = b""
    while b"\r\n\r\n" not in data:
        chunk = sock.recv(4096)
        if not chunk:
            raise WSError("handshake: connection closed")
        data += chunk
        if len(data) > limit:
            raise WSError("handshake: header too large")
    return data


def connect(url: str, headers: Optional[Dict[str, str]] = None,
            timeout: float = 10.0, subprotocols: Optional[str] = None) -> WSConn:
    """Open a ws:// or wss:// connection (client side)."""
    u = urlsplit(url)
    if u.scheme not in ("ws", "wss"):
        raise WSError("unsupported scheme %r" % u.scheme)
    host = u.hostname or ""
    port = u.port or (443 if u.scheme == "wss" else 80)
    path = (u.path or "/") + (("?" + u.query) if u.query else "")
    raw = socket.create_connection((host, port), timeout=timeout)
    if u.scheme == "wss":
        ctx = ssl.create_default_context()
        raw = ctx.wrap_socket(raw, server_hostname=host)
    key = base64.b64encode(os.urandom(16)).decode()
    hdr = {
        "Host": host if port in (80, 443) else "%s:%d" % (host, port),
        "Upgrade": "websocket",
        "Connection": "Upgrade",
        "Sec-WebSocket-Key": key,
        "Sec-WebSocket-Version": "13",
        "Origin": DEFAULT_ORIGIN,
        "User-Agent": "Mozilla/5.0 (sbrec)",
    }
    if subprotocols:
        hdr["Sec-WebSocket-Protocol"] = subprotocols
    hdr.update(headers or {})
    req = "GET %s HTTP/1.1\r\n" % path
    req += "".join("%s: %s\r\n" % (k, v) for k, v in hdr.items())
    req += "\r\n"
    raw.sendall(req.encode())
    resp = _read_http_head(raw)
    status = resp.split(b"\r\n", 1)[0]
    if b"101" not in status:
        raw.close()
        raise WSError("handshake failed: %s" % status.decode("latin-1"))
    lowered = resp.lower()
    expected = accept_key(key).lower().encode()
    if expected not in lowered:
        raw.close()
        raise WSError("bad Sec-WebSocket-Accept")
    conn = WSConn(raw, client_side=True, host=host, path=path)
    conn._buf = resp.split(b"\r\n\r\n", 1)[1]
    return conn


def accept(sock: socket.socket, head: bytes) -> WSConn:
    """Server side: answer the upgrade request in ``head``."""
    lines = head.split(b"\r\n\r\n", 1)[0].decode("latin-1").split("\r\n")
    request = lines[0]
    headers: Dict[str, str] = {}
    for ln in lines[1:]:
        if ":" in ln:
            k, v = ln.split(":", 1)
            headers[k.strip().lower()] = v.strip()
    key = headers.get("sec-websocket-key")
    if not key:
        raise WSError("no Sec-WebSocket-Key")
    resp = (
        "HTTP/1.1 101 Switching Protocols\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        "Sec-WebSocket-Accept: %s\r\n\r\n" % accept_key(key)
    )
    sock.sendall(resp.encode())
    conn = WSConn(sock, client_side=False, host=headers.get("host", ""),
                  path=request.split(" ")[1] if " " in request else "/")
    return conn


def read_request_head(sock: socket.socket) -> bytes:
    return _read_http_head(sock)

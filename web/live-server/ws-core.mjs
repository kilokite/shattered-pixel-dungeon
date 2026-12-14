import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/**
 * Minimal, standards-compliant, zero-dependency RFC 6455 WebSocket connection wrapper.
 * Supports text (0x1), binary (0x2), continuation (0x0), close (0x8), ping (0x9), pong (0xA),
 * fragmented messages, 16-bit & 64-bit extended payload lengths, and backpressure-safe sends.
 */
export class WsConnection extends EventEmitter {
  constructor(socket, req, maxPayloadBytes = 2 * 1024 * 1024) {
    super();
    this.socket = socket;
    this.req = req;
    this.maxPayloadBytes = maxPayloadBytes;
    this.closed = false;
    this.alive = true;

    this._buf = Buffer.alloc(0);
    this._fragOpcode = 0;
    this._fragChunks = [];
    this._fragLen = 0;

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', () => this._finishClose(1006, ''));
    socket.on('close', () => this._finishClose(1006, ''));
  }

  sendText(str) {
    if (this.closed) return false;
    return this._sendFrame(0x1, Buffer.from(str, 'utf8'));
  }

  sendJson(obj) {
    return this.sendText(JSON.stringify(obj));
  }

  sendBinary(buf) {
    if (this.closed) return false;
    const payload = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    return this._sendFrame(0x2, payload);
  }

  ping(payload = Buffer.alloc(0)) {
    if (this.closed) return false;
    return this._sendFrame(0x9, payload);
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    const reasonBuf = Buffer.from(String(reason || '').slice(0, 120), 'utf8');
    const body = Buffer.allocUnsafe(2 + reasonBuf.length);
    body.writeUInt16BE(code, 0);
    reasonBuf.copy(body, 2);
    try {
      this._sendFrame(0x8, body);
    } catch {}
    try {
      this.socket.end();
    } catch {}
    this._finishClose(code, reason);
  }

  _sendFrame(opcode, payload) {
    if (this.closed || this.socket.destroyed || !this.socket.writable) return false;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.allocUnsafe(2);
      header[0] = 0x80 | opcode;
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.allocUnsafe(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.allocUnsafe(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    try {
      this.socket.write(Buffer.concat([header, payload]));
      return true;
    } catch {
      this._finishClose(1006, '');
      return false;
    }
  }

  _onData(chunk) {
    if (this.closed) return;
    this._buf = this._buf.length === 0 ? chunk : Buffer.concat([this._buf, chunk]);

    while (this._buf.length >= 2) {
      const b0 = this._buf[0];
      const b1 = this._buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this._buf.length < 4) return;
        payloadLen = this._buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._buf.length < 10) return;
        const bigLen = this._buf.readBigUInt64BE(2);
        if (bigLen > BigInt(this.maxPayloadBytes)) {
          this.close(1009, 'Message too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > this.maxPayloadBytes) {
        this.close(1009, 'Message too large');
        return;
      }

      const maskLen = masked ? 4 : 0;
      const frameEnd = offset + maskLen + payloadLen;
      if (this._buf.length < frameEnd) return;

      let payload = Buffer.allocUnsafe(payloadLen);
      if (masked) {
        const mask = this._buf.subarray(offset, offset + 4);
        const src = this._buf.subarray(offset + 4, frameEnd);
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = src[i] ^ mask[i & 3];
        }
      } else {
        this._buf.copy(payload, 0, offset, frameEnd);
      }

      this._buf = frameEnd === this._buf.length ? Buffer.alloc(0) : this._buf.subarray(frameEnd);

      // Control frames (opcode >= 0x8) can appear between fragmented data frames
      if (opcode === 0x8) {
        let code = 1000;
        let reason = '';
        if (payload.length >= 2) {
          code = payload.readUInt16BE(0);
          reason = payload.subarray(2).toString('utf8');
        }
        this.close(code, reason);
        return;
      }
      if (opcode === 0x9) {
        this.alive = true;
        this._sendFrame(0xA, payload);
        continue;
      }
      if (opcode === 0xA) {
        this.alive = true;
        continue;
      }

      // Data frames (0x0 continuation, 0x1 text, 0x2 binary)
      if (opcode === 0x1 || opcode === 0x2) {
        if (fin && this._fragChunks.length === 0) {
          this._deliverData(opcode, payload);
        } else {
          this._fragOpcode = opcode;
          this._fragChunks = [payload];
          this._fragLen = payload.length;
        }
      } else if (opcode === 0x0) {
        if (this._fragOpcode === 0) {
          this.close(1002, 'Unexpected continuation');
          return;
        }
        this._fragLen += payload.length;
        if (this._fragLen > this.maxPayloadBytes) {
          this.close(1009, 'Message too large');
          return;
        }
        this._fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this._fragChunks, this._fragLen);
          const op = this._fragOpcode;
          this._fragOpcode = 0;
          this._fragChunks = [];
          this._fragLen = 0;
          this._deliverData(op, full);
        }
      } else {
        this.close(1002, 'Unsupported opcode');
        return;
      }
    }
  }

  _deliverData(opcode, payload) {
    this.alive = true;
    if (opcode === 0x1) {
      this.emit('message', payload.toString('utf8'), false);
    } else {
      this.emit('message', payload, true);
    }
  }

  _finishClose(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this._buf = Buffer.alloc(0);
    this._fragChunks = [];
    this.emit('close', code, reason);
  }
}

/**
 * Performs RFC 6455 HTTP -> WebSocket upgrade handshake on an http.Server 'upgrade' event.
 */
export function upgradeWebSocket(req, socket, head, maxPayloadBytes = 2 * 1024 * 1024) {
  const key = req.headers['sec-websocket-key'];
  const upgrade = String(req.headers.upgrade || '').toLowerCase();
  if (!key || upgrade !== 'websocket') {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }

  const accept = crypto.createHash('sha1').update(String(key).trim() + WS_GUID).digest('base64');
  const headers = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '\r\n',
  ].join('\r\n');

  socket.write(headers);
  const conn = new WsConnection(socket, req, maxPayloadBytes);
  if (head && head.length > 0) {
    conn._onData(head);
  }
  return conn;
}

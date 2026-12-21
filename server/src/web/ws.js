/* ws.js — WebSocket（RFC 6455）服务端，零依赖实现
 *
 * 为什么自己写：整个后端只有 serialport 一个第三方依赖，HTTP/WS 全用 Node 内置模块，
 * 拷到没网的一体机上不会因为少装一个包就起不来。
 *
 * 实现范围：文本帧 + 分片重组 + ping/pong + close 握手 + 64 位长度。
 * 服务端发出的帧不掩码（RFC 规定），客户端发来的帧必须掩码（浏览器一定带）。
 */

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD = 8 * 1024 * 1024;         // 8MB，正常的快照远小于此
const MAX_BACKLOG = 1024 * 1024;             // 1MB：发送侧积压上限，超过就是"收不动的慢客户端"

export const OP = { CONT: 0x0, TEXT: 0x1, BIN: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xA };

function acceptKey(key) {
  return crypto.createHash('sha1').update(String(key) + GUID).digest('base64');
}

/** 组一帧（服务端→客户端，不掩码） */
function encode(payload, opcode = OP.TEXT) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const len = data.length;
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
  head[0] = 0x80 | (opcode & 0x0f);
  return Buffer.concat([head, data]);
}

/** 握手被拒：回一个状态行再断开（只 destroy 的话客户端看不到原因） */
function rejectHandshake(socket, code, reason) {
  try {
    socket.write('HTTP/1.1 ' + code + ' ' + reason + '\r\n' +
      'Sec-WebSocket-Version: 13\r\n' +
      'Content-Length: 0\r\nConnection: close\r\n\r\n');
  } catch (e) { /* 对端已经走了 */ }
  socket.destroy();
}

/** 从缓冲里读一帧；返回 null 表示还没收全 */
function decode(buf) {
  if (buf.length < 2) return null;
  const b0 = buf[0], b1 = buf[1];
  const fin = (b0 & 0x80) !== 0;
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let len = b1 & 0x7f;
  let off = 2;

  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2); off = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    const big = buf.readBigUInt64BE(2);
    if (big > BigInt(MAX_PAYLOAD)) throw new Error('WS 帧过长');
    len = Number(big); off = 10;
  }
  if (len > MAX_PAYLOAD) throw new Error('WS 帧过长');

  let mask = null;
  if (masked) {
    if (buf.length < off + 4) return null;
    mask = buf.subarray(off, off + 4); off += 4;
  }
  if (buf.length < off + len) return null;

  const payload = Buffer.from(buf.subarray(off, off + len));
  if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
  return { fin, opcode, payload, consumed: off + len };
}

export class WsClient extends EventEmitter {
  constructor(socket, req) {
    super();
    this.socket = socket;
    this.req = req;
    this.remote = (req.socket.remoteAddress || '') + ':' + (req.socket.remotePort || '');
    this.closed = false;
    this.frag = null;
    this.buf = Buffer.alloc(0);
    /* 最后一次收到 pong 的时刻（协议层 pong + 页面回的应用层 pong 都算）：
       半开连接只靠"能写"判断不出来，靠这个踢。见 WsHub.ping()。 */
    this.lastPongAt = Date.now();

    socket.setNoDelay(true);
    socket.on('data', d => { try { this._onData(d); } catch (e) { this.emit('error', e); this.close(1002); } });
    socket.on('error', () => this.close());
    socket.on('close', () => this.close());
  }

  _onData(d) {
    this.buf = Buffer.concat([this.buf, Buffer.from(d)]);
    for (;;) {
      if (this.closed) return;
      const f = decode(this.buf);
      if (!f) break;
      this.buf = Buffer.from(this.buf.subarray(f.consumed));
      this._onFrame(f);
    }
  }

  _onFrame(f) {
    if (f.opcode === OP.CLOSE) { this.close(1000); return; }
    if (f.opcode === OP.PING) { this.send(f.payload, OP.PONG); return; }
    if (f.opcode === OP.PONG) { this.lastPongAt = Date.now(); this.emit('pong'); return; }

    if (f.opcode === OP.CONT) {
      if (!this.frag) { this.close(1002); return; }
      /* 分片累积必须封顶：以前只判单帧长度，客户端发无限多个小分片就能把内存吃干 */
      this.frag.bytes += f.payload.length;
      if (this.frag.bytes > MAX_PAYLOAD) { this.close(1009); return; }
      this.frag.chunks.push(f.payload);
      if (f.fin) {
        const full = Buffer.concat(this.frag.chunks);
        const op = this.frag.opcode;
        this.frag = null;
        this._emitMessage(op, full);
      }
      return;
    }
    /* TEXT / BIN */
    if (!f.fin) { this.frag = { opcode: f.opcode, chunks: [f.payload], bytes: f.payload.length }; return; }
    this._emitMessage(f.opcode, f.payload);
  }

  _emitMessage(opcode, payload) {
    if (opcode === OP.TEXT) this.emit('message', payload.toString('utf8'));
    else this.emit('binary', payload);
  }

  send(data, opcode = OP.TEXT) {
    if (this.closed || !this.socket.writable) return false;
    try {
      const flushed = this.socket.write(encode(data, opcode));
      /* 背压：write 返回 false 说明内核发送缓冲满了。积压超过上限 = 这个客户端收不动了，
         以前照发不管，积压只涨不消（内存与事件循环都被它占着），这里按上限踢掉。 */
      if (!flushed && (this.socket.writableLength || 0) > MAX_BACKLOG) {
        this.emit('overflow', this.socket.writableLength);
        this.close(1009);
        return false;
      }
      return true;
    } catch (e) { this.close(); return false; }
  }

  sendJson(obj) { return this.send(JSON.stringify(obj)); }

  close(code = 1000) {
    if (this.closed) return;
    this.closed = true;
    try {
      const b = Buffer.alloc(2);
      b.writeUInt16BE(code & 0xffff, 0);
      this.socket.write(encode(b, OP.CLOSE));
    } catch (e) { /* 连接已经断了 */ }
    try { this.socket.end(); } catch (e) { /* 同上 */ }
    this.emit('close', { code });
  }
}

export class WsHub extends EventEmitter {
  /** @param {{path?:string, heartbeatMs?:number, log?:object}} opts */
  constructor(opts = {}) {
    super();
    this.path = opts.path || '/ws';
    this.heartbeatMs = opts.heartbeatMs || 30000;
    this.log = opts.log || console;
    /* 跨域 WS 只在 HTTP 侧明确开了 CORS 时才允许（开发期 vite dev server 要用） */
    this.allowCrossOrigin = opts.allowCrossOrigin === true;
    this.clients = new Set();
    this._hb = null;
  }

  /** 挂到 http.Server 上：只接管 this.path 的 upgrade，其余直接掐掉 */
  attach(server) {
    server.on('upgrade', (req, socket, head) => {
      let pathname = '';
      try { pathname = new URL(req.url, 'http://' + (req.headers.host || '127.0.0.1')).pathname; }
      catch (e) { pathname = String(req.url || '').split('?')[0]; }

      if (pathname !== this.path) { socket.destroy(); return; }

      /* 握手校验：RFC 6455 要求带 Sec-WebSocket-Version: 13 —— 不校验的话任何 HTTP
         客户端都能拿到 101 和后续数据流。
         Origin：浏览器一定带；自检脚本 / curl 这类非浏览器客户端不带 —— 缺席放行，
         带了就必须同源（cfg.server.cors === true 时才允许跨域，与 HTTP 侧口径一致）。 */
      if (String(req.headers['sec-websocket-version'] || '') !== '13') {
        return rejectHandshake(socket, 426, 'Upgrade Required');
      }
      const key = req.headers['sec-websocket-key'];
      if (!key) { rejectHandshake(socket, 400, 'Bad Request'); return; }
      if (!this._originOk(req)) {
        this.log.warn('[WS] 拒绝跨域握手：Origin=' + req.headers.origin + ' Host=' + (req.headers.host || ''));
        return rejectHandshake(socket, 403, 'Forbidden');
      }

      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Accept: ' + acceptKey(key) + '\r\n\r\n'
      );

      const client = new WsClient(socket, req);
      /* joinedAt / rosterStamp 用来判断"这个页面手里的房间表是不是最新的"：
         新接入一律算未知（null），要等它拉过一次全量（见 markFresh）才敢给它推房间。 */
      client.joinedAt = Date.now();
      client.rosterStamp = null;
      this.clients.add(client);
      client.on('close', () => this.clients.delete(client));
      client.on('message', txt => {
        /* 页面回的应用层 pong 也算"活着"（协议层 pong 在 WsClient._onFrame 里记） */
        if (txt && txt.indexOf('pong') >= 0) client.lastPongAt = Date.now();
        this.emit('message', client, txt);
      });

      /* upgrade 时可能已经有业务数据混在同一个 TCP 段里，喂回去别丢 */
      if (head && head.length) client._onData(head);
      this.emit('connection', client);
    });

    if (this.heartbeatMs > 0) {
      this._hb = setInterval(() => this.ping(), this.heartbeatMs);
      if (this._hb.unref) this._hb.unref();
    }
    return this;
  }

  get size() { return this.clients.size; }

  /** 同源判定：Origin 缺席（非浏览器客户端）放行；带了就比 host，跨域只在明确开了 CORS 时允许 */
  _originOk(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    let host = '';
    try { host = new URL(origin).host; } catch (e) { return false; }
    const expect = String(req.headers.host || '');
    if (host && expect && host.toLowerCase() === expect.toLowerCase()) return true;
    return this.allowCrossOrigin;
  }

  /** 心跳间隔热改（设置页改完立刻生效，不用重启） */
  setHeartbeat(ms) {
    const v = Math.max(0, Number(ms) || 0);
    if (v === this.heartbeatMs) return this.heartbeatMs;
    this.heartbeatMs = v;
    if (this._hb) { clearInterval(this._hb); this._hb = null; }
    if (v > 0) {
      this._hb = setInterval(() => this.ping(), v);
      if (this._hb.unref) this._hb.unref();
    }
    return v;
  }

  ping() {
    const now = Date.now();
    /* 只发 ping 不判 pong 的话，半开连接（对端拔网线 / 断电）会永远留在 clients 里：
       内存一直涨，广播也一直往一个死 socket 上写。2.5 个心跳周期没回 pong 就踢。 */
    const grace = this.heartbeatMs * 2.5;
    this.clients.forEach(c => {
      const idle = now - (c.lastPongAt || c.joinedAt || now);
      if (grace > 0 && idle > grace) {
        this.log.warn('[WS] 客户端 ' + c.remote + ' 心跳超时（' + Math.round(idle / 1000) + 's 没回 pong），主动断开');
        c.close(1001);
        return;
      }
      c.send('', OP.PING);
    });
  }

  /**
   * 广播 JSON；契约 §3 的两种消息：{type:'snapshot',data} 与 {type:'event',data}
   * @param {object} obj 默认载荷
   * @param {(c:object)=>object|null|false} [vary] 逐个客户端改载荷：
   *        null / undefined = 用默认；对象 = 用它；false = 这个客户端不发
   */
  broadcast(obj, vary) {
    let n = 0;
    if (typeof vary !== 'function') {
      this.clients.forEach(c => { if (c.sendJson(obj)) n++; });
      return n;
    }
    this.clients.forEach(c => {
      const v = vary(c);
      if (v === false) return;
      if (c.sendJson(v || obj)) n++;
    });
    return n;
  }

  /**
   * 把"刚刚加载完页面"的客户端标记成已同步房间表。
   * 页面加载的顺序是：WS 连上 → 立刻拉一次全量（GET /api/v1/state）。
   * 所以全量一到，就把这一小段时间里新接入的客户端认成"手里是新房名"；
   * 更早接入的老页面继续不给它们推房间，免得新旧房间行并存。
   */
  markFresh(stamp, windowMs = 5000) {
    const now = Date.now();
    let n = 0;
    this.clients.forEach(c => {
      if (now - (c.joinedAt || 0) <= windowMs) { c.rosterStamp = stamp; n++; }
    });
    return n;
  }

  /** 有多少客户端还在拿旧房间表（用于日志提醒） */
  staleCount(stamp) {
    let n = 0;
    this.clients.forEach(c => { if (c.rosterStamp !== stamp) n++; });
    return n;
  }

  stop() {
    if (this._hb) clearInterval(this._hb);
    this.clients.forEach(c => c.close(1001));
    this.clients.clear();
  }
}

export { encode, decode, acceptKey };

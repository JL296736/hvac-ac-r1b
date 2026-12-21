/* rtu.js — Modbus RTU 主站：请求排队、成帧、超时重试
 *
 * 485 是半双工，同一时刻只能有一个请求在路上，所以这里用一条串行队列：
 * ask() 只入队，_pump() 保证一次只发一个，收完（或超时重试耗尽）再发下一个。
 *
 * 成帧要点（协议 §6.2 / §7）：
 *   - 回包长度不固定：0x41 永远以响应第 3 字节的片数 N 为准；0x42 / 0x43 定长。
 *   - 异常应答：功能码最高位置 1 + 1 字节异常码，共 5 字节。
 *   - CRC 错 / 地址不对 / 帧长不对 → 从站不回，按超时处理并重试。
 */

import { EventEmitter } from 'node:events';
import { verifyCrc } from '../protocol/crc.js';
import { EXC_BIT, EXCEPTION_TEXT, FIXED_RESP_LEN } from '../protocol/frames.js';

/**
 * 从接收缓冲里切出一帧完整响应。
 * 从 i 开始扫：地址对 + 功能码对（正常或异常），按长度取整帧，CRC 不对就换下一个起点继续扫。
 * @returns {null | {len:number, frame:Buffer, exception:boolean, code?:number}} null = 还没收全
 */
export function takeFrame(buf, addr, fc) {
  const excFc = (fc | EXC_BIT) & 0xff;
  for (let i = 0; i + 3 <= buf.length; i++) {
    if (buf[i] !== (addr & 0xff)) continue;
    const f = buf[i + 1];
    if (f !== fc && f !== excFc) continue;

    if (f & EXC_BIT) {
      if (i + 5 > buf.length) return null;
      const frame = Buffer.from(buf.subarray(i, i + 5));
      if (!verifyCrc(frame)) continue;
      return { len: i + 5, frame, exception: true, code: frame[2] };
    }

    let total = FIXED_RESP_LEN[fc];
    if (total == null) {
      /* 0x41：片数在第 3 字节，长度 = 3 + N×10 + 2 */
      if (i + 3 > buf.length) return null;
      total = 3 + buf[i + 2] * 10 + 2;
    }
    if (i + total > buf.length) return null;

    const frame = Buffer.from(buf.subarray(i, i + total));
    if (!verifyCrc(frame)) continue;          // CRC 错：跳到下一个候选起点，别把整段丢掉
    return { len: i + total, frame, exception: false };
  }
  return null;
}

/**
 * 监听模式用：不知道从站地址、也没发过请求，从任意字节流里扫出 CRC 正确的
 * 0x41/0x42/0x43 帧（或它们的异常应答）。设备主动上传的数据就靠它成帧。
 * @returns {null | {len:number, frame:Buffer, fc:number, addr:number, exception:boolean, code?:number}}
 *          null = 还没收全 / 没扫到（调用方继续攒字节）
 */
export function takeAnyFrame(buf) {
  const KNOWN = [0x41, 0x42, 0x43];
  for (let i = 0; i + 4 <= buf.length; i++) {
    const fc = buf[i + 1] & 0x7f;
    if (KNOWN.indexOf(fc) < 0) continue;

    if (buf[i + 1] & 0x80) {
      if (i + 5 > buf.length) return null;           // 异常应答 5 字节，可能还没收全
      const frame = Buffer.from(buf.subarray(i, i + 5));
      if (!verifyCrc(frame)) continue;
      return { len: i + 5, frame, fc, addr: buf[i], exception: true, code: frame[2] };
    }

    let total = FIXED_RESP_LEN[fc];
    if (total == null) {
      if (i + 3 > buf.length) return null;
      const n = buf[i + 2];
      if (n > 100) continue;                         // 片数超协议上限（≤100）：这不是帧，是巧合字节
      total = 3 + n * 10 + 2;
    }
    if (i + total > buf.length) return null;         // 没收全：等下一段

    const frame = Buffer.from(buf.subarray(i, i + total));
    if (!verifyCrc(frame)) continue;
    return { len: i + total, frame, fc, addr: buf[i], exception: false };
  }
  return null;
}

export class RtuMaster extends EventEmitter {
  /**
   * @param {object} transport 见 serial/transport.js（提供 open/close/write/isOpen + data/error/close 事件）
   * @param {object} opts { slaveId, timeoutMs, retry, frameGapMs, discardEcho }
   */
  constructor(transport, opts) {
    super();
    this.t = transport;
    this.opts = {
      slaveId: 1, timeoutMs: 1500, retry: 2, frameGapMs: 10, discardEcho: true,
      ...(opts || {})
    };
    this.queue = [];
    this.busy = false;
    this.buf = Buffer.alloc(0);
    this.waiting = null;
    this.stats = { sent: 0, ok: 0, timeout: 0, crcError: 0, exception: 0 };

    this.t.on('data', chunk => this._onData(chunk));
    this.t.on('error', err => this._abortAll(err));
    this.t.on('close', () => this._abortAll(new Error('串口已关闭')));
  }

  get isOpen() { return !!this.t.isOpen; }

  /**
   * 发一条请求。
   * @param {number} fc 功能码
   * @param {number[]|Buffer} payload 完整请求帧（由 frames.js 的 reqXxx 生成）
   * @param {number} [timeoutMs]
   * @param {{raw?:boolean, settleMs?:number}} [opt]
   *        raw = 透传模式：不按 485 帧解析、不校验地址与 CRC，超时窗口内收到什么就返回什么。
   *        给 AT 指令这类"ASCII 问答"用的 —— 那种口子回的是 "OK\r\n"，没有 CRC 也没有功能码，
   *        走常规成帧必然判成超时。raw 模式也不重试（AT 指令重试等于重复动作）。
   */
  ask(fc, payload, timeoutMs, opt) {
    const o = opt || {};
    return new Promise((resolve, reject) => {
      if (!this.t.isOpen) return reject(new Error('串口未打开'));
      this.queue.push({
        fc, payload: Buffer.from(payload), timeoutMs, attempt: 0, resolve, reject,
        raw: !!o.raw, settleMs: Math.max(20, Math.min(5000, Number(o.settleMs) || 150))
      });
      this._pump();
    });
  }

  _pump() {
    if (this.busy || !this.queue.length) return;
    if (!this.t.isOpen) { this._abortAll(new Error('串口未打开')); return; }
    this._send(this.queue.shift());
  }

  _send(job) {
    this.busy = true;
    this.stats.sent++;
    this.buf = Buffer.alloc(0);
    /* 调试台的报文轨迹靠这些事件驱动；没有监听者时 emit 是空操作，不影响热路径 */
    this.emit('tx', { fc: job.fc, frame: job.payload, attempt: job.attempt });

    const timer = setTimeout(() => {
      /* 透传模式：只要收到过字节就算成功，把收到的原样返回（AT 回包没有 CRC，没法判"收全"） */
      if (job.raw && this.buf.length) {
        const got = Buffer.from(this.buf);
        this.buf = Buffer.alloc(0);
        this.stats.ok++;
        this.emit('rx', { fc: job.fc, frame: got });
        this._finish(job, got, null);
        return;
      }
      this.stats.timeout++;
      /* ★ 半截回包不丢：超时前已经收到、但没收全的字节，原样带给轨迹和存档 ——
         现场"回包不完全"的排障就靠它：能看出从站到底回了几个字节、断在哪。
         缓冲随即清空：这些字节已经进轨迹了，留着只会污染下一次请求的成帧。 */
      const partial = this.buf.length ? Buffer.from(this.buf) : null;
      this.buf = Buffer.alloc(0);
      this.emit('timeout', { fc: job.fc, attempt: job.attempt, frame: partial, partialBytes: partial ? partial.length : 0 });
      if (job.raw) {
        this._finish(job, null, new Error('等待响应超时（透传模式，' + (job.timeoutMs || this.opts.timeoutMs) + 'ms 内没有任何回包）'));
        return;
      }
      if (job.attempt < this.opts.retry) {
        job.attempt++;
        this.emit('retry', { fc: job.fc, attempt: job.attempt });
        this._send(job);
      } else {
        this._finish(job, null, new Error('等待响应超时（功能码 0x' + job.fc.toString(16) + '，已重试 ' + this.opts.retry + ' 次）'));
      }
    }, job.timeoutMs || this.opts.timeoutMs);

    this.waiting = { job, timer, sent: job.payload };
    try {
      this.t.write(job.payload);
    } catch (e) {
      clearTimeout(timer);
      this._finish(job, null, e);
    }
  }

  _onData(chunk) {
    this.buf = Buffer.concat([this.buf, Buffer.from(chunk)]);
    const w = this.waiting;
    if (!w) return;                                   // 没有在等的请求：半双工残留，丢弃

    /* 有些 USB-RS485 适配器会把自己发出去的字节回显回来，先剥掉（长度刚好等于请求帧且内容一致才剥） */
    if (this.opts.discardEcho && this.buf.length >= w.sent.length) {
      if (this.buf.subarray(0, w.sent.length).equals(w.sent)) {
        this.buf = Buffer.from(this.buf.subarray(w.sent.length));
      }
    }

    /* 透传模式：收到东西后等一段静默时间就当收完（AT 应答一般以 \r\n 收尾，没法靠长度判） */
    if (w.job.raw) {
      if (!this.buf.length) return;
      if (w.settleTimer) clearTimeout(w.settleTimer);
      w.settleTimer = setTimeout(() => {
        clearTimeout(w.timer);
        const got = Buffer.from(this.buf);
        this.buf = Buffer.alloc(0);
        this.stats.ok++;
        this.emit('rx', { fc: w.job.fc, frame: got });
        this._finish(w.job, got, null);
      }, w.job.settleMs);
      return;
    }

    const r = takeFrame(this.buf, this.opts.slaveId, w.job.fc);
    if (!r) return;                                   // 没收全，等下一段

    this.buf = Buffer.from(this.buf.subarray(r.len));
    clearTimeout(w.timer);

    if (r.exception) {
      this.stats.exception++;
      const text = EXCEPTION_TEXT[r.code] || ('未知异常码 0x' + r.code.toString(16));
      this.emit('rx', { fc: w.job.fc, frame: r.frame, exception: true, code: r.code });
      this._finish(w.job, null, new Error('从站异常应答 0x' + r.code.toString(16) + '：' + text));
      return;
    }
    this.stats.ok++;
    this.emit('rx', { fc: w.job.fc, frame: r.frame, exception: false });
    this._finish(w.job, r.frame, null);
  }

  _finish(job, frame, err) {
    const w = this.waiting;
    if (w && w.settleTimer) { clearTimeout(w.settleTimer); w.settleTimer = null; }
    this.waiting = null;
    /* 帧间隔：两帧之间留 ≥ t3.5（9600 下约 4ms，这里按配置留 10ms 更稳） */
    const gap = Math.max(0, this.opts.frameGapMs | 0);
    setTimeout(() => {
      this.busy = false;
      if (err) job.reject(err); else job.resolve(frame);
      this._pump();
    }, gap);
  }

  _abortAll(err) {
    const w = this.waiting;
    if (w) { clearTimeout(w.timer); this.waiting = null; w.job.reject(err); }
    const rest = this.queue.splice(0, this.queue.length);
    rest.forEach(j => j.reject(err));
    this.busy = false;
  }
}

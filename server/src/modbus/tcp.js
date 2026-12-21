/* tcp.js — Modbus TCP 客户端（零第三方依赖，只用 Node 内置 net）
 *
 * 这是"后端 → PLC"的以太网通道，和现有"后端 ← 探头"的 RS-485 通道是两条并列通道：
 *   485 通道  ：串口 + 私有功能码（0x41/0x42/0x43）→ 叶子温/湿/CO₂，只读
 *   本通道    ：以太网 + 标准 Modbus 功能码 → 反馈量（线圈）+ 电气量/参数（保持寄存器），可读可写
 * 关掉 modbus.enabled 就完全回到纯 485 的样子，两者互不影响。
 *
 * 功能码（点位表里只出现这几类，别的遇到就报"不支持"，不瞎发）：
 *   0x01 读线圈        ← 布尔反馈 0x00001~0x00040
 *   0x02 读离散输入    ← 同上，现场 0x01 回 0x81 就换这个（config.modbus.boolFc）
 *   0x03 读保持寄存器  ← 电气量 / 区域参数 4x00211~4x00328
 *   0x04 读输入寄存器  ← 预留
 *   0x05 写单个线圈    ← DO 输出区 0x00041~0x00060
 *   0x06 写单个寄存器  ← 区域控制参数 / 区域最高温湿（表里标 R/W 的区）
 *
 * 连接用长连接：PLC 一般只允许几个并发连接，每次读都新建会把它的连接池占满
 * （表现就是读着读着全超时），所以连上就一直用，断了下次自动重连。
 */

import { Socket } from 'node:net';

export const FC_READ_COILS = 0x01;
export const FC_READ_DISCRETE = 0x02;
export const FC_READ_HOLDING = 0x03;
export const FC_READ_INPUT = 0x04;
export const FC_WRITE_COIL = 0x05;
export const FC_WRITE_REGISTER = 0x06;
export const FC_WRITE_COILS = 0x0f;
export const FC_WRITE_REGISTERS = 0x10;

/* 一次最多读 125 个寄存器 / 2000 个位（Modbus 协议规定） */
export const MAX_REGS_PER_READ = 125;
export const MAX_BITS_PER_READ = 2000;

/* 各类型占几个寄存器 */
const TYPE_REGS = { u16: 1, i16: 1, u32: 2, i32: 2, f32: 2 };

const BIT_FCS = new Set([FC_READ_COILS, FC_READ_DISCRETE]);
const ECHO_FCS = new Set([FC_WRITE_COIL, FC_WRITE_REGISTER]);
const WRITE_MULTI_FCS = new Set([FC_WRITE_COILS, FC_WRITE_REGISTERS]);

const EXCEPTION_TEXT = {
  0x01: '非法功能（设备不支持这个功能码）',
  0x02: '非法数据地址（寄存器地址不存在）',
  0x03: '非法数据值（写入的值超出设备允许范围）',
  0x04: '从站设备故障',
  0x05: '确认（设备处理中，稍后重试）',
  0x06: '从站忙',
  0x0a: '网关路径不可用',
  0x0b: '网关目标无响应',
};

export class ModbusTcpClient {
  constructor({ host, port = 502, unit = 1, timeoutMs = 2000, log = () => {} } = {}) {
    this.host = host;
    this.port = Number(port) || 502;
    this.unit = Number(unit) || 1;
    this.timeoutMs = Number(timeoutMs) || 2000;
    this.log = log;
    this.sock = null;
    this.tid = 0;
    this.buf = Buffer.alloc(0);
    this.pending = null;
    this.lastError = null;
    this.lastOkAt = null;
    this.rounds = 0;
    this.ok = 0;
    this.fail = 0;
    this.stats_timeouts = 0;
  }

  get connected() {
    return !!this.sock && !this.sock.destroyed;
  }

  connect() {
    if (this.connected) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const sock = new Socket();
      sock.setNoDelay(true);
      const done = (err) => {
        sock.removeListener('error', onErr);
        sock.removeListener('connect', onOk);
        if (err) reject(err);
        else resolve();
      };
      const onErr = (e) => done(e);
      const onOk = () => {
        this.sock = sock;
        sock.on('data', (chunk) => this.onData(chunk));
        sock.on('error', (e) => {
          this.lastError = e.message;
          this.teardown();
        });
        sock.on('close', () => this.teardown());
        done(null);
      };
      sock.once('error', onErr);
      sock.once('connect', onOk);
      sock.connect(this.port, this.host);
    });
  }

  onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const frame = this.takeFrame();
      if (!frame) break;
      const p = this.pending;
      this.pending = null;
      if (!p) continue;
      try {
        p.resolve(parseResponse(frame, p.tid, p.fc, p.echo));
      } catch (e) {
        p.reject(e);
      }
    }
  }

  takeFrame() {
    if (this.buf.length < 8) return null;
    const len = this.buf.readUInt16BE(4);
    const total = 6 + len;
    if (this.buf.length < total) return null;
    const frame = this.buf.subarray(0, total);
    this.buf = this.buf.subarray(total);
    return frame;
  }

  teardown() {
    if (this.sock) {
      try { this.sock.destroy(); } catch { /* ignore */ }
    }
    this.sock = null;
    const p = this.pending;
    this.pending = null;
    if (p) p.reject(new Error(`连接已断开（${this.host}:${this.port}）`));
  }

  close() {
    this.teardown();
  }

  async request(fc, addr, count) {
    return this.transact(buildReadPdu(fc, addr, count), fc, { addr, count });
  }

  async transact(pdu, expectFc, echo = null) {
    if (!this.connected) await this.connect();
    const tid = (this.tid = (this.tid + 1) & 0xffff);
    const mbap = Buffer.from([(tid >> 8) & 0xff, tid & 0xff, 0, 0, 0, pdu.length + 1, this.unit]);
    const frame = Buffer.concat([mbap, pdu]);

    this.rounds += 1;
    const res = await new Promise((resolve, reject) => {
      let timer = null;
      let done = false;
      const finish = (err, value) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        if (this.pending === pending) this.pending = null;
        if (err) reject(err);
        else resolve(value);
      };

      const pending = {
        tid,
        fc: expectFc,
        echo,
        resolve: (v) => finish(null, v),
        reject: (e) => finish(e),
      };

      timer = setTimeout(() => {
        this.stats_timeouts = (this.stats_timeouts ?? 0) + 1;
        finish(new Error(`Modbus 超时 ${this.timeoutMs}ms (fc=0x${expectFc.toString(16)} addr=${echo?.addr ?? '?'} tid=${tid})`));
      }, this.timeoutMs);

      this.pending = pending;

      if (!this.sock || this.sock.destroyed) {
        finish(new Error(`连接已断开（${this.host}:${this.port}）`));
        return;
      }
      try {
        this.sock.write(frame);
      } catch (e) {
        finish(e);
      }
    });

    this.ok += 1;
    this.lastOkAt = new Date().toISOString();
    this.lastError = null;
    return res;
  }

  async readRegisters(fc, addr, count) {
    if (fc !== FC_READ_HOLDING && fc !== FC_READ_INPUT) {
      throw new Error(`readRegisters 只支持 0x03/0x04，收到 0x${Number(fc).toString(16)}`);
    }
    if (count < 1 || count > MAX_REGS_PER_READ) {
      throw new Error(`单次读取寄存器数 ${count} 超出范围（1~${MAX_REGS_PER_READ}）`);
    }
    return this.request(fc, addr, count);
  }

  async readBits(fc, addr, count) {
    if (fc !== FC_READ_COILS && fc !== FC_READ_DISCRETE) {
      throw new Error(`readBits 只支持 0x01/0x02，收到 0x${Number(fc).toString(16)}`);
    }
    if (count < 1 || count > MAX_BITS_PER_READ) {
      throw new Error(`单次读取位数 ${count} 超出范围（1~${MAX_BITS_PER_READ}）`);
    }
    return this.request(fc, addr, count);
  }

  async writeCoil(addr, on) {
    const value = on ? 0xff00 : 0x0000;
    const pdu = Buffer.from([FC_WRITE_COIL, (addr >> 8) & 0xff, addr & 0xff, (value >> 8) & 0xff, value & 0xff]);
    return this.transact(pdu, FC_WRITE_COIL, { addr, value });
  }

  async writeRegister(addr, value) {
    if (!Number.isInteger(value) || value < -32768 || value > 65535) {
      throw new Error(`写寄存器值 ${value} 不是 16 位整数（-32768~65535）`);
    }
    const raw = value < 0 ? value + 0x10000 : value;
    const pdu = Buffer.from([FC_WRITE_REGISTER, (addr >> 8) & 0xff, addr & 0xff, (raw >> 8) & 0xff, raw & 0xff]);
    return this.transact(pdu, FC_WRITE_REGISTER, { addr, value: raw });
  }

  async writeRegisters(addr, values) {
    const list = [...values];
    if (!list.length || list.length > 123) throw new Error(`写寄存器数量 ${list.length} 超出范围（1~123）`);
    const body = Buffer.alloc(list.length * 2);
    list.forEach((v, i) => {
      const raw = v < 0 ? v + 0x10000 : v;
      body.writeUInt16BE(raw & 0xffff, i * 2);
    });
    const pdu = Buffer.concat([
      Buffer.from([FC_WRITE_REGISTERS, (addr >> 8) & 0xff, addr & 0xff, 0, list.length, body.length]),
      body,
    ]);
    return this.transact(pdu, FC_WRITE_REGISTERS, { addr, count: list.length });
  }
}

/* --------------------------- 帧编解码 --------------------------- */

export function buildReadPdu(fc, addr, count) {
  return Buffer.from([fc, (addr >> 8) & 0xff, addr & 0xff, (count >> 8) & 0xff, count & 0xff]);
}

export function withMbap(pdu, tid, unit) {
  const mbap = Buffer.from([(tid >> 8) & 0xff, tid & 0xff, 0, 0, 0, pdu.length + 1, unit]);
  return Buffer.concat([mbap, pdu]);
}

/**
 * 校验并拆出一帧响应。
 * 三种响应格式：读 0x01~0x04 = [fc][字节数][数据]；写 0x05/0x06 = [fc][地址2][值2]（原样回显）；
 * 写 0x0F/0x10 = [fc][起始地址2][数量2]。
 */
export function parseResponse(frame, expectTid, expectFc, echo = null) {
  if (frame.length < 9) throw new Error(`响应过短：${frame.length} 字节`);
  const tid = frame.readUInt16BE(0);
  const proto = frame.readUInt16BE(2);
  const len = frame.readUInt16BE(4);
  const unit = frame[6];
  const fc = frame[7];

  if (proto !== 0) throw new Error(`协议标识非 0（${proto}），不是 Modbus TCP`);
  if (len !== frame.length - 6) throw new Error(`长度字段 ${len} 与实际 ${frame.length - 6} 不符`);
  if (tid !== expectTid) throw new Error(`事务 ID 不匹配（期望 ${expectTid}，收到 ${tid}），已丢弃`);

  if (fc & 0x80) {
    const code = frame[8];
    const why = EXCEPTION_TEXT[code] ?? `未知异常码 0x${code.toString(16)}`;
    throw new Error(`Modbus 异常：${why}（功能码 0x${expectFc.toString(16)}，单元 ${unit}）`);
  }
  if (fc !== expectFc) throw new Error(`功能码不匹配（期望 0x${expectFc.toString(16)}，收到 0x${fc.toString(16)}）`);

  if (ECHO_FCS.has(expectFc) || WRITE_MULTI_FCS.has(expectFc)) {
    if (frame.length !== 12) {
      throw new Error(`写响应长度应为 12 字节（MBAP 7 + 地址 2 + 值/数量 2），实际 ${frame.length}`);
    }
    const addr = frame.readUInt16BE(8);
    const val = frame.readUInt16BE(10);
    if (echo && addr !== echo.addr) {
      throw new Error(`写回显地址不一致（期望 ${echo.addr}，收到 ${addr}）——总线上可能有别的设备在应答`);
    }
    if (echo && echo.value !== undefined && val !== echo.value) {
      throw new Error(`写回显值不一致（期望 0x${echo.value.toString(16).toUpperCase()}，收到 0x${val.toString(16).toUpperCase()}）——设备可能改写了请求，或写到别处了`);
    }
    if (echo && echo.count !== undefined && val !== echo.count) {
      throw new Error(`写回显数量不一致（期望 ${echo.count}，收到 ${val}）`);
    }
    return echo && echo.count !== undefined ? { addr, count: val } : { addr, value: val };
  }

  const byteCount = frame[8];
  const data = frame.subarray(9, 9 + byteCount);
  if (data.length !== byteCount) throw new Error('响应数据被截断（TCP 分包）');

  if (echo && echo.count !== undefined) {
    if (BIT_FCS.has(expectFc)) {
      const want = Math.ceil(echo.count / 8);
      if (byteCount !== want) {
        throw new Error(`位读取响应长度不符：请求 ${echo.count} 位应为 ${want} 字节，实际 ${byteCount} 字节`);
      }
    } else {
      const want = echo.count * 2;
      if (byteCount !== want) {
        throw new Error(`寄存器读取响应长度不符：请求 ${echo.count} 个寄存器应为 ${want} 字节，实际 ${byteCount} 字节`);
      }
    }
  }
  return data;
}

/* --------------------------- 数值编解码 --------------------------- */

export function decodeValue(buf, type = 'u16', wordOrder = 'ABCD') {
  const regs = TYPE_REGS[type];
  if (!regs) throw new Error(`不支持的数据类型：${type}`);
  if (!buf || buf.length < regs * 2) throw new Error(`数据长度不足：需要 ${regs * 2} 字节，实际 ${buf?.length ?? 0}`);

  if (regs === 1) {
    return type === 'i16' ? buf.readInt16BE(0) : buf.readUInt16BE(0);
  }

  const raw = [buf[0], buf[1], buf[2], buf[3]];
  const order = {
    ABCD: [0, 1, 2, 3],
    BADC: [1, 0, 3, 2],
    CDAB: [2, 3, 0, 1],
    DCBA: [3, 2, 1, 0],
  }[wordOrder];
  if (!order) throw new Error(`不支持的字序：${wordOrder}`);

  const b = Buffer.from(order.map((i) => raw[i]));
  if (type === 'f32') return b.readFloatBE(0);
  if (type === 'i32') return b.readInt32BE(0);
  return b.readUInt32BE(0);
}

export const regsOf = (type) => TYPE_REGS[type] ?? 1;

export function bitAt(buf, i) {
  if (!buf || i < 0) return 0;
  const byte = buf[i >> 3];
  if (byte === undefined) return 0;
  return (byte >> (i & 7)) & 1;
}

export function decodeBits(buf, count) {
  const out = [];
  for (let i = 0; i < count; i += 1) out.push(bitAt(buf, i));
  return out;
}

export function encodeValue(value, type = 'u16', wordOrder = 'ABCD') {
  const regs = TYPE_REGS[type];
  if (!regs) throw new Error(`不支持的数据类型：${type}`);

  if (type === 'f32') {
    const buf = Buffer.alloc(4);
    buf.writeFloatBE(Number(value), 0);
    return applyWordOrder(buf, wordOrder);
  }

  const isInt = Number.isInteger(value);
  if (!isInt) throw new Error(`要写的值 ${value} 不是整数（寄存器只能存整数，请先按系数换算）`);

  if (regs === 1) {
    const lim = type === 'i16' ? [-32768, 32767] : [0, 65535];
    if (value < lim[0] || value > lim[1]) {
      throw new Error(`值 ${value} 超出 ${type} 范围（${lim[0]}~${lim[1]}）`);
    }
    const buf = Buffer.alloc(2);
    if (type === 'i16') buf.writeInt16BE(value, 0);
    else buf.writeUInt16BE(value, 0);
    return buf;
  }

  const lim = type === 'i32' ? [-2147483648, 2147483647] : [0, 4294967295];
  if (value < lim[0] || value > lim[1]) throw new Error(`值 ${value} 超出 ${type} 范围（${lim[0]}~${lim[1]}）`);
  const buf = Buffer.alloc(4);
  if (type === 'i32') buf.writeInt32BE(value, 0);
  else buf.writeUInt32BE(value, 0);
  return applyWordOrder(buf, wordOrder);
}

function applyWordOrder(buf, wordOrder) {
  const order = {
    ABCD: [0, 1, 2, 3],
    BADC: [1, 0, 3, 2],
    CDAB: [2, 3, 0, 1],
    DCBA: [3, 2, 1, 0],
  }[wordOrder];
  if (!order) throw new Error(`不支持的字序：${wordOrder}`);
  return Buffer.from(order.map((i) => buf[i]));
}

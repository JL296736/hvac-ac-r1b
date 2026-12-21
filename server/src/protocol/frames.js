/* frames.js — 三条自定义功能码的组帧与解帧
 *
 * 0x42 读节点表：req 4B → resp 69B（addr fc 0x40 + 64B + crc）
 * 0x43 读叶子表：req 4B → resp 260B（addr fc 0xFF + 255B + crc）
 * 0x41 读叶子数据：req 7B → resp 3 + N×10 + 2（N 由响应第 3 字节给，每次可能不同，永远以它为准）
 *
 * 异常应答：功能码最高位置 1，后面 1 字节异常码，不带数据。
 * CRC 错 / 地址不对 / 帧长不对 → 从站一个字都不回（由 rtu.js 按超时重试处理）。
 */

import { withCrc } from './crc.js';

export const FC_LEAF_DATA = 0x41;
export const FC_NODE_TABLE = 0x42;
export const FC_LEAF_TABLE = 0x43;
export const EXC_BIT = 0x80;

/** 响应固定长度：0x42 = 69，0x43 = 260；0x41 变长，填 null */
export const FIXED_RESP_LEN = { 0x42: 69, 0x43: 260, 0x41: null };

/** 无效值哨兵（协议 §6/§7） */
export const INVALID = {
  CO2: 0xffff,       // ppm
  HUMIDITY: 0xffff,  // %
  TEMP: -32768       // 0x8000 按 s16 读；注意 0xFFFF 按 s16 是 -1，不是无效值
};

export const EXCEPTION_TEXT = {
  0x01: '非法功能码（发了写指令或没实现的功能码）',
  0x02: '非法地址（起始 S# 越界）',
  0x03: '非法数量（数量 > 100 或请求长度不对）'
};

/* ---------------- 组帧 ---------------- */

function build(addr, fc, data) {
  return withCrc(Buffer.from([addr & 0xff, fc & 0xff, ...(data || [])]));
}

/** 0x42 读节点表 */
export function reqNodeTable(addr) {
  return build(addr, FC_NODE_TABLE, []);
}

/** 0x43 读叶子表 */
export function reqLeafTable(addr) {
  return build(addr, FC_LEAF_TABLE, []);
}

/**
 * 0x41 读叶子数据
 * @param {number} addr   从站地址
 * @param {number} startSid 起始 S#（1..255，填 0 按 1 处理）
 * @param {number} count  1..100；0 = 全部
 * @param {number} node   0 = 不限；否则只要这台节点的
 */
export function reqLeafData(addr, startSid = 1, count = 0, node = 0) {
  return build(addr, FC_LEAF_DATA, [startSid & 0xff, count & 0xff, node & 0xff]);
}

/* ---------------- 解帧 ---------------- */

/** 0x42：第 k 个数据字节 = 节点号 k+1；1 = 在册 */
export function parseNodeTable(frame) {
  if (frame.length !== 69) throw new Error('节点表响应长度应为 69，实际 ' + frame.length);
  if (frame[2] !== 0x40) throw new Error('节点表字节数应为 0x40，实际 0x' + frame[2].toString(16));
  const nodes = [];
  for (let i = 0; i < 64; i++) if (frame[3 + i]) nodes.push(i + 1);
  return { nodes };
}

/** 0x43：第 n 个数据字节 = S# n+1 的归属节点号；0 = 没有这片 */
export function parseLeafTable(frame) {
  if (frame.length !== 260) throw new Error('叶子表响应长度应为 260，实际 ' + frame.length);
  if (frame[2] !== 0xff) throw new Error('叶子表字节数应为 0xFF，实际 0x' + frame[2].toString(16));
  const map = new Map();          // S# → 节点号（只存非 0，即真正在册的叶子）
  for (let n = 1; n <= 255; n++) {
    const node = frame[3 + (n - 1)];
    if (node) map.set(n, node);
  }
  return { map };
}

/** 0x41：每条记录 10 字节，见协议 §5.3 */
export function parseLeafData(frame) {
  const n = frame[2];
  const expect = 3 + n * 10 + 2;
  if (frame.length !== expect) {
    throw new Error('叶子数据响应长度应为 ' + expect + '（片数 ' + n + '），实际 ' + frame.length);
  }
  const records = [];
  for (let i = 0; i < n; i++) {
    const o = 3 + i * 10;
    const co2Raw = frame.readUInt16BE(o + 3);
    const tempRaw = frame.readInt16BE(o + 5);
    const humRaw = frame.readUInt16BE(o + 7);
    records.push({
      sid: frame[o],
      node: frame[o + 1],
      /* 电量：u8，% ；（0 = 未接）不是无效哨兵，原样保留 */
      battery: frame[o + 2],
      co2: co2Raw === INVALID.CO2 ? null : co2Raw,
      /* 温度必须按 s16 解析：0x8000 = -32768 才是无效；0xFFFF 是 -0.1℃，别当无效 */
      temp: tempRaw === INVALID.TEMP ? null : Number((tempRaw / 10).toFixed(1)),
      humidity: humRaw === INVALID.HUMIDITY ? null : Number((humRaw / 10).toFixed(1)),
      hb: frame[o + 9]
    });
  }
  return { count: n, records };
}

/* ---------------- 从站侧组帧（模拟器用；真机不需要） ---------------- */

export function respNodeTable(addr, nodeSet) {
  const body = Buffer.alloc(64);
  nodeSet.forEach(n => { if (n >= 1 && n <= 64) body[n - 1] = 1; });
  return withCrc(Buffer.concat([Buffer.from([addr & 0xff, FC_NODE_TABLE, 0x40]), body]));
}

export function respLeafTable(addr, map) {
  const body = Buffer.alloc(255);
  map.forEach((node, sid) => { if (sid >= 1 && sid <= 255) body[sid - 1] = node & 0xff; });
  return withCrc(Buffer.concat([Buffer.from([addr & 0xff, FC_LEAF_TABLE, 0xff]), body]));
}

/** 把叶子记录打包成 10 字节一条；null 填对应的无效值哨兵 */
export function respLeafData(addr, records) {
  const n = Math.min(records.length, 255);
  const head = Buffer.from([addr & 0xff, FC_LEAF_DATA, n & 0xff]);
  const body = Buffer.alloc(n * 10);
  for (let i = 0; i < n; i++) {
    const r = records[i];
    const o = i * 10;
    body[o] = r.sid & 0xff;
    body[o + 1] = r.node & 0xff;
    body[o + 2] = r.battery & 0xff;
    body.writeUInt16BE(r.co2 == null ? INVALID.CO2 : (r.co2 & 0xffff), o + 3);
    const t10 = r.temp == null ? INVALID.TEMP : Math.round(r.temp * 10);
    body.writeInt16BE(t10, o + 5);
    body.writeUInt16BE(r.humidity == null ? INVALID.HUMIDITY : Math.round(r.humidity * 10), o + 7);
    body[o + 9] = r.hb & 0xff;
  }
  return withCrc(Buffer.concat([head, body]));
}

export function respException(addr, fc, code) {
  return withCrc(Buffer.from([addr & 0xff, (fc | EXC_BIT) & 0xff, code & 0xff]));
}

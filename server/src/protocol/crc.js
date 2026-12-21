/* crc.js — CRC-16/MODBUS
 *
 * 参数（与 _485取数协议_对外版 §2 一致）：初值 0xFFFF、多项式 0xA001、低字节先发。
 * 用查表法：一体机上一轮轮询要算几十次 CRC，逐位算没必要。
 */

const TABLE = (() => {
  const t = new Uint16Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let b = 0; b < 8; b++) c = (c & 1) ? ((c >>> 1) ^ 0xa001) : (c >>> 1);
    t[i] = c & 0xffff;
  }
  return t;
})();

/** 算 CRC-16/MODBUS（不含 CRC 字节本身） */
export function crc16(buf) {
  let crc = 0xffff;
  for (let i = 0; i < buf.length; i++) crc = ((crc >>> 8) ^ TABLE[(crc ^ buf[i]) & 0xff]) & 0xffff;
  return crc;
}

/** 在帧尾补上 CRC（低字节在前），返回新 Buffer */
export function withCrc(payload) {
  const p = Buffer.from(payload);
  const crc = crc16(p);
  return Buffer.concat([p, Buffer.from([crc & 0xff, (crc >>> 8) & 0xff])]);
}

/** 校验整帧（最后 2 字节是 CRC，低字节在前） */
export function verifyCrc(frame) {
  if (!Buffer.isBuffer(frame) || frame.length < 4) return false;
  return crc16(frame.subarray(0, frame.length - 2)) === frame.readUInt16LE(frame.length - 2);
}

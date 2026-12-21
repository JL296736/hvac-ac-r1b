/* trace.js — 报文轨迹：把最近若干条 485 收发留下来给调试台看
 *
 * 现场判断"到底发出去了没有 / 回了什么"，靠猜是猜不出来的：串口线松了、
 * 地址错了、CRC 不对，表现出来都是"超时"。这里把收发的原始帧留一份，
 * 页面上直接看十六进制，一眼能分清是"没发"还是"发了没回"。
 *
 * 固定容量环形缓冲：不落盘、不无限增长，进程重启即清空。
 */

const DEFAULT_MAX = 1000;

export class Trace {
  constructor(max = DEFAULT_MAX) {
    this.max = Math.max(1, max | 0);
    this.items = [];
    this.seq = 0;
  }

  /** @param {'tx'|'rx'|'timeout'|'error'} dir */
  push(dir, { fc = null, hex = '', note = '', ms = null } = {}) {
    const item = {
      seq: ++this.seq,
      at: new Date().toISOString(),
      t: Date.now(),
      dir,
      fc: fc == null ? null : fc,
      hex,
      note,
      ms
    };
    this.items.unshift(item);
    if (this.items.length > this.max) this.items.length = this.max;
    return item;
  }

  list(limit = DEFAULT_MAX) {
    return this.items.slice(0, Math.max(0, Math.min(this.max, limit | 0)));
  }

  clear() {
    this.items = [];
    this.seq = 0;
  }
}

/** Buffer / 数组 → "01 41 01 00 00 5C 3C" */
export function toHex(buf) {
  if (!buf) return '';
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const out = [];
  for (const x of b) out.push(x.toString(16).padStart(2, '0').toUpperCase());
  return out.join(' ');
}

/**
 * AT 指令文本 → Buffer。
 * AT 命令走的是 ASCII 而不是二进制帧，串口那头认的是 "AT+XXX\r\n" 这种字符串，
 * 让现场手拼十六进制既没必要也容易错，所以单独开一个入口。
 * @param {string} text  例如 "AT+TEMP?"
 * @param {{crlf?:boolean}} [opt] crlf=true（默认）在末尾补 \r\n —— 绝大多数模块靠它判断一行结束
 */
export function fromAscii(text, opt) {
  const s = String(text == null ? '' : text);
  if (!s.trim()) throw new Error('AT 指令是空的');
  const body = s.replace(/\r?\n$/, '');            /* 页面/用户自己带了换行就不重复补 */
  const withCrlf = (opt && opt.crlf === false) ? body : body + '\r\n';
  return Buffer.from(withCrlf, 'ascii');
}

/** 回包里可打印的 ASCII 部分（看 AT 应答必备：HEX 只能看到 4F 4B，看不出是 "OK"） */
export function asciiOf(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  let s = '';
  for (const x of b) s += (x >= 0x20 && x < 0x7f) ? String.fromCharCode(x) : '.';
  return s;
}

/** "01 41 01 00 00 5C 3C" / "014101000 05C3C" → Buffer；容忍空格与 0x 前缀 */
export function fromHex(text) {
  const clean = String(text || '')
    .replace(/0x/gi, '')
    .replace(/[^0-9a-fA-F]/g, '');
  if (!clean.length) throw new Error('帧是空的');
  if (clean.length % 2 !== 0) throw new Error('十六进制字节数不成对（' + clean.length + ' 个半字节）');
  const out = Buffer.alloc(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
  return out;
}

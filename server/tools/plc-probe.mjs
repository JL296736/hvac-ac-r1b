/* plc-probe.mjs — 现场 PLC 通讯体检（只读，不发任何写命令）
 *
 * 用途：接现场 PLC 后「连上了但读不到数」时，用它一次性把可能性逐条排掉。
 * 它会依次做这些事，每一件都单独出结论，不会因为前面失败就停下：
 *   1. TCP 能不能连上（顺便量一下握手耗时）
 *   2. 单元号（unit / 站号）到底认哪个：1~8 逐个试读一个寄存器
 *   3. 布尔量用 FC01（线圈）还是 FC02（离散输入）能读
 *   4. 地址基址 1 / 0 哪个对（4x00211 → 发 210 还是 211）
 *   5. 8 台设备的功率寄存器逐个读（读不到的单独标出来，不连坐）
 *   6. 区域最高温湿 / 区域控制参数 抽读
 *   7. 汇总一句话结论 + 下一步该改哪个配置键
 *
 * 用法（不用装任何依赖，用包里自带的 node 就行）：
 *   runtime\node-win-x64\node.exe server\tools\plc-probe.mjs
 *   runtime\node-win-x64\node.exe server\tools\plc-probe.mjs --host 192.0.2.10 --port 502
 *   runtime\node-win-x64\node.exe server\tools\plc-probe.mjs --scan-units --scan-base
 *
 * 参数：
 *   --host <ip>        默认取 server\config.json / config.default.json 里的 modbus.host
 *   --port <n>         默认 502
 *   --unit <n>         只试这个单元号（默认 1）；--scan-units 则 0~8 全试
 *   --base <0|1>       地址基址（默认 1）；--scan-base 则两个都试
 *   --timeout <ms>     单次请求超时，默认 2000
 *
 * 退出码：0 = 至少读到了功率；1 = 一个都没读到（看汇总里的原因提示）
 */

import net from 'node:net';
import path from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');

const EXC = {
  0x01: '非法功能（设备不支持该功能码）',
  0x02: '非法数据地址（寄存器/位地址不存在）',
  0x03: '非法数据值',
  0x04: '从站设备故障（PLC 程序或内部错误）',
  0x05: '确认（设备处理中）',
  0x06: '从站忙',
  0x0a: '网关路径不可用',
  0x0b: '网关目标无响应（网关后面那台 PLC 没应答）',
};

function argOf(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  return def;
}
const hasFlag = (name) => process.argv.includes('--' + name);

/** 从配置文件里取 modbus 段（现场实际生效的是 config.json 覆盖 config.default.json 之后的值） */
function loadCfg() {
  const pick = (f) => {
    try { return JSON.parse(readFileSync(path.join(SERVER, f), 'utf8')) || {}; } catch { return {}; }
  };
  const def = pick('config.default.json');
  const usr = pick('config.json');
  const d = def.modbus || {};
  const u = usr.modbus || {};
  return {
    host: u.host || d.host || '192.0.2.10',
    port: Number(u.port || d.port || 502),
    unit: Number(u.unit ?? d.unit ?? 1),
    timeoutMs: Number(u.timeoutMs || d.timeoutMs || 2000),
    addrBase: Number(u.addrBase ?? d.addrBase ?? 1),
    boolFc: Number(u.boolFc || d.boolFc || 1),
    enabled: u.enabled ?? d.enabled ?? false,
    pollMs: Number(u.pollMs || d.pollMs || 5000),
    maxReadRegs: Number(u.maxReadRegs || d.maxReadRegs || 100),
  };
}

const cfg = loadCfg();
const HOST = argOf('host', cfg.host);
const PORT = Number(argOf('port', cfg.port));
const UNIT = Number(argOf('unit', cfg.unit));
const TIMEOUT = Number(argOf('timeout', cfg.timeoutMs));
const SCAN_UNITS = hasFlag('scan-units');
const SCAN_BASE = hasFlag('scan-base');

/* ----------------------------- 极简 Modbus TCP 客户端 ----------------------------- */
class Probe {
  constructor(host, port, timeoutMs) {
    this.host = host; this.port = port; this.timeoutMs = timeoutMs;
    this.sock = null; this.buf = Buffer.alloc(0); this.tid = 0; this.waiting = null;
  }
  connect() {
    return new Promise((resolve, reject) => {
      const s = new net.Socket();
      s.setNoDelay(true);
      const t0 = Date.now();
      const timer = setTimeout(() => { s.destroy(); reject(new Error('TCP 握手超时 ' + this.timeoutMs + 'ms')); }, this.timeoutMs);
      s.once('connect', () => { clearTimeout(timer); this.sock = s; s.on('data', (d) => this._data(d)); s.on('error', () => this.close()); s.on('close', () => { this.sock = null; }); resolve(Date.now() - t0); });
      s.once('error', (e) => { clearTimeout(timer); reject(e); });
      s.connect(this.port, this.host);
    });
  }
  close() { try { this.sock && this.sock.destroy(); } catch { /* ignore */ } this.sock = null; }
  _data(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      if (this.buf.length < 6) return;
      const len = this.buf.readUInt16BE(4);
      const total = 6 + len;
      if (this.buf.length < total) return;
      const frame = this.buf.subarray(0, total);
      this.buf = this.buf.subarray(total);
      if (this.waiting) { const w = this.waiting; this.waiting = null; w(frame); }
    }
  }
  /** 发一个请求，返回 { ok:true, data } 或 { ok:false, error }（不抛异常，方便逐项统计） */
  ask(unit, fc, addr, count) {
    return new Promise((resolve) => {
      if (!this.sock) return resolve({ ok: false, error: 'TCP 未连接' });
      const tid = (this.tid = (this.tid + 1) & 0xffff);
      const pdu = Buffer.from([fc, (addr >> 8) & 0xff, addr & 0xff, (count >> 8) & 0xff, count & 0xff]);
      const frame = Buffer.concat([Buffer.from([(tid >> 8) & 0xff, tid & 0xff, 0, 0, 0, pdu.length + 1, unit]), pdu]);
      let done = false;
      const finish = (v) => { if (done) return; done = true; clearTimeout(timer); this.waiting = null; resolve(v); };
      const timer = setTimeout(() => finish({ ok: false, error: '超时 ' + this.timeoutMs + 'ms（没回包）' }), this.timeoutMs);
      this.waiting = (f) => {
        if (f.readUInt16BE(0) !== tid) return finish({ ok: false, error: '事务号不匹配（可能有别的客户端在抢答）' });
        const rfc = f[7];
        if (rfc & 0x80) {
          const code = f[8];
          return finish({ ok: false, exc: code, error: '异常码 0x' + code.toString(16).padStart(2, '0') + ' ' + (EXC[code] || '未知') });
        }
        if (rfc !== fc) return finish({ ok: false, error: '功能码不匹配（期望 0x' + fc.toString(16) + '，收到 0x' + rfc.toString(16) + '）' });
        const n = f[8];
        const data = f.subarray(9, 9 + n);
        if (data.length !== n) return finish({ ok: false, error: '回包不完整（声明 ' + n + ' 字节，实际 ' + data.length + '）' });
        finish({ ok: true, data });
      };
      this.sock.write(frame);
    });
  }
}

const i16 = (buf, i) => buf.readInt16BE(i * 2);
const bitAt = (buf, i) => (buf[i >> 3] >> (i & 7)) & 1;
const pad = (s, n) => String(s).padEnd(n);
const line = (t) => console.log(t);
const head = (t) => { console.log('\n' + '─'.repeat(72)); console.log(t); console.log('─'.repeat(72)); };

const DEV_TAGS = ['K/B1', 'H/B1', 'K/B2', 'H/B2', 'K/B3', 'H/B3', 'K/A', 'H/A'];

/* ---------------------------------- 开始跑 ---------------------------------- */
console.log('PLC 通讯体检 · 只读，不发写命令');
console.log('目标 ' + HOST + ':' + PORT + ' · 单元号 ' + UNIT + ' · 地址基址 ' + cfg.addrBase +
  ' · 布尔功能码 FC0' + cfg.boolFc + ' · 超时 ' + TIMEOUT + 'ms');
console.log('（这几项取自 server\\config.json；包里 config.json 若没写 host/port，实际生效的是 config.default.json 的默认值）');
if (!cfg.enabled) console.log('⚠ 注意：配置文件里 modbus.enabled = false —— 服务端根本不会去连 PLC，先把它改成 true 再说。');

const p = new Probe(HOST, PORT, TIMEOUT);
let connected = false;
head('1. TCP 连接');
try {
  const ms = await p.connect();
  connected = true;
  line('✓ 连上了，握手耗时 ' + ms + 'ms');
} catch (e) {
  line('✗ 连不上：' + e.message);
  line('  → 先 ping ' + HOST + '，再确认端口 ' + PORT + '（台达 AS 默认 502）、网线/交换机、PLC 的 Modbus TCP 服务有没有开。');
  line('  → 如果工控机跟 PLC 不在同一网段（例如本机在 192.168.99.x，PLC 在 192.168.1.x），这里一定连不上。');
}

let unitUse = UNIT;
let baseUse = cfg.addrBase;
let fcBits = 0;
let powerHits = 0;

if (connected) {
  /* 2. 单元号 */
  head('2. 单元号（站号）');
  const basePdu = cfg.addrBase === 1 ? 210 : 211;   // 4x00211
  /* 先试配置里的单元号；命中就用它（扫一遍时也不让先命中的 0 号抢走） */
  const all = [0, 1, 2, 3, 4, 5, 6, 7, 8];
  const units = SCAN_UNITS ? [UNIT, ...all.filter((u) => u !== UNIT)] : [UNIT];
  const okUnits = [];
  for (const u of units) {
    const r = await p.ask(u, 3, basePdu, 1);
    if (r.ok) { okUnits.push(u); line('  unit ' + u + ' ✓ 能读（D210 = ' + i16(r.data, 0) + '）'); }
    else line('  unit ' + u + ' ✗ ' + r.error);
  }
  if (!okUnits.length) {
    unitUse = UNIT;
    line('  → 没有单元号能读。若所有都是「非法数据地址 0x02」，说明地址不对（看第 4 步）；');
    line('    若都是「超时」，说明 PLC 收到了但不认这个站号，或者 PLC 的 Modbus 服务器没启动。');
  } else unitUse = okUnits[0];

  /* 3. 布尔量功能区 */
  head('3. 布尔量（X 点反馈）用哪个功能码');
  const r1 = await p.ask(unitUse, 1, 0, 40);
  const r2 = await p.ask(unitUse, 2, 0, 40);
  line('  FC01 读线圈    ' + (r1.ok ? '✓ 可以（前 8 位 = ' + Array.from({ length: 8 }, (_, i) => bitAt(r1.data, i)).join('') + '）' : '✗ ' + r1.error));
  line('  FC02 读离散输入 ' + (r2.ok ? '✓ 可以（前 8 位 = ' + Array.from({ length: 8 }, (_, i) => bitAt(r2.data, i)).join('') + '）' : '✗ ' + r2.error));
  if (r1.ok && !r2.ok) { fcBits = 1; line('  → 现场应保持 config.modbus.boolFc = 1'); }
  else if (!r1.ok && r2.ok) { fcBits = 2; line('  → 现场应把 config.modbus.boolFc 改成 2（然后重启服务）'); }
  else if (r1.ok && r2.ok) { fcBits = cfg.boolFc; line('  → 两个都能读，按现有 config.modbus.boolFc = ' + cfg.boolFc + ' 即可'); }
  else { line('  → 两个都读不了：X 点可能根本没映射到 0x 区，找 PLC 厂家要 DI 的 Modbus 地址。'); }

  /* 4. 地址基址 */
  head('4. 地址基址（4x00211 → 发 210 还是 211）');
  const tries = SCAN_BASE ? [cfg.addrBase, cfg.addrBase === 1 ? 0 : 1] : [cfg.addrBase];
  let baseHit = false;
  for (const b of tries) {
    const pdu = b === 1 ? 210 : 211;
    const r = await p.ask(unitUse, 3, pdu, 1);
    /* 只有「配置的那个基址」读得通才算数：两个都通（有些 PLC 不校验地址）时不要被后一个改掉，
       否则后面 8 台功率会整体错位一格，看着有数、其实是隔壁寄存器的值。 */
    if (r.ok && !baseHit) { line('  基址 ' + b + '（发 ' + pdu + '）✓ 电流原始值 = ' + i16(r.data, 0)); baseUse = b; baseHit = true; }
    else if (r.ok) line('  基址 ' + b + '（发 ' + pdu + '）✓ 也能读（原始值 ' + i16(r.data, 0) + '）—— 但仍按基址 ' + baseUse + ' 处理');
    else line('  基址 ' + b + '（发 ' + pdu + '）✗ ' + r.error);
  }
  if (!baseHit) line('  → 两个基址都读不通，就别纠结基址了，看第 2/3 步的异常码。');

  /* 5. 逐台功率 */
  head('5. 8 台设备的功率寄存器（4x0021x +3，系数 0.1）');
  const pduOf = (no) => (baseUse === 1 ? no - 1 : no);
  line('  ' + pad('设备', 8) + pad('电流A', 10) + pad('频率Hz', 10) + pad('电压V', 11) + pad('功率kW', 10) + '累计度数');
  for (let d = 0; d < 8; d++) {
    const base = 211 + d * 10;
    const one = async (off) => {
      const r = await p.ask(unitUse, 3, pduOf(base + off), 1);
      return r.ok ? i16(r.data, 0) : null;
    };
    const cur = await one(0), frq = await one(1), vol = await one(2), pw = await one(3), e = await one(5);
    if (pw != null) powerHits++;
    const fmt = (v, k) => (v == null ? '—' : k >= 1 ? String(v) : (v * k).toFixed(k >= 0.1 ? 1 : 2));
    line('  ' + pad(DEV_TAGS[d], 8) + pad(fmt(cur, 0.01), 10) + pad(fmt(frq, 0.01), 10) + pad(fmt(vol, 0.1), 11) +
      pad(pw == null ? '—' : (pw * 0.1).toFixed(1), 10) + (e == null ? '—' : e));
  }

  /* 6. 区域量测 / 参数 */
  head('6. 区域最高温湿 + 区域控制参数（抽读 1 区）');
  const t = await p.ask(unitUse, 3, pduOf(291), 2);
  if (t.ok) line('  1 区最高温度/湿度 = ' + (i16(t.data, 0) * 0.1).toFixed(1) + '℃ / ' + (i16(t.data, 1) * 0.1).toFixed(1) + '%');
  else line('  ✗ ' + t.error);
  const s = await p.ask(unitUse, 3, pduOf(301), 7);
  if (s.ok) {
    line('  1 区参数 = 温度设定 ' + (i16(s.data, 0) * 0.1).toFixed(1) + '℃ · 温度偏差 ' + (i16(s.data, 1) * 0.1).toFixed(1) +
      ' · 湿度设定 ' + (i16(s.data, 2) * 0.1).toFixed(1) + '% · 最高频 ' + (i16(s.data, 4) * 0.01).toFixed(2) +
      'Hz · 最低频 ' + (i16(s.data, 5) * 0.01).toFixed(2) + 'Hz');
  } else line('  ✗ ' + s.error);

  p.close();
}

/* ---------------------------------- 结论 ---------------------------------- */
head('结论');
if (!connected) {
  console.log('链路没通 —— 不是点表也不是代码问题，先解决 IP/端口/网络/PLC 侧 Modbus 服务。');
} else if (powerHits === 0) {
  console.log('TCP 通了，但 8 台功率一个都没读到 —— 问题在「单元号 / 地址 / 功能区」这三处之一，见上文第 2~4 步的异常码：');
  console.log('  · 全是「非法数据地址 0x02」→ 地址对不上，试 --scan-base，或找厂家确认 D 区起始地址');
  console.log('  · 全是「超时」→ 单元号不对（试 --scan-units），或 PLC 只允许 1 个连接而 ISPSoft 正占着');
  console.log('  · 全是「非法功能 0x01」→ 该地址不支持 FC03，需确认寄存器区类型');
  console.log('  · 全是「从站设备故障 0x04」→ 台达 AS 单次读寄存器超 100 个会这样（本工具已按 1 个一读，排除该原因）');
} else if (powerHits < 8) {
  console.log('只读到 ' + powerHits + '/8 台的功率，其余台地址不通 —— 通常是 PLC 程序里对应 D 区没写值/未启用，找 PLC 方确认。');
} else {
  console.log('✓ 8 台功率全部读到。若系统页面仍无数据，检查 config.json 的 modbus.host/port/unit 是否与本次一致，以及服务是否重启过。');
  console.log('  （本工具用：host ' + HOST + ' port ' + PORT + ' unit ' + unitUse + ' base ' + baseUse + (fcBits ? ' boolFc ' + fcBits : '') + '）');
}
process.exit(connected && powerHits > 0 ? 0 : 1);
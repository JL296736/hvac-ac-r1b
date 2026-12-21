/* config.js — 运行时配置的读取、合并、校验与落盘
 *
 * 现场可改的东西全部集中在 server/config.json（首次运行从 config.default.json 复制一份出来）。
 * 设计原则：
 *   1. 缺省值只在 config.default.json 里写一次，config.json 只存"改过的"那部分 —— 以后出厂默认
 *      升级了新字段，也不会被现场那份旧文件盖住。
 *   2. 读进来一律过一遍校验，非法值退回默认并告警，不让脏配置把采集搞挂。
 *   3. 支持环境变量覆盖（一体机上换串口号不用改文件）：HVAC_SERIAL_PORT / HVAC_BAUD /
 *      HVAC_SLAVE_ID / HVAC_HTTP_PORT / HVAC_TRANSPORT。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isTrue } from './cfgmeta.js';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
export const SERVER_ROOT = path.resolve(here, '..');
export const PROJECT_ROOT = path.resolve(SERVER_ROOT, '..');

export const DEFAULT_FILE = path.join(SERVER_ROOT, 'config.default.json');
/* 现场配置文件的**实际**路径，默认 server/config.json。这是本模块里唯一可写它的出口：
   自检（tools/selftest.js）启动时用 setUserFile() 把它重定向到临时副本 —— 自检第 9 节会真发一次
   PUT /api/v1/config（测"端口落盘"），而"内存快照 + finally 写回"在 Ctrl+C / 强杀 / 崩溃时
   根本来不及执行，真实现场文件就停在"被 PUT 写过"的状态（W6 事故：transport 块被抹掉 → 静默退回 sim）。
   导出的是**活绑定**：cfgstore / api / selftest 都跟着换路径。生产路径只读它，不调 setUserFile。 */
export let USER_FILE = path.join(SERVER_ROOT, 'config.json');

/** 重定向配置文件路径（只给自检用；传空值还原成默认的 server/config.json） */
export function setUserFile(p) {
  USER_FILE = p ? path.resolve(p) : path.join(SERVER_ROOT, 'config.json');
}

/* ---------------- 工具 ---------------- */

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

/** 深合并：b 覆盖 a；b 里是 undefined 的键不参与覆盖。
 *  数组一律**整体替换**（v16 修正）：以前是按下标逐元素合 —— 渠道从 3 条减到 1 条、
 *  房间表从 8 行改到 5 行时，旧配置的尾巴会留在新配置里，页面上一片"删不掉的渠道/房间"。 */
function deepMerge(a, b) {
  if (!isObj(a)) return b;
  const out = Array.isArray(a) ? a.slice() : { ...a };
  if (!isObj(b)) return out;
  Object.keys(b).forEach(k => {
    const bv = b[k];
    if (bv === undefined) return;
    if (Array.isArray(bv)) { out[k] = bv; return; }
    out[k] = (isObj(bv) && isObj(out[k])) ? deepMerge(out[k], bv) : bv;
  });
  return out;
}

/** 取 b 里与 a 不同的部分（用来写"只存改过的字段"的 config.json） */
function diffFrom(a, b) {
  if (!isObj(a) || !isObj(b)) return b;
  const out = {};
  Object.keys(b).forEach(k => {
    const bv = b[k], av = a[k];
    if (isObj(bv)) {
      if (isObj(av)) {
        const d = diffFrom(av, bv);
        if (Object.keys(d).length) out[k] = d;
      } else out[k] = bv;
    } else if (bv !== av) out[k] = bv;
  });
  return out;
}

/** 读旧 config.json 原文（没有 / 读不动 / 半截 JSON 一律当"没写过"） */
function readUserRaw() {
  try {
    const o = JSON.parse(readFileSync(USER_FILE, 'utf8'));
    return isObj(o) ? o : null;
  } catch (e) { return null; }
}

/**
 * 旧文件里**显式写过**的键 → 取本次生效值 eff（只保留旧文件写过的路径）。
 * 用来跟 diffFrom() 的结果求并集：键留不留看"旧文件有没有"，不看"是否等于默认值"。
 * `_` 开头的是注释 / 运行期元字段（_说明 / _updatedAt / __warnings…），不是操作员配置项，跳过。
 */
function overlayExplicit(old, eff) {
  if (!isObj(old) || !isObj(eff)) return null;
  const out = {};
  Object.keys(old).forEach(k => {
    if (k.charAt(0) === '_') return;
    const ov = old[k];
    if (isObj(ov) && isObj(eff[k])) {
      const sub = overlayExplicit(ov, eff[k]);
      if (sub && Object.keys(sub).length) out[k] = sub;
    } else if (eff[k] !== undefined) {
      out[k] = eff[k];
    }
  });
  return out;
}

const num = (v, def, min, max) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
};

const pick = (v, allowed, def) => (allowed.indexOf(v) >= 0 ? v : def);

/**
 * 开关类字段的归一。
 * 早先写成 `x !== false`，于是现场/设置页传 0（"关"）会被判成 true —— 开关永远关不掉，
 * 表现就是"设置页改了不生效"。这里统一走 isTrue：0 / '0' / 'false' / 'off' / '' 都算关。
 */
const bool = (v, def) => (v === undefined || v === null ? def : isTrue(v));

/** 渠道的合法 mode（与 cfgmeta 里 channels 字段的说明保持一致） */
const MODES_LIST = ['tcp', 'serial', 'sim'];

/* ---------------- 校验 ---------------- */

const BAUDS = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200];

/** 把任意来源的配置收敛成一份能用的；同时返回告警列表 */
export function normalize(raw, warnings) {
  const w = warnings || [];
  const c = raw || {};

  /* ★ deepMerge 对「b（现场那份配置）里没提到的段」是**引用赋值**：out.modbus 会直接指向
     出厂默认表里的那个对象。可运行期一定会往 cfg.modbus 上挂东西（index.js 的 applyPoints
     挂 points / pointEdits，api.js 也会挂），挂完出厂默认表就被改脏了 —— 表现是
     "设置页上改的项不写进 config.json、重启即回退"。先深拷贝一份默认表再合并，
     让运行期这份配置与出厂默认彻底脱钩。 */
  const out = deepMerge(cloneDefaults(), c);

  /* --- 传输模式 --- */
  out.transport = out.transport || {};
  const modeRaw = out.transport.mode;
  out.transport.mode = pick(modeRaw, ['serial', 'sim', 'tcp'], 'sim');
  /* 模式写错一个字母不能静默退回 sim：那样服务会用内置模拟数据对外，fault 还是 0，
     页面上完全看不出"接的是网关"还是"接的是编的"（A1 审计 P1-1）。
     没配（undefined / null）不算写错 —— 那是沿用出厂默认。 */
  if (modeRaw != null && out.transport.mode !== modeRaw) {
    w.push('transport.mode 的值 ' + JSON.stringify(modeRaw) + ' 不合法，已退回 ' + out.transport.mode +
      '；合法值 serial / sim / tcp');
  }

  /* --- 串口参数 --- */
  const s = out.serial = out.serial || {};
  s.port = String(s.port || 'COM3').trim();
  s.baudRate = num(s.baudRate, 9600, 1200, 4000000);
  if (BAUDS.indexOf(s.baudRate) < 0) w.push('波特率 ' + s.baudRate + ' 不在常用档位（' + BAUDS.join('/') + '），确认两端一致');
  s.dataBits = num(s.dataBits, 8, 5, 8);
  s.parity = pick(s.parity, ['none', 'even', 'odd', 'mark', 'space'], 'none');
  s.stopBits = num(s.stopBits, 1, 1, 2);
  s.slaveId = num(s.slaveId, 1, 1, 247);
  s.reopenMs = num(s.reopenMs, 5000, 500, 3600000);
  s.discardEcho = bool(s.discardEcho, true);

  /* --- 采集渠道（多路叶子，v16）---
   * 允许的形状：数组，每项 { name?, mode, enabled?, tcp{host,port}?, serial{port,baudRate,...}? }。
   * 坏渠道（没 mode / mode 不认识 / tcp 没 host / serial 没 port / 与前面渠道同目标）不静默丢弃：
   * 打告警并标 disabled —— 少一路数据现场一眼能看出来，静默吞掉才是事故。 */
  if (c.channels != null && !Array.isArray(c.channels)) {
    w.push('channels 必须是 JSON 数组，已忽略（维持 [] 单通道模式）');
    out.channels = [];
  }
  if (Array.isArray(out.channels)) {
    const seenTargets = new Set();
    const chNames = new Set();
    out.channels = out.channels.map((rawCh, i) => {
      const n0 = i + 1;
      if (!rawCh || typeof rawCh !== 'object') {
        w.push('channels 第 ' + n0 + ' 项不是对象，已跳过');
        return { name: '通道' + n0, mode: 'sim', enabled: false };
      }
      const ch = { ...rawCh };
      /* 完全空的槽位（页面增了渠道数量但还没填任何东西，或备用槽没动）：
         安静地落成"停用的 tcp 占位"，不告警 —— 等现场填了地址自然启用 */
      const meaningful = Object.keys(ch).filter(k => k !== 'name' && k !== 'enabled');
      if (!meaningful.length) {
        return { name: String(ch.name || ('通道' + n0)).trim().slice(0, 40), mode: 'tcp',
          enabled: false, tcp: { host: '', port: 8899 } };
      }
      ch.name = String(ch.name || ('通道' + n0)).trim().slice(0, 40);
      if (chNames.has(ch.name)) { ch.name = ch.name + '-' + n0; w.push('channels 渠道名重名，已改为 ' + ch.name); }
      chNames.add(ch.name);
      ch.mode = pick(ch.mode, MODES_LIST, 'sim');
      if (rawCh.mode == null) w.push('channels 第 ' + n0 + ' 项（' + ch.name + '）没写 mode，已按 sim 处理');
      else if (ch.mode !== rawCh.mode) w.push('channels 第 ' + n0 + ' 项（' + ch.name + '）的 mode ' +
        JSON.stringify(rawCh.mode) + ' 不合法，已退回 ' + ch.mode + '（合法值 tcp / serial / sim）');
      if (ch.mode === 'tcp') {
        const t = ch.tcp = { ...(c.transport && c.transport.tcp), ...(rawCh.tcp || {}) };
        t.host = String(t.host || '').trim();
        t.port = num(t.port, 8899, 1, 65535);
        if (!t.host) { w.push('channels「' + ch.name + '」是 tcp 渠道但没填网关地址（tcp.host），已停用该渠道'); ch.enabled = false; }
        if (seenTargets.has('tcp:' + t.host + ':' + t.port)) { w.push('channels「' + ch.name + '」与前面的渠道目标重复（tcp:' + t.host + ':' + t.port + '），已停用该渠道'); ch.enabled = false; }
        else seenTargets.add('tcp:' + t.host + ':' + t.port);
      } else if (ch.mode === 'serial') {        const sc = ch.serial = { ...(rawCh.serial || {}) };
        if (sc.port != null) sc.port = String(sc.port).trim();
        if (sc.baudRate != null) {
          sc.baudRate = num(sc.baudRate, 9600, 1200, 4000000);
          if (BAUDS.indexOf(sc.baudRate) < 0) w.push('channels「' + ch.name + '」的波特率 ' + sc.baudRate + ' 不在常用档位，确认两端一致');
        }
        if (sc.slaveId != null) sc.slaveId = num(sc.slaveId, 1, 1, 247);
        const port = sc.port || (c.serial && c.serial.port);
        if (!port) { w.push('channels「' + ch.name + '」是 serial 渠道但没填串口号（serial.port），已停用该渠道'); ch.enabled = false; }
        else {
          const key = 'serial:' + port;
          if (seenTargets.has(key)) { w.push('channels「' + ch.name + '」与前面的渠道目标重复（串口 ' + port + '），已停用该渠道'); ch.enabled = false; }
          else seenTargets.add(key);
        }
      }
      if (ch.enabled === undefined) ch.enabled = true;
      ch.enabled = bool(ch.enabled, true);
      return ch;
    });
    if (!out.channels.some(ch => ch && ch.enabled)) {
      w.push('channels 里没有启用的渠道，服务按单通道模式（transport.mode）运行');
    }
  }

  /* --- 轮询 --- */
  const p = out.poll = out.poll || {};
  p.intervalMs = num(p.intervalMs, 5000, 500, 3600000);
  p.topologyIntervalMs = num(p.topologyIntervalMs, 60000, 5000, 86400000);
  p.timeoutMs = num(p.timeoutMs, 1500, 100, 60000);
  p.timeoutAllMs = num(p.timeoutAllMs, 3000, 200, 60000);
  p.retry = num(p.retry, 2, 0, 5);
  p.frameGapMs = num(p.frameGapMs, 10, 0, 1000);
  p.maxCountPerRequest = num(p.maxCountPerRequest, 100, 1, 100);

  /* --- 叶子 --- */
  const L = out.leaves = out.leaves || {};
  L.count = num(L.count, 8, 1, 255);
  L.sort = pick(L.sort, ['sid', 'node-then-sid'], 'sid');
  L.staleMs = num(L.staleMs, 15000, 1000, 86400000);
  L.onStale = pick(L.onStale, ['hold', 'null'], 'hold');

  /* --- 映射：叶子 → 风柜风口 / 房间 --- */
  out.mapping = out.mapping || {};
  if (!Array.isArray(out.mapping.cabinets) || !out.mapping.cabinets.length) {
    out.mapping.cabinets = loadDefaults().mapping.cabinets;
    w.push('mapping.cabinets 为空，已退回默认 4 风柜 / 8 风口');
  }
  if (!Array.isArray(out.mapping.zones) || !out.mapping.zones.length) {
    out.mapping.zones = loadDefaults().mapping.zones;
    w.push('mapping.zones 为空，已退回默认 8 个房间');
  } else {
    /* 房间名是字符串数组：转字符串、去空白、丢空项、去重。
       写坏了不报错兜底会让"改了不生效"变得莫名其妙，这里把清洗结果说出来。 */
    const seen = new Set();
    const clean = [];
    let dropped = 0;
    out.mapping.zones.forEach(z => {
      const name = String(z == null ? '' : z).trim();
      if (!name || seen.has(name)) { dropped++; return; }
      seen.add(name);
      clean.push(name);
    });
    if (dropped) w.push('mapping.zones 里 ' + dropped + ' 个空项/重名已丢弃');
    if (clean.length) out.mapping.zones = clean;
    else { out.mapping.zones = loadDefaults().mapping.zones; w.push('mapping.zones 清洗后为空，已退回默认 8 个房间'); }
  }

  /* --- 推送 --- */
  const pu = out.push = out.push || {};
  pu.intervalMs = num(pu.intervalMs, 2000, 200, 60000);
  pu.heartbeatMs = num(pu.heartbeatMs, 30000, 5000, 600000);
  pu.diffOnly = bool(pu.diffOnly, true);

  /* --- 存储 --- */
  const st = out.store = out.store || {};
  st.dir = String(st.dir || 'data');
  st.historyEnabled = bool(st.historyEnabled, true);
  st.historyDepthPerLeaf = num(st.historyDepthPerLeaf, 2000, 10, 1000000);

  /* --- 模拟维度解耦（r9d）：transport.mode=sim 仍是「全模拟」总开关；
     sim.leaves / sim.plc 可在真实链路（tcp/serial）下单独叠加某一侧的模拟 ——
     leaves=叶子温湿度走内置模拟从站；plc=PLC 侧数据按出厂演示值显示（不连真实 PLC 判定）。
     两者都默认 false；改完要重启（cfgmeta 里标了 restart）。 --- */
  const simCfg = out.sim = out.sim || {};
  simCfg.leaves = bool(simCfg.leaves, false);
  simCfg.plc = bool(simCfg.plc, false);

  /* --- Modbus TCP（后端 → PLC）--- */
  const mb = out.modbus = out.modbus || {};
  mb.enabled = bool(mb.enabled, false);
  mb.host = String(mb.host || '192.0.2.10').trim();
  mb.port = num(mb.port, 502, 1, 65535);
  mb.unit = num(mb.unit, 1, 0, 255);
  mb.timeoutMs = num(mb.timeoutMs, 2000, 100, 60000);
  mb.pollMs = num(mb.pollMs, 5000, 200, 3600000);
  mb.maxReadRegs = num(mb.maxReadRegs, 100, 1, 125);
  mb.addrBase = num(mb.addrBase, 1, 0, 1);
  mb.boolFc = num(mb.boolFc, 1, 1, 2);
  mb.writeEnabled = bool(mb.writeEnabled, false);
  mb.verifyWrite = bool(mb.verifyWrite, true);
  mb.doWriteEnabled = bool(mb.doWriteEnabled, false);

  /* --- 能耗累计 --- */
  const en = out.energy = out.energy || {};
  en.partialMode = bool(en.partialMode, false);
  en.accountingMode = pick(en.accountingMode, ['power-integral', 'vfd-counter'], 'power-integral');
  const ec = en.counter = en.counter || {};
  ec.energyKwhFactor = num(ec.energyKwhFactor, 1, 0.000001, 1000000000);
  ec.energyMwhFactor = num(ec.energyMwhFactor, 1000, 0.000001, 1000000000);
  ec.energyGwhFactor = num(ec.energyGwhFactor, 1000000, 0.000001, 1000000000);
  ec.maxPowerKw = num(ec.maxPowerKw, 300, 1, 10000);

  /* --- 温湿度联动上报 --- */
  const lk = out.linkage = out.linkage || {};
  lk.enabled = bool(lk.enabled, false);
  lk.reportMs = num(lk.reportMs, 10000, 1000, 3600000);
  lk.zoneMap = String(lk.zoneMap == null ? '' : lk.zoneMap).trim();
  lk.pushLimit = bool(lk.pushLimit, true);

  /* --- 模拟 --- */
  const si = out.simulate = out.simulate || {};
  si.leafCount = num(si.leafCount, 8, 1, 255);
  if (!Array.isArray(si.nodes) || !si.nodes.length) si.nodes = [17, 18, 21, 24];
  si.batteryMode = pick(si.batteryMode, ['drift', 'zero', 'fixed'], 'drift');

  /* --- 调试台 --- */
  const db = out.debug = out.debug || {};
  db.traceKeepDays = num(db.traceKeepDays, 1, 0, 30);   /* 回包存档保留天数，0 = 只留内存 */
  si.dropRate = num(si.dropRate, 0, 0, 1);
  si.offline = bool(si.offline, false);
  si.jitter = bool(si.jitter, true);

  /* --- 服务 --- */
  const sv = out.server = out.server || {};
  sv.host = String(sv.host || '0.0.0.0');
  sv.port = num(sv.port, 8080, 1, 65535);
  sv.staticDir = String(sv.staticDir || '../dist');
  sv.cors = bool(sv.cors, false);      /* 兜底与 config.default.json / cfgmeta def 一致：默认关 */
  sv.openBrowser = bool(sv.openBrowser, true);
  sv.screenKeyboard = bool(sv.screenKeyboard, true); // r9n：触摸屏点编辑框弹屏幕键盘（kiosk）

  /* --- 认证 / 日志 --- */
  out.auth = out.auth || {};
  out.auth.enabled = bool(out.auth.enabled, true);
  out.auth.tokenTtlMs = num(out.auth.tokenTtlMs, 43200000, 60000, 30 * 86400000);

  const lg = out.log = out.log || {};
  lg.level = pick(lg.level, ['error', 'warn', 'info', 'debug'], 'info');
  lg.toFile = bool(lg.toFile, true);
  lg.dir = String(lg.dir || 'logs');
  lg.keepDays = num(lg.keepDays, 7, 1, 365);

  return out;
}

/** 本次运行被环境变量改过的项：{ 段, 键, 改前值, 改后值 } */
const envApplied = [];

/**
 * 环境变量优先于文件：一体机上临时换串口号 / 端口很方便。
 * ⚠ 这些覆盖只作用于本次运行 —— saveUserConfig 会把它们排除掉。
 *   否则"临时用 HVAC_NO_BROWSER=1 起一次"就会把一体机的自动开窗永久关掉。
 */
function applyEnv(cfg) {
  const E = process.env;
  const set = (seg, key, val) => {
    const before = cfg[seg] ? cfg[seg][key] : undefined;
    if (before === val) return;
    cfg[seg][key] = val;
    envApplied.push({ seg, key, before, after: val });
  };
  if (E.HVAC_TRANSPORT) set('transport', 'mode', pick(E.HVAC_TRANSPORT, ['serial', 'sim', 'tcp'], cfg.transport.mode));
  if (E.HVAC_SERIAL_PORT) set('serial', 'port', E.HVAC_SERIAL_PORT);
  if (E.HVAC_BAUD) set('serial', 'baudRate', num(E.HVAC_BAUD, cfg.serial.baudRate, 1200, 4000000));
  if (E.HVAC_SLAVE_ID) set('serial', 'slaveId', num(E.HVAC_SLAVE_ID, cfg.serial.slaveId, 1, 247));
  if (E.HVAC_HTTP_PORT) set('server', 'port', num(E.HVAC_HTTP_PORT, cfg.server.port, 1, 65535));
  if (E.HVAC_LEAF_COUNT) set('leaves', 'count', num(E.HVAC_LEAF_COUNT, cfg.leaves.count, 1, 255));
  if (E.HVAC_NO_BROWSER) set('server', 'openBrowser', false);   /* 只要设了就不开窗 */
  return cfg;
}

/* ---------------- 载入 ---------------- */

let defaultsCache = null;
function loadDefaults() {
  if (!defaultsCache) defaultsCache = JSON.parse(readFileSync(DEFAULT_FILE, 'utf8'));
  return defaultsCache;
}

/** 出厂默认表的深拷贝：缓存只用来省一次读盘，交给调用方的永远是独立的对象树 */
function cloneDefaults() {
  return JSON.parse(JSON.stringify(loadDefaults()));
}

/** 首次运行：把出厂默认复制成 config.json，现场改这份 */
function ensureUserFile() {
  if (existsSync(USER_FILE)) return;
  const seed = {
    _说明: '现场配置：只写需要改的项，没写的沿用 config.default.json。改完重启服务，或调用 PUT /api/v1/config。',
    transport: { mode: 'sim' },
    serial: { port: 'COM3', baudRate: 9600, slaveId: 1 }
  };
  writeFileSync(USER_FILE, JSON.stringify(seed, null, 2), 'utf8');
}

export function loadConfig() {
  ensureUserFile();
  const defaults = loadDefaults();
  let user = {};
  const warnings = [];
  let parseError = null;
  /* 上次保存写到一半（断电）留下的临时文件：内容不可信（可能是半截 JSON），清掉。
     删不掉也不能算"配置损坏" —— 单独 try，别混进下面的解析失败分支。 */
  try {
    if (existsSync(USER_FILE + '.tmp')) {
      unlinkSync(USER_FILE + '.tmp');
      warnings.push('发现上次没写完的 config.json.tmp，已丢弃（保存过程中断电？）');
    }
  } catch (e) { /* 清不掉就留着，不影响读取 */ }
  try {
    user = JSON.parse(readFileSync(USER_FILE, 'utf8'));
  } catch (e) {
    parseError = e;
    warnings.push('config.json 解析失败（' + e.message + '）');
  }
  const cfg = normalize(deepMerge(defaults, user), warnings);
  applyEnv(cfg);
  /* ★ "静默退回模拟模式"的另一种形态（W6）：transport.mode 在 config.json 里**没写**
     （键被保存流程抹掉，或从来没配过）→ 取值落回出厂默认 sim，服务于是拿内置模拟从站对外服务，
     日志里一声不响。这里补一条自解释告警。判据必须落回**原始用户文件**（合并后的对象里已经
     分不出"写没写过"）：只在"没显式写"且"最终确实跑在 sim"时告警 —— 显式写 sim 是操作员的
     有意选择；被 HVAC_TRANSPORT 拉成 serial / tcp 时也不告警（那句"按默认值 sim 运行"就与事实不符）。 */
  if (!parseError && cfg.transport.mode === 'sim'
      && !(isObj(user.transport) && user.transport.mode != null)) {
    warnings.push('transport.mode 未在 config.json 中显式配置，按默认值 sim（内置模拟从站）运行；现场实机请在 config.json 写明 serial');
  }
  cfg.__warnings = warnings;
  /* ★ 解析失败**绝不能**在这里悄悄退回出厂默认：出厂默认 transport.mode='sim'，
     这样站起来的服务会拿内置模拟数据对外服务，现场看到的是"接上了"，实际一条真数据都没有。
     把错误交给调用方（index.js）：先试着用最新备份恢复，仍失败就明确停机 + 可读日志。 */
  if (parseError) cfg.__configError = { message: parseError.message, file: USER_FILE };
  return cfg;
}

/** 把当前生效配置里"与默认不同"的部分写回 config.json */
export function saveUserConfig(cfg) {
  const defaults = loadDefaults();
  /* 环境变量只作用于本次运行，不能落盘。
     只对"当前值仍等于环境变量给的值"的项做还原 —— 若运行中又被改过（比如走
     PUT /api/v1/config 改了同一个键），说明那是明确意图，保留。 */
  const clean = deepMerge({}, cfg);
  /* deepMerge 只在「两边都是对象」时递归，第一层的对象值是**引用赋值**（out[k] = bv）。
     下面要 delete clean.modbus.points，不先复制这一层的话，删的就是调用方 cfg 上的键 ——
     表现：PUT /api/v1/config 保存设置后 cfg.modbus.points 变空，点位列表归零
     （参数设置页「PLC 通讯参数」整块消失），且下次重启 PLC 不再采集。
     这一层浅拷贝足够：下面只删 modbus 的直接子键，不动数组内容。 */
  if (clean.modbus) clean.modbus = { ...clean.modbus };
  envApplied.forEach(({ seg, key, before, after }) => {
    if (clean[seg] && clean[seg][key] === after) clean[seg][key] = before;
  });

  /* Modbus 点位表是**代码派生数据**（内置表 + data/modbus-points.json 改动层合并而来），
     不是用户配置，绝不能落进 config.json —— 否则每次保存都会把 162 条点位整体 dump 进去，
     还会在下次启动时用这份"过期快照"盖掉内置表。改动只该落在 data/modbus-points.json。 */
  if (clean.modbus) {
    delete clean.modbus.points;
    delete clean.modbus.pointStats;
    delete clean.modbus.pointEdits;
  }

  const patch = diffFrom(defaults, clean);
  delete patch.__warnings;
  delete patch.__configError;
  /* ★ 与旧文件里"显式写过"的键求并集（W6 事故）：上面的 diffFrom 只留"与出厂默认不同"的项，
     于是取值恰好等于默认值的键会被**静默抹掉** —— transport.mode 的默认值正是 sim，
     现场那份文件里写着 transport.mode='sim' 时，保存一次整块就没了，"显式写了 sim"与
     "从没配过"从此再也分不出来（loadConfig 还会按"没配"处理）。
     规则改成：**键的取舍以旧文件里有没有为准，不以是否等于默认值**；旧文件没写过的键仍然不写
     （保持"只写改过的项"的可读性）。值一律取本次生效值：文件要反映真实生效的配置，
     否则下次启动读回来的东西跟这次运行的不一样。 */
  const patch2 = deepMerge(patch, overlayExplicit(readUserRaw(), clean) || {});
  const file = {
    _说明: '现场配置：只写需要改的项，没写的沿用 config.default.json。改完重启服务，或调用 PUT /api/v1/config。',
    _updatedAt: new Date().toISOString(),
    ...patch2
  };
  mkdirSync(SERVER_ROOT, { recursive: true });
  /* ★ 落盘走 tmp + rename：直接截断写的话，"保存到一半断电"就会把 config.json 留成
     半截 JSON —— 下次启动只能靠 P1-2 那套"读坏 → 用备份恢复"兜住，没必要让现场走到那一步。
     rename 是原子的：要么还是旧文件，要么已经是完整的新文件。 */
  const tmp = USER_FILE + '.tmp';
  writeFileSync(tmp, JSON.stringify(file, null, 2), 'utf8');
  renameSync(tmp, USER_FILE);
}

/** 路径解析：配置里的相对路径统一相对 server/ 目录 */
export function resolveServerPath(p) {
  return path.isAbsolute(p) ? p : path.resolve(SERVER_ROOT, p);
}

export { deepMerge, loadDefaults };

/* state.js — 把 485 采集值 + PLC 电气量装进前端认识的 AppState
 *
 * 前端 hydrate() 的硬性要求（见 src/store/state.ts）：
 *   - cabinets 非空，且每个风柜的 inlet / outlet 都能在 fans 里找到
 *   - 缺的字段会用前端默认值补齐，所以后端只要给"要覆盖的那部分"即可
 *
 * 映射（三处，互不干扰；两条链路各管各的）：
 *   ① 风柜风口：第 i 片叶子的温度 → 第 i 个风口。进风口填 returnTemp（前端显示"回风"），
 *      出风口填 supplyTemp（前端显示"送风"）。只填温度，湿度 / CO2 / 电量不进这里。
 *   ② 房间：第 i 片叶子的温度 / 湿度 / CO2 → 第 i 个房间，主页「温湿度监测」与
 *      「温湿度数据管理」页都读它。
 *   ③ 电机电气量：PLC 点位 cab<N>.powerNow / freq / current → 前端 fans 的功率 / 频率 / 电流。
 *      设备号按「点位表的设备名」绑定（K/B3 → 5:K/B3），对不上才退回风口顺序，见下方注释。
 *
 * ★ 没接上就是 null：485 没接到 → 温度/湿度/CO₂ 全 null；PLC 没连通 → 功率/频率/电流全 null。
 *   不给前端留演示值，也不拿 0 顶替（0 会被当成"设备在跑但没出力"）。
 * 电量(%) 不在全量状态里上屏，只在 /api/v1/leaves 与历史里给。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveServerPath } from './config.js';
import { portSlots, zoneSlots } from './mapping.js';
import { DEVICES } from './modbus/points.js';
import { localIso } from './acq/store.js';
import { usersList } from './users.js';

/**
 * ★ 电机 ↔ PLC 设备：优先按「点位表的设备名」对，对不上才退回「风口顺序」。
 *
 * 2026-10-22 起前端电机编号已经改成点位表原文（1:K/B1 2:H/B1 3:K/B2 4:H/B2
 * 5:K/B3 6:H/B3 7:K/A 8:H/A，去掉流水号即 K/B1…H/A），所以名字能直接对上：
 *   风口 K/B3 → 5:K/B3（cab5）
 *   风口 H/A  → 8:H/A （cab8）
 * 按名字对的好处：以后风柜在页面上调换顺序、或增删风柜，编号跟着设备走，不会因为
 * 「排在第五个」就错拿第 5 台设备的功率。
 *
 * 什么时候退回顺序：配置里显式写了 plc 号（新增风柜就是这样绑的），或者这台电机
 * 是现场自己起的名字（对不上点位表）—— 这时按端口顺序一一对应，与改造前的行为一致。
 * 台数不一致时只映射能对上的前 N 台，并在启动日志里 WARN。
 */

/** PLC 点位字段 → 前端 fan 字段（只映射前端 Fan 契约里真实存在的三个） */
const ELEC_FIELDS = ['powerNow', 'freq', 'current'];

/** 点位表的设备名是 "1:K/B1" 这种「流水号:位号」，前端电机 id 只有位号部分 */
const TAG_OF_FAN = new Map(
  DEVICES.map(d => [String(d.tag).replace(/^\d+\s*[:：]\s*/, '').trim(), d.id])
);

/** server/ 目录（layout.default.json 就在这一层） */
const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 允许前端写回来、由后端持久化的键（其余字段永远以后端基线为准） */
const CLIENT_KEYS = [
  'layout', 'layoutAuto', 'cabHidden', 'dashHidden', 'navHidden', 'cabDeleted',
  'thRooms', 'alarms', 'presetLog', 'settings', 'dampers', 'damperStage', 'learn'
];

/* 这两个键是复合结构：客户端回传的常常只是"改过的那几项"，整值替换会把 overlay 里原有的
   同族字段（settings.roomSet、其它告警行）连基线一起盖掉，必须深合并 */
const DEEP_KEYS = ['settings', 'alarms'];

const clone = (o) => JSON.parse(JSON.stringify(o));

/** 纯对象判断（数组不算） */
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** 深合并的"底"：优先 overlay 里已有那份，没有就退回基线的同名字段；复合结构（含数组）都算 */
const compoundOf = (fromOverlay, fromBaseline) =>
  (isObj(fromOverlay) || Array.isArray(fromOverlay)) ? fromOverlay
    : (isObj(fromBaseline) || Array.isArray(fromBaseline)) ? fromBaseline : null;

/**
 * 深合并：对象逐键递归（patch 里没提到的键保留 base 的值）；数组按 id 合并，
 * 空数组 = 显式清空（整值替换）；其余类型直接取 patch。
 */
function mergeDeep(base, patch) {
  if (Array.isArray(patch)) {
    if (!Array.isArray(base) || !patch.length) return patch;
    const allHaveId = (a) => a.every(x => isObj(x) && x.id != null);
    if (!allHaveId(base) || !allHaveId(patch)) return patch;
    const byId = new Map(patch.map(x => [x.id, x]));
    const out = base.map(x => (byId.has(x.id) ? mergeDeep(x, byId.get(x.id)) : x));
    patch.forEach(x => { if (!base.some(b => b.id === x.id)) out.push(x); });
    return out;
  }
  if (!isObj(patch)) return patch;
  const out = isObj(base) ? { ...base } : {};
  Object.keys(patch).forEach(k => { out[k] = mergeDeep(out[k], patch[k]); });
  return out;
}

/** JSON 解析失败就退回兜底值（房间表这种"记着上次发了什么"的小状态，不该让它把整包状态搞挂） */
const safeJson = (s, fallback) => {
  try { const v = JSON.parse(s); return v == null ? fallback : v; }
  catch (e) { return fallback; }
};

/** 判断一份布局是不是"结构完整、能直接上屏"的：至少要有风柜模块，且有合法矩形 */
function isValidLayout(L) {
  if (!L || typeof L !== 'object') return false;
  const r = L.cabinet;
  if (!r || typeof r !== 'object') return false;
  return ['x', 'y', 'w', 'h'].every(k => typeof r[k] === 'number' && isFinite(r[k])) && r.w > 0 && r.h > 0;
}

/** 单个矩形是否合法（x/y 允许为 0，w/h 必须为正） */
function isRect(r) {
  return !!r && typeof r === 'object' &&
    ['x', 'y', 'w', 'h'].every(k => typeof r[k] === 'number' && isFinite(r[k])) && r.w > 0 && r.h > 0;
}

export class StateBuilder {
  constructor({ cfg, log, baselineState, cabinetStore }) {
    this.cfg = cfg;
    this.log = log;
    this.baseline = baselineState;
    /* r9m2：用户真表目录（buildFull 的 users 输出源，见下） */
    this.usersDir = resolveServerPath(cfg.store.dir || 'data');
    /* 风柜增删的改动层（data/cabinets.json）；没注入就是"只有基线的 4 台" */
    this.cabinetStore = cabinetStore || null;
    /* Modbus 采集器引用：index.js 在 modbus 实例化后注入（state.modbus = modbus）。
       注入后 buildPatch 才会去读电气量（功率 / 频率 / 电流）推给前端；
       没注入或没连通时一律不碰这些字段 —— 前端保持它原来的值，不会变成 0 或 null。 */
    this.modbus = null;
    /* 运行时端口表 / 被删清单 / 电机 id → PLC 设备号，全部由 rebuildTopology() 算出来 */
    this.ports = [];
    this.fanDevice = new Map();
    this.removedCabs = new Set();
    this.removedFans = new Set();
    this._warnedTopo = false;
    this.rebuildTopology();
    this.dataDir = resolveServerPath(cfg.store.dir || 'data');
    this.overlay = {};
    /* ★ overlay 必须在读 servedRoster 之前载入：servedRoster 是从 overlay.__zoneRoster 恢复的
       （跨重启记得"上次发给页面的房间表"）。以前先读 overlay、后加载文件，读到的永远是空对象 ——
       跨重启记忆形同虚设：停服务期间改了 config.json 的房间表，起来后会把新房间名推给
       还开着旧页面的大屏，房间行直接翻倍。 */
    try {
      mkdirSync(this.dataDir, { recursive: true });
      this.overlayFile = path.join(this.dataDir, 'client-state.json');
      /* 上次写盘写到一半（断电）留下的临时文件：内容不可信，丢掉（规则见 saveOverlay） */
      try { if (existsSync(this.overlayFile + '.tmp')) unlinkSync(this.overlayFile + '.tmp'); }
      catch (e2) { /* 清不掉就算了 */ }
      if (existsSync(this.overlayFile)) {
        const raw = JSON.parse(readFileSync(this.overlayFile, 'utf8'));
        /* 必须是对象：被写成 [] / 3 这类东西时，后面 overlay[k] = … 在严格模式下会直接抛 */
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('内容不是对象');
        this.overlay = raw;
      }
    } catch (e) {
      this.overlay = {};
      this.log.warn('[状态] 客户端偏好读取失败，本轮按基线输出：' + e.message);
    }
    this.lastPatchJson = '';
    /* 告警源（第 6 轮起由 alarm-engine.js 注入）：为 null 时本文件完全维持旧行为 ——
       告警取 overlay/基线的演示数据。自检与未注入的场景走旧路径。 */
    this.alarmSource = null;
    /* overlay 上一次落盘内容的镜像：saveOverlay 只在真的变了才写盘（见那里的注释） */
    this._overlayJson = '';
    /* servedRoster：最近一次"全量"发给客户端的房间名列表。
       增量按名字合并，只有它和当前 mapping.zones 一致时才敢推 zones。
       跨重启也要记得住 —— 否则停服务期间改了 config.json，起来后会把新房间名
       推给还开着旧页面的大屏，房间行就翻倍了。 */
    this.servedRoster = typeof this.overlay.__zoneRoster === 'string'
      ? this.overlay.__zoneRoster
      : JSON.stringify(zoneSlots(cfg));
    /* roster = 当前房间表；rosterStamp 每变一次 +1。WebSocket 那边靠它判断
       "这个页面手里的房间表是不是最新的"（见 ws.js 的 markFresh）。 */
    this.roster = JSON.stringify(zoneSlots(cfg));
    this.rosterStamp = 0;

    /* 默认布局：由 tools/gen-layout.mjs 从前端 autoLayout() 生成。
       ★ 这是首页大屏不空白的保障，原因见该脚本头部注释。 */
    this.defaultLayout = {};
    try {
      const f = path.join(SERVER_DIR, 'layout.default.json');
      if (existsSync(f)) {
        const j = JSON.parse(readFileSync(f, 'utf8'));
        this.defaultLayout = (j && j.layout) || {};
      }
    } catch (e) {
      this.defaultLayout = {};
    }
    if (!isValidLayout(this.defaultLayout)) {
      this.log.warn('[状态] 缺少可用的默认布局（server/layout.default.json），' +
        '首页大屏可能空白。请执行：node server/tools/gen-layout.mjs');
    }
  }

  /**
   * 重算「运行时端口表」与「电机 → PLC 设备」映射。
   *
   * 什么时候要调：启动时一次；api 里新增 / 删除风柜之后一次。
   * 为什么不能只在构造函数里算一遍：新增风柜的端口不在 config.mapping 里，
   * 它们来自改动层（data/cabinets.json），增删之后必须重算，否则新柜的叶子/PLC 绑定不生效。
   *
   * 端口表 = config.mapping 的端口（去掉被删风柜的）+ 改动层新增的端口
   *   - leaf：这台电机取第几片 485 叶子（1-based，null = 不取温度）
   *   - plc ：这台电机取第几台 PLC 设备的功率/频率/电流（1-based，null = 不取电气量）
   */
  rebuildTopology() {
    const store = this.cabinetStore;
    this.removedCabs = new Set(store ? store.removed().map(e => e.id) : []);
    this.removedFans = new Set();
    if (store) store.removed().forEach(e => { if (e.inlet) this.removedFans.add(e.inlet); if (e.outlet) this.removedFans.add(e.outlet); });

    const keep = (p) => !this.removedCabs.has(p.cabId) && !this.removedFans.has(p.fanId);
    this.ports = portSlots(this.cfg).filter(keep)
      .concat((store ? store.extraPorts() : []).filter(keep));

    /* 电机 id → PLC 设备号，优先级：
       ① 配置里**显式写了** plc 号（新增风柜、或现场特意改过）→ 就按它；
       ② 电机名与点位表设备名一致（K/B3 = 5:K/B3）→ 按名字，跟排列顺序无关；
       ③ 都对不上（现场自己起的名字）→ 退回补出来的序号，与改造前行为一致。 */
    this.fanDevice = new Map();
    this.ports.forEach(p => {
      let dev = null;
      if (p.plcAuto === false && p.plc != null) {
        dev = DEVICES[p.plc - 1] || null;
      } else {
        const byName = TAG_OF_FAN.get(String(p.fanId || '').trim());
        dev = byName != null ? (DEVICES[byName - 1] || null) : (p.plc == null ? null : DEVICES[p.plc - 1]);
      }
      if (dev) this.fanDevice.set(p.fanId, dev.id);
    });

    /* 只在第一次（启动）报；增删风柜时端口数本来就该变，不该反复刷这条 WARN */
    if (!this._warnedTopo) {
      this._warnedTopo = true;
      const unbound = this.ports.filter(p => p.leaf == null).length;
      if (unbound) {
        this.log.info(`[状态] ${unbound} 个风口没有绑定 485 叶子：这些风口温度显示 --（新增风柜默认不绑，需要时在页面里指定）`);
      }
      if (this.ports.length !== DEVICES.length) {
        const n = this.ports.filter(p => p.plc != null && DEVICES[p.plc - 1]).length;
        this.log.warn(`[状态] 风口数 ${this.ports.length} 与 PLC 设备数 ${DEVICES.length} 不一致：` +
          `其中 ${n} 个风口绑了 PLC 设备，其余电机不显示电气量（功率 / 频率 / 电流为 --）`);
      }
    }
    return this.ports;
  }

  /** 合并前端写回来的偏好，只认 CLIENT_KEYS 里的键 */
  mergeOverlay(patch) {
    if (!patch || typeof patch !== 'object') return;
    CLIENT_KEYS.forEach(k => {
      if (patch[k] === undefined) return;
      /* ★ 空布局必须拒收。前端首屏在没有本地缓存时会先 saveState() 一次，
         那时 layout 还是 {}（坐标要等 DashboardView 挂载后 autoLayout 才算出来），
         若把这个空对象存进来，之后每次全量都会把布局清空 —— 首页大屏就白了。 */
      if (k === 'layout' && (!patch[k] || typeof patch[k] !== 'object' || !Object.keys(patch[k]).length)) return;
      /* ★ settings / alarms 深合并（见 DEEP_KEYS）：底取 overlay 里已有那份，
         没有就拿基线的同名字段兜底 —— 客户端只回传半截对象时不再盖掉其余字段 */
      if (DEEP_KEYS.indexOf(k) >= 0) {
        /* 底可以是对象（settings）也可以是数组（alarms），所以不能只判 isObj */
        this.overlay[k] = mergeDeep(compoundOf(this.overlay[k], this.baseline[k]), patch[k]);
        return;
      }
      this.overlay[k] = patch[k];
    });
    this.saveOverlay();
  }

  /**
   * 后端自己的运行时小状态（温度上限 data/client-state.json 的 __tempLimits 等）：
   * 不进 CLIENT_KEYS、不下发给前端，只落 overlay 文件。
   * ★ 不走 mergeOverlay：那里只认 CLIENT_KEYS，而 PUT /api/v1/state 是任何人可写的
   *   偏好入口 —— 把后端私有键塞进白名单，等于让页面能改它、还会把它跟着全量发给前端。
   */
  setPrivateOverlay(k, v) {
    this.overlay[String(k)] = v;
    this.saveOverlay();
  }

  /**
   * 布局合并：默认布局打底 + 客户端存过的矩形覆盖。
   * 只接受合法矩形，缺哪个模块就留默认值 —— 前端 hydrate() 是整体覆盖，不能给残缺对象。
   */
  resolveLayout(fromOverlay) {
    const out = clone(this.defaultLayout || {});
    if (fromOverlay && typeof fromOverlay === 'object') {
      Object.keys(fromOverlay).forEach(k => {
        if (isRect(fromOverlay[k])) out[k] = clone(fromOverlay[k]);
      });
    }
    return out;
  }

  saveOverlay() {
    if (!this.overlayFile) return;
    try {
      const json = JSON.stringify(this.overlay, null, 2);
      /* ★ 只在内容真的变了才写盘：buildFull 每次 GET /api/v1/state、每次风柜增删都要把
         __zoneRoster 记进 overlay，无条件写等于把"请求路径"变成"磁盘写路径"
         （大屏轮询时同一个文件被反复重写）。内容语义完全不变，只是省掉重复的写。 */
      if (json === this._overlayJson) return;
      /* ★ tmp + rename：直接截断写的话，断电会把 client-state.json 留成半截 JSON，
         下次启动只能退回"没有客户端偏好"（版面 / 隐藏 / 上屏房间全丢）。 */
      const tmp = this.overlayFile + '.tmp';
      writeFileSync(tmp, json, 'utf8');
      renameSync(tmp, this.overlayFile);
      this._overlayJson = json;
    } catch (e) { /* 落盘失败不影响推送 */ }
  }

  /* ---------------- 组装 ---------------- */

  /**
   * 取某台电机在 PLC 上的电气量（功率 / 频率 / 电流）。
   *
   * 只返回「读到且可信」的字段：PLC 没注入、这台设备没对上、该点位本轮读失败
   * （ok=false）或值为 null —— 对应字段**不出现**在返回对象里，
   * 由调用方保留它初始化时的 null。这样「PLC 没接上 = null」和
   * 「PLC 接通了 = 真实值」是同一个入口决定的，不会出现旧值残留。
   */
  elecOf(fanId) {
    const out = {};
    if (!this.modbus) return out;
    const dev = this.fanDevice.get(fanId);
    if (!dev) return out;
    for (const field of ELEC_FIELDS) {
      const v = this.modbus.values.get(`cab${dev}.${field}`);
      if (v && v.ok && v.value != null) out[field] = v.value;
    }
    return out;
  }

  /**
   * 取某台电机的运行状态：PLC 布尔量反馈（0x00002~0x00005）→ 'run' | 'off' | 'fault'。
   *   故障反馈（工频或变频 = 1）        → 'fault'（红）
   *   否则运行反馈（工频或变频 = 1）    → 'run'（绿）
   *   都为 0                            → 'off'（停机）
   * 与 elecOf 同一条规矩：PLC 没注入 / 设备没对上 / 本轮读失败 → 返回 null，
   * 调用方保留基线原值 —— 不拿猜的状态顶替真实反馈。
   */
  /**
   * 是否演示模式（transport.mode = 'sim'）。
   * 判定口径与 energy-view.js 一致：sim = 内置模拟从站，本来就没有现场硬件，
   * 画面按出厂演示值显示（"看起来在跑"）；serial / tcp = 接了真实链路，
   * 读不到就是读不到，不许拿演示值顶替。
   */
  isSim() {
    /* r9d 解耦：mode=sim 仍是「PLC 侧演示」；真实链路下 cfg.sim.plc=true 也按演示显示。
       本函数的消费点（电机状态 / 风柜状态 / 告警 fallback）都是 PLC 侧口径。 */
    const m = this.cfg && this.cfg.transport && this.cfg.transport.mode;
    if (String(m || '') === 'sim') return true;
    return !!(this.cfg && this.cfg.sim && this.cfg.sim.plc === true);
  }

  runStateOf(fanId) {
    if (!this.modbus) return null;
    const dev = this.fanDevice.get(fanId);
    if (!dev) return null;
    const read = (field) => {
      const v = this.modbus.values.get(`cab${dev}.${field}`);
      return v && v.ok && v.value != null ? Number(v.value) : null;
    };
    const fm = read('faultMains'), fv = read('faultVfd');
    if (fm == null || fv == null) return null;
    if (fm === 1 || fv === 1) return 'fault';
    const rm = read('runMains'), rv = read('runVfd');
    if (rm == null || rv == null) return null;
    return (rm === 1 || rv === 1) ? 'run' : 'off';
  }

  /**
   * 按当前叶子快照算出"要覆盖到前端的那部分"。
   *
   * ★ 两条链路各管各的，谁接上谁给真值，没接上就是 null：
   *   - 485（叶子）→ 风口温度、风柜进出风温湿度、房间温湿度/CO₂
   *   - PLC（Modbus）→ 电机的功率 / 频率 / 电流
   * 所以「485 没接但 PLC 接了」时，温度是 null、功率是真实值，互不影响。
   *
   * @param {Array} leafSlots store.slots() 的结果，下标即叶子序号
   */
  buildPatch(leafSlots) {
    /* ★ 用运行时端口表（含新增风柜），不要现算 portSlots(cfg)：
       否则改动层里新增的风口永远进不了 patch，那两台电机会一直停在前端塞进来的初始值上，
       看着像"有数据"，其实是新增时填的预想值。 */
    const ports = this.ports;
    const zones = zoneSlots(this.cfg);

    const fanMap = new Map();
    const cabPatch = {};
    /* 风柜 → 名下两台电机的 state，用来派生风柜自己的状态（见循环后的 cabStateOf） */
    const cabFanState = new Map();

    ports.forEach((p) => {
      /* leaf 是 1-based 的叶子号；null = 这个风口没接传感器，温度只能给 null */
      const L = p.leaf == null ? null : leafSlots[p.leaf - 1];
      /* 这片叶子的 485 数据可不可用（没接到 / 还没读到 / 离线都算不可用） */
      const leafOk = Boolean(L) && !L.empty;

      if (!fanMap.has(p.fanId)) {
        /* ★ 所有「测量值」字段先占位成 null：
           - powerNow / freq / current 来自 PLC，读到真实值才被覆盖
           - supplyTemp / returnTemp 只有自己那个风口有意义，另一个永远 null
         这样基线里的演示值（15.7 / 26.2 / 11.32 …）不会被当成真实数据留在状态里。 */
        fanMap.set(p.fanId, {
          id: p.fanId,
          powerNow: null, freq: null, current: null,
          supplyTemp: null, returnTemp: null,
        });
      }
      const rec = fanMap.get(p.fanId);
      Object.assign(rec, this.elecOf(p.fanId));

      /* ★ 运行/故障状态 —— 大屏上电机图标的发光就是照这个字段亮的：
         - PLC 反馈可信          → 'run'（绿光）| 'off'（灰）| 'fault'（红光）
         - 真实模式但没读到反馈   → 'unknown'（前端灰显、不发光、文案"无反馈"）
         - sim 演示模式          → 保留基线值（演示画面仍是"在跑"，与能耗口径一致）

         以前这里是「读不到就保留基线」。基线是出厂演示数据（8 台里 7 台 run、
         1 台 alarm），所以 PLC 一根线都没接、modbus 也没启用时，大屏上照样
         绿光长亮 —— 那不是运行状态，是写死的装饰。这里改成 fail-closed：
         证明不了在运行，就不许显示"运行"。 */
      const rs = this.runStateOf(p.fanId);
      if (rs) rec.state = rs;
      else if (!this.isSim()) rec.state = 'unknown';

      /* ★ 风口只取温度，其余一概不填 */
      const field = p.which === 'outlet' ? 'supplyTemp' : 'returnTemp';
      rec[field] = leafOk ? L.temp : null;

      /* 风柜的进/出风温湿度（前端「风柜管理」页会读到）：485 没数据就是 null */
      if (!cabPatch[p.cabId]) {
        cabPatch[p.cabId] = { id: p.cabId, inTemp: null, inHum: null, outTemp: null, outHum: null };
        cabFanState.set(p.cabId, []);
      }
      const cp = cabPatch[p.cabId];
      if (rec.state) cabFanState.get(p.cabId).push(rec.state);
      if (p.which === 'outlet') { cp.outTemp = leafOk ? L.temp : null; cp.outHum = leafOk ? L.humidity : null; }
      else { cp.inTemp = leafOk ? L.temp : null; cp.inHum = leafOk ? L.humidity : null; }
    });

    /* ★ 风柜状态 = 名下两台电机的派生结论（大屏风柜卡右上角那个「运行 / 预警」标签就照这个）。
       以前这个字段**从来没人写过**：后端只往里塞温度，前端拿到的永远是基线里那个
       演示值（3 台 run、AHU-B3 warn），所以风柜 3# 永远黄着，电机全停了它也不变。
       sim 演示模式不写 —— 保留基线演示值，与电机那条口径一致。 */
    if (!this.isSim()) {
      Object.keys(cabPatch).forEach((id) => {
        cabPatch[id].state = cabStateOf(cabFanState.get(id) || []);
      });
    }

    const zoneList = [];
    zones.forEach((name, i) => {
      const L = leafSlots[i];
      const leafOk = Boolean(L) && !L.empty;
      zoneList.push({
        name,
        temp: leafOk ? L.temp : null,
        humidity: leafOk ? L.humidity : null,
        co2: leafOk ? L.co2 : null,
        /* 没接到叶子 / 温度或湿度缺失 都算传感器故障 */
        fault: (!leafOk || L.temp == null || L.humidity == null) ? 1 : 0
      });
    });

    return {
      fans: [...fanMap.values()],
      cabinets: Object.values(cabPatch),
      zones: zoneList
    };
  }

  /**
   * 房间表：★ 名字、个数、顺序全部来自 config.mapping.zones，不再"按名字去基线里找行"。
   * 以前改名 / 加房间会被静默丢掉（基线里没有同名行可合并），页面永远是前端默认那 8 个名字。
   * 名字能在基线里对上就沿用基线那行的其余字段；对不上就新建一行（改名 = 旧行消失、新行出现）。
   */
  buildZones(leafSlots) {
    const names = zoneSlots(this.cfg);
    const base = new Map((this.baseline.zones || []).map(z => [z.name, z]));
    return names.map((name, i) => {
      const row = Object.assign({ name, temp: null, humidity: null, co2: null, fault: 0 }, base.get(name) || {});
      row.name = name;
      const L = leafSlots[i];
      /* ★ 485 没数据（没接到 / 还没读到）就一律 null，不能留基线里的演示温湿度。
         前端 ThModule 对 temp==null 的显示是「--」+「传感器故障」，正是"没接上"该有的样子。 */
      const leafOk = Boolean(L) && !L.empty;
      if (leafOk) {
        row.temp = L.temp;
        row.humidity = L.humidity;
        row.co2 = L.co2;
        row.fault = (L.temp == null || L.humidity == null) ? 1 : 0;
      } else {
        row.temp = null;
        row.humidity = null;
        row.co2 = null;
        row.fault = 1;
      }
      return row;
    });
  }

  /**
   * 上屏房间（thRooms，主页「温湿度监测」卡上那 3 个）：最多 3 个，且必须指向真实存在的房间。
   *
   * ★ 改名要跟得上：以前只按名字过滤，房间一改名，旧名字作废、新名字又没人选，
   *   结果就是"改了房间名，主页刷新了也看不出来"。现在名字对不上时，
   *   按它在**上一份房间表里的位置**取新表同一格 —— 上屏的还是原来那几个位置，
   *   只是名字跟着换了。位置也对不上（房间被删）就从头补满 3 个。
   * @param {Array} prevRoster 上一次发给页面的房间名列表
   */
  fixThRooms(zones, want, prevRoster) {
    const names = (zones || []).map(z => z.name);
    const prev = Array.isArray(prevRoster) ? prevRoster : [];
    const pick = [];
    const push = (i) => {
      if (i >= 0 && i < names.length && pick.indexOf(i) < 0 && pick.length < 3) pick.push(i);
    };
    (Array.isArray(want) ? want : []).forEach(n => {
      let i = names.indexOf(n);
      if (i < 0 && prev.length) i = prev.indexOf(n);   /* 改名：取新表同一格 */
      push(i);
    });
    for (let i = 0; i < names.length && pick.length < 3; i++) push(i);
    /* 按房间表的顺序排，卡片上从上到下就是配置里的顺序 */
    return pick.sort((a, b) => a - b).map(i => names[i]);
  }

  /**
   * 把改动层（data/cabinets.json）叠到全量状态上：
   *   基线风柜 → 剔掉被删的 → 追加新增的（新增排最后，前端按数组顺序渲染成 5#、6#）
   * 电机的测量字段随后由 buildPatch 统一占位：没绑叶子 / PLC 就是 null，不继承新增时填的值。
   */
  applyCabinetEdits(st) {
    const store = this.cabinetStore;
    if (!store) return st;

    if (this.removedCabs.size || store.added().length) {
      st.cabinets = (st.cabinets || []).filter(c => !this.removedCabs.has(c.id)).concat(store.addedCabinets());
      st.fans = (st.fans || []).filter(f => !this.removedFans.has(f.id)).concat(store.addedMotors());
      /* 隐藏列表里可能还挂着已经真删掉的 id，清掉免得越积越多（前端 hydrate 也会清一次） */
      st.cabHidden = (st.cabHidden || []).filter(id => st.cabinets.some(c => c.id === id));
    }

    /* ★ 回收站（cabDeleted）必须由后端给：
       前端「显示设置」里"已删除"那一段读的就是全量里的 cabDeleted。
       后端不注入的话，删除触发的全量广播会拿 baseline 里的空数组把它覆盖掉 ——
       现象是"删完去回收站找不到，恢复不了"（这台柜其实还躺在 data/cabinets.json 里）。 */
    st.cabDeleted = store.trash();
    return st;
  }

  /** 全量状态：基线 + 客户端偏好（overlay）+ 实时采集值 */
  buildFull(leafSlots) {
    const st = clone(this.baseline);
    /* ★ r9m2：用户表一律以 data/users.json 真表为准（含添加/删除后的实时值）。
       原基线里的演示 users 连明文密码一起克隆下发 —— 既把前端刚添加的用户冲掉，
       又把密码推给任何打开页面的人，两头都是坑。usersList 不含密码哈希。 */
    st.users = usersList(this.usersDir);
    Object.keys(this.overlay).forEach(k => {
      if (CLIENT_KEYS.indexOf(k) < 0) return;
      /* ★ settings / alarms 是复合结构：客户端回传的常常只是改过的那几项，整值赋上去会把
         基线里同族的其它字段（settings.roomSet、其余告警行）一起盖掉。这两类以基线为底深合并。
         只在这两类上这样处理，其它键照旧整值替换（免得把"客户端没发过"的默认值当成客户端意图）。 */
      st[k] = DEEP_KEYS.indexOf(k) >= 0 ? mergeDeep(st[k], this.overlay[k]) : clone(this.overlay[k]);
    });

    /* 风柜增删必须先叠上去：buildPatch 是按运行时端口表算的，端口表已经含新增风柜 */
    this.applyCabinetEdits(st);

    /* 告警：有引擎就以引擎的「活动列表」为准（第 6 轮）。没有引擎、或演示模式下引擎
       一条都没有时，沿用 overlay / 基线里的旧口径 —— sim = 没有现场硬件，按演示值显示，
       这条与能耗、电机状态是同一套规矩（见 isSim 的注释）。 */
    if (this.alarmSource) {
      const live = this.alarmSource.list();
      st.alarms = (this.isSim() && !live.length) ? clone(this.baseline.alarms || []) : live;
    }

    /* 布局永远给"结构完整"的一份：前端 hydrate() 会用它整体覆盖挂载时 autoLayout() 算出的坐标，
       给 {} 或残缺对象会让所有模块槽位变成 0×0 —— 现象就是首页大屏一片空白。 */
    st.layout = this.resolveLayout(this.overlay.layout);
    /* ★ 不再凭空补 layoutAuto=true：那是"服务端造了一个客户端从没发过的值"。
       现在它完全由基线（baseline.json 里的 true）+ 客户端存过的值决定；前端 hydrate 自己
       会把非布尔补成 true（dist 里 typeof e.layoutAuto!="boolean"&&(e.layoutAuto=!0)），
       所以当前产物行为一字不变，而回滚到旧产物时也不会因为"被标成自动布局"触发重排、
       把现场手工摆的版面冲掉。 */

    const patch = this.buildPatch(leafSlots);
    applyPatch(st, patch);

    /* 房间表整体替换（不是按名字合并），改名 / 换序 / 增减才能真正上屏 */
    this.syncRoster();
    const prevRoster = safeJson(this.servedRoster, []);
    st.zones = this.buildZones(leafSlots);
    st.thRooms = this.fixThRooms(st.zones, st.thRooms, prevRoster);

    /* 这份房间表已经发给客户端了：记下来，改名时按位置把上屏房间跟上 */
    this.servedRoster = this.roster;
    this.overlay.__zoneRoster = this.servedRoster;
    this.saveOverlay();

    st.ts = localIso(Date.now());
    return st;
  }

  /** 房间表一变就把版本号 +1（谁拿着旧版本号，就先不给它推房间） */
  syncRoster() {
    const roster = JSON.stringify(zoneSlots(this.cfg));
    if (roster !== this.roster) {
      this.roster = roster;
      this.rosterStamp++;
    }
    return roster;
  }

  /** 增量：与上次推送比对，没变化就返回 null（契约 §3：只推变化测点） */
  buildDiff(leafSlots) {
    this.syncRoster();
    const patch = this.buildPatch(leafSlots);
    const json = JSON.stringify(patch);
    if (json === this.lastPatchJson) return null;
    this.lastPatchJson = json;
    return patch;
  }

  resetDiff() { this.lastPatchJson = ''; }
}

/**
 * 风柜状态：由名下两台电机的 state 派生。
 *
 *   任一 fault            → fault（红：这一柜里有电机报故障，最高优先级）
 *   有 unknown             → unknown（灰：有一台的运行反馈都没读到，整柜结论不可下）
 *   两台都 run            → run（绿）
 *   两台都 off            → off（灰：确实停机）
 *   其余（一开一停）      → warn（黄：部分运行，最需要人看一眼）
 *
 * 为什么不取"任一台运行就算运行"：一开一停的柜子如果显示绿，值班的人就不会去查另一台为什么停。
 */
function cabStateOf(list) {
  if (!Array.isArray(list) || !list.length) return 'unknown';
  if (list.indexOf('fault') >= 0) return 'fault';
  if (list.indexOf('unknown') >= 0) return 'unknown';
  if (list.every(s => s === 'run')) return 'run';
  if (list.every(s => s === 'off')) return 'off';
  return 'warn';
}

/** 把 patch 就地合进全量状态（与前端 main.ts 的 onSnapshot 合并规则保持一致） */
function applyPatch(st, patch) {
  (patch.fans || []).forEach(rec => {
    const at = (st.fans || []).findIndex(x => x.id === rec.id);
    if (at >= 0) Object.assign(st.fans[at], rec);
  });
  (patch.cabinets || []).forEach(rec => {
    const at = (st.cabinets || []).findIndex(x => x.id === rec.id);
    if (at >= 0) Object.assign(st.cabinets[at], rec);
  });
  (patch.zones || []).forEach(rec => {
    const at = (st.zones || []).findIndex(x => x.name === rec.name);
    if (at >= 0) Object.assign(st.zones[at], rec);
  });
  return st;
}

export { applyPatch, CLIENT_KEYS };

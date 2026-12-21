/* energy.js — 实测能耗累计（简版）
 *
 * 口径：按固定节拍把 PLC 读到的 8 台电机功率求和（kW，点位表已换算工程值），
 * 用真实时间差积分成 kWh，维护三本账：
 *   todayUse   当日 kWh（跨天自动清零）
 *   monthUse   当月 kWh（跨月自动清零）
 *   monthlyUse 今年 1~12 月各月 kWh（跨年自动清零）
 * 暴露 GET /api/v1/energy/summary 给前端，替代「出厂演示数组」。
 *
 * 两条铁律：
 *   1. 8 台功率**全部可信**才累计这一轮 —— 缺一台整轮跳过（宁少计，不拿 0 顶替）。
 *   2. 短断档在恢复时用断档前后功率均值补算；超过 1 小时的长断档不猜用电量，
 *      记录断档时长与估算漏记量供排查。
 *   落盘里另记两样给判定层用：lastOkAt（最近一次可信功率的时间戳，判新鲜度）、
 *   hasIntegrated（是否完成过一轮积分，首轮之前 todayUse 还是 0，不能当实测）.
 *
 * 部分累计模式（cfg.energy.partialMode=true，运行设置 → 能耗累计开关）：
 *   改为**按台独立记账** —— 每台自己维护「上次可信时间」，这台这轮读到了就
 *   用「本台功率 × 本台经过时间」累计本台；读不到的台不计（不是拿 0 顶替），
 *   恢复后自动接回。缺台期间账偏小（少了坏的那台），但账本身是真实的。
 *   lastTrusted 记录上一轮可信台数（summary 的 view 透出，排障用）。
 *   模式切换瞬间各台重新起算（丢一个轮询间隔的量，可忽略）。
 *
 * 变频器表底模式（energy.accountingMode='vfd-counter'）：
 *   energyKwh/Mwh/Gwh 按运行设置中的倍率合成 kWh；首次读取建立表底，之后按差值累计。
 *   表底回退或折算功率超过合理上限时，该次差值不记入，重新建立该台基准。
 *
 * 按天归档（energy-daily.json，r8 起）：跨日/跨月清零前把完结期的用电写入归档，
 *   永久保留 —— 这是「节能对比」自动取去年实测的来源；跳过的天记 null（无数据），
 *   绝不拿 0 顶替。节能侧的取用见 energy-view.js。
 *
 * 不做的事：去年基准（lastYearMonthly / lastYearToday）仍是前端口径，这里不产生；
 * 分项电表、冷量、EER 一概没有 —— 有了计量再扩。分钟级精度对"节能对比"足够，
 * 若将来要计量级精度，换成读 PLC 的「累计运转度数」寄存器（4x00216~218）做差值。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { VfdEnergyCounters } from './energy-counter.js';

const pad = (n) => String(n).padStart(2, '0');
const dayKeyOf = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const monthKeyOf = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1);
const r2 = (v) => Math.round(v * 100) / 100;

/** 电机数 —— 与点位表 DEVICES 一致；多了少了这个数都说明点表升级了，要同步改 */
const MOTOR_COUNT = 8;
/** 累计间隔上限：两轮之间超过这个时长视为断档，丢弃空洞（毫秒） */
const MAX_GAP_MS = 60 * 60 * 1000;
/** skips 落盘的节流窗（毫秒）：失败可能每 pollMs 一次，不必每轮写盘 */
const SKIP_SAVE_MS = 60 * 1000;
/** 按天能耗归档文件（永久保留，跨日/跨月清零前写入，是「节能对比」的历史数据源） */
const ARCHIVE_NAME = 'energy-daily.json';
/** 补缺失天/月的上限：RTC 无电池时钟疯跳时只补这么多，防归档文件爆炸 */
const MAX_FILL = 400;

export class EnergyMeter {
  /**
   * @param {{modbus:object|null, log:object, cfg?:object, dir:string, pollMs?:number, now?:()=>number}} opts
   *   modbus  = ModbusCollector 实例（values Map：key cab{n}.powerNow → {ok, value}）；null 表示 PLC 未启用
   *   cfg     = 全局配置（读 cfg.energy.partialMode，热生效 —— 每轮现取）
   *   dir     = 数据目录（data/），账本落 energy.json
   *   now     = 时钟注入（自测用），默认 Date.now
   */
  constructor({ modbus, log, cfg = null, dir, pollMs = 5000, now = Date.now }) {
    this.modbus = modbus || null;
    this.log = log;
    this.cfg = cfg;
    this.now = now;
    this.pollMs = Math.max(1000, pollMs | 0 || 5000);
    this.timer = null;
    this.lastAt = null;          // 上一轮「有数」的时间戳（毫秒）
    this.devLast = {};           // 部分累计模式：每台电机自己的上次可信时间
    this.devPower = {};
    this._partAnyLast = null;    // 部分累计模式：上一轮「至少一台可信」的时间（算墙钟时长用，不落盘）
    this._skipSavedAt = 0;       // 上次因「跳过」而落盘的时间戳（节流用，本身不落盘）
    this._rollWarn = '';         // 时钟回拨告警去重（本身不落盘）
    this.file = path.join(dir, 'energy.json');
    this.archFile = path.join(dir, ARCHIVE_NAME);
    try { mkdirSync(dir, { recursive: true }); } catch (e) { /* 只读介质也能跑，只是不落盘 */ }
    this.state = this._load();
    this.lastAt = Number(this.state.lastOkAt) > 0 ? Number(this.state.lastOkAt) : null;
    this.devLast = this.state.motorLastAt || {};
    this.devPower = this.state.motorLastPower || {};
    this.arch = this._loadArchive();
    this.counter = new VfdEnergyCounters({ modbus: this.modbus, cfg: this.cfg || { energy: {} }, log: this.log, dir });
  }

  _load() {
    const fresh = {
      version: 1, day: '', month: '', year: 0,
      todayUse: 0, monthUse: 0,
      monthlyUse: new Array(12).fill(0),
      lastPowerSum: null, lastOkAt: null, hasIntegrated: false, accumHours: 0, skips: 0,
      lastTrusted: null, dayMeasured: false, monthMeasured: false,
      gapEvents: 0, gapHours: 0, droppedEstimateKwh: 0,
      counterTrusted: 0, counterResets: 0, counterJumps: 0,
      motorLastAt: {}, motorLastPower: {}, accountingMode: 'power-integral'
    };
    if (!existsSync(this.file)) return fresh;
    let raw;
    try {
      raw = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch (e) {
      this._quarantine('解析失败：' + ((e && e.message) || e));
      return fresh;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      this._quarantine('内容不是账本对象');
      return fresh;
    }
    const s = Object.assign(fresh, raw);
    if (!Array.isArray(s.monthlyUse) || s.monthlyUse.length !== 12) s.monthlyUse = new Array(12).fill(0);
    s.todayUse = Number(s.todayUse) || 0;
    s.monthUse = Number(s.monthUse) || 0;
    s.monthlyUse = s.monthlyUse.map(v => Number(v) || 0);
    s.accumHours = Number(s.accumHours) || 0;
    s.skips = Number(s.skips) || 0;
    s.gapEvents = Number(s.gapEvents) || 0;
    s.gapHours = Number(s.gapHours) || 0;
    s.droppedEstimateKwh = Number(s.droppedEstimateKwh) || 0;
    s.counterTrusted = Number(s.counterTrusted) || 0;
    s.counterResets = Number(s.counterResets) || 0;
    s.counterJumps = Number(s.counterJumps) || 0;
    if (!s.motorLastAt || typeof s.motorLastAt !== 'object') s.motorLastAt = {};
    if (!s.motorLastPower || typeof s.motorLastPower !== 'object') s.motorLastPower = {};
    s.lastOkAt = Number(s.lastOkAt) > 0 ? Number(s.lastOkAt) : null;
    s.hasIntegrated = s.hasIntegrated === true;
    s.lastTrusted = Number(s.lastTrusted) > 0 ? Number(s.lastTrusted) : null;
    /* 当天/当月是否有过可信读数：重启会丢内存标志，用「账上已有量」兜底恢复 ——
       否则当天重启后若再无读数，归档会把有数据的日记成 null */
    s.dayMeasured = s.dayMeasured === true || s.todayUse > 0;
    s.monthMeasured = s.monthMeasured === true || s.monthUse > 0;
    return s;
  }

  /** 账本读坏：原文件改名 .bad 留证据 + 记 error（旧行为是静默归零，现场看不出丢了账） */
  _quarantine(why) {
    if (this.log && this.log.error) {
      this.log.error('能耗账本 ' + this.file + ' 不可用（' + why + '）：已改名 ' + this.file + '.bad 保留证据，本轮按零账本起算');
    }
    try { renameSync(this.file, this.file + '.bad'); } catch (e) { /* 改名失败也要能启动 */ }
  }

  /* ---------------- 按天能耗归档（energy-daily.json，永久保留） ----------------
   * days:   'YYYY-MM-DD' → kWh 或 null（null = 该日系统没运行，**无数据≠用了 0 度**）
   * months: 'YYYY-MM'    → kWh 或 null（月汇总，双保险）
   * 写入时机：跨日/跨月清零**之前**（rollover 里），关机跨日也在下次开机首轮补上。
   * 已有条目不覆盖（首写为准）——时钟反复跳时不会拿二次清零的残值改写历史。 */

  _loadArchive() {
    const fresh = { version: 1, days: {}, months: {} };
    if (!existsSync(this.archFile)) return fresh;
    try {
      const raw = JSON.parse(readFileSync(this.archFile, 'utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fresh;
      const out = { version: 1, days: {}, months: {} };
      for (const k of Object.keys(raw.days || {})) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(k)) continue;
        const v = raw.days[k];
        out.days[k] = (v === null || v === undefined) ? null : (isFinite(Number(v)) ? r2(Number(v)) : null);
      }
      for (const k of Object.keys(raw.months || {})) {
        if (!/^\d{4}-\d{2}$/.test(k)) continue;
        const v = raw.months[k];
        out.months[k] = (v === null || v === undefined) ? null : (isFinite(Number(v)) ? r2(Number(v)) : null);
      }
      return out;
    } catch (e) {
      /* 归档读不进去就当没有（不隔离改名——它只是历史参考，别影响账本主链路） */
      if (this.log && this.log.warn) this.log.warn('能耗归档 ' + this.archFile + ' 解析失败，按空归档起算');
      return fresh;
    }
  }

  _saveArchive() {
    const tmp = this.archFile + '.tmp';
    try {
      writeFileSync(tmp, JSON.stringify(this.arch, null, 2), 'utf8');
      renameSync(tmp, this.archFile);
    } catch (e) { /* 归档失败不阻断采集 */ }
  }

  _recordGap(hours, estimateKwh) {
    if (!(hours > 0)) return;
    this.state.gapEvents += 1;
    this.state.gapHours = r2(this.state.gapHours + hours);
    this.state.droppedEstimateKwh = r2(this.state.droppedEstimateKwh + Math.max(0, estimateKwh || 0));
  }

  _putDay(key, value) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(key) && !(key in this.arch.days)) this.arch.days[key] = value;
  }

  _putMonth(key, value) {
    if (/^\d{4}-\d{2}$/.test(key) && !(key in this.arch.months)) this.arch.months[key] = value;
  }

  /** 补 (fromKey, toKey) 开区间内跳过的天为 null，最多 MAX_FILL 天 */
  _fillDayGaps(fromKey, toKey) {
    const cur = new Date(fromKey + 'T00:00:00');
    for (let i = 0; i < MAX_FILL; i++) {
      cur.setDate(cur.getDate() + 1);
      const key = dayKeyOf(cur);
      if (key >= toKey) break;
      this._putDay(key, null);
    }
  }

  /** 补 (fromKey, toKey) 开区间内跳过的月为 null */
  _fillMonthGaps(fromKey, toKey) {
    let y = Number(fromKey.slice(0, 4)), m = Number(fromKey.slice(5, 7));
    for (let i = 0; i < MAX_FILL; i++) {
      m += 1; if (m > 12) { m = 1; y += 1; }
      const key = y + '-' + pad(m);
      if (key >= toKey) break;
      this._putMonth(key, null);
    }
  }

  /** 原子落盘：先写同目录 .tmp 再 rename 覆盖 —— 掉电 / 写到一半被杀只留 .tmp，不会得到半截账本 */
  _save() {
    const tmp = this.file + '.tmp';
    try {
      writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
      renameSync(tmp, this.file);
    } catch (e) { /* 落盘失败不阻断采集，最多重启后少记一段 */ }
  }

  /** 跨天 / 跨月 / 跨年清零。账本里的 day/month/year 是「最后写入时的归属」。
   *  只在**向前翻页**时清零：一体机 RTC 无电池，被 NTP 校正往回跳很常见，
   *  回拨时保留账本（宁多算一段，也不把现场数据抹掉），只记一条 warn。
   *  day/month 用 'YYYY-MM-DD' / 'YYYY-MM' 定长零填充键做字符串比较，字典序 = 时间序。 */
  _rollover(nowMs) {
    const d = new Date(nowMs);
    const day = dayKeyOf(d), month = monthKeyOf(d), year = d.getFullYear();
    const back = [];                  // 本轮检测到的回拨项（可能同时有年/月/日）
    let archDirty = false;            // 本轮是否写了归档（写一次盘就够）
    if (year > this.state.year) {
      this.state.year = year;
      this.state.monthlyUse = new Array(12).fill(0);
    } else if (year < this.state.year) back.push('年 ' + this.state.year + ' → ' + year);
    if (day !== this.state.day) {
      if (day > this.state.day) {
        /* 先归档完结的一天，再清零 —— 关机跨日也在这时补上（周五关机周一开机，
           周五的量此刻还在账上，正是归档它的时机）；跳过的天记 null */
        if (this.state.day) {
          this._putDay(this.state.day, this.state.dayMeasured ? r2(this.state.todayUse) : null);
          this._fillDayGaps(this.state.day, day);
          archDirty = true;
        }
        this.state.day = day; this.state.todayUse = 0; this.state.dayMeasured = false;
      } else back.push('日 ' + this.state.day + ' → ' + day);
    }
    if (month !== this.state.month) {
      if (month > this.state.month) {
        if (this.state.month) {
          this._putMonth(this.state.month, this.state.monthMeasured ? r2(this.state.monthUse) : null);
          this._fillMonthGaps(this.state.month, month);
          archDirty = true;
        }
        this.state.month = month; this.state.monthUse = 0; this.state.monthMeasured = false;
      } else back.push('月 ' + this.state.month + ' → ' + month);
    }
    if (archDirty) this._saveArchive();
    if (back.length) this._warnRollback(back.join('；'));
  }

  /** 回拨告警去重：同一组回拨（时钟还没校回来）只报一次，不每轮刷屏 */
  _warnRollback(what) {
    if (what === this._rollWarn) return;
    this._rollWarn = what;
    if (this.log && this.log.warn) this.log.warn('时钟回拨（' + what + '）：保留账本不清零');
  }

  /** 本轮 8 台功率是否全部可信；可信返回功率和，否则 null */
  _powerSum() {
    if (!this.modbus || !this.modbus.values) return null;
    let sum = 0;
    for (let dev = 1; dev <= MOTOR_COUNT; dev++) {
      const rec = this.modbus.values.get(`cab${dev}.powerNow`);
      if (!rec || !rec.ok || typeof rec.value !== 'number' || !isFinite(rec.value)) return null;
      sum += rec.value;
    }
    return sum;
  }

  /**
   * 累计一轮。定时器每 pollMs 调一次；公开出来是为了自测可以注入时钟直接调。
   * @returns {{accumulated:boolean, powerSum:number|null, reason?:string}}
   */
  accumulate(nowMs = this.now()) {
    const mode = this.cfg && this.cfg.energy && this.cfg.energy.accountingMode === 'vfd-counter'
      ? 'vfd-counter'
      : 'power-integral';
    if (mode !== this.state.accountingMode) {
      if (mode === 'vfd-counter') this.counter.establishBaseline(nowMs);
      this.state.accountingMode = mode;
      this._save();
    }
    if (mode === 'vfd-counter') {
      return this._accumulateCounters(nowMs);
    }
    /* 部分累计模式每轮现取（运行设置开关热生效），按台独立记账 */
    if (this.cfg && this.cfg.energy && this.cfg.energy.partialMode === true) {
      return this._accumulatePartial(nowMs);
    }
    this._rollover(nowMs);
    const sum = this._powerSum();
    if (sum == null) {
      this.state.skips++;
      /* 暂留最后一轮有效功率和时间。恢复时若间隔 ≤ 1 小时，用前后功率均值补短缺口；
         间隔更长则明确记为断档，不猜整段用电。 */
      /* skips 也要落盘（排障要看历史丢了多少轮），但失败可能每 pollMs 一次 → 按时间窗节流 */
      if (nowMs - this._skipSavedAt >= SKIP_SAVE_MS) {
        this._skipSavedAt = nowMs;
        this._save();
      }
      return { accumulated: false, powerSum: null, reason: 'power-unavailable' };
    }
    /* 这一天/这个月出现过可信读数 —— 归档时区分「实测 0 度」和「无数据」就靠它 */
    this.state.dayMeasured = true;
    this.state.monthMeasured = true;
    let kwh = 0;
    if (this.lastAt != null) {
      const dtH = (nowMs - this.lastAt) / 3600000;
      if (dtH > 0 && dtH <= MAX_GAP_MS / 3600000) {
        const previousSum = Number(this.state.lastPowerSum);
        kwh = ((Number.isFinite(previousSum) ? previousSum : sum) + sum) / 2 * dtH;
        this.state.todayUse += kwh;
        this.state.monthUse += kwh;
        this.state.monthlyUse[new Date(nowMs).getMonth()] += kwh;
        this.state.accumHours += dtH;
        this.state.hasIntegrated = true;   // 完成过一轮积分；判定层据此拒绝「首轮就有实测」
      } else if (dtH > MAX_GAP_MS / 3600000) {
        const previousSum = Number(this.state.lastPowerSum);
        this._recordGap(dtH, (Number.isFinite(previousSum) ? previousSum : sum) * dtH);
      }
    }
    this.lastAt = nowMs;
    this.state.lastPowerSum = r2(sum);
    this.state.lastOkAt = nowMs;           // 最近一次可信功率的时间戳（落盘），判定层据此判新鲜度
    this._save();
    return { accumulated: kwh > 0, powerSum: this.state.lastPowerSum };
  }

  /**
   * 部分累计模式：按台独立记账。
   * 每台各自维护「上次可信时间」：这台本轮读到了就累计「本台功率 × 本台经过时间」；
   * 读不到的台 lastOk 清空（断档），不拿 0 顶替，恢复后自动重新起算。
   * 一台都没有时整轮跳过（skips），与严格模式同口径。
   */
  _accumulatePartial(nowMs) {
    this._rollover(nowMs);
    if (!this.modbus || !this.modbus.values) return { accumulated: false, powerSum: null, reason: 'no-modbus' };
    let kwh = 0;
    let trusted = 0;
    let powerSum = 0;
    for (let dev = 1; dev <= MOTOR_COUNT; dev++) {
      const rec = this.modbus.values.get(`cab${dev}.powerNow`);
      const ok = !!(rec && rec.ok && typeof rec.value === 'number' && isFinite(rec.value));
      if (!ok) {
        /* 保留上次有效点，恢复时短断档按前后功率均值补算；长断档仍会被丢弃并记录。 */
        continue;
      }
      trusted += 1;
      powerSum += rec.value;
      const last = this.devLast[dev];
      if (last != null) {
        const dtH = (nowMs - last) / 3600000;
        if (dtH > 0 && dtH <= MAX_GAP_MS / 3600000) {
          const previousPower = Number(this.devPower[dev]);
          kwh += ((Number.isFinite(previousPower) ? previousPower : rec.value) + rec.value) / 2 * dtH;
          this.state.hasIntegrated = true;
        } else if (dtH > MAX_GAP_MS / 3600000) {
          const previousPower = Number(this.devPower[dev]);
          this._recordGap(dtH, (Number.isFinite(previousPower) ? previousPower : rec.value) * dtH);
        }
      }
      this.devLast[dev] = nowMs;
      this.devPower[dev] = rec.value;
      this.state.motorLastAt[String(dev)] = nowMs;
      this.state.motorLastPower[String(dev)] = rec.value;
    }
    if (trusted === 0) {
      this._partAnyLast = null;          // 整轮无数据：墙钟时长也断档，恢复后重新起算
      this.state.skips += 1;
      if (nowMs - this._skipSavedAt >= SKIP_SAVE_MS) {
        this._skipSavedAt = nowMs;
        this._save();
      }
      return { accumulated: false, powerSum: null, reason: 'power-unavailable' };
    }
    /* 有实测的墙钟时长（诊断字段）：按「本轮至少一台可信」口径累计 ——
       以前写在按台循环里，8 台都可信时会被放大 8 倍（变成「设备·小时」），现场看会误读。 */
    if (this._partAnyLast != null) {
      const dtW = (nowMs - this._partAnyLast) / 3600000;
      if (dtW > 0 && dtW <= MAX_GAP_MS / 3600000) this.state.accumHours += dtW;
    }
    this._partAnyLast = nowMs;
    this.state.dayMeasured = true;
    this.state.monthMeasured = true;
    if (kwh > 0) {
      this.state.todayUse += kwh;
      this.state.monthUse += kwh;
      this.state.monthlyUse[new Date(nowMs).getMonth()] += kwh;
      this._save();
    } else {
      this._save();
    }
    this.state.lastPowerSum = r2(powerSum);
    this.state.lastOkAt = nowMs;
    this.state.lastTrusted = trusted;
    return { accumulated: kwh > 0, powerSum: this.state.lastPowerSum, trusted };
  }

  _accumulateCounters(nowMs) {
    this._rollover(nowMs);
    const result = this.counter.read(nowMs);
    const partial = this.cfg.energy.partialMode === true;
    let powerSum = 0, powerTrusted = 0;
    if (this.modbus && this.modbus.values) {
      for (let dev = 1; dev <= MOTOR_COUNT; dev++) {
        const rec = this.modbus.values.get(`cab${dev}.powerNow`);
        if (rec && rec.ok && typeof rec.value === 'number' && isFinite(rec.value)) {
          powerSum += rec.value;
          powerTrusted++;
        }
      }
    }

    this.state.counterResets += result.resets;
    this.state.counterJumps += result.jumps;
    this.state.counterTrusted = result.trusted;
    this.state.lastTrusted = result.trusted;
    this.state.lastPowerSum = powerTrusted ? r2(powerSum) : null;
    if (result.trusted === 0 || (!partial && result.trusted !== MOTOR_COUNT)) {
      this.state.skips++;
      this._save();
      return { accumulated: false, powerSum: this.state.lastPowerSum, trusted: result.trusted, reason: 'counter-unavailable' };
    }

    this.state.dayMeasured = true;
    this.state.monthMeasured = true;
    if (result.kwh > 0) {
      this.state.todayUse += result.kwh;
      this.state.monthUse += result.kwh;
      this.state.monthlyUse[new Date(nowMs).getMonth()] += result.kwh;
      this.state.hasIntegrated = true;
    }
    this.state.lastOkAt = nowMs;
    this.state.accumHours = r2(this.state.accumHours + this.pollMs / 3600000);
    this._save();
    return {
      accumulated: result.kwh > 0,
      powerSum: this.state.lastPowerSum,
      trusted: result.trusted,
      counterKwh: r2(result.kwh),
      counterReady: result.ready,
      counterStateSaved: result.saved,
    };
  }

  /** 给前端 /energy/summary 的快照 */
  summary() {
    this._rollover(this.now());
    return {
      todayUse: r2(this.state.todayUse),
      monthUse: r2(this.state.monthUse),
      monthlyUse: this.state.monthlyUse.map(r2),
      day: this.state.day,
      month: this.state.month,
      lastPowerSum: this.state.lastPowerSum,
      lastOkAt: this.state.lastOkAt,       /* 最近一次可信功率的时间戳（毫秒），null = 从未可信过 */
      hasIntegrated: this.state.hasIntegrated === true,
      accumHours: r2(this.state.accumHours),
      skips: this.state.skips,             /* 跳过的轮数（历史累计，节流落盘） */
      lastTrusted: this.state.lastTrusted, /* 上一轮可信台数（部分累计模式记的，null = 还没跑过） */
      accountingMode: this.cfg && this.cfg.energy ? this.cfg.energy.accountingMode : 'power-integral',
      gapEvents: this.state.gapEvents,
      gapHours: r2(this.state.gapHours),
      droppedEstimateKwh: r2(this.state.droppedEstimateKwh),
      counterTrusted: this.state.counterTrusted,
      counterResets: this.state.counterResets,
      counterJumps: this.state.counterJumps,
      source: this.modbus ? 'plc' : 'none',
      ts: new Date(this.now()).toISOString()
    };
  }

  start() {
    if (this.timer || !this.modbus) return;
    this.timer = setInterval(() => {
      try { this.accumulate(); } catch (e) { /* 累计失败不影响采集主链路 */ }
    }, this.pollMs);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }
}

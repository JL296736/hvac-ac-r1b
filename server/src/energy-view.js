/* energy-view.js — 能耗 / 节能的「显示口径」判定（只读扩展，不参与采集与累计）
 *
 * 为什么单独一层：前端的 Rr()/ex() 会把 null 兜底成出厂演示常量（zn / r0），
 * 于是「后端明确表示没有数据」会被这层兜底吃掉，界面又变成一组假数字。
 * 所以判定结论必须由后端显式给出，前端只按标志决定「显示数字 / 显示 --」。
 *
 * 三种模式（cfg.transport.mode，见 cfgmeta.js:46）：
 *   sim            演示：能耗与节能都显示固定演示常量。
 *                  注意**不显示**内置模拟从站积分出来的那个缓慢增长的累计值 ——
 *                  演示画面要的是「看得懂的一组数」，不是「一个从 0 慢慢爬的数」。
 *   serial / tcp   真实：能耗要同时满足三条才叫「有实测」（缺一条 → 前端显示 --）：
 *                  ① 8 台功率全可信过一轮；② 该读数还在新鲜度窗内（掉线后不许再宣称实测）；
 *                  ③ 已完成过一轮积分（首轮 todayUse 还是 0，不能当实测报出去）。
 *                  节能还要额外满足「去年基准是现场配置的」。
 *
 * 铁律（与 energy.js 一致）：链路 open 不等于有数据。8 台功率没全可信时后端不累计，
 * 这时 summary 的 todayUse=0 是「没测到」而不是「用了 0 度」，不能拿去算节能。
 *
 * 本文件只读四样东西：cfg.transport.mode、EnergyMeter.summary()、
 * data/energy-baseline.json（手填基准）、data/energy-daily.json（按天归档，r8 起）。
 * 不写任何文件，不碰采集/协议/点位逻辑。
 */

import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/** 现场配置的去年基准文件名（放在 data/ 目录，不会被前端重建覆盖） */
export const BASELINE_NAME = 'energy-baseline.json';

/** 按天能耗归档（energy.js 跨日/跨月时写入，永久保留）。
 *  节能基准的优先来源：去年同日/同月**实测**（归档里有就不再依赖手填）。 */
export const ARCHIVE_NAME = 'energy-daily.json';

const pad = (n) => String(n).padStart(2, '0');
const monthKeyOf = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1);

/** 演示模式的「冷/电」估算系数。
 *  交付前前端把它写死成 2.8，并且用它反推制冷量再去算能效比（分子分母同一个数，
 *  结果恒等于 2.8）。现在它只在 sim 演示模式里作为**演示值**出现，真实模式一律不给。 */
export const DEMO_COP = 2.8;

const r2 = (v) => Math.round(v * 100) / 100;
const isNum = (v) => typeof v === 'number' && isFinite(v);
const isMonths = (v) => Array.isArray(v) && v.length === 12 && v.every(isNum);

/** baseline.json 缺失时的兜底（正常路径永远用 baselineState.energy） */
const FALLBACK_ENERGY = {
  todayUse: 128.6, monthUse: 3862.4,
  monthlyUse: [4520, 4180, 3960, 3740, 3610, 3862, 4050, 4120, 3880, 3760, 3690, 3820],
  lastYearToday: 152.4, lastMonthUse: 4012.6,
  lastYearMonthly: [4930, 4640, 4360, 4040, 3860, 4090, 4250, 4290, 4090, 4010, 3930, 4060]
};

/** 「无数据」的原因文案：前端直接拿去做 title，不在产物里硬编码业务判断 */
export const REASON_TEXT = {
  demo: '演示模式：显示出厂演示常量（不是实测值）',
  live: '真实实测数据',
  'no-live': '未接硬件：PLC 8 台电机功率未全部可信，后端不累计能耗',
  'no-live-saving': '未接硬件：没有可信的实测能耗，节能无法计算',
  'no-baseline': '未配置历史基准：server/data/' + BASELINE_NAME + ' 缺失或字段不全',
  stale: '实测数据已过期：最近一次可信功率超出新鲜度阈值（PLC 掉线 / 电机读数异常），后端已停止累计',
  'stale-saving': '实测数据已过期：没有新鲜的实测能耗，节能无法计算',
  warmup: '刚上电：还没完成过一轮积分（首轮只起算不累计），先显示 --',
  'warmup-saving': '刚上电：还没累计出实测能耗，节能无法计算'
};
REASON_TEXT.base = '未配置历史基准：server/data/' + BASELINE_NAME + ' 缺失或字段不全';

/** baseline 解析结论按 (目录) 缓存：命中条件是 mtime + size 未变 —— 请求路径上不再每次同步读盘 */
const baselineCache = new Map();

/**
 * 读现场配置的去年基准。三项（lastYearToday / lastMonthUse / lastYearMonthly×12）
 * 必须齐全才算「已配置」—— 半份基准算出来的节能率是错的，宁可显示「无数据」。
 * 文件 mtime/size 一变即重新解析 ⇒ 现场手改 energy-baseline.json 无需重启就生效。
 * 返回的对象按只读使用（缓存共享，调用方不要改）。
 * @param {string} dir data 目录
 */
export function loadBaseline(dir) {
  const file = path.join(dir, BASELINE_NAME);
  let exists = false, mtimeMs = 0, size = -1;
  try {
    const st = statSync(file);
    exists = true; mtimeMs = st.mtimeMs; size = st.size;
  } catch (e) { /* 不存在 / 不可读 = 未配置 */ }
  const hit = baselineCache.get(file);
  if (hit && hit.exists === exists && hit.mtimeMs === mtimeMs && hit.size === size) return hit.out;

  const out = {
    configured: false, file, note: '',
    lastYearToday: null, lastMonthUse: null, lastYearMonthly: null
  };
  if (exists) {
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        /* 结构不对同「未配置」，照旧不报错 */
      } else {
        if (typeof raw.note === 'string') out.note = raw.note;
        if (isNum(raw.lastYearToday)) out.lastYearToday = r2(raw.lastYearToday);
        if (isNum(raw.lastMonthUse)) out.lastMonthUse = r2(raw.lastMonthUse);
        if (isMonths(raw.lastYearMonthly)) out.lastYearMonthly = raw.lastYearMonthly.map(r2);
      }
      out.configured = out.lastYearToday != null && out.lastMonthUse != null && out.lastYearMonthly != null;
    } catch (e) {
      out.error = String((e && e.message) || e);
    }
  }
  baselineCache.set(file, { exists, mtimeMs, size, out });
  return out;
}

/** 新鲜度阈值：3 个轮询周期，下限 60 秒；pollMs 取 cfg.modbus.pollMs（缺省 5000） */
export function freshnessLimitMs(cfg) {
  const pollMs = Number(cfg && cfg.modbus && cfg.modbus.pollMs) || 5000;
  return Math.max(3 * pollMs, 60 * 1000);
}

/** 归档解析结论按 (目录) 缓存：mtime + size 未变就复用（与 loadBaseline 同款） */
const archiveCache = new Map();

/**
 * 读按天能耗归档 energy-daily.json。
 * @returns {{exists:boolean, file:string, error?:string, days:Object<string,number|null>, months:Object<string,number|null>}}
 *   days/months 的键是 'YYYY-MM-DD' / 'YYYY-MM'，值是 kWh 或 null（该期无运行数据）。
 *   不存在/解析失败 → 空归档（第一年部署的正常状态，节能回落手填基准）。
 */
export function loadArchive(dir) {
  const file = path.join(dir, ARCHIVE_NAME);
  let exists = false, mtimeMs = 0, size = -1;
  try {
    const st = statSync(file);
    exists = true; mtimeMs = st.mtimeMs; size = st.size;
  } catch (e) { /* 不存在 = 还没有归档 */ }
  const hit = archiveCache.get(file);
  if (hit && hit.exists === exists && hit.mtimeMs === mtimeMs && hit.size === size) return hit.out;

  const out = { exists, file, days: {}, months: {} };
  if (exists) {
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const k of Object.keys(raw.days || {})) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(k)) continue;
          const v = raw.days[k];
          out.days[k] = (v === null || v === undefined) ? null : (isNum(Number(v)) ? r2(Number(v)) : null);
        }
        for (const k of Object.keys(raw.months || {})) {
          if (!/^\d{4}-\d{2}$/.test(k)) continue;
          const v = raw.months[k];
          out.months[k] = (v === null || v === undefined) ? null : (isNum(Number(v)) ? r2(Number(v)) : null);
        }
      }
    } catch (e) {
      out.error = String((e && e.message) || e);
    }
  }
  archiveCache.set(file, { exists, mtimeMs, size, out });
  return out;
}

/**
 * 组装 GET /api/v1/energy/summary 的响应体。
 * 顶层保留 todayUse / monthUse / monthlyUse / source / ts 等旧字段（前端与自检都还在读），
 * 新增 view（判定结论 + 原因码）与 baseline（基准来源与内容）。
 *
 * @param {{cfg:object, energy:object|null, baselineState:object|null, dataDir:string, now?:()=>number}} ctx
 */
export function buildEnergySummary({ cfg, energy, baselineState, dataDir, now = Date.now }) {
  const mode = (cfg && cfg.transport && cfg.transport.mode) || 'sim';
  const demo = (baselineState && baselineState.energy) || FALLBACK_ENERGY;
  const raw = (energy && typeof energy.summary === 'function')
    ? energy.summary()
    : {
      todayUse: 0, monthUse: 0, monthlyUse: new Array(12).fill(0),
      day: '', month: '', lastPowerSum: null, lastOkAt: null, hasIntegrated: false,
      accumHours: 0, skips: 0, source: 'none'
    };

  const nowMs = now();
  /* 只有 PLC 通道真的给出过一轮「8 台功率全可信」的读数（lastPowerSum 非空）才算「有实测过」。
     链路 open 但一轮都没读到、或读到了但有电机不可信 —— 后端不累计，这里也不认。
     但「有过」不等于「现在有」：掉线 / 电机坏之后 lastPowerSum 会一直冻着，
     所以还要加新鲜度（最近一次可信功率的时间戳）与「已完成过一轮积分」两条。 */
  const counterMode = raw.accountingMode === 'vfd-counter';
  const rawLive = raw.source === 'plc' && (counterMode ? Number(raw.counterTrusted) > 0 : raw.lastPowerSum != null);
  const lastOkAt = isNum(raw.lastOkAt) ? raw.lastOkAt : null;
  const staleMs = lastOkAt == null ? null : Math.max(0, nowMs - lastOkAt);
  const freshLimitMs = freshnessLimitMs(cfg);
  const fresh = lastOkAt != null && staleMs <= freshLimitMs;
  const integrated = raw.hasIntegrated === true || (isNum(raw.accumHours) && raw.accumHours > 0);
  const live = rawLive && fresh && integrated;
  const lastOkText = lastOkAt == null ? null : new Date(lastOkAt).toISOString();
  const base = loadBaseline(dataDir);
  /* r9d 解耦：mode=sim 是全模拟；sim.plc=true 可在真实链路下单独让 PLC 侧按演示值显示 */
  const sim = mode === 'sim' || (cfg && cfg.sim && cfg.sim.plc === true);

  /* —— 节能基准解析（r8 起：真实模式优先取归档里的去年实测，缺的回落手填）——
   *  归档有去年同日/同月实测 → 用归档（系统自己攒的真值，不用每年手抄）；
   *  归档该期是 null（当天没运行）或没这条 → 回落手填基准；
   *  两个来源都没有 → 该项 null，baseOk 按严格口径判（日/月/年 12 项全齐才算可算）。 */
  const arch = loadArchive(dataDir);
  const nowD = new Date(nowMs);
  const ly = nowD.getFullYear() - 1;
  const lyDayKey = ly + '-' + pad(nowD.getMonth() + 1) + '-' + pad(nowD.getDate());
  const lyMonthKey = ly + '-' + pad(nowD.getMonth() + 1);

  let dayBase = null, daySrc = 'none';
  let monthBase = null, monthSrc = 'none';
  let yearMonths = null, yearArchFilled = 0, yearSrc = 'none';
  if (!sim) {
    const aDay = (lyDayKey in arch.days) ? arch.days[lyDayKey] : undefined;
    if (aDay !== undefined && isNum(aDay)) { dayBase = aDay; daySrc = 'archive'; }
    else if (isNum(base.lastYearToday)) { dayBase = base.lastYearToday; daySrc = 'manual'; }

    const aMonth = (lyMonthKey in arch.months) ? arch.months[lyMonthKey] : undefined;
    if (aMonth !== undefined && isNum(aMonth)) { monthBase = aMonth; monthSrc = 'archive'; }
    else if (isNum(base.lastMonthUse)) { monthBase = base.lastMonthUse; monthSrc = 'manual'; }

    yearMonths = new Array(12).fill(null);
    for (let m = 0; m < 12; m++) {
      const k = ly + '-' + pad(m + 1);
      const av = (k in arch.months) ? arch.months[k] : undefined;
      if (av !== undefined && isNum(av)) { yearMonths[m] = av; yearArchFilled++; }
      else if (base.lastYearMonthly && isNum(base.lastYearMonthly[m])) yearMonths[m] = base.lastYearMonthly[m];
    }
    yearSrc = yearArchFilled === 12 ? 'archive' : (yearArchFilled > 0 ? 'mixed' : 'manual');
  }

  /* —— 今年逐月实测：优先取归档里今年同月的实测（导入的历史月份），缺的月份用去年同月补位（中性，节能记 0）——
   * 这样「年节能」的今年侧有全年数据，而不是只有当月一个点；月节能页「今年实际」也能显示 2026 年 1~10 月。
   * 只补到当前月之前；当月仍取运行时积分；未来月份记 0（无数据）。 */
  let monthFill = null, fillFromArchive = 0, fillNeutral = 0;
  if (!sim) {
    monthFill = new Array(12).fill(0);
    for (let m = 0; m < 12; m++) {
      if (m === nowD.getMonth()) { monthFill[m] = isNum(raw.monthlyUse?.[m]) ? raw.monthlyUse[m] : 0; continue; }
      if (m > nowD.getMonth()) { monthFill[m] = 0; continue; }
      const k = nowD.getFullYear() + '-' + pad(m + 1);
      const av = (k in arch.months) ? arch.months[k] : undefined;
      if (av !== undefined && isNum(av)) { monthFill[m] = av; fillFromArchive++; }
      else if (isNum(yearMonths?.[m])) { monthFill[m] = yearMonths[m]; fillNeutral++; }
      else { monthFill[m] = 0; }
    }
  }

  /* 本月缺失天统计（只数今天之前已完结的天）：归档里 null / 没条目 = 那天没运行，
     当月用电因此偏小 → 节能虚高的风险，明确标出来而不是藏着 */
  const curMonth = monthKeyOf(nowD);
  const elapsed = nowD.getDate() - 1;
  let monthMissing = 0;
  if (!sim) {
    for (let dd = 1; dd <= elapsed; dd++) {
      const k = curMonth + '-' + pad(dd);
      const v = (k in arch.days) ? arch.days[k] : undefined;
      if (v === undefined || v === null) monthMissing++;
    }
  }
  /* 归档本月一条都没有 = 归档功能本月才上（部署前没有历史），缺失统计归零免误导 */
  const archActiveThisMonth = Object.keys(arch.days).some(k => k.startsWith(curMonth));
  if (!archActiveThisMonth) monthMissing = 0;
  const monthCaveat = (!sim && archActiveThisMonth && monthMissing >= 3)
    ? '本月已过 ' + elapsed + ' 天中有 ' + monthMissing + ' 天无运行数据（采集未开机），本月节能值偏小仅供参考'
    : '';

  const energyOk = sim || live;
  const baseOk = sim || (dayBase != null && monthBase != null && yearMonths != null && yearMonths.every(isNum));
  const saveOk = energyOk && baseOk;

  const demoMonths = isMonths(demo.monthlyUse) ? demo.monthlyUse : FALLBACK_ENERGY.monthlyUse;
  const values = sim
    ? { todayUse: r2(demo.todayUse), monthUse: r2(demo.monthUse), monthlyUse: demoMonths.map(r2) }
    : { todayUse: raw.todayUse, monthUse: raw.monthUse, monthlyUse: (monthFill || raw.monthlyUse).map(r2) };

  /* 可信台数与「今年逐月」的取数来源：partial 模式下 lastTrusted 是上一轮可信台数 */
  const trustCount = isNum(raw.lastTrusted) ? raw.lastTrusted : (raw.lastPowerSum != null ? 8 : null);
  const coverageNote = !sim && (fillFromArchive || fillNeutral)
    ? ('今年逐月：' + fillFromArchive + ' 个月取归档实测，' + fillNeutral + ' 个月按去年同月补位（无数据，节能记 0）')
    : '';

  const dToday = isNum(demo.lastYearToday) ? r2(demo.lastYearToday) : null;
  const dLast = isNum(demo.lastMonthUse) ? r2(demo.lastMonthUse) : null;
  const dMonths = isMonths(demo.lastYearMonthly) ? demo.lastYearMonthly.map(r2) : null;

  /* 不可显示的三种缘故分开报，省得现场把「没接线」「掉线了」「刚上电」混成一件事 */
  const energyReason = energyOk ? (sim ? 'demo' : 'live')
    : (!rawLive ? 'no-live' : (fresh ? 'warmup' : 'stale'));
  const reason = {
    energy: energyReason,
    saving: saveOk ? (sim ? 'demo' : 'live') : (energyOk ? 'no-baseline' : energyReason + '-saving')
  };

  /* —— 冷量 / 能效比 ——
   * 交付前的实现是「系统制冷量 = 总功率 × 2.8」「综合能效比 = 总功率×2.8 ÷ 总功率」，
   * 也就是说那个 2.8 是**恒等式**，与设备实际效率无关 —— 现场没有冷量计量表
   * （冷量表 / 水侧流量与温差），制冷量是拿系数反推的，不能当实测发布。
   * 三态：
   *   sim          demo：显示演示估算值（×DEMO_COP），前端 title 明确标注"估算"
   *   serial / tcp none：没有冷量计量 → 前端显示 --，title 写原因
   * 将来接了冷量测点：把 coolOk 置真、直接给实测 cop 即可，前端不用再改。
   */
  const coolOk = sim;
  const cool = {
    ok: coolOk,
    mode: sim ? 'demo' : 'none',
    cop: sim ? DEMO_COP : null,
    reason: sim ? 'demo' : 'no-meter',
    reasonText: sim
      ? '演示模式：系统制冷量按「总功率 × ' + DEMO_COP + '」估算，综合能效比显示假设值 ' +
        DEMO_COP + '（不是实测值）'
      : '未接冷量计量：没有冷量表 / 水侧流量与温差数据，系统制冷量与综合能效比无法实测，显示 --'
  };

  return {
    /* —— 旧字段：前端 fetchEnergy 与 selftest 仍在读，语义不变 —— */
    todayUse: values.todayUse,
    monthUse: values.monthUse,
    monthlyUse: values.monthlyUse,
    day: raw.day,
    month: raw.month,
    lastPowerSum: raw.lastPowerSum,
    lastOkAt,
    skips: isNum(raw.skips) ? raw.skips : 0,
    accumHours: raw.accumHours,
    source: raw.source,
    ts: new Date(nowMs).toISOString(),

    /* —— 判定结论：前端只看这里决定「数字 / --」 —— */
    view: {
      mode,
      sim,
      live: energyOk,        /* 能耗是否可显示 */
      rawLive,               /* PLC 是否真的给出过一轮可信功率（历史事实，排障用） */
      fresh,                 /* 最近一次可信功率是否还在新鲜度窗内 */
      integrated,            /* 是否完成过一轮积分（首轮之前 todayUse 还是 0，不算实测） */
      staleMs,               /* 距最近一次可信功率的时长（毫秒），null = 从未可信过 */
      freshLimitMs,          /* 新鲜度阈值 = max(3 × modbus.pollMs, 60s) */
      lastOkAt,              /* 最近一次可信功率的时间戳（毫秒）：排障用 */
      lastOkText,            /* 同上，ISO 文本：排障用 */
      skips: isNum(raw.skips) ? raw.skips : 0,
      lastTrusted: isNum(raw.lastTrusted) ? raw.lastTrusted : null,  /* 部分累计模式：上一轮可信台数（排障用） */
      trusted: trustCount,     /* 上一轮读到可信功率的台数（partial 模式）；null = 还没跑过 */
      accountingMode: raw.accountingMode || 'power-integral',
      gapEvents: isNum(raw.gapEvents) ? raw.gapEvents : 0,
      gapHours: isNum(raw.gapHours) ? raw.gapHours : 0,
      droppedEstimateKwh: isNum(raw.droppedEstimateKwh) ? raw.droppedEstimateKwh : 0,
      counterTrusted: isNum(raw.counterTrusted) ? raw.counterTrusted : null,
      counterResets: isNum(raw.counterResets) ? raw.counterResets : 0,
      counterJumps: isNum(raw.counterJumps) ? raw.counterJumps : 0,
      motorCount: 8,           /* 点位表的设备数：8 台 */
      yearCoverage: {          /* 今年逐月的取数来源（“年节能”今年侧的口径说明） */
        fromArchive: fillFromArchive,
        neutral: fillNeutral,
        note: coverageNote
      },
      energyOk,
      baseOk,
      saveOk,
      coolOk,                /* 制冷量 / 能效比是否可显示（现在只有演示模式为真） */
      cool,                  /* { ok, mode:'demo'|'none', cop, reason, reasonText } */
      zeroUse: sim,          /* sim：节能侧的「今年实测」按 0 处理 → 显示固定演示常量 */
      reason,
      archive: {                /* 按天归档摘要（r8）：节能基准的自动来源 + 当月缺失警示 */
        exists: arch.exists,
        dayCount: Object.keys(arch.days).length,
        monthCount: Object.keys(arch.months).length,
        monthMissingDays: monthMissing,
        caveat: monthCaveat
      },
      reasonText: {
        energy: REASON_TEXT[reason.energy] || '',
        saving: (REASON_TEXT[reason.saving] || '') +
          (monthCaveat ? '（' + monthCaveat + '）' : '') +
          (coverageNote ? '（' + coverageNote + '）' : '') +
          (trustCount != null && trustCount < 8
            ? '（当前只有 ' + trustCount + '/8 台电机的功率可信，能耗按已读到的台数累计，比全量偏小）'
            : '') +
          (!sim ? '（当月未过完：年节能里「当月 vs 去年同月」这一段会偏大，仅供参考）' : ''),
        base: baseOk ? '' : REASON_TEXT.base,
        cool: cool.reasonText
      }
    },

    /* —— 基准来源：sim 用出厂演示常量；真实模式优先归档实测（archive），缺的回落手填（manual） —— */
    baseline: {
      configured: baseOk,
      demo: sim,
      file: BASELINE_NAME,
      path: base.file,
      error: base.error || null,
      note: sim ? '演示模式：出厂演示常量（baseline.json）' : base.note,
      lastYearToday: sim ? dToday : dayBase,
      lastMonthUse: sim ? dLast : monthBase,
      lastYearMonthly: sim ? dMonths : yearMonths,
      sourceDay: sim ? 'demo' : daySrc,       /* archive=归档实测 / manual=手填 / none=两处都没有 */
      sourceMonth: sim ? 'demo' : monthSrc,
      sourceYear: sim ? 'demo' : yearSrc,
      archiveFile: ARCHIVE_NAME
    }
  };
}

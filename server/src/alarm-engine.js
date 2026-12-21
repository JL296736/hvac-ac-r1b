/* alarm-engine.js — 告警的真实生成（替代基线里那 3 条 2025-01-15 演示数据）
 *
 * 为什么要有这一层：交付前大屏「告警信息」模块和故障报警页读的是 `k.alarms`，
 * 而 `k.alarms` 恒等于 server/baseline.json 里的 3 条演示记录 —— 后端从来不产生告警，
 * 于是那块画面既是"演示数据"，又永远显示 2025 年 1 月的事。现场看起来像坏了一样。
 *
 * 本文件的职责只有一件：**按实测数据和链路状态，判定"现在有哪些异常"**。
 *   - 命中 → 产出一条告警（带稳定 key，同一异常不重复产生）
 *   - 恢复 → 从活动列表移除，写进归档（活动列表里没有"已经好了"的东西）
 *
 * 判定口径与 energy-view.js / runStateOf() 完全一致：
 *   sim            演示：不产生任何告警（没有现场硬件，凭空报异常更假），
 *                  列表沿用 baseline 的演示记录（由 state.buildFull 决定）。
 *   serial / tcp   真实：只按实测值和链路状态判定 —— 读不到就是"读不到"，
 *                  不拿基线的演示温湿度当异常依据（那会报出一堆假温度告警）。
 *
 * 与前端文案的差异（有意为之，别当成 bug）：
 *   故障报警页写着「温度>warnTemp 持续 5 分钟」——那是产品规格。
 *   本引擎的去抖是「连续 3 个评估周期（约 9 秒）」，因为叶子 485 的轮询周期
 *   现场配的是 5 分钟（poll.intervalMs=300000），等 5 分钟才报一条温度告警，
 *   在真实轮询下等于要等 2 个采样点。要按规格就调 DEBOUNCE_TICKS / 加计时器，
 *   常量放在文件顶部，改一个数即可。
 *
 * 只读写 server/data/alarms.json；不碰采集、协议、点位、能耗累计。
 */

import { readFileSync, writeFileSync, existsSync, renameSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const FILE_NAME = 'alarms.json';

/** 连续命中多少个评估周期才认定「真的异常」（≈ 9 秒，评估周期见 index.js 的 3000ms）
 *  ★ 只用于温度以外的规则（湿度 / CO₂ / 电机 / 链路）。温度按"持续时长"判定，
 *    见 warnHoldMs / alarmHoldMs —— 页面写的是「持续 5 分钟 / 10 分钟」，
 *    以前实现却是 3 个 3 秒周期，文案与行为对不上。 */
const DEBOUNCE_TICKS = 3;

/** 活动列表上限：再多也没人看，旧的自然恢复会先出队 */
const MAX_OPEN = 60;

/** 归档上限（只写盘，不进 /api/v1/state；给现场追溯用） */
const ARCHIVE_MAX = 500;

const pad2 = (n) => String(n).padStart(2, '0');
const isNum = (v) => typeof v === 'number' && isFinite(v);
const num = (v, def) => (isNum(Number(v)) ? Number(v) : def);
const fmt1 = (v) => (Math.round(v * 10) / 10).toFixed(1);

/** 某个房间实际生效的阈值：房间覆盖 > 全局 > 出厂默认。
 *  settings.roomLimits = { "站厅A端": { warnTemp: 30, alarm2Temp: 35, ... }, ... }
 *  留空/不写 = 跟随全局；非数字一律忽略，避免脏数据把告警关掉。 */
function limitsOf(st, name) {
  const room = (st && st.roomLimits && st.roomLimits[name]) || {};
  const pick = (k, def) => {
    const srcs = [room, st || {}];
    for (let i = 0; i < srcs.length; i += 1) {
      const v = srcs[i][k];
      if (v === undefined || v === null || v === '') continue;
      if (isFinite(Number(v))) return Number(v);
    }
    return def;
  };
  return {
    warnTemp: pick('warnTemp', 27),
    recoverTemp: pick('recoverTemp', 26),
    alarm2Temp: pick('alarm2Temp', 32),
    humidityMax: pick('humidityMax', 65),
    co2Threshold: pick('co2Threshold', 1000)
  };
}

/** 本地时间戳（告警行的 date / time 是给值班的人看的，必须本地时区） */
function stamp(ms) {
  const d = new Date(ms);
  return {
    date: d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()),
    time: pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds())
  };
}

export class AlarmEngine {
  /**
   * @param {object} o
   * @param {object} o.log       logger
   * @param {string} o.dir       data 目录（alarms.json 落这儿）；null = 不落盘（自检用）
   * @param {Function} o.collect 返回本轮的判定输入，见 index.js 里的注入
   * @param {number} [o.debounceTicks]
   * @param {number} [o.warnHoldMs]  一级预警「持续多久」才算（0 = 退回按周期去抖）
   * @param {number} [o.alarmHoldMs] 二级告警「持续多久」才算
   * @param {Function} [o.now] 取当前时间（自检可注入假时钟）
   */
  constructor(o = {}) {
    this.log = o.log || console;
    this.dir = o.dir || null;
    this.collect = o.collect || (() => null);
    this.debounceTicks = Math.max(1, Number(o.debounceTicks) || DEBOUNCE_TICKS);
    this.warnHoldMs = Math.max(0, Number(o.warnHoldMs) || 0);
    this.alarmHoldMs = Math.max(0, Number(o.alarmHoldMs) || 0);
    /** 温度恢复要「低于恢复温度并持续多久」才算真的恢复（0 = 退回按周期去抖） */
    this.resolveHoldMs = Math.max(0, Number(o.resolveHoldMs) || 0);
    this.now = typeof o.now === 'function' ? o.now : Date.now;

    this.file = this.dir ? path.join(this.dir, FILE_NAME) : null;
    this.seq = 0;
    /** 活动告警（未恢复），按时间倒序 —— 就是下发给前端的 k.alarms */
    this.open = [];
    /** 已恢复的归档：只落盘，不下发 */
    this.archive = [];
    /** key -> { n 连续命中次数, miss 连续未命中次数, since 首次命中的时间戳（按时长判定的规则用） } */
    this.hits = new Map();

    this.timer = null;
    /** 新告警产生时回调（index.js 里广播 WS event） */
    this.onRaise = null;
    /** 告警恢复时回调 */
    this.onResolve = null;

    this._load();
  }

  /* ---------------- 对外 ---------------- */

  /** 下发给前端的活动告警（深拷贝：调用方改不到内部状态） */
  list() {
    return this.open.map((a) => ({ ...a }));
  }

  /** 确认某条告警：只改 status，条目继续留在活动列表里（异常本身还在） */
  ack(id) {
    const a = this.open.find((x) => x.id === Number(id));
    if (!a) return false;
    if (a.status !== 1) {
      a.status = 1;
      this._save();
    }
    return true;
  }

  /** 全部确认，返回确认条数 */
  ackAll() {
    let n = 0;
    this.open.forEach((a) => {
      if (a.status !== 1) { a.status = 1; n++; }
    });
    if (n) this._save();
    return n;
  }

  /** 启动周期评估（周期由调用方给，默认 3s） */
  start(intervalMs = 3000) {
    this.stop();
    this.timer = setInterval(() => {
      try { this.evaluate(); } catch (e) { this.log.warn('[告警] 评估失败：' + e.message); }
    }, Math.max(500, intervalMs));
    /* 立刻评估一次：不等到第一个周期，重启后马上能把现场异常摆出来 */
    try { this.evaluate(); } catch (e) { this.log.warn('[告警] 评估失败：' + e.message); }
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  /** 跑一轮判定（幂等：同一状态跑一百次也只出一条） */
  evaluate() {
    const snap = this.collect();
    if (!snap) return { raised: [], resolved: [] };

    const drafts = this._rulesOf(snap);
    const raised = [];
    const resolved = [];

    /* 1) 命中的：累计次数 / 累计持续时长，够门槛且当前列表里还没有这个 key → 新产生一条
       —— 温度按「持续时长」判定（页面写 5 / 10 分钟），其余仍按周期数去抖 */
    const now = this.now();
    const resolveHoldMs = this.resolveHoldMs;
    drafts.forEach((d, key) => {
      const h = this.hits.get(key) || { n: 0, miss: 0, since: 0, missSince: 0 };
      h.n += 1;
      h.miss = 0;
      h.missSince = 0;
      if (d.holdMs > 0) {
        if (!h.since) h.since = now;
        this.hits.set(key, h);
        if (now - h.since < d.holdMs) return;
      } else {
        this.hits.set(key, h);
        if (h.n < this.debounceTicks) return;
      }
      if (this.open.some((a) => a.key === key)) return;
      const alarm = this._raise(d);
      raised.push(alarm);
    });

    /* 2) 没命中的：连续 miss 够门槛才认定"已经恢复"，避免临界值来回抖。
       温度类额外做回差：还没降到「恢复温度」以下就不算恢复（否则 27.1→26.9 反复进出）。 */
    const gone = [];
    this.hits.forEach((h, key) => {
      if (drafts.has(key)) return;
      h.n = 0;
      h.since = 0;
      /* 温度：低于恢复温度后还要「持续」resolveHoldMs 才算恢复（页面写的是持续 5 分钟）；
         其它规则仍按周期数去抖。 */
      if (resolveHoldMs > 0 && /^zone:.+:temp[12]$/.test(key)) {
        if (!h.missSince) h.missSince = now;
        if (now - h.missSince < resolveHoldMs) return;
      } else {
        h.miss += 1;
        if (h.miss < this.debounceTicks) return;
      }
      if (!this._mayResolve(key, snap)) { h.miss = 0; h.missSince = 0; return; }
      gone.push(key);
    });
    gone.forEach((key) => {
      this.hits.delete(key);
      const i = this.open.findIndex((a) => a.key === key);
      if (i >= 0) resolved.push(this._resolve(i));
    });

    return { raised, resolved };
  }

  /**
   * 温度类告警的回差：没降到「恢复温度」以下就不算恢复。
   * 阈值 27℃ 告警、26℃ 恢复，中间 1℃ 是死区 —— 否则 27.1/26.9 来回跳，
   * 告警列表会一直闪。其它规则没有这个概念，直接允许恢复。
   */
  _mayResolve(key, snap) {
    const m = /^zone:(.+):temp([12])$/.exec(String(key || ''));
    if (!m) return true;
    const zones = Array.isArray(snap && snap.zones) ? snap.zones : [];
    const z = zones.find((x) => x && x.name === m[1]);
    if (!z || !isNum(z.temp)) return true;
    const lim = limitsOf((snap && snap.settings) || {}, m[1]);
    return m[2] === '1' ? z.temp <= lim.recoverTemp : z.temp <= lim.alarm2Temp;
  }

  /* ---------------- 判定规则 ---------------- */

  /**
   * 把一份快照变成"现在应该存在哪些告警"（key → 草稿）。
   * @param {object} s {mode, modbusEnabled, modbusConnected, modbusLastError, fans, zones, settings}
   * @returns {Map<string, object>}
   */
  _rulesOf(s) {
    const out = new Map();
    const add = (key, level, val, desc, ctrl, holdMs) => {
      if (!out.has(key)) out.set(key, { key, level, val, desc, ctrl, holdMs: Math.max(0, Number(holdMs) || 0) });
    };

    /* 演示模式：不产生告警。演示画面里凭空报"8 台电机无反馈"比演示数据更误导。 */
    if (String(s.mode || '') === 'sim') return out;

    /* —— 1. PLC 链路 —— */
    if (!s.modbusEnabled) {
      add('plc:disabled', '一级预警', '未接入',
        'PLC 通道未启用（modbus.enabled=false）：电机运行状态与能耗无法判定',
        '仅监测温湿度');
    } else if (!s.modbusConnected) {
      const err = String(s.modbusLastError || '');
      add('plc:offline', '一级预警', '通讯中断',
        'PLC 通讯中断，画面数据已停止更新' + (err ? '（' + err.slice(0, 40) + '）' : ''),
        '保持当前状态');
    }

    /* —— 2. 电机 —— */
    const fans = Array.isArray(s.fans) ? s.fans : [];
    fans.forEach((f) => {
      if (f.state !== 'fault') return;
      add('fan:' + f.id + ':fault', '二级告警', '故障',
        (f.name || f.id) + '（' + f.id + '）故障反馈为 1',
        '联锁停机待检修');
    });
    const unk = fans.filter((f) => f.state === 'unknown');
    if (unk.length) {
      /* 全读不到 = 一条聚合告警（8 条"无反馈"没有任何额外信息量）；部分读不到 = 点名 */
      if (unk.length === fans.length && fans.length) {
        add('fan:all-unknown', '一级预警', '全部无反馈',
          fans.length + ' 台电机运行反馈全部读不到（PLC 反馈不可信，不显示运行状态）',
          '不显示运行状态');
      } else {
        add('fan:some-unknown', '一级预警', unk.length + ' 台无反馈',
          '电机运行反馈读不到：' + unk.map((f) => f.id).join('、'),
          '不显示运行状态');
      }
    }

    /* —— 2b. 疑点：反馈说在运行、功率却持续为 0 ——
       变频运行反馈来自 VFD 的硬触点（PLC 的 DI），功率来自 PLC 轮询 VFD 的 485。
       触点动作了、485 没通，就成了「运行中 + 0.00 kW + 累计电量 0」：画面自洽性被破坏，
       值班看到"运行"会以为正常，实际上这台的数据是假的。连续 N 轮（默认 12 轮≈1 分钟）才报。 */
    (Array.isArray(s.motorSuspects) ? s.motorSuspects : []).forEach((m) => {
      if (!m || m.dev == null) return;
      add('fan:' + m.dev + ':nopower', '一级预警', '运行但功率为 0',
        (m.tag || ('设备' + m.dev)) + ' 变频运行反馈为 1，但输出功率连续 ' + m.rounds +
          ' 轮为 0：VFD 的实时数据可能没进 PLC（查 485 站号 / 波特率 / 校验位 / A-B 线序）',
        '核对 VFD 485 通讯');
    });

    /* —— 3. 房间（只认真实测值：temp/humidity/co2 为 null 一律不判） —— */
    const st = s.settings || {};
    (Array.isArray(s.zones) ? s.zones : []).forEach((z) => {
      const name = z && z.name;
      if (!name) return;
      /* 阈值优先级：本房间覆盖（settings.roomLimits[房间名]）> 全局（settings.*）> 出厂默认。
         现场不同区域用同一套阈值必然误报：核心设备用房和通道出入口不该一个标准。 */
      const lim = limitsOf(st, name);
      if (isNum(z.temp)) {
        if (z.temp > lim.alarm2Temp) {
          add('zone:' + name + ':temp2', '二级告警', fmt1(z.temp) + '℃',
            name + ' 温度超二级告警（>' + lim.alarm2Temp + '℃）', '强制满频运行', this.alarmHoldMs);
        } else if (z.temp > lim.warnTemp) {
          add('zone:' + name + ':temp1', '一级预警', fmt1(z.temp) + '℃',
            name + ' 温度超一级预警（>' + lim.warnTemp + '℃）', '风机升频调节', this.warnHoldMs);
        }
      }
      if (isNum(z.humidity) && z.humidity > lim.humidityMax) {
        add('zone:' + name + ':hum', '一级预警', fmt1(z.humidity) + '%RH',
          name + ' 湿度超限（>' + lim.humidityMax + '%RH）', '加大除湿');
      }
      if (isNum(z.co2) && z.co2 > lim.co2Threshold) {
        add('zone:' + name + ':co2', '一级预警', String(Math.round(z.co2)) + 'ppm',
          name + ' CO₂ 超限（>' + lim.co2Threshold + 'ppm）', '提高新风量');
      }
    });

    /* 传感器故障（485 这一路没读到）：**任一测点缺失**就算（以前要求温湿度都缺，
       探头只坏一半时页面显示 -- 却不报警）。聚合：8 个房间同时读不到是同一件事
       （总线 / 电源 / 接线），逐房间报会一次刷 8 条，把真正的异常淹掉。
       启动初期一帧数据都没有时不报（hasData=false）——那不是探头坏，是还没开始采。 */
    const noSensor = s.hasData === false ? [] : (Array.isArray(s.zones) ? s.zones : [])
      .filter((z) => z && z.name && z.fault)
      .map((z) => z.name);
    if (noSensor.length) {
      add('zone:sensor', '一级预警',
        noSensor.length === 1 ? '传感器故障' : noSensor.length + ' 个房间',
        noSensor.length === 1
          ? noSensor[0] + ' 温湿度传感器数据缺失（485 未读到温度或湿度）'
          : noSensor.length + ' 个房间温湿度传感器数据缺失（485 未读到温度或湿度）：' + noSensor.join('、'),
        '检查传感器与接线');
    }

    return out;
  }

  /* ---------------- 内部：产生 / 恢复 / 落盘 ---------------- */

  _raise(d) {
    const now = Date.now();
    const t = stamp(now);
    const alarm = {
      id: ++this.seq,
      date: t.date,
      time: t.time,
      level: d.level,
      val: d.val,
      desc: d.desc,
      ctrl: d.ctrl,
      status: 0,
      key: d.key,
      ts: now
    };
    this.open.unshift(alarm);
    if (this.open.length > MAX_OPEN) this.open.length = MAX_OPEN;
    this._save();
    if (this.log && this.log.warn) this.log.warn('[告警] ' + alarm.level + '：' + alarm.desc);
    if (typeof this.onRaise === 'function') {
      try { this.onRaise({ ...alarm }); } catch (e) { /* 广播失败不影响判定 */ }
    }
    return alarm;
  }

  _resolve(i) {
    const [a] = this.open.splice(i, 1);
    this.archive.unshift({ ...a, resolvedAt: new Date().toISOString() });
    if (this.archive.length > ARCHIVE_MAX) this.archive.length = ARCHIVE_MAX;
    this._save();
    if (this.log && this.log.info) this.log.info('[告警] 恢复：' + a.desc);
    if (typeof this.onResolve === 'function') {
      try { this.onResolve({ ...a }); } catch (e) { /* 同上 */ }
    }
    return a;
  }

  _load() {
    if (!this.file || !existsSync(this.file)) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'));
      if (!raw || typeof raw !== 'object') return;
      this.seq = isNum(raw.seq) ? raw.seq : 0;
      this.open = Array.isArray(raw.open) ? raw.open.filter((a) => a && a.id != null && a.key) : [];
      this.archive = Array.isArray(raw.archive) ? raw.archive.slice(0, ARCHIVE_MAX) : [];
      /* 序号兜底：文件里 seq 被手改小了会导致新告警 id 撞已有条目（前端按 id 去重会丢新告警） */
      this.open.concat(this.archive).forEach((a) => {
        if (isNum(a.id) && a.id > this.seq) this.seq = a.id;
      });
    } catch (e) {
      /* 文件坏了就当没有：告警不是关键数据，不必让整个服务起不来 */
      if (this.log && this.log.warn) this.log.warn('[告警] ' + FILE_NAME + ' 解析失败，按空列表启动：' + e.message);
    }
  }

  _save() {
    if (!this.file) return;
    try {
      if (this.dir && !existsSync(this.dir)) mkdirSync(this.dir, { recursive: true });
      const json = JSON.stringify({ seq: this.seq, open: this.open, archive: this.archive }, null, 1);
      /* tmp + rename：断电不会留下半截 JSON（同 client-state.json 的做法） */
      const tmp = this.file + '.tmp';
      writeFileSync(tmp, json, 'utf8');
      renameSync(tmp, this.file);
    } catch (e) {
      if (this.log && this.log.warn) this.log.warn('[告警] 落盘失败：' + e.message);
    }
  }
}

export default AlarmEngine;

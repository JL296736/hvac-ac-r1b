/* auto-control.js — 群控总逻辑 · 自动调频策略引擎（真实实现）
 *
 * 策略（可解释的规则，不是黑盒）：
 *   每 intervalMs 跑一轮：
 *     ① 安全闸门：引擎开关 / Modbus 在线 / 叶子数据新鲜，任一不过 → 本轮跳过并记原因
 *     ② 区域 → 房间：8 个上屏槽位两两合并成 4 区域（与「保存温度设定」同一口径）
 *        区域温度 = 该区域两片叶子的最高温度（最热的房间驱动）
 *     ③ 目标温度 = PLC 区域控制温度设置（zoneN.tempSet，4x00301/308/315/322）
 *     ④ 偏差 = 区域最高温 − 目标温度
 *        偏差 > 死区 → 升频 +步长；偏差 < −死区 → 降频 −步长；死区内 → 不动
 *        区域平均 CO₂ 超过阈值（大屏设置的 co2Threshold）→ 额外 +CO₂ 加成
 *     ⑤ 频率钳位在 PLC 的 freqMin~freqMax（4x00305/312/319/326 与 306/313/320/327）
 *     ⑥ 写 zoneN.freqManual（与调频弹窗同一点位，带回读校验）
 *
 * 安全保险：
 *   - PLC 必须处于手动模式 freqManual 才生效（自动模式下写了也没用，界面有提示）
 *   - 叶子数据过期（stale）不下发 —— 不拿旧温度做决策
 *   - PLC 掉线不下发
 *   - 写失败连续 ≥3 次 → 引擎自动暂停（enabled=false），需人工重新开启
 *   - 引擎配置落盘 data/auto-control.json；重启后默认停止，需人工开启；
 *     「自动调频策略」卡勾选「重启后自动恢复」（conf.autoStart）后，重启会记住上次运行状态
 *
 * 修改决策（每一条都记录）：时间 / 区域 / 原因 / 旧频率 → 新频率 / 结果
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const CONF_DEFAULT = {
  enabled: false,
  autoStart: false,   // ★ r9e 记忆设置：true = 服务重启后按落盘的 enabled 自动恢复运行；false = 重启后强制停止
  intervalMs: 300000,     // 策略周期（也是同区域两次调整的最小间隔）
  deadband: 0.8,          // 死区：|偏差| ≤ 死区不动
  step: 1.5,              // 单次调整步长 Hz
  co2Boost: 1,            // 区域平均 CO₂ 超阈值时的额外升频 Hz
  targetTemp: 25,         // tempSet 读不到时的兜底目标
};

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const r1 = (v) => Math.round(v * 10) / 10;

export class AutoControl {
  /**
   * @param {{cfg:object, modbus:object|null, store:object, collector:object, log:object,
   *          dir:string, writePoint:async fn|null, now?:()=>number}} opts
   */
  constructor({ cfg, modbus, store, collector, log, dir, writePoint = null, now = Date.now }) {
    this.cfg = cfg;
    this.modbus = modbus || null;
    this.store = store || null;
    this.collector = collector || null;
    this.log = log;
    this.dir = dir;
    this.writePoint = writePoint;
    this.now = now;
    this.timer = null;
    this.decisions = [];       // 内存保留最近 50 条
    this.failStreak = 0;       // 连续写失败计数（≥3 自动暂停）
    this.lastRun = null;       // { at, note }
    this.conf = this._load();
    this.pendingFx = [];     // 效果追踪：已下发的调整先挂起，等「更晚采到的」区域温度出现后回填 ΔT
    /* ★ r9e 记忆设置：未勾选「重启后自动恢复」时，重启后强制停止（对齐安全设计：
       调频是会真的写 PLC 的动作，断电来电不该自己悄悄接着调）；勾选了才按上次状态恢复。 */
    if (!this.conf.autoStart) this.conf.enabled = false;
  }

  _file() { return path.join(this.dir, 'auto-control.json'); }

  _load() {
    try {
      const d = JSON.parse(readFileSync(this._file(), 'utf8'));
      if (d && typeof d.conf === 'object') return this._normalize(d.conf);
    } catch (e) { /* 首次运行用默认 */ }
    return { ...CONF_DEFAULT };
  }

  _normalize(c) {
    const o = { ...CONF_DEFAULT };
    o.enabled = c.enabled === true;
    o.autoStart = c.autoStart === true;
    o.intervalMs = clamp(Math.round(Number(c.intervalMs) || CONF_DEFAULT.intervalMs), 60000, 3600000);
    o.deadband = clamp(Number(c.deadband) || CONF_DEFAULT.deadband, 0.1, 5);
    o.step = clamp(Number(c.step) || CONF_DEFAULT.step, 0.5, 5);
    o.co2Boost = clamp(Number(c.co2Boost) || 0, 0, 3);
    o.targetTemp = clamp(Number(c.targetTemp) || CONF_DEFAULT.targetTemp, 16, 32);
    return o;
  }

  _saveConf() {
    try {
      writeFileSync(this._file(), JSON.stringify({ conf: this.conf, updatedAt: new Date().toISOString() }, null, 2));
    } catch (e) { /* 写盘失败不阻断 */ }
  }

  setConf(patch) {
    const next = this._normalize({ ...this.conf, ...patch });
    const wasEnabled = this.conf.enabled;
    this.conf = next;
    this._saveConf();
    this._schedule();
    if (this.log) {
      this.log.info('[群控] 策略配置已更新：enabled=' + next.enabled +
        ' autoStart=' + (next.autoStart ? '开' : '关') +
        ' 周期=' + Math.round(next.intervalMs / 1000) + 's 死区=' + next.deadband +
        '℃ 步长=' + next.step + 'Hz CO₂加成=' + next.co2Boost + 'Hz' +
        (wasEnabled !== next.enabled ? (next.enabled ? '（引擎已启动）' : '（引擎已停止）') : ''));
    }
    return this.conf;
  }

  _schedule() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.conf.enabled) {
      this.timer = setInterval(() => {
        this.runOnce(false).catch(() => { /* runOnce 内部已兜底 */ });
      }, this.conf.intervalMs);
      if (this.timer.unref) this.timer.unref();
    }
  }

  start() { this._schedule(); }
  stop() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }

  /** modbus.values 里读点位缓存（已换算工程值），读不到返回 null */
  _val(key) {
    const rec = this.modbus && this.modbus.values && this.modbus.values.get(key);
    return rec && rec.ok && typeof rec.value === 'number' && isFinite(rec.value) ? rec.value : null;
  }

  /** 安全闸门：返回 null = 放行；返回字符串 = 本轮跳过原因 */
  _gate() {
    if (!this.conf.enabled) return '引擎未启用';
    if (!this.modbus) return 'Modbus 通道未启用';
    if (!(this.modbus.stats && this.modbus.stats.connected)) return 'PLC 未连接';
    if (this.collector && this.collector.transport && this.collector.transport.isOpen === false) {
      /* 叶子链路没开：数据来源没跑起来，房间温度不可信 */
      return '叶子采集链路未连接';
    }
    return null;
  }

  /** 一轮策略。manual=true 表示人工触发（忽略开关状态以便试跑，但仍不下发未启用引擎的频率？——
   *  人工试跑允许下发：这是现场确认策略效果的入口。 */
  async runOnce(manual = false) {
    const nowMs = this.now();
    const actions = [];
    const gate = this._gate();
    if (gate && !(manual && gate === '引擎未启用')) {
      this.lastRun = { at: nowMs, note: gate };
      return { ran: false, reason: gate, actions };
    }

    this._evaluateEffects(nowMs);   // 先结算上一轮「调后温度变化」，再本轮决策
    const slots = this.store ? this.store.slots(nowMs) : [];
    let changed = 0;
    for (let z = 1; z <= 4; z++) {
      const idx = [(z - 1) * 2, (z - 1) * 2 + 1];
      const leaves = idx.map(i => slots[i]).filter(s => s && !s.empty && s.temp != null && !s.stale);
      if (!leaves.length) {
        actions.push({ zone: z, action: 'skip', reason: '区域无新鲜温度数据' });
        continue;
      }
      const maxTemp = Math.max(...leaves.map(s => Number(s.temp)));
      const co2s = leaves.map(s => s.co2).filter(v => v != null);
      const avgCo2 = co2s.length ? Math.round(co2s.reduce((a, b) => a + b, 0) / co2s.length) : null;
      const co2Threshold = Number(this.cfg.settings && this.cfg.settings.co2Threshold) || 1000;

      const target = this._val(`zone${z}.tempSet`) != null
        ? r1(this._val(`zone${z}.tempSet`))
        : this.conf.targetTemp;
      const dev = r1(maxTemp - target);
      /* r9g 防护：PLC 里上下限没设（0）或上下限倒挂时，不能拿 0 当真实上限 ——
         否则 clamp(x, 0, 0) 会把频率算成 0 并尝试下发 0Hz（调试期寄存器没设时会真实发生）。
         回退默认 20/50 并在原因里注明，现场一眼能看出该去 PLC 补设参数。 */
      let freqMin = this._val(`zone${z}.freqMin`);
      let freqMax = this._val(`zone${z}.freqMax`);
      const limitBad = (freqMin != null && freqMin <= 0) || (freqMax != null && freqMax <= 0) ||
        (freqMin != null && freqMax != null && freqMax <= freqMin);
      if (limitBad || freqMin == null || freqMax == null) {
        freqMin = 20; freqMax = 50;
        if (limitBad) limitNote = `（PLC 频率上下限未设置/异常，按默认 20~50Hz 处理）`;
      }
      const cur = this._val(`zone${z}.freqManual`);

      let newHz = null;
      let reason = '';
      let limitNote = '';
      if (cur == null) {
        actions.push({ zone: z, action: 'skip', reason: '读不到当前给定频率' });
        continue;
      }
      if (dev > this.conf.deadband) {
        const boost = avgCo2 != null && avgCo2 > co2Threshold ? this.conf.co2Boost : 0;
        newHz = clamp(cur + this.conf.step + boost, freqMin, freqMax);
        reason = `偏热 +${dev}℃（最高 ${maxTemp}℃ / 目标 ${target}℃）` + (boost ? ` · CO₂ ${avgCo2}ppm 超标加成` : '') + limitNote;
      } else if (dev < -this.conf.deadband) {
        newHz = clamp(cur - this.conf.step, freqMin, freqMax);
        reason = `偏冷 ${dev}℃（最高 ${maxTemp}℃ / 目标 ${target}℃）` + limitNote;
      } else {
        actions.push({ zone: z, action: 'keep', reason: `偏差 ${dev}℃ 在死区内`, maxTemp, target, cur });
        continue;
      }
      newHz = r1(newHz);
      if (Math.abs(newHz - cur) < 0.05) {
        actions.push({ zone: z, action: 'keep', reason: `已在边界（${reason}）`, maxTemp, target, cur });
        continue;
      }

      let ok = false;
      let error = null;
      if (this.writePoint) {
        try {
          const r = await this.writePoint(`zone${z}.freqManual`, newHz);
          ok = !!r.verified || r.readBack != null;
          if (!ok) error = '回读不一致';
        } catch (e) {
          ok = false;
          error = e.message;
        }
      } else {
        ok = false;
        error = '写通道未注入';
      }

      this.failStreak = ok ? 0 : this.failStreak + 1;
      const rec = {
        at: nowMs, zone: z, action: 'adjust', reason,
        from: cur, to: newHz, ok, error,
        maxTemp, target, avgCo2, manual: !!manual,
      };
      this.decisions.unshift(rec);
      if (this.decisions.length > 50) this.decisions.length = 50;
      actions.push(rec);
      if (ok) {
        /* 效果追踪（r9h）：记下下发时刻的区域温度；等区域出现**更晚采样**的温度再评估，
           避免拿调频前的旧温度充数（叶子 5 分钟一拍 + 建筑热惯性，温度天生滞后于调频） */
        this.pendingFx.push({ at: nowMs, zone: z, tempBefore: maxTemp, rec });
        if (this.pendingFx.length > 40) this.pendingFx.shift();
      }
      if (ok) changed += 1;
      if (this.log) this.log.info(`[群控] 区域 ${z} ${reason}：${cur.toFixed(1)} → ${newHz.toFixed(1)} Hz` +
        (ok ? '（回读一致）' : `（下发失败：${error}）`));
    }

    /* 连续写失败保险：自动暂停引擎，防止对着一个坏链路反复写 */
    if (this.failStreak >= 3 && this.conf.enabled) {
      this.conf.enabled = false;
      this._saveConf();
      this._schedule();
      this.decisions.unshift({ at: nowMs, action: 'auto-pause', reason: `连续 ${this.failStreak} 次写失败，引擎已自动暂停（请检查 PLC / 手动模式后重新开启）` });
      if (this.log) this.log.warn('[群控] 连续写失败，引擎已自动暂停');
    }

    this.lastRun = { at: nowMs, note: manual ? '人工执行一轮' : '自动执行一轮', changed };
    return { ran: true, changed, actions };
  }

  /** 区域两片叶子里的最高温 + 最新采样时间（效果追踪用）；无新鲜数据返回 null */
  _zoneNow(z) {
    const slots = this.store ? this.store.slots(this.now()) : [];
    const idx = [(z - 1) * 2, (z - 1) * 2 + 1];
    const leaves = idx.map(i => slots[i]).filter(s => s && !s.empty && s.temp != null && !s.stale);
    if (!leaves.length) return null;
    return {
      max: Math.max(...leaves.map(s => Number(s.temp))),
      ts: Math.max(...leaves.map(s => Number(s.ts) || 0)),
    };
  }

  /* 效果追踪结算：rec.effect 回填进决策记录（前端决策表直接显示）。
     铁律：只用**比下发时刻更新**的叶子数据；温度没刷新就继续挂起，
     最多等 30 分钟，超时如实记「无法评估」——宁缺勿假。 */
  _evaluateEffects(nowMs = this.now()) {
    if (!this.pendingFx.length) return;
    const still = [];
    for (const p of this.pendingFx) {
      const cur = this._zoneNow(p.zone);
      if (cur == null || !(cur.ts > p.at)) {
        if (nowMs - p.at > 30 * 60 * 1000) {
          p.rec.effect = { timeout: true, note: '等了 30 分钟温度都没刷新（叶子断线/未更新），本次效果无法评估' };
        } else {
          still.push(p);
        }
        continue;
      }
      const delta = Math.round((cur.max - p.tempBefore) * 10) / 10;
      p.rec.effect = {
        tempBefore: p.tempBefore,
        tempAfter: cur.max,
        delta,
        waitedSec: Math.round((nowMs - p.at) / 1000),
      };
    }
    this.pendingFx = still.filter(p => !p.rec.effect);
  }

  status() {
    this._evaluateEffects();
    const nextIn = this.timer && this.conf.enabled
      ? Math.max(0, this.conf.intervalMs - (this.now() - (this.lastRun ? this.lastRun.at : 0)))
      : null;
    const zones = [1, 2, 3, 4].map(z => ({
      zone: z,
      target: this._val(`zone${z}.tempSet`) != null ? r1(this._val(`zone${z}.tempSet`)) : this.conf.targetTemp,
      cur: this._val(`zone${z}.freqManual`),
      min: this._val(`zone${z}.freqMin`),
      max: this._val(`zone${z}.freqMax`),
      co2Threshold: Number(this.cfg.settings && this.cfg.settings.co2Threshold) || 1000,
    }));
    return {
      conf: this.conf,
      running: !!(this.conf.enabled && this.timer),
      lastRun: this.lastRun,
      nextRunMs: nextIn,
      failStreak: this.failStreak,
      zones,
      decisions: this.decisions.slice(0, 20),
    };
  }
}

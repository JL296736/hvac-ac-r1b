/* ctl.js — 调试台的模式开关：自动轮询 ⇄ 手动轮询
 *
 * 直接照搬成熟项目的做法，因为这个开关有个很坑的失效模式：
 * **忘了切回来，现场就永远不再采集**，而大屏上只是数字越来越旧 —— 不会报错、
 * 不会报警，等人发现往往已经过去半天。所以这里带三道兜底：
 *
 *   1. 不落盘：模式只存在内存里，进程一重启必然回到 auto。
 *   2. 空闲超时：手动模式下超过 idleMs 没有任何操作，自动切回 auto。
 *   3. 页面关闭：调试页卸载时主动通知后端恢复（调试页自己发，这里只负责收）。
 *
 * 另外记一份变更历史：谁在什么时候把采集停了、停了多久，事后能查。
 */

import { Trace } from './trace.js';

export const MODE_AUTO = 'auto';
export const MODE_MANUAL = 'manual';

/** 空闲检查粒度 */
const TICK_MS = 5000;

/** 毫秒 → "10 分钟" / "30 秒"，避免短时长被四舍五入成 "0 分钟" */
export function fmtDur(ms) {
  const sec = Math.round(ms / 1000);
  if (sec < 60) return sec + ' 秒';
  return Math.round(sec / 60) + ' 分钟';
}

export class DebugCtl {
  constructor({ collector, log, idleMs = 600000, traceMax = 1000 }) {
    this.collector = collector;
    this.log = log;
    /** 'auto' | 'manual' */
    this.mode = MODE_AUTO;
    /** ★ 监听模式（被动收）：true = 所有渠道不发请求，设备主动上传的数据实时进轨迹。
        与 auto/manual 正交 —— 开着监听时采集轮被跳过，关掉即恢复。 */
    this.listening = false;
    this.idleMs = Number(idleMs) > 0 ? Number(idleMs) : 600000;
    this.lastTouchAt = 0;
    this.manualSince = 0;
    /** 变更历史（最近 20 条，新的在前） */
    this.history = [];
    /** 调试台自己的计数，和采集统计分开算 */
    this.stats = { rawSends: 0, reads: 0 };
    this.trace = new Trace(traceMax);

    this.timer = setInterval(() => this.checkIdle(), TICK_MS);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  /** 手动模式还剩多少 ms 自动恢复；auto 模式为 null */
  get idleLeftMs() {
    if (this.mode !== MODE_MANUAL) return null;
    return Math.max(0, this.idleMs - (Date.now() - this.lastTouchAt));
  }

  /** 每次手动操作都调一下，把空闲计时重置，否则读到一半就被踢回自动了 */
  touch() {
    if (this.mode === MODE_MANUAL) this.lastTouchAt = Date.now();
  }

  /** 监听模式开关（被动收设备主动上传的数据，不发任何请求） */
  setListen(on) {
    on = !!on;
    if (this.listening !== on) {
      this.listening = on;
      try { this.collector.setListen(on); } catch (e) {
        this.log.warn('[监听] 开关下发失败：' + e.message);
      }
      this.log.info(on
        ? '[监听] 调试台开启被动监听（不发请求，只收设备主动上传的数据）'
        : '[监听] 调试台关闭被动监听');
    }
    return this.status();
  }

  /**
   * @param {'auto'|'manual'} mode
   * @param {{by?:string, reason?:string}} [opts]
   */
  setMode(mode, { by = 'unknown', reason = '' } = {}) {
    if (mode !== MODE_AUTO && mode !== MODE_MANUAL) throw new Error('未知模式 ' + mode + '（只支持 auto / manual）');
    if (this.mode === mode) {
      /* 已经是这个模式：只刷新计时，不记历史（否则前端轮询会把历史刷满） */
      if (mode === MODE_MANUAL) this.lastTouchAt = Date.now();
      return this.status();
    }

    const now = Date.now();
    const prev = this.mode;
    this.mode = mode;
    this.collector.paused = mode === MODE_MANUAL;

    if (mode === MODE_MANUAL) {
      this.manualSince = now;
      this.lastTouchAt = now;
    } else {
      this.manualSince = 0;
    }

    this.history.unshift({ at: new Date(now).toISOString(), from: prev, to: mode, by, reason });
    if (this.history.length > 20) this.history.length = 20;

    if (mode === MODE_MANUAL) {
      this.log.warn('[调试] 已切到手动轮询：自动采集已暂停，' + fmtDur(this.idleMs) + '无操作会自动恢复（' + by + '）');
    } else {
      const dur = this.manualSince ? Math.round((now - this.manualSince) / 1000) : 0;
      this.log.info('[调试] 已恢复自动轮询' + (dur ? '（手动模式持续 ' + dur + 's）' : '') + (reason ? '：' + reason : '') + '（' + by + '）');
    }
    return this.status();
  }

  checkIdle() {
    if (this.mode !== MODE_MANUAL) return;
    if (Date.now() - this.lastTouchAt < this.idleMs) return;
    this.setMode(MODE_AUTO, { by: 'system', reason: '手动模式空闲超过 ' + fmtDur(this.idleMs) + '，自动恢复采集' });
  }

  status() {
    const left = this.idleLeftMs;
    return {
      mode: this.mode,
      manual: this.mode === MODE_MANUAL,
      listen: this.listening,
      /* collector 实际是否暂停 —— 万一两边不一致，界面上一眼能看出来 */
      paused: !!this.collector.paused,
      busy: !!this.collector.busy,
      idleMs: this.idleMs,
      idleLeftSec: left === null ? null : Math.round(left / 1000),
      manualSinceSec: this.manualSince ? Math.round((Date.now() - this.manualSince) / 1000) : null,
      lastTouchAt: this.lastTouchAt ? new Date(this.lastTouchAt).toISOString() : null,
      rawSends: this.stats.rawSends,
      reads: this.stats.reads,
      history: this.history.slice(0, 8)
    };
  }

  dispose() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

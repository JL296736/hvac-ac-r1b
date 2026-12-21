/* channels.js — 多渠道叶子采集的编排层（ChannelHub）
 *
 * 为什么需要它：老架构只有一条叶子通道（transport.mode 三选一，一个 Collector）。
 * 现场可能有多路来源 —— 两台 TCP 串口服务器各挂几片叶子、或一条 TCP + 一条本地 485。
 * 本层把 cfg.channels 里的每一条启用的渠道各建一个 Collector（各自独立的传输/主站/调度循环），
 * 数据全部写进同一个 LeafStore，渠道之间靠 sidBase（N×1000）隔离。
 *
 * 对外接口与单个 Collector 完全兼容（index.js / api.js / DebugCtl / Linkage 不用改调用方式）：
 *   start / stop / reopen / status / paused / busy / transport / master /
 *   readNodeTableOnce / readLeafTableOnce / readLeafDataOnce / readOnce / sendRaw
 * 差异点：
 *   - paused 是"全体渠道"的开关（调试台切手动 = 所有渠道都停自动轮询）
 *   - busy 是"任一渠道在收发"
 *   - transport 取"第一条已打开的渠道"（联动上报的 getLinkUp 语义：任一渠道通就算通）
 *   - 调试台的单步操作（readOnce / sendRaw…）只作用于主渠道（第 1 条），多渠道排障
 *     用 /api/v1/health 的 channels 段看每条渠道自己的链路状态
 *
 * 兼容：cfg.channels 缺省 / 空数组 / 全部 disabled → 只建一个无渠道标记的 Collector，
 * 行为与老版本逐字节一致（sid 不偏移、日志不带渠道名、拓扑整体替换）。
 */

import { EventEmitter } from 'node:events';
import { Collector } from './collector.js';

const MODES = ['serial', 'tcp', 'sim'];

/** 渠道配置 → 该渠道自己的 cfg（继承全局 poll/leaves/store/simulate，覆盖各自的连接参数） */
function channelCfg(cfg, def) {
  return {
    ...cfg,
    transport: {
      ...cfg.transport,
      mode: MODES.indexOf(def.mode) >= 0 ? def.mode : 'sim',
      tcp: { ...(cfg.transport && cfg.transport.tcp), ...(def.tcp || {}) }
    },
    serial: { ...cfg.serial, ...(def.serial || {}) }
  };
}

export class ChannelHub extends EventEmitter {
  constructor({ cfg, log, store }) {
    super();
    this.cfg = cfg;
    this.log = log;
    this.store = store;

    const raw = Array.isArray(cfg.channels) ? cfg.channels.filter(c => c && typeof c === 'object') : [];
    const enabled = raw.filter(c => c.enabled !== false);
    this.multi = enabled.length > 0;

    /* 重复目标保护：两条渠道指向同一个串口号 / 同一个 TCP 目标，
       串口会因 lock:true 永远打不开第二条，TCP 会两条抢一个网关 —— 都不是现场想要的。
       sim 不参与：每条 sim 渠道各自内置一个独立虚拟从站，多路 sim 是合法的（测试/演示用）。 */
    if (this.multi) {
      const seen = new Set();
      enabled.forEach((c, i) => {
        if (c.mode === 'sim') return;
        const key = c.mode === 'tcp'
          ? 'tcp:' + (c.tcp && c.tcp.host) + ':' + ((c.tcp && c.tcp.port) || (cfg.transport && cfg.transport.tcp && cfg.transport.tcp.port) || 8899)
          : c.mode === 'serial'
            ? 'serial:' + ((c.serial && c.serial.port) || cfg.serial.port)
            : null;
        if (!key) return;
        if (seen.has(key)) {
          log.warn('[渠道] 第 ' + (i + 1) + ' 条渠道与前面的重复（' + key + '），本条不会启动。' +
            '同一批叶子只需要一条渠道；要两路独立来源请分开串口号 / 网关地址');
          c.__dup = true;
        }
        seen.add(key);
      });
    }

    const defs = this.multi
      ? enabled.map((c, i) => ({ ...c, index: i + 1 })).filter(c => !c.__dup)
      : [{ index: 1, name: '' }];

    this.list = defs.map(d => new Collector({
      cfg: this.multi ? channelCfg(cfg, d) : cfg,
      log,
      store,
      ch: this.multi ? { index: d.index, name: d.name, sidBase: d.index * 1000 } : null
    }));
    this.list.forEach(c => this.forward(c));
  }

  get primary() { return this.list[0]; }

  /* ---- 兼容老消费方的两个属性 ---- */

  /** 联动上报 / health 用：任一渠道链路通就算通；都断时退回主渠道的 transport（供 describe） */
  get transport() {
    const open = this.list.find(c => c.transport && c.transport.isOpen);
    return (open || this.primary).transport;
  }
  get master() { return this.primary.master; }

  /* ---- 调试台用的两个状态 ---- */

  get paused() { return this.primary.paused; }
  set paused(v) { this.list.forEach(c => { c.paused = !!v; }); }
  get busy() { return this.list.some(c => c.busy); }

  /* ---- 监听模式（被动收）：所有启用渠道一起挂监听器 ---- */
  get listening() { return this.list.some(c => c.listen); }
  setListen(on) { this.list.forEach(c => { try { c.setListen(!!on); } catch (e) { /* 单渠道失败不影响其它 */ } }); }

  /* ---- 生命周期 ---- */

  start() { this.list.forEach(c => c.start()); }
  async stop() {
    for (const c of this.list) { try { await c.stop(); } catch (e) { /* 忽略 */ } }
  }
  async reopen() {
    for (const c of this.list) { try { await c.reopen(); } catch (e) { /* health 里看得见 */ } }
  }

  /* ---- 事件转发：带上渠道名，index.js 的监听不用知道渠道存在 ---- */

  forward(collector) {
    ['trace', 'data', 'error'].forEach(ev => {
      collector.on(ev, (...args) => {
        const e = args[0];
        if (e && typeof e === 'object') e.ch = collector.chName || undefined;
        this.emit(ev, ...args);
      });
    });
  }

  /* ---- 调试台单步操作：委托主渠道（第 1 条）---- */

  async readNodeTableOnce(...a) { return this.primary.readNodeTableOnce(...a); }
  async readLeafTableOnce(...a) { return this.primary.readLeafTableOnce(...a); }
  async readLeafDataOnce(...a) { return this.primary.readLeafDataOnce(...a); }
  async readOnce(...a) { return this.primary.readOnce(...a); }
  async sendRaw(...a) { return this.primary.sendRaw(...a); }
  async cycle(...a) { return this.primary.cycle(...a); }

  /* ---- 状态 ---- */

  status() {
    return { ...this.primary.status(), channels: this.channelsInfo() };
  }

  /** 每条渠道自己的摘要（GET /api/v1/health 的 channels 段） */
  channelsInfo() {
    return this.list.map((c, i) => ({
      index: i + 1,
      name: c.chName || null,
      mode: c.cfg.transport.mode,
      target: c.transport ? c.transport.describe() : null,
      running: c.running,
      linkOpen: !!(c.transport && c.transport.isOpen),
      sidBase: c.sidBase,
      topologyError: c.topologyError || null,
      lastError: c.link.lastError || null
    }));
  }
}

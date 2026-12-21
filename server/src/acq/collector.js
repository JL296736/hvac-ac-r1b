/* collector.js — 采集编排：建链 → 读拓扑 → 读数据 → 入 store → 落盘
 *
 * 节奏（协议 §10）：
 *   - 一帧发完等 300ms，拿全部给 1.5s（这里按配置 poll.timeoutMs / timeoutAllMs）
 *   - 帧间静默 ≥ t3.5（9600 下留 10ms），由 rtu.js 的 frameGapMs 保证
 *   - 扫描周期 ≥ 5s，读太快没意义（数据按采集周期更新）
 *   - 读失败保留上一次的值，不清零（store 的 onStale = hold）
 *
 * 拓扑（0x42 节点表 + 0x43 叶子表）不必每轮都读，按 topologyIntervalMs 刷新即可；
 * 但它决定了"8 个位置分别是哪片叶子"，所以启动第一轮必须先读一次。
 */

import { EventEmitter } from 'node:events';
import { RtuMaster, takeAnyFrame } from '../serial/rtu.js';
import { createTransport } from '../serial/transport.js';
import {
  FC_LEAF_DATA, FC_LEAF_TABLE, FC_NODE_TABLE,
  parseLeafData, parseLeafTable, parseNodeTable,
  reqLeafData, reqLeafTable, reqNodeTable
} from '../protocol/frames.js';

export class Collector extends EventEmitter {
  constructor({ cfg, log, store, ch = null }) {
    super();
    this.cfg = cfg;
    this.log = log;
    this.store = store;
    /* ---- 多通道支持（v16）----
     * ch = { index, name, sidBase }：第 N 条采集渠道。null = 单通道老模式（完全旧行为）。
     * sidBase = N×1000：0x41/0x42/0x43 上线永远用原始 S#（1..255，协议如此），
     *   但 store 是全渠道共享的 —— 两个网关各有 1 号叶子会互相覆盖。
     *   所以在本层"入库前加偏移、离库后不存在"，下游（排序/槽位/历史/落盘）全部无感。
     *   leaves.json 里 sid=2003 即"2 号渠道的 3 号叶子"。 */
    this.ch = ch;
    this.sidBase = ch ? (Number(ch.sidBase) | 0) : 0;
    this.chName = ch ? String(ch.name || ('通道' + ch.index)) : '';
    this._lastTopoAt = 0;          // 拓扑刷新门：按渠道各自计时（store.lastTopologyAt 是共享的，不能再当门）
    this.master = null;
    this.transport = null;
    this.timer = null;
    this.reopenTimer = null;
    this.running = false;
    this.inCycle = false;
    /* 调试台切到「手动轮询」时置 true：调度器跳过本轮，但链路保持（手动下发还要用） */
    this.paused = false;
    /* ★ 监听模式（被动收）：true = 一个请求都不发，transport 上来的字节原样攒着
       成帧（takeAnyFrame），设备主动上传的数据实时进轨迹和存档。见 setListen()。 */
    this.listen = false;
    this._listenBuf = Buffer.alloc(0);
    this._listenFlush = null;
    this._listenData = null;
    this._listenTransport = null;
    this.link = { open: false, since: 0, lastError: null, transport: null };
    /* 链路健康判据（R2）：适配器挂死时 transport.isOpen 仍然是 true，光看 isOpen 判不出来 */
    this.lastOkAt = Date.now();     // 最近一次「整轮成功」的时间 —— 判死窗口的起点
    this.failStreak = 0;            // 连续失败轮数（一轮成功即清零）
    this.topologyError = null;      // 最近一次拓扑读取失败的原因（读到一次即清）
    this._lastForceReopenAt = 0;    // 上一次强制重建的时间（限流用）
    this._topoWarnMsg = null;       // 拓扑告警限流：上次告警的原因
    this._topoWarnAt = 0;           // 拓扑告警限流：上次告警的时间
  }

  /** 正在收发的标志，调试台用它判断"这一轮还没完" */
  get busy() { return this.inCycle || !!(this.master && this.master.busy); }

  /** 日志前缀：多渠道时带上渠道名，现场能分清哪条报错是谁的 */
  get tag() { return this.chName ? '[采集·' + this.chName + '] ' : '[采集] '; }

  /** 入库前给 sid 加通道偏移、挂渠道名（单通道 ch=null 时原样返回，零开销） */
  _chShift(records) {
    if (!this.sidBase && !this.chName) return records;
    (records || []).forEach(r => {
      if (this.sidBase) r.sid = (Number(r.sid) | 0) + this.sidBase;
      if (this.chName) r.ch = this.chName;
    });
    return records;
  }

  /* ---------------- 建链 ---------------- */

  async ensureTransport() {
    if (this.transport && this.transport.isOpen) return this.transport;
    if (!this.transport) {
      this.transport = await createTransport(this.cfg, this.log);
      this.master = new RtuMaster(this.transport, {
        slaveId: this.cfg.serial.slaveId,
        timeoutMs: this.cfg.poll.timeoutMs,
        retry: this.cfg.poll.retry,
        frameGapMs: this.cfg.poll.frameGapMs,
        discardEcho: this.cfg.serial.discardEcho
      });
      this.master.on('retry', e => this.log.warn(this.tag + '超时重试 功能码 0x' + e.fc.toString(16) + ' 第 ' + e.attempt + ' 次'));
      /* 报文轨迹：tx / rx / timeout 原样转发出去，调试台订阅 collector 的 'trace' 事件 */
      this.master.on('tx', e => this.emit('trace', { dir: 'tx', ...e }));
      this.master.on('rx', e => this.emit('trace', { dir: 'rx', ...e }));
      this.master.on('timeout', e => this.emit('trace', { dir: 'timeout', ...e }));
      this.link.transport = this.transport.describe();
    }
    await this.transport.open();
    this.link.open = true;
    this.link.since = Date.now();
    /* 监听模式开着时链路被重建过（换串口/重连）：监听器要重新挂到新 transport 上 */
    if (this.listen) this._attachListen();
    return this.transport;
  }

  /* ---------------- 监听模式（被动收）----------------
   *
   * 设备/网关支持主动上传时的排障姿势：开关打开后自动轮询停发（调度循环跳过 cycle），
   * transport 上来的每个字节都攒进缓冲，用 takeAnyFrame 按 CRC 扫出完整帧 →
   * 走既有 'trace' 事件链（实时轨迹 + 当日存档）。调试台的手动读/下发仍然放行 ——
   * 它们的应答由主站链路记一次，监听器在请求在途时让路（见 _onListenChunk）。
   *
   * 细节：
   *   - 成不了帧的字节等 600ms 静默后按"原始 N 字节"进轨迹，一样能看见；
   *   - 换串口/断线重连后监听器自动挂回新 transport（ensureTransport 里补挂）。
   */
  setListen(on) {
    on = !!on;
    if (this.listen === on) return;
    this.listen = on;
    if (on) {
      this._listenBuf = Buffer.alloc(0);
      this._attachListen();
      this.log.info(this.tag + '[监听] 已开启被动监听：不再发任何请求，设备主动上来的数据会实时进调试台');
    } else {
      this._detachListen();
      this.log.info(this.tag + '[监听] 已关闭，恢复自动轮询');
    }
  }

  _attachListen() {
    if (!this.transport) return;
    this._detachListen();
    this._listenData = chunk => this._onListenChunk(chunk);
    this.transport.on('data', this._listenData);
    this._listenTransport = this.transport;
  }

  _detachListen() {
    if (this._listenTransport && this._listenData) {
      try { this._listenTransport.removeListener('data', this._listenData); } catch (e) { /* 忽略 */ }
    }
    this._listenData = null;
    this._listenTransport = null;
    this._flushListen(true);          // 清残留缓冲，不发"原始字节"事件（开关切换瞬间的不算数据）
  }

  _onListenChunk(chunk) {
    if (!this.listen) return;
    /* ★ 请求在途时让路：手动读/下发的应答由主站链路记一次（走 tx/rx/timeout 事件），
       监听器不再抓，避免同一条应答显示两遍。busy 含帧间隔（收完后 ~10ms），足够盖住
       "应答在本 chunk 内收完、waiting 已清但同一 chunk 还会进监听器"的竞态。 */
    if (this.master && (this.master.busy || this.master.waiting)) return;
    this._listenBuf = Buffer.concat([this._listenBuf, Buffer.from(chunk)]);
    if (this._listenBuf.length > 8192) this._listenBuf = Buffer.from(this._listenBuf.subarray(-4096));  // 防爆内存
    for (;;) {
      const r = takeAnyFrame(this._listenBuf);
      if (!r) break;
      this._listenBuf = Buffer.from(this._listenBuf.subarray(r.len));
      this.emit('trace', { dir: 'rx', fc: r.fc, frame: r.frame, listen: true, addr: r.addr, exception: r.exception, code: r.code });
    }
    if (this._listenBuf.length) {
      if (this._listenFlush) clearTimeout(this._listenFlush);
      this._listenFlush = setTimeout(() => this._flushListen(false), 600);
    }
  }

  /** 静默 600ms 还成不了帧的字节：按"原始 N 字节"进轨迹（不成帧也看得见） */
  _flushListen(silent) {
    if (this._listenFlush) { clearTimeout(this._listenFlush); this._listenFlush = null; }
    if (!silent && this._listenBuf.length) {
      this.emit('trace', { dir: 'rx', fc: null, frame: Buffer.from(this._listenBuf), listen: true, raw: true, rawBytes: this._listenBuf.length });
    }
    this._listenBuf = Buffer.alloc(0);
  }

  async close() {
    if (this.transport) {
      try { await this.transport.close(); } catch (e) { /* 关不掉就算了 */ }
    }
    this.link.open = false;
  }

  /** 换串口号 / 波特率后调用：先关旧的再建新的 */
  async reopen() {
    this.log.info(this.tag + '重新建链');
    if (this.transport) {
      try { await this.transport.close(); } catch (e) { /* 忽略 */ }
      this.transport = null;
      this.master = null;
    }
    this.link.open = false;
    return this.ensureTransport().then(() => this.refreshTopology(true)).catch(e => {
      this.link.lastError = e.message;
      throw e;
    });
  }

  /* ---------------- 拓扑 ---------------- */

  async refreshTopology(force = false) {
    /* 门用渠道自己的 _lastTopoAt：store.lastTopologyAt 是全渠道共享的，
       多渠道时 A 渠道刚读过会把 B 渠道的拓扑刷新顶掉一个周期 */
    if (!force && this._lastTopoAt &&
      (Date.now() - this._lastTopoAt) < this.cfg.poll.topologyIntervalMs) return;

    await this.ensureTransport();
    const nodeFrame = await this.master.ask(FC_NODE_TABLE, reqNodeTable(this.cfg.serial.slaveId));
    const { nodes } = parseNodeTable(nodeFrame);

    const leafFrame = await this.master.ask(FC_LEAF_TABLE, reqLeafTable(this.cfg.serial.slaveId));
    let { map } = parseLeafTable(leafFrame);
    if (this.sidBase) map = new Map([...map].map(([s, n]) => [s + this.sidBase, n]));

    this.store.setTopology({ nodes, map, ch: this.chName || null });
    this._lastTopoAt = Date.now();
    this.topologyError = null;      // 拓扑恢复了：清掉降级状态
    this._topoWarnMsg = null;       // 也清掉告警限流窗口，下次真的失败时立刻能告警
    /* ★ 节点表为空是最容易被误判成"串口坏了"的情况：串口明明通了（rtu ok 在涨），
       但从站自己说一个节点都没在册 → 数据永远是空的、页面全是 --。
       只在"由有变无"或第一次读的时候告警一次，别每分钟刷屏。 */
    if (!nodes.length && this._lastNodeCount !== 0) {
      this.log.warn(this.tag + '[拓扑] 串口通信正常，但从站返回的节点表是空的：485 集中器一个节点都没发现。' +
        '温湿度会一直显示 -- 或空。请检查：① 温湿度节点是否上电、电池是否装上；' +
        '② 节点是否已与集中器配对 / 在同一信道；③ 集中器是否还在组网（上电后要等一会儿）。');
    }
    this._lastNodeCount = nodes.length;
    this.log.info(this.tag + '[拓扑] 节点 ' + (nodes.length ? nodes.map(n => '0x' + n.toString(16)).join(' ') : '（无）') +
      ' · 在册叶子 ' + map.size + ' 片');
  }

  /* ---------------- 数据 ---------------- */

  /** 一次把在册叶子的数据全拿回来；超过 100 片按协议 §6.4 分条（起始 S# 往后挪） */
  async readAllLeafData() {
    const max = this.cfg.poll.maxCountPerRequest | 0 || 100;
    const all = this.store.orderedSids();
    const chunks = [];

    if (!all.length || all.length <= max) {
      chunks.push({ start: 1, count: 0 });                    // 0 = 从起始 S# 一路到最后
    } else {
      for (let s = 1; s <= 255; s += max) chunks.push({ start: s, count: max });
    }

    const records = [];
    for (const c of chunks) {
      const timeout = c.count === 0 ? this.cfg.poll.timeoutAllMs : this.cfg.poll.timeoutMs;
      const frame = await this.master.ask(
        FC_LEAF_DATA,
        reqLeafData(this.cfg.serial.slaveId, c.start, c.count, 0),
        timeout
      );
      const { records: rs } = parseLeafData(frame);
      rs.forEach(r => records.push(r));
    }
    /* 同一片可能被多条请求带回来（分条时不会，但保险起见按 S# 去重，后到的为准） */
    const bySid = new Map();
    records.forEach(r => bySid.set(r.sid, r));
    return this._chShift([...bySid.values()].sort((a, b) => a.sid - b.sid));
  }

  /* ---------------- 一轮 ---------------- */

  async cycle() {
    if (this.inCycle) return null;
    this.inCycle = true;
    const t0 = Date.now();
    this.store.stats.cycles++;
    try {
      await this.ensureTransport();
      try {
        await this.refreshTopology();
      } catch (e) {
        /* ★ 拓扑读不到（0x42 / 0x43 超时、从站异常应答）不得废掉整轮采集：
           现场"接线正确、0x41 有数、拓扑读不到"时，原先这里一抛就连数据都不采了，屏幕永远全 --。
           降级成限流告警继续往下走；catalog 为空时 readAllLeafData() 会自动走"从 S#1 一路到最后"，
           真实收到的 0x41 记录由 store.ingest 自行登记（不凭空造叶子）。 */
        this.topologyError = e.message;
        this._warnTopology(e);
      }
      const records = await this.readAllLeafData();
      this.store.ingest(records);
      this.store.persist();
      this.store.stats.ok++;
      this.store.lastError = null;
      this.link.lastError = null;
      this.failStreak = 0;
      this.lastOkAt = Date.now();
      this.store.stats.lastLatencyMs = Date.now() - t0;
      this.emit('data', { ts: Date.now(), count: records.length, latencyMs: Date.now() - t0 });
      return records;
    } catch (e) {
      this.store.stats.fail++;
      this.failStreak++;
      this.store.lastError = e.message;
      this.link.lastError = e.message;
      /* 链路断了就把它标掉，下一轮（或 reopenMs 之后）自己重连 */
      if (!this.transport || !this.transport.isOpen) this.link.open = false;
      /* 链路还开着却连续拿不到回包：isOpen 判不出适配器挂死，交给判死逻辑（R2） */
      else this._checkDeadLink();
      /* ★ emit 挪到自愈逻辑之后：EventEmitter 在**没有 'error' 监听者**时是直接抛异常，
         放在前面就等于"没人监听 → 后面的 link 标记与判死全被跳过"（R2 要修的正是这类
         "没人管就永不恢复"）。生产里 index.js:199 挂了监听，但自愈不该依赖它。 */
      this.emit('error', e);
      throw e;
    } finally {
      this.inCycle = false;
    }
  }

  /* ---------------- 单步操作（调试台用）----------------
   *
   * 自动采集是"整轮"的，看不出卡在哪一步。现场排障要能一步一步手打：
   * 先 0x42 看节点在不在，再 0x43 看叶子挂没挂上，最后 0x41 取数据。
   * 这些都走同一条 master 队列，不会和自动采集抢串口。
   */

  /** 0x42 节点表 */
  async readNodeTableOnce() {
    await this.ensureTransport();
    const frame = await this.master.ask(FC_NODE_TABLE, reqNodeTable(this.cfg.serial.slaveId), this.cfg.poll.timeoutMs);
    const { nodes } = parseNodeTable(frame);
    return { fc: FC_NODE_TABLE, nodes, frame };
  }

  /** 0x43 叶子表 */
  async readLeafTableOnce() {
    await this.ensureTransport();
    const frame = await this.master.ask(FC_LEAF_TABLE, reqLeafTable(this.cfg.serial.slaveId), this.cfg.poll.timeoutMs);
    const { map } = parseLeafTable(frame);
    return { fc: FC_LEAF_TABLE, map: map ? [...map.entries()] : [], frame };
  }

  /** 0x41 叶子数据；count=0 表示从 start 一路取到最后 */
  async readLeafDataOnce(start = 1, count = 0) {
    await this.ensureTransport();
    const timeout = count === 0 ? this.cfg.poll.timeoutAllMs : this.cfg.poll.timeoutMs;
    const frame = await this.master.ask(FC_LEAF_DATA, reqLeafData(this.cfg.serial.slaveId, start, count, 0), timeout);
    const { records } = parseLeafData(frame);
    return { fc: FC_LEAF_DATA, records, frame };
  }

  /** 完整一轮：0x42 → 0x43 → 0x41，结果与自动采集那轮完全一致（会刷新 store） */
  async readOnce() {
    await this.ensureTransport();
    const steps = [];
    const nodes = await this.readNodeTableOnce();
    steps.push({ step: '0x42 节点表', ok: true, nodes: nodes.nodes, frame: nodes.frame });
    const leaves = await this.readLeafTableOnce();
    steps.push({ step: '0x43 叶子表', ok: true, count: leaves.map.length, frame: leaves.frame });
    let topoMap = new Map(leaves.map);
    if (this.sidBase) topoMap = new Map([...topoMap].map(([s, n]) => [s + this.sidBase, n]));
    this.store.setTopology({ nodes: nodes.nodes, map: topoMap, ch: this.chName || null });
    const data = await this.readLeafDataOnce(1, 0);
    this._chShift(data.records);
    this.store.ingest(data.records);
    this.store.persist();
    steps.push({ step: '0x41 叶子数据', ok: true, count: data.records.length, frame: data.frame });
    return { steps, records: data.records };
  }

  /**
   * 下发任意原始帧（调试台用）
   * @param {Buffer} buf 完整请求帧（含 CRC）；AT 指令则是 ASCII 字节，长度另算
   * @param {number} [waitMs]
   * @param {{raw?:boolean, settleMs?:number}} [opt] raw = 透传：不解析帧、不校验 CRC、不重试
   */
  async sendRaw(buf, waitMs, opt) {
    const min = opt && opt.raw ? 1 : 4;
    if (!buf || buf.length < min) throw new Error(min === 4 ? '帧至少要有 地址+功能码+数据+CRC' : '内容是空的');
    await this.ensureTransport();
    const fc = buf.length > 1 ? buf[1] : buf[0];
    const frame = await this.master.ask(fc, buf, waitMs || this.cfg.poll.timeoutMs, opt);
    return { fc, frame };
  }

  /* ---------------- 调度 ---------------- */

  /* ---- 链路健康判据：全部由既有配置派生，不新增配置键 ---- */

  /** 拓扑失败告警的最小间隔：同一原因不刷屏。跟拓扑刷新周期挂钩（现场 60000ms），至少 5s */
  get topoWarnIntervalMs() {
    return Math.max(5000, this.cfg.poll.topologyIntervalMs | 0 || 60000);
  }

  /** 判死阈值：连续整轮失败轮数。单次偶发抖动最多让一轮失败，连 3 轮才算挂死 */
  get deadLinkFailCycles() { return 3; }

  /** 判死窗口：距上次成功已超过 3 个轮询周期。现场 poll.intervalMs = 300000（5 分钟一轮）→ 15 分钟 */
  get deadLinkSilentMs() {
    return 3 * (this.cfg.poll.intervalMs | 0 || 5000);
  }

  /** 两次强制重建之间的最小间隔：至少一个轮询周期，且不小于 serial.reopenMs 的 10 倍 —— 不许热循环 */
  get forceReopenGapMs() {
    return Math.max(10 * (this.cfg.serial.reopenMs | 0 || 5000), this.cfg.poll.intervalMs | 0 || 5000);
  }

  /**
   * 链路开着但已经判死的检查（R2）。
   *
   * 为什么需要它：USB-RS485 适配器固件挂死时串口的 isOpen 仍然是 true，RtuMaster 只是每帧超时，
   * 于是 link.open 一直为真 → scheduleReopen()（只在链路没起来时才动手）永远不启动 ——
   * 采集就这么一直空转，只能人工调 /api/v1/serial/reopen 或重启服务。
   * TCP 侧 transport.js 有半开连接的空闲看门狗，串口侧没有对应信号，所以判据放在这里，
   * 只用既有信号：连续失败轮数（store.stats.fail 的增量）+ 距上次成功轮的时间。
   */
  _checkDeadLink() {
    if (this.failStreak < this.deadLinkFailCycles) return false;   // 偶发一两轮失败不算
    const silent = Date.now() - this.lastOkAt;
    if (silent < this.deadLinkSilentMs) return false;              // 时间窗也不够：还没到"保守"的标准
    return this._forceReopen('链路已建立，但连续 ' + this.failStreak + ' 轮无成功响应、' +
      Math.round(silent / 1000) + 's 未收到过有效回包，判定串口/适配器挂死，强制重建链路');
  }

  /**
   * 限流地走既有 reopen() 路径（它会先 close 再重建）。返回 true = 这一次真的发起了。
   * 不 await：这里在 cycle() 的 catch 里、整轮的 finally 还没跑完（inCycle 仍为 true）。
   * reopen() 本来就是 /api/v1/serial/reopen 走的同一条既有路径，允许与采集轮并发。
   */
  _forceReopen(reason) {
    const now = Date.now();
    /* 限流：两次强制重建至少隔 forceReopenGapMs，绝不允许热循环 */
    if (now - this._lastForceReopenAt < this.forceReopenGapMs) return false;
    this._lastForceReopenAt = now;
    this.log.warn(this.tag + reason);
    Promise.resolve()
      .then(() => this.reopen())
      .catch(e => this.log.warn(this.tag + '强制重建链路失败：' + e.message));
    return true;
  }

  /** 拓扑失败告警限流：同一原因在 topoWarnIntervalMs 内只记一次（不刷屏，但也不是彻底静默） */
  _warnTopology(e) {
    const now = Date.now();
    if (this._topoWarnMsg === e.message && (now - this._topoWarnAt) < this.topoWarnIntervalMs) return false;
    this._topoWarnMsg = e.message;
    this._topoWarnAt = now;
    this.log.warn(this.tag + '[拓扑] 读取失败：' + e.message + '（本轮跳过拓扑刷新、继续采 0x41 数据；' +
      '同一原因 ' + Math.round(this.topoWarnIntervalMs / 1000) + 's 内不再重复告警）');
    return true;
  }

  start() {
    if (this.running) return;
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      /* 手动轮询 / 监听模式：跳过本轮采集（监听模式连请求都不能发），但调度继续 ——
         关掉监听 / 切回 auto 立刻恢复，不用重启 */
      if (this.paused || this.listen) {
        this.timer = setTimeout(loop, Math.max(500, this.cfg.poll.intervalMs));
        return;
      }
      try { await this.cycle(); }
      catch (e) {
        /* 只在第一次和"错误变了"的时候打日志，避免断线时每 5 秒刷一条同样的错 */
        if (this._lastErrMsg !== e.message) {
          this.log.warn(this.tag + e.message);
          this._lastErrMsg = e.message;
        }
        this.scheduleReopen();
      }
      if (this.running) this.timer = setTimeout(loop, this.cfg.poll.intervalMs);
    };
    loop();
  }

  /** 链路没起来时，按 reopenMs 单独再试一次（不等下一个轮询周期） */
  scheduleReopen() {
    if (this.reopenTimer || !this.running) return;
    const ms = this.cfg.serial.reopenMs || 5000;
    this.reopenTimer = setTimeout(async () => {
      this.reopenTimer = null;
      if (!this.running || this.link.open) return;
      try { await this.ensureTransport(); } catch (e) { /* 下一轮再来 */ }
    }, ms);
  }

  stop() {
    this.running = false;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (this.reopenTimer) { clearTimeout(this.reopenTimer); this.reopenTimer = null; }
    return this.close();
  }

  status() {
    return {
      running: this.running,
      link: { ...this.link },
      /* 两条降级路径都要看得见：否则现场只看到"数据是空的"，却不知道为什么 */
      topologyError: this.topologyError,
      linkHealth: {
        failStreak: this.failStreak,
        silentMs: this.lastOkAt ? Date.now() - this.lastOkAt : null,
        lastForceReopenAt: this._lastForceReopenAt || null
      },
      rtu: this.master ? { ...this.master.stats } : null
    };
  }
}

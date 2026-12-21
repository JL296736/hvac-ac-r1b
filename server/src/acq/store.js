/* store.js — 叶子数据的内存快照 + 落盘 + 排序
 *
 * 三层：
 *   1. catalog   在册叶子清单（来自 0x43 叶子表），决定"有哪些位置"
 *   2. live      最新一条数据（来自 0x41），按 S# 存
 *   3. history   环形缓冲 + 按天 ndjson 追加，掉电不丢
 *
 * 排序规则（固定，见 config.leaves.sort）：
 *   'sid'           按叶子编号 S# 升序 —— S# 全网唯一且稳定，掉线重连也不会串位
 *   'node-then-sid' 先按节点号升序、再按 S# 升序（现场按节点分组排查时更直观）
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { resolveServerPath } from '../config.js';

const pad = (n) => String(n).padStart(2, '0');

/** 全量快照文件名（tmp + rename 原子写，见 persist / cleanStaleTmp） */
const LEAVES_FILE = 'leaves.json';

/** 本地时间戳：ISO-8601 带 +08:00 偏移（契约 §1 要求带时区） */
export function localIso(ts) {
  const d = new Date(ts);
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const a = Math.abs(off);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
    'T' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) +
    '.' + String(d.getMilliseconds()).padStart(3, '0') +
    sign + pad(Math.floor(a / 60)) + ':' + pad(a % 60);
}

const dayKey = (ts) => {
  const d = new Date(ts);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
};

export class LeafStore {
  constructor(cfg, log) {
    this.cfg = cfg;
    this.log = log;
    /** @type {Map<number, object>} */
    this.live = new Map();
    /** @type {Map<number, number>} S# → 节点号（在册清单） */
    this.catalog = new Map();
    this.nodes = [];
    this.history = new Map();      // sid → 数组（环形，靠 shift 限长）
    this.lastTopologyAt = 0;
    this.lastDataAt = 0;
    this.lastError = null;
    this.stats = { cycles: 0, ok: 0, fail: 0, records: 0, lastLatencyMs: 0 };

    this.dataDir = resolveServerPath(cfg.store.dir || 'data');
    try { mkdirSync(this.dataDir, { recursive: true }); } catch (e) { /* 只读介质也能跑，只是不落盘 */ }
    this.persistWarned = false;
    this.cleanStaleTmp();
    this.pruneHistory();
  }

  /**
   * 清掉上次"写到一半"留下的临时文件（leaves.json.tmp）。
   *
   * persist() 是 tmp + rename 的原子写：崩在两者之间只会留下 .tmp，正式文件还是上一份完整的，
   * 所以 .tmp 的内容一律不可信，启动时直接删。删不掉的（被占用 / 无权限）也告警一次 ——
   * 别让现场看到目录里多出一个来路不明的文件却没有任何说法。
   */
  cleanStaleTmp() {
    const tmp = path.join(this.dataDir, LEAVES_FILE + '.tmp');
    if (!existsSync(tmp)) return 0;
    try {
      unlinkSync(tmp);
      this.log.warn('[存储] 已清掉上次未写完的临时文件 ' + LEAVES_FILE + '.tmp（正式文件仍是上一份完整的）');
    } catch (e) {
      this.log.warn('[存储] 临时文件 ' + LEAVES_FILE + '.tmp 删不掉（' + e.message + '），下次写入会覆盖它');
    }
    return 1;
  }

  /**
   * 清理过期的按天历史文件（history-YYYY-MM-DD.ndjson）。
   *
   * 为什么要清：历史是"一天一个文件、只追加不覆盖"，8 片叶子 5 秒一轮 ≈ 1.8 MB/天 ≈ 650 MB/年。
   * 一体机的硬盘不会当天就满，但没人会记得半年后来删 —— 攒到写不进去时，
   * 表现是"采集还在跑但历史查询查不到新数据"，很难联想到磁盘。
   *
   * 只删「文件名是合法日期、且早于今日 − keepDays」的文件，别的文件一律不碰。
   * keepDays ≤ 0 表示永久保留（想全留就设 0）。
   */
  pruneHistory() {
    const keep = Number(this.cfg.store && this.cfg.store.historyKeepDays);
    if (!isFinite(keep) || keep <= 0) return 0;
    let names = [];
    try { names = readdirSync(this.dataDir); } catch (e) { return 0; }
    const cutoff = Date.now() - keep * 24 * 3600 * 1000;
    let n = 0;
    names.forEach(name => {
      const m = /^history-(\d{4})-(\d{2})-(\d{2})\.ndjson$/.exec(name);
      if (!m) return;
      const t = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
      if (!isFinite(t) || t >= cutoff) return;
      try { unlinkSync(path.join(this.dataDir, name)); n++; } catch (e) { /* 占用中 / 无权限就下次再说 */ }
    });
    if (n) this.log.info('[存储] 已清理 ' + n + ' 个超过 ' + keep + ' 天的历史文件（保留 ' + keep + ' 天）');
    return n;
  }

  /* ---------------- 拓扑 ---------------- */

  setTopology({ nodes, map, ch }, ts = Date.now()) {
    const nodeList = (nodes || []).slice().sort((a, b) => a - b);
    if (!ch) {
      /* 单通道老模式：整体替换（与改前逐字等价） */
      this.nodes = nodeList;
      this.catalog = new Map();
      (map || new Map()).forEach((node, sid) => { if (node) this.catalog.set(sid, node); });
    } else {
      /* 多渠道：按渠道合并 —— catalog / nodes 是全渠道共享的，B 渠道刷新拓扑
         不能把 A 渠道的在册清单抹掉。渠道在册表留在 _chTopo（重启即清，不落盘）；
         ingest 登记的"只报数据不在册"的 sid 也会保留（merged 从现有 catalog 起步）。 */
      if (!this._chTopo) this._chTopo = new Map();
      this._chTopo.set(ch, { nodes: nodeList, map: map || new Map() });
      const allNodes = new Set();
      this._chTopo.forEach(t => (t.nodes || []).forEach(n => allNodes.add(n)));
      this.nodes = [...allNodes].sort((a, b) => a - b);
      const merged = new Map(this.catalog);
      this._chTopo.forEach(t => t.map.forEach((node, sid) => { if (node) merged.set(sid, node); }));
      this.catalog = merged;
    }
    this.lastTopologyAt = ts;
    this.log.debug('[拓扑] 节点 ' + JSON.stringify(this.nodes) + ' · 在册叶子 ' + this.catalog.size + ' 片' +
      (ch ? '（' + ch + '）' : ''));
  }

  /* ---------------- 数据 ---------------- */

  ingest(records, ts = Date.now()) {
    (records || []).forEach(r => {
      if (!r || !r.sid) return;
      const prev = this.live.get(r.sid);
      this.live.set(r.sid, {
        sid: r.sid,
        node: r.node || (prev && prev.node) || this.catalog.get(r.sid) || 0,
        ...(r.ch ? { ch: r.ch } : {}),
        battery: r.battery,
        co2: r.co2,
        temp: r.temp,
        humidity: r.humidity,
        hb: r.hb,
        ts,
        tsIso: localIso(ts),
        updates: (prev ? prev.updates : 0) + 1,
        hbChanged: prev ? prev.hb !== r.hb : true
      });
      /* ★ 不在册就登记 —— 不再要求 catalog 非空。
         原来的前置条件 `this.catalog.size &&` 造成：拓扑一旦读成空（0x42/0x43 读不到，或从站说一片都没在册），
         0x41 收到的记录就永远进不了册；而 orderedSids() 只从 catalog 取键，它是上屏（state.js）与
         "要请求哪些叶子"（collector.readAllLeafData）的唯一来源 —— 于是接线正确、0x41 也在收数，
         屏幕却永远全 --，且永远不会自愈。
         拓扑在册时（size > 0）本行与改前逐字等价：size && X ≡ X。 */
      if (!this.catalog.has(r.sid)) this.catalog.set(r.sid, r.node || 0);
      this._pushHistory(r.sid, r, ts);
    });
    this.lastDataAt = ts;
    this.stats.records += (records || []).length;
  }

  _pushHistory(sid, r, ts) {
    if (this.cfg.store.historyEnabled === false) return;
    const line = JSON.stringify({
      ts: localIso(ts), sid, node: r.node, ...(r.ch ? { ch: r.ch } : {}),
      battery: r.battery, co2: r.co2, temp: r.temp, humidity: r.humidity, hb: r.hb
    }) + '\n';
    try {
      appendFileSync(path.join(this.dataDir, 'history-' + dayKey(ts) + '.ndjson'), line, 'utf8');
    } catch (e) { /* 落盘失败不阻断采集 */ }

    if (!this.history.has(sid)) this.history.set(sid, []);
    const arr = this.history.get(sid);
    arr.push(JSON.parse(line));
    const max = this.cfg.store.historyDepthPerLeaf || 2000;
    while (arr.length > max) arr.shift();
  }

  /* ---------------- 排序与取用 ---------------- */

  /** 在册叶子按规则排序后的 S# 列表 */
  orderedSids() {
    const sids = [...this.catalog.keys()].filter(s => s > 0);
    if (this.cfg.leaves.sort === 'node-then-sid') {
      sids.sort((a, b) => {
        const na = this.catalog.get(a) || 0, nb = this.catalog.get(b) || 0;
        return na !== nb ? na - nb : a - b;
      });
    } else {
      sids.sort((a, b) => a - b);           // 默认：按 S# 升序
    }
    return sids;
  }

  /**
   * 取前 N 个槽位对应的叶子数据。
   * stale（超过 staleMs 没更新）时按 onStale 处理：hold 保留上次值并标 stale，null 置空。
   */
  slots(now = Date.now()) {
    const want = this.cfg.leaves.count | 0;
    const sids = this.orderedSids().slice(0, want);
    const staleMs = this.cfg.leaves.staleMs | 0;
    const onStale = this.cfg.leaves.onStale;

    const out = [];
    for (let i = 0; i < want; i++) {
      const sid = sids[i];
      const L = sid ? this.live.get(sid) : null;
      if (!sid || !L) { out.push({ index: i, sid: sid || 0, empty: true, stale: true }); continue; }

      const stale = (now - L.ts) > staleMs;
      const base = {
        index: i, sid, node: L.node,
        battery: L.battery, co2: L.co2, temp: L.temp, humidity: L.humidity, hb: L.hb,
        ts: L.ts, tsIso: L.tsIso, stale, empty: false
      };
      if (stale && onStale === 'null') {
        /* 明确置空：前端 zones 会显示 '--' / 传感器故障 */
        base.temp = null; base.humidity = null; base.co2 = null; base.battery = null;
      }
      out.push(base);
    }
    return out;
  }

  /* ---------------- 落盘 / 查询 ---------------- */

  persist() {
    const all = [...this.live.values()].sort((a, b) => a.sid - b.sid);
    const payload = {
      ts: localIso(Date.now()),
      sort: this.cfg.leaves.sort,
      nodes: this.nodes,
      leaves: all.map(L => ({
        sid: L.sid, node: L.node, ...(L.ch ? { ch: L.ch } : {}), battery: L.battery, co2: L.co2,
        temp: L.temp, humidity: L.humidity, hb: L.hb, ts: L.tsIso
      }))
    };
    /* tmp + rename 原子写：直接覆盖写 leaves.json，一旦断电 / 崩在写一半，
       留下的就是半截 JSON —— 下次启动读到的"全量快照"是坏的。同一分区上 rename 是原子的，
       结果要么是旧的完整文件、要么是新的完整文件，不会出现半截。 */
    const file = path.join(this.dataDir, LEAVES_FILE);
    const tmp = file + '.tmp';
    try {
      writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
      renameSync(tmp, file);
      this.persistWarned = false;
    } catch (e) {
      /* 落盘失败不阻断采集（一体机可能挂着只读盘 / 盘满），但不能静默：
         第一次失败 warn 一次，之后不再刷屏，写成功一次后允许再次告警。 */
      if (!this.persistWarned) {
        this.persistWarned = true;
        this.log.warn('[存储] 全量快照落盘失败（' + e.message + '），采集继续；按天历史 ndjson 不受影响');
      }
      try { unlinkSync(tmp); } catch (e2) { /* 删不掉就留给下次启动的 cleanStaleTmp */ }
    }
  }

  /** 原始全量：电量等本轮不上屏的字段也一并给出去 */
  raw() {
    return [...this.live.values()]
      .sort((a, b) => a.sid - b.sid)
      .map(L => ({
        sid: L.sid, node: L.node, battery: L.battery, co2: L.co2,
        temp: L.temp, humidity: L.humidity, hb: L.hb,
        ts: L.tsIso, updates: L.updates
      }));
  }

  historyOf(sid, limit = 200) {
    const arr = this.history.get(sid) || [];
    return limit > 0 ? arr.slice(-limit) : arr.slice();
  }

  readHistoryFile(dateKey, limit = 2000) {
    const f = path.join(this.dataDir, 'history-' + dateKey + '.ndjson');
    if (!existsSync(f)) return [];
    const lines = readFileSync(f, 'utf8').split('\n').filter(Boolean);
    const take = limit > 0 ? lines.slice(-limit) : lines;
    return take.map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
  }

  health() {
    const now = Date.now();
    const sids = this.orderedSids();
    return {
      topologyAt: this.lastTopologyAt ? localIso(this.lastTopologyAt) : null,
      dataAt: this.lastDataAt ? localIso(this.lastDataAt) : null,
      ageMs: this.lastDataAt ? now - this.lastDataAt : null,
      nodes: this.nodes,
      inCatalog: sids.length,
      withData: [...this.live.keys()].length,
      lastError: this.lastError,
      stats: { ...this.stats }
    };
  }
}

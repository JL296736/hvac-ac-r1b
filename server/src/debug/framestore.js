/* framestore.js — 调试台回包存档：收发的原始帧按天落 ndjson，默认保留 1 天
 *
 * 为什么单独一份：报文轨迹（trace.js）是内存环形缓冲（200 条），进程重启就没了，
 * 现场排障经常是"上午出现过一次的怪回包，下午想看已经没了"。这里把每一帧收发
 * 原样追加到 data/frames-YYYY-MM-DD.ndjson，保留 debug.traceKeepDays 天（默认 1，
 * 0 = 只留内存不落盘），过期文件启动时清理。量级：5 分钟一轮 × 2 帧 ≈ 每天几十 KB，
 * 就算把轮询调到 5 秒也就 3 MB/天，不用担心盘。
 *
 * 与 trace 的关系：trace 管"页面实时看"（小而快），这里管"事后查"（全量落盘）。
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { resolveServerPath } from '../config.js';

const pad = (n) => String(n).padStart(2, '0');
const dayKey = (ts) => {
  const d = new Date(ts);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
};

export class FrameLog {
  /**
   * @param {{cfg:object, log:object}} opts
   * @param {import('./trace.js').Trace} trace  引用同一份内存轨迹，读存档时能补全 seq
   */
  constructor({ cfg, log }) {
    this.cfg = cfg;
    this.log = log;
    this.keepDays = cfg.debug && Number.isFinite(Number(cfg.debug.traceKeepDays))
      ? Number(cfg.debug.traceKeepDays) : 1;
    this.dir = resolveServerPath(cfg.store.dir || 'data');
    try { mkdirSync(this.dir, { recursive: true }); } catch (e) { /* 只读介质也能跑，只是不落盘 */ }
    this.warned = false;
    this.count = 0;
    this.prune();
  }

  file(ts) { return path.join(this.dir, 'frames-' + dayKey(ts) + '.ndjson'); }

  /** 追加一帧。rec: {dir, fc, hex, note, ch} —— ts 由这里统一打，保证行内自洽 */
  append(rec, ts = Date.now()) {
    if (this.keepDays <= 0) return;                       // 0 = 不落盘
    const line = JSON.stringify({
      at: new Date(ts).toISOString(),
      dir: rec.dir, fc: rec.fc == null ? null : rec.fc,
      hex: rec.hex || '', note: rec.note || '', ch: rec.ch || null
    }) + '\n';
    try {
      appendFileSync(this.file(ts), line, 'utf8');
      this.count++;
      this.warned = false;
    } catch (e) {
      if (!this.warned) {
        this.warned = true;
        this.log.warn('[调试] 回包存档落盘失败（' + e.message + '），调试台继续用，只是事后查不到');
      }
    }
  }

  /** 读某天（默认今天）的存档，新的在后。limit 截最旧的防一次读爆；limit=0 = 全部都要 */
  read(dateStr, limit = 2000) {
    const f = path.join(this.dir, 'frames-' + String(dateStr || dayKey(Date.now())).replace(/[^0-9-]/g, '') + '.ndjson');
    if (!existsSync(f)) return { file: f, items: [], total: 0 };
    let lines = [];
    try { lines = readFileSync(f, 'utf8').split('\n').filter(Boolean); }
    catch (e) { return { file: f, items: [], total: 0 }; }
    const total = lines.length;
    const from = limit > 0 ? Math.max(0, total - limit) : 0;
    const items = lines.slice(from)
      .map(l => { try { return JSON.parse(l); } catch (e) { return null; } })
      .filter(Boolean);
    return { file: f, items, total };
  }

  /** 清理超过保留期的 frames-*.ndjson（keepDays ≤ 0 = 不落盘，也顺手清历史遗留） */
  prune() {
    const keep = this.keepDays;
    let names = [];
    try { names = readdirSync(this.dir); } catch (e) { return 0; }
    const cutoff = Date.now() - Math.max(1, keep) * 24 * 3600 * 1000;
    let n = 0;
    names.forEach(name => {
      const m = /^frames-(\d{4}-\d{2}-\d{2})\.ndjson$/.exec(name);
      if (!m) return;
      const t = new Date(Number(m[1].slice(0, 4)), Number(m[1].slice(5, 7)) - 1, Number(m[1].slice(8, 10))).getTime();
      if (keep > 0 && t >= cutoff) return;
      try { unlinkSync(path.join(this.dir, name)); n++; } catch (e) { /* 占用中下次再删 */ }
    });
    if (n) this.log.info('[调试] 已清理 ' + n + ' 个过期的回包存档（保留 ' + keep + ' 天）');
    return n;
  }
}

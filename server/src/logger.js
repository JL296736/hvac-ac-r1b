/* logger.js — 极简日志：分级 + 按天落文件 + 控制台着色
 *
 * 一体机上没人盯着控制台，所以默认同时写 server/logs/YYYY-MM-DD.log，
 * 现场报"数据不动了"时直接把当天的日志拷出来看。
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { resolveServerPath } from './config.js';

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };
const COLOR = { error: '\x1b[31m', warn: '\x1b[33m', info: '\x1b[36m', debug: '\x1b[90m' };
const RESET = '\x1b[0m';

const pad = (n) => String(n).padStart(2, '0');

function stamp() {
  const d = new Date();
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
    ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

export function createLogger(cfg) {
  const c = cfg.log || {};
  let level = LEVELS[c.level] != null ? LEVELS[c.level] : LEVELS.info;
  let dir = null;

  /* 保留天数每次扫描时现读：api.js 保存配置用的是 Object.assign(cfg, next)，cfg.log 会整个
     被换成新对象，抓在手里的 c 只是旧的那份 —— 读 c.keepDays 等于"改完要重启才生效"。
     现读之后这条就是真正的热生效，不必进 RESTART_KEYS。 */
  const keepDays = () => {
    const n = Number((cfg.log || {}).keepDays);
    return Number.isFinite(n) && n > 0 ? n : 7;
  };
  /* 上次扫过的日期：一天最多扫一次。常量运行的现场以前只在启动时扫过一遍，
     logs/ 会无限增长；现在跨天后第一条日志顺手扫一次就够了 ——
     没有日志写进来的时候，logs/ 本来也不会变大，不需要定时器。 */
  let sweptDay = '';

  function sweep() {
    if (!dir) return;
    try { sweepOldLogs(dir, keepDays()); } catch (e) { /* 清理失败无所谓 */ }
    sweptDay = stamp().slice(0, 10);
  }

  if (c.toFile !== false) {
    dir = resolveServerPath(c.dir || 'logs');
    try {
      mkdirSync(dir, { recursive: true });
      sweep();
    } catch (e) {
      dir = null;                                  // 写不了文件就只打控制台，别让启动挂掉
    }
  }

  function write(line, lv) {
    if (LEVELS[lv] > level) return;
    const text = stamp() + ' [' + lv.toUpperCase().padEnd(5) + '] ' + line;
    process.stdout.write((COLOR[lv] || '') + text + RESET + '\n');
    if (dir) {
      try {
        const day = stamp().slice(0, 10);
        if (day !== sweptDay) sweep();
        appendFileSync(path.join(dir, day + '.log'), text + '\n', 'utf8');
      } catch (e) { /* 磁盘满了也不能影响采集 */ }
    }
  }

  return {
    error: (...a) => write(fmtArgs(a), 'error'),
    warn: (...a) => write(fmtArgs(a), 'warn'),
    info: (...a) => write(fmtArgs(a), 'info'),
    debug: (...a) => write(fmtArgs(a), 'debug'),
    setLevel(l) { if (LEVELS[l] != null) level = LEVELS[l]; },
    get level() { return Object.keys(LEVELS)[level]; },
    get dir() { return dir; }
  };
}

function fmtArgs(args) {
  return args.map(a => (typeof a === 'string' ? a : safeJson(a))).join(' ');
}

function safeJson(v) {
  try { return JSON.stringify(v); } catch (e) { return String(v); }
}

/** 清掉超过保留天数的日志 */
function sweepOldLogs(dir, keepDays) {
  try {
    const cut = Date.now() - keepDays * 86400000;
    readdirSync(dir).forEach(f => {
      if (!/^\d{4}-\d{2}-\d{2}\.log$/.test(f)) return;
      const t = Date.parse(f.slice(0, 10));
      if (Number.isFinite(t) && t < cut) rmSync(path.join(dir, f), { force: true });
    });
  } catch (e) { /* 清理失败无所谓 */ }
}

export { existsSync };

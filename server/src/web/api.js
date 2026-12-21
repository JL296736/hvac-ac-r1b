/* api.js — REST 接口
 *
 * 路径与前端 src/api/contract.md 一一对齐；本轮范围外的写操作一律返回 501 并说明原因，
 * 不假装成功（假回执比报错危险得多）。
 *
 * 已实现：
 *   GET  /api/v1/state              全量状态（前端首次进入 / 重连后拉一次）
 *   GET  /api/v1/leaves             叶子原始数据（含电量 %，本轮不上屏，只对外暴露）
 *   GET  /api/v1/health             链路与采集健康度
 *   GET  /api/v1/history?date=&sid=&limit=   历史采样
 *   GET  /api/v1/config             当前生效配置（串口参数等）
 *   PUT  /api/v1/config             改配置（串口号 / 波特率 / 轮询频率 / 叶子数量…），自动落盘
 *   GET  /api/v1/serial/ports       本机串口清单（现场查 COM 口用）
 *   POST /api/v1/serial/reopen      重开串口
 *   POST /api/v1/auth/login         登录（data/users.json 校验，三档角色 r9l）
 *   POST /api/v1/auth/logout        登出
 *   POST /api/v1/alarms/:id/ack     确认告警
 *   POST /api/v1/alarms/ack-all     批量确认
 *   PUT  /api/v1/layout             保存大屏布局（刷新后不丢）
 *   PUT  /api/v1/state              前端偏好回写（本轮保留，供下一轮接入）
 *   GET  /api/v1/cabinets/meta      新增风柜表单的可选项（编号 / 叶子与 PLC 占用）
 *   POST /api/v1/cabinets           新增风柜（连带两台电机 + 两个风口的数据绑定），落 data/cabinets.json
 *   DELETE /api/v1/cabinets/:id     删除风柜（基线的记进 removed，新增的直接从 added 拿掉）
 * 未实现（本轮范围外）：
 *   POST /api/v1/motors/:id/preset  预设功率下发（等控制链路接入）
 *   GET  /api/v1/trend              能效趋势（前端目前自算，接了计量再补）
 */

import crypto from 'node:crypto';
import path from 'node:path';
import { exec, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { listSerialPorts } from '../serial/transport.js';
import { deepMerge, loadDefaults, normalize, resolveServerPath, saveUserConfig, USER_FILE } from '../config.js';
import { buildEnergySummary, loadArchive } from '../energy-view.js';
import { GROUPS, SCHEMA, SCHEMA_BY_KEY, MAX_CHANNELS, channelSlotFieldOf, schemaWithSlots, classifyKeys, coerce, display, flatten, unflatten } from '../cfgmeta.js';
import { backupCurrent, listBackups, restoreBackup } from '../cfgstore.js';
import { asciiOf, fromAscii, fromHex, toHex } from '../debug/trace.js';
import { usersChangePwd, usersEnsure, usersList, usersRemove, usersUpsert, usersVerify } from '../users.js';
import { loadEdits, saveEdits, normalizePoint, applyEdits } from '../modbus/pointstore.js';
import { POINTS as BUILTIN_POINTS, DEVICES } from '../modbus/points.js';
import { zoneSlots } from '../mapping.js';
import { applyOverrides, loadOverrides, normalizeOverrides, saveOverrides } from '../sim-leaves.js';

/* 单屏风柜上限：必须与前端 core/constants.ts 的 D.MAX_CABINETS 一致
   （那个值决定 autoLayout 排几列，这边超了前端排不下） */
const MAX_CABINETS = 6;

const strOf = (v, max = 40) => String(v == null ? '' : v).trim().slice(0, max);
const numOf = (v, def) => { const n = Number(v); return isFinite(n) ? n : def; };

/** 下一个空闲的风口编号 C1、C2…：进风口 K/Cn、出风口 H/Cn、风柜 AHU-Cn 都算占用 */
function spareTagOf(cabs, fans) {
  const used = new Set();
  (fans || []).forEach(f => {
    const m = /^[KH]\/(.+)$/.exec(strOf(f.id));
    if (m) used.add(m[1]);
  });
  (cabs || []).forEach(c => {
    const m = /^AHU-(.+)$/.exec(strOf(c.id));
    if (m) used.add(m[1]);
  });
  for (let i = 1; i <= 60; i++) if (!used.has('C' + i)) return 'C' + i;
  return 'C' + Date.now();
}

const ok = (res, data, code = 200) => json(res, code, data);
const fail = (res, code, error, extra) => json(res, code, Object.assign({ error }, extra || {}));

function json(res, code, body) {
  const text = JSON.stringify(body);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store'
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > 2 * 1024 * 1024) { reject(new Error('请求体过大')); req.destroy(); return; }
      raw += c;
    });
    req.on('end', () => {
      if (!raw) return resolve(null);
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('请求体不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

/** 只挑可改的键，避免把内部字段写进配置 */
const stripMeta = (o) => {
  if (!o || typeof o !== 'object') return o;
  if (Array.isArray(o)) return o;
  const out = {};
  Object.keys(o).forEach(k => { if (!k.startsWith('_')) out[k] = o[k]; });
  return out;
};

/* 写接口口令（config.server.writeToken）绝不明文回显：GET /api/v1/config 的 config 与
   values 都会把它吐出去（旧版就是明文），而设置页会把拿到的值原样回传保存。
   所以读侧一律换成掩码，写侧遇到掩码当「没改」——不能把掩码存成口令。
   空口令仍回空串：掩码只在真的设了口令时出现，页面不会把「没设」看成「已设」。 */
const TOKEN_MASK = '********';
const maskToken = (v) => (String(v == null ? '' : v) ? TOKEN_MASK : '');

/** stripMeta 的掩码版：writeToken 在 server 段里，要再深一层把口令换掉 */
const stripMetaMasked = (o) => {
  const out = stripMeta(o);
  if (out && typeof out === 'object' && out.server && typeof out.server === 'object') {
    out.server = Object.assign({}, out.server);
    if ('writeToken' in out.server) out.server.writeToken = maskToken(out.server.writeToken);
  }
  return out;
};

/** PUT 的嵌套 patch：落在掩码上的口令字段摘掉（页面回传掩码 ≠ 改口令） */
const dropMaskedToken = (patch, warnings) => {
  const p = stripMeta(patch);
  if (p && typeof p === 'object' && p.server && typeof p.server === 'object' &&
      String(p.server.writeToken) === TOKEN_MASK) {
    const srv = Object.assign({}, p.server);
    delete srv.writeToken;
    p.server = srv;
    warnings.push('写接口口令未改动（收到的是掩码，已忽略）');
  }
  return p;
};

/* 写入口的形状校验，规则与 state.js 的 isRect 保持一致（那个文件不归本轮改，行号会漂）。
   布局里的每个矩形必须是「x/y/w/h 都是有限数、w/h 为正」的对象：脏矩形落盘后
   每次全量都会被 resolveLayout 判废，页面那块布局会一直缺 —— 所以坏的整条丢弃。
   整体体积另设上限，避免任意大对象灌进 overlay.json。 */
const MAX_OVERLAY_BYTES = 256 * 1024;
const isRect = (r) => !!r && typeof r === 'object' && !Array.isArray(r) &&
  ['x', 'y', 'w', 'h'].every(k => typeof r[k] === 'number' && isFinite(r[k])) && r.w > 0 && r.h > 0;

/** @returns {{value?:object, tooBig?:number, limit?:number}} */
const sanitizeOverlay = (src, warnings, label) => {
  const out = {};
  Object.keys(src).forEach(k => {
    const v = src[k];
    /* 只有 layout 是"模块 → 矩形"表。layoutAuto 是布尔开关（baseline.json / 前端契约），
       不能按矩形过滤，否则会被整条丢掉。 */
    if (k === 'layout') {
      if (!v || typeof v !== 'object' || Array.isArray(v)) { warnings.push(label + '.' + k + ' 不是对象，已丢弃'); return; }
      const rects = {};
      Object.keys(v).forEach(kk => {
        if (isRect(v[kk])) rects[kk] = v[kk];
        else warnings.push(label + '.' + k + ' 里的矩形非法，已丢弃：' + kk);
      });
      out[k] = rects;
      return;
    }
    out[k] = v;
  });
  const size = Buffer.byteLength(JSON.stringify(out));
  if (size > MAX_OVERLAY_BYTES) return { tooBig: size, limit: MAX_OVERLAY_BYTES };
  return { value: out };
};

export function createApi(ctx) {
  const { cfg, log, store, collector, state, baselineState, getSlots, modbus, linkage,
    pointEdits, applyPoints, pointMeta, cabinetStore } = ctx;
  /** token → { name, role, exp } */
  const tokens = new Map();
  /* r9l 三档角色：admin（管理员）> operator（操作员）> guest（未登录，只读）。
     用户表 data/users.json —— 首次启动自动建 admin/admin123（日志提醒改密）。 */
  /* r9n 令牌持久化：登录态落 data/auth-tokens.json —— 服务重启 / 断电来电后大屏
     不用重新登录（无人值守关键体验）。令牌明文落盘与 session 等同（单机局域网口径）。 */
  const tokensFile = path.join(resolveServerPath((cfg.store && cfg.store.dir) || 'data'), 'auth-tokens.json');
  const saveTokens = () => {
    try {
      const arr = [];
      const now = Date.now();
      tokens.forEach((v, tk) => { if (v.exp > now) arr.push({ token: tk, name: v.name, role: v.role, exp: v.exp }); });
      writeFileSync(tokensFile, JSON.stringify({ updatedAt: new Date().toISOString(), tokens: arr }, null, 2), 'utf8');
    } catch (e) { /* 落盘失败不影响登录主链路 */ }
  };
  try {
    const tj = JSON.parse(readFileSync(tokensFile, 'utf8'));
    const now = Date.now();
    (tj.tokens || []).forEach(t => { if (t && t.token && t.exp > now) tokens.set(t.token, { name: t.name, role: t.role, exp: t.exp }); });
    if (tokens.size) log.info('[账户] 已恢复 ' + tokens.size + ' 个有效登录会话（服务重启不断线）');
  } catch (e) { /* 无文件 = 首次运行 */ }
  /* r9n 触摸键盘防抖（工控机 kiosk：点编辑框弹屏幕键盘） */
  let kbLastAt = 0;
  const dataDir = resolveServerPath((cfg.store && cfg.store.dir) || 'data');
  const bootMsg = usersEnsure(dataDir);
  if (bootMsg) log.info('[账户] ' + bootMsg);
  const roleOf = (req) => {
    if (!cfg.auth || cfg.auth.enabled !== true) return 'admin'; // 「启用登录」开关关闭 = 全放行（调试/应急）
    const bear = String((req.headers.authorization || '')).replace(/^Bearer\s+/i, '');
    const tok = String(req.headers['x-auth-token'] || '') || bear;
    const rec = tok ? tokens.get(tok) : null;
    if (rec && rec.exp > Date.now()) {
      /* 角色值与原生前端契约一致（中文）：管理员=管理档、操作员=运营档、只读访客/其它=只读档 */
      const L = { '管理员': 2, '操作员': 1, '只读访客': 0, admin: 2, operator: 1, guest: 0 };
      const lv = L[rec.role] ?? 0;
      return lv >= 2 ? 'admin' : (lv >= 1 ? 'operator' : 'guest');
    }
    /* 旧 server.writeToken 只作历史字段保留（读侧仍打码，避免泄露），不再作为管理员钥匙；
       写权限一律按登录账户角色判定。 */
    const wt = String(req.headers['x-write-token'] || '') || bear;
    /* r9m 兜底：调频弹窗/群控页/设置页等独立入口的写请求只带 X-Write-Token——
       登录后前端已把登录令牌同步进该槽位，这里识别「值=有效登录令牌」按其角色放行 */
    const rec2 = wt ? tokens.get(wt) : null;
    if (rec2 && rec2.exp > Date.now()) {
      const L2 = { '管理员': 2, '操作员': 1, '只读访客': 0, admin: 2, operator: 1, guest: 0 };
      const lv2 = L2[rec2.role] ?? 0;
      return lv2 >= 2 ? 'admin' : (lv2 >= 1 ? 'operator' : 'guest');
    }
    return 'guest';
  };
  /* 区分「没登录」和「登录了但权限不够」：前者 401，后者 403。
     设置页保存配置等管理接口需要管理员；操作员登录后应看到权限不足，而不是被当成没登录。 */
  const hasAuth = (req) => {
    if (!cfg.auth || cfg.auth.enabled !== true) return true;
    const bear = String((req.headers.authorization || '')).replace(/^Bearer\s+/i, '');
    const tok = String(req.headers['x-auth-token'] || '') || bear;
    const rec = tok ? tokens.get(tok) : null;
    if (rec && rec.exp > Date.now()) return true;
    /* 旧 server.writeToken 不再放行；只认有效登录令牌。 */
    const wt = String(req.headers['x-write-token'] || '') || bear;
    const rec2 = wt ? tokens.get(wt) : null;
    return !!(rec2 && rec2.exp > Date.now());
  };
  const deny = (res, req, msg) => {
    const authed = hasAuth(req);
    return fail(res, authed ? 403 : 401, msg, { code: authed ? 'FORBIDDEN' : 'BAD_TOKEN' });
  };
  const requireRole = (req, min) => {
    const LVL = { guest: 0, operator: 1, admin: 2 };
    const have = roleOf(req);
    if (LVL[have] >= LVL[min]) return null;
    return min === 'admin'
      ? '权限不足：此操作需要「管理员」角色，请用管理员账号登录'
      : '权限不足：此操作需要「操作员」及以上角色，请先登录';
  };

  /* 配置保存前的合并：按段逐层合并，不能直接 Object.assign。
     浅合并时 patch 里只要出现 modbus / serial 整段，就会把 cfg 里运行时注入的
     modbus.points / pointStats（代码派生数据，本来就不在 patch 里）一起冲掉，
     patch 没提到的 modbus.enabled 也会退回出厂默认值。
     后果：点位列表变空 → 参数设置页「PLC 通讯参数」整块消失；下次重启 PLC 不再采集。
     深合并只覆盖 patch 真正提到的叶子键，其余原样保留。 */
  const mergePatch = (patch) => deepMerge(Object.assign({}, stripMeta(cfg)), stripMeta(patch || {}));

  /* 把刚落盘的改动写回 ctx 上那份 pointEdits 引用。
     GET /api/v1/modbus/points 返回的是这个对象；POST 里另建了新对象再保存的话，
     页面刷新拿到的仍是启动时那份 —— 表现为「停用/新增的标记刷新后全没了」，
     而且页面会拿旧基准再保存一次，把上一次的改动覆盖掉。*/
  const syncPointEdits = (edits) => {
    if (!pointEdits || typeof pointEdits !== 'object') return;
    pointEdits.note = String(edits.note ?? '');
    pointEdits.custom = Array.isArray(edits.custom) ? edits.custom : [];
    pointEdits.overrides = edits.overrides && typeof edits.overrides === 'object' ? edits.overrides : {};
    pointEdits.disabled = Array.isArray(edits.disabled) ? edits.disabled : [];
    if (edits.updatedAt) pointEdits.updatedAt = edits.updatedAt;
  };

  /* 兜底：点位表是「内置表 + 改动层」合并出来的代码派生数据，任何保存路径都不该让它变空。
     真被冲掉了（旧版本存过的配置、外部改 cfg），这里按内置表重建，不用重启服务。 */
  const ensurePoints = () => {
    if (!applyPoints) return;
    if (Array.isArray(cfg.modbus.points) && cfg.modbus.points.length) return;
    const applied = applyPoints(pointEdits);
    const n = applied && applied.stats ? applied.stats.total : (cfg.modbus.points || []).length;
    log.warn('[配置] 点位表为空，已按内置表重建 ' + n + ' 条');
  };

  /** 两份配置之间"哪些字段真的变了"（按 SCHEMA 的点路径比，值用 JSON 串比避免数组误判） */
  const changedKeysOf = (a, b) => {
    const fa = flatten(a), fb = flatten(b);
    let out = SCHEMA.map(s => s.key).filter(k => JSON.stringify(fa[k]) !== JSON.stringify(fb[k]));
    /* 渠道数量与槽位字段不在静态 SCHEMA 里（运行期才知有几条）：直接比渠道数组，
       有差异就整块记成 channels.count（页面据此提示重启，不需要逐字段罗列） */
    const cha = JSON.stringify(Array.isArray(a.channels) ? a.channels : []);
    const chb = JSON.stringify(Array.isArray(b.channels) ? b.channels : []);
    if (cha !== chb) {
      out = out.filter(k => k !== 'channels.count' && !k.startsWith('channels.c'));
      out.push('channels.count');
    }
    return out;
  };

  /* ---- 采集渠道：槽位字段 <-> cfg.channels 数组（v17 易操作版）----
   * 页面提交的是 channels.count + channels.c1.tcp.host… 这类扁平槽位键；
   * 存储侧只有一个 cfg.channels 数组。这里把槽位对象展开回数组（与现有各条合并 ——
   * 用户只改其中一条时，别的条原样保留），count 缩小就裁掉尾巴。 */
  const expandChannelSlots = (patch) => {
    if (!patch || !patch.channels || typeof patch.channels !== 'object' || Array.isArray(patch.channels)) return patch;
    const o = patch.channels;
    const cur = Array.isArray(cfg.channels) ? cfg.channels : [];
    let count;
    if (o.count != null && o.count !== '') {
      count = Math.max(0, Math.min(MAX_CHANNELS, Number(o.count) || 0));
    } else {
      /* 没提交渠道数量（现场只改了某条渠道的字段）：按「现有条数 / 本次提交到的最大槽位」
         取大者维持 —— 否则这里会按 0 展开，把渠道整个清空（实测踩过：只改波特率 → 渠道全没） */
      let maxSlot = 0;
      Object.keys(o).forEach(k => {
        const m = /^c(\d+)$/.exec(k);
        if (m) maxSlot = Math.max(maxSlot, Number(m[1]));
      });
      count = Math.max(cur.length, maxSlot);
    }
    const arr = [];
    for (let i = 1; i <= count; i++) {
      const slot = o['c' + i];
      if (slot && typeof slot === 'object' && Object.keys(slot).length) {
        /* 与现有条目合并；但旧条目若是"空占位"（没填过地址、enabled:false），
           不能把占位的 enabled:false 带进来 —— 否则现场填好地址保存后渠道还是停用的 */
        const prev = cur[i - 1] || {};
        const prevIsEmpty = !(prev.tcp && prev.tcp.host) && !(prev.serial && prev.serial.port);
        arr.push({ ...(prevIsEmpty ? {} : prev), ...slot });
      } else {
        arr.push(cur[i - 1] || {});
      }
    }
    return { ...patch, channels: arr };
  };

  /* 字段定义解析：静态 SCHEMA 优先，槽位键（channels.c1.tcp.host…）查动态表 */
  const fieldOf = (k) => SCHEMA_BY_KEY.get(k) || channelSlotFieldOf(k);

  /* GET /api/v1/config 下发的 schema：静态 + 当前渠道数 + 1 个备用槽（让人不重启就能配下一条） */
  const servedSlotCount = () => Math.min(MAX_CHANNELS,
    (Array.isArray(cfg.channels) ? cfg.channels.length : 0) + 1);

  /**
   * 把保存后的配置应用到正在跑的服务上。
   * - 绝大多数字段热生效（下一轮采集 / 下一次推送就能看出来）
   * - 串口与模拟参数变了要重开链路
   * - 监听地址端口、目录类改不了，列进 needRestart 让页面决定要不要重启
   * @returns {{reopened:boolean, needRestart:string[], appliedHot:string[]}}
   */
  const applyChanged = async (changed, warnings) => {
    const { restart, relink, reload } = classifyKeys(changed);
    let reopened = false;
    if (ctx.applyConfig) {
      try { await ctx.applyConfig(cfg); }
      catch (e) { warnings.push('配置已保存，但热应用时出错：' + e.message); }
    }
    if (relink.length) {
      /* 重开失败不算"改了没生效"：配置已经落到 cfg 上了，链路会在下一轮自动重试。
         （开了「模拟掉线」时这里必然失败，别把它说成配置出错） */
      try { await collector.reopen(); reopened = true; }
      catch (e) { warnings.push('配置已生效，但重开链路失败：' + e.message + '（下一轮会自动重试）'); }
    }
    return {
      reopened,
      needRestart: restart,
      /* mapping.zones 之类：后端已经按新配置出数据了，但已打开的大屏要刷一次才看得到 */
      needReload: reload,
      appliedHot: changed.filter(k => restart.indexOf(k) < 0)
    };
  };

  /**
   * 管理员闸门（r9l 起语义升级）：管理类接口要求「管理员」角色。
   * 管理类接口只认「管理员」登录角色；旧 writeToken 不再放行（配置里已删除该字段）。
   * @returns {string|null} 拒绝理由；null = 通过
   */
  const checkWriteToken = (req) => requireRole(req, 'admin');

  /**
   * 入口统一口令闸门：「管理类」写接口的白名单。
   *
   * 为什么是白名单而不是"所有非 GET 请求"：大屏前端产物只带登录 Bearer（sessionStorage
   * 里的 wfzl_token），不带 X-Write-Token。若对所有写接口一律校验，一设口令，大屏的运营
   * 操作（确认告警 / 保存布局 / 增删风柜 / 写温度设定）就全 401，而 kiosk 重启后
   * sessionStorage 还会丢 —— 现场会被弄残。所以只把管理类接口收进来，运营类维持原状。
   *
   * ★ 以后新增「管理类」写接口，必须往这张表里加一行 —— 旧版正是因为没有这张表，
   *   PUT /api/v1/config 才漏了校验（任何网页都能改配置 / 关采集）。
   * 表里原本就在各自路由上校验过的接口，那几处校验保留不动：判定口径完全一致，
   * 先到的那次直接回 401，不会产生第二个错误响应。
   */
  const GUARD_ROUTES = new Set([
    'PUT /api/v1/config',
    'POST /api/v1/config',
    'POST /api/v1/config/restore',
    'POST /api/v1/system/restart',
    'POST /api/v1/modbus/points',
    'POST /api/v1/modbus/points/reset',
    /* modbus/write（调频/DO 写 PLC）r9l 起降为「操作员」档，在其路由处单独拦 */
  ]);
  const guardNeeded = (mm, p) => mm !== 'OPTIONS' && GUARD_ROUTES.has(mm + ' ' + p);

  /**
   * 风柜增删之后：重建端口表 → 把「全量 + 动作」推给所有页面。
   *
   * 为什么推全量而不是增量：前端 main.ts 的 onSnapshot 对数组只做"按 id 合并、
   * 找不到就追加"，**删掉的元素推不掉** —— 删一台风柜后页面会一直留着它。
   * 所以这里直接给全量，前端收到 kind='cabinet' 的事件后走 hydrate 整体替换。
   */
  const pushCabinetChange = (action, id) => {
    state.rebuildTopology();
    state.resetDiff();
    let sent = 0;
    try {
      if (ctx.broadcast) {
        const full = state.buildFull(getSlots());
        sent = ctx.broadcast({ type: 'event', data: { kind: 'cabinet', action, id, state: full } });
      }
    } catch (e) {
      log.warn('[风柜] 全量广播失败：' + e.message);
    }
    return sent;
  };

  return async function handle(req, res, url) {
    const pathname = url.pathname;
    const m = req.method || 'GET';

    try {
      /* 写接口口令：管理类接口在入口统一校验一次（口令为空 = 不校验，与改动前完全一致）。
         运营类接口（大屏在用）不在白名单里，维持原状，见 GUARD_ROUTES 的说明。 */
      if (guardNeeded(m, pathname)) {
        const denied = requireRole(req, 'admin');
        if (denied) return deny(res, req, denied);
      }

      /* ---------------- 读 ---------------- */

      if (m === 'GET' && pathname === '/api/v1/state') {
        const full = state.buildFull(getSlots());
        /* 这个页面刚拿走最新房间表，之后可以给它推房间增量了 */
        if (ctx.onFullServed) ctx.onFullServed();

        /* ★ 能耗「去年基准」与 /api/v1/energy/summary 同源（r8b）：
         * state 基线里那份 lastYearMonthly/lastMonthUse/lastYearToday 是出厂演示常量，
         * 归档导入的真实基准只写进了 energy-daily.json / energy-baseline.json。
         * 以前靠前端 ZM() 用 summary.baseline 覆盖内存，一旦 configured 判定失败或
         * summary 拉取失败就退回演示值（月节能页「去年同期」显示 4930 而非 41857）。
         * 现在后端直接把同一份基准塞进 state.energy，两条接口彻底一致，不依赖前端覆盖。
         * 只在真实模式（serial/tcp）覆盖；sim 保留出厂演示值（演示画面要用常量）。 */
        try {
          const mode = (cfg && cfg.transport && cfg.transport.mode) || 'sim';
          if (mode !== 'sim' && full && full.energy) {
            const b = buildEnergySummary({
              cfg, energy: ctx.energy, baselineState,
              dataDir: resolveServerPath((cfg.store && cfg.store.dir) || 'data')
            }).baseline || {};
            if (Array.isArray(b.lastYearMonthly) && b.lastYearMonthly.length === 12 &&
                b.lastYearMonthly.every(x => typeof x === 'number' && isFinite(x))) {
              full.energy.lastYearMonthly = b.lastYearMonthly.slice();
            }
            if (typeof b.lastMonthUse === 'number' && isFinite(b.lastMonthUse)) {
              full.energy.lastMonthUse = b.lastMonthUse;
            }
            if (typeof b.lastYearToday === 'number' && isFinite(b.lastYearToday)) {
              full.energy.lastYearToday = b.lastYearToday;
            }
          }
        } catch (e) { /* 读归档失败不影响主流程，退回基线演示值 */ }

        return ok(res, full);
      }

      if (m === 'GET' && pathname === '/api/v1/leaves') {
        const slots = getSlots();
        return ok(res, {
          ts: new Date().toISOString(),
          sort: cfg.leaves.sort,
          count: cfg.leaves.count,
          nodes: store.nodes,
          /* slots 是"上屏顺序"的 8 片；raw 是全量在册叶子（可能多于 8 片） */
          slots,
          raw: store.raw()
        });
      }

      /* 实测能耗累计（EnergyMeter）：按 PLC 功率积分的 todayUse / monthUse / monthlyUse。
         PLC 未启用时也返回（source: 'none'，全 0），前端据此把演示数组换成"真实零账本"。 */
      if (m === 'GET' && pathname === '/api/v1/energy/summary') {
        /* 判定结论（哪块能显示、哪块显示 --）放在后端算，前端只按 view.* 渲染。
           顶层仍保留 todayUse/monthUse/monthlyUse 旧字段，语义不变（sim 下 = 演示常量）。 */
        return ok(res, Object.assign({ ok: true }, buildEnergySummary({
          cfg,
          energy: ctx.energy,
          baselineState,
          dataDir: resolveServerPath((cfg.store && cfg.store.dir) || 'data')
        })));
      }

      /* 逐日能耗记录（r9i）：归档里的逐日 kWh + 今天实时值，给「节能数据管理」页的表格。
         数据源与去年基准是同一份 energy-daily.json —— 这里只是把已归档的记录摊开看。 */
      if (m === 'GET' && pathname === '/api/v1/energy/daily') {
        const dataDir = resolveServerPath((cfg.store && cfg.store.dir) || 'data');
        const arch = loadArchive(dataDir);
        /* 新的在前；最多回 400 条（够看一年多，再多说明该出月报了） */
        const dayKeys = Object.keys(arch.days || {}).sort().reverse().slice(0, 400);
        const days = dayKeys.map(k => ({ date: k, kwh: arch.days[k] }));
        const sum = ctx.energy ? ctx.energy.summary() : null;
        const today = (sum && sum.day)
          ? { date: sum.day, kwh: sum.todayUse, live: true, accountingMode: sum.accountingMode,
            trusted: sum.lastTrusted, gapEvents: sum.gapEvents, gapHours: sum.gapHours,
            droppedEstimateKwh: sum.droppedEstimateKwh, counterResets: sum.counterResets, counterJumps: sum.counterJumps }
          : null;
        return ok(res, {
          ok: true,
          days,
          today,
          archive: {
            dayCount: Object.keys(arch.days || {}).length,
            monthCount: Object.keys(arch.months || {}).length,
            exists: arch.exists,
            error: arch.error || null,
          },
          note: '逐日记录由服务跨天运行时自动归档（0 点后写前一天）；kwh=null 表示当天无运行数据',
          ts: new Date().toISOString(),
        });
      }

      /* 能耗核对（r9j）—— 方法 A 的自动化：系统积分 vs 变频器内置累计器。
         两边同源（功率都是变频器测的），积分的人不同；对得上 = 我们"功率×时间"的记账方法没问题。
         基准点落 data/energy-audit.json；变频器度数 16 位寄存器会回绕、变频器断电会清零，
         出现"当前 < 基准"的台自动排除并注明，绝不拿缺口的数硬算。 */
      if (pathname === '/api/v1/energy/audit') {
        const dataDir = resolveServerPath((cfg.store && cfg.store.dir) || 'data');
        const auditFile = dataDir + '/energy-audit.json';
        const readBase = () => {
          try { return JSON.parse(readFileSync(auditFile, 'utf8')); }
          catch (e) { return null; }
        };
        const grabVfd = () => {
          const per = [];
          const factors = (cfg.energy && cfg.energy.counter) || {};
          const factorSignature = [factors.energyKwhFactor, factors.energyMwhFactor, factors.energyGwhFactor].join('|');
          for (let d = 1; d <= 8; d++) {
            const kwh = ctx.modbus ? ctx.modbus.values.get(`cab${d}.energyKwh`) : null;
            const mwh = ctx.modbus ? ctx.modbus.values.get(`cab${d}.energyMwh`) : null;
            const gwh = ctx.modbus ? ctx.modbus.values.get(`cab${d}.energyGwh`) : null;
            const tag = (DEVICES[d - 1] && DEVICES[d - 1].tag) || ('cab' + d);
            const ok = [kwh, mwh, gwh].every(v => v && v.ok && Number.isFinite(v.value) && v.value >= 0);
            const total = ok
              ? kwh.value * factors.energyKwhFactor + mwh.value * factors.energyMwhFactor + gwh.value * factors.energyGwhFactor
              : null;
            per.push({ dev: d, tag, ok, kwh: total, registers: { energyKwh: kwh && kwh.ok ? kwh.value : null,
              energyMwh: mwh && mwh.ok ? mwh.value : null, energyGwh: gwh && gwh.ok ? gwh.value : null } });
          }
          per.factorSignature = factorSignature;
          return per;
        };
        const grabSys = () => {
          const sum = ctx.energy ? ctx.energy.summary() : null;
          const arch = loadArchive(dataDir);
          let archSum = 0, archCount = 0;
          for (const k of Object.keys(arch.days || {})) {
            const v = arch.days[k];
            if (typeof v === 'number' && isFinite(v)) { archSum += v; archCount++; }
          }
          return {
            sysKwh: Math.round(((sum ? sum.todayUse : 0) + archSum) * 100) / 100,
            todayUse: sum ? sum.todayUse : 0,
            day: sum ? sum.day : null,
            archCount,
            trusted: sum && sum.view ? sum.view.trusted : null,
            accountingMode: sum && sum.accountingMode || 'power-integral',
            gapEvents: sum && sum.gapEvents || 0,
            gapHours: sum && sum.gapHours || 0,
            droppedEstimateKwh: sum && sum.droppedEstimateKwh || 0,
          };
        };

        if (m === 'GET') {
          const sys = grabSys();
          const per = grabVfd();
          const valid = per.filter(p => p.ok);
          const vfdSum = Math.round(valid.reduce((a, p) => a + p.kwh, 0) * 100) / 100;
          const base = readBase();
          let delta = null;
          const factorsMatch = !!(base && base.factorSignature === per.factorSignature);
          if (base && factorsMatch) {
            const scale = Number(base.vfdScale) || 1;
            const bad = [], usable = [];
            for (const b of (base.vfd || [])) {
              const now = valid.find(p => p.dev === b.dev);
              if (!now || !now.ok) { bad.push({ dev: b.dev, why: '当前读不到该台度数' }); continue; }
              if (now.kwh < b.kwh) { bad.push({ dev: b.dev, why: '度数回落（16 位计数器回绕或变频器断电清零）' }); continue; }
              usable.push({ dev: b.dev, dVfd: Math.round((now.kwh - b.kwh) * scale * 100) / 100 });
            }
            const vfdDelta = Math.round(usable.reduce((a, p) => a + p.dVfd, 0) * 100) / 100;
            const sysDelta = Math.round(Math.max(0, sys.sysKwh - base.sysKwh) * 100) / 100;
            delta = {
              since: base.at,
              days: Math.round((Date.now() - new Date(base.at).getTime()) / 86400000 * 10) / 10,
              sysDelta, vfdDelta,
              deviationPct: vfdDelta > 0 ? Math.round((sysDelta - vfdDelta) / vfdDelta * 1000) / 10 : null,
              usedDevs: usable.map(p => p.dev),
              excluded: bad,
              vfdScale: scale,
            };
          }
          return ok(res, {
            ok: true,
            now: { sys, vfdSum, vfdValid: valid.length, vfdTotal: 8, per },
            baseline: base ? { at: base.at, sysKwh: base.sysKwh, vfdScale: base.vfdScale,
              factorSignature: base.factorSignature,
              factorsMatch,
              vfdSum: Math.round((base.vfd || []).reduce((a, p) => a + p.kwh, 0) * 100) / 100 } : null,
            delta,
            guide: { goodMin: -3, goodMax: 3, hint: '系统账与变频器账相差超过 3% 时检查三个累计度数倍率、掉线记录和变频器是否清零。表底模式会自动识别回退和异常跳变。' },
            ts: new Date().toISOString(),
          });
        }

        if (m === 'POST') {
          const denied = requireRole(req, 'operator'); // r9l：记核对基准点 = 运营操作
          if (denied) return deny(res, req, denied);
          const body = await readBody(req);
          if (body && body.clear === true) {
            try { unlinkSync(auditFile); } catch (e) { /* 本来就没有 */ }
            return ok(res, { ok: true, cleared: true });
          }
          const sys = grabSys();
          const per = grabVfd();
          const okDevs = per.filter(p => p.ok);
          if (!okDevs.length) return fail(res, 400, '变频器度数一台都读不到，无法记录基准点（先确认 PLC 在线）');
          const rec = {
            at: new Date().toISOString(),
            sysKwh: sys.sysKwh,
            vfd: okDevs.map(p => ({ dev: p.dev, kwh: p.kwh })),
            factorSignature: per.factorSignature,
            vfdScale: Number(body && body.vfdScale) || 1,
            note: (body && body.note) ? String(body.note).slice(0, 200) : '',
          };
          try { writeFileSync(auditFile, JSON.stringify(rec, null, 2), 'utf8'); }
          catch (e) { return fail(res, 500, '基准点写盘失败：' + e.message); }
          return ok(res, { ok: true, saved: rec });
        }
      }

      /* 风柜增删表单要用的「可选项」：现有风柜、空闲编号、叶子与 PLC 设备的占用情况。
         页面不再自己拼清单 —— 加了一台柜、停用了一片叶子，下拉里立刻跟着变。 */
      if (m === 'GET' && pathname === '/api/v1/cabinets/meta') {
        const full = state.buildFull(getSlots());
        const cabs = full.cabinets || [];
        const ports = state.ports || [];
        const leafCount = cfg.leaves.count | 0;
        const devCount = DEVICES.length;
        /* 叶子 / PLC 设备的当前占用：同一个号只能一台电机用（重复用会显示同一路数据） */
        const leafUsed = ports.filter(p => p.leaf != null).map(p => {
          const c = cabs.find(x => x.id === p.cabId);
          return { leaf: p.leaf, fan: p.fanId, cab: p.cabId, cabName: c ? c.name : p.cabId, which: p.which };
        });
        const plcUsed = ports.filter(p => p.plc != null).map(p => {
          const c = cabs.find(x => x.id === p.cabId);
          const d = DEVICES[p.plc - 1];
          return { plc: p.plc, tag: d ? d.tag : '', fan: p.fanId, cab: p.cabId, cabName: c ? c.name : p.cabId, which: p.which };
        });
        return ok(res, {
          ok: true,
          max: MAX_CABINETS,
          count: cabs.length,
          canAdd: cabs.length < MAX_CABINETS,
          cabinets: cabs.map(c => ({ id: c.id, name: c.name, area: c.area, inlet: c.inlet, outlet: c.outlet })),
          spareTag: spareTagOf(cabs, full.fans || []),
          leaves: { count: leafCount, used: leafUsed },
          plc: { count: devCount, devices: DEVICES.map(d => ({ id: d.id, tag: d.tag })), used: plcUsed },
          zones: zoneSlots(cfg)
        });
      }

      if (m === 'GET' && pathname === '/api/v1/health') {
        let ports = [];
        /* 单通道 serial，或多渠道里配了启用的 serial 渠道，都把本机串口列表给出去 */
        const anySerial = cfg.transport.mode === 'serial' ||
          (Array.isArray(cfg.channels) &&
            cfg.channels.some(c => c && c.enabled !== false && c.mode === 'serial'));
        if (anySerial) ports = await listSerialPorts();
        return ok(res, {
          ts: new Date().toISOString(),
          server: { uptimeSec: Math.round(process.uptime()), node: process.version, pid: process.pid },
          /* r9d：模拟维度解耦 —— kind 描述的是「叶子链路」实际用的 transport；
             plcSim / leafSim 显式告诉前端哪一侧是模拟（顶栏徽标与「模拟」标用）。
             mode=sim 时两者都 true（全模拟，向后兼容）。 */
          transport: collector.transport
            ? {
                ...collector.transport.describe(),
                plcSim: (cfg.transport && cfg.transport.mode) === 'sim' || (cfg.sim && cfg.sim.plc === true),
                leafSim: (cfg.transport && cfg.transport.mode) === 'sim' || (cfg.sim && cfg.sim.leaves === true),
              }
            : null,
          collector: collector.status(),
          channels: collector.channelsInfo ? collector.channelsInfo() : null,
          store: store.health(),
          serialPorts: ports,
          modbus: modbus ? { enabled: true, stats: { ...modbus.stats } } : { enabled: false },
          linkage: linkage ? linkage.status() : { enabled: false },
          wsClients: ctx.wsCount ? ctx.wsCount() : 0
        });
      }

      /* ---------------- Modbus TCP：点位表 / 健康 / 写 ---------------- */

      if (m === 'GET' && pathname === '/api/v1/modbus/health') {
        if (!modbus) {
          return ok(res, { enabled: false, reason: 'Modbus 通道未启用（config.modbus.enabled=0）' });
        }
        return ok(res, {
          enabled: true,
          stats: { ...modbus.stats },
          points: modbus.describePoints(),
          writable: modbus.stats.writable,
          doWritable: modbus.stats.doWritable,
          writeEnabled: modbus.stats.writeEnabled,
          doWriteEnabled: modbus.stats.doWriteEnabled,
        });
      }

      /* 点位表：表定义 + 当前值 + 元数据（控制逻辑 / 歧义清单 / 分组）+ 改动层。
         即使 modbus 未启用也照常返回（值标 ok=false），现场可先离线核对表对不对。 */
      if (m === 'GET' && pathname === '/api/v1/modbus/points') {
        const meta = pointMeta || {};
        const edits = pointEdits || loadEdits();
        const points = modbus ? modbus.describePoints() : (cfg.modbus.points || BUILTIN_POINTS).map(
          (p) => ({ ...p, ok: false, error: 'Modbus 通道未启用，未采集' })
        );
        const stats = cfg.modbus.pointStats || {
          total: points.length,
          builtin: points.filter((p) => p.origin === 'builtin').length,
          edited: points.filter((p) => p.origin === 'edited').length,
          custom: points.filter((p) => p.origin === 'custom').length,
          disabled: (edits.disabled || []).length,
          writable: points.filter((p) => (p.rw || 'R') === 'R/W').length,
        };
        return ok(res, {
          ok: true,
          enabled: Boolean(modbus),
          addrBase: cfg.modbus.addrBase,
          boolFc: `0x0${cfg.modbus.boolFc}`,
          writeEnabled: cfg.modbus.writeEnabled,
          verifyWrite: cfg.modbus.verifyWrite,
          source: { host: cfg.modbus.host, port: cfg.modbus.port, unit: cfg.modbus.unit, pollMs: cfg.modbus.pollMs },
          stats: modbus ? { ...modbus.stats } : null,
          count: points.length,
          pointStats: stats,
          edits: {
            custom: edits.custom ?? [],
            overrides: edits.overrides ?? {},
            disabled: edits.disabled ?? [],
            updatedAt: edits.updatedAt ?? null,
            note: edits.note ?? '',
          },
          meta: {
            groups: [
              { id: 'bool', name: '布尔反馈（DI）' },
              { id: 'do', name: 'DO 输出' },
              { id: 'elec', name: '电气量' },
              { id: 'zone-measure', name: '区域最高温湿' },
              { id: 'zone-param', name: '区域控制参数' },
              { id: 'global', name: '全局参数' },
              { id: 'custom', name: '自定义' },
            ],
            types: ['bit', 'u16', 'i16', 'u32', 'i32', 'f32'],
            wordOrders: ['ABCD', 'BADC', 'CDAB', 'DCBA'],
            controlLogic: meta.CONTROL_LOGIC || [],
            ambiguous: meta.AMBIGUOUS || [],
            typos: meta.TYPOS || [],
          },
          reserved: meta.RESERVED_WINDOWS || [],
          knownGaps: meta.KNOWN_GAPS || [],
          points,
        });
      }

      /* 点位表维护（网页「点位表」页）：加设备 / 改地址 / 停用，落 data/modbus-points.json */
      if (m === 'POST' && pathname === '/api/v1/modbus/points') {
        const denied = checkWriteToken(req);
        if (denied) return deny(res, req, denied);
        const body = await readBody(req);
        if (!body) return fail(res, 400, '请求体需要是 JSON 对象');

        const cur = pointEdits || loadEdits();
        const edits = {
          note: body.note ?? cur.note ?? '',
          custom: Array.isArray(cur.custom) ? [...cur.custom] : [],
          overrides: { ...(cur.overrides ?? {}) },
          disabled: Array.isArray(cur.disabled) ? [...cur.disabled] : [],
        };

        const action = String(body.action ?? 'replace').toLowerCase();
        const addrBase = cfg.modbus.addrBase;
        const boolFc = cfg.modbus.boolFc;
        const findCustom = (key) => edits.custom.findIndex((p) => String(p.key) === String(key));

        if (action === 'reset') {
          edits.custom = [];
          edits.overrides = {};
          edits.disabled = [];
          edits.note = '';
        } else if (action === 'add' || action === 'update') {
          const n = normalizePoint(body.point ?? {}, { addrBase, boolFc });
          if (!n.ok) return fail(res, 400, `点位校验不通过：${n.errors.join('；')}`, { code: 'BAD_POINT' });
          const p = n.point;
          const i = findCustom(p.key);
          if (i >= 0) edits.custom[i] = p;
          else edits.custom.push(p);
          edits.disabled = edits.disabled.filter((k) => String(k) !== p.key);
        } else if (action === 'remove') {
          const key = String(body.key ?? '');
          const i = findCustom(key);
          if (i >= 0) edits.custom.splice(i, 1);
          delete edits.overrides[key];
          edits.disabled = edits.disabled.filter((k) => String(k) !== key);
        } else if (action === 'disable') {
          const key = String(body.key ?? '');
          if (key && !edits.disabled.includes(key)) edits.disabled.push(key);
        } else if (action === 'enable') {
          const key = String(body.key ?? '');
          edits.disabled = edits.disabled.filter((k) => String(k) !== key);
        } else if (action === 'replace') {
          if (Array.isArray(body.custom)) edits.custom = body.custom;
          if (body.overrides && typeof body.overrides === 'object') {
            const ov = {};
            for (const [k, v] of Object.entries(body.overrides)) {
              if (!v || typeof v !== 'object') continue;
              const one = { ...v };
              if ('remark' in one) one.remark = String(one.remark ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
              /* 网页表单给的全是字符串（"90"）。直接盖到点位上会让 min/max/scale 变字符串，
                 前面写点位的越界判断、页面上的步长/位数就都按字符串来算了。
                 这里统一转数字；转不动的当"没改"，不把脏值写进点位表。 */
              for (const nk of ['noRaw', 'fc', 'scale', 'min', 'max', 'zone', 'device']) {
                if (!(nk in one)) continue;
                const raw = one[nk];
                if ((nk === 'min' || nk === 'max') && (raw === '' || raw === null)) { one[nk] = null; continue; }
                const n = Number(raw);
                if (Number.isFinite(n)) one[nk] = n;
                else delete one[nk];
              }
              ov[String(k)] = one;
            }
            edits.overrides = ov;
          }
          if (Array.isArray(body.disabled)) edits.disabled = body.disabled;
        } else {
          return fail(res, 400, `不支持的 action：${action}（用 add/update/remove/disable/enable/reset/replace）`, { code: 'BAD_ACTION' });
        }

        /* 自定义点位也要过一遍校验，坏数据不许落盘 */
        const bad = [];
        const custom = [];
        for (const c of edits.custom) {
          const n = normalizePoint(c, { addrBase, boolFc });
          if (!n.ok) bad.push(`${c?.key ?? '?'}: ${n.errors.join('；')}`);
          else custom.push(n.point);
        }
        if (bad.length) return fail(res, 400, `点位校验不通过：${bad.join(' | ')}`, { code: 'BAD_POINT' });
        edits.custom = custom;

        /* key 重复检查 */
        const seen = new Set();
        const dup = [];
        for (const c of edits.custom) {
          if (seen.has(c.key)) dup.push(c.key);
          seen.add(c.key);
        }
        if (dup.length) return fail(res, 400, `点位标识重复：${[...new Set(dup)].join('、')}`, { code: 'DUP_KEY' });

        const saved = saveEdits(edits);
        syncPointEdits(saved);
        const applied = applyPoints ? applyPoints(edits) : applyEdits(BUILTIN_POINTS, edits, { addrBase });
        /* 点位表变了，采集器下一轮按新表读；若通道开着，这里清一次旧值避免残留 */
        if (modbus) modbus.values.clear();
        log.info(`点位表已更新：共 ${applied.stats.total} 条（新增 ${applied.stats.custom}，改过 ${applied.stats.edited}，停用 ${applied.stats.disabled}）`);
        return ok(res, { ok: true, saved: true, stats: applied.stats, updatedAt: saved.updatedAt });
      }

      if (m === 'POST' && pathname === '/api/v1/modbus/points/reset') {
        const denied = checkWriteToken(req);
        if (denied) return deny(res, req, denied);
        const saved = saveEdits({ note: '', custom: [], overrides: {}, disabled: [] });
        syncPointEdits(saved);
        const applied = applyPoints ? applyPoints({ note: '', custom: [], overrides: {}, disabled: [] }) : applyEdits(BUILTIN_POINTS, { custom: [], overrides: {}, disabled: [] }, { addrBase: cfg.modbus.addrBase });
        if (modbus) modbus.values.clear();
        log.info(`点位表改动已清空，恢复为内置 ${applied.stats.total} 条`);
        return ok(res, { ok: true, reset: true, stats: applied.stats });
      }

      /* 写单个点位（DO 输出 / 区域参数）。点位表里标 R/W 才能写，还受写开关 / 范围 / 回读闸门约束 */
      if (m === 'POST' && pathname === '/api/v1/modbus/write') {
        const denied = requireRole(req, 'operator'); // r9l：写 PLC（调频/DO）= 运营操作
        if (denied) return deny(res, req, denied);
        if (!modbus) return fail(res, 400, 'Modbus 通道未启用', { code: 'MODBUS_DISABLED' });
        const b = await readBody(req);
        if (!b || typeof b.key !== 'string') return fail(res, 400, '需要 { key, value }');
        try {
          const r = await modbus.writePoint(b.key, b.value, { verify: b.verify });
          return ok(res, r);
        } catch (e) {
          /* 写失败旧版回 HTTP 200 + body ok:false：脚本 / 现场只看状态码，会当成"写成功"。
             body 字段不变（ok:false + error），只把状态码改成 409。 */
          return fail(res, 409, e.message, { code: 'WRITE_FAILED', ok: false });
        }
      }

      /* ---------------- 温湿度联动上报 ---------------- */

      if (m === 'GET' && pathname === '/api/v1/linkage/status') {
        return ok(res, linkage ? linkage.status() : {
          enabled: false,
          reason: '联动上报未启用（config.linkage.enabled=0）',
        });
      }

      /* 温度上限：读当前值 / 写（写会同时下发到 PLC 的「控制温度设置」） */
      if (m === 'GET' && pathname === '/api/v1/linkage/limits') {
        const limits = linkage ? linkage.limits() : {};
        return ok(res, { limits, defaultLimit: 27, range: { min: 10, max: 40, step: 0.1, unit: '℃' } });
      }

      if (m === 'POST' && pathname === '/api/v1/linkage/limits') {
        const denied = requireRole(req, 'operator'); // r9l：阈值设定 = 运营操作
        if (denied) return deny(res, req, denied);
        if (!linkage) return fail(res, 400, '联动上报未启用（config.linkage.enabled=0），不能设置温度上限', { code: 'LINKAGE_DISABLED' });
        const b = await readBody(req);
        /* 空 body 以前会让 String(b.zone) 抛 TypeError，被外层兜成 500 —— 报错方向完全是误导 */
        if (!b || typeof b !== 'object') return fail(res, 400, '请求体需要是 JSON 对象：{ zone: 区域号或 all, value: 温度上限 }');
        if (b.zone == null || String(b.zone).trim() === '') return fail(res, 400, '缺少 zone（区域号 1~4 或 all）', { code: 'BAD_ZONE' });
        const zone = String(b.zone).toLowerCase() === 'all' ? 'all' : Number(b.zone);
        if (zone !== 'all' && !isFinite(zone)) return fail(res, 400, 'zone 只支持区域号或 all', { code: 'BAD_ZONE' });
        const set = linkage.setLimit(zone, b.value);
        if (!set.ok) return fail(res, 400, set.error, { code: 'BAD_LIMIT' });
        let pushed = null;
        if (cfg.linkage.pushLimit && cfg.modbus.writeEnabled && modbus) {
          pushed = [];
          for (const z of set.changed) {
            pushed.push(await linkage.pushLimit(z, set.value));
          }
        }
        log.info(`温度上限已更新：区域 ${set.changed.join('、')} = ${set.value}℃` +
          (pushed ? `（下发 ${pushed.filter((p) => p.ok).length}/${pushed.length} 成功）` : '（未下发到 PLC）'));
        return ok(res, { ok: true, limits: set.limits, changed: set.changed, value: set.value, pushed });
      }

      /* 前端「参数设置」页改温度设定 → 回写：8 房间两两合并成 4 区域上限，写 PLC 控制温度设置 */
      if (m === 'POST' && pathname === '/api/v1/linkage/temp-set') {
        const denied = requireRole(req, 'operator'); // r9l：温度设定 = 运营操作
        if (denied) return deny(res, req, denied);
        if (!linkage) return fail(res, 400, '联动上报未启用', { code: 'LINKAGE_DISABLED' });
        const b = await readBody(req);
        const r = await linkage.syncRoomSet(b && b.roomSet);
        if (!r.ok) return fail(res, 400, r.error, { code: 'BAD_ROOMSET' });
        return ok(res, r);
      }

      if (m === 'GET' && pathname === '/api/v1/history') {
        const dateKey = url.searchParams.get('date') || '';
        const sid = url.searchParams.get('sid');
        const limit = Math.max(0, Math.min(20000, Number(url.searchParams.get('limit')) || 500));
        /* date 会被直接拼成文件名（acq/store.js:217 的 'history-' + dateKey + '.ndjson'），
           不白名单的话 ?date=../../x 能把任意 .ndjson 读走。 */
        if (dateKey && !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
          return fail(res, 400, 'date 需要是 YYYY-MM-DD 格式', { code: 'BAD_DATE' });
        }
        if (sid != null && sid !== '') {
          return ok(res, { sid: Number(sid), items: store.historyOf(Number(sid), limit) });
        }
        const key = dateKey || new Date().toISOString().slice(0, 10);
        return ok(res, { date: key, items: store.readHistoryFile(key, limit) });
      }

      /* 运行设置页要的是「字段元数据 + 当前值 + 备份列表」；
         老的 config / defaults 两个字段保留，避免动到已有调用方 */
      /* ---------------- 运行设置：叶子数据模拟（内置模拟从站） ---------------- */

      if (pathname === '/api/v1/sim/leaves') {
        const dir = resolveServerPath(cfg.store.dir || 'data');
        /* 找出所有 sim 渠道（含单渠道模式）里正在跑的模拟从站 */
        const simCols = () => ((ctx.collector && ctx.collector.list) || [])
          .filter(c => c.cfg && c.cfg.transport && c.cfg.transport.mode === 'sim'
            && c.transport && Array.isArray(c.transport.__leaves));

        if (m === 'GET') {
          return ok(res, {
            ok: true,
            mode: (cfg.transport && cfg.transport.mode) || 'sim',
            channels: simCols().length,
            overrides: loadOverrides(dir),
            live: simCols().flatMap(c => c.transport.__leaves.map(L => ({
              sid: L.sid,
              temp: L.temp,
              humidity: L.humidity,
              co2: L.co2,
              battery: L.battery,
              disabled: !!L.__disabled,
            }))),
          });
        }

        if (m === 'PUT' || m === 'POST') {
          const denied = requireRole(req, 'admin'); // r9l：改模拟数据 = 管理员
          if (denied) return deny(res, req, denied);
          const b = await readBody(req) || {};
          const n = normalizeOverrides(b.leaves);
          if (n.error) return fail(res, 400, n.error);
          if (!saveOverrides(dir, n.list)) return fail(res, 500, 'sim-leaves.json 写盘失败');
          const cols = simCols();
          cols.forEach(c => {
            applyOverrides(c.transport.__leaves, n.list);
            if (c.transport.__rebuildTables) c.transport.__rebuildTables();
          });
          log.info('[模拟] 叶子数据已更新并应用（' + n.list.length + ' 条覆盖 / ' + cols.length + ' 条 sim 渠道）');
          return ok(res, {
            ok: true,
            applied: n.list.length,
            channels: cols.length,
            overrides: n.list,
            live: cols.flatMap(c => c.transport.__leaves.map(L => ({
              sid: L.sid, temp: L.temp, humidity: L.humidity, co2: L.co2, battery: L.battery, disabled: !!L.__disabled,
            }))),
          });
        }
      }

      /* ---------------- 群控总逻辑：自动调频策略引擎 ---------------- */

      if (pathname === '/api/v1/auto') {
        if (!ctx.auto) return fail(res, 400, '自动调频引擎未创建（Modbus 通道未启用？）', { code: 'AUTO_OFF' });

        if (m === 'GET') {
          return ok(res, {
            ok: true,
            ...ctx.auto.status(),
            live: ctx.store ? ctx.store.slots() : [],
            gates: {
              modbusConnected: !!(ctx.modbus && ctx.modbus.stats && ctx.modbus.stats.connected),
              writeEnabled: !!cfg.modbus.writeEnabled,
              leafLinkOpen: !!(ctx.collector && ctx.collector.transport && ctx.collector.transport.isOpen),
            },
          });
        }

        if (m === 'PUT' || m === 'POST') {
          const denied = requireRole(req, 'operator'); // r9l：调频引擎开关/参数 = 运营操作
          if (denied) return deny(res, req, denied);
          const b = await readBody(req) || {};
          if (!b.conf || typeof b.conf !== 'object') return fail(res, 400, '需要 { conf: {...} }');
          const conf = ctx.auto.setConf(b.conf);
          return ok(res, { ok: true, conf, status: ctx.auto.status() });
        }
      }

      if (m === 'POST' && pathname === '/api/v1/auto/run') {
        const denied = requireRole(req, 'operator'); // r9l：手动执行一轮 = 运营操作
        if (denied) return deny(res, req, denied);
        if (!ctx.auto) return fail(res, 400, '自动调频引擎未创建', { code: 'AUTO_OFF' });
        const r = await ctx.auto.runOnce(true);
        return ok(res, { ok: true, ...r, status: ctx.auto.status() });
      }

      if (m === 'GET' && pathname === '/api/v1/config') {
        const slots = servedSlotCount();
        const schema = schemaWithSlots(slots);
        const flat = flatten(cfg, schema);
        /* 槽位键的取值器：cfg.channels 是数组，flatten 的 "channels.c1.xxx" 字符串路径
           取不到（数组要用数字下标）—— 这里按 cN → channels[N-1] 手工走剩余路径 */
        const slotVal = (key) => {
          const mm = /^channels\.c(\d+)\.(.+)$/.exec(key);
          if (!mm) return undefined;
          let cur = (cfg.channels || [])[Number(mm[1]) - 1];
          for (const p of mm[2].split('.')) {
            if (cur == null || typeof cur !== 'object') { cur = undefined; break; }
            cur = cur[p];
          }
          return cur;
        };
        const values = {};
        Object.keys(flat).forEach(k => {
          const f = fieldOf(k);
          if (!f) return;
          const sv = slotVal(k);
          const raw = sv === undefined ? flat[k] : sv;
          /* 口令类字段不回显明文：display() 只做格式化、不脱敏，掩码在这里统一给 */
          if (f.type === 'password') values[k] = maskToken(raw);
          else values[k] = display(f, raw);
        });
        /* 渠道数量与备用槽的默认值：flatten 只会按路径取值（cfg.channels 是数组，取不到 count），
           这里手工注入 —— 备用槽给一组能直接改的默认（tcp / 8899），现场不用凭空猜 */
        values['channels.count'] = Array.isArray(cfg.channels) ? cfg.channels.length : 0;
        for (let i = 1; i <= slots; i++) {
          if (!((cfg.channels || [])[i - 1])) {
            values['channels.c' + i + '.mode'] = 'tcp';
            values['channels.c' + i + '.tcp.port'] = 8899;
          }
        }
        return ok(res, {
          config: stripMetaMasked(cfg),
          defaults: stripMeta(loadDefaults()),
          schema,
          groups: GROUPS,
          values,
          file: USER_FILE,
          /* 只告诉页面"设没设口令"，口令本身不出去（system/info 早就有这个字段） */
          writeTokenSet: !!String((cfg.server && cfg.server.writeToken) || ''),
          backups: listBackups()
        });
      }

      if (m === 'GET' && pathname === '/api/v1/config/backups') {
        return ok(res, { items: listBackups() });
      }

      if (m === 'GET' && pathname === '/api/v1/serial/ports') {
        return ok(res, { items: await listSerialPorts() });
      }

      /* ---------------- 写：配置 ---------------- */

      if (m === 'PUT' && pathname === '/api/v1/config') {
        const patch = await readBody(req);
        if (!patch || typeof patch !== 'object') return fail(res, 400, '请求体需要是 JSON 对象');

        const warnings = [];
        const next = normalize(mergePatch(expandChannelSlots(dropMaskedToken(patch, warnings))), warnings);
        const changed = changedKeysOf(cfg, next);
        /* 只把"与出厂默认不同的部分"落盘，避免把内部字段写进文件 */
        saveUserConfig(Object.assign({}, cfg, next));

        Object.assign(cfg, next);
        ensurePoints();
        cfg.__warnings = warnings;
        const app = await applyChanged(changed, warnings);
        log.info('[配置] 已更新并落盘（' + changed.length + ' 项）' +
          (app.reopened ? ' · 已重开链路' : '') +
          (app.needRestart.length ? ' · 需重启：' + app.needRestart.join(', ') : ''));

        return ok(res, { ok: true, warnings, changed, ...app, config: stripMetaMasked(cfg) });
      }

      if (m === 'POST' && pathname === '/api/v1/serial/reopen') {
        const denied = requireRole(req, 'admin');
        if (denied) return deny(res, req, denied);
        try {
          await collector.reopen();
          return ok(res, { ok: true, msg: '串口已重开' });
        } catch (e) {
          return ok(res, { ok: false, error: e.message });
        }
      }

      /* ---------------- 运行设置：保存 / 回滚 / 重启 ---------------- */

      if (m === 'POST' && pathname === '/api/v1/config') {
        const denied = checkWriteToken(req);
        if (denied) return deny(res, req, denied);

        const b = await readBody(req) || {};
        const values = b.values && typeof b.values === 'object' ? b.values : b;
        if (!values || typeof values !== 'object') return fail(res, 400, '需要 { values: { 字段: 值 } }');

        const warnings = [];
        const patch = {};
        let onlyMasked = false;
        Object.keys(values).forEach(k => {
          const f = fieldOf(k);
          if (!f) { warnings.push('未登记的字段已忽略：' + k); return; }
          const v = coerce(f, values[k]);        /* 非法值直接抛，下面统一转成 400 */
          /* 页面把读到的掩码原样回传：那是"没改口令"，不能把掩码存成口令 */
          if (f.type === 'password' && String(v) === TOKEN_MASK) {
            onlyMasked = true;
            warnings.push('写接口口令未改动（收到的是掩码，已忽略）');
            return;
          }
          patch[k] = v;
        });
        if (!Object.keys(patch).length) {
          /* 只提交了掩码 = 口令没改（其余字段都被忽略）：当"无事发生"回执，不报 key 写错 */
          if (onlyMasked) {
            return ok(res, { ok: true, warnings, changed: 0, keys: [], needRestart: [], needReload: [], appliedHot: [] });
          }
          return fail(res, 400, '没有可保存的字段（是不是 key 写错了？）');
        }

        const backup = backupCurrent();
        const next = normalize(mergePatch(expandChannelSlots(unflatten(patch))), warnings);
        const changed = changedKeysOf(cfg, next);
        saveUserConfig(Object.assign({}, cfg, next));
        Object.assign(cfg, next);
        ensurePoints();
        cfg.__warnings = warnings;
        const app = await applyChanged(changed, warnings);
        log.info('[配置] 已保存 ' + changed.length + ' 项并落盘' +
          (backup ? '（备份 ' + backup + '）' : '') +
          (app.reopened ? ' · 已重开链路' : '') +
          (app.needRestart.length ? ' · 需重启：' + app.needRestart.join(', ') : ' · 已热生效') +
          (app.needReload.length ? ' · 需刷新页面：' + app.needReload.join(', ') : ''));

        return ok(res, {
          ok: true, warnings, backup, changed: changed.length, keys: changed, ...app,
          config: stripMetaMasked(cfg)
        });
      }

      if (m === 'POST' && pathname === '/api/v1/config/restore') {
        const denied = checkWriteToken(req);
        if (denied) return deny(res, req, denied);
        const b = await readBody(req) || {};
        const r = restoreBackup(b.name);
        log.info('[配置] 已从备份回滚：' + r.restored + '（需要重启才生效）');
        return ok(res, { ok: true, ...r, needRestart: true });
      }

      if (m === 'POST' && pathname === '/api/v1/system/restart') {
        const denied = checkWriteToken(req);
        if (denied) return deny(res, req, denied);
        log.info('[系统] 收到重启指令：200ms 后退出，常驻模式下看门狗 3 秒后自动拉起');
        ok(res, { ok: true, msg: '正在重启，约 5 秒后回来' });
        setTimeout(() => process.exit(0), 200);
        return;
      }

      if (m === 'GET' && pathname === '/api/v1/system/info') {
        return ok(res, {
          ok: true,
          pid: process.pid,
          node: process.version,
          uptimeSec: Math.round(process.uptime()),
          configFile: USER_FILE,
          transport: cfg.transport.mode,
          port: cfg.server.port,
          writeTokenSet: !!String((cfg.server && cfg.server.writeToken) || '')
        });
      }

      /* ---------------- 协议调试台 ---------------- */

      if (pathname.startsWith('/api/v1/debug/')) {
        const dbg = ctx.debug;
        if (!dbg) return fail(res, 501, '调试台未启用', { code: 'NOT_IMPLEMENTED' });

        if (m === 'GET' && pathname === '/api/v1/debug/status') {
          const slots = getSlots();
          return ok(res, {
            ...dbg.status(),
            ts: new Date().toISOString(),
            link: collector.status().link,
            rtu: collector.master ? { ...collector.master.stats } : null,
            /* 页面下半部分要显示叶子实时值 */
            leaves: slots.map(s => ({
              index: s.index, sid: s.sid, node: s.node,
              temp: s.temp, humidity: s.humidity, co2: s.co2, battery: s.battery,
              hb: s.hb, stale: !!s.stale
            }))
          });
        }

        if (m === 'POST' && pathname === '/api/v1/debug/mode') {
          const b = await readBody(req) || {};
          const want = String(b.mode || '');
          /* 停采集是有副作用的，要口令；恢复采集永远允许（安全方向） */
          if (want === 'manual') {
            const denied = checkWriteToken(req);
            if (denied) return deny(res, req, denied);
          }
          return ok(res, dbg.setMode(want, { by: b.by || 'page', reason: b.reason || '' }));
        }

        if (m === 'POST' && pathname === '/api/v1/debug/read') {
          const b = await readBody(req) || {};
          const what = String(b.what || 'once');
          /* 监听模式中允许手动读：应答由主站链路记一次，监听器在请求在途时自动让路（不重复） */
          dbg.touch();
          const t0 = Date.now();
          try {
            if (what === 'node') {
              const r = await collector.readNodeTableOnce();
              dbg.stats.reads++;
              return ok(res, { ok: true, what, ms: Date.now() - t0, hex: toHex(r.frame), nodes: r.nodes });
            }
            if (what === 'leaf') {
              const r = await collector.readLeafTableOnce();
              dbg.stats.reads++;
              return ok(res, { ok: true, what, ms: Date.now() - t0, hex: toHex(r.frame), count: r.map.length, map: r.map });
            }
            if (what === 'data') {
              const r = await collector.readLeafDataOnce(Number(b.start) || 1, Number(b.count) || 0);
              dbg.stats.reads++;
              return ok(res, { ok: true, what, ms: Date.now() - t0, hex: toHex(r.frame), records: r.records });
            }
            /* once：0x42 → 0x43 → 0x41，一步不落走一遍 */
            const r = await collector.readOnce();
            dbg.stats.reads++;
            return ok(res, {
              ok: true, what, ms: Date.now() - t0,
              steps: r.steps.map(s => ({ step: s.step, hex: toHex(s.frame), count: s.count != null ? s.count : (s.nodes || []).length })),
              records: r.records
            });
          } catch (e) {
            return ok(res, { ok: false, what, ms: Date.now() - t0, error: e.message });
          }
        }

        /* 下发任意一帧：两种写法
         *   { hex: '01 42 ...' }            十六进制（485 协议帧）
         *   { text: 'AT+TEMP?', crlf: true } ASCII 文本（AT 指令，默认补 \r\n）
         * 后者是给网关 / 无线模块下发 AT 用的 —— 那种口子收的是字符串不是二进制帧，
         * 让人手拼十六进制既没必要也容易错。 */
        if (m === 'POST' && pathname === '/api/v1/debug/send') {
          const denied = checkWriteToken(req);
          if (denied) return deny(res, req, denied);
          /* 监听模式中允许下发：同 /debug/read，应答由主站记一次，监听器在途时让路 */
          const b = await readBody(req) || {};

          let buf, asText = '';
          /* AT 指令默认走透传（回包是 ASCII，没有 CRC，常规成帧只会判超时） */
          const raw = b.raw !== false && (b.text != null && String(b.text).trim() !== '' ? true : !!b.raw);
          try {
            if (b.text != null && String(b.text).trim() !== '') {
              asText = String(b.text).replace(/\r?\n$/, '');
              buf = fromAscii(asText, { crlf: b.crlf !== false });
            } else {
              buf = fromHex(b.hex);
            }
          } catch (e) { return fail(res, 400, e.message); }

          dbg.touch();
          const t0 = Date.now();
          try {
            const r = await collector.sendRaw(buf, Number(b.waitMs) || undefined,
              { raw, settleMs: Number(b.settleMs) || 150 });
            dbg.stats.rawSends++;
            return ok(res, {
              ok: true, ms: Date.now() - t0, sent: toHex(buf), recv: toHex(r.frame), fc: r.fc,
              sentText: asText || asciiOf(buf), recvText: asciiOf(r.frame)
            });
          } catch (e) {
            return ok(res, { ok: false, ms: Date.now() - t0, sent: toHex(buf), sentText: asText || asciiOf(buf), error: e.message });
          }
        }

        if (m === 'POST' && pathname === '/api/v1/debug/poll') {
          const b = await readBody(req) || {};
          const act = String(b.action || '');
          /* off = 停掉周期轮询（有副作用，要口令）；on / once 不需要 */
          if (act === 'off') {
            const denied = checkWriteToken(req);
            if (denied) return deny(res, req, denied);
            return ok(res, dbg.setMode('manual', { by: 'page', reason: '调试台关闭周期轮询' }));
          }
          if (act === 'on') return ok(res, dbg.setMode('auto', { by: 'page', reason: '调试台恢复周期轮询' }));
          if (act === 'once') {
            /* 「催一次」：不管当前什么模式，立刻跑完整一轮 */
            dbg.touch();
            const t0 = Date.now();
            try {
              const recs = await collector.cycle();
              return ok(res, { ok: true, ms: Date.now() - t0, count: recs ? recs.length : 0 });
            } catch (e) {
              return ok(res, { ok: false, ms: Date.now() - t0, error: e.message });
            }
          }
          return fail(res, 400, 'action 只支持 on / off / once');
        }

        /* 监听模式（被动收）：{ on: true/false }。开启后所有渠道不发请求，
           设备主动上传的数据一来就成帧进轨迹/存档；关闭即恢复自动轮询。 */
        if (m === 'POST' && pathname === '/api/v1/debug/listen') {
          const b = await readBody(req) || {};
          const on = !(b.on === false || b.on === 'false' || b.on === 0);
          return ok(res, dbg.setListen(on));
        }

        if (m === 'GET' && pathname === '/api/v1/debug/trace') {
          const limit = Math.max(1, Math.min(2000, Number(url.searchParams.get('limit')) || 40));
          /* since：只回 seq 更大的（调试台 2 秒增量轮询用）——
             页面拿着上次看到的位置来，新到一帧就补一帧，不用整表重绘 */
          const since = Number(url.searchParams.get('since')) || 0;
          const all = dbg.trace.list(limit);
          const items = since > 0 ? all.filter(i => i.seq > since) : all;
          return ok(res, {
            items: items.map(i => ({ ...i, hex: i.hex })),
            count: dbg.trace.items.length,
            lastSeq: dbg.trace.seq,
            cleared: since > 0 && dbg.trace.seq < since       /* 缓冲被清过 → 页面该整表重来 */
          });
        }

        if (m === 'GET' && pathname === '/api/v1/debug/frames') {
          if (!ctx.frames) return fail(res, 501, '回包存档未启用', { code: 'NOT_IMPLEMENTED' });
          const date = url.searchParams.get('date') || '';
          /* limit=0 = 当天全部帧都要（一天最多也就几 MB，全量读没问题）；缺省仍按 2000 截 */
          const limRaw = Number(url.searchParams.get('limit'));
          const limit = Number.isFinite(limRaw) && limRaw >= 0 ? Math.min(50000, Math.floor(limRaw)) : 2000;
          const r = ctx.frames.read(date, limit);
          return ok(res, {
            items: r.items, total: r.total, file: r.file,
            keepDays: ctx.frames.keepDays,
            date: date || undefined
          });
        }

        if (m === 'POST' && pathname === '/api/v1/debug/trace/clear') {
          dbg.trace.clear();
          return ok(res, { ok: true });
        }
      }

      /* ---------------- 写：认证 ---------------- */

      if (m === 'POST' && pathname === '/api/v1/auth/login') {
        const b = await readBody(req) || {};
        const u = usersVerify(dataDir, String(b.username || ''), String(b.password || ''));
        if (!u) return fail(res, 401, '用户名或密码错误', { code: 'BAD_CREDENTIALS' });
        const token = crypto.randomBytes(24).toString('hex');
        tokens.set(token, { name: u.name, role: u.role, exp: Date.now() + (cfg.auth.tokenTtlMs || 43200000) });
        saveTokens();
        log.info('[账户] ' + u.name + '（' + u.role + '）登录');
        return ok(res, { token, user: { name: u.name, role: u.role } });
      }

      /* 屏幕键盘快捷开关（r9o 追加）：大屏「功能设置」旁边的开关用这个接口。
         只改本地输入行为，不涉及业务数据，和 /system/keyboard 一样不设权限；
         关闭后点输入框不再拉起键盘，再点一下开关即可打开（鼠标/触摸仍可用）。 */
      if (pathname === '/api/v1/system/screen-keyboard') {
        if (m === 'GET') {
          return ok(res, { ok: true, enabled: !(cfg.server && cfg.server.screenKeyboard === false) });
        }
        if (m === 'POST') {
          const b = await readBody(req);
          if (!b || typeof b.enabled !== 'boolean') {
            return fail(res, 400, '请求体需要是 { enabled: true/false }');
          }
          if (!cfg.server) cfg.server = {};
          cfg.server.screenKeyboard = b.enabled;
          try {
            saveUserConfig(Object.assign({}, cfg));
          } catch (e) {
            return fail(res, 500, '保存配置失败：' + (e.message || e));
          }
          log.info('[设置] 屏幕键盘' + (b.enabled ? '开启' : '关闭') + '（大屏快捷开关）');
          return ok(res, { ok: true, enabled: b.enabled });
        }
      }

      /* 触摸键盘（r9o）：工控机无物理键盘，点编辑框弹出 Windows 屏幕键盘（osk.exe）。
         无权限要求 —— 登录框本身也是编辑框，未登录就要能用。前端防抖 + 服务端防抖。
         r9o 修复：先查 osk 是否已在运行；已在运行只回 started:false，不再拉起第二个键盘窗口。 */
      if (m === 'POST' && pathname === '/api/v1/system/keyboard') {
        if (cfg.server && cfg.server.screenKeyboard === false) {
          return ok(res, { ok: true, started: false, note: '触摸键盘开关已关闭（设置页可打开）' });
        }
        const now = Date.now();
        if (now - kbLastAt < 1500) return ok(res, { ok: true, started: false, note: '刚弹过，防抖' });
        const oskRunning = () => {
          try {
            const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq osk.exe', '/FO', 'CSV', '/NH'], { windowsHide: true, encoding: 'utf8', timeout: 3000 });
            return /osk\.exe/i.test(String(out || ''));
          } catch (e) { return false; }
        };
        if (oskRunning()) {
          kbLastAt = now;
          return ok(res, { ok: true, started: false, note: '屏幕键盘已打开' });
        }
        kbLastAt = now;
        try {
          exec('osk.exe', { windowsHide: true });
          return ok(res, { ok: true, started: true });
        } catch (e) {
          return ok(res, { ok: true, started: false, note: '屏幕键盘启动失败：' + (e.message || e) });
        }
      }

      /* 说话人是谁：前端登录条据此显示角色（token 失效/未登录 = guest） */
      if (m === 'GET' && pathname === '/api/v1/auth/me') {
        const bear = String((req.headers.authorization || '')).replace(/^Bearer\s+/i, '');
        const tok = String(req.headers['x-auth-token'] || '') || bear;
        const rec = tok ? tokens.get(tok) : null;
        const valid = !!(rec && rec.exp > Date.now());
        return ok(res, {
          ok: true,
          role: roleOf(req),
          name: valid ? rec.name : null,
          authEnabled: !!(cfg.auth && cfg.auth.enabled === true),
        });
      }

      /* ---------------- 账户管理（r9l，仅管理员） ---------------- */

      if (pathname === '/api/v1/users') {
        const denied = requireRole(req, 'admin');
        if (denied) return deny(res, req, denied);
        if (m === 'GET') return ok(res, { ok: true, users: usersList(dataDir) });
        if (m === 'POST') {
          const b = await readBody(req) || {};
          const r = usersUpsert(dataDir, b.name, b.pwd, b.role);
          if (r.error) return fail(res, 400, r.error);
          log.info('[账户] 用户 ' + b.name + ' 已新增/更新（' + b.role + '）');
          return ok(res, { ok: true, users: usersList(dataDir) });
        }
      }

      const delUser = /^\/api\/v1\/users\/([^/]+)$/.exec(pathname);
      if (m === 'DELETE' && delUser) {
        const denied = requireRole(req, 'admin');
        if (denied) return deny(res, req, denied);
        const r = usersRemove(dataDir, decodeURIComponent(delUser[1]));
        if (r.error) return fail(res, 400, r.error);
        log.info('[账户] 用户 ' + decodeURIComponent(delUser[1]) + ' 已删除');
        return ok(res, { ok: true, users: usersList(dataDir) });
      }

      if (m === 'POST' && pathname === '/api/v1/auth/logout') {
        const t = (url.searchParams.get('token') || '') || String((req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
        if (t) { tokens.delete(t); saveTokens(); }
        return ok(res, { ok: true });
      }

      /* 本人修改密码（r9m）：原密码后端验哈希，前端 AuthPage 的「修改密码」按钮调用 */
      if (m === 'POST' && pathname === '/api/v1/users/change-pwd') {
        const b = await readBody(req) || {};
        const bear = String((req.headers.authorization || '')).replace(/^Bearer\s+/i, '');
        const tok = String(req.headers['x-auth-token'] || '') || bear;
        const rec = tok ? tokens.get(tok) : null;
        if (!(rec && rec.exp > Date.now())) {
          return fail(res, 401, '权限不足：修改密码请先登录', { code: 'FORBIDDEN' });
        }
        const r = usersChangePwd(dataDir, rec.name, b.oldPwd, b.newPwd);
        if (r.error) return fail(res, 400, r.error);
        log.info('[账户] ' + rec.name + ' 修改了密码');
        return ok(res, { ok: true });
      }

      /* ---------------- 写：告警 ----------------
       * 第 6 轮起告警由 alarm-engine.js 生成并落 data/alarms.json，所以确认动作必须
       * 改在引擎里（改 overlay 那套是"演示数据时代"的做法，引擎的 id 根本不在 overlay 里，
       * 现场会出现"点了确认、刷新后又变回未确认"）。没注入引擎时照旧走 overlay。 */

      const ackMatch = pathname.match(/^\/api\/v1\/alarms\/(\d+)\/ack$/);
      if (m === 'POST' && ackMatch) {
        const denied = requireRole(req, 'operator'); // r9l：确认告警 = 运营操作
        if (denied) return deny(res, req, denied);
        const id = Number(ackMatch[1]);
        if (state.alarmSource) {
          const done = state.alarmSource.ack(id);
          if (!done) return fail(res, 404, '告警 ' + id + ' 不存在或已自动恢复', { code: 'ALARM_GONE' });
          return ok(res, { ok: true, echo: { id, status: 1 } });
        }
        const list = state.overlay.alarms ? state.overlay.alarms : (baselineState.alarms || []).slice();
        const at = list.findIndex(a => a.id === id);
        if (at >= 0) list[at] = Object.assign({}, list[at], { status: 1 });
        state.mergeOverlay({ alarms: list });
        return ok(res, { ok: true, echo: { id, status: 1 } });
      }

      if (m === 'POST' && pathname === '/api/v1/alarms/ack-all') {
        const denied = requireRole(req, 'operator');
        if (denied) return deny(res, req, denied);
        if (state.alarmSource) {
          return ok(res, { ok: true, count: state.alarmSource.ackAll() });
        }
        const list = (state.overlay.alarms || baselineState.alarms || []).map(a => Object.assign({}, a, { status: 1 }));
        state.mergeOverlay({ alarms: list });
        return ok(res, { ok: true, count: list.length });
      }

      /* ---------------- 写：布局 / 偏好 ---------------- */

      if (m === 'PUT' && pathname === '/api/v1/layout') {
        const denied = requireRole(req, 'operator'); // r9l：保存布局 = 运营操作
        if (denied) return deny(res, req, denied);
        const b = await readBody(req);
        if (!b || typeof b !== 'object' || Array.isArray(b)) return fail(res, 400, '请求体需要是 JSON 对象');
        const warnings = [];
        /* 请求体本身就是「模块 → 矩形」一张表，套进 layout 段走同一套过滤 */
        const r = sanitizeOverlay({ layout: b }, warnings, 'layout');
        if (r.tooBig) return fail(res, 413, '布局数据过大（' + r.tooBig + ' > ' + r.limit + ' 字节）', { code: 'TOO_LARGE' });
        /* 一个合法矩形都没有（含空对象）时不报错：合并层本来就拒收空布局，
           前端首屏可能先发一次空表，维持改动前的"无事发生" */
        const kept = r.value.layout;
        state.mergeOverlay({ layout: kept });
        return ok(res, { ok: true, kept: Object.keys(kept), warnings });
      }

      if (m === 'PUT' && pathname === '/api/v1/state') {
        const b = await readBody(req);
        if (!b || typeof b !== 'object' || Array.isArray(b)) return fail(res, 400, '请求体需要是 JSON 对象');
        const warnings = [];
        const r = sanitizeOverlay(b, warnings, 'state');
        if (r.tooBig) return fail(res, 413, '偏好数据过大（' + r.tooBig + ' > ' + r.limit + ' 字节）', { code: 'TOO_LARGE' });
        state.mergeOverlay(r.value);
        return ok(res, { ok: true, warnings });
      }

      /* ---------------- 未实现：明确报 501，不假装成功 ---------------- */

      if (m === 'POST' && /^\/api\/v1\/motors\/[^/]+\/preset$/.test(pathname)) {
        return fail(res, 501, '预设功率下发本轮未接入（控制链路待接），已拒绝本次下发',
          { code: 'NOT_IMPLEMENTED', scope: '下一轮' });
      }
      /* ---------------- 写：风柜增删 ---------------- */

      if (m === 'POST' && pathname === '/api/v1/cabinets') {
        const denied = requireRole(req, 'operator');
        if (denied) return deny(res, req, denied);
        if (!cabinetStore) return fail(res, 501, '风柜改动层未启用（服务启动时没注入 store）', { code: 'NOT_ENABLED' });
        const b = await readBody(req);
        if (!b || typeof b !== 'object') return fail(res, 400, '请求体需要是 JSON 对象');

        const full = state.buildFull(getSlots());
        const cabs = full.cabinets || [];
        const fans = full.fans || [];
        const cabIn = b.cabinet && typeof b.cabinet === 'object' ? b.cabinet : null;
        if (!cabIn) return fail(res, 400, '缺少 cabinet');

        const cab = {
          id: strOf(cabIn.id, 24),
          name: strOf(cabIn.name, 24),
          area: strOf(cabIn.area, 24) || '待配置区域',
          /* 运行状态由采集值决定，这里先给 run（没数据时前端显示的是 --，不是"停机"） */
          state: 'run',
          inlet: strOf(cabIn.inlet, 24),
          outlet: strOf(cabIn.outlet, 24),
          airVolume: Math.max(0, numOf(cabIn.airVolume, 7600)),
          coilIn: numOf(cabIn.coilIn, 7),
          coilOut: numOf(cabIn.coilOut, 12.2),
          /* ★ 温湿度一律 null：没接传感器就是没数据。
             以前前端新增时给的是 26.3 / 58 / 16.0 / 87 这类"看起来像真的"的数，上屏后没法区分真假。 */
          inTemp: null, inHum: null, outTemp: null, outHum: null
        };
        if (!cab.id) return fail(res, 400, '风柜编号（id）不能为空');
        if (!cab.name) cab.name = cab.id;
        if (!cab.inlet || !cab.outlet) return fail(res, 400, '进风口 / 出风口电机编号都要填');
        if (cab.inlet === cab.outlet) return fail(res, 400, '进风口与出风口不能是同一台电机');
        if (cabs.length >= MAX_CABINETS) return fail(res, 400, '单屏最多支持 ' + MAX_CABINETS + ' 台风柜');
        if (cabs.some(c => c.id === cab.id)) return fail(res, 409, '风柜编号 ' + cab.id + ' 已存在');
        const fanIds = new Set(fans.map(f => strOf(f.id)));
        const dup = [cab.inlet, cab.outlet].filter(fid => fanIds.has(fid));
        if (dup.length) return fail(res, 409, '电机编号已被占用：' + dup.join('、'));

        /* 两台电机：额定 / 预设功率可填，测量值全部 null（等 buildPatch 填真值或保持 --） */
        const motorsIn = Array.isArray(b.motors) ? b.motors : [];
        const mkMotor = (id, defPower, defPreset) => {
          const src = motorsIn.find(x => x && strOf(x.id) === id) || {};
          const power = Math.max(0.1, numOf(src.power, defPower));
          return {
            id,
            name: strOf(src.name, 30) || id,
            power,
            presetPower: Math.max(0, Math.min(power, numOf(src.presetPower, defPreset))),
            /* 测量值占位：buildPatch 随后统一覆盖成 null 或真实值，不让预想值上屏 */
            freq: null, current: null, supplyTemp: null, returnTemp: null, powerNow: null,
            save: 0, state: 'run', mode: 'auto', paired: 1
          };
        };
        const motors = [mkMotor(cab.inlet, 15, 10.5), mkMotor(cab.outlet, 11, 6)];

        /* 端口绑定：leaf = 第几片 485 叶子，plc = 第几台 PLC 设备，都可留空（= 不取数） */
        const portsIn = Array.isArray(b.ports) ? b.ports : [];
        const leafCount = cfg.leaves.count | 0;
        const devCount = DEVICES.length;
        const warnings = [];
        const existLeaf = new Map();
        const existPlc = new Map();
        (state.ports || []).forEach(p => {
          if (p.leaf != null) existLeaf.set(p.leaf, p.fanId);
          if (p.plc != null) existPlc.set(p.plc, p.fanId);
        });
        const ports = [cab.inlet, cab.outlet].map(fid => {
          const src = portsIn.find(x => x && strOf(x.fan) === fid) || {};
          const which = fid === cab.inlet ? 'inlet' : 'outlet';
          const hadLeaf = src.leaf != null && src.leaf !== '';
          const hadPlc = src.plc != null && src.plc !== '';
          const rawLeaf = hadLeaf ? Math.floor(Number(src.leaf)) : null;
          const rawPlc = hadPlc ? Math.floor(Number(src.plc)) : null;
          const leaf = rawLeaf != null && isFinite(rawLeaf) && rawLeaf >= 1 && rawLeaf <= leafCount ? rawLeaf : null;
          const plc = rawPlc != null && isFinite(rawPlc) && rawPlc >= 1 && rawPlc <= devCount ? rawPlc : null;
          if (hadLeaf && leaf == null) warnings.push(fid + '：485 叶子编号超出范围（1~' + leafCount + '），已按不绑定处理');
          if (hadPlc && plc == null) warnings.push(fid + '：PLC 设备号超出范围（1~' + devCount + '），已按不绑定处理');
          /* 重复占用只提示不拒绝：现场有时故意让两台显示同一路（比如临时并接） */
          if (leaf != null && existLeaf.has(leaf)) warnings.push('485 叶子 ' + leaf + ' 已被 ' + existLeaf.get(leaf) + ' 占用，两台电机会显示同一片叶子的温度');
          if (plc != null && existPlc.has(plc)) warnings.push('PLC 设备 ' + plc + ' 已被 ' + existPlc.get(plc) + ' 占用，两台电机显示同一台设备的电气量');
          return { fan: fid, which, leaf, plc };
        });

        if (!cabinetStore.addEntry({ cabinet: cab, motors, ports })) {
          return fail(res, 500, '风柜改动层落盘失败，请检查 data 目录写权限', { code: 'SAVE_FAILED' });
        }
        const sent = pushCabinetChange('add', cab.id);
        log.info('[风柜] 新增 ' + cab.id + '（' + cab.name + '，' + cab.inlet + ' / ' + cab.outlet + '）' +
          '，已通知 ' + sent + ' 个页面');
        return ok(res, { ok: true, cabinet: cab, motors, ports, warnings, pushed: sent });
      }

      /* 从回收站还原（大屏 ✕ 删除后进的就是这里）。
         单独一个接口而不是"再 POST 一次"：基线风柜不在 added 里，
         再 POST 会把 config.mapping 的端口和新增端口算成两份。 */
      const restoreCab = /^\/api\/v1\/cabinets\/([^/]+)\/restore$/.exec(pathname);
      if (m === 'POST' && restoreCab) {
        const denied = requireRole(req, 'operator');
        if (denied) return deny(res, req, denied);
        if (!cabinetStore) return fail(res, 501, '风柜改动层未启用（服务启动时没注入 store）', { code: 'NOT_ENABLED' });
        const id = decodeURIComponent(restoreCab[1]);
        const rec = cabinetStore.restoreCabinet(id);
        if (!rec) return fail(res, 404, '回收站里没有这台风柜：' + id, { code: 'NOT_IN_TRASH' });
        const sent = pushCabinetChange('restore', id);
        log.info('[风柜] 从回收站还原 ' + id + '（' + rec.cab.name + '），已通知 ' + sent + ' 个页面');
        return ok(res, { ok: true, id: id, cabinet: rec.cab, pushed: sent });
      }

      const delCab = /^\/api\/v1\/cabinets\/([^/]+)$/.exec(pathname);
      if (m === 'DELETE' && delCab) {
        const denied = requireRole(req, 'operator');
        if (denied) return deny(res, req, denied);
        if (!cabinetStore) return fail(res, 501, '风柜改动层未启用（服务启动时没注入 store）', { code: 'NOT_ENABLED' });
        const id = decodeURIComponent(delCab[1]);
        const full = state.buildFull(getSlots());
        const cabs = full.cabinets || [];
        const cab = cabs.filter(c => c.id === id)[0];
        if (!cab) return fail(res, 404, '没有这台风柜：' + id);
        /* 前端也拦了这条，后端必须再拦一次：全删空会让 hydrate() 判定"数据不可用"，
           页面直接退回演示数据，看着像服务端崩了 */
        if (cabs.length <= 1) return fail(res, 400, '至少保留 1 台风柜');
        /* 两台电机一起存进回收站，恢复时才能原样还原 */
        const motors = (full.fans || []).filter(f => f.id === cab.inlet || f.id === cab.outlet);
        const r = cabinetStore.removeCabinet(cab, motors);
        if (!r) return fail(res, 409, '这台风柜已经删除过了', { code: 'ALREADY_REMOVED' });
        const sent = pushCabinetChange('remove', cab.id);
        log.info('[风柜] 删除 ' + cab.id + '（' + cab.name + '，来源 ' + r.from + '），已通知 ' + sent + ' 个页面');
        return ok(res, { ok: true, id: cab.id, from: r.from, pushed: sent });
      }      if (m === 'GET' && pathname === '/api/v1/trend') {
        return fail(res, 501, '能效趋势本轮未接入（前端暂用自算值）', { code: 'NOT_IMPLEMENTED' });
      }

      return fail(res, 404, '接口不存在：' + m + ' ' + pathname, { code: 'NOT_FOUND' });
    } catch (e) {
      log.warn('[接口] ' + m + ' ' + pathname + ' 处理失败：' + e.message);
      return fail(res, 500, e.message || '服务器内部错误', { code: 'INTERNAL' });
    }
  };
}

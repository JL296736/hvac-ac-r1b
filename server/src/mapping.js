/* mapping.js — 叶子 → 前端展示位 的顺序表
 *
 * 两件事：
 *   1. 风柜风口：把 config.mapping.cabinets 摊平成一维数组，顺序就是"从上到下、从左到右"。
 *      第 i 个风口 ↔ 排序后的第 i 片叶子。
 *   2. 房间：config.mapping.zones 的第 i 项 ↔ 第 i 片叶子。
 *
 * 注意：这里只决定"谁填哪个位置"，不碰前端的任何结构 —— 前端照旧渲染 4 张卡 / 8 个风口，
 * 我们只是把真实温度值喂进去。
 */

/** 上屏叶子数（config.leaves.count）—— leaf 绑定号的上界；取不到就返回 0（不校验上界） */
function leafMax(cfg) {
  const n = Number(cfg && cfg.leaves && cfg.leaves.count);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/** leaf 绑定号写坏在哪（null = 合法）：必须是 1..max 的整数 */
function leafProblem(raw, seq, max) {
  const n = Number(raw);
  if (!Number.isInteger(n)) return `第 ${seq} 个风口的 leaf "${raw}" 不是整数`;
  if (n < 1) return `第 ${seq} 个风口的 leaf ${n} 小于 1（叶子号从 1 开始）`;
  if (max && n > max) return `第 ${seq} 个风口的 leaf ${n} 超出上屏叶子数 ${max}（config.leaves.count）`;
  return null;
}

/**
 * 摊平成 [{ cabId, fanId, which, leaf, plc, leafAuto, plcAuto }]，数组下标即叶子序号。
 * which：'inlet' 进风口（前端显示回风温度 returnTemp）、'outlet' 出风口（前端显示送风温度 supplyTemp）。
 *
 * leaf / plc 是 1-based 的绑定号，**不写就按端口顺序**（第 i 个端口用第 i 片叶子 / 第 i 台 PLC），
 * 所以老配置的行为一字没变。现场要单独指定时（新增风柜、或某台风口的叶子接反了）才显式写：
 *   { "fan": "K/B3", "which": "inlet", "leaf": 7, "plc": 5 }
 *
 * leaf 还必须是 1..config.leaves.count 的整数：0 / 负数 / 小数 / NaN / 超范围一律**退回顺序值**
 * （与"没写 leaf"同一语义），并通过可选的 warn 回调告警 —— 启动时 verify() 会把它们收进
 * problems，index.js 打成 [映射] 日志。不挡的话越界号会在 state.js 取到 undefined，
 * 静默变成 --，现场只看到"某个风口没数"，联想不到是绑定号写错了。
 *
 * leafAuto / plcAuto 表示"这个号是补出来的、不是配置里写死的" —— state.js 拿它决定
 * PLC 设备是按**名字**对（fanId 与点位表设备名一致时优先）还是按**顺序**对。
 */
export function portSlots(cfg, warn) {
  const out = [];
  const max = leafMax(cfg);
  let seq = 0;
  (cfg.mapping.cabinets || []).forEach(c => {
    (c.ports || []).forEach(p => {
      seq++;
      let leaf;
      let leafAuto = p.leaf == null;
      if (leafAuto) {
        leaf = seq;                                   /* 不写 = 按端口顺序，既有语义 */
      } else {
        const bad = leafProblem(p.leaf, seq, max);
        if (bad) {
          if (typeof warn === 'function') warn(bad + `，已按端口顺序改用第 ${seq} 片`);
          leaf = seq;
          leafAuto = true;                            /* 退回来的号也是"补出来的" */
        } else {
          leaf = Number(p.leaf);
        }
      }
      out.push({
        cabId: normalizeCabId(c.id),
        fanId: normalizeFanId(p.fan),
        which: p.which === 'outlet' ? 'outlet' : 'inlet',
        leaf,
        plc: p.plc == null ? seq : Number(p.plc),
        leafAuto,
        plcAuto: p.plc == null
      });
    });
  });
  return out;
}

/* ------------------------------------------------------------------ *
 * 旧编号兼容：2026-10-22 之前项目里把点位表的后 4 台设备写成了
 * K/A1、H/A1、K/A2、H/A2（点位表原文是 K/B3、H/B3、K/A、H/A）。
 * 现场如果留着老 config.json / data/cabinets.json，端口名就会和前端电机对不上，
 * buildPatch 会凭空多出 4 台电机 → 页面上翻倍。这里统一改写成点位表的叫法。
 * ------------------------------------------------------------------ */
const FAN_ALIAS = {
  'K/A1': 'K/B3', 'H/A1': 'H/B3',
  'K/A2': 'K/A', 'H/A2': 'H/A'
};
const CAB_ALIAS = { 'AHU-A1': 'AHU-B3', 'AHU-A2': 'AHU-A' };

export const normalizeFanId = (id) => FAN_ALIAS[String(id == null ? '' : id)] || String(id == null ? '' : id);
export const normalizeCabId = (id) => CAB_ALIAS[String(id == null ? '' : id)] || String(id == null ? '' : id);

/**
 * 房间顺序表 —— ★ 房间叫什么、有几个、什么顺序，全部由 config.mapping.zones 说了算。
 * 以前是"拿这张表去基线里按名字找行、找到才填值"，结果改名 / 加房间一律静默丢弃，
 * 页面永远是前端默认那 8 个名字（现场反馈"mapping.zones 改了不生效"）。
 * 现在全量状态里的 zones 就是这张表本身（见 state.js 的 buildZones）。
 *
 * 顺手做最小清洗：转字符串、去空白、丢空项、去重（重名会让增量合并按名字对不上）。
 */
export function zoneSlots(cfg) {
  const raw = cfg.mapping && Array.isArray(cfg.mapping.zones) ? cfg.mapping.zones : [];
  const seen = new Set();
  const out = [];
  raw.forEach((z, i) => {
    const name = String(z == null ? '' : z).trim();
    if (!name) return;
    if (seen.has(name)) return;      /* 重名只留第一个 */
    seen.add(name);
    out.push(name);
  });
  return out;
}

/**
 * 拿前端基线（baseline.json）核对一遍顺序表：
 * 风柜 id / 电机 id 写错是最常见的现场故障，启动时一次性报出来比上屏才发现强。
 */
export function verify(cfg, baselineState) {
  const problems = [];
  const cabs = new Map((baselineState.cabinets || []).map(c => [c.id, c]));
  const fans = new Map((baselineState.fans || []).map(f => [f.id, f]));

  /* 房间名允许自定义（改名 / 加房间都行），这里只查"表本身有没有写坏" */
  const raw = (cfg.mapping && Array.isArray(cfg.mapping.zones)) ? cfg.mapping.zones : [];
  if (raw.length !== zoneSlots(cfg).length) {
    problems.push('mapping.zones 里有空项或重名，已自动清洗；请检查 server/config.json');
  }

  /* 绑定号写坏（越界 / 非整数）在这里退回顺序值，同时把说明塞进 problems ——
     这条就是"告警去哪了"的答案：index.js:104 拿到 problems 后打 [映射] 日志。 */
  const ports = portSlots(cfg, msg => problems.push(msg));
  if (!ports.length) problems.push('mapping.cabinets 摊平后没有风口');

  /* 同一片叶子被两个风口占用：两台电机显示同一片叶子的温度，页面上看不出异常，
     现场只能靠"这两台怎么一模一样"猜。自动补的号必然唯一，所以凡是重复就是有人手写了号。 */
  const leafOwner = new Map();
  ports.forEach((p, i) => {
    if (leafOwner.has(p.leaf)) {
      problems.push(`第 ${i + 1} 个风口与第 ${leafOwner.get(p.leaf) + 1} 个风口都绑定了第 ${p.leaf} 片叶子（同一片叶子被两个风口占用）`);
    } else {
      leafOwner.set(p.leaf, i);
    }
  });

  ports.forEach((p, i) => {
    if (!cabs.has(p.cabId)) problems.push(`第 ${i + 1} 个风口：风柜 ${p.cabId} 不在前端基线里`);
    if (!fans.has(p.fanId)) problems.push(`第 ${i + 1} 个风口：电机 ${p.fanId} 不在前端基线里`);
    const cab = cabs.get(p.cabId);
    if (cab) {
      const want = p.which === 'inlet' ? cab.inlet : cab.outlet;
      if (want && want !== p.fanId) {
        problems.push(`第 ${i + 1} 个风口：${p.cabId} 的 ${p.which === 'inlet' ? '进' : '出'}风口是 ${want}，配置里写的是 ${p.fanId}`);
      }
    }
  });

  /* 与前端默认房间名对不上的，不算错 —— 那是现场有意改名，全量状态会按这个名字建行。
     只是提示一句：改完名，已打开的大屏要刷新（F5）才会看到新房间表。 */
  const renamed = zoneSlots(cfg).filter(z => !new Set((baselineState.zones || []).map(x => x.name)).has(z));

  const leafCount = cfg.leaves.count | 0;
  if (ports.length < leafCount) {
    problems.push(`叶子数量 ${leafCount} 超过风口数量 ${ports.length}，后面 ${leafCount - ports.length} 片没地方显示`);
  }
  if (zoneSlots(cfg).length < leafCount) {
    problems.push(`叶子数量 ${leafCount} 超过房间数量 ${zoneSlots(cfg).length}，后面 ${leafCount - zoneSlots(cfg).length} 片没地方显示`);
  }
  return { problems, renamed };
}

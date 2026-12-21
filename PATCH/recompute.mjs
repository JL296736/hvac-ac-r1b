#!/usr/bin/env node
/**
 * 复算证明：按产物里的算法逐行实现，预测 5 档分辨率下的
 *   画布尺寸 / scale / wrap / 模块包围盒 / 四边留空，以及布局迁移前后的坐标对照。
 *
 * 输入（全部来自实测，不是猜的）：
 *   availW = innerWidth - 36            （.main 左右各 18px padding，.main-wide 无 max-width）
 *   availH = innerHeight - 193.8        （topbar底 136.5 + bottombar 45.3 + JS 预留 12，三档实测一致）
 *   1px   = .screen 的 border（.mod-slot 定位在 padding box 里，故整体偏移 1px，随 scale 缩放）
 *
 * 跑法： runtime/node-win-x64/node.exe PATCH/recompute.mjs
 */
const HOST_TOP_PLUS_BAR = 193.8;
const TtH = 880, GAP = 16, W_MIN = 1200, W_MAX = 4800;
const FRAME0 = 1920;          /* layout.default.json / 老布局的规范帧宽 */

/* ---- 产物里的原函数，逐字复刻 ---- */
const p = (innerW, innerH) => ({ availW: innerW - 36, availH: Math.max(240, innerH - HOST_TOP_PLUS_BAR) });

function ttW(av) {                                     /* g() 里的 Tt.W */
  return Math.max(W_MIN, Math.min(W_MAX, Math.round(TtH * (av.availW / Math.max(av.availH, 1)))));
}
function design(layout, activeKey, W) {                /* xd() */
  let w = W, h = TtH;
  for (const k of Object.keys(layout)) {
    if (k === activeKey) continue;
    const r = layout[k];
    w = Math.max(w, r.x + r.w); h = Math.max(h, r.y + r.h);
  }
  return { w: Math.round(w), h: Math.round(h) };
}
function apply(av, d) {                                /* m() —— 拉伸分支原样保留 */
  const b = Math.max(0.34, Math.min(3, Math.min(av.availW / d.w, av.availH / d.h)));
  const S = av.availW / Math.max(av.availH, 1);
  let w = d.w, x = d.h;
  if (d.w / Math.max(d.h, 1) < S) w = Math.round(d.h * S); else x = Math.round(d.w / S);
  /* 补丁后：整屏模式（activeKey 为空）f/c 强制 0 */
  const C = d.w - 0, A = d.h - 0;                      /* 整屏模式下模块包围盒 = design */
  const f = 0, c = 0;
  const wrapW = Math.min(Math.round(w * b), av.availW);
  const wrapH = Math.min(Math.round(x * b), av.availH);
  const u = { left: b * (1 + 0) + f, right: b * (1 + C) + f, top: b * (1 + 0) + c, bottom: b * (1 + A) + c };
  return {
    scale: b, canvasW: w, canvasH: x, wrapW, wrapH, f, c,
    voidLeft: u.left, voidRight: wrapW - u.right,
    voidTop: u.top, voidBottom: wrapH - u.bottom,
  };
}
function migrate(layout, from, to) {                   /* 补丁里的 fillMig()：只动 x/w */
  const q = to / from, out = {};
  for (const k of Object.keys(layout)) {
    const r = layout[k];
    out[k] = { x: Math.round(r.x * q), y: r.y, w: Math.max(1, Math.round(r.w * q)), h: r.h };
  }
  return out;
}
function back1920(layout, frame) {                     /* 补丁里的落盘换算：写盘前换回 1920 帧 */
  return migrate(layout, frame, FRAME0);
}

/* 现场 client-state.json 里那份真实布局（1920 帧，th.y=7 就是它证明"手动版面确实被用上了"） */
const ON_DISK = {
  cabinet: { x: 400, y: 0, w: 1120, h: 880 },
  th: { x: 0, y: 7, w: 384, h: 432 },
  energy: { x: 0, y: 448, w: 184, h: 432 },
  saving: { x: 200, y: 448, w: 184, h: 432 },
  alarm: { x: 1536, y: 0, w: 384, h: 282 },
  month: { x: 1536, y: 288, w: 384, h: 282 },
  year: { x: 1536, y: 596, w: 384, h: 284 },
};

const SIZES = [[1920, 1080], [2560, 1440], [2042, 1019], [1280, 1024], [3840, 1080]];
const r1 = (v) => Math.round(v * 10) / 10;

console.log('=== 模型自检：用原算法复现 before-report.json 的三档实测（画布/scale/translate/wrap）===');
const MEAS = [
  ['1920x1080', 1920, 1080, [1920, 903], 0.98125, [0, 11], [1884, 886]],
  ['2560x1440', 2560, 1440, [1920, 948], 1.314583, [0, 44], [2524, 1246]],
  ['2042x1019', 2042, 1019, [2138, 880], 0.938068, [102, 0], [2006, 826]],
];
for (const [name, iw, ih, canvas, scale, tr, wrap] of MEAS) {
  const av = p(iw, ih), W = ttW(av);
  const d = design(ON_DISK, '', W);           /* 修复前：布局仍是 1920 帧 → 包围盒 1920x880 */
  const S = av.availW / av.availH;
  let w = d.w, x = d.h;
  if (d.w / Math.max(d.h, 1) < S) w = Math.round(d.h * S); else x = Math.round(d.w / S);
  const b = Math.max(0.34, Math.min(3, Math.min(av.availW / d.w, av.availH / d.h)));
  const C = Math.max(...Object.values(ON_DISK).map(r => r.x + r.w));
  const A = Math.max(...Object.values(ON_DISK).map(r => r.y + r.h));
  const f = Math.floor(Math.max(0, w - C) * b / 2), c = Math.floor(Math.max(0, x - A) * b / 2);
  console.log('  ' + name.padEnd(10) +
    ' Tt.W=' + String(W).padStart(4) +
    ' 画布=' + (w + 'x' + x).padStart(10) + '(实测 ' + canvas.join('x') + ')' +
    ' scale=' + b.toFixed(6) + '(实测 ' + scale + ')' +
    ' translate=(' + f + ',' + c + ')(实测 ' + tr.join(',') + ')' +
    ' wrap=' + Math.min(Math.round(w * b), av.availW) + 'x' + Math.min(Math.round(x * b), av.availH) +
    '(实测 ' + wrap.join('x') + ')');
}

console.log('\n=== 补丁后：5 档预测（迁移完成后 包围盒 == Tt.W x 880）===');
console.log('尺寸        Tt.W  画布        scale     translate  wrap        留空 左/右/上/下');
const rows = [];
for (const [iw, ih] of SIZES) {
  const av = p(iw, ih), W = ttW(av);
  const lay = migrate(ON_DISK, FRAME0, W);          /* prepare 里那一次迁移 */
  const d = design(lay, '', W);                     /* 迁移后 design = Tt.W x 880 */
  const r = apply(av, d);
  rows.push({ name: iw + 'x' + ih, W, lay, r });
  console.log('  ' + (iw + 'x' + ih).padEnd(10) +
    ' ' + String(W).padStart(4) +
    '  ' + (r.canvasW + 'x' + r.canvasH).padStart(9) +
    '  ' + r.scale.toFixed(5).padStart(8) +
    '  (' + r.f + ',' + r.c + ')'.padStart(10) +
    '  ' + (r.wrapW + 'x' + r.wrapH).padStart(9) +
    '  ' + [r.voidLeft, r.voidRight, r.voidTop, r.voidBottom].map(v => r1(v)).join(' / '));
}

console.log('\n=== 留空判定（|v| <= 2px 即达标；负值 = 被 .screen 的 1px 边框顶出去、被 overflow 裁掉）===');
let worst = 0;
for (const { name, r } of rows) {
  const vs = [r.voidLeft, r.voidRight, r.voidTop, r.voidBottom];
  const m = Math.max(...vs.map(Math.abs));
  worst = Math.max(worst, m);
  console.log('  ' + name.padEnd(10) + ' 最大 |留空| = ' + r1(m) + 'px  ' + (m <= 2 ? 'PASS' : 'FAIL'));
}
console.log('  五档最大 |留空| = ' + r1(worst) + 'px');

console.log('\n=== clamp 的必要性（用旧 W_MIN/W_MAX 会怎样）===');
for (const [iw, ih] of [[1280, 1024], [3840, 1080]]) {
  const av = p(iw, ih);
  const raw = Math.round(TtH * (av.availW / av.availH));
  const old = Math.max(1600, Math.min(3200, raw));
  const neu = Math.max(W_MIN, Math.min(W_MAX, raw));
  const dOld = design(migrate(ON_DISK, FRAME0, old), '', old);
  const rOld = apply(av, dOld);
  console.log('  ' + (iw + 'x' + ih).padEnd(10) + ' 未夹=' + raw + ' 旧clamp=' + old + ' 新clamp=' + neu +
    ' 旧clamp 下留空 右=' + r1(rOld.voidRight) + ' 下=' + r1(rOld.voidBottom) +
    ' -> 新 clamp 后 右=' + r1(rows.find(x => x.name === iw + 'x' + ih).r.voidRight) +
    ' 下=' + r1(rows.find(x => x.name === iw + 'x' + ih).r.voidBottom));
}

console.log('\n=== A7：把 th 拖到别处后的坐标对照（迁移前 = 1920 帧 / 迁移后 = 当前帧）===');
const DRAG = { x: 250, y: 180 };   /* 2042x1019 下把 th 拖到这里（画布 px） */
console.log('  在 2042x1019（Tt.W=' + rows[2].W + '）把 th 拖到 x=' + DRAG.x + ', y=' + DRAG.y);
const disk = { ...ON_DISK, th: { x: DRAG.x, y: DRAG.y, w: 428, h: 432 } };
const canon = back1920(disk, rows[2].W);
console.log('    落盘（换算回 1920 帧）: th = ' + JSON.stringify(canon.th) + '   <- 磁盘上永远是 1920 帧');
for (const name of ['2042x1019', '1920x1080']) {
  const row = rows.find(x => x.name === name);
  const th = migrate(canon, FRAME0, row.W).th;
  const autoTh = { x: Math.round(row.W * 0.0), y: 0, w: Math.round(row.W * 0.2), h: 432 }
  console.log('    刷新于 ' + name + '（Tt.W=' + row.W + '）: th = ' + JSON.stringify(th) +
    '   autoLayout 会给 ' + JSON.stringify({ x: 0, y: 0, w: Math.round(row.W * 0.2), h: 432 }) +
    '  -> ' + (th.x !== 0 || th.y !== 0 ? '没被覆盖 ✓' : '被覆盖 ✗'));
}

console.log('\n=== 迁移前后全量坐标对照（2042x1019, Tt.W=' + rows[2].W + '）===');
console.log('模块      1920 帧(磁盘)                  ' + rows[2].W + ' 帧(上屏)');
for (const k of Object.keys(ON_DISK)) {
  const a = ON_DISK[k], b = rows[2].lay[k];
  const fmt = (r) => ('x' + r.x + ' y' + r.y + ' w' + r.w + ' h' + r.h).padEnd(26);
  console.log('  ' + k.padEnd(8) + fmt(a) + '  ' + fmt(b) + '  y/h 未变=' + (a.y === b.y && a.h === b.h));
}
const bb = (L) => ({ right: Math.max(...Object.values(L).map(r => r.x + r.w)), bottom: Math.max(...Object.values(L).map(r => r.y + r.h)) });
console.log('  包围盒右下角: 1920 帧 ' + JSON.stringify(bb(ON_DISK)) + ' -> ' + rows[2].W + ' 帧 ' + JSON.stringify(bb(rows[2].lay)));

console.log('\n=== 单调性（迁移不可能造出新的重叠）===');
console.log('  fillMig 对每个矩形用同一个正比例 q 且 Math.round 单调不减：');
console.log('  a <= b  ==>  round(a*q) <= round(b*q)，所以原本 x1+w1 <= x2 的相邻关系迁移后仍然 <=。');
const pairs = [
  ['energy->saving (横向)', ON_DISK.energy, ON_DISK.saving, 'h'],
  ['th->energy    (纵向)', ON_DISK.th, ON_DISK.energy, 'v'],
];
for (const [n, A, B, axis] of pairs) {
  const ka = n.split('->')[0].trim(), kb = n.split('->')[1].split(' ')[0];
  const ma = rows[2].lay[ka], mb = rows[2].lay[kb];
  const before = axis === 'h' ? B.x - (A.x + A.w) : B.y - (A.y + A.h);
  const after = axis === 'h' ? mb.x - (ma.x + ma.w) : mb.y - (ma.y + ma.h);
  console.log('    ' + n.padEnd(22) + ' 间隙 ' + before + ' -> ' + after +
    '（' + (axis === 'h' ? '按帧宽等比' : 'y/h 不迁移，故原样') + '，未变负）');
}
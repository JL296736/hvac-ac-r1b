#!/usr/bin/env node
/**
 * verify-month-prorate.mjs —— 校验「当月按天折算」补丁真的生效、且月末回到原值
 *
 * 做法：从交付产物里把 Rr() 原样切出来（不是重写一遍逻辑），喂真实基准常量跑三天：
 *   12-01 → 只折算 1/31
 *   12-08 → 折算 8/31
 *   12-31 → 系数 1.0，必须与打补丁前逐字段完全一致（否则就是补丁把口径改坏了）
 *
 * 用法：runtime\node-win-x64\node.exe PATCH\verify-month-prorate.mjs
 * 退出码 0 = 全过；1 = 有断言没过
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLE = path.join(ROOT, 'dist', 'assets', 'index-ParamFix18.js');
const src = readFileSync(BUNDLE, 'utf8');

const s = src.indexOf('function Rr(){');
const e = src.indexOf('function ex(');
if (s < 0 || e < 0) { console.error('找不到 Rr()，bundle 结构变了'); process.exit(1); }
const fnText = src.slice(s, e).trim();

if (!src.includes('dF=_d.getDate()')) { console.error('补丁未打（找不到 dF）'); process.exit(1); }

const Hr = { energy: { monthlyUse: [], lastYearMonthly: [], lastYearToday: 0, todayUse: 0, monthUse: 0, lastMonthUse: 0 } };
const k = {
  energy: {
    monthlyUse: [41131, 34035, 39247, 38856, 41037, 37554, 40330, 42280, 41641, 44087, 40238, 40],
    lastYearMonthly: [41857, 37513, 41095, 39022, 42061, 40724, 42507, 40735, 40366, 41454, 40238, 41953],
    todayUse: 0, monthUse: 40, lastMonthUse: 41953, lastYearToday: 1353.32
  }
};
const r0 = (v, d) => (Array.isArray(v) && v.length === 12 ? v.slice() : d.slice());
const zn = (v, d) => (typeof v === 'number' && isFinite(v) ? v : d);
const Rr = new Function('Hr', 'k', 'r0', 'zn', 'EZero', 'SOk', 'EOk', 'BOk', 'return ' + fnText)(
  Hr, k, r0, zn, () => false, () => true, () => true, () => true
);

function at(day) {
  const Real = Date;
  class Fake extends Real { constructor(...a) { if (a.length === 0) super(2026, 11, day, 10, 0, 0); else super(...a); } }
  globalThis.Date = Fake;
  try { return Rr(); } finally { globalThis.Date = Real; }
}

let pass = 0, fail = 0;
const near = (a, b, tol = 0.05) => Math.abs(a - b) <= tol;
const ok = (cond, msg) => { cond ? pass++ : fail++; console.log((cond ? 'PASS ' : 'FAIL ') + msg); };

const d1 = at(1), d8 = at(8), d31 = at(31);

/* 月末：系数 1.0，必须与历史口径一致（这三个数是打补丁前实测出来的） */
ok(near(d31.monthSaved, 41913), '12-31 本月节能 ' + d31.monthSaved.toFixed(2) + ' = 41913（月末等同旧口径）');
ok(near(d31.yearSaved, 54502), '12-31 年累计节能 ' + d31.yearSaved.toFixed(2) + ' = 54502');
ok(near(d31.yearBase, 489525), '12-31 年基准 ' + d31.yearBase.toFixed(2) + ' = 489525');
ok(near(d31.yearRate, 11.13, 0.01), '12-31 同期节能率 ' + d31.yearRate.toFixed(2) + '% = 11.13%');

/* 12-08：41953 × 8/31 − 40 = 10786.58 */
ok(near(d8.monthSaved, 41953 * 8 / 31 - 40), '12-08 本月节能 ' + d8.monthSaved.toFixed(2) + ' = 10786.58（按天折算）');
ok(near(d8.yearSaved, 54502 - 41953 + 41953 * 8 / 31), '12-08 年节能 ' + d8.yearSaved.toFixed(2) + ' = 23375.58');

/* 1 号：只折算 1/31 */
ok(near(d1.monthSaved, 41953 / 31 - 40), '12-01 本月节能 ' + d1.monthSaved.toFixed(2) + ' = 1313.32');

/* 不该被折算的字段 */
ok(d1.monthBase === 41953 && d8.monthBase === 41953 && d31.monthBase === 41953, '去年同期同月 monthBase 始终 = 41953（未折算）');
ok(d1.yearUse === d8.yearUse && d8.yearUse === d31.yearUse, '今年累计 yearUse 不随日期变化（' + d8.yearUse + '）');
ok(d8.mom === 0 && d31.mom === 0, '环比 mom 未被折算（本组数据原值就是 0）');

console.log('\n==== ' + pass + ' pass / ' + fail + ' fail ====');
process.exit(fail ? 1 : 0);
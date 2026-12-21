#!/usr/bin/env node
/**
 * verify-energy.mjs — 能耗 / 节能口径的离线验收（不需要浏览器，也不需要起后端）
 *
 * 做法：从**交付的那份产物**（dist/assets/index-EnrgFix3.js）里把判定层与计算层原样切出来，
 * 在 Node 里用真实的 server/baseline.json 常量跑三种场景，断言每个数字。
 * 不是复刻一遍逻辑 —— 切出来的就是浏览器要执行的那段代码（锚点 #9~#28）。
 *
 * 用法：runtime\node-win-x64\node.exe PATCH/verify-energy.mjs
 * 退出码非 0 = 有一条断言没过。
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLE = join(ROOT, 'dist/assets/index-EnrgFix3.js');
const src = readFileSync(BUNDLE, 'utf8');
const BASE = JSON.parse(readFileSync(join(ROOT, 'server/baseline.json'), 'utf8')).state;

/* ---------- 1. 从产物里切出补丁后的真实代码 ---------- */
const at = (s) => { const i = src.indexOf(s); if (i < 0) throw new Error('产物里找不到：' + s); return i; };
const cut = (a, b) => src.slice(at(a), at(b));
const got = [];
const blkGate = cut('let __EV=null;', 'function Rr(){');           /* 判定层 + zn + r0 */
const blkRr = cut('function Rr(){', 'function ex(');               /* 节能/能耗计算 */
const blkB = cut('function B(t,e=1){', 'function De(');
const blkMn = cut('function Mn(){', 'function fP(');
const blkJw = cut('function Jw(){', 'function cP(');
const blkNl = cut('function nL(t,e){', 'function iL(');
const axStart = at('function ax(');
const blkAx = src.slice(axStart, src.indexOf('}/*', axStart) + 1);
const CODE = [blkGate, blkRr, blkB, blkMn, blkJw, blkNl, blkAx].join('\n');

function makeScope(k, cache) {
  const store = cache ? { v: JSON.stringify(cache) } : { v: null };
  const localStorage = {
    getItem: () => store.v,
    setItem: (_n, v) => { store.v = v; },
    removeItem: () => { store.v = null; }
  };
  const document = { getElementById: () => null };
  const Hr = BASE;                       /* 出厂演示常量（= baseline.json 的 state） */
  /* ECharts 侧的纯工具函数：只给最小桩，图表内容的断言只看 series / title */
  const Sg = () => 11, ix = (i) => i + 1, wg = () => ({ xAxis: {}, yAxis: {} });
  const xg = {}, Ff = '#94a3b8';
  const f = new Function('k', 'Hr', 'localStorage', 'document', 'Sg', 'ix', 'wg', 'xg', 'Ff',
    CODE + '\nreturn { Rr, B, Jw, Mn, nL, ax, EOk, SOk, BOk, EZero, ERsn, ENv, EBv, EVs };');
  return f(k, Hr, localStorage, document, Sg, ix, wg, xg, Ff);
}

/* ---------- 2. 三种场景的现场状态 ---------- */
const E = BASE.energy;
const demoEnergy = () => JSON.parse(JSON.stringify(E));
const deadEnergy = () => ({ todayUse: 0, monthUse: 0, monthlyUse: new Array(12).fill(0),
  lastYearToday: E.lastYearToday, lastMonthUse: E.lastMonthUse, lastYearMonthly: E.lastYearMonthly.slice() });

const viewSim = { mode: 'sim', sim: true, live: true, energyOk: true, baseOk: true, saveOk: true, zeroUse: true,
  reason: { energy: 'demo', saving: 'demo' },
  reasonText: { energy: '演示模式：显示出厂演示常量（不是实测值）', saving: '演示模式：显示出厂演示常量（不是实测值）', base: '' } };
const viewDead = { mode: 'serial', sim: false, live: false, energyOk: false, baseOk: false, saveOk: false, zeroUse: false,
  reason: { energy: 'no-live', saving: 'no-live-saving' },
  reasonText: { energy: '未接硬件：PLC 8 台电机功率未全部可信，后端不累计能耗',
    saving: '未接硬件：没有可信的实测能耗，节能无法计算',
    base: '未配置历史基准：server/data/energy-baseline.json 缺失或字段不全' } };
const viewHalf = { mode: 'serial', sim: false, live: false, energyOk: false, baseOk: true, saveOk: false, zeroUse: false,
  reason: { energy: 'no-live', saving: 'no-live-saving' }, reasonText: viewDead.reasonText };

/* ---------- 3. 断言 ---------- */
let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  cond ? pass++ : fail++;
  console.log((cond ? '  PASS ' : '  FAIL ') + name + (extra === undefined ? '' : '   → ' + extra));
};
const near = (a, b, eps = 0.02) => typeof a === 'number' && Math.abs(a - b) <= eps;
const cur = new Date().getMonth();
const sumFirst = (arr, n) => arr.slice(0, n).reduce((a, b) => a + b, 0);

console.log('场景 B1｜sim 演示模式（能耗=演示常量；节能=固定演示常量 152.4 / 4010 / 42560）');
{
  const k = { energy: demoEnergy(), fans: [{ state: 'run', powerNow: 6.2 }, { state: 'run', powerNow: 5.1 }] };
  const s = makeScope(k, viewSim);
  s.EVs(viewSim);
  const r = s.Rr();
  ok('日节能 152.4', near(r.todaySaved, 152.4), r.todaySaved);
  ok('月节能 = 去年 10 月 4010', near(r.monthSaved, E.lastYearMonthly[cur]), r.monthSaved);
  ok('年节能 = 去年前 N 月之和 42560', near(r.yearSaved, sumFirst(E.lastYearMonthly, cur + 1)), r.yearSaved);
  ok('年基准 yearBase = 42560', near(r.yearBase, sumFirst(E.lastYearMonthly, cur + 1)), r.yearBase);
  ok('环比 +5080.9%（沿用出厂口径）', near(r.mom, 5080.88, 0.05), r.mom.toFixed(2));
  ok('同期节能率 100%', near(r.yearRate, 100), r.yearRate);
  ok('去年同月基准 4010', near(r.monthBase, E.lastYearMonthly[cur]), r.monthBase);
  ok('顶栏今日节电 152.4', near(s.Jw(), 152.4), s.Jw());
  ok('格式化后日节能文本 = "152.4"', s.B(r.todaySaved, 1) === '152.4', s.B(r.todaySaved, 1));
  ok('能耗日 128.6（演示常量，不含模拟从站积分）', s.B(s.ENv(k.energy.todayUse), 1) === '128.6', s.B(s.ENv(k.energy.todayUse), 1));
  ok('能耗月 3862.4', s.B(s.ENv(k.energy.monthUse), 1) === '3862.4', s.B(s.ENv(k.energy.monthUse), 1));
  ok('能耗年 = 演示 12 个月数组前 N 月之和', near(r.yearUse, sumFirst(E.monthlyUse.slice(0, cur).concat([E.monthUse]), cur + 1)), r.yearUse.toFixed(1));
  const opt = s.nL(r, { k: 1 });
  ok('对比节能曲线有内容（非无数据态）', !opt.title && Array.isArray(opt.series) && opt.series.length > 0);
  const opt2 = s.ax(r, { k: 1 });
  ok('年节能柱状有内容（非无数据态）', !opt2.title && Array.isArray(opt2.series) && opt2.series.length > 0);
  ok('门控标志 EOk/SOk/zeroUse 全开', s.EOk() && s.SOk() && s.EZero());
}

console.log('\n场景 B2｜serial 且 PLC 打不开（当前现场状态）');
{
  const k = { energy: deadEnergy(), fans: [{ state: 'run', powerNow: 0 }, { state: 'run', powerNow: 0 }] };
  const s = makeScope(k, viewDead);
  s.EVs(viewDead);
  const r = s.Rr();
  ok('日节能 --', s.B(r.todaySaved, 1) === '--');
  ok('月节能 --', s.B(r.monthSaved, 1) === '--');
  ok('年节能 --', s.B(r.yearSaved, 0) === '--');
  ok('环比 --', s.B(r.mom, 1) === '--');
  ok('节能率 --', s.B(r.yearRate, 1) === '--');
  ok('去年同期基准也挡住（--）', s.B(r.monthBase, 1) === '--');
  ok('顶栏今日节电 --', (s.SOk() ? s.B(s.Jw(), 1) : '--') === '--');
  ok('顶栏总功率 --', (s.EOk() ? s.B(s.Mn(), 1) : '--') === '--');
  ok('能耗日 --', s.B(s.ENv(k.energy.todayUse), 1) === '--');
  ok('能耗月 --', s.B(s.ENv(k.energy.monthUse), 1) === '--');
  ok('能耗年 --', s.B(r.yearUse, 1) === '--');
  const opt = s.nL(r, { k: 1 });
  ok('对比节能曲线 → 无数据态', !!opt.title && /未接硬件/.test(opt.title.text), opt.title && opt.title.text);
  const opt2 = s.ax(r, { k: 1 });
  ok('年节能柱状 → 无数据态', !!opt2.title && /未接硬件/.test(opt2.title.text), opt2.title && opt2.title.text);
  ok('后端不可用不被 zn()/r0() 兜底吃掉', s.ENv(128.6) === undefined && s.EBv(152.4) === undefined);
}

console.log('\n场景 B3｜serial + 已填 energy-baseline.json 的真实基准，但仍无实测');
{
  const k = { energy: deadEnergy(), fans: [{ state: 'run', powerNow: 0 }] };
  const s = makeScope(k, viewHalf);
  s.EVs(viewHalf);
  const r = s.Rr();
  ok('日节能 --（不能显示基准全额 152.4）', s.B(r.todaySaved, 1) === '--', s.B(r.todaySaved, 1));
  ok('月节能 --（不能显示 4010）', s.B(r.monthSaved, 1) === '--', s.B(r.monthSaved, 1));
  ok('年节能 --（不能显示 42560）', s.B(r.yearSaved, 0) === '--', s.B(r.yearSaved, 0));
  ok('环比 --', s.B(r.mom, 1) === '--');
  ok('曲线 / 柱状仍是 无数据态', !!s.nL(r, { k: 1 }).title && !!s.ax(r, { k: 1 }).title);
  ok('去年基准本身可显示（4010，属基准不属节能）', near(r.monthBase, 4010), r.monthBase);
}

console.log('\n场景 B4｜首次进入、后端还没答复（__EV 为空 → 失败即关闭）');
{
  const k = { energy: demoEnergy(), fans: [] };
  const s = makeScope(k, null);
  const r = s.Rr();
  ok('未拿到判定前不显示任何假数字（--）', s.B(r.todaySaved, 1) === '--' && s.B(r.yearSaved, 0) === '--');
  ok('图表同样先给无数据态', !!s.nL(r, { k: 1 }).title);
}

console.log('\n场景 B5｜格式化层：null/undefined/NaN 一律 --，数字照旧一位小数');
{
  const s = makeScope({ energy: demoEnergy(), fans: [] }, viewSim);
  ok('B(null) = --', s.B(null) === '--');
  ok('B(undefined) = --', s.B(undefined) === '--');
  ok('B(NaN) = --', s.B(NaN) === '--');
  ok('B(undefined*0.32/1e3, 2) = --（派生显示不会退化成 0.00）', s.B(undefined * 0.32 / 1e3, 2) === '--');
  ok('B(0, 1) = 0.0（真的有 0 值时照常显示）', s.B(0, 1) === '0.0');
  ok('B(152.4, 1) = 152.4', s.B(152.4, 1) === '152.4');
}

console.log('\n场景 B6｜产物静态检查（本地模拟推进 / 判定层 / 无数据短路都在货里）');
{
  ok('#30 本地模拟推进的能耗增量已按 zeroUse 门控（不再缓慢爬升）',
    src.indexOf('const e=k.energy,r=EZero()?0:Mn()*lP/60;') > 0);
  ok('#9 判定层插在 zn() 之前（兜底函数原样保留）', src.indexOf('let __EV=null;') > 0
    && src.indexOf('let __EV=null;') < src.indexOf('function zn(t,e){return typeof t=="number"'));
  ok('#14/#15 两张图都有「无数据」短路（各 1 处）',
    (src.match(/if\(t&&t\.na\)return\{animation:!1,grid:/g) || []).length === 2);
  ok('#12 门控值统一是 void 0（null 会被 zn()/r0() 兜底吃掉）', src.indexOf('yearUse:OKe?bb:void 0') > 0);
  ok('#10 B() 对 null/undefined/NaN 输出 --', src.indexOf('function B(t,e=1){return t==null||!isFinite(Number(t))?"--"') > 0);
  ok('旧字段 todayUse/monthUse/monthlyUse/source 仍在顶层（旧脚本不受影响）',
    src.indexOf(',source:g.source==="plc"?"plc":"none",ts:String(g.ts||""),view:g.view||null,baseline:g.baseline||null}') > 0);
}

console.log('\n' + (fail === 0 ? '全部通过' : '存在失败') + '：PASS ' + pass + ' / FAIL ' + fail);
process.exit(fail === 0 ? 0 : 1);

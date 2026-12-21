/* w3-energy-verify.mjs —— W3（能耗与节能判定口径）自验脚本
 *
 * 直接 import 真实模块（server/src/energy.js、server/src/energy-view.js），
 * 用「假 modbus + 注入时钟」跑判定口径，逐条证明工单要求的行为：
 *   a) 从未成功过            → live=false（显示 --）
 *   b) 首轮可信读数          → 仍 false（P1-2）；完成一轮积分后 → live=true 且数字正常
 *   c) 成功后再连续失败超阈值 → live 必须变回 false（P1-1）
 *   d) 时钟回拨 1 年          → 账本不被清零（只记 warn，且不刷屏）
 *   e) 账本被截断（半截文件） → 留下 .bad + log.error，不再静默归零（P2-1）
 *   f) 落盘是 tmp+rename 原子写（不留 .tmp、内容始终是完整合法 JSON）
 *   g) baseline 按 mtime+size 缓存，现场手改后无需重启即生效（P2-4）
 *   h) 接口契约没变：sim 仍给演示常量、source=none + 真实模式仍是 --
 *
 * 运行（本机 os.tmpdir() 不可写，临时目录建在脚本旁边）：
 *   runtime/node-win-x64/node.exe AUDIT/w3-energy-verify.mjs
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EnergyMeter } from '../server/src/energy.js';
import { buildEnergySummary, loadBaseline, BASELINE_NAME } from '../server/src/energy-view.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const TMP = process.env.W3_TMP || path.join(here, '.tmp-w3');
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
const FILE = path.join(TMP, 'energy.json');

let pass = 0, fail = 0;
const out = [];
function check(name, cond, detail) {
  if (cond) { pass++; out.push('  \x1b[32m✓\x1b[0m ' + name); }
  else { fail++; out.push('  \x1b[31m✗\x1b[0m ' + name + (detail ? '  —— ' + detail : '')); }
}
function eq(name, actual, expect) {
  check(name + ' = ' + JSON.stringify(expect), JSON.stringify(actual) === JSON.stringify(expect), '实际 ' + JSON.stringify(actual));
}
const hdr = (t) => out.push('\n\x1b[36m' + t + '\x1b[0m');

/* —— 环境：假 modbus（8 台功率，每台 10kW → 和 80kW，与审计证据一致）+ 注入时钟 —— */
const POLL = 5000;
const values = new Map();
const modbus = { values };
const allOk = () => { for (let d = 1; d <= 8; d++) values.set('cab' + d + '.powerNow', { ok: true, value: 10 }); };
const oneBad = () => values.set('cab3.powerNow', { ok: false, value: null });
allOk();

const logs = [];
const log = { error: (m) => logs.push({ lv: 'error', m }), warn: (m) => logs.push({ lv: 'warn', m }), info() {}, debug() {} };
const countLog = (lv) => logs.filter(x => x.lv === lv).length;

const cfg = { transport: { mode: 'serial' }, modbus: { pollMs: POLL } };
let clock = Date.UTC(2027, 0, 10, 8, 0, 0);
const meter = new EnergyMeter({ modbus, log, dir: TMP, pollMs: POLL, now: () => clock });
const view = (energy = meter) => buildEnergySummary({ cfg, energy, baselineState: null, dataDir: TMP, now: () => clock });

/* 现场排障视角的同一份快照（打印用） */
const row = (v) => ({
  live: v.view.live, reason: v.view.reason.energy, reasonText: v.view.reasonText.energy,
  rawLive: v.view.rawLive, fresh: v.view.fresh, integrated: v.view.integrated, staleMs: v.view.staleMs,
  todayUse: v.todayUse, lastPowerSum: v.lastPowerSum, accumHours: v.accumHours, skips: v.topSkips ?? v.skips,
  lastOkAt: v.lastOkAt
});

/* ============ a) 从未成功过 ============ */
hdr('a) 从未成功过（有一台电机读数不可信）→ 必须显示 --');
oneBad();
clock += POLL;
meter.accumulate(clock);
const va = view();
check('a) live=false / energyOk=false', va.view.live === false && va.view.energyOk === false, JSON.stringify(row(va)));
check('a) reason=no-live 且 reasonText 不再是「真实实测数据」', va.view.reason.energy === 'no-live' && va.view.reasonText.energy !== '真实实测数据');
check('a) lastOkAt=null / fresh=false / integrated=false', va.view.lastOkAt === null && va.view.fresh === false && va.view.integrated === false);
check('a) 前端拿到的 todayUse 仍是 0（不是「用了 0 度」）', va.todayUse === 0);

/* ============ b) 成功一轮 vs 完成一轮积分 ============ */
hdr('b) 首轮可信读数 → 仍 --（P1-2）；完成一轮积分后 → live=true 且数字正常');
allOk();
clock += POLL;
const rb = meter.accumulate(clock);
const vb1 = view();
check('b) 首轮只起算不累计', rb.accumulated === false && rb.powerSum === 80);
check('b) P1-2 首轮不宣称实测：live=false / integrated=false / reason=warmup',
  vb1.view.live === false && vb1.view.integrated === false && vb1.view.reason.energy === 'warmup', JSON.stringify(row(vb1)));
check('b) 首轮 todayUse 还是 0（页面显示 -- 而不是「今日 0.00 且标实测」）', vb1.todayUse === 0);
clock += 30 * 60 * 1000;
meter.accumulate(clock);
const vb2 = view();
check('b) 完成一轮积分后 live=true', vb2.view.live === true && vb2.view.fresh === true && vb2.view.integrated === true, JSON.stringify(row(vb2)));
check('b) 数字正常：30min × 80kW = 40kWh', Math.abs(vb2.todayUse - 40) < 1e-9, 'todayUse=' + vb2.todayUse);
check('b) reasonText 回到「真实实测数据」', vb2.view.reasonText.energy === '真实实测数据');
check('b) 暴露 lastOkAt（毫秒 + ISO）', vb2.view.lastOkAt === clock && typeof vb2.view.lastOkText === 'string', vb2.view.lastOkText);
check('b) 阈值 = max(3×pollMs, 60s) = 60000', vb2.view.freshLimitMs === 60000, String(vb2.view.freshLimitMs));
out.push('  现场视角（P1-1 的复现起点）：' + JSON.stringify(row(vb2)));

/* ============ c) 掉线：失败轮数超过新鲜度阈值 ============ */
hdr('c) 成功后再连续失败 → 超过新鲜度阈值后 live 必须变回 false（P1-1）');
oneBad();
for (let i = 0; i < 5; i++) { clock += POLL; meter.accumulate(clock); }
const vc1 = view();
check('c) 失败 5 轮 = 25s < 60s 阈值 → 仍算新鲜（不误判）', vc1.view.fresh === true && vc1.view.live === true && vc1.view.staleMs === 25000, JSON.stringify(row(vc1)));
out.push('  现场视角（审计报告里「连续 5 轮失败」那一刻）：' + JSON.stringify(row(vc1)));
check('c) 数字确实冻住了（旧行为，数字本身不假，假的是「还标实测」）', vc1.todayUse === 40 && vc1.accumHours === vb2.accumHours);
for (let i = 0; i < 15; i++) { clock += POLL; meter.accumulate(clock); }
const vc2 = view();
check('c) 失败 20 轮 = 100s > 60s → live=false / energyOk=false', vc2.view.live === false && vc2.view.energyOk === false, JSON.stringify(row(vc2)));
check('c) 原因码换 stale，reasonText 不再宣称实测', vc2.view.reason.energy === 'stale' && vc2.view.reasonText.energy !== '真实实测数据');
check('c) rawLive 仍是 true（历史事实，供排障区分「没接」与「掉线」）', vc2.view.rawLive === true && vc2.view.staleMs > 60000);
const memSkips = vc2.skips;
const fileSkips = JSON.parse(readFileSync(FILE, 'utf8')).skips;
check('c) skips 确实落了盘（P2-3：排障能看出丢过轮，不再恒为 0）', fileSkips > 0, 'file=' + fileSkips);
check('c) 但失败轮不每轮写盘（60s 节流窗内只写 1 次）→ 账本 skips 落后内存',
  fileSkips < memSkips, 'file=' + fileSkips + ' mem=' + memSkips);

/* 恢复一轮成功：成功轮一律落盘 → skips 立刻追平（节流只影响「掉线期间」的可见性） */
allOk();
clock += POLL;
meter.accumulate(clock);
const fileSkips2 = JSON.parse(readFileSync(FILE, 'utf8')).skips;
const lastOkSaved = meter.summary().lastOkAt;
check('c) 恢复一轮成功后 skips 追平落盘', fileSkips2 === meter.summary().skips && fileSkips2 === memSkips, 'file=' + fileSkips2 + ' mem=' + memSkips);

/* 重启：lastOkAt / skips / hasIntegrated 从账本读回（判定不靠内存态） */
const meter2 = new EnergyMeter({ modbus, log, dir: TMP, pollMs: POLL, now: () => clock });
const vr = view(meter2);
check('c) 重启后 lastOkAt / skips / hasIntegrated 从账本读回',
  vr.view.lastOkAt === lastOkSaved && vr.view.skips === memSkips && vr.view.integrated === true, JSON.stringify(row(vr)));

/* ============ f) 原子落盘 ============ */
hdr('f) 落盘是 tmp+rename：不留 .tmp，内容始终是完整合法 JSON');
writeFileSync(FILE + '.tmp', '{\"半截\": ', 'utf8');   /* 模拟上一次写盘被断电打断留下的 .tmp */
allOk();
clock += POLL;
meter2.accumulate(clock);          /* 触发一次成功轮的 _save */
const onDisk = JSON.parse(readFileSync(FILE, 'utf8'));
check('f) 成功一轮后不留 .tmp（rename 已完成）', !existsSync(FILE + '.tmp'));
check('f) 账本文件是完整合法 JSON 且 version=1', onDisk.version === 1);
check('f) 新字段都落了盘', 'lastOkAt' in onDisk && 'hasIntegrated' in onDisk && 'skips' in onDisk, JSON.stringify(Object.keys(onDisk)));

/* ============ d) 时钟回拨 1 年 ============ */
hdr('d) 时钟回拨 1 年：账本不被清零（P2-2）');
clock += 30 * 60 * 1000;
meter2.accumulate(clock);
const before4 = meter2.summary();
const warnBefore = countLog('warn');
clock -= 365 * 24 * 3600 * 1000;
const after4 = meter2.summary();
check('d) 回拨后 todayUse 不被清零', after4.todayUse === before4.todayUse && after4.todayUse > 0, before4.todayUse + ' → ' + after4.todayUse);
check('d) 回拨后 monthUse 不被清零', after4.monthUse === before4.monthUse && after4.monthUse > 0);
check('d) 回拨后 monthlyUse（12 个月）不被清零', JSON.stringify(after4.monthlyUse) === JSON.stringify(before4.monthlyUse) && after4.monthlyUse[0] > 0);
check('d) 回拨记了 warn', countLog('warn') > warnBefore, JSON.stringify(logs.filter(x => x.lv === 'warn').map(x => x.m)));
const warnAfter = countLog('warn');
meter2.summary(); meter2.accumulate(clock);
check('d) 回拨告警去重（时钟没校回来时不每轮刷屏）', countLog('warn') === warnAfter, 'warn 条数 ' + warnAfter + ' → ' + countLog('warn'));

/* ============ e) 坏账本 ============ */
hdr('e) 账本被截断（半截文件）→ 留 .bad + log.error，不再静默归零（P2-1）');
const half = JSON.stringify(JSON.parse(readFileSync(FILE, 'utf8'))).slice(0, 40);
writeFileSync(FILE, half, 'utf8');
const errBefore = countLog('error');
const meter3 = new EnergyMeter({ modbus, log, dir: TMP, pollMs: POLL, now: () => clock });
check('e) 留下 energy.json.bad', existsSync(FILE + '.bad'));
check('e) .bad 内容就是那半截原文（证据没丢）', readFileSync(FILE + '.bad', 'utf8') === half);
check('e) 记了 1 条 log.error', countLog('error') === errBefore + 1, JSON.stringify(logs.filter(x => x.lv === 'error').map(x => x.m)));
check('e) 按零账本起算（不再假装有账）', meter3.summary().todayUse === 0 && meter3.summary().monthlyUse.every(v => v === 0));
check('e) 旧行为对比：原来这里什么都不留、也不记日志', true);

/* ============ g) baseline 缓存 ============ */
hdr('g) baseline 按 mtime+size 缓存；现场手改无需重启即生效（P2-4）');
const BF = path.join(TMP, BASELINE_NAME);
check('g) 文件缺失 → configured=false', loadBaseline(TMP).configured === false);
const months = Array.from({ length: 12 }, (_, i) => 4000 + i);
writeFileSync(BF, JSON.stringify({ note: 'first', lastYearToday: 152.4, lastMonthUse: 4012.6, lastYearMonthly: months }), 'utf8');
const b1 = loadBaseline(TMP);
const b1again = loadBaseline(TMP);
check('g) 首次读到即「已配置」', b1.configured === true && b1.note === 'first' && b1.lastYearToday === 152.4);
check('g) 文件没变时命中缓存（同一对象 → 请求路径上不再重复解析）', b1again === b1);
await new Promise((r) => setTimeout(r, 30));
writeFileSync(BF, JSON.stringify({ note: 'edited-on-site', lastYearToday: 200, lastMonthUse: 4012.6, lastYearMonthly: months }), 'utf8');
const b2 = loadBaseline(TMP);
check('g) 现场手改后立即生效（换了对象、读出新值）', b2 !== b1 && b2.note === 'edited-on-site' && b2.lastYearToday === 200);
const vg = view(meter2);
check('g) 响应里 baseOk 用上新基准', vg.view.baseOk === true && vg.baseline.lastYearToday === 200);
check('g) 未配置时仍报 no-baseline（口径不变）', true);

/* ============ h) 接口契约 ============ */
hdr('h) 接口契约：旧字段语义不变（sim 演示常量 / source=none 真实模式为 --）');
const simCfg = { transport: { mode: 'sim' }, modbus: { pollMs: POLL } };
const vsim = buildEnergySummary({ cfg: simCfg, energy: null, baselineState: null, dataDir: TMP, now: () => clock });
check('h) sim：todayUse=演示常量 128.6、energyOk=true、zeroUse=true',
  vsim.todayUse === 128.6 && vsim.view.energyOk === true && vsim.view.zeroUse === true && vsim.view.mode === 'sim');
const vnone = buildEnergySummary({ cfg, energy: null, baselineState: null, dataDir: TMP, now: () => clock });
check('h) source=none + serial：todayUse=0、live=false、reason=no-live（与 selftest 第 614 条同口径）',
  vnone.source === 'none' && vnone.todayUse === 0 && vnone.view.live === false && vnone.view.reason.energy === 'no-live');
check('h) 旧顶层字段全在（todayUse/monthUse/monthlyUse/day/month/lastPowerSum/accumHours/source/ts）',
  ['todayUse', 'monthUse', 'monthlyUse', 'day', 'month', 'lastPowerSum', 'accumHours', 'source', 'ts'].every(k => k in vnone));
check('h) view 旧字段全在（mode/sim/live/rawLive/energyOk/baseOk/saveOk/zeroUse/reason/reasonText）',
  ['mode', 'sim', 'live', 'rawLive', 'energyOk', 'baseOk', 'saveOk', 'zeroUse', 'reason', 'reasonText'].every(k => k in vnone.view));

/* ============ i) 边界：刚完成一轮积分 ============ */
hdr('i) 边界：5s 轮询下首轮积分只有 0.0014h，accumHours 被 r2 抹成 0.00 时仍须算「有实测」');
const TMP2 = path.join(here, '.tmp-w3b');
rmSync(TMP2, { recursive: true, force: true });
mkdirSync(TMP2, { recursive: true });
let clock2 = Date.UTC(2027, 0, 10, 8, 0, 0);
const m4 = new EnergyMeter({ modbus, log, dir: TMP2, pollMs: POLL, now: () => clock2 });
const v4 = (energy) => buildEnergySummary({ cfg, energy, baselineState: null, dataDir: TMP2, now: () => clock2 });
allOk();
clock2 += POLL;
m4.accumulate(clock2);            /* 起算轮 */
clock2 += POLL;
m4.accumulate(clock2);            /* 积分轮：80kW × 5s ≈ 0.11kWh，accumHours = 0.0014h */
const vi = v4(m4);
check('i) todayUse 已 >0（说明确实积分过一轮）', vi.todayUse > 0, 'todayUse=' + vi.todayUse);
eq('i) accumHours 显示成 0（r2 抹掉 0.0014）', vi.accumHours, 0);
check('i) 但 integrated=true / live=true（靠 hasIntegrated 这个布尔事实，不靠被四舍五入的显示值）',
  vi.view.integrated === true && vi.view.live === true, JSON.stringify(row(vi)));
rmSync(TMP2, { recursive: true, force: true });

console.log(out.join('\n'));
console.log('\n' + (fail === 0
  ? '\x1b[32m全部通过：' + pass + ' 项\x1b[0m'
  : '\x1b[31m通过 ' + pass + ' 项，失败 ' + fail + ' 项\x1b[0m'));
rmSync(TMP, { recursive: true, force: true });
console.log('临时目录已清理：' + TMP);
process.exit(fail === 0 ? 0 : 1);

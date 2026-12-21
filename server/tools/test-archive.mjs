// 归档功能端到端测试：EnergyMeter 归档 + energy-view 基准取用与缺失防护
import { pathToFileURL, fileURLToPath } from 'node:url';
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CAND1 = path.resolve(HERE, '../src');
const ROOT = (existsSync(path.join(CAND1, 'energy.js')) || existsSync(path.join(CAND1, 'modbus')))
  ? CAND1
  : 'C:/Users/J_Lin/Desktop/公司/空调小系统-交付/plc-sim-test/hvac-ac/server/src';
const { EnergyMeter } = await import(pathToFileURL(ROOT + '/energy.js').href);
const { buildEnergySummary, loadArchive } = await import(pathToFileURL(ROOT + '/energy-view.js').href);

let pass = 0, fail = 0;
const ok = (cond, name) => { if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name); } };
const T = (s) => new Date(s).getTime();

// mock modbus：8 台全可信，功率 10kW
const mkModbus = (okFlag = true) => ({
  values: new Map(Array.from({ length: 8 }, (_, i) => [`cab${i + 1}.powerNow`, { ok: okFlag, value: 10 }]))
});
const log = { warn: () => {}, error: () => {} };

// ---------- 场景 1：正常跨日归档 + 关机 2 天补 null ----------
{
  const dir = mkdtempSync(path.join(tmpdir(), 'arch1-'));
  let clock = T('2026-06-10T10:00:00');
  const m = new EnergyMeter({ modbus: mkModbus(), log, dir, pollMs: 5000, now: () => clock });
  m.accumulate(clock);                    // 首轮起算
  clock += 5000; m.accumulate(clock);     // 累计 10kW*5s
  clock = T('2026-06-10T23:50:00'); m.accumulate(clock); // 23:50 最后一轮
  clock = T('2026-06-13T08:00:00');       // 关机 2 天（11、12 号）后开机
  m.accumulate(clock);
  const a = JSON.parse(readFileSync(path.join(dir, 'energy-daily.json'), 'utf8'));
  ok(a.days['2026-06-10'] > 0, 's1: 6-10 归档真实值 ' + a.days['2026-06-10']);
  ok(a.days['2026-06-11'] === null && a.days['2026-06-12'] === null, 's1: 跳过的 2 天记 null');
  ok(a.days['2026-06-13'] === undefined, 's1: 今天不归档（未完结）');
  ok(m.state.todayUse >= 0 && m.state.day === '2026-06-13', 's1: 账本翻到新一天');
  rmSync(dir, { recursive: true, force: true });
}

// ---------- 场景 2：当天运行但功率全程不可信 → 归档 null（不是 0） ----------
{
  const dir = mkdtempSync(path.join(tmpdir(), 'arch2-'));
  let clock = T('2026-06-10T09:00:00');
  const m = new EnergyMeter({ modbus: mkModbus(false), log, dir, pollMs: 5000, now: () => clock });
  m.accumulate(clock);                    // 全天只读到坏数据
  clock = T('2026-06-11T08:00:00'); m.accumulate(clock);
  const a = JSON.parse(readFileSync(path.join(dir, 'energy-daily.json'), 'utf8'));
  ok(a.days['2026-06-10'] === null, 's2: 无可信读数的天 = null（非 0）');
  rmSync(dir, { recursive: true, force: true });
}

// ---------- 场景 3：跨月归档 + 跳月补 null ----------
{
  const dir = mkdtempSync(path.join(tmpdir(), 'arch3-'));
  let clock = T('2026-05-15T10:00:00');
  const m = new EnergyMeter({ modbus: mkModbus(), log, dir, pollMs: 5000, now: () => clock });
  m.accumulate(clock);
  clock += 3600e3; m.accumulate(clock);   // 1 小时
  clock = T('2026-07-02T09:00:00'); m.accumulate(clock);  // 跳过整个 6 月
  const a = JSON.parse(readFileSync(path.join(dir, 'energy-daily.json'), 'utf8'));
  ok(a.months['2026-05'] > 0, 's3: 5 月归档 ' + a.months['2026-05']);
  ok(a.months['2026-06'] === null, 's3: 跳过的 6 月记 null');
  ok(a.days['2026-05-15'] > 0, 's3: 跨月当天 5-15 也归档');
  rmSync(dir, { recursive: true, force: true });
}

// ---------- 场景 4：重启恢复（账本里有量但标志丢失 → 归档不误记 null） ----------
{
  const dir = mkdtempSync(path.join(tmpdir(), 'arch4-'));
  let clock = T('2026-06-10T09:00:00');
  let m = new EnergyMeter({ modbus: mkModbus(), log, dir, pollMs: 5000, now: () => clock });
  m.accumulate(clock); clock += 5000; m.accumulate(clock);   // 有量
  // 模拟重启：新实例读同一账本
  m = new EnergyMeter({ modbus: mkModbus(), log, dir, pollMs: 5000, now: () => clock });
  clock = T('2026-06-11T08:00:00'); m.accumulate(clock);
  const a = JSON.parse(readFileSync(path.join(dir, 'energy-daily.json'), 'utf8'));
  ok(a.days['2026-06-10'] > 0, 's4: 重启后归档仍拿到真实值 ' + a.days['2026-06-10']);
  rmSync(dir, { recursive: true, force: true });
}

// ---------- 场景 5：全新账本首轮 → 不产生归档垃圾 ----------
{
  const dir = mkdtempSync(path.join(tmpdir(), 'arch5-'));
  const clock = T('2026-06-10T09:00:00');
  const m = new EnergyMeter({ modbus: mkModbus(), log, dir, pollMs: 5000, now: () => clock });
  m.accumulate(clock);
  ok(!existsSync(path.join(dir, 'energy-daily.json')), 's5: 首日无归档文件（未跨日）');
  rmSync(dir, { recursive: true, force: true });
}

// ---------- 场景 6：energy-view —— 归档优先 + 回落手填 + 缺失防护 ----------
{
  const dir = mkdtempSync(path.join(tmpdir(), 'arch6-'));
  // 手填基准（去年 2025 全部 12 个月 + 日/月）
  writeFileSync(path.join(dir, 'energy-baseline.json'), JSON.stringify({
    lastYearToday: 152.4, lastMonthUse: 4012.6,
    lastYearMonthly: [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000, 1100, 1200]
  }));
  // 归档：去年 6 月实测 3900（覆盖手填的 600）；本月 6-01 缺、6-02~6-08 有数（今天 6-09）
  writeFileSync(path.join(dir, 'energy-daily.json'), JSON.stringify({
    version: 1,
    days: { '2026-06-01': null, '2026-06-02': 140, '2026-06-03': 141, '2026-06-04': 139, '2026-06-05': 142, '2026-06-06': 140, '2026-06-07': 141, '2026-06-08': 140 },
    months: { '2025-06': 3900, '2025-07': 4100 }
  }));
  const nowMs = T('2026-06-09T12:00:00');
  const cfg = { transport: { mode: 'tcp' }, modbus: { pollMs: 5000 } };
  const energy = { summary: () => ({ source: 'plc', lastPowerSum: 80, lastOkAt: nowMs - 1000, hasIntegrated: true, todayUse: 60, monthUse: 400, monthlyUse: new Array(12).fill(0), accumHours: 5, skips: 0, day: '2026-06-09', month: '2026-06' }) };
  const s = buildEnergySummary({ cfg, energy, baselineState: null, dataDir: dir, now: () => nowMs });

  ok(s.baseline.lastMonthUse === 3900, 's6: 月基准取归档实测 3900（非手填 4012.6）');
  ok(s.baseline.sourceMonth === 'archive', 's6: 月基准来源标注 archive');
  ok(s.baseline.lastYearToday === 152.4 && s.baseline.sourceDay === 'manual', 's6: 去年同日归档没有 → 回落手填');
  ok(s.baseline.lastYearMonthly[5] === 3900 && s.baseline.lastYearMonthly[0] === 100, 's6: 年基准逐月混合（归档 6 月 + 手填其余）');
  ok(s.baseline.sourceYear === 'mixed', 's6: 年基准来源 mixed');
  ok(s.view.baseOk === true, 's6: 归档+手填混合后 baseOk=true');
  ok(s.view.archive.monthMissingDays === 1, 's6: 本月缺失天 = 1（6-01）');
  ok(s.view.archive.caveat === '', 's6: 缺 1 天 < 3 不触发强警示');
  rmSync(dir, { recursive: true, force: true });
}

// ---------- 场景 7：缺失 ≥3 天触发警示 + 手填完全缺失时归档独立支撑 baseOk ----------
{
  const dir = mkdtempSync(path.join(tmpdir(), 'arch7-'));
  // 不写 baseline.json —— 只有归档（第二年场景：不再手填）
  writeFileSync(path.join(dir, 'energy-daily.json'), JSON.stringify({
    version: 1,
    days: { '2026-06-01': null, '2026-06-02': null, '2026-06-03': null, '2026-06-04': 140 },
    months: { '2025-06': 3900, '2025-01': 100, '2025-02': 200, '2025-03': 300, '2025-04': 400, '2025-05': 500, '2025-07': 700, '2025-08': 800, '2025-09': 900, '2025-10': 1000, '2025-11': 1100, '2025-12': 1200 }
  }));
  const nowMs = T('2026-06-09T12:00:00');
  const cfg = { transport: { mode: 'tcp' }, modbus: { pollMs: 5000 } };
  const energy = { summary: () => ({ source: 'plc', lastPowerSum: 80, lastOkAt: nowMs - 1000, hasIntegrated: true, todayUse: 60, monthUse: 400, monthlyUse: new Array(12).fill(0), accumHours: 5, skips: 0, day: '2026-06-09', month: '2026-06' }) };
  const s = buildEnergySummary({ cfg, energy, baselineState: null, dataDir: dir, now: () => nowMs });

  ok(s.view.baseOk === false, 's7: 归档缺去年同日日基准 → baseOk=false（严格口径）');
  ok(s.view.archive.monthMissingDays === 7, 's7: 缺失 7 天（3 个 null + 4 天无条目，8 天已过只有 1 天有数）');
  ok(s.view.archive.caveat.includes('7 天'), 's7: 触发缺失警示文案');
  rmSync(dir, { recursive: true, force: true });
}

// ---------- 场景 8：无归档（第一年部署）行为与旧版完全一致 ----------
{
  const dir = mkdtempSync(path.join(tmpdir(), 'arch8-'));
  writeFileSync(path.join(dir, 'energy-baseline.json'), JSON.stringify({
    lastYearToday: 152.4, lastMonthUse: 4012.6,
    lastYearMonthly: [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000, 1100, 1200]
  }));
  const nowMs = T('2026-06-09T12:00:00');
  const cfg = { transport: { mode: 'tcp' }, modbus: { pollMs: 5000 } };
  const energy = { summary: () => ({ source: 'plc', lastPowerSum: 80, lastOkAt: nowMs - 1000, hasIntegrated: true, todayUse: 60, monthUse: 400, monthlyUse: new Array(12).fill(0), accumHours: 5, skips: 0, day: '2026-06-09', month: '2026-06' }) };
  const s = buildEnergySummary({ cfg, energy, baselineState: null, dataDir: dir, now: () => nowMs });
  ok(s.baseline.lastMonthUse === 4012.6 && s.baseline.sourceMonth === 'manual', 's8: 无归档回落手填');
  ok(s.view.archive.exists === false && s.view.archive.monthMissingDays === 0, 's8: 无归档不误报缺失');
  ok(s.view.baseOk === true, 's8: baseOk 与旧版一致');
  rmSync(dir, { recursive: true, force: true });
}

// ---------- 场景 9：sim 模式完全不受归档影响 ----------
{
  const dir = mkdtempSync(path.join(tmpdir(), 'arch9-'));
  writeFileSync(path.join(dir, 'energy-daily.json'), JSON.stringify({ version: 1, days: { '2025-06-09': 999 }, months: { '2025-06': 888 } }));
  const nowMs = T('2026-06-09T12:00:00');
  const cfg = { transport: { mode: 'sim' }, modbus: { pollMs: 5000 } };
  const s = buildEnergySummary({ cfg, energy: null, baselineState: null, dataDir: dir, now: () => nowMs });
  ok(s.view.sim === true && s.baseline.sourceMonth === 'demo', 's9: sim 模式基准来源仍是 demo');
  ok(s.view.archive.monthMissingDays === 0, 's9: sim 不统计缺失');
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n==== ${pass} pass / ${fail} fail ====`);
process.exit(fail ? 1 : 0);

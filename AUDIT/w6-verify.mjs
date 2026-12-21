/* w6-verify.mjs — W6 自验脚本（union / warn / ab / kill）
 *
 * 用法（在包根执行）：
 *   runtime\node-win-x64\node.exe AUDIT\w6-verify.mjs                  # 全部
 *   runtime\node-win-x64\node.exe AUDIT\w6-verify.mjs union warn       # 只跑指定段
 *   ... w6-verify.mjs ab   [--before <目录>]    # A/B：修复前副本（含 config.js、selftest.js）
 *   ... w6-verify.mjs kill                     # 在真实包里强杀自检，比现场 config.json 哈希
 *
 * 目录约定：沙箱一律建在 server/.tmp-selftest/w6-verify/ 下（在 server/ 里才能解析 node_modules），
 * 跑完自动清理（W6_KEEP=1 保留）；真实 server/config.json 只读、只算哈希，脚本不写它。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SERVER = path.join(ROOT, 'server');
const NODE = path.join(ROOT, 'runtime', 'node-win-x64', 'node.exe');
const SCRATCH = path.join(SERVER, '.tmp-selftest', 'w6-verify');
const FIELD_CFG = path.join(SERVER, 'config.json');
const DEFAULT_CFG = path.join(SERVER, 'config.default.json');
const FIELD_SHA0 = crypto.createHash('sha256').update(readFileSync(FIELD_CFG)).digest('hex');

const argv = process.argv.slice(2);
const beforeIdx = argv.indexOf('--before');
const BEFORE_DIR = beforeIdx >= 0 ? path.resolve(argv[beforeIdx + 1]) : path.join(SERVER, '.tmp-selftest', 'w6', 'pristine');
const modes = argv.filter((a, i) => !a.startsWith('--') && (beforeIdx < 0 || i !== beforeIdx + 1));
const want = (m) => !modes.length || modes.includes(m);
const hasBefore = existsSync(path.join(BEFORE_DIR, 'config.js'));

let pass = 0, fail = 0;
function ck(name, cond, detail) {
  if (cond) pass++; else fail++;
  console.log((cond ? '  [PASS] ' : '  [FAIL] ') + name + (detail != null && !cond ? '  —— ' + detail : ''));
}
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const sha16 = (buf) => sha(buf == null ? '' : buf).slice(0, 16);
const readIf = (p) => (existsSync(p) ? readFileSync(p) : null);
const jread = (p) => JSON.parse(readFileSync(p, 'utf8'));
const jstr = (o) => JSON.stringify(o, null, 2) + '\n';
const rmrf = (p) => rmSync(p, { recursive: true, force: true });
/* 递归复制。不用 fs.cpSync(recursive)：本包 runtime 的 node v22.22.2 上它会直接段错误（见报告自验记录）。 */
function copyTree(src, dst) {
  mkdirSync(dst, { recursive: true });
  readdirSync(src).forEach((e) => {
    const s = path.join(src, e), d = path.join(dst, e);
    if (statSync(s).isDirectory()) copyTree(s, d); else copyFileSync(s, d);
  });
}

/* ---------- 沙箱：一份 config.js + 出厂默认表的独立副本（它的 SERVER_ROOT 就是沙箱目录） ---------- */
function makeCfgSandbox(tag, configJsPath) {
  const dir = path.join(SCRATCH, 'union', tag);
  rmrf(dir);
  mkdirSync(dir, { recursive: true });
  copyTree(path.join(SERVER, 'src'), path.join(dir, 'src'));
  copyFileSync(DEFAULT_CFG, path.join(dir, 'config.default.json'));
  copyFileSync(configJsPath, path.join(dir, 'src', 'config.js'));
  return dir;
}

async function runUnionSuite(tag, configJsPath) {
  const dir = makeCfgSandbox(tag, configJsPath);
  const mod = await import(pathToFileURL(path.join(dir, 'src', 'config.js')).href);
  const file = path.join(dir, 'config.json');
  const results = {};
  const scenario = async (id, oldCfg, env) => {
    if (oldCfg === null) rmrf(file); else writeFileSync(file, jstr(oldCfg), 'utf8');
    Object.keys(env || {}).forEach((k) => { process.env[k] = env[k]; });
    const cfg = mod.loadConfig();
    const warnings = (cfg.__warnings || []).slice();
    const mode = cfg.transport.mode;
    mod.saveUserConfig(cfg);
    Object.keys(env || {}).forEach((k) => { delete process.env[k]; });
    results[id] = { after: existsSync(file) ? jread(file) : null, warnings, mode };
    return results[id];
  };
  await scenario('U1', { transport: { mode: 'sim' } });                                        /* 工单判据①：等于默认值但显式写过 */
  await scenario('U2', { transport: { mode: 'serial' } });                                     /* 工单判据②：现场真值 */
  await scenario('U3', { modbus: { verifyWrite: true } });                                     /* 显式写，取值==默认值 true */
  await scenario('U4', { modbus: { points: [{ key: 'x' }], pointStats: { total: 1 }, writeEnabled: true } }); /* 派生字段不得复活 */
  await scenario('U5', { leaves: { onStale: 'hold' } });                                        /* 取值==默认值 'hold' */
  await scenario('U8', null);                                                                  /* 首次运行：播种后再保存 */
  return { dir, results };
}

/* ---------- union：工单第二件事 ---------- */
async function unionMode() {
  console.log('\n=== §2 saveUserConfig：不得静默抹掉"操作员显式写过"的键 ===');
  const A = (await runUnionSuite('fixed', path.join(SERVER, 'src', 'config.js'))).results;
  const m1 = A.U1.after.transport && A.U1.after.transport.mode;
  ck('U1 旧文件 transport.mode=sim（==默认值）→ 保存后 transport 仍在且仍为 sim', m1 === 'sim', JSON.stringify(A.U1.after));
  ck('U2 旧文件 transport.mode=serial → 保存后仍为 serial',
    A.U2.after.transport && A.U2.after.transport.mode === 'serial', JSON.stringify(A.U2.after));
  ck('U3 旧文件显式 modbus.verifyWrite=true（==默认值）→ 保存后键仍在',
    A.U3.after.modbus && A.U3.after.modbus.verifyWrite === true, JSON.stringify(A.U3.after));
  ck('U4 旧文件里被 dump 过的 modbus.points/pointStats 不得复活',
    A.U4.after.modbus && !('points' in A.U4.after.modbus) && !('pointStats' in A.U4.after.modbus) && A.U4.after.modbus.writeEnabled === true,
    JSON.stringify(A.U4.after.modbus));
  ck('U5 旧文件 leaves.onStale=hold（==默认值）→ 保存后键仍在',
    A.U5.after.leaves && A.U5.after.leaves.onStale === 'hold', JSON.stringify(A.U5.after));
  ck('U8 首次运行播种（transport.mode=sim）后再保存 → 键仍在、不退回"没配过"',
    A.U8.after.transport && A.U8.after.transport.mode === 'sim', JSON.stringify(A.U8.after));
  console.log('  [证据] U1 保存后的文件全文：' + JSON.stringify(A.U1.after));
  console.log('  [观察] U1 的 _updatedAt=' + JSON.stringify(A.U1.after._updatedAt) + '（旧文件里的 _updatedAt 被 diffFrom 当"非默认值"带进 patch，于是时间戳不前进；本工单未动，见报告"未修"）');

  if (hasBefore) {
    const B = (await runUnionSuite('before', path.join(BEFORE_DIR, 'config.js'))).results;
    console.log('  --- A/B：同一组用例跑在修复前的 config.js 上 ---');
    console.log('  修复前 U1 保存后的文件全文：' + JSON.stringify(B.U1.after));
    ck('A/B 复现事故②：修复前"旧文件 transport.mode=sim"保存一次 → transport 块整体消失',
      !B.U1.after.transport, JSON.stringify(B.U1.after));
    ck('A/B 修复前 U3（verifyWrite=true，==默认值）同样被抹掉', !(B.U3.after.modbus && 'verifyWrite' in B.U3.after.modbus),
      JSON.stringify(B.U3.after));
    ck('A/B 修复前 U2（serial，!=默认值）保持 serial —— 丢的只是"等于默认值"的键',
      B.U2.after.transport && B.U2.after.transport.mode === 'serial');
  } else {
    console.log('  （未找到修复前副本 ' + BEFORE_DIR + '，跳过 A/B）');
  }
}

/* ---------- warn：工单追加的第三件事 ---------- */
const WARN_RE = /transport\.mode 未在 config\.json 中显式配置/;
async function warnMode() {
  console.log('\n=== §3 loadConfig：transport.mode 没在 config.json 里显式写出时的告警 ===');
  const sbx = makeCfgSandbox('warn', path.join(SERVER, 'src', 'config.js'));
  const mod = await import(pathToFileURL(path.join(sbx, 'src', 'config.js')).href);
  const file = path.join(sbx, 'config.json');
  const cases = [
    ['W1 用户文件里没有 transport 段', {}, {}, (r) => r.has && r.mode === 'sim'],
    ['W2 用户文件显式写 sim（有意选择）', { transport: { mode: 'sim' } }, {}, (r) => !r.has && r.mode === 'sim'],
    ['W3 用户文件显式写 serial', { transport: { mode: 'serial' } }, {}, (r) => !r.has && r.mode === 'serial'],
    ['W4 用户文件显式写 tcp', { transport: { mode: 'tcp' } }, {}, (r) => !r.has && r.mode === 'tcp'],
    ['W5 没写，但被 HVAC_TRANSPORT=serial 覆盖', {}, { HVAC_TRANSPORT: 'serial' }, (r) => !r.has && r.mode === 'serial'],
    ['W6 只写了 transport:{}（mode 仍没写）', { transport: {} }, {}, (r) => r.has && r.mode === 'sim'],
    ['W7 写了非法值 xyz（另有"不合法"告警，不重复报"未配置"）', { transport: { mode: 'xyz' } }, {},
      (r) => !r.has && r.mode === 'sim' && r.warnings.some((w) => /不合法/.test(w))],
  ];
  let text = '';
  for (const [name, oldCfg, env, expect] of cases) {
    writeFileSync(file, jstr(oldCfg), 'utf8');
    Object.keys(env).forEach((k) => { process.env[k] = env[k]; });
    const cfg = mod.loadConfig();
    Object.keys(env).forEach((k) => { delete process.env[k]; });
    const warnings = cfg.__warnings || [];
    const r = { has: warnings.some((w) => WARN_RE.test(w)), mode: cfg.transport.mode, warnings };
    ck(name + ' → ' + (expect(r) ? '告警/取值符合预期' : '不符合预期'), expect(r),
      'hasWarn=' + r.has + ' mode=' + r.mode + ' warnings=' + JSON.stringify(warnings));
    if (r.has && !text) text = warnings.filter((w) => WARN_RE.test(w))[0];
  }
  console.log('  [证据] 新告警原文：' + text);

  if (hasBefore) {
    const b = makeCfgSandbox('warn-before', path.join(BEFORE_DIR, 'config.js'));
    const bmod = await import(pathToFileURL(path.join(b, 'src', 'config.js')).href);
    writeFileSync(path.join(b, 'config.json'), jstr({}), 'utf8');
    const bcfg = bmod.loadConfig();
    const bhas = (bcfg.__warnings || []).some((w) => WARN_RE.test(w));
    console.log('  --- A/B：修复前同一用例 ---');
    ck('A/B 复现事故③：修复前 config.json 没有 transport.mode 时，静默跑 sim、一条告警都没有',
      !bhas && bcfg.transport.mode === 'sim', JSON.stringify(bcfg.__warnings));
  }
}

/* ---------- ab：机制① 的确定性 A/B（在"PUT 落盘之后、写回之前"自杀） ---------- */
const HOOK = [
  '/* 注入用（--require 预载，不改动任何被测文件）：',
  '   把 selftest 自己发的那次 PUT /api/v1/config 收到之后立刻自杀 = 机制①的强杀瞬间：',
  '   落盘已经发生，而 selftest 的 finally 写回还没轮到。 */',
  'const orig = globalThis.fetch;',
  'let fired = false;',
  'globalThis.fetch = async function (url, opts) {',
  '  const res = await orig(url, opts);',
  "  const m = String((opts && opts.method) || '').toUpperCase();",
  "  if (!fired && m === 'PUT' && String(url).indexOf('/api/v1/config') >= 0) {",
  '    fired = true;',
  "    process.kill(process.pid, 'SIGKILL');",
  '    for (;;) { /* 不给 finally 任何机会 */ }',
  '  }',
  '  return res;',
  '};',
  ''
].join('\n');

function makeTreeSandbox(tag, selftestJs, configJs) {
  const root = path.join(SCRATCH, 'ab', tag);
  const dir = path.join(root, 'server');
  rmrf(root);
  mkdirSync(path.join(dir, 'tools'), { recursive: true });
  mkdirSync(path.join(dir, 'tmp'), { recursive: true });
  copyTree(path.join(SERVER, 'src'), path.join(dir, 'src'));
  copyFileSync(path.join(SERVER, 'baseline.json'), path.join(dir, 'baseline.json'));
  copyFileSync(DEFAULT_CFG, path.join(dir, 'config.default.json'));
  copyFileSync(FIELD_CFG, path.join(dir, 'config.json'));   /* 沙箱里的"现场文件" = 真实现场那份的字节副本 */
  copyFileSync(selftestJs, path.join(dir, 'tools', 'selftest.js'));
  copyFileSync(configJs, path.join(dir, 'src', 'config.js'));
  const hook = path.join(dir, 'w6-hook.cjs');
  writeFileSync(hook, HOOK, 'utf8');
  return { dir, hook };
}

function abMode() {
  console.log('\n=== §1 机制① 确定性 A/B：在"PUT 落盘之后、写回之前"杀进程（沙箱里做） ===');
  const variants = [];
  if (existsSync(path.join(BEFORE_DIR, 'selftest.js'))) variants.push(['修复前', 'before', path.join(BEFORE_DIR, 'selftest.js'), path.join(BEFORE_DIR, 'config.js')]);
  else console.log('  （未找到修复前副本，只跑修复后）');
  variants.push(['修复后', 'fixed', path.join(SERVER, 'tools', 'selftest.js'), path.join(SERVER, 'src', 'config.js')]);

  for (const [label, tag, stJs, cfgJs] of variants) {
    const s = makeTreeSandbox(tag, stJs, cfgJs);
    const sbxCfg = path.join(s.dir, 'config.json');
    const before = readFileSync(sbxCfg);
    const r = spawnSync(NODE, [path.join(s.dir, 'tools', 'selftest.js')], {
      cwd: ROOT,
      env: { ...process.env, TMPDIR: path.join(s.dir, 'tmp'), TMP: path.join(s.dir, 'tmp'), TEMP: path.join(s.dir, 'tmp'), NODE_OPTIONS: '--require ' + s.hook },
      encoding: 'utf8', timeout: 120000,
    });
    const after = readFileSync(sbxCfg);
    const tmpDirs = existsSync(path.join(s.dir, 'tmp')) ? readdirSync(path.join(s.dir, 'tmp')).filter((f) => f.startsWith('hvac-cfg-selftest-')) : [];
    let tmpPort = '(无副本)';
    if (tmpDirs.length) {
      const tf = path.join(s.dir, 'tmp', tmpDirs[0], 'config.json');
      tmpPort = existsSync(tf) ? (jread(tf).server || {}).port : '(副本里没有 config.json)';
    }
    console.log('  [' + label + '] 子进程 status=' + r.status + '/signal=' + r.signal + '；沙箱 config.json sha256 ' + sha16(before) + ' → ' + sha16(after) + '；临时副本 server.port=' + tmpPort);
    if (label === '修复前') {
      console.log('  [修复前] 沙箱 config.json 停在的落盘态：' + JSON.stringify(jread(sbxCfg)));
      ck('A/B 复现事故①：修复前在落盘那一刻被杀 → 文件停在"被 PUT 写过"的状态（哈希变了、transport 块消失）',
        !after.equals(before) && !jread(sbxCfg).transport, 'sha ' + sha16(before) + ' → ' + sha16(after));
    } else {
      ck('修复后同一时刻被杀 → 沙箱 config.json 逐字节未变（写盘落在临时副本上）',
        after.equals(before), 'sha ' + sha16(before) + ' → ' + sha16(after));
      ck('  且那一刻确实已经落过盘（副本里 server.port 已夹到 1）', tmpPort === 1, 'tmpPort=' + tmpPort);
    }
  }
}

/* ---------- kill：工单判据（在真实包里强杀自检） ---------- */
function killMode() {
  console.log('\n=== §1 判据：把自检跑到一半强杀，现场 server/config.json 必须逐字节相同 ===');
  const before = readFileSync(FIELD_CFG);
  const tmpRoot = path.join(SCRATCH, 'kill-tmp');
  const env = { ...process.env, TMPDIR: tmpRoot, TMP: tmpRoot, TEMP: tmpRoot };
  const delays = [2000, 2500, 3000, 3500, 4000, 4400, 4700, 4900];
  /* 定点：轮询临时副本，一看到"落盘"发生（server.port 被夹成 1）就立刻杀 —— 不靠延迟碰运气 */
  const preciseKill = () => new Promise((done) => {
    rmrf(tmpRoot); mkdirSync(tmpRoot, { recursive: true });
    const child = spawn(NODE, [path.join(SERVER, 'tools', 'selftest.js')], { cwd: ROOT, env, stdio: 'ignore' });
    const t0 = Date.now();
    let killed = false;
    const sample = () => {
      const dirs = existsSync(tmpRoot) ? readdirSync(tmpRoot).filter((f) => f.startsWith('hvac-cfg-selftest-')) : [];
      if (!dirs.length) return null;
      const tf = path.join(tmpRoot, dirs[0], 'config.json');
      try { return existsSync(tf) ? (jread(tf).server || {}).port : null; } catch (e) { return null; }
    };
    const poll = () => {
      const port = sample();
      if (port === 1 && !killed) {
        killed = true;
        child.kill('SIGKILL');
        setTimeout(() => {
          const after = readFileSync(FIELD_CFG);
          console.log('  [定点] 轮询到副本已落盘（server.port=1）后立刻杀 -> 现场 sha256 ' + sha16(after));
          ck('定点强杀（一看到落盘就杀，写回窗口内）后现场 config.json 仍逐字节相同', after.equals(before), sha16(after));
          rmrf(tmpRoot); done();
        }, 1000);
        return;
      }
      if (Date.now() - t0 > 20000) { if (!killed) { killed = true; child.kill('SIGKILL'); } setTimeout(() => { rmrf(tmpRoot); done(); }, 500); return; }
      setTimeout(poll, 5);
    };
    setTimeout(poll, 300);
  });
  const rows = [];
  return new Promise((resolve) => {
    const step = (i) => {
      if (i >= delays.length) {
        console.log('  延迟(ms)  杀法      现场 sha256(前16)  被杀时副本已落盘   现场逐字节相同');
        rows.forEach((r) => console.log('  ' + String(r.d).padEnd(9) + String(r.how).padEnd(10) + r.sha.padEnd(19) + String(r.wrote).padEnd(19) + (r.same ? '是' : '否')));
        ck('全部 ' + rows.length + ' 次强杀后现场 config.json 逐字节相同（含工单指定的 2s taskkill）', rows.every((r) => r.same));
        ck('其中至少一次发生在"PUT 已落盘"之后（副本里 server.port=1，说明已越过写盘点）',
          rows.filter((r) => r.wrote === true).length > 0,
          '已越过的次数 ' + rows.filter((r) => r.wrote === true).length + ' / ' + rows.length);
        return preciseKill().then(resolve);
      }
      rmrf(tmpRoot); mkdirSync(tmpRoot, { recursive: true });
      const child = spawn(NODE, [path.join(SERVER, 'tools', 'selftest.js')], { cwd: ROOT, env, stdio: 'ignore' });
      const d = delays[i];
      setTimeout(() => {
        let how = 'SIGKILL';
        if (i === 0) { spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { encoding: 'utf8' }); how = 'taskkill'; }
        else child.kill('SIGKILL');
        setTimeout(() => {
          const after = readFileSync(FIELD_CFG);
          const dirs = existsSync(tmpRoot) ? readdirSync(tmpRoot).filter((f) => f.startsWith('hvac-cfg-selftest-')) : [];
          let wrote = false;
          if (dirs.length) {
            const tf = path.join(tmpRoot, dirs[0], 'config.json');
            wrote = existsSync(tf) && (jread(tf).server || {}).port === 1;
          }
          rows.push({ d, how, sha: sha16(after), wrote, same: after.equals(before) });
          rmrf(tmpRoot);
          step(i + 1);
        }, 1200);
      }, d);
    };
    step(0);
  });
}

/* ---------- 主流程 ---------- */
mkdirSync(SCRATCH, { recursive: true });
console.log('w6-verify：包根 ' + ROOT);
console.log('现场 config.json sha256=' + FIELD_SHA0 + '（' + readFileSync(FIELD_CFG).length + ' 字节）');
if (want('union')) await unionMode();
if (want('warn')) await warnMode();
if (want('ab')) abMode();
if (want('kill')) await killMode();
const fieldNow = readFileSync(FIELD_CFG);
ck('收尾核对：现场 config.json 与脚本启动时逐字节相同', sha(fieldNow) === FIELD_SHA0, sha(fieldNow));
console.log('\n汇总：PASS ' + pass + ' / FAIL ' + fail);
if (!process.env.W6_KEEP) { rmrf(SCRATCH); console.log('沙箱已清理：' + SCRATCH); }
process.exit(fail === 0 ? 0 : 1);

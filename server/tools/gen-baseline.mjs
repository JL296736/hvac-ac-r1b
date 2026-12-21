/* gen-baseline.mjs — 从前端 src/core/constants.ts 抽出 DEFAULT_STATE，落成 server/baseline.json
 *
 * 为什么要这一层：后端 GET /api/v1/state 返回的全量状态必须能过前端 hydrate() 的校验
 * （cabinets 非空、每个风柜的 inlet/outlet 都能在 fans 里找到）。手写一份副本迟早和前端漂移，
 * 所以直接从前端唯一的来源文件里抽。
 *
 * 做法：用 esbuild 把 constants.ts 转成 JS 再动态 import —— 比正则抠对象字面量稳，
 * 注释 / 单引号 / 嵌套数组都不会踩坑。esbuild 来自根目录 node_modules（前端构建已带）。
 *
 * 用法：node server/tools/gen-baseline.mjs
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import esbuild from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(here, '..');
const projectRoot = path.resolve(serverRoot, '..');

const SRC = path.join(projectRoot, 'src', 'core', 'constants.ts');
const TMP_DIR = path.join(serverRoot, '.tmp');
const TMP_FILE = path.join(TMP_DIR, 'constants.mjs');
const OUT = path.join(serverRoot, 'baseline.json');

function main() {
  const ts = readFileSync(SRC, 'utf8');
  const { code } = esbuild.transformSync(ts, { loader: 'ts', format: 'esm', target: 'node18' });

  mkdirSync(TMP_DIR, { recursive: true });
  writeFileSync(TMP_FILE, code, 'utf8');

  return import(pathToFileURL(TMP_FILE).href).then(mod => {
    const st = mod.DEFAULT_STATE;
    if (!st) throw new Error('constants.ts 里没找到 DEFAULT_STATE');

    /* 生成前先自检：这几个字段是 hydrate() 的硬性要求，对不上就别生成，直接报错 */
    const problems = [];
    if (!Array.isArray(st.cabinets) || !st.cabinets.length) problems.push('cabinets 为空');
    if (!Array.isArray(st.fans) || !st.fans.length) problems.push('fans 为空');
    (st.cabinets || []).forEach(c => {
      const hasIn = (st.fans || []).some(f => f.id === c.inlet);
      const hasOut = (st.fans || []).some(f => f.id === c.outlet);
      if (!hasIn) problems.push(`风柜 ${c.id} 的进风口电机 ${c.inlet} 不在 fans 里`);
      if (!hasOut) problems.push(`风柜 ${c.id} 的出风口电机 ${c.outlet} 不在 fans 里`);
    });
    if (problems.length) throw new Error('基线自检未通过：\n  - ' + problems.join('\n  - '));

    const out = {
      _source: 'src/core/constants.ts → DEFAULT_STATE（自动生成，请勿手改）',
      _generatedAt: new Date().toISOString(),
      state: st
    };
    writeFileSync(OUT, JSON.stringify(out, null, 2), 'utf8');

    console.log('[baseline] 已生成 ' + path.relative(projectRoot, OUT));
    console.log('[baseline] 风柜 ' + st.cabinets.length + ' 台 · 电机 ' + st.fans.length + ' 台 · 房间 ' + st.zones.length + ' 个');
    console.log('[baseline] 自检通过：每个风柜的进/出风口电机都能对上');
  }).finally(() => {
    try { writeFileSync(TMP_FILE, ''); } catch (e) { /* 清掉临时文件，失败无所谓 */ }
  });
}

main().catch(e => {
  console.error('[baseline] 生成失败：' + (e && e.stack ? e.stack : e));
  process.exitCode = 1;
});

/* gen-layout.mjs — 生成"默认大屏布局"，供后端在全量状态里兜底
 *
 * 为什么后端需要这个：
 *   前端 src/core/constants.ts 的 DEFAULT_STATE.layout 是 {}（空），首屏坐标是 DashboardView
 *   挂载时 autoLayout() 现算的。而 http 数据源的全量状态是在 app.mount() 之后由 hydrate()
 *   异步覆盖进去的 —— 只要后端返回的 layout 是 {} 或残缺，hydrate() 就会把刚算好的坐标清掉，
 *   所有模块槽位变成 0×0，表现就是「首页大屏一片空白，切到别的页再切回来才恢复」。
 *   所以后端必须永远给一份结构完整的布局。
 *
 * 做法：不复制前端算法，而是用 esbuild 把前端真实的 autoLayout() 打成一个包跑一遍，
 *       把结果落成 server/layout.default.json —— 单一事实来源，前端改排版这里跟着变。
 *
 * 用法：node server/tools/gen-layout.mjs [设计宽度，默认 1920]
 */

import { createRequire } from 'node:module';
import { writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const require = createRequire(path.join(root, 'package.json'));

const DESIGN_W = Number(process.argv[2] || process.env.DESIGN_W || 1920);
const srcDir = path.join(root, 'src');

/* 入口：把设计宽度设成固定值，跑一次前端的自动排版，把结果打出来。
   D.W 取固定值不影响任何屏幕 —— 画布尺寸 = max(D.W, 模块右下边界)，缩放系数由画布自身算，
   所以这份布局在任何分辨率下都会被等比放大到铺满。 */
const ENTRY = `
import { D, MODULES } from '@/core/constants.ts';
import { S } from '@/store/state.ts';
import { autoLayout } from '@/core/layout.ts';

D.W = ${DESIGN_W};
autoLayout();
process.stdout.write(JSON.stringify({
  designW: D.W,
  designH: D.H,
  modules: MODULES.map(m => m.key),
  layout: S.layout
}));
`;

let esbuild;
try {
  esbuild = require('esbuild');
} catch (e) {
  console.error('需要 esbuild（前端 devDependencies 里已有）。请在项目根目录先 npm install。');
  process.exit(1);
}

const out = esbuild.buildSync({
  stdin: { contents: ENTRY, resolveDir: root, loader: 'ts', sourcefile: 'gen-layout.entry.ts' },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  target: 'node18',
  logLevel: 'silent',
  alias: { '@': srcDir },
  define: { 'process.env.NODE_ENV': '"production"' }
});

const bundlePath = path.join(here, '..', '.tmp', 'gen-layout.bundle.mjs');
mkdirSync(path.dirname(bundlePath), { recursive: true });
writeFileSync(bundlePath, out.outputFiles[0].text, 'utf8');

/* 跑一遍拿到排版结果（子进程执行，避免前端模块的副作用污染本进程） */
const stdio = execFileSync(process.execPath, [bundlePath], { encoding: 'utf8' });
const result = JSON.parse(stdio);

const keys = Object.keys(result.layout || {});
if (!keys.length) {
  console.error('自动排版没有产生任何坐标，前端 layout.ts 可能改了，请检查');
  process.exit(1);
}

const outFile = path.join(here, '..', 'layout.default.json');
const payload = {
  _note: '由 server/tools/gen-layout.mjs 从 src/core/layout.ts 的 autoLayout() 生成，不要手改',
  designW: result.designW,
  designH: result.designH,
  modules: result.modules,
  layout: result.layout
};
writeFileSync(outFile, JSON.stringify(payload, null, 2), 'utf8');

console.log('已生成 ' + path.relative(root, outFile) + '（设计宽 ' + result.designW + '×' + result.designH + '）');
keys.forEach(k => {
  const r = result.layout[k];
  console.log('  ' + k.padEnd(9) + ' x=' + String(r.x).padStart(4) + ' y=' + String(r.y).padStart(4) +
    ' w=' + String(r.w).padStart(4) + ' h=' + String(r.h).padStart(4));
});

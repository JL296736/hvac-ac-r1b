/* round13-datasource-chip.mjs — 首页顶栏「数据源」标签文案完善（r6g）
 *
 * 需求：数据源标签断开时的文案统一为「链接超时」：
 *   连接上  ：TCP 透传 127.0.0.1:1502 实时采集   （原样，已是这样）
 *   没连上  ：TCP 透传 127.0.0.1:1502 链接超时   （原来是 "未连接:具体错误"，现场看不懂）
 *
 * 锚点（压缩 bundle 内唯一）：
 *   return{online:!1,msg:"TCP 透传 "+_+" 未连接"+S}
 * → return{online:!1,msg:"TCP 透传 "+_+" 链接超时"}
 *
 * 串口分支（"串口 COM3 未连接"）不在本次范围 —— 串口语义是"没打开"，保留原样。
 *
 * 用法：node PATCH/round13-datasource-chip.mjs           # 17 → 18 并切换 index.html 引用
 *       node PATCH/round13-datasource-chip.mjs --revert  # 删掉 18，回 17
 */
import { readFileSync, writeFileSync, unlinkSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, '..', 'dist');
const OLD = path.join(dist, 'assets', 'index-ParamFix17.js');
const NEW = path.join(dist, 'assets', 'index-ParamFix18.js');
const HTML = path.join(dist, 'index.html');

const ANCHOR = 'return{online:!1,msg:"TCP 透传 "+_+" 未连接"+S}';
const REPL = 'return{online:!1,msg:"TCP 透传 "+_+" 链接超时"}';
const OLD_REF = './assets/index-ParamFix17.js?v=20261203-d';
const NEW_REF = './assets/index-ParamFix18.js?v=20261207-r6g';

const revert = process.argv.includes('--revert');

if (revert) {
  if (existsSync(NEW)) unlinkSync(NEW);
  let html = readFileSync(HTML, 'utf8');
  html = html.replace(NEW_REF, OLD_REF);
  writeFileSync(HTML, html);
  console.log('reverted → index-ParamFix17.js');
  process.exit(0);
}

if (!existsSync(OLD)) throw new Error('找不到 ' + OLD);
const src = readFileSync(OLD, 'utf8');
const hits = src.split(ANCHOR).length - 1;
if (hits !== 1) throw new Error(`锚点出现 ${hits} 次（期望 1 次），bundle 可能升级过，请人工核对`);
writeFileSync(NEW, src.replace(ANCHOR, REPL));

let html = readFileSync(HTML, 'utf8');
if (!html.includes(OLD_REF)) throw new Error('index.html 里没有 ' + OLD_REF + '，引用已升级过？');
html = html.replace(OLD_REF, NEW_REF);
writeFileSync(HTML, html);
console.log('OK: index-ParamFix18.js 已生成，index.html 已切换引用（TCP 断开文案 → 链接超时）');

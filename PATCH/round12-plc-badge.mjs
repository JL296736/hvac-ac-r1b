/**
 * 第 12 轮补丁：PLC 状态徽标误判为「未知」
 * ------------------------------------------------------------------
 * 现象：Modbus PLC（192.0.2.10:502）已连上、点位全部读到，大屏顶部仍显示
 *       「PLC: 未知」，同时「数据源: TCP 透传 192.0.2.11:5000 未连接」。
 *
 * 根因（bundle 里的两处逻辑）：
 *   1) PLCst(s) 先判 `s.online === false` 就返回 unknown，压根不看 s.plc；
 *   2) dataStatus 是单一对象，被两条链路复用：
 *        - WebSocket 通断（后端在不在）
 *        - 温湿度采集链路通断（TCP 透传 / 串口）
 *      健康轮询时 `Object.assign({plc: PLCof(y)}, f(y))` 里 f(y) 在温湿度
 *      链路断开时返回 online:false，把 PLC 已经算好的 'on' 覆盖成 unknown。
 *   结果：温湿度网关不通 → PLC 徽标跟着变「未知」，与 PLC 实际状态无关。
 *
 * 本补丁：
 *   A. PLCst 改成「有 plc 字段就按 plc 显示，没有才 unknown」；
 *   B. WebSocket onclose 时显式 plc:null，避免后端断开后残留上一次的「在线」。
 *
 * 用法：
 *   node PATCH/round12-plc-badge.mjs          # 生成 index-ParamFix17.js 并改 index.html
 *   node PATCH/round12-plc-badge.mjs --revert  # 回退到 ParamFix16
 */
import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const SRC = path.join(root, 'dist/assets/index-ParamFix16.js');
const OUT = path.join(root, 'dist/assets/index-ParamFix17.js');
const HTML = path.join(root, 'dist/index.html');
const revert = process.argv.includes('--revert');

if (revert) {
  const html = readFileSync(HTML, 'utf8')
    .replace('index-ParamFix17.js?v=20261203-d', 'index-ParamFix16.js?v=20261203-c');
  writeFileSync(HTML, html);
  console.log('[revert] index.html 已指回 index-ParamFix16.js');
  process.exit(0);
}

if (!existsSync(SRC)) throw new Error('找不到 dist/assets/index-ParamFix16.js');
let s = readFileSync(SRC, 'utf8');
const hits = [];

/* ---- A. 徽标取值不再被「温湿度链路断开」带偏 ---- */
const A_OLD = 'function PLCst(s){if(!s||s.online===!1)return"unknown";const p=s.plc;';
const A_NEW = 'function PLCst(s){if(!s)return"unknown";const p=s.plc;';
if (s.includes(A_OLD)) { s = s.replace(A_OLD, A_NEW); hits.push('A PLCst'); }
else if (s.includes(A_NEW)) { hits.push('A 已打过'); }
else throw new Error('锚点 A 未命中：PLCst 结构与预期不符');

/* ---- B. 实时通道断开时清掉 plc，防残留「在线」 ---- */
const B_OLD = 'g.onStatus&&g.onStatus({online:!1,latency:0,msg:"实时通道断开，重连中"})';
const B_NEW = 'g.onStatus&&g.onStatus({online:!1,latency:0,plc:null,msg:"实时通道断开，重连中"})';
if (s.includes(B_OLD)) { s = s.replace(B_OLD, B_NEW); hits.push('B onclose'); }
else if (s.includes(B_NEW)) { hits.push('B 已打过'); }
else throw new Error('锚点 B 未命中：onclose 结构与预期不符');

if (hits.some((h) => h.includes('已打过')) && existsSync(OUT)) {
  console.log('[skip] 补丁已应用过，重新生成产物');
}

writeFileSync(OUT, s, 'utf8');

let html = readFileSync(HTML, 'utf8');
const before = html;
html = html.replace(/index-ParamFix16\.js\?v=[^"]+/, 'index-ParamFix17.js?v=20261203-d');
if (html === before) throw new Error('index.html 未找到 ParamFix16 引用');
if (!existsSync(path.join(root, 'PATCH/index.html.v16.bak'))) {
  copyFileSync(HTML, path.join(root, 'PATCH/index.html.v16.bak'));
}
writeFileSync(HTML, html, 'utf8');

console.log('[ok] 命中：' + hits.join(' / '));
console.log('[ok] 产物：dist/assets/index-ParamFix17.js');
console.log('[ok] index.html -> index-ParamFix17.js?v=20261203-d');

#!/usr/bin/env node
/**
 * round11-params.mjs — v16：参数真正落地（bundle 补丁 + 页面增强脚本）
 *
 * 解决两件事（对应 PATCH-README 第 11 轮）：
 *   ① 参数设置页的阈值只写浏览器、后端永远拿不到：
 *      __PF() 的偏好白名单补上 settings —— persist() 的 1.5s 防抖会把它
 *      随 PUT /api/v1/state 一起发给后端（后端 CLIENT_KEYS 里本来就有 settings，
 *      告警引擎每轮读 state.overlay.settings，约 3 秒生效）。
 *   ② 暴露 window.__hvac（state / persist / pf），供 dist/assets/param-panel.js
 *      画「保存到后端」按钮与「电机频率参数（PLC 分区直读直写）」卡片。
 *
 * 只读改写 dist 产物，不动 server/src，不联网、不装依赖。
 * 每个锚点必须恰好命中 1 次，否则整体退出（绝不改半截）。
 *
 *   runtime/node-win-x64/node.exe PATCH/round11-params.mjs            # 应用
 *   runtime/node-win-x64/node.exe PATCH/round11-params.mjs --diff     # 只看锚点
 *   runtime/node-win-x64/node.exe PATCH/round11-params.mjs --revert   # 退回 v15
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC_NAME = 'index-SaveState15.js';
const OUT_NAME = 'index-ParamFix16.js';
const SRC = join(ROOT, 'dist/assets', SRC_NAME);
const OUT = join(ROOT, 'dist/assets', OUT_NAME);
const HTML = join(ROOT, 'dist/index.html');
const PANEL = './assets/param-panel.js';

const PATCHES = [
  [
    '#83 __PF 偏好白名单补 settings：阈值改动随 persist() 一起 PUT /api/v1/state。' +
      '深拷贝一份，避免把 Vue 的响应式代理直接塞进 fetch body',
    'function __PF(g){return{dashHidden:(g.dashHidden||[]).slice(),' +
      'navHidden:(g.navHidden||[]).slice(),cabHidden:(g.cabHidden||[]).slice(),' +
      'thRooms:(g.thRooms||[]).slice(),layoutAuto:g.layoutAuto!==false}}',
    'function __PF(g){return{dashHidden:(g.dashHidden||[]).slice(),' +
      'navHidden:(g.navHidden||[]).slice(),cabHidden:(g.cabHidden||[]).slice(),' +
      'thRooms:(g.thRooms||[]).slice(),layoutAuto:g.layoutAuto!==false,' +
      'settings:JSON.parse(JSON.stringify(g.settings||{}))}}',
  ],
  [
    '#84 Bt() 暴露 window.__hvac（state / persist / pf）：页面上任何一次状态变更都会经过 Bt()，' +
      '在这里挂引用最省事，不额外引入定时器。param-panel.js 靠它读 settings、触发落盘',
    'function Bt(){try{de.persist(k)}catch{}}',
    'function Bt(){try{window.__hvac=window.__hvac||{};window.__hvac.state=k;' +
      'window.__hvac.persist=Bt;window.__hvac.pf=__PF}catch(e){}' +
      'try{de.persist(k)}catch{}}',
  ],
  [
    '#85 「保存温度设定」原来是 alert("温度设定已保存") 的空按钮：改成真的 POST /linkage/temp-set，' +
      '按返回的 results 说清「写了几个区域 / 为什么没写 PLC / 哪几个失败」，并通知 param-panel 刷新状态',
    'function f(){window.alert("温度设定已保存")}',
    'function f(){const r=k.settings.roomSet.slice(),p=de.syncTempSet?de.syncTempSet(r):Promise.resolve({ok:!0,data:{ok:!0,local:!0}});' +
      'Bt();Promise.resolve(p).then(function(v){try{window.dispatchEvent(new Event("hvac:settings-saved"))}catch(e){}' +
      'if(!v||v.ok===!1){window.alert("保存失败："+(v&&v.error||"未知原因"));return}' +
      'const d=v.data||v;if(d&&d.ok===!1){window.alert("保存失败："+(d.error||"未知原因"));return}' +
      'const res=(d&&d.results)||[],ok=res.filter(function(x){return x&&x.pushed&&x.pushed.ok}).length,' +
      'bad=res.filter(function(x){return x&&x.pushed&&x.pushed.ok===!1}),' +
      'skip=res.filter(function(x){return x&&x.skipped});let m="温度设定已保存";' +
      'if(ok)m+="，已写入 PLC "+ok+" 个区域（回读一致）";' +
      'else if(!bad.length)m+="（PLC 未写入：需在运行设置里打开「允许写点位」且链路已连接）";' +
      'if(skip.length)m+="；"+skip.length+" 个区域没有对应房间，已跳过";' +
      'if(bad.length)m+="；"+bad.length+" 个区域写入失败："+bad.map(function(x){return x.zone+"="+((x.pushed&&x.pushed.error)||"未知")}).join("、");' +
      'window.alert(m)}).catch(function(e){window.alert("保存失败："+(e&&e.message||e))})}',
  ],
];

function applyAll(src) {
  let out = src;
  for (const [what, from, to] of PATCHES) {
    let n = 0, i = 0;
    while ((i = out.indexOf(from, i)) !== -1) { n++; i += from.length; }
    if (n !== 1) throw new Error('锚点命中 ' + n + ' 次（要求恰好 1 次）：' + what + '\n  ' + from);
    out = out.replace(from, to);
  }
  return out;
}

const args = process.argv.slice(2);

if (args.includes('--diff')) {
  const src = readFileSync(SRC, 'utf8');
  for (const [what, from, to] of PATCHES) {
    console.log('\n### ' + what);
    console.log('偏移： ' + src.indexOf(from) + '（唯一命中）');
    console.log('- 原文： ' + from);
    console.log('+ 改后： ' + to);
  }
  process.exit(0);
}

if (!existsSync(SRC)) {
  console.error('缺少源产物：' + SRC);
  process.exit(1);
}

const html = readFileSync(HTML, 'utf8');

if (args.includes('--revert')) {
  const next = html
    .replace(/\.\/assets\/index-[A-Za-z0-9_]+\.js(\?v=[^"']*)?/g, './assets/' + SRC_NAME)
    .replace(/\s*<script[^>]*src="\.\/assets\/param-panel\.js"[^>]*><\/script>/g, '');
  writeFileSync(HTML, next, 'utf8');
  console.log('已回滚 index.html -> assets/' + SRC_NAME + '（param-panel 引用已移除）');
  console.log('新产物 ' + OUT_NAME + ' 保留未删，确认无用后可手动删除。');
  process.exit(0);
}

const src = readFileSync(SRC, 'utf8');
const patched = applyAll(src);
writeFileSync(OUT, patched, 'utf8');

let next = html.replace(
  /\.\/assets\/index-[A-Za-z0-9_]+\.js(\?v=[^"']*)?/g,
  './assets/' + OUT_NAME + '?v=20261203-c'
);
if (!next.includes(PANEL)) {
  next = next.replace(/\s*<\/body>/, '\n  <script src="' + PANEL + '"></script>\n</body>');
}
if (next === html) throw new Error('index.html 没有任何变化：检查 script 引用是否已被改过');
writeFileSync(HTML, next, 'utf8');

console.log('已写出 ' + OUT + '（' + src.length + ' -> ' + patched.length + ' 字符，+' +
  (patched.length - src.length) + '）');
console.log('已更新 dist/index.html：bundle=' + OUT_NAME + '，已注入 ' + PANEL);
console.log('原产物保持不动（回滚锚点）：' + SRC_NAME + ' 存在=' + existsSync(SRC));

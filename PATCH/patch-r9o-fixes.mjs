/* patch-r9o-fixes.mjs — r9o 三项修复（幂等）
 *
 * 生成 dist/assets/index-RoleFix19.js（源：当前生效的 index-ParamFix18.js），并切换 index.html 引用：
 *   ① HTTP 业务错误不再写进顶栏「数据源」，改为 window 事件 hvac-api-error（由 r9o-guard.js 弹提示）；
 *   ② persist() 的自动布局同步只在存在登录令牌时发送，避免未登录/假登录反复制造 401；
 *   ③ 登录令牌增加 localStorage 持久槽 wfzl_token_persist（浏览器重启后可恢复；退出时清理）；
 *   ④ 数据源文案区分「叶子模拟」与「PLC 已连接/未连接」，不再一律写「未接硬件」。
 * 同时：
 *   - index.html 的 keyboard.js 版本升 kb2（点编辑框多触发 pointerdown + 聚焦滚动）；
 *   - index.html 挂 r9o-guard.js（登录态校验 / 401 清理）；
 *   - 5 个工具页挂 keyboard.js（原来只有大屏挂）。
 *
 * 用法：runtime\node-win-x64\node.exe PATCH\patch-r9o-fixes.mjs
 * 回滚：把 PATCH\r9o-backup 里的文件覆盖回去，并删掉 index-RoleFix19.js / r9o-guard.js。
 */
import { readFileSync, writeFileSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const dist = path.join(root, 'dist');
const SRC = path.join(dist, 'assets', 'index-ParamFix18.js');
const OUT = path.join(dist, 'assets', 'index-RoleFix19.js');
const HTML = path.join(dist, 'index.html');

const OLD_BUNDLE_REF = './assets/index-ParamFix18.js?v=20261214-r9n';
const NEW_BUNDLE_REF = './assets/index-RoleFix19.js?v=20261214-r9o2';
const OLD_KB_REF = './assets/keyboard.js?v=20261214-kb1';
const NEW_KB_REF = './assets/keyboard.js?v=20261214-kb2';
const GUARD_TAG = '<script src="./assets/r9o-guard.js?v=20261214-r9o"></script>';

const backup = path.join(here, 'r9o-backup');
if (!existsSync(backup)) mkdirSync(backup, { recursive: true });
const backupOnce = (src, name) => { const dst = path.join(backup, name); if (!existsSync(dst)) copyFileSync(src, dst); };
backupOnce(HTML, 'dist-index.html');

/* ---------- ①~③ bundle 补丁 ---------- */
const PATCHES = [
  {
    name: 'HTTP 业务错误不再污染「数据源」+ 401 事件',
    from:
      '.catch(function(S){clearTimeout(b),o.ctx&&o.ctx.onStatus&&o.ctx.onStatus({online:!1,latency:0,msg:(function(){var m=Cs(S);return m.indexOf("HTTP 401")===0?"权限校验未通过：请重新登录后再操作":(m.indexOf("HTTP 403")===0?"权限不足：当前角色无法执行此操作":m)})()}),throw S})',
    to:
      '.catch(function(S){clearTimeout(b);var EM=Cs(S);if(EM.indexOf("HTTP ")!==0){o.ctx&&o.ctx.onStatus&&o.ctx.onStatus({online:!1,latency:0,msg:EM})}else if(m.indexOf("/api/v1/auth/")<0){var ISAUTH=EM.indexOf(\'"code":"BAD_TOKEN"\')>=0||EM.indexOf(\'"code":"BAD_CREDENTIALS"\')>=0,ISFORB=EM.indexOf(\'"code":"FORBIDDEN"\')>=0||EM.indexOf("HTTP 403")===0,CODE=(EM.split(" ")[1]||"错误"),MSG=ISFORB?"权限不足：当前角色无法执行此操作":(ISAUTH?"登录已失效或未登录，请重新登录后再操作":"后台请求失败（HTTP "+CODE+"）");try{window.dispatchEvent(new CustomEvent("hvac-api-error",{detail:{message:MSG,auth:ISAUTH&&!ISFORB}}))}catch(e){}}throw S})'
  },
  {
    name: '数据源模拟文案区分叶子模拟与 PLC 连接',
    from: 'return m.kind==="sim"?{online:!0,msg:"本地模拟数据源（未接硬件）"}:{online:!0,msg:"实时通道已连接"}',
    to:
      'if(m.kind==="sim"){var M=(g&&g.modbus&&g.modbus.stats)||{};return{online:!0,msg:m.plcSim?"全模拟数据源（未接硬件）":"叶子模拟 · "+(M.connected?"PLC 已连接 "+(M.host||"?")+":"+(M.port||"?"):"PLC 未连接")}}return{online:!0,msg:"实时通道已连接"}'
  },
  {
    name: '自动布局同步加登录令牌闸门',
    from: 'e.syncLayout&&(',
    to: 'e.syncLayout&&(sessionStorage.getItem("wfzl_token")||localStorage.getItem("wfzl_token_persist"))&&('
  },
  {
    name: '启动时恢复持久登录令牌',
    from: 'let i=e.token||"";if(!i)try{i=sessionStorage.getItem("wfzl_token")||""}catch{i=""}',
    to:
      'let i=e.token||"";if(!i)try{i=sessionStorage.getItem("wfzl_token")||localStorage.getItem("wfzl_token_persist")||"";i&&(sessionStorage.setItem("wfzl_token",i),localStorage.setItem("wfzl_write_token",i))}catch{i=""}'
  },
  {
    name: '登录成功写持久槽',
    from: 'if(_.token){i=_.token;try{sessionStorage.setItem("wfzl_token",i)}catch{}}',
    to:
      'if(_.token){i=_.token;try{sessionStorage.setItem("wfzl_token",i);localStorage.setItem("wfzl_token_persist",i);localStorage.setItem("wfzl_write_token",i)}catch{}}'
  },
  {
    name: '退出登录清理持久槽并注销服务端令牌',
    from:
      'logout(){i="";try{sessionStorage.removeItem("wfzl_token")}catch{}return h("POST","/api/v1/auth/logout").catch(function(){return null})}',
    to:
      'logout(){var T=i;i="";try{sessionStorage.removeItem("wfzl_token"),localStorage.removeItem("wfzl_token_persist"),localStorage.removeItem("wfzl_write_token")}catch{}return h("POST","/api/v1/auth/logout"+(T?"?token="+encodeURIComponent(T):"")).catch(function(){return null})}'
  }
];

let src = readFileSync(SRC, 'utf8');
for (const p of PATCHES) {
  const hits = src.split(p.from).length - 1;
  if (hits !== 1) throw new Error(`锚点「${p.name}」出现 ${hits} 次（期望 1），bundle 可能已升级，请人工核对`);
  src = src.replace(p.from, () => p.to);
}
writeFileSync(OUT, src, 'utf8');
console.log('OK: ' + path.relative(root, OUT) + ' (' + src.length + ' bytes)');

/* ---------- index.html ---------- */
let html = readFileSync(HTML, 'utf8');
const replaceOnce = (from, to, label) => {
  const n = html.split(from).length - 1;
  if (n !== 1) throw new Error(`index.html ${label} 命中 ${n} 次（期望 1）`);
  html = html.replace(from, () => to);
};

replaceOnce(OLD_BUNDLE_REF, NEW_BUNDLE_REF, '主 bundle 引用');
replaceOnce(OLD_KB_REF, NEW_KB_REF, 'keyboard 版本');
if (!html.includes('assets/r9o-guard.js')) {
  const end = html.lastIndexOf('</body>');
  if (end < 0) throw new Error('index.html 找不到 </body>');
  html = html.slice(0, end) + '  ' + GUARD_TAG + '\n' + html.slice(end);
}
if (!html.includes('assets/r9o-guard.js')) throw new Error('r9o-guard.js 注入失败');
writeFileSync(HTML, html, 'utf8');
console.log('OK: dist/index.html 已指向 RoleFix19 / kb2 / r9o-guard');

/* ---------- 5 个工具页挂 keyboard.js ---------- */
const PAGES = ['settings.html', 'points.html', 'group.html', 'debug.html', 'tools.html'];
const KB_TAG = '<script src="/assets/keyboard.js?v=20261214-kb2"></script>';
for (const name of PAGES) {
  const file = path.join(root, 'server', 'public', name);
  backupOnce(file, 'public-' + name);
  let page = readFileSync(file, 'utf8');
  if (page.includes('assets/keyboard.js')) {
    console.log(`SKIP: ${name} 已挂 keyboard.js`);
    continue;
  }
  const end = page.lastIndexOf('</body>');
  if (end < 0) throw new Error(name + ' 找不到 </body>');
  page = page.slice(0, end) + KB_TAG + '\n' + page.slice(end);
  writeFileSync(file, page, 'utf8');
  console.log('OK: ' + name + ' 已挂 keyboard.js');
}

console.log('\n全部补丁完成。回滚材料在 PATCH/r9o-backup/');

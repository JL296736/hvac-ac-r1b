import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(process.argv[2] || '.');
const BUNDLE = path.join(ROOT, 'dist', 'assets', 'index-RoleFix19.js');
const INDEX = path.join(ROOT, 'dist', 'index.html');
const PUBLIC = path.join(ROOT, 'server', 'public');
const AUTH_JS = path.join(ROOT, 'dist', 'assets', 'tools-auth.js');

function read(p) { return fs.readFileSync(p, 'utf8'); }
function write(p, s) { fs.writeFileSync(p, s, 'utf8'); }
function mustReplace(text, old, neu, label, all = false) {
  if (!text.includes(old)) {
    if (text.includes(neu)) { console.log(`SKIP (already) ${label}`); return text; }
    throw new Error(`anchor not found: ${label}`);
  }
  const next = all ? text.split(old).join(neu) : text.replace(old, neu);
  console.log(`OK ${label}`);
  return next;
}

let bundle = read(BUNDLE);
if (!fs.existsSync(BUNDLE + '.before-r9q')) fs.copyFileSync(BUNDLE, BUNDLE + '.before-r9q');

/* ---------- top bar: PLC 在线/离线，叶子数据源 模拟/在线/离线 ---------- */
const fStart = bundle.indexOf('function f(g){const m=g&&g.transport');
const fEndMark = 'return{online:!0,msg:"实时通道已连接"}}';
const fEnd = bundle.indexOf(fEndMark, fStart);
if (fStart < 0 || fEnd < 0) throw new Error('dataStatus f() anchor not found');
const newF = 'function f(g){const m=g&&g.transport||{},y=g&&g.collector&&g.collector.link||{},ch=g&&g.collector&&g.collector.channels||[];if(m.leafSim)return{online:!0,sim:!0,msg:"模拟"};if(m.kind==="serial"||m.kind==="tcp"){const o=!!y.open||ch.some(function(v){return v&&v.linkOpen});return{online:o,msg:o?"在线":"离线"}}if(m.kind==="sim")return{online:!0,sim:!0,msg:"模拟"};const o=!!y.open;return{online:o,msg:o?"在线":"离线"}}';
bundle = bundle.slice(0, fStart) + newF + bundle.slice(fEnd + fEndMark.length);
console.log('OK dataStatus f()');

const plcStart = bundle.indexOf('function PLCtxt(s){');
const plcEnd = bundle.indexOf('function PLCtip(s){', plcStart);
if (plcStart < 0 || plcEnd < 0) throw new Error('PLCtxt anchor not found');
const newPlc = 'function PLCtxt(s){const v=PLCst(s);return v==="on"?"在线":"离线"}function PLCdot(s){const v=PLCst(s);return v==="on"?"on":"warn"}';
bundle = bundle.slice(0, plcStart) + newPlc + bundle.slice(plcEnd);
console.log('OK PLCtxt/PLCdot');

bundle = mustReplace(bundle, 'J("数据源:",-1)', 'J("叶子数据源:",-1)', 'topbar data-source label');
bundle = mustReplace(bundle, 'dataStatus:{online:!0,msg:"本地模拟数据源",latency:0}', 'dataStatus:{online:!1,msg:"离线",latency:0}', 'initial dataStatus');
write(BUNDLE, bundle);

/* ---------- shared token bridge for tool pages ---------- */
const auth = `(function () {
  'use strict';
  function getToken() {
    try {
      return (sessionStorage.getItem('wfzl_token') ||
        localStorage.getItem('wfzl_token_persist') ||
        localStorage.getItem('wfzl_write_token') ||
        sessionStorage.getItem('ac_debug_token') ||
        localStorage.getItem('ac_token') || '').trim();
    } catch (e) { return ''; }
  }
  function sync() {
    var t = getToken();
    if (!t) return;
    try { localStorage.setItem('ac_token', t); } catch (e) {}
    try { sessionStorage.setItem('ac_debug_token', t); } catch (e) {}
  }
  sync();
  setInterval(sync, 3000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) sync(); });
  if (window.__hvacToolsAuthFetch) return;
  var origFetch = window.fetch;
  window.fetch = function (input, init) {
    var opts = init;
    try {
      var url = typeof input === 'string' ? input : (input && input.url) || '';
      var isApi = url.indexOf('/api/') === 0 || url.indexOf(location.origin + '/api/') === 0;
      if (isApi) {
        var headers = new Headers((opts && opts.headers) || (input && input.headers) || undefined);
        if (!headers.has('Authorization')) {
          var t = getToken();
          if (t) headers.set('Authorization', 'Bearer ' + t);
        }
        opts = Object.assign({}, opts, { headers: headers });
      }
    } catch (e) {}
    if (typeof input === 'string') return origFetch.call(this, input, opts);
    return origFetch.call(this, input, init);
  };
  window.__hvacToolsAuthFetch = true;
})();
`;
write(AUTH_JS, auth);
console.log('OK tools-auth.js');

const AUTH_TAG = '<script src="/assets/tools-auth.js?v=20261214-r9q1"></script>';
for (const name of ['settings.html', 'points.html', 'debug.html', 'tools.html', 'group.html']) {
  const p = path.join(PUBLIC, name);
  let html = read(p);
  if (!html.includes('/assets/tools-auth.js')) {
    html = mustReplace(html, '</head>', '  ' + AUTH_TAG + '\n</head>', name + ' auth script');
  } else {
    console.log('SKIP (already) ' + name + ' auth script');
  }
  write(p, html);
}

/* ---------- settings page: remove write-token input ---------- */
{
  const p = path.join(PUBLIC, 'settings.html');
  let html = read(p);
  html = mustReplace(
    html,
    '  <span class="tok">口令<input id="token" placeholder="未设 writeToken 可留空" type="password"></span>\n',
    '',
    'settings remove token field'
  );
  html = mustReplace(
    html,
    "const state = { schema: [], groups: [], values: {}, base: {}, dirty: new Set(), token: localStorage.getItem('ac_token') || '' }\n$('#token').value = state.token\n$('#token').oninput = (e) => { state.token = e.target.value; localStorage.setItem('ac_token', state.token) }",
    "const state = { schema: [], groups: [], values: {}, base: {}, dirty: new Set(), token: localStorage.getItem('ac_token') || sessionStorage.getItem('wfzl_token') || localStorage.getItem('wfzl_token_persist') || '' }",
    'settings token state'
  );
  html = mustReplace(
    html,
    "if (e.status === 401) showBar('口令不对：右上角填 config.json 里 server.writeToken 的值', 'err')\n    else if (e.status === 400) showBar('保存失败：' + e.message, 'err')",
    "if (e.status === 401) showBar('登录状态失效：请先在大屏用管理员账号登录，再刷新本页', 'err')\n    else if (e.status === 403) showBar('当前账号没有配置权限：请用管理员账号登录后再保存', 'err')\n    else if (e.status === 400) showBar('保存失败：' + e.message, 'err')",
    'settings 401/403 message'
  );
  write(p, html);
}

/* ---------- points page: token fallback ---------- */
{
  const p = path.join(PUBLIC, 'points.html');
  let html = read(p);
  html = mustReplace(
    html,
    "  token: localStorage.getItem('ac_token') || '',",
    "  token: localStorage.getItem('ac_token') || sessionStorage.getItem('wfzl_token') || localStorage.getItem('wfzl_token_persist') || '',",
    'points token fallback'
  );
  write(p, html);
}

/* ---------- debug page: remove write-token input ---------- */
{
  const p = path.join(PUBLIC, 'debug.html');
  let html = read(p);
  html = mustReplace(
    html,
    '  <span class="chk">口令<input id="token" type="password" placeholder="未设 writeToken 可留空" style="width:130px"></span>\n',
    '',
    'debug remove token field'
  );
  html = mustReplace(
    html,
    "  function token() { return ($('#token').value || '').trim() }\n  $('#token').value = sessionStorage.getItem('ac_debug_token') || ''\n  $('#token').addEventListener('change', function () {\n    sessionStorage.setItem('ac_debug_token', token())\n  })",
    "  function token() {\n    try {\n      return (sessionStorage.getItem('ac_debug_token') || localStorage.getItem('ac_token') || sessionStorage.getItem('wfzl_token') || localStorage.getItem('wfzl_token_persist') || '').trim()\n    } catch (e) { return '' }\n  }",
    'debug token function'
  );
  html = mustReplace(
    html,
    "if (e.status === 401) toast('需要口令：右上角填 config.json 里 server.writeToken 的值', 'err')",
    "if (e.status === 401) toast('登录状态失效：请先在大屏用管理员账号登录', 'err')\n        else if (e.status === 403) toast('当前账号没有调试权限：请用管理员账号登录', 'err')",
    'debug 401/403 messages',
    true
  );
  write(p, html);
}

/* ---------- tools page wording ---------- */
{
  const p = path.join(PUBLIC, 'tools.html');
  let html = read(p);
  html = mustReplace(html, '端口与口令。改完自动备份', '端口与登录权限。改完自动备份', 'tools page wording');
  write(p, html);
}

/* ---------- cache-busting ---------- */
{
  let html = read(INDEX);
  html = mustReplace(html, 'index-RoleFix19.js?v=20261214-r9o2', 'index-RoleFix19.js?v=20261214-r9q1', 'index bundle query');
  write(INDEX, html);
}
console.log('DONE r9q status/auth patch');

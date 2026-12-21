/* dom-smoke.mjs — 前端渲染冒烟测试（不需要浏览器）
 *
 * 目的：确认后端喂进去的 485 数据真的出现在前端页面上 —— 具体就是
 *   ① 4 台风柜 / 8 个风口的温度
 *   ② 主页「温湿度监测」模块里 3 个上屏房间的温度 / 湿度
 * 后端契约对得上 ≠ 页面能渲染出来，所以这一步不能省。
 *
 * 做法：用 jsdom 把构建产物（dist）当普通脚本跑起来 —— 前端打包成单文件且没有
 * 顶层 import/export，正好能这么干；fetch 用 Node 自带的，WebSocket 用 jsdom 的。
 *
 * 前置：后端服务已启动（默认 http://127.0.0.1:8080）
 * 用法：node server/tools/dom-smoke.mjs
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM, VirtualConsole } from 'jsdom';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8080';

const distDir = path.join(root, 'dist');
const indexHtml = path.join(distDir, 'index.html');
if (!existsSync(indexHtml)) {
  console.error('缺少 dist/index.html，请先执行 npm run build');
  process.exit(1);
}

/* ECharts 会调 getContext('2d')，jsdom 没有 canvas 实现；
   给一个"什么都不画"的桩，图表画不出来无所谓，我们要的是数值节点有没有被渲染 */
function stubCanvas(win) {
  const noop = () => {};
  const ctx2d = new Proxy({}, {
    get: (t, k) => {
      if (k === 'canvas') return { width: 800, height: 400 };
      if (k === 'measureText') return () => ({ width: 40, actualBoundingBoxAscent: 8, actualBoundingBoxDescent: 2 });
      if (k === 'createLinearGradient' || k === 'createRadialGradient' || k === 'createPattern') {
        return () => ({ addColorStop: noop });
      }
      if (k === 'getImageData') return () => ({ data: new Uint8ClampedArray(4) });
      if (k === 'save' || k === 'restore') return noop;
      return typeof k === 'string' ? noop : undefined;
    },
    set: () => true
  });
  win.HTMLCanvasElement.prototype.getContext = () => ctx2d;
}

function run() {
  const html = readFileSync(indexHtml, 'utf8')
    .replace(/<script[^>]*type="module"[^>]*><\/script>/g, '')
    .replace(/<link[^>]*rel="stylesheet"[^>]*>/g, '');

  /* 找到构建出来的那个 js（名字带 hash），当普通脚本注入 */
  const assets = path.join(distDir, 'assets');
  const file = readdirSync(assets).find(f => /^index-.*\.js$/.test(f));
  if (!file) throw new Error('dist/assets 里没有 index-*.js，先执行 npm run build');
  /* 产物里只有 2 处 import.meta.url（Vite 注入的），把它换成字面量就能当普通脚本跑 */
  const code = readFileSync(path.join(assets, file), 'utf8')
    .replace(/import\.meta\.url/g, JSON.stringify(BASE + '/assets/' + file));

  const vc = new VirtualConsole();
  const logs = [];
  vc.on('jsdomError', e => logs.push('jsdomError: ' + (e.message || e)));
  vc.on('error', (...a) => logs.push('error: ' + a.join(' ')));
  vc.on('warn', () => {});
  vc.on('info', () => {});
  vc.on('log', () => {});

  const dom = new JSDOM(html, {
    url: BASE + '/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole: vc
  });
  const win = dom.window;

  /* 浏览器里常见的、jsdom 缺的 API，补一层 */
  stubCanvas(win);
  win.fetch = (u, o) => fetch(new URL(String(u), BASE).href, o);
  win.ResizeObserver = win.ResizeObserver || class { observe() {} unobserve() {} disconnect() {} };
  win.matchMedia = win.matchMedia || (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  win.requestAnimationFrame = win.requestAnimationFrame || (cb => setTimeout(() => cb(Date.now()), 16));
  win.cancelAnimationFrame = win.cancelAnimationFrame || (id => clearTimeout(id));

  const s = win.document.createElement('script');
  s.textContent = code;
  win.document.body.appendChild(s);

  return { dom, win, logs, bundle: file };
}

/* ---------------- 断言 ---------------- */

let pass = 0, fail = 0;
const out = [];
function check(name, cond, detail) {
  if (cond) { pass++; out.push('  \x1b[32m✓\x1b[0m ' + name); }
  else { fail++; out.push('  \x1b[31m✗\x1b[0m ' + name + (detail ? '  —— ' + detail : '')); }
}
const txt = (win, sel) => {
  const el = win.document.querySelector(sel);
  return el ? String(el.textContent || '').trim() : null;
};

const api = (p, opts) => fetch(BASE + p, opts).then(r => r.json()).catch(() => null);

const state = await api('/api/v1/state');
if (!state) {
  console.error('拿不到 ' + BASE + '/api/v1/state，后端起了吗？');
  process.exit(1);
}

/* 先把模拟器的数值漂移关掉：真机上数据本来就是按采集周期跳的，但这里为了能精确比对，
   让它先静止下来（断言完再还原，不会动到现场配置）。
   真机（transport.mode = 'serial'）下这一步无效果，属预期。 */
const putCfg = (patch) => fetch(BASE + '/api/v1/config', {
  method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch)
}).catch(() => null);
await putCfg({ simulate: { jitter: false, batteryMode: 'fixed' } });

const setMode = (mode) => fetch(BASE + '/api/v1/debug/mode', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ mode, by: 'smoke', reason: '冒烟测试冻结数值' })
}).catch(() => null);

/* 先停采集（调试台手动模式）再手动读一轮：这样从"页面加载"到"断言"这段时间里
   数值是钉死的，不会因为取基准和读页面之间又跳了 0.2℃ 而偶发变红。 */
await setMode('manual');
await fetch(BASE + '/api/v1/debug/read', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ what: 'once' })
}).catch(() => null);

const { win, logs, bundle } = run();
/* 等首屏渲染 + 至少一轮推送 */
await new Promise(r => setTimeout(r, 9000));
/* 取断言基准：此刻后端持有的值（数据已静止，页面应当与之完全一致） */
const snap = await api('/api/v1/state');
await setMode('auto');
await putCfg({ simulate: { jitter: true, batteryMode: 'drift' } });

out.push('\n\x1b[36m前端渲染冒烟测试（jsdom 跑真实构建产物：' + bundle + '）\x1b[0m');

/* 结构自检：模块槽位与模块实例应当一一对应（多挂一次说明前端挂载逻辑被触发了两次） */
out.push('  结构：.mod-slot ' + win.document.querySelectorAll('.mod-slot').length +
  ' 个 / .mod ' + win.document.querySelectorAll('.mod').length +
  ' 个 / .mod[data-mod=th] ' + win.document.querySelectorAll('.mod[data-mod="th"]').length + ' 个');

/* ① 大屏槽位都要有坐标。
   这一条是防回归的：jsdom 量不到真实尺寸，但能读到内联样式。
   曾经出现过「首页大屏一片空白、切页回来才有内容」—— 根因是后端全量状态里的
   layout 是 {} 或残缺，前端 hydrate() 在挂载之后把 autoLayout() 算好的坐标整体覆盖成空，
   .mod-slot 因为没有宽高变成 0×0，模块全都不可见。这里把"槽位必须有宽高"钉死。 */
const slots = [...win.document.querySelectorAll('.mod-slot')];
const slotSized = slots.filter(s => parseFloat(s.style.width) > 0 && parseFloat(s.style.height) > 0);
check('大屏 ' + slots.length + ' 个模块槽位都有坐标（布局未被 flush 成空）',
  slots.length > 0 && slotSized.length === slots.length,
  '有坐标 ' + slotSized.length + '/' + slots.length + '，首个槽位样式「' + (slots[0] ? slots[0].getAttribute('style') : '') + '」');

/* ② 风柜群：4 张卡、8 个风口 */
const cards = win.document.querySelectorAll('.cab-card');
check('渲染出 4 张风柜卡片', cards.length === 4, '实际 ' + cards.length);
const ports = win.document.querySelectorAll('.cab-grid .port');
check('渲染出 8 个风口', ports.length === 8, '实际 ' + ports.length);

/* ② 8 个风口的温度节点（CabPort 里的 #cabT_<fanId 转义>） */
const fanOf = id => snap.fans.find(f => f.id === id);
const expectPorts = [];
snap.cabinets.forEach(c => {
  expectPorts.push({ id: c.inlet, label: '回风', val: fanOf(c.inlet).returnTemp });
  expectPorts.push({ id: c.outlet, label: '送风', val: fanOf(c.outlet).supplyTemp });
});

expectPorts.forEach(p => {
  const sel = '#cabT_' + p.id.replace(/[^A-Za-z0-9_]/g, '_');
  const shown = txt(win, sel);
  /* ★ 后端「没接上就 null」+ 前端 fmtDash（null → '--'，10-22 起）之后：
     无数据显示 --，绝不能是 0.0（把 null 当 0 的老 bug，这里钉死防回归）。 */
  if (p.val == null) {
    check('风口 ' + p.id + ' 无数据 → 显示 --（fmtDash：null 不当 0）',
      shown === '--', '页面实际「' + shown + '」');
    return;
  }
  const want = Number(p.val).toFixed(1);
  check('风口 ' + p.id + ' 显示' + p.label + '温度 ' + want + '℃',
    shown != null && Math.abs(Number(shown) - Number(want)) < 0.15,
    '页面实际「' + shown + '」');
});

/* ③ 温湿度监测模块：3 个上屏房间 */
const thRows = win.document.querySelectorAll('.mod[data-mod="th"] .rrow');
check('温湿度模块渲染出 3 个上屏房间', thRows.length === 3, '实际 ' + thRows.length);

snap.thRooms.forEach((name, i) => {
  const z = snap.zones.find(x => x.name === name);
  const t = txt(win, '#thT' + i);
  const h = txt(win, '#thH' + i);
  /* ★ ThModule 显式判空：temp/humidity 为 null 时显示「--」（不是 0.0） */
  if (z.temp == null) {
    check('房间「' + name + '」无数据 → 温度显示 --', t === '--', '页面实际「' + t + '」');
  } else {
    check('房间「' + name + '」温度 ' + Number(z.temp).toFixed(1) + '℃',
      t != null && Math.abs(Number(t) - Number(z.temp)) < 0.15, '页面实际「' + t + '」');
  }
  if (z.humidity == null) {
    check('房间「' + name + '」无数据 → 湿度显示 --', h === '--', '页面实际「' + h + '」');
  } else {
    check('房间「' + name + '」湿度 ' + z.humidity + '%',
      h != null && Math.abs(Number(h) - Number(z.humidity)) < 1.5, '页面实际「' + h + '」');
  }
});

/* ③b 房间表：页面上叫什么名字，必须就是 mapping.zones 里配的那些
   （改名 / 加房间曾经被静默丢弃 —— 全量状态只按名字去基线里找行，找不到就丢） */
const cfgNow = await api('/api/v1/config');
const zoneCfg = JSON.parse((cfgNow && cfgNow.values ? cfgNow.values['mapping.zones'] : null) || '[]');
check('页面房间表 = mapping.zones（' + zoneCfg.length + ' 个房间）',
  JSON.stringify((snap.zones || []).map(z => z.name)) === JSON.stringify(zoneCfg),
  '页面 ' + JSON.stringify((snap.zones || []).map(z => z.name)) + ' / 配置 ' + JSON.stringify(zoneCfg));
check('上屏房间 thRooms 都在房间表里且不超过 3 个',
  (snap.thRooms || []).every(n => zoneCfg.indexOf(n) >= 0) &&
  (snap.thRooms || []).length === Math.min(3, zoneCfg.length),
  '实际 ' + JSON.stringify(snap.thRooms));

/* ④ 顶栏「数据源」必须说清后端在用什么：模拟就写模拟，串口没开就把原因带上。
   （曾经一律写"实时通道已连接"，切到模拟也这么显示，现场根本分不清有没有接真机） */
const health = await api('/api/v1/health');
const kind = (health && health.transport && health.transport.kind) || '';
const linkOpen = !!(health && health.collector && health.collector.link && health.collector.link.open);
const port = (health && health.transport && health.transport.port) || '';
const wantChip = kind === 'serial'
  ? (linkOpen ? '串口 ' + port : '串口 ' + port + ' 未连接')
  : (kind === 'sim' ? '本地模拟数据源' : '实时通道已连接');
const chipAll = Array.prototype.map.call(win.document.querySelectorAll('.chip'),
  e => (e.textContent || '').replace(/\s+/g, ' ').trim()).join(' | ');
check('顶栏数据源文案 = 后端真实链路（期望含「' + wantChip + '」）',
  chipAll.indexOf(wantChip) >= 0, '实际「' + chipAll + '」');

/* ④b 参数设置页的「PLC 通讯参数」必须按点位表现算，不能写死。
   这一条防的是：以前这里硬编码「全局 + 区域 1~4 的控制参数/温湿」，
   在点位表页新加一个点（新分组 / 第 5 个区 / 自定义点）页面上根本看不到，
   像是"加了点但没生效"。断言口径直接用后端返回的点位表，不另存一份清单。 */
const setBtn = [...win.document.querySelectorAll('.nav button')]
  .find(b => (b.textContent || '').trim() === '参数设置');
check('导航里有「参数设置」入口', !!setBtn);
if (setBtn) {
  setBtn.click();
  await new Promise(r => setTimeout(r, 1500));
  const plcApi = await api('/api/v1/modbus/points');
  const rw = ((plcApi && plcApi.points) || []).filter(p => (p.rw || 'R') === 'R/W');
  const card = [...win.document.querySelectorAll('.card')].find(c => /PLC 通讯参数/.test(c.textContent || ''));
  check('参数设置页渲染出「PLC 通讯参数」卡片', !!card);

  const rows = card ? card.querySelectorAll('.frow').length : -1;
  check('PLC 卡片可写行数 = 点位表 R/W 点数（' + rw.length + ' 个）',
    rows === rw.length, '页面实际 ' + rows + ' 行');

  /* 分组块 = 点位表里出现过的 (group, zone) 组合。区域个数、分组名都跟着点位表走 */
  const combos = new Set(rw.map(p => String(p.group || 'custom') + ':' + (p.zone == null ? 0 : p.zone)));
  const blocks = card ? card.querySelectorAll('.grid').length : -1;
  check('PLC 卡片分组块数 = 点位表 (分组,区域) 组合数（' + combos.size + ' 块）',
    blocks === combos.size, '页面实际 ' + blocks + ' 块');

  /* 卡片标题里的「N 个 R/W 点」要和接口一致，避免点位表变了标题还是老数字 */
  const h3 = card ? String(card.querySelector('h3') ? card.querySelector('h3').textContent : '') : '';
  check('卡片标题的可写点数与接口一致',
    h3.indexOf(rw.length + ' 个 R/W 点') >= 0, '标题「' + h3.replace(/\s+/g, ' ').trim() + '」');

  /* 「保存并下发」按钮是这块唯一的落盘入口。
     冒烟用的是未登录 + 不可写的现场状态，所以这里只能验「按钮在、默认禁用、文案对」；
     真正点下去写 PLC 的分支由单独的端到端脚本覆盖（要登录 + 可写）。 */
  const saveBtn = card ? card.querySelector('#plcSaveBtn') : null;
  check('PLC 卡片有「保存并下发」按钮', !!saveBtn);
  check('  未改动时按钮禁用', !!saveBtn && saveBtn.disabled === true);
  check('  按钮文案为「保存并下发」',
    !!saveBtn && String(saveBtn.textContent).trim() === '保存并下发',
    saveBtn ? String(saveBtn.textContent).trim() : '');
  check('  卡片不再显示「改一个写一个」（已改成先改后保存）',
    h3.indexOf('改一个写一个') < 0, h3.replace(/\s+/g, ' ').trim());
}

/* ④d 新增风柜弹层：按钮点下去要真的弹出参数表单。
   以前这里是个 window.alert("风柜增删本轮未接入") —— 点了等于没功能。
   只验"弹得出来、字段齐、取消能关"，**不点确认新增**：那会写现场的 data/cabinets.json。 */
const cabNav = [...win.document.querySelectorAll('.bot-nav button')].find(b => /风柜/.test(b.textContent || ''));
check('底栏有「风柜群」入口', !!cabNav);
if (cabNav) {
  cabNav.click();
  await new Promise(r => setTimeout(r, 1200));
  const addBtn = [...win.document.querySelectorAll('button')].find(b => /新增风柜/.test(b.textContent || ''));
  check('风柜管理页有「＋ 新增风柜」按钮', !!addBtn);
  if (addBtn) {
    addBtn.click();
    await new Promise(r => setTimeout(r, 1500));
    const box = win.document.querySelector('.modal.show .modal-box');
    check('  点了弹出「新增风柜」表单', !!box && /新增风柜/.test(box.textContent || ''));

    const sels = box ? box.querySelectorAll('select') : [];
    check('  4 个数据绑定下拉（进/出风口 × 485 叶子 / PLC 设备）', sels.length === 4, String(sels.length));

    const idInput = box ? box.querySelector('input[type=text]') : null;
    check('  风柜编号已预填（AHU-x）', !!idInput && /^AHU-/.test(idInput.value), idInput ? idInput.value : '');

    /* 每台风口的「不绑定」必须是默认项：新柜没接传感器就该显示 --，不能默认借用别人的数据 */
    check('  叶子默认「不绑定」', !!(sels[0] && sels[0].value === ''), sels[0] ? sels[0].value : '');

    const cancel = box ? [...box.querySelectorAll('button')].find(b => b.textContent.trim() === '取消') : null;
    if (cancel) cancel.click();
    await new Promise(r => setTimeout(r, 400));
    check('  取消后弹层关闭', !win.document.querySelector('.modal.show'));
  }
}

/* ④c 底栏右下角（.bot-tools 最右）的「功能设置」入口 → 后端托管的 /tools.html。
   这一条防的是"入口被顺手删掉 / href 拼错"：href 由 APP_CONFIG.http.baseUrl 拼出来，
   baseUrl 哪天改成带结尾斜杠就会变成 //tools.html，点下去是 404，肉眼很难发现。 */
const entry = win.document.querySelector('.bot-tools a.tools-entry');
check('底栏有「功能设置」入口', !!entry);
check('  文案为「功能设置」',
  !!entry && String(entry.textContent || '').replace(/\s+/g, '') === '功能设置',
  entry ? String(entry.textContent || '').trim() : '');
check('  指向 /tools.html（后端工具页）',
  !!entry && /\/tools\.html$/.test(entry.getAttribute('href') || ''),
  entry ? String(entry.getAttribute('href')) : '');

/* ⑤ 控制台没有致命错误 */
const fatal = logs.filter(l => /jsdomError|Vue error|Uncaught/i.test(l));
check('控制台没有未捕获错误', fatal.length === 0, fatal.slice(0, 3).join(' | '));

console.log(out.join('\n'));
console.log('\n' + (fail === 0
  ? '\x1b[32m通过 ' + pass + ' 项\x1b[0m'
  : '\x1b[31m通过 ' + pass + ' 项，失败 ' + fail + ' 项\x1b[0m'));
win.close();
process.exit(fail === 0 ? 0 : 1);

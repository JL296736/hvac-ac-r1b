/* AUDIT/w1-smoke.mjs — W1 运行期自验（只监听 127.0.0.1:0，绝不碰 8080）
 *
 * 跑法（包根）：
 *   TMPDIR=<包根>/server/.tmp-selftest runtime/node-win-x64/node.exe AUDIT/w1-smoke.mjs
 *
 * 覆盖本轮改动的"行为面"：
 *   P0-1 管理类写接口没口令必须 401；运营类接口（alarms / cabinets / layout / state）维持不校验
 *   P0-2 GET /api/v1/config 不再明文回显口令；写侧忽略掩码（掩码不许被当成口令存下去）
 *   P1-1 CORS 默认不发；开了也不是 '*'（反射 Origin）
 *   P2-1 /% 畸形 URL 回 400（不再悬挂）
 *   P2-3 ?date= 路径穿越白名单
 *   P2-4 layout/state 脏矩形丢弃 + warnings + 体积上限
 *   P2-5 WS 分片累积上限 / pong 超时踢 / 握手 version+Origin / 慢客户端背压
 *   P2-6 modbus 写失败回 409；linkage/limits 空 body 回 400（不是 500）
 *
 * 安全边界：全程只写 server/.tmp-selftest/ 下的临时文件；
 * 会落盘 server/config.json 的两条路（PUT/POST /config 通过校验后）本脚本全部走 401/400，
 * 根本到不了 saveUserConfig。
 */
import net from 'node:net';
import path from 'node:path';
import { readFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { loadConfig } from '../server/src/config.js';
import { StateBuilder } from '../server/src/state.js';
import { CabinetStore } from '../server/src/cabinets.js';
import { createWebServer } from '../server/src/web/server.js';
import { decode } from '../server/src/web/ws.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.join(HERE, '..');
const TMP = path.join(PKG, 'server', '.tmp-selftest', 'w1');
mkdirSync(TMP, { recursive: true });
const BASE = JSON.parse(readFileSync(path.join(PKG, 'server', 'baseline.json'), 'utf8')).state;
const silent = { info() {}, warn() {}, error() {}, debug() {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const t = (name, cond, detail) => {
  const ok = !!cond;
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (detail === undefined ? '' : '   [' + detail + ']'));
  ok ? pass++ : fail++;
};
const info = (s) => console.log('INFO  ' + s);

const TOKEN = 's3cret-token';
const MASK = '********';
const LINKAGE = { setLimit: () => ({ ok: true, limits: {}, changed: [1], value: 27 }), limits: () => ({}) };
const COLLECTOR = { status: () => ({ link: {} }), transport: null, reopen: async () => {}, cycle: async () => [] };

async function boot(overFn, extra) {
  const cfg = loadConfig();
  cfg.transport.mode = 'sim';
  cfg.server.port = 0;
  cfg.server.host = '127.0.0.1';
  cfg.server.writeToken = TOKEN;
  cfg.server.cors = false;
  cfg.log.toFile = false;
  cfg.store.dir = TMP;                    /* overlay 落到临时目录，不碰现场 data/ */
  if (overFn) overFn(cfg);
  const state = new StateBuilder({
    cfg, log: silent, baselineState: BASE,
    cabinetStore: new CabinetStore({ cfg, log: silent, leafCount: 8, plcCount: 8, file: path.join(TMP, 'cabs.json') })
  });
  const ctx = Object.assign({
    cfg, log: silent, state, baselineState: BASE, getSlots: () => [],
    collector: COLLECTOR, linkage: LINKAGE,
    store: { historyOf: () => [], readHistoryFile: () => [], health: () => ({}) }
  }, extra || {});
  const web = createWebServer(ctx);
  const addr = await web.listen();
  return { cfg, web, ctx, url: 'http://127.0.0.1:' + addr.port };
}
const j = async (r) => ({ status: r.status, body: await r.json().catch(() => null) });

/* ================= A：cors 关 + 已设口令 ================= */
const A = await boot(null, {});
try {
  const H = (v) => ({ 'X-Write-Token': v, 'Content-Type': 'application/json' });
  let r;

  r = await fetch(A.url + '/api/v1/health', { headers: { Origin: 'http://evil.example' } });
  t('P1-1 cors=false（默认口径）不发任何 CORS 头', !r.headers.get('access-control-allow-origin'),
    'ACAO=' + r.headers.get('access-control-allow-origin'));

  r = await Promise.race([
    fetch(A.url + '/%').then((x) => x.text().then((txt) => ({ status: x.status, txt }))),
    sleep(3000).then(() => ({ status: 'TIMEOUT-悬挂', txt: '' }))
  ]);
  t('P2-1 GET /% 回 400（3 秒内必须拿到响应）', r.status === 400, 'status=' + r.status);

  r = await j(await fetch(A.url + '/api/v1/history?date=' + encodeURIComponent('../../server/config')));
  t('P2-3 ?date=../../server/config → 400 BAD_DATE', r.status === 400 && r.body.code === 'BAD_DATE',
    'status=' + r.status + ' code=' + (r.body && r.body.code));
  r = await j(await fetch(A.url + '/api/v1/history?date=2026-10-25'));
  t('P2-3 正常日期照常 200', r.status === 200, 'status=' + r.status);

  r = await j(await fetch(A.url + '/api/v1/config', { method: 'PUT', body: JSON.stringify({ log: { level: 'debug' } }) }));
  t('P0-1 PUT /api/v1/config 无口令 → 401 BAD_TOKEN', r.status === 401 && r.body.code === 'BAD_TOKEN',
    'status=' + r.status + ' code=' + (r.body && r.body.code));
  r = await j(await fetch(A.url + '/api/v1/config', { method: 'POST', body: JSON.stringify({ values: { 'log.level': 'debug' } }) }));
  t('P0-1 POST /api/v1/config 无口令 → 401', r.status === 401, 'status=' + r.status);
  r = await j(await fetch(A.url + '/api/v1/config/restore', { method: 'POST', body: '{}' }));
  t('P0-1 POST /api/v1/config/restore 无口令 → 401', r.status === 401, 'status=' + r.status);
  r = await j(await fetch(A.url + '/api/v1/system/restart', { method: 'POST' }));
  t('P0-1 POST /api/v1/system/restart 无口令 → 401', r.status === 401, 'status=' + r.status);
  r = await j(await fetch(A.url + '/api/v1/modbus/points', { method: 'POST', body: '{"action":"reset"}' }));
  t('P0-1 POST /api/v1/modbus/points 无口令 → 401', r.status === 401, 'status=' + r.status);
  r = await j(await fetch(A.url + '/api/v1/config', { method: 'PUT', headers: H('wrong'), body: '{}' }));
  t('P0-1 口令不对 → 401', r.status === 401, 'status=' + r.status);
  r = await j(await fetch(A.url + '/api/v1/config', { method: 'PUT', headers: H(TOKEN), body: '"not-an-object"' }));
  t('P0-1 口令对 + 非法 body → 400（说明已过闸门）', r.status === 400, 'status=' + r.status);
  r = await j(await fetch(A.url + '/api/v1/config', { method: 'PUT', headers: { Authorization: 'Bearer ' + TOKEN }, body: '"x"' }));
  t('P0-1 Authorization: Bearer 口令也认（设置页就是这么发的）', r.status === 400, 'status=' + r.status);

  r = await j(await fetch(A.url + '/api/v1/alarms/ack-all', { method: 'POST' }));
  t('运营类 POST /alarms/ack-all 无口令仍 200（大屏不被拦）', r.status === 200, 'status=' + r.status);
  r = await j(await fetch(A.url + '/api/v1/layout', { method: 'PUT', body: JSON.stringify({ cabinet: { x: 0, y: 0, w: 100, h: 50 } }) }));
  t('运营类 PUT /layout 无口令仍 200', r.status === 200, 'status=' + r.status);
  r = await j(await fetch(A.url + '/api/v1/state', { method: 'PUT', body: JSON.stringify({ layoutAuto: true }) }));
  t('运营类 PUT /state 无口令仍 200', r.status === 200, 'status=' + r.status);
  r = await j(await fetch(A.url + '/api/v1/linkage/temp-set', { method: 'POST', body: JSON.stringify({ roomSet: [26, 26, 26, 26, 26, 26, 26, 26] }) }));
  t('运营类 POST /linkage/temp-set 无口令不是 401', r.status !== 401, 'status=' + r.status + ' code=' + (r.body && r.body.code));

  const cfgTxt = await (await fetch(A.url + '/api/v1/config')).text();
  const cfgBody = JSON.parse(cfgTxt);
  t('P0-2 GET /config 响应体里没有口令明文', cfgTxt.indexOf(TOKEN) < 0, '含明文=' + (cfgTxt.indexOf(TOKEN) >= 0));
  t('P0-2 config.server.writeToken 是掩码', cfgBody.config.server.writeToken === MASK, JSON.stringify(cfgBody.config.server.writeToken));
  t('P0-2 values[server.writeToken] 是掩码', cfgBody.values['server.writeToken'] === MASK, JSON.stringify(cfgBody.values['server.writeToken']));
  t('P0-2 writeTokenSet 布尔为 true', cfgBody.writeTokenSet === true, String(cfgBody.writeTokenSet));
  t('P0-2 其它字段照旧（serial.port 仍可读）', typeof cfgBody.config.serial.port === 'string', JSON.stringify(cfgBody.config.serial.port));

  r = await j(await fetch(A.url + '/api/v1/config', {
    method: 'POST', headers: H(TOKEN), body: JSON.stringify({ values: { 'server.writeToken': MASK } })
  }));
  t('P0-2 只提交掩码 → 200 且 changed=0（不写盘、不误报 key 错）',
    r.status === 200 && r.body.ok === true && r.body.changed === 0,
    'status=' + r.status + ' body=' + JSON.stringify(r.body).slice(0, 140));
  t('P0-2 掩码被忽略时有 warnings 说明',
    Array.isArray(r.body.warnings) && r.body.warnings.some((w) => w.indexOf('掩码') >= 0), JSON.stringify(r.body.warnings));

  r = await j(await fetch(A.url + '/api/v1/layout', {
    method: 'PUT',
    body: JSON.stringify({ bad1: { x: 'a', y: 0, w: 10, h: 10 }, bad2: { x: 0, y: 0, w: 0, h: 10 }, ok1: { x: 0, y: 0, w: 100, h: 50 } })
  }));
  const ol = A.ctx.state.overlay.layout || {};
  t('P2-4 非法矩形丢弃、合法保留（响应 kept + 响应 warnings）',
    r.status === 200 && JSON.stringify(r.body.kept) === '["ok1"]' && r.body.warnings.length === 2,
    JSON.stringify(r.body.kept) + ' warn=' + r.body.warnings.length);
  t('P2-4 脏矩形确实没进 overlay', !('bad1' in ol) && !('bad2' in ol) && !!ol.ok1, JSON.stringify(ol));

  const big = {}; for (let i = 0; i < 9000; i++) big['m' + i] = { x: 0, y: 0, w: 1, h: 1 };
  r = await j(await fetch(A.url + '/api/v1/layout', { method: 'PUT', body: JSON.stringify(big) }));
  t('P2-4 体积超上限 → 413 TOO_LARGE', r.status === 413 && r.body.code === 'TOO_LARGE', 'status=' + r.status);

  r = await j(await fetch(A.url + '/api/v1/state', {
    method: 'PUT', body: JSON.stringify({ layout: { bad: { x: 1, y: 1, w: -5, h: 5 }, good: { x: 1, y: 1, w: 5, h: 5 } }, layoutAuto: false })
  }));
  const st = A.ctx.state;
  t('P2-4 PUT /state：脏矩形丢弃 + layoutAuto 布尔不被丢',
    r.status === 200 && r.body.warnings.length === 1 && st.overlay.layoutAuto === false && !!st.overlay.layout.good && !st.overlay.layout.bad,
    JSON.stringify(r.body.warnings) + ' layoutAuto=' + JSON.stringify(st.overlay.layoutAuto));

  r = await j(await fetch(A.url + '/api/v1/modbus/write', { method: 'POST', headers: H(TOKEN), body: JSON.stringify({ key: 'cab1.mode', value: 1 }) }));
  t('P2-6 modbus 未启用时写 → 400 MODBUS_DISABLED（口令已过）', r.status === 400 && r.body.code === 'MODBUS_DISABLED',
    'status=' + r.status + ' code=' + r.body.code);
  r = await j(await fetch(A.url + '/api/v1/linkage/limits', { method: 'POST', headers: H(TOKEN) }));
  t('P2-6 linkage/limits 空 body → 400（不再是 500 INTERNAL）', r.status === 400 && r.body.code !== 'INTERNAL',
    'status=' + r.status + ' body=' + JSON.stringify(r.body));
  r = await j(await fetch(A.url + '/api/v1/linkage/limits', { method: 'POST', headers: H(TOKEN), body: JSON.stringify({ zone: '' }) }));
  t('P2-6 linkage/limits zone 为空 → 400 BAD_ZONE', r.status === 400 && r.body.code === 'BAD_ZONE', 'status=' + r.status);
  r = await j(await fetch(A.url + '/api/v1/linkage/limits', { method: 'POST', headers: H(TOKEN), body: JSON.stringify({ zone: 'all', value: 27 }) }));
  t('P2-6 linkage/limits 正常请求照旧 200', r.status === 200, 'status=' + r.status);

  t('P2-5 WS 无 Origin + version 13 → 101', (await wsHead(A.url, {})).indexOf('101') >= 0);
  t('P2-5 WS version 12 → 426', (await wsHead(A.url, { version: '12' })).indexOf('426') >= 0);
  t('P2-5 WS 跨域 Origin → 403（cors 未开）', (await wsHead(A.url, { origin: 'http://evil.example' })).indexOf('403') >= 0);
  t('P2-5 WS 同源 Origin → 101', (await wsHead(A.url, { origin: A.url })).indexOf('101') >= 0);

  const frag = await fragProbe(A.url);
  t('P2-5a 分片累积超 MAX_PAYLOAD(8MB) 被断开', frag.closed, JSON.stringify(frag));

  const bp = await backpressureProbe(A.web, A.url);
  info('P2-5c 背压：' + bp);
} catch (e) {
  t('A 组用例整体跑完', false, e && e.message);
}
await A.web.close();

/* ================= B：cors 开 + 心跳 200ms + modbus 桩 ================= */
const B = await boot((cfg) => { cfg.server.cors = true; cfg.push.heartbeatMs = 200; cfg.modbus.enabled = true; }, {
  modbus: { values: new Map(), stats: {}, writePoint: async () => { throw new Error('点位不可写（只读点位）'); } }
});
try {
  const H = (v) => ({ 'X-Write-Token': v, 'Content-Type': 'application/json' });
  let r = await fetch(B.url + '/api/v1/health', { headers: { Origin: 'http://dev.example:5173' } });
  t('P1-1 cors=true 时反射 Origin（不是 *）', r.headers.get('access-control-allow-origin') === 'http://dev.example:5173',
    'ACAO=' + r.headers.get('access-control-allow-origin'));
  t('P1-1 同时给出 Vary: Origin', String(r.headers.get('vary') || '').indexOf('Origin') >= 0, r.headers.get('vary'));
  r = await fetch(B.url + '/api/v1/health', { method: 'OPTIONS' });
  t('P1-1 OPTIONS 仍 204（预检不被拦）', r.status === 204, 'status=' + r.status);
  r = await j(await fetch(B.url + '/api/v1/modbus/write', { method: 'POST', headers: H(TOKEN), body: JSON.stringify({ key: 'cab1.mode', value: 1 }) }));
  t('P2-6 modbus 写抛错 → 409 + 保留原始错误信息 + body.ok=false',
    r.status === 409 && r.body.ok === false && /不可写/.test(String(r.body.error)),
    'status=' + r.status + ' body=' + JSON.stringify(r.body));
  t('P2-5 WS 跨域 Origin + cors=true → 101（开发期 vite 可用）', (await wsHead(B.url, { origin: 'http://dev.example:5173' })).indexOf('101') >= 0);

  const pong = await pongProbe(B.url, B.web);
  t('P2-5b 不回 pong 的半开连接被踢掉（收到 CLOSE 帧 + 服务端只留 1 个客户端）',
    pong.deadGotClose && pong.deadPings >= 1 && pong.serverClients === 1, JSON.stringify(pong));
  t('P2-5b 回 pong 的连接保住（不误杀，且持续收到心跳）',
    pong.aliveKept && pong.pingsSeen >= 2, JSON.stringify(pong));
} catch (e) {
  t('B 组用例整体跑完', false, e && e.message);
}
await B.web.close();

console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);

/* ---------------- 客户端工具 ---------------- */

/** 一帧客户端帧：掩码键全 0（载荷不变），只为把 masked 位置 1 */
function clientFrame(opcode, payload, fin = true) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
  const len = data.length;
  let head;
  if (len < 126) { head = Buffer.alloc(2); head[1] = 0x80 | len; }
  else if (len < 65536) { head = Buffer.alloc(4); head[1] = 0x80 | 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(len), 2); }
  head[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
  return Buffer.concat([head, Buffer.alloc(4), data]);
}
function handshake(sock, port, opts = {}) {
  sock.write('GET /ws HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    'Sec-WebSocket-Key: ' + Buffer.from('0123456789abcdef').toString('base64') + '\r\n' +
    'Sec-WebSocket-Version: ' + (opts.version || '13') + '\r\n' +
    (opts.origin ? 'Origin: ' + opts.origin + '\r\n' : '') + '\r\n');
}
function wsHead(url, opts) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const sock = net.connect(Number(u.port), '127.0.0.1', () => handshake(sock, u.port, opts));
    let buf = '', done = false;
    const fin = (s) => { if (done) return; done = true; try { sock.destroy(); } catch (e) { /* 已断 */ } resolve(s); };
    sock.on('data', (d) => { buf += d.toString('latin1'); const i = buf.indexOf('\r\n'); if (i >= 0) fin(buf.slice(0, i)); });
    sock.on('error', () => fin('<error>'));
    sock.on('close', () => fin(buf || '<closed>'));
    setTimeout(() => fin(buf || '<timeout>'), 3000);
  });
}
function fragProbe(url) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const sock = net.connect(Number(u.port), '127.0.0.1');
    let closed = false, reason = '', done = false;
    const fin = () => { if (done) return; done = true; resolve({ closed, reason }); };
    sock.on('connect', () => handshake(sock, u.port));
    let hs = false, buf = Buffer.alloc(0);
    sock.on('data', (d) => {
      if (hs) return;
      buf = Buffer.concat([buf, d]);
      if (buf.indexOf('\r\n\r\n') < 0) return;
      hs = true;
      /* TEXT(fin=0) + 20 × 512KB CONT(fin=0) = 10MB > 8MB */
      sock.write(clientFrame(0x1, Buffer.alloc(64), false));
      for (let n = 0; n < 20; n++) sock.write(clientFrame(0x0, Buffer.alloc(512 * 1024), false));
    });
    sock.on('close', () => { closed = true; reason = 'socket closed'; fin(); });
    sock.on('error', (e) => { closed = true; reason = 'error ' + e.message; fin(); });
    setTimeout(() => { reason = reason || '仍连着（未被踢）'; fin(); }, 4000);
  });
}
function pongProbe(url, web) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const dead = net.connect(Number(u.port), '127.0.0.1');
    const alive = net.connect(Number(u.port), '127.0.0.1');
    dead.on('connect', () => handshake(dead, u.port));
    alive.on('connect', () => handshake(alive, u.port));
    let deadClosed = false, pings = 0, aliveEv = [], deadPings = 0, deadGotClose = false;
    dead.on('error', () => { deadClosed = true; });
    /* dead 也必须读：不读的话流一直 paused，收不到 FIN / 'close'，只能靠服务端侧的事实判定 */
    let dbuf = Buffer.alloc(0), dhs = false;
    dead.on('data', (d) => {
      dbuf = Buffer.concat([dbuf, d]);
      if (!dhs) {
        const i = dbuf.indexOf('\r\n\r\n');
        if (i < 0) return;
        dhs = true;
        dbuf = Buffer.from(dbuf.subarray(i + 4));
      }
      for (;;) {
        let f;
        try { f = decode(dbuf); } catch (e) { return; }
        if (!f) break;
        dbuf = Buffer.from(dbuf.subarray(f.consumed));
        if (f.opcode === 0x9) deadPings++;
        if (f.opcode === 0x8) deadGotClose = true;
      }
    });
    alive.on('error', (e) => aliveEv.push('error ' + e.message));
    alive.on('end', () => aliveEv.push('end'));
    alive.on('close', () => aliveEv.push('close'));
    let buf = Buffer.alloc(0), hs = false;
    alive.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (!hs) {                      /* ★ 必须剥掉 101 响应头，否则会被当成帧误解析 */
        const i = buf.indexOf('\r\n\r\n');
        if (i < 0) return;
        hs = true;
        buf = Buffer.from(buf.subarray(i + 4));
      }
      for (;;) {
        let f;
        try { f = decode(buf); } catch (e) { aliveEv.push('decode ' + e.message); return; }
        if (!f) break;
        buf = Buffer.from(buf.subarray(f.consumed));
        if (f.opcode === 0x9) { pings++; alive.write(clientFrame(0xA, Buffer.alloc(0))); }
      }
    });
    setTimeout(() => {
      const r = {
        deadGotClose, deadPings, aliveKept: !alive.destroyed,
        pingsSeen: pings, aliveEvents: aliveEv.join(','), serverClients: web ? web.ws.size : -1
      };
      try { dead.destroy(); alive.destroy(); } catch (e) { /* 已断 */ }
      resolve(r);
    }, 1800);
  });
}
async function backpressureProbe(web, url) {
  const u = new URL(url);
  const sock = net.connect(Number(u.port), '127.0.0.1');
  const ok = await new Promise((resolve) => {
    sock.on('connect', () => { handshake(sock, u.port); setTimeout(() => resolve(true), 250); });
    sock.on('error', () => resolve(false));
  });
  if (!ok) return '连接失败，跳过';
  sock.pause();                          /* 停读 → 服务端发送缓冲会积压 */
  await sleep(200);
  const c = [...web.ws.clients][0];
  if (!c) { try { sock.destroy(); } catch (e) { /* 已断 */ } return '没有服务端客户端对象，跳过'; }
  const payload = { type: 'event', data: { kind: 'w1-bp', pad: 'x'.repeat(1024 * 1024) } };
  let dropped = false, n = 0;
  for (; n < 12 && !dropped; n++) { web.ws.broadcast(payload); await sleep(60); dropped = !web.ws.clients.has(c); }
  const backlog = (c.socket && c.socket.writableLength) || 0;
  try { sock.destroy(); } catch (e) { /* 已断 */ }
  return dropped ? '积压超上限后慢客户端被踢（发了 ' + n + ' 次 1MB，踢前积压≈' + backlog + '）'
    : '未踢（发了 ' + n + ' 次 1MB，积压≈' + backlog + '）——内核缓冲吃掉了，未复现';
}

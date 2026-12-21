// acc-all.mjs —— 修复后整体验收：接口探测 + 浏览器五档铺满 + 能效口径三场景
import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync } from "node:fs";
import { spawn } from "node:child_process";
const root = "C:/Users/29673/Desktop/公司/空调小系统-裸机整合包-2026-10-23/hvac-ac";
const NODE = root + "/runtime/node-win-x64/node.exe";
const PORT = 8080;
const cfgPath = root + "/server/config.json";
const basePath = root + "/server/data/energy-baseline.json";
const outDir = root + "/AUDIT/acc-out";
mkdirSync(outDir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BASE = "http://127.0.0.1:" + PORT;

const cfg0 = readFileSync(cfgPath, "utf8");
const base0 = existsSync(basePath) ? readFileSync(basePath, "utf8") : null;
const dataDir = root + "/server/data";
const dataBak = {};
for (const f of ["client-state.json", "cabinets.json", "modbus-points.json"]) {
  try { dataBak[f] = readFileSync(dataDir + "/" + f, "utf8"); } catch {}
}

let fails = [];
const ok = (cond, label, detail) => { console.log((cond ? "  PASS " : "  FAIL ") + label + (detail ? "  [" + detail + "]" : "")); if (!cond) fails.push(label + (detail ? " [" + detail + "]" : "")); };

async function waitHealth(ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { try { const r = await fetch(BASE + "/api/v1/health"); if (r.ok) return true; } catch {} await sleep(300); }
  return false;
}
async function killServer() {
  try { const j = await (await fetch(BASE + "/api/v1/health")).json(); if (j && j.server && j.server.pid) { spawn("taskkill", ["/F", "/PID", String(j.server.pid)], { stdio: "ignore" }); } } catch {}
  await sleep(800);
}
async function startServer(env) {
  const c = spawn(NODE, [root + "/server/src/index.js"], { env: { ...process.env, ...(env || {}) }, stdio: "ignore", detached: false });
  const up = await waitHealth();
  if (!up) { try { c.kill("SIGKILL"); } catch {} throw new Error("server did not start"); }
  return c;
}
const setCfg = (obj) => writeFileSync(cfgPath, JSON.stringify(obj, null, 2));

// CDP
async function target() {
  for (let i = 0; i < 40; i++) { try { const l = await (await fetch("http://127.0.0.1:9240/json/list")).json(); const p = l.find(t => t.type === "page"); if (p && p.webSocketDebuggerUrl) return p; } catch {} await sleep(300); }
  throw new Error("no cdp");
}
class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.p = new Map(); this.events = []; }
  static async connect(u) { const ws = new WebSocket(u); await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error("ws")); });
    const c = new CDP(ws); ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && c.p.has(m.id)) { const { res, rej } = c.p.get(m.id); c.p.delete(m.id); m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result); } else if (m.method) c.events.push(m); }; return c; }
  send(m, p = {}) { const id = ++this.id; return new Promise((res, rej) => { this.p.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method: m, params: p })); }); }
  async ev(e) { const r = await this.send("Runtime.evaluate", { expression: e, returnByValue: true }); return r.result.value; }
}
const PROBE = "(()=>{const m=[...document.querySelectorAll('.mod-slot > .mod')];return{n:m.length,sig:m.length?m.map(e=>{const b=e.getBoundingClientRect();return (b.left|0)+','+(b.width|0)}).join('|'):'none'}})()";
const MEAS = "(()=>{const R=e=>{const b=e.getBoundingClientRect();return{l:+b.left.toFixed(2),t:+b.top.toFixed(2),r:+b.right.toFixed(2),b:+b.bottom.toFixed(2)}};" +
  "const w=document.querySelector('.screen-wrap'),s=document.querySelector('#screen');" +
  "const m=[...document.querySelectorAll('.mod-slot > .mod')];" +
  "const u=m.length?m.reduce((a,e)=>{const b=R(e);return{l:Math.min(a.l,b.l),t:Math.min(a.t,b.t),r:Math.max(a.r,b.r),b:Math.max(a.b,b.b)}},{l:1e9,t:1e9,r:-1e9,b:-1e9}):null;" +
  "const wr=w?R(w):null;const v=u&&wr?{left:+(u.l-wr.l).toFixed(2),top:+(u.t-wr.t).toFixed(2),right:+(wr.r-u.r).toFixed(2),bottom:+(wr.b-u.b).toFixed(2)}:null;" +
  "let tx=null,ty=null;const cs=s&&getComputedStyle(s).transform;if(cs&&cs!=='none'){const q=cs.match(/matrix\\(([^)]+)\\)/);if(q){const a=q[1].split(',').map(Number);tx=+a[4].toFixed(2);ty=+a[5].toFixed(2)}}" +
  "const txt=x=>String(document.body.innerText).split(String.fromCharCode(10)).join(' ');" +
  "const bt=txt();const pick=k=>{const i=bt.indexOf(k);return i<0?'(缺)':bt.slice(i,i+30)};" +
  "return{voids:v,worst:v?Math.max(...Object.values(v).map(Math.abs)):999,tx,ty,live:(document.querySelectorAll('.mod-slot > .mod').length)," +
  "topTotal:pick('总功率'),topSaved:pick('今日节电'),dash:(bt.match(/--/g)||[]).length," +
  "hasDemo:bt.includes('152.4'),has4010:bt.includes('4010.0'),has42560:bt.includes('42560')," +
  "asset:[...document.scripts].map(x=>x.src).filter(x=>x.includes('index-')).map(x=>x.split('/').pop()).join()}})()";

let cdp = null;
async function uiAt(w, h) {
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.navigate", { url: BASE + "/" });
  let same = 0, last = null;
  for (let i = 0; i < 48; i++) { await sleep(250); try { const p = await cdp.ev(PROBE); if (p.n >= 7) { same = p.sig === last ? same + 1 : 1; last = p.sig; if (same >= 3) break; } } catch {} }
  await sleep(800);
  return cdp.ev(MEAS);
}

try {
  // ---------- Phase 1: current config (serial, 无口令) ----------
  console.log("\n### Phase 1 · 现行配置（serial，writeToken 为空）");
  await killServer(); await startServer();
  const g1 = await (await fetch(BASE + "/api/v1/config")).json();

  console.log("  INFO Phase1 口令为空，泄露判定见 Phase 2");
  const h1 = await fetch(BASE + "/%");
  ok(h1.status === 400, "畸形 URL 回 400 而不是悬挂", "status=" + h1.status);
  const t1 = await fetch(BASE + "/..%2f..%2fserver%2fconfig.json", { redirect: "manual" });
  ok(t1.status === 403 || t1.status === 404, "目录穿越被拦", "status=" + t1.status);
  const hy = await fetch(BASE + "/api/v1/history?date=..%2f..%2f..%2fpackage");
  ok(hy.status === 400 || hy.status === 404, "history date 白名单生效", "status=" + hy.status);
  const putEmpty = await fetch(BASE + "/api/v1/config", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ poll: { intervalMs: 5000 } }) });
  ok(putEmpty.status === 200, "口令为空时 PUT /config 仍可用（回归底线）", "status=" + putEmpty.status);

  cdp = await CDP.connect((await target()).webSocketDebuggerUrl);
  await cdp.send("Page.enable"); await cdp.send("Runtime.enable");
  console.log("  --- 五档铺满 ---");
  for (const [w, h] of [[1920, 1080], [2560, 1440], [2042, 1019], [1280, 1024], [3840, 1080]]) {
    const g = await uiAt(w, h);
    ok(g.worst <= 2 && g.tx === 0 && g.ty === 0, "铺满 " + w + "x" + h, "worst=" + g.worst + "px tr=(" + g.tx + "," + g.ty + ")");
  }
  const gm = await uiAt(2042, 1019);
  const errs = (cdp.events || []).filter((e) => e.method === "Runtime.exceptionThrown" || (e.method === "Runtime.consoleAPICalled" && e.params.type === "error"));
  ok(errs.length === 0, "浏览器无 console error（含 WS 握手/CORS 变更的影响）", errs.length + " 条: " + errs.slice(0, 2).map((e) => (e.params && e.params.type) || e.method).join(" | "));
  console.log("  --- 能效口径（无 PLC） ---");
  ok(!gm.hasDemo && !gm.has4010, "serial 无数据时不出现演示常量", "demo=" + gm.hasDemo + " 4010=" + gm.has4010);
  ok(gm.topSaved.includes("--"), "顶栏今日节电为 --", gm.topSaved);

  // ---------- Phase 2: writeToken=abc ----------
  console.log("\n### Phase 2 · 设 writeToken=abc");
  const setTok = await fetch(BASE + "/api/v1/config", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ server: { writeToken: "abc" } }) });
  ok(setTok.status === 200, "口令为空时能设口令", "status=" + setTok.status);
  await killServer(); await startServer();
  const noTok = await fetch(BASE + "/api/v1/config", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ poll: { intervalMs: 5000 } }) });
  ok(noTok.status === 401, "P0 已关闭：无口令 PUT /config 被拒", "status=" + noTok.status);
  const restNoTok = await fetch(BASE + "/api/v1/system/restart", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  ok(restNoTok.status === 401, "无口令重启被拒", "status=" + restNoTok.status);
  const withTok = await fetch(BASE + "/api/v1/config", { method: "PUT", headers: { "Content-Type": "application/json", "X-Write-Token": "abc" }, body: JSON.stringify({ poll: { intervalMs: 5000 } }) });
  ok(withTok.status === 200, "带口令 PUT /config 可用", "status=" + withTok.status);
  const cfgTok = await (await fetch(BASE + "/api/v1/config")).json();
  ok(JSON.stringify(cfgTok).indexOf('"abc"') < 0, "GET /config 不再泄露口令明文（设了口令后）");
  const layoutPut = await fetch(BASE + "/api/v1/layout", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ th: { x: 0, y: 7, w: 384, h: 432 } }) });
  ok(layoutPut.status === 200, "运营类 PUT /layout 不受口令影响（大屏可用性底线）", "status=" + layoutPut.status);
  await killServer(); await startServer();
  const clearTok = await fetch(BASE + "/api/v1/config", { method: "PUT", headers: { "Content-Type": "application/json", "X-Write-Token": "abc" }, body: JSON.stringify({ server: { writeToken: "" } }) });
  ok(clearTok.status === 200, "用口令清空口令", "status=" + clearTok.status);

  // ---------- Phase 3: sim ----------
  console.log("\n### Phase 3 · sim 演示模式");
  const cSim = JSON.parse(cfg0); cSim.transport = { mode: "sim" }; setCfg(cSim);
  await killServer(); await startServer();
  const gs = await uiAt(2042, 1019);
  ok(gs.hasDemo && gs.has4010, "sim 下演示常量出现（152.4 / 4010）", "demo=" + gs.hasDemo + " 4010=" + gs.has4010);
  ok(gs.worst <= 2 && gs.tx === 0, "sim 下铺满仍达标", "worst=" + gs.worst);

  // ---------- Phase 4: serial + 已配基准（仍无实测） ----------
  console.log("\n### Phase 4 · serial + 已配基准但无实测");
  setCfg(JSON.parse(cfg0));
  writeFileSync(basePath, JSON.stringify({ note: "acc 临时", lastYearToday: 152.4, lastMonthUse: 4012.6, lastYearMonthly: [4930,4640,4360,4040,3860,4090,4250,4290,4090,4010,3930,4060] }, null, 2));
  await killServer(); await startServer();
  const api = await (await fetch(BASE + "/api/v1/energy/summary")).json();
  ok(api.baseline && api.baseline.configured === true, "基准已配置被识别", JSON.stringify(api.baseline && api.baseline.configured));
  ok(api.view && api.view.saveOk === false, "基准已配但无实测 → saveOk 仍 false", JSON.stringify(api.view && api.view.saveOk));
  const gb = await uiAt(2042, 1019);
  ok(!gb.has4010 && !gb.has42560, "不显示基准全额当节能", "4010=" + gb.has4010 + " 42560=" + gb.has42560);
} finally {
  await killServer();
  writeFileSync(cfgPath, cfg0);
  if (base0 != null) writeFileSync(basePath, base0);
  for (const [f, v] of Object.entries(dataBak)) writeFileSync(dataDir + "/" + f, v);
  console.log("\n[已还原] config.json / energy-baseline.json / server-data");
  console.log(fails.length ? "\n=== 失败项 " + fails.length + " 条 ===\n" + fails.map((x, i) => (i + 1) + ". " + x).join("\n") : "\n=== 全部通过 ===");
}
process.exit(0);

// acc-p4.mjs —— 复核 Phase4 的 FAIL：基准已配置但无实测时，节能字段是否仍为 --
import { writeFileSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
const root = "C:/Users/29673/Desktop/公司/空调小系统-裸机整合包-2026-10-23/hvac-ac";
const NODE = root + "/runtime/node-win-x64/node.exe";
const BASE = "http://127.0.0.1:8080";
const basePath = root + "/server/data/energy-baseline.json";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const base0 = readFileSync(basePath, "utf8");

async function waitHealth(ms = 15000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { const r = await fetch(BASE + "/api/v1/health"); if (r.ok) return true; } catch {} await sleep(300); } return false; }
async function kill() { try { const j = await (await fetch(BASE + "/api/v1/health")).json(); if (j?.server?.pid) spawn("taskkill", ["/F", "/PID", String(j.server.pid)], { stdio: "ignore" }); } catch {} await sleep(800); }
class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.p = new Map(); }
  static async connect(u) { const ws = new WebSocket(u); await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error("ws")); });
    const c = new CDP(ws); ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && c.p.has(m.id)) { const { res, rej } = c.p.get(m.id); c.p.delete(m.id); m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result); } }; return c; }
  send(m, p = {}) { const id = ++this.id; return new Promise((res, rej) => { this.p.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method: m, params: p })); }); }
  async ev(e) { const r = await this.send("Runtime.evaluate", { expression: e, returnByValue: true }); return r.result.value; }
}
const MEAS = "(()=>{const g=k=>(document.querySelectorAll('.screen .mod')[0]&&[...document.querySelectorAll('.screen .mod')].find(m=>(m.innerText||'').includes(k))||{}).innerText||'';" +
  "const c=s=>String(s||'').replace(/\\s+/g,' ').trim().slice(0,260);" +
  "return{energy:c(g('能耗数据')),saving:c(g('节能数据')),month:c(g('对比节能')),year:c(g('年节能分析'))}})()";

try {
  writeFileSync(basePath, JSON.stringify({ note: "acc-p4", lastYearToday: 152.4, lastMonthUse: 4012.6, lastYearMonthly: [4930,4640,4360,4040,3860,4090,4250,4290,4090,4010,3930,4060] }, null, 2));
  spawn(NODE, [root + "/server/src/index.js"], { stdio: "ignore", detached: false });
  if (!await waitHealth()) throw new Error("server up failed");
  const api = await (await fetch(BASE + "/api/v1/energy/summary")).json();
  console.log("API view = " + JSON.stringify(api.view));
  console.log("API baseline.configured = " + (api.baseline && api.baseline.configured));

  let t = null;
  for (let i = 0; i < 40; i++) { try { const l = await (await fetch("http://127.0.0.1:9241/json/list")).json(); const p = l.find(x => x.type === "page"); if (p && p.webSocketDebuggerUrl) { t = p; break; } } catch {} await sleep(300); }
  const cdp = await CDP.connect(t.webSocketDebuggerUrl);
  await cdp.send("Page.enable"); await cdp.send("Runtime.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 2042, height: 1019, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.navigate", { url: BASE + "/" });
  let same = 0, last = null;
  for (let i = 0; i < 48; i++) { await sleep(250); const p = await cdp.ev("(()=>{const m=[...document.querySelectorAll('.mod-slot > .mod')];return{n:m.length,sig:m.map(e=>{const b=e.getBoundingClientRect();return (b.left|0)+','+(b.width|0)}).join('|')}})()"); if (p.n >= 7) { same = p.sig === last ? same + 1 : 1; last = p.sig; if (same >= 3) break; } }
  await sleep(900);
  const g = await cdp.ev(MEAS);
  console.log("\n--- 页面文本 ---");
  console.log("能耗数据: " + g.energy);
  console.log("节能数据: " + g.saving);
  console.log("对比节能: " + g.month);
  console.log("年节能分析: " + g.year);
  console.log("\n判定：节能三个模块里若只有「去年同期」出现 4010.0，而日/月/年节能与累计仍是 --，即为判据过粗（非缺陷）");
} finally {
  await kill();
  writeFileSync(basePath, base0);
  console.log("\n[已还原 energy-baseline.json]");
}
process.exit(0);

#!/usr/bin/env node
/**
 * patch-plc-badge.mjs —— 主 bundle 的 PLC 徽标系列补丁（r9d/r9e）
 *
 * ① PLCof() 按「plcSim」判定（r9d 模拟维度解耦配套）：
 *    原来只要 transport.kind==='sim' 就显示「模拟」——那是叶子链路用的 transport，
 *    叶子模拟（sim.leaves=true）不代表 PLC 是模拟的。后端 /api/v1/health 现在显式给出
 *    transport.plcSim / leafSim，徽标优先只认 plcSim（旧后端无此字段时回落 kind 判断）。
 *
 * ② PLCtip() 的 unknown 文案改白话（r9e）：
 *    「前端到后端的实时通道已断开，PLC 状态未知」容易让人以为是 PLC 的问题——
 *    实际是浏览器与后台服务的 WebSocket 断线（服务重启窗口 / 网络抖动），
 *    重连后 5 秒内自动恢复。改为明确指向"页面与服务"的连接。
 *
 * 幂等：每条规则各自检查，已打过会跳过。npm run build 覆盖 dist 后重跑即可。
 * 用法：runtime\node-win-x64\node.exe PATCH\patch-plc-badge.mjs
 */
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const B = path.join(ROOT, 'dist', 'assets', 'index-ParamFix18.js');

const RULES = [
  {
    tag: 'PLCof 按 plcSim 判定',
    old: 'function PLCof(h){const t=h&&h.transport||{},m=h&&h.modbus||{};return t.kind==="sim"?"sim":!m.enabled?"none":(m.stats&&m.stats.connected)?"on":"off"}',
    neu: 'function PLCof(h){const t=h&&h.transport||{},m=h&&h.modbus||{};if(t.plcSim!=null)return t.plcSim?"sim":!m.enabled?"none":(m.stats&&m.stats.connected)?"on":"off";return t.kind==="sim"?"sim":!m.enabled?"none":(m.stats&&m.stats.connected)?"on":"off"}',
  },
  {
    tag: 'PLCtip unknown 文案改白话',
    old: ':"前端到后端的实时通道已断开，PLC 状态未知"}',
    neu: ':"页面与后台服务的连接断开（正在自动重连），PLC 状态暂时未知——这与 PLC 本身无关，恢复后自动刷新"}',
  },
  {
    /* r9e之二：顶栏 PLC 徽标的 tooltip 卡在旧文案的根因 ——
       d("b",{title:...},text,1) 的 patchFlag=1（纯 TEXT），Vue 认为该元素 props 全静态，
       之后永不 diff title：断线那几秒 title 被写成「连接断开…」后，即使数据恢复在线，
       文字更新了、tooltip 永远卡在旧话。改为 patchFlag=9（TEXT|PROPS）+ dynamicProps=["title"]，
       让 title 跟随 dataStatus.plc 响应式更新。 */
    tag: 'PLC 徽标 title 响应式（patchFlag 1→9 + dynamicProps）',
    old: 'd("b",{title:PLCtip(L(r).dataStatus)},T(PLCtxt(L(r).dataStatus)),1)',
    neu: 'd("b",{title:PLCtip(L(r).dataStatus)},T(PLCtxt(L(r).dataStatus)),9,["title"])',
  },
];

let src = readFileSync(B, 'utf8');
let done = 0, skipped = 0;
for (const r of RULES) {
  if (src.includes(r.neu)) { skipped++; console.log('  已打过，跳过：' + r.tag); continue; }
  if (!src.includes(r.old)) { console.error('  找不到原文，跳过：' + r.tag + '（bundle 版本不对？）'); continue; }
  src = src.replace(r.old, r.neu);
  done++;
  console.log('  已替换：' + r.tag);
}
if (done === 0) { console.log('没有需要打的补丁，文件未改动。'); process.exit(0); }

copyFileSync(B, B + '.bak-before-plcbadge');
writeFileSync(B, src, 'utf8');
console.log('已打补丁：' + B + '（' + done + ' 条替换，' + skipped + ' 条跳过）');
console.log('  备份：' + B + '.bak-before-plcbadge');

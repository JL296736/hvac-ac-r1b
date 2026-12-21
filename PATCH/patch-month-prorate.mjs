#!/usr/bin/env node
/**
 * patch-month-prorate.mjs —— 给「当月未过完」做按天折算（只改前端 Rr 一处）
 *
 * 为什么需要：大屏「本月节能 / 年节能」拿「今年本月至今累计」去比「去年同月整月」，
 * 每月 1~20 号必然虚高（12 月过 8 天也能算出四万多 kWh 的节能）。后端没法修，
 * 因为同一个 a[月份] 还在承担「去年同期同月」的展示，折算它会连带弄歪别的字段。
 *
 * 改动只有两处，都在 Rr() 里：
 *   ① 加一个 dF = 当月已过天数 / 当月总天数
 *   ② 「本月节能」与「年累计节能 / 年基准」里，**只对当月那一项**乘 dF
 *      —— 去年同期同月（monthBase）、上月环比（mom）、其它月份一律不动。
 *
 * 幂等：已经打过补丁再跑一次不会重复插入（检测标记 `dF=_d.getDate()`）。
 * 可复跑：每次 `npm run build` 覆盖 dist 之后，重跑本脚本即可。
 *
 * 用法：runtime\node-win-x64\node.exe PATCH\patch-month-prorate.mjs
 * 退出码：0 = 已打过/刚打好；1 = 找不到可替换的原文（bundle 结构变了，需人工看）
 */
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLE = path.join(ROOT, 'dist', 'assets', 'index-ParamFix18.js');

const OLD_HEAD = 'const f=Math.max(0,s-oz),c=s>0?f/s*100:0,h=a[r],v=Math.max(0,h-lz),';
const NEW_HEAD = 'const _d=new Date(),dF=_d.getDate()/new Date(_d.getFullYear(),_d.getMonth()+1,0).getDate(),' +
  'f=Math.max(0,s-oz),c=s>0?f/s*100:0,h=a[r],v=Math.max(0,h*dF-lz),';

const OLD_LOOP = 'let y=0,_=0,bb=0;for(let w=0;w<n;w++)y+=Math.max(0,a[w]-iz[w]),_+=a[w],bb+=i[w];';
const NEW_LOOP = 'let y=0,_=0,bb=0;for(let w=0;w<n;w++){let aw=(w===r?a[w]*dF:a[w]);' +
  'y+=Math.max(0,aw-iz[w]);_+=aw;bb+=i[w]}';

const src = readFileSync(BUNDLE, 'utf8');
if (src.includes('dF=_d.getDate()')) {
  console.log('已经打过补丁，跳过（幂等）。');
  process.exit(0);
}
const nHead = src.split(OLD_HEAD).length - 1;
const nLoop = src.split(OLD_LOOP).length - 1;
if (nHead !== 1 || nLoop !== 1) {
  console.error('未找到唯一匹配：head=' + nHead + ' loop=' + nLoop + '（bundle 结构可能已变，人工确认）');
  process.exit(1);
}

copyFileSync(BUNDLE, BUNDLE + '.bak-before-prorate');
let out = src.replace(OLD_HEAD, NEW_HEAD).replace(OLD_LOOP, NEW_LOOP);
writeFileSync(BUNDLE, out, 'utf8');
console.log('已打补丁：' + BUNDLE);
console.log('  备份：' + BUNDLE + '.bak-before-prorate');
console.log('  改动：Rr() 里新增 dF，本月节能 / 年累计节能与年基准的当月项按 dF 折算');
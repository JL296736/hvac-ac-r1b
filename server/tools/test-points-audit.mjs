// 点表核对：系统 cab1~8 的功率/频率/电流/电度地址 vs 原始 PLC 点位表（4x00211 起，步进 10）
import { pathToFileURL, fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import path from 'node:path';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CAND1 = path.resolve(HERE, '../src');
const ROOT = existsSync(path.join(CAND1, 'points.js'))
  ? CAND1
  : (existsSync(path.join(CAND1, 'modbus', 'points.js')) ? path.join(CAND1, 'modbus')
     : 'C:/Users/J_Lin/Desktop/公司/空调小系统-交付/plc-sim-test/hvac-ac/server/src/modbus');
const { POINTS, DEVICES } = await import(pathToFileURL(ROOT + '/points.js').href);

// 原始点表：设备顺序与每组寄存器偏移（功率 offset+3、频率+1、电流+0、电度+5）
const XLS_DEVICES = ['K/B1', 'H/B1', 'K/B2', 'H/B2', 'K/B3', 'H/B3', 'K/A', 'H/A'];
const base = (i) => 211 + i * 10;
const expect = {
  powerNow: XLS_DEVICES.map((_, i) => `4x00${base(i) + 3}`),
  freq:     XLS_DEVICES.map((_, i) => `4x00${base(i) + 1}`),
  current:  XLS_DEVICES.map((_, i) => `4x00${base(i)}`),
  energyKwh: XLS_DEVICES.map((_, i) => `4x00${base(i) + 5}`),
};

let pass = 0, fail = 0;
const chk = (c, n) => { c ? pass++ : fail++; console.log((c ? 'PASS' : 'FAIL'), n); };

const sys = {};
for (const p of POINTS) {
  const m = /^cab(\d)\.(powerNow|freq|current|energyKwh)$/.exec(p.key);
  if (m) sys[m[2]] = sys[m[2]] || {};
  if (m) sys[m[2]][`cab${m[1]}`] = p.no;
}
console.log('DEVICES:', DEVICES.map(d => d.name || d.id || d).join(', '));
for (const field of ['powerNow', 'freq', 'current', 'energyKwh']) {
  const got = [1,2,3,4,5,6,7,8].map(n => sys[field]?.[`cab${n}`]);
  console.log(field, '系统:', got.join(','));
  console.log(field, '点表:', expect[field].join(','));
  chk(JSON.stringify(got) === JSON.stringify(expect[field]), `${field} 8 台地址逐一匹配`);
}

// 系数核对
const pw = POINTS.find(p => p.key === 'cab1.powerNow');
const vo = POINTS.find(p => p.key === 'cab1.voltage');
const zm = POINTS.find(p => p.key === 'zone1.tempMax');
chk(pw && pw.scale === 0.1, `功率系数 ×0.1（现场实测修正；实际 ${pw && pw.scale}）`);
chk(vo && vo.scale === 0.1, `电压系数 ×0.1（点表易错点，实际 ${vo && vo.scale}）`);
chk(zm && zm.scale === 0.1, `区域温度系数 ×0.1（实际 ${zm && zm.scale}）`);

// 区域参数点位
const z1manual = POINTS.find(p => p.key === 'zone1.freqManual');
const z4manual = POINTS.find(p => p.key === 'zone4.freqManual');
console.log('zone1.freqManual =', z1manual && (z1manual.no), '| zone4 =', z4manual && (z4manual.no));
chk(z1manual && String(z1manual.no).includes('00307'), 'zone1 手动给定频率 = 4x00307');
chk(z4manual && String(z4manual.no).includes('00328'), 'zone4 手动给定频率 = 4x00328');

console.log(`\n==== 点表核对 ${pass} pass / ${fail} fail ====`);
process.exit(fail ? 1 : 0);

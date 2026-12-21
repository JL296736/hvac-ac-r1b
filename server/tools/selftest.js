/* selftest.js — 后端自检：CRC / 解帧 / 成帧 / 采集链路 / 排序 / 状态映射 / WS / HTTP 全跑一遍
 *
 * 用法：node server/tools/selftest.js
 * 不需要真实串口（采集链路走内置模拟从站），也不需要浏览器。
 * 现场排障时先跑这个：如果它全绿，问题基本就在物理接线或串口号上。
 */

import net from 'node:net';
import crypto from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';

import { crc16, verifyCrc } from '../src/protocol/crc.js';
import {
  FC_LEAF_DATA,
  FIXED_RESP_LEN,
  parseLeafData, parseLeafTable, parseNodeTable,
  reqLeafData, reqLeafTable, reqNodeTable,
  respLeafData, respLeafTable, respNodeTable
} from '../src/protocol/frames.js';
import { takeAnyFrame, takeFrame, RtuMaster } from '../src/serial/rtu.js';
import { loadConfig, normalize, setUserFile, USER_FILE } from '../src/config.js';
import { LeafStore } from '../src/acq/store.js';
import { Collector } from '../src/acq/collector.js';
import { StateBuilder } from '../src/state.js';
import { EnergyMeter } from '../src/energy.js';
import { AlarmEngine } from '../src/alarm-engine.js';
import { portSlots, zoneSlots } from '../src/mapping.js';
import { decode, encode, WsClient, WsHub } from '../src/web/ws.js';
import { createWebServer } from '../src/web/server.js';
import { CabinetStore } from '../src/cabinets.js';
import {
  SCHEMA, GROUPS, SCHEMA_BY_KEY, RESTART_KEYS, classifyKeys,
  flatten, unflatten, coerce, display
} from '../src/cfgmeta.js';
/* selftest 里已有一个简易 fromHex，这里用别名区分（trace 版更严格：校验成对、容忍 0x） */
import { Trace, toHex, asciiOf, fromAscii, fromHex as parseHex } from '../src/debug/trace.js';
import { DebugCtl, MODE_AUTO, MODE_MANUAL } from '../src/debug/ctl.js';
import {
  POINTS, buildPointTable, findPoint, CONTROL_LOGIC, AMBIGUOUS, KNOWN_GAPS,
  TYPOS, RESERVED_WINDOWS, plcBitAddr, plcWord
} from '../src/modbus/points.js';
import {
  bitAt, decodeBits, decodeValue, encodeValue, parseResponse, withMbap, regsOf
} from '../src/modbus/tcp.js';
import { ModbusCollector, mergeSegments, describePoint } from '../src/modbus/collector.js';
import { computeZoneGroups, Linkage, normalizeLimit, ZONE_COUNT } from '../src/modbus/linkage.js';
import { loadEdits, applyEdits, normalizePoint, saveEdits } from '../src/modbus/pointstore.js';

const BASELINE = JSON.parse(readFileSync(new URL('../baseline.json', import.meta.url), 'utf8')).state;

/* ============ 0. 自检全程不碰现场配置：把配置文件重定向到临时副本 ============
   第 9 节会真发一次 PUT /api/v1/config（测"端口落盘"），它最终走 saveUserConfig 写 USER_FILE。
   原先靠"读原文存内存 → finally 写回"兜着，可 Ctrl+C / 崩溃 / 强杀下 finally 根本不会执行 ——
   现场 server/config.json 就停在"被 PUT 写过"的状态（W6 事故：transport 块被抹掉 → 静默退回 sim，
   界面看着一切正常）。finally 既然不可靠，就把整段进程都搬到临时副本上跑：
   现场文件从启动到结束都不会被打开写入，任何退出路径（含 SIGKILL / taskkill）都不留痕迹。
   副本先按现场原文复制一份，自检测的还是同一份配置内容（行为与以前一致）。 */
const REAL_USER_FILE = USER_FILE;
let cfgTmpDir;
try {
  mkdirSync(tmpdir(), { recursive: true });
  cfgTmpDir = mkdtempSync(path.join(tmpdir(), 'hvac-cfg-selftest-'));
} catch (e) {
  /* 建不出临时目录就**不跑**：宁可自检失败，也不能退回"写现场文件"那条路 */
  console.error('[自检] 建不出临时配置目录（' + tmpdir() + '）：' + e.message);
  console.error('       自检要写配置副本，无法重定向时拒绝运行（否则会写坏现场 server/config.json）。');
  process.exit(2);
}
if (existsSync(REAL_USER_FILE)) copyFileSync(REAL_USER_FILE, path.join(cfgTmpDir, 'config.json'));
setUserFile(path.join(cfgTmpDir, 'config.json'));
process.on('exit', () => { try { rmSync(cfgTmpDir, { recursive: true, force: true }); } catch (e) { /* 删不掉就留在临时目录里 */ } });
console.log('[自检] 配置写盘已重定向到临时副本：' + USER_FILE);
console.log('       现场 ' + REAL_USER_FILE + ' 全程只读，自检不会改动它。\n');

let pass = 0, fail = 0;
const out = [];

function check(name, cond, detail) {
  if (cond) { pass++; out.push('  \x1b[32m✓\x1b[0m ' + name); }
  else { fail++; out.push('  \x1b[31m✗\x1b[0m ' + name + (detail ? '  —— ' + detail : '')); }
}
function eq(name, actual, expect) {
  const a = JSON.stringify(actual), e = JSON.stringify(expect);
  check(name + ' = ' + e, a === e, '实际 ' + a);
}
function section(t) { out.push('\n\x1b[36m' + t + '\x1b[0m'); }

const hex = (b) => Buffer.from(b).toString('hex').replace(/(..)/g, '$1 ').trim();
const fromHex = (s) => Buffer.from(s.replace(/\s+/g, ''), 'hex');
const silentLog = { error() {}, warn() {}, info() {}, debug() {} };

/** 重算帧尾 CRC（用来造"地址不对"的帧） */
function reCrc(b) {
  const c = crc16(b.subarray(0, b.length - 2));
  b[b.length - 2] = c & 0xff;
  b[b.length - 1] = (c >>> 8) & 0xff;
  return b;
}

/* ============ 1. CRC-16/MODBUS（对照协议文档里的实测帧） ============ */
section('1. CRC-16/MODBUS —— 逐条核对文档给出的真实帧');
{
  const cases = [
    ['01 42 80 11', '读节点表'],
    ['01 43 41 D1', '读叶子表'],
    ['01 41 01 00 00 5C 3C', '读全部叶子数据'],
    ['01 41 01 0A 00 5A 9C', '从 S#1 起 10 片'],
    ['01 41 03 01 00 FC 6C', '单片（S#3）'],
    ['01 41 01 64 00 76 FC', '一次 100 片'],
    ['01 41 65 64 00 37 23', 'S#101~200'],
    ['01 41 C9 37 00 CB F2', 'S#201~255'],
    ['01 41 01 00 12 DC 31', '只要节点 0x12 的'],
    ['01 C2 02 F0 A1', '异常应答：节点表地址非法'],
    ['01 C1 03 31 91', '异常应答：数量超限']
  ];
  cases.forEach(([h, desc]) => check('CRC 校验通过：' + desc, verifyCrc(fromHex(h)), hex(fromHex(h))));

  eq('reqNodeTable 与文档逐字节一致', hex(reqNodeTable(1)), '01 42 80 11');
  eq('reqLeafTable 与文档逐字节一致', hex(reqLeafTable(1)), '01 43 41 d1');
  eq('reqLeafData(全部) 与文档逐字节一致', hex(reqLeafData(1, 1, 0, 0)), '01 41 01 00 00 5c 3c');
  eq('reqLeafData(S#1,10 片)', hex(reqLeafData(1, 1, 10, 0)), '01 41 01 0a 00 5a 9c');
  eq('reqLeafData(单片 S#3)', hex(reqLeafData(1, 3, 1, 0)), '01 41 03 01 00 fc 6c');
  eq('reqLeafData(100 片)', hex(reqLeafData(1, 1, 100, 0)), '01 41 01 64 00 76 fc');
  eq('reqLeafData(节点 0x12, 全部)', hex(reqLeafData(1, 1, 0, 0x12)), '01 41 01 00 12 dc 31');

  const bad = Buffer.from(reqLeafData(1, 1, 0, 0));
  bad[3] ^= 0xff;
  check('篡改一字节后 CRC 校验失败', !verifyCrc(bad));
}

/* ============ 2. 解帧：文档 §4.4 那包真实回包 ============ */
section('2. 解帧 —— 文档 §4.4 的 75 字节 / 7 片回包');
{
  const resp = fromHex([
    '01 41 07',
    '01 11 00 01 D3 01 2A 02 24 52',
    '02 12 00 02 2A 01 2A 02 2D 74',
    '03 15 00 01 E0 01 2B 02 1A 54',
    '04 18 00 01 C3 01 2B 02 0E 54',
    '05 12 00 02 11 01 2B 02 2B 78',
    '06 12 00 01 F9 01 2B 02 2A 6D',
    '07 13 00 02 32 01 2B 02 2D 53',
    'CE AB'
  ].join(' '));

  eq('回包长度 = 3 + N×10 + 2 = 75', resp.length, 75);
  check('回包 CRC 校验通过（文档给的 CE AB 是对的）', verifyCrc(resp));

  const { count, records } = parseLeafData(resp);
  eq('片数 N', count, 7);
  eq('记录条数', records.length, 7);
  eq('S#1 节点号', records[0].node, 0x11);
  eq('S#1 CO₂（0x01D3）', records[0].co2, 467);
  eq('S#1 温度（0x012A ÷ 10）', records[0].temp, 29.8);
  eq('S#1 湿度（0x0224 ÷ 10）', records[0].humidity, 54.8);
  eq('S#1 心跳', records[0].hb, 82);
  eq('S#1 电量（真机当前恒 0）', records[0].battery, 0);
  eq('S#7 CO₂（0x0232）', records[6].co2, 562);
  eq('S#7 节点号', records[6].node, 0x13);

  /* 无效值哨兵 */
  const p = parseLeafData(respLeafData(1, [
    { sid: 1, node: 0x11, battery: 0, co2: null, temp: null, humidity: null, hb: 1 }
  ]));
  eq('无效 CO₂ → null', p.records[0].co2, null);
  eq('无效温度 0x8000 → null', p.records[0].temp, null);
  eq('无效湿度 → null', p.records[0].humidity, null);
  eq('0xFFFF 是 −0.1℃（真值），不能被当无效',
    parseLeafData(respLeafData(1, [{ sid: 9, node: 1, battery: 0, co2: 500, temp: -0.1, humidity: 50, hb: 1 }])).records[0].temp, -0.1);

  let threw = false;
  try { parseLeafData(resp.subarray(0, 60)); } catch (e) { threw = true; }
  check('帧长与片数对不上时抛错（不静默出脏数据）', threw);
}

/* ============ 3. 节点表 / 叶子表 ============ */
section('3. 节点表 0x42 / 叶子表 0x43');
{
  const nf = respNodeTable(1, [17, 18, 19, 21, 24]);
  eq('节点表帧长 69', nf.length, 69);
  eq('解析出在册节点 0x11 0x12 0x13 0x15 0x18', parseNodeTable(nf).nodes, [17, 18, 19, 21, 24]);

  const lf = respLeafTable(1, new Map([[1, 0x11], [2, 0x12], [5, 0x12], [7, 0x13]]));
  eq('叶子表帧长 260', lf.length, 260);
  const lt = parseLeafTable(lf);
  eq('在册叶子 4 片', lt.map.size, 4);
  eq('S#5 归节点 0x12', lt.map.get(5), 0x12);
  check('S#3 不在册', !lt.map.has(3));
}

/* ============ 4. 成帧器 takeFrame ============ */
section('4. takeFrame —— 半双工常见脏数据场景');
{
  const frame = respNodeTable(1, [17, 18, 19, 21, 24]);
  check('正常帧能切出', !!takeFrame(frame, 1, 0x42));

  const withGarbage = Buffer.concat([fromHex('FF 00 7E'), frame]);
  const r1 = takeFrame(withGarbage, 1, 0x42);
  check('前面有垃圾字节也能定位到帧', !!r1 && r1.frame.length === 69);
  eq('  并正确跳过垃圾前缀', r1 ? r1.len : -1, withGarbage.length);

  check('没收全时返回 null', takeFrame(frame.subarray(0, 40), 1, 0x42) === null);
  check('地址不是我的帧不收', takeFrame(reCrc(cloneWith(frame, 0, 0x02)), 1, 0x42) === null);

  const d = respLeafData(1, [{ sid: 1, node: 0x11, battery: 0, co2: 500, temp: 25.0, humidity: 50.0, hb: 7 }]);
  check('0x41 变长帧按片数切出（15 字节）', takeFrame(d, 1, 0x41).frame.length === 15);
  check('0x42 定长 69 / 0x43 定长 260', FIXED_RESP_LEN[0x42] === 69 && FIXED_RESP_LEN[0x43] === 260);

  /* 异常应答：5 字节 */
  const exc = Buffer.from([0x01, 0xC1, 0x03, 0x31, 0x91]);
  const re = takeFrame(exc, 1, 0x41);
  check('异常应答能被识别', !!re && re.exception === true);
  eq('  异常码 0x03', re ? re.code : -1, 0x03);

  function cloneWith(b, i, v) { const c = Buffer.from(b); c[i] = v; return c; }
}

/* ============ 5. 采集链路（RTU 主站 ↔ 模拟从站） ============ */
section('5. 采集链路 —— RTU 主站 × 内置模拟从站');
const cfg = loadConfig();
/* 自检测的是代码，不是现场那份 config.json：
   现场改了房间名 / 叶子数之类不该让自检变红，所以先把映射段按出厂默认铺一遍。 */
Object.assign(cfg.mapping, JSON.parse(JSON.stringify(normalize({}, []).mapping)));
cfg.transport.mode = 'sim';
cfg.simulate.leafCount = 8;
cfg.leaves.count = 8;
cfg.poll.intervalMs = 200;
cfg.log.toFile = false;

const store = new LeafStore(cfg, silentLog);
const collector = new Collector({ cfg, log: silentLog, store });

try {
  await collector.ensureTransport();
  check('模拟从站已建链', collector.transport.isOpen);

  await collector.refreshTopology(true);
  eq('节点号（0x11 0x12 0x15 0x18）', store.nodes, [17, 18, 21, 24]);
  eq('在册叶子 8 片', store.catalog.size, 8);

  const recs = await collector.readAllLeafData();
  eq('一次拿回 8 片', recs.length, 8);
  eq('S# 升序', recs.map(r => r.sid), [1, 2, 3, 4, 5, 6, 7, 8]);
  check('温度在区间内', recs.every(r => r.temp == null || (r.temp > -20 && r.temp < 60)));
  check('湿度在区间内', recs.every(r => r.humidity == null || (r.humidity >= 0 && r.humidity <= 100)));
  check('CO₂ 在区间内', recs.every(r => r.co2 == null || (r.co2 >= 0 && r.co2 < 60000)));
  check('电量是 0~100 的整数', recs.every(r => Number.isInteger(r.battery) && r.battery >= 0 && r.battery <= 100));
  check('心跳字段存在', recs.every(r => Number.isInteger(r.hb)));

  store.ingest(recs);
  const slots = store.slots();
  eq('槽位数 = 叶子数', slots.length, 8);
  eq('槽位 1 = S#1', slots[0].sid, 1);
  eq('槽位 8 = S#8', slots[7].sid, 8);
  check('槽位全部有数据', slots.every(s => !s.empty));

  const before = store.live.get(1).hb;
  const t0 = store.live.get(1).temp;
  await new Promise(r => setTimeout(r, 3300));
  await collector.cycle();
  check('心跳在推进（数据确实在更新）', store.live.get(1).hb !== before || store.live.get(1).temp !== t0);

  /* 掉线保护：onStale=hold 时保留上次值，不清零 */
  const cfgHold = Object.assign({}, cfg, { leaves: Object.assign({}, cfg.leaves, { staleMs: 50, onStale: 'hold' }) });
  const sHold = new LeafStore(cfgHold, silentLog);
  sHold.ingest([{ sid: 1, node: 17, battery: 9, co2: 500, temp: 26.6, humidity: 55, hb: 1 }]);
  sHold.setTopology({ nodes: [17], map: new Map([[1, 17]]) });
  await new Promise(r => setTimeout(r, 120));
  eq('stale + hold：保留上次温度', sHold.slots()[0].temp, 26.6);
  check('  并标记为 stale', sHold.slots()[0].stale === true);

  const cfgNull = Object.assign({}, cfgHold, { leaves: Object.assign({}, cfgHold.leaves, { onStale: 'null' }) });
  const sNull = new LeafStore(cfgNull, silentLog);
  sNull.ingest([{ sid: 1, node: 17, battery: 9, co2: 500, temp: 26.6, humidity: 55, hb: 1 }]);
  sNull.setTopology({ nodes: [17], map: new Map([[1, 17]]) });
  await new Promise(r => setTimeout(r, 120));
  eq('stale + null：温度置空（前端显示 --）', sNull.slots()[0].temp, null);
} catch (e) {
  check('采集链路跑通', false, e.message);
}
await collector.stop();

/* ============ 5b. TCP 透传传输层（RTU over TCP） ============ */
section('5b. TCP 透传 —— 串口服务器模式：半包重组 + 端到端采集');
{
  /* 假网关：把收到的字节都当成 0x42 请求，回一个节点表响应。
     故意把响应拆成两半、隔 5ms 发 —— 模拟 TCP 半包，验证 RtuMaster 的流式收帧能拼回来。
     第二字节是 'T'(0x54) 视为 AT 指令，回 ASCII "OK"（同样拆两半）—— 验证 raw 透传不挑传输层。 */
  const { createTransport } = await import('../src/serial/transport.js');
  const server = net.createServer(sock => {
    sock.on('data', chunk => {
      if (chunk.length > 1 && chunk[1] === 0x54) {          // 'T'：AT 指令
        const ok = Buffer.from('OK\r\n', 'ascii');
        sock.write(ok.subarray(0, 2));
        setTimeout(() => { try { sock.write(ok.subarray(2)); } catch (e) { /* 对端可能已断 */ } }, 5);
        return;
      }
      const resp = respNodeTable(1, new Set([0x11, 0x12]));
      sock.write(resp.subarray(0, 30));
      setTimeout(() => { try { sock.write(resp.subarray(30)); } catch (e) { /* 对端可能已断 */ } }, 5);
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const gwPort = server.address().port;

  try {
    const cfgT = JSON.parse(JSON.stringify(cfg));
    cfgT.transport = { mode: 'tcp', tcp: { host: '127.0.0.1', port: gwPort } };
    cfgT.serial = { ...cfg.serial, slaveId: 1 };

    const t = await createTransport(cfgT, silentLog);
    check('transport 工厂按 mode=tcp 建链', t.kind === 'tcp');
    await t.open();
    check('TCP 已连上网关', t.isOpen);

    const master = new RtuMaster(t, { slaveId: 1, timeoutMs: 1500, retry: 1, frameGapMs: 10 });
    const frame = await master.ask(0x42, reqNodeTable(1));
    const { nodes } = parseNodeTable(frame);
    eq('TCP 半包重组后节点表完整', nodes, [0x11, 0x12]);
    eq('describe 报告网关地址', t.describe(), { kind: 'tcp', host: '127.0.0.1', port: gwPort, slaveId: 1 });

    /* AT 指令 over TCP：raw 透传（不解析帧、不校验 CRC、不重试），收到什么原样返回什么 */
    const at = await master.ask(0x54, Buffer.from('AT+VER?\r\n', 'ascii'), 1500, { raw: true });
    eq('TCP 透传下发 AT 指令收到回显', at.toString('ascii'), 'OK\r\n');

    await t.close();
    check('TCP 关闭后 isOpen=false', !t.isOpen);
  } finally {
    server.close();
  }
}

/* ============ 6. 叶子排序规则 ============ */
section('6. 叶子排序规则 —— 固定为「按 S# 升序」');
{
  const mk = (sort) => {
    const s = new LeafStore(Object.assign({}, cfg, { leaves: Object.assign({}, cfg.leaves, { sort }) }), silentLog);
    s.setTopology({ nodes: [17, 18], map: new Map([[5, 17], [1, 18], [3, 17], [2, 18]]) });
    s.ingest([5, 1, 3, 2].map(sid => ({ sid, node: 17, battery: 1, co2: 1, temp: 1, humidity: 1, hb: 1 })));
    return s;
  };
  eq('sort=sid → 1,2,3,5', mk('sid').orderedSids(), [1, 2, 3, 5]);
  eq('  槽位 1 = S#1', mk('sid').slots()[0].sid, 1);
  eq('  槽位 4 = S#5', mk('sid').slots()[3].sid, 5);
  eq('sort=node-then-sid → 3,5,1,2', mk('node-then-sid').orderedSids(), [3, 5, 1, 2]);
}

/* ============ 7. 状态映射 ============ */
section('7. 状态映射 —— 第 i 片叶子 → 第 i 个风口 / 第 i 个房间');
{
  const ports = portSlots(cfg);
  eq('风口数 = 4 风柜 × 2', ports.length, 8);
  eq('风口 1 = 风柜1# 进风口 K/B1', [ports[0].cabId, ports[0].fanId, ports[0].which], ['AHU-B1', 'K/B1', 'inlet']);
  eq('风口 2 = 风柜1# 出风口 H/B1', [ports[1].cabId, ports[1].fanId, ports[1].which], ['AHU-B1', 'H/B1', 'outlet']);
  eq('风口 5 = 风柜3# 进风口 K/B3（= 点位表 5:K/B3）', [ports[4].cabId, ports[4].fanId], ['AHU-B3', 'K/B3']);
  eq('风口 6 = 风柜3# 出风口 H/B3（= 点位表 6:H/B3）', [ports[5].cabId, ports[5].fanId], ['AHU-B3', 'H/B3']);
  eq('风口 7 = 风柜4# 进风口 K/A（= 点位表 7:K/A）', [ports[6].cabId, ports[6].fanId], ['AHU-A', 'K/A']);
  eq('风口 8 = 风柜4# 出风口 H/A（= 点位表 8:H/A）', [ports[7].cabId, ports[7].fanId], ['AHU-A', 'H/A']);
  /* 老编号兼容：现场留着 K/A1 之类的旧配置时，端口名要自动改写成点位表原文 */
  {
    const oldCfg = {
      mapping: {
        cabinets: [
          { id: 'AHU-A1', ports: [{ fan: 'K/A1', which: 'inlet' }, { fan: 'H/A1', which: 'outlet' }] },
          { id: 'AHU-A2', ports: [{ fan: 'K/A2', which: 'inlet' }, { fan: 'H/A2', which: 'outlet' }] }
        ],
        zones: []
      }
    };
    const op = portSlots(oldCfg);
    eq('老配置 AHU-A1/K/A1 自动改写成 AHU-B3/K/B3', [op[0].cabId, op[0].fanId], ['AHU-B3', 'K/B3']);
    eq('老配置 AHU-A2/H/A2 自动改写成 AHU-A/H/A', [op[3].cabId, op[3].fanId], ['AHU-A', 'H/A']);
  }

  const sb = new StateBuilder({ cfg, log: silentLog, baselineState: BASELINE });
  const fake = [];
  for (let i = 0; i < 8; i++) {
    fake.push({
      index: i, sid: i + 1, node: 17, battery: 80 + i, co2: 400 + i,
      temp: 20 + i, humidity: 40 + i, hb: i, stale: false, empty: false, ts: Date.now(), tsIso: ''
    });
  }
  const patch = sb.buildPatch(fake);

  eq('推送 8 台风机的温度', patch.fans.length, 8);
  const k1 = patch.fans.find(f => f.id === 'K/B1');
  eq('进风口填 returnTemp（前端显示「回风」）', k1.returnTemp, 20);
  eq('  进风口记录 = id + 两个温度位 + 电气量三件',
    Object.keys(k1).sort().join(','), 'current,freq,id,powerNow,returnTemp,supplyTemp');
  eq('  进风口电气量全 null', [k1.powerNow, k1.freq, k1.current], [null, null, null]);
  eq('  进风口的 supplyTemp（对面风口那个字段）也是 null，不留演示值', k1.supplyTemp, null);
  const h1 = patch.fans.find(f => f.id === 'H/B1');
  eq('出风口填 supplyTemp（前端显示「送风」）', h1.supplyTemp, 21);
  eq('  出风口记录 = id + 两个温度位 + 电气量三件',
    Object.keys(h1).sort().join(','), 'current,freq,id,powerNow,returnTemp,supplyTemp');
  eq('  出风口的 returnTemp（对面风口那个字段）也是 null，不留演示值', h1.returnTemp, null);
  check('风口不带湿度 / CO₂ / 电量（本轮只显示温度）',
    patch.fans.every(f => !('humidity' in f) && !('co2' in f) && !('battery' in f)));

  /* ★ PLC 电气量 → 电机功率：给 sb 注入假采集器（带 values Map），
     验证按「点位表设备名」把 cabN.powerNow/freq/current 映射到对应电机。
     同时注入布尔量反馈（运行/故障），验证 runStateOf → fans[].state 的三态映射。 */
  sb.modbus = {
    values: new Map([
      ['cab1.powerNow', { value: 11.32, ok: true }],
      ['cab1.freq', { value: 42.6, ok: true }],
      ['cab1.current', { value: 20.2, ok: true }],
      ['cab1.runVfd', { value: 1, ok: true }],
      ['cab1.runMains', { value: 0, ok: true }],
      ['cab1.faultMains', { value: 0, ok: true }],
      ['cab1.faultVfd', { value: 0, ok: true }],
      ['cab5.powerNow', { value: 13.62, ok: true }],   /* K/B3 = 点位表 5:K/B3 */
      ['cab5.runMains', { value: 0, ok: true }],
      ['cab5.runVfd', { value: 0, ok: true }],
      ['cab5.faultMains', { value: 0, ok: true }],
      ['cab5.faultVfd', { value: 1, ok: true }],       /* 变频故障 → fault */
      ['cab8.powerNow', { value: 5.8, ok: true }],     /* H/A  = 点位表 8:H/A */
      ['cab8.runMains', { value: 0, ok: true }],
      ['cab8.runVfd', { value: 0, ok: true }],
      ['cab8.faultMains', { value: 0, ok: true }],
      ['cab8.faultVfd', { value: 0, ok: true }],
      ['cab3.powerNow', { value: 10.84, ok: false }],  /* 本轮读失败 → 按没读到处理 */
      /* cab3 只给功率不给布尔反馈 → K/B2 状态不判（反馈不齐不猜） */
    ]),
  };
  const pPatch = sb.buildPatch(fake);
  const pk1 = pPatch.fans.find(f => f.id === 'K/B1');
  eq('PLC 接通：K/B1 功率取 cab1.powerNow', pk1.powerNow, 11.32);
  eq('  K/B1 频率取 cab1.freq', pk1.freq, 42.6);
  eq('  K/B1 电流取 cab1.current', pk1.current, 20.2);
  eq('  电机 K/B3 功率取 cab5（按点位表设备名绑定）',
    pPatch.fans.find(f => f.id === 'K/B3').powerNow, 13.62);
  eq('  电机 H/A 功率取 cab8（按点位表设备名绑定）',
    pPatch.fans.find(f => f.id === 'H/A').powerNow, 5.8);
  eq('  PLC 点位 ok=false（读失败）→ 功率仍是 null',
    pPatch.fans.find(f => f.id === 'K/B2').powerNow, null);
  eq('  PLC 没读到的那台（H/B2）→ 功率仍是 null，不串台',
    pPatch.fans.find(f => f.id === 'H/B2').powerNow, null);

  /* 运行/故障反馈 → fans[].state（绿=运行 / 红=故障 / 灰=停机） */
  eq('  状态接入：K/B1 变频运行反馈=1 → run（绿光晕）', pk1.state, 'run');
  eq('  状态接入：K/B3 变频故障反馈=1 → fault（红光晕）',
    pPatch.fans.find(f => f.id === 'K/B3').state, 'fault');
  eq('  状态接入：H/A 四个反馈全 0 → off（无光晕）',
    pPatch.fans.find(f => f.id === 'H/A').state, 'off');
  check('  sim 演示模式：布尔反馈不齐（K/B2）不下发状态，保留基线演示值',
    !('state' in pPatch.fans.find(f => f.id === 'K/B2')));

  /* ★ 真实模式（serial / tcp）：读不到反馈 → 'unknown'，不再拿基线演示值当"运行"。
     这是本次改动的核心：以前 8 台电机不管有没有 PLC 都在大屏上绿光长亮。 */
  const mode0 = cfg.transport.mode;
  cfg.transport.mode = 'serial';
  const realPatch = sb.buildPatch(fake);
  eq('  真实模式：K/B2 反馈不齐 → unknown（不是基线的 run）',
    realPatch.fans.find(f => f.id === 'K/B2').state, 'unknown');
  eq('  真实模式：PLC 没绑定的 H/B1 → unknown',
    realPatch.fans.find(f => f.id === 'H/B1').state, 'unknown');
  eq('  真实模式：8 台里只有 3 台拿到可信反馈（K/B1 run、K/B3 fault、H/A off）',
    realPatch.fans.filter(f => f.state && f.state !== 'unknown').map(f => f.id).sort().join(','),
    'H/A,K/B1,K/B3');
  eq('  真实模式：其余 5 台全是 unknown，不再有 run/alarm 顶替',
    realPatch.fans.filter(f => f.state === 'unknown').length, 5);
  check('  真实模式：patch 里每台电机都带 state（不再让前端留旧值）',
    realPatch.fans.every(f => typeof f.state === 'string'));

  sb.modbus = null;
  const realNoPlc = sb.buildPatch(fake);
  eq('  真实模式 + PLC 未接：8 台全 unknown（一个绿光都不许有）',
    [...new Set(realNoPlc.fans.map(f => f.state))], ['unknown']);
  sb.modbus = {
    values: new Map([
      ['cab1.powerNow', { value: 11.32, ok: true }],
      ['cab1.freq', { value: 42.6, ok: true }],
      ['cab1.current', { value: 20.2, ok: true }],
      ['cab1.runVfd', { value: 1, ok: true }],
      ['cab1.runMains', { value: 0, ok: true }],
      ['cab1.faultMains', { value: 0, ok: true }],
      ['cab1.faultVfd', { value: 0, ok: true }],
      ['cab5.powerNow', { value: 13.62, ok: true }],
      ['cab5.runMains', { value: 0, ok: true }],
      ['cab5.runVfd', { value: 0, ok: true }],
      ['cab5.faultMains', { value: 0, ok: true }],
      ['cab5.faultVfd', { value: 1, ok: true }],
      ['cab8.powerNow', { value: 5.8, ok: true }],
      ['cab8.runMains', { value: 0, ok: true }],
      ['cab8.runVfd', { value: 0, ok: true }],
      ['cab8.faultMains', { value: 0, ok: true }],
      ['cab8.faultVfd', { value: 0, ok: true }],
      ['cab3.powerNow', { value: 10.84, ok: false }],
    ]),
  };
  /* 全量状态（GET /api/v1/state）也必须贯彻，不能只有增量 patch 改了 */
  const realFull = sb.buildFull(fake);
  eq('  真实模式全量：H/B2 state = unknown（不是基线的 run）',
    realFull.fans.find(f => f.id === 'H/B2').state, 'unknown');
  eq('  真实模式全量：K/B1 仍是真实 run',
    realFull.fans.find(f => f.id === 'K/B1').state, 'run');

  /* ★ 风柜状态 = 名下两台电机的派生结论（大屏风柜卡右上角「运行 / 预警」标签就照它）。
     以前这个字段后端从来没写过，永远是基线里的 3×run + AHU-B3 warn。 */
  const cabMapBefore = sb.modbus;
  const boolPair = (dev, runM, runV, fltM, fltV) => ([
    [`cab${dev}.runMains`, { value: runM, ok: true }],
    [`cab${dev}.runVfd`, { value: runV, ok: true }],
    [`cab${dev}.faultMains`, { value: fltM, ok: true }],
    [`cab${dev}.faultVfd`, { value: fltV, ok: true }],
  ]);
  sb.modbus = {
    values: new Map([
      ...boolPair(1, 1, 0, 0, 0), ...boolPair(2, 0, 1, 0, 0),  /* AHU-B1：两台都运行 */
      ...boolPair(3, 1, 0, 0, 0), ...boolPair(4, 0, 0, 0, 0),  /* AHU-B2：一开一停 */
      ...boolPair(5, 0, 0, 1, 0), ...boolPair(6, 0, 1, 0, 0),  /* AHU-B3：一台故障 */
      /* AHU-A（cab7/cab8）一个布尔点都不给 → 反馈读不到 */
    ]),
  };
  const cabP = sb.buildPatch(fake);
  eq('  风柜状态：AHU-B1 两台都运行 → run（绿）',
    cabP.cabinets.find(c => c.id === 'AHU-B1').state, 'run');
  eq('  风柜状态：AHU-B2 一开一停 → warn（黄，部分运行）',
    cabP.cabinets.find(c => c.id === 'AHU-B2').state, 'warn');
  eq('  风柜状态：AHU-B3 一台故障 → fault（红，优先于运行）',
    cabP.cabinets.find(c => c.id === 'AHU-B3').state, 'fault');
  eq('  风柜状态：AHU-A 反馈读不到 → unknown（灰，不猜）',
    cabP.cabinets.find(c => c.id === 'AHU-A').state, 'unknown');
  check('  风柜状态：4 台都带 state（不再让前端留基线演示值）',
    cabP.cabinets.every(c => typeof c.state === 'string'));

  sb.modbus = null;
  const cabNoPlc = sb.buildPatch(fake);
  eq('  风柜状态：PLC 未接 → 4 台全 unknown（一个绿灯都不许有）',
    [...new Set(cabNoPlc.cabinets.map(c => c.state))], ['unknown']);
  sb.modbus = cabMapBefore;

  cfg.transport.mode = mode0;
  const simCab = sb.buildPatch(fake);
  check('  sim 演示模式：风柜 patch 不带 state（保留基线演示值）',
    simCab.cabinets.every(c => !('state' in c)));

  /* 485 全空 + PLC 有值：温度 null、功率真实值，两条链路互不影响 */
  const noLeaf = fake.map(f => ({ ...f, empty: true, temp: null, humidity: null, co2: null }));
  const mixed = sb.buildPatch(noLeaf);
  const mk1 = mixed.fans.find(f => f.id === 'K/B1');
  eq('  485 全空但 PLC 有值：K/B1 温度 null、功率真实',
    [mk1.returnTemp, mk1.powerNow], [null, 11.32]);
  eq('  485 全空时 8 台电机一条不少', mixed.fans.length, 8);
  eq('  485 全空时房间温湿度/CO₂ 全 null',
    [mixed.zones.length, ...new Set(mixed.zones.flatMap(z => [z.temp, z.humidity, z.co2]))], [8, null]);
  check('  485 全空时房间 fault=1（传感器故障）', mixed.zones.every(z => z.fault === 1));
  check('  485 全空时风柜进出风温湿度 null',
    mixed.cabinets.every(c => c.inTemp === null && c.inHum === null && c.outTemp === null && c.outHum === null));

  /* 全量状态里也必须贯彻：演示值不能被留下来 */
  const mixedFull = sb.buildFull(noLeaf);
  check('  全量：485 全空时房间 8 行 temp 全 null', mixedFull.zones.length === 8 && mixedFull.zones.every(z => z.temp === null));
  eq('  全量：PLC 有值时 K/B1 功率是真实值', mixedFull.fans.find(f => f.id === 'K/B1').powerNow, 11.32);
  eq('  全量：PLC 没读到的 H/B2 功率为 null（不是演示值 6.2）',
    mixedFull.fans.find(f => f.id === 'H/B2').powerNow, null);

  /* PLC 也没接（拿掉假采集器）→ 功率回到 null，而不是留上一次的值 */
  sb.modbus = null;
  const noneFull = sb.buildFull(noLeaf);
  eq('  PLC 未接：8 台电机功率全 null',
    [...new Set(noneFull.fans.map(f => f.powerNow))], [null]);
  eq('  PLC 未接：8 台电机频率/电流全 null',
    [...new Set(noneFull.fans.flatMap(f => [f.freq, f.current]))], [null]);

  /* 两路都接上 → 温度 + 功率都是真实值 */
  sb.modbus = {
    values: new Map([
      ['cab1.powerNow', { value: 11.32, ok: true }],
      ['cab1.freq', { value: 42.6, ok: true }],
      ['cab1.current', { value: 20.2, ok: true }],
    ]),
  };
  const bothFull = sb.buildFull(fake);
  eq('  两路都接上：K/B1 温度 20 / 功率 11.32',
    [bothFull.fans.find(f => f.id === 'K/B1').returnTemp,
      bothFull.fans.find(f => f.id === 'K/B1').powerNow], [20, 11.32]);
  eq('  两路都接上：房间 1 温度 20', bothFull.zones[0].temp, 20);
  sb.modbus = null;

  eq('推送 8 个房间', patch.zones.length, 8);
  eq('房间 1 = 站厅公共区，温度取自第 1 片叶子', [patch.zones[0].name, patch.zones[0].temp], ['站厅公共区', 20]);
  eq('房间 1 湿度', patch.zones[0].humidity, 40);
  eq('房间 1 CO₂', patch.zones[0].co2, 400);
  eq('房间 1 故障位', patch.zones[0].fault, 0);

  const full = sb.buildFull(fake);
  check('全量状态：cabinets 非空（hydrate 的硬要求）', Array.isArray(full.cabinets) && full.cabinets.length === 4);
  check('  每个风柜的进/出风口电机都在 fans 里', full.cabinets.every(c =>
    full.fans.some(f => f.id === c.inlet) && full.fans.some(f => f.id === c.outlet)));
  check('  前端需要的键一个不缺',
    ['settings', 'zones', 'fans', 'cabinets', 'energy', 'layout', 'layoutAuto', 'alarms',
      'users', 'thRooms', 'dashHidden', 'cabHidden', 'dampers', 'learn'].every(k => k in full));
  check('  energy.monthlyUse / lastYearMonthly 长度都是 12',
    full.energy.monthlyUse.length === 12 && full.energy.lastYearMonthly.length === 12);

  sb.resetDiff();
  check('数据有变化时推一次', !!sb.buildDiff(fake));
  check('数据没变时不重复推', sb.buildDiff(fake) === null);
  check('温度一变就推', !!sb.buildDiff(fake.map((f, i) => (i === 0 ? { ...f, temp: 99.9 } : f))));
}

/* ============ 8. WebSocket 编解码 ============ */
section('8. WebSocket（RFC 6455 编解码）');
{
  const payload = JSON.stringify({ type: 'snapshot', data: { fans: [{ id: 'K/B1', returnTemp: 26.2 }] } });
  check('文本帧原样解回', decode(encode(payload)).payload.toString() === payload);
  check('126 长度档（300 字节）', decode(encode('x'.repeat(300))).payload.toString() === 'x'.repeat(300));
  check('127 长度档（70000 字节）', decode(encode('y'.repeat(70000))).payload.toString() === 'y'.repeat(70000));

  /* 客户端帧必须带掩码：手工造一个，验证解掩码正确 */
  const secret = Buffer.from('hello-ws');
  const mask = Buffer.from([1, 2, 3, 4]);
  const masked = Buffer.from(secret);
  for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i & 3];
  const clientFrame = Buffer.concat([Buffer.from([0x81, 0x80 | secret.length]), mask, masked]);
  check('客户端掩码帧解掩码正确', decode(clientFrame).payload.toString() === 'hello-ws');

  const sock = new EventEmitter();
  sock.setNoDelay = () => {};
  sock.write = () => true;
  sock.end = () => {};
  sock.writable = true;
  const client = new WsClient(sock, { socket: {} });
  let got = '';
  client.on('message', t => { got = t; });
  client._onData(Buffer.concat([Buffer.from([0x01, 0x02]), Buffer.from('ab')]));
  client._onData(Buffer.concat([Buffer.from([0x80, 0x02]), Buffer.from('cd')]));
  eq('分片帧能重组', got, 'abcd');
}

/* ============ 9. HTTP 接口 + WS 端到端 ============ */
section('9. HTTP 接口 + WebSocket 端到端');
{
  const c2 = loadConfig();
  c2.transport.mode = 'sim';
  c2.simulate.leafCount = 8;
  c2.leaves.count = 8;
  c2.push.intervalMs = 200;
  c2.server.port = 0;
  /* ★ 现场配置里如果写了 server.host（绑到某个局域网 IP），自测的 HTTP 请求
     打 127.0.0.1 会被拒（ECONNREFUSED）—— 与当年 port 被夹到 1 是同一类坑：
     自测测的是代码，不是现场那份监听配置，必须重置。 */
  c2.server.host = '127.0.0.1';
  c2.log.toFile = false;

  const st2 = new LeafStore(c2, silentLog);
  const col2 = new Collector({ cfg: c2, log: silentLog, store: st2 });
  /* 风柜改动层指向临时文件：这一节要测增删，绝不能写现场的 data/cabinets.json */
  const cabTmp = path.join(tmpdir(), 'hvac-cabs-selftest-' + Date.now() + '.json');
  const cabStore2 = new CabinetStore({ cfg: c2, log: silentLog, leafCount: 8, plcCount: 8, file: cabTmp });
  const sb2 = new StateBuilder({ cfg: c2, log: silentLog, baselineState: BASELINE, cabinetStore: cabStore2 });

  /* 和 index.js 一样把「点位表改动层」挂上：POST 点位时由 applyPoints 重建
     cfg.modbus.points。不挂的话测试走的是降级分支，测不出真实的写回行为。 */
  const pointEdits2 = loadEdits();
  const applyPoints2 = (edits) => {
    const applied = applyEdits(POINTS, edits || pointEdits2, { addrBase: c2.modbus.addrBase });
    c2.modbus.points = applied.points;
    c2.modbus.pointStats = applied.stats;
    return applied;
  };

  const web = createWebServer({
    cfg: c2, log: silentLog, store: st2, collector: col2, state: sb2, baselineState: BASELINE,
    getSlots: () => st2.slots(), applyConfig() {},
    modbus: null, pointEdits: pointEdits2, applyPoints: applyPoints2, cabinetStore: cabStore2,
    pointMeta: { CONTROL_LOGIC, AMBIGUOUS, TYPOS, KNOWN_GAPS, RESERVED_WINDOWS },
    energy: new EnergyMeter({ modbus: null, log: silentLog, dir: path.join(tmpdir(), 'hvac-energy-selftest-http') })
  });
  const a = await web.listen();
  const base = 'http://127.0.0.1:' + a.port;

  const get = async (p) => {
    const r = await fetch(base + p);
    const text = await r.text();
    let body = null;
    try { body = JSON.parse(text); } catch (e) { /* 非 JSON */ }
    return { status: r.status, body, text };
  };

  try {
    await col2.ensureTransport();
    await col2.refreshTopology(true);
    st2.ingest(await col2.readAllLeafData());

    let r = await get('/api/v1/state');
    check('GET /api/v1/state → 200', r.status === 200);
    check('  cabinets 4 台', r.body && r.body.cabinets.length === 4);
    check('  fans 8 台', r.body && r.body.fans.length === 8);
    check('  zones 8 个', r.body && r.body.zones.length === 8);
    check('  zones 带 CO₂ 字段', r.body && r.body.zones.every(z => 'co2' in z));

    r = await get('/api/v1/leaves');
    check('GET /api/v1/leaves → 200', r.status === 200);
    check('  slots 8 个（上屏顺序）', r.body && r.body.slots.length === 8);
    check('  raw 带电量字段 battery', r.body && r.body.raw.length > 0 && 'battery' in r.body.raw[0]);
    check('  电量在 0~100', r.body && r.body.raw.every(x => x.battery >= 0 && x.battery <= 100));

    r = await get('/api/v1/health');
    check('GET /api/v1/health → 200', r.status === 200);
    check('  带采集统计与链路信息', !!(r.body && r.body.store && r.body.collector));

    r = await get('/api/v1/config');
    check('GET /api/v1/config → 200', r.status === 200);
    check('  能看到串口配置', !!(r.body && r.body.config.serial && r.body.config.serial.port === c2.serial.port));

    r = await get('/api/v1/history?limit=5');
    check('GET /api/v1/history → 200', r.status === 200);

    r = await get('/api/v1/alarms');
    check('未实现的接口 → 404', r.status === 404);

    const ackAll = await fetch(base + '/api/v1/alarms/ack-all', { method: 'POST' });
    check('POST /alarms/ack-all → 200', ackAll.status === 200);
    const ackAllBody = await ackAll.json().catch(() => ({}));
    check('  批量确认覆盖了基线全部告警', (ackAllBody.count | 0) === (BASELINE.alarms || []).length,
      '实际 ' + JSON.stringify(ackAllBody));

    const es = await get('/api/v1/energy/summary');
    check('GET /energy/summary → 200', es.status === 200);
    /* 契约（v3 起）：顶层仍是能耗账本（sim 模式给演示常量，真实模式给实测/零账本）；
       view 段是**判定结论** —— 没接硬件时 energyOk 必须为 false，前端据此显示 -- 而不是拿 0
       当「用了 0 度」去算节能；saveOk = energyOk && baseOk（两条前提同时成立才算得出节能）。 */
    const ev = es.body.view || {};
    check('  能耗账本 + view 判定：source=none 时 sim 给演示常量 / 真实模式给零账本，saveOk = energyOk && baseOk',
      es.body.source === 'none' && es.body.monthlyUse.length === 12
      && (ev.mode === 'sim'
        ? es.body.todayUse === 128.6 && ev.energyOk === true && ev.zeroUse === true
        : es.body.todayUse === 0 && ev.energyOk === false)
      && ev.saveOk === (ev.energyOk === true && ev.baseOk === true),
      'view=' + JSON.stringify(ev));

    /* 第 6 轮：冷量 / 能效比三态。交付前前端那两格是「总功率×2.8」和
       「总功率×2.8 ÷ 总功率」——后者恒等于 2.8，是恒等式不是实测。
       现在：sim 给演示估算值（cop=2.8）并带"估算"字样；真实模式没有冷量计量 → coolOk=false、cop=null。 */
    check('  冷量与能效比：sim → 演示估算（cop=2.8 且标注）／真实 → coolOk=false、cop=null（未接冷量计量）',
      ev.coolOk === (ev.mode === 'sim')
      && ev.cool && ev.cool.mode === (ev.mode === 'sim' ? 'demo' : 'none')
      && ev.cool.cop === (ev.mode === 'sim' ? 2.8 : null)
      && String(ev.cool.reasonText).indexOf(ev.mode === 'sim' ? '估算' : '冷量计量') >= 0
      && ev.reasonText.cool === ev.cool.reasonText,
      'cool=' + JSON.stringify(ev.cool));

    const pr = await fetch(base + '/api/v1/motors/K%2FB1/preset', { method: 'POST', body: '{}' });
    check('预设功率下发 → 501（本轮明确拒绝，不给假回执）', pr.status === 501);

    const home = await fetch(base + '/');
    const html = await home.text();
    check('静态托管首页 → 200', home.status === 200);
    check('  返回的是 index.html', html.indexOf('id="app"') >= 0);

    /* 保存设置不能把运行时注入的 modbus.points 冲掉。
       踩过：PUT /api/v1/config 用 Object.assign 浅合并，patch 里只要带 modbus 段，
       整个 cfg.modbus 就被替换 —— points / pointStats（代码派生，本来不在 patch 里）
       连带 patch 没提到的 enabled 一起没了。表现是参数设置页「PLC 通讯参数」整块消失
       （接口 count 变 0），下次重启 PLC 也不再采集。 */
    /* ★ 这一段会真发一次 PUT /api/v1/config（→ saveUserConfig → 落盘），自测用的
       c2.server.port 是 0（listen 时取随机端口），落盘时被夹到下限 1：
       原先跑完必须原样写回，否则现场服务再也起不来（EADDRINUSE 0.0.0.0:1，报错看着像端口被占）。
       自本轮起 USER_FILE 已在进程启动时重定向到**临时副本**（见文件开头第 0 节），
       所以"写回"这一步整段取消：这里只验"副本上确实落了盘"，并核对现场文件逐字节没被碰过。 */
    const realCfgBefore = existsSync(REAL_USER_FILE) ? readFileSync(REAL_USER_FILE, 'utf8') : null;
    c2.modbus.enabled = true;
    c2.modbus.points = [{ key: 'probe.point', name: '自检探针', rw: 'R/W' }];
    c2.modbus.pointStats = { total: 1, writable: 1 };
    const putR = await fetch(base + '/api/v1/config', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ modbus: { writeEnabled: true } })
    });
    const putB = await putR.json();
    check('PUT /api/v1/config → 200', putR.status === 200, putB && putB.error);
    check('  保存设置后 modbus.points 仍在（深合并，不被整段覆盖）',
      Array.isArray(c2.modbus.points) && c2.modbus.points.length === 1);
    check('  保存设置后 modbus.enabled 没被冲回默认', c2.modbus.enabled === true);
    check('  保存设置后 writeEnabled 已生效', c2.modbus.writeEnabled === true);
    /* 端口落盘断言保留（只是落到了副本上），并顺手把"现场文件没被动过"一起断言 */
    const cfgTmpAfter = existsSync(USER_FILE) ? readFileSync(USER_FILE, 'utf8') : '';
    const realCfgAfter = existsSync(REAL_USER_FILE) ? readFileSync(REAL_USER_FILE, 'utf8') : null;
    let cfgTmpPort = null;
    try { cfgTmpPort = (JSON.parse(cfgTmpAfter).server || {}).port; } catch (e) { /* 副本不是 JSON → 下面断言为红 */ }
    const sha16 = (s) => (s == null ? '(无文件)' : crypto.createHash('sha256').update(s).digest('hex').slice(0, 16));
    check('  落盘只写临时副本（副本 server.port 已夹到 1），现场 config.json 逐字节未变',
      cfgTmpPort === 1 && realCfgAfter === realCfgBefore,
      '副本 port=' + cfgTmpPort + '；现场 sha256 ' + sha16(realCfgBefore) + ' → ' + sha16(realCfgAfter));

    /* 点位表改动层：POST 保存后，GET 必须立刻拿到新改动。
       踩过：POST 里另建了一个 edits 对象，ctx 上的 pointEdits 没跟着变，
       于是页面刷新拿到的还是启动时那份 —— 表现为「刚停用的点刷新后又回来了」，
       而且页面会拿旧基准再保存一次，把上一次的改动覆盖掉。
       这段会动 data/modbus-points.json，用 finally 还原成跑之前的样子。 */
    const editsBefore = loadEdits();
    try {
      const rPost = await fetch(base + '/api/v1/modbus/points', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'replace', custom: [], overrides: {}, disabled: ['cab1.mode'] })
      });
      check('POST /api/v1/modbus/points → 200', rPost.status === 200, rPost.status);
      const g = await (await fetch(base + '/api/v1/modbus/points')).json();
      check('  保存后 GET 的 disabled 是新值（不再是启动时那份）',
        Array.isArray(g.edits && g.edits.disabled) && g.edits.disabled.indexOf('cab1.mode') >= 0,
        JSON.stringify(g.edits && g.edits.disabled));
      check('  停用的点从生效表里消失', !(g.points || []).some(p => p.key === 'cab1.mode'));
      check('  总点数跟着少 1', g.count === 161, String(g.count));
    } finally {
      saveEdits(editsBefore);
      Object.assign(pointEdits2, editsBefore);
      applyPoints2(editsBefore);
    }

    /* ---- 风柜增删：表单可选项 / 落盘 / 全量广播 / 校验 ----
       这一节防的是"点了新增风柜弹一句未接入"（接口一度是 501），
       以及"加了以后刷新就没了"（改动层没落盘）、"加了两台一样功率却有一条假读数"。 */
    const postJson = async (p, body, method = 'POST') => {
      const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      let b = null; try { b = await res.json(); } catch (e) { /* 非 JSON */ }
      return { status: res.status, body: b };
    };

    let m = await get('/api/v1/cabinets/meta');
    check('GET /api/v1/cabinets/meta → 200', m.status === 200);
    check('  上限 6 台、当前 4 台、可新增', m.body && m.body.max === 6 && m.body.count === 4 && m.body.canAdd === true);
    check('  空闲编号 = C1', m.body && m.body.spareTag === 'C1', m.body && m.body.spareTag);
    check('  8 片叶子都在册（含占用者）', !!(m.body && m.body.leaves.count === 8 && m.body.leaves.used.length === 8));
    check('  8 台 PLC 设备都在册', !!(m.body && m.body.plc.count === 8 && m.body.plc.used.length === 8));

    const addBody = {
      cabinet: { id: 'AHU-C1', name: '风柜 5#', area: '站厅A端', inlet: 'K/C1', outlet: 'H/C1', airVolume: 7600 },
      motors: [{ id: 'K/C1', power: 15, presetPower: 10.5 }, { id: 'H/C1', power: 11, presetPower: 6 }],
      ports: [{ fan: 'K/C1', which: 'inlet', leaf: 1, plc: 1 }, { fan: 'H/C1', which: 'outlet', leaf: null, plc: null }]
    };
    let add = await postJson('/api/v1/cabinets', addBody);
    check('POST /api/v1/cabinets → 200 ok', add.status === 200 && !!add.body.ok, add.body && add.body.error);
    check('  回执带 warnings（叶子 1 已被 K/B1 占用）',
      !!(add.body.warnings || []).some(w => /叶子 1 已被 K\/B1 占用/.test(w)), JSON.stringify(add.body.warnings));

    let full = (await get('/api/v1/state')).body;
    check('  全量状态多出 1 台风柜（4 → 5）', full.cabinets.length === 5 && full.cabinets[4].id === 'AHU-C1');
    check('  多出两台电机（8 → 10）', full.fans.length === 10);
    const newIn = full.fans.filter(f => f.id === 'K/C1')[0];
    const newOut = full.fans.filter(f => f.id === 'H/C1')[0];
    check('  绑了叶子的风口取到真实温度（= 第 1 片叶子）',
      newIn && newIn.returnTemp === full.fans.filter(f => f.id === 'K/B1')[0].returnTemp);
    check('  没绑叶子的风口温度是 null（不是 0 / 不是预设值）', newOut && newOut.returnTemp === null);
    check('  电气量全 null（PLC 没接，不给假读数）',
      newIn.powerNow === null && newIn.freq === null && newOut.powerNow === null);
    check('  设计参数保留（额定 15 / 预设 10.5）', newIn.power === 15 && newIn.presetPower === 10.5);
    /* 风柜的进出风温湿度也跟着各自风口的绑定走：进风口绑了叶子 → 有值；出风口没绑 → null */
    check('  风柜温湿度跟着绑定走（进风口有值 / 出风口 null）',
      full.cabinets[4].inTemp !== null && full.cabinets[4].inHum !== null && full.cabinets[4].outTemp === null,
      JSON.stringify({ inTemp: full.cabinets[4].inTemp, outTemp: full.cabinets[4].outTemp }));

    /* 同一份请求再发一次不能变成两台（前端重试 / 双击） */
    await postJson('/api/v1/cabinets', addBody);
    full = (await get('/api/v1/state')).body;
    check('  重复提交同一 id 不叠加（幂等替换）', full.cabinets.length === 5, String(full.cabinets.length));

    const dupId = await postJson('/api/v1/cabinets', Object.assign({}, addBody, {
      cabinet: Object.assign({}, addBody.cabinet, { inlet: 'K/C9', outlet: 'H/C9' })
    }));
    check('  风柜 id 重复 → 409', dupId.status === 409, String(dupId.status));

    const dupFan = await postJson('/api/v1/cabinets', Object.assign({}, addBody, {
      cabinet: Object.assign({}, addBody.cabinet, { id: 'AHU-C9' })
    }));
    check('  电机编号被占用 → 409', dupFan.status === 409, String(dupFan.status));

    const bad = await postJson('/api/v1/cabinets', { cabinet: { id: 'AHU-C8', name: 'x', inlet: 'K/C8', outlet: 'H/C8' }, motors: [] });
    check('  缺端口绑定也能新增（默认不绑数据）', bad.status === 200 && !!bad.body.ok, bad.body && bad.body.error);

    const del = await postJson('/api/v1/cabinets/AHU-C1', null, 'DELETE');
    check('DELETE /api/v1/cabinets/:id（新增的那台）→ 200', del.status === 200 && del.body.from === 'added');

    /* 回收站：删除必须留快照，否则"删了恢复不了"。
       踩过：删除后广播的全量里 cabDeleted 来自基线（空数组），
       页面上的回收站被清空 —— 柜还躺在 data/cabinets.json 里但没人能恢复。 */
    full = (await get('/api/v1/state')).body;
    check('  删掉的柜进了回收站（cabDeleted）',
      Array.isArray(full.cabDeleted) && full.cabDeleted.length === 1 && full.cabDeleted[0].cab.id === 'AHU-C1',
      JSON.stringify((full.cabDeleted || []).map(t => t.cab.id)));

    const rs = await postJson('/api/v1/cabinets/AHU-C1/restore', {});
    check('POST /api/v1/cabinets/:id/restore → 200', rs.status === 200 && !!rs.body.ok, rs.body && rs.body.error);
    full = (await get('/api/v1/state')).body;
    /* 此刻列表是：基线 4 台 + AHU-C1 + AHU-C8（前一条"缺端口绑定"用例加的）= 6 台 */
    check('  恢复后柜回到列表（6 台）', full.cabinets.length === 6 && full.cabinets.some(c => c.id === 'AHU-C1'),
      full.cabinets.length + ' 台：' + full.cabinets.map(c => c.id).join(','));
    check('  恢复后端口绑定还在（K/C1 仍取第 1 片叶子）',
      full.fans.filter(f => f.id === 'K/C1')[0].returnTemp ===
      full.fans.filter(f => f.id === 'K/B1')[0].returnTemp);
    check('  恢复后回收站清空', (full.cabDeleted || []).length === 0);
    check('  重复恢复 → 404（不在回收站里了）',
      (await postJson('/api/v1/cabinets/AHU-C1/restore', {})).status === 404);

    /* 再删一次，让后面的断言回到原先的预期 */
    await postJson('/api/v1/cabinets/AHU-C1', null, 'DELETE');

    const delBase = await postJson('/api/v1/cabinets/AHU-B2', null, 'DELETE');
    check('DELETE 基线风柜 → 记进 removed（from=baseline）', delBase.status === 200 && delBase.body.from === 'baseline');
    full = (await get('/api/v1/state')).body;
    check('  基线柜删除也进回收站（可还原）',
      (full.cabDeleted || []).some(t => t.cab.id === 'AHU-B2'),
      JSON.stringify((full.cabDeleted || []).map(t => t.cab.id)));
    check('  删完剩 4 台、8 台电机', full.cabinets.length === 4 && full.fans.length === 8,
      full.cabinets.length + '/' + full.fans.length);
    check('  被删风柜（AHU-B2）与它的电机都没了',
      !full.cabinets.some(c => c.id === 'AHU-B2') && !full.fans.some(f => f.id === 'K/B2'));

    const del404 = await postJson('/api/v1/cabinets/AHU-ZZ', null, 'DELETE');
    check('DELETE 不存在的风柜 → 404', del404.status === 404, String(del404.status));

    /* 改动层必须真的落在磁盘上：重启后（新的 CabinetStore 读同一个文件）还要能看到这些差异 */
    const reopened = new CabinetStore({ cfg: c2, log: silentLog, leafCount: 8, plcCount: 8, file: cabTmp });
    check('  改动层已落盘：新增 1 台（AHU-C8）', reopened.added().length === 1 && reopened.added()[0].cabinet.id === 'AHU-C8');
    check('  改动层已落盘：移除 1 台（AHU-B2）', reopened.removed().length === 1 && reopened.removed()[0].id === 'AHU-B2');
    if (existsSync(cabTmp)) unlinkSync(cabTmp);

    await wsProbe(a.port);
  } catch (e) {
    check('HTTP 接口自检', false, e && e.cause ? (e.cause.message || String(e.cause)) : e.message);
  }
  await col2.stop();
  await web.close();
}

/** 原始 TCP 走一遍 WebSocket 握手并读首帧快照 */
/* ============ 10. 运行设置：配置元数据与类型收窄 ============ */
section('10. 运行设置 —— 配置元数据与类型收窄');
{
  const defaults = JSON.parse(readFileSync(new URL('../config.default.json', import.meta.url), 'utf8'));
  const flat = flatten(defaults);
  const missing = [];
  let mismatch = 0;
  SCHEMA.forEach(s => {
    if (flat[s.key] === undefined) { missing.push(s.key); return; }
    if (s.def !== null && flat[s.key] !== s.def) mismatch++;
  });
  check('schema 每个字段在 config.default.json 里都存在', missing.length === 0, missing.join(','));
  check('schema 默认值与出厂默认一致（共 ' + SCHEMA.length + ' 项）', mismatch === 0, mismatch + ' 项不一致');
  const used = new Set(SCHEMA.map(s => s.group));
  check('每个分组都有字段（不留空分组）', GROUPS.every(g => used.has(g.id)),
    GROUPS.filter(g => !used.has(g.id)).map(g => g.id).join(','));

  eq('unflatten 还原成嵌套', unflatten({ 'serial.port': 'COM9' }), { serial: { port: 'COM9' } });
  eq('flatten / unflatten 往返', flatten(unflatten({ 'poll.retry': 3 }))['poll.retry'], 3);
  /* 开关回真正的布尔：以前回 1/0，而 normalize 判开关用 "!== false"，
     0 !== false 成立 → 页面把开关拨到「关」保存后仍是 true，看起来就是"改了没生效" */
  eq('coerce 开关「开」', coerce(SCHEMA_BY_KEY.get('serial.discardEcho'), 1), true);
  eq('coerce 开关「关」', coerce(SCHEMA_BY_KEY.get('serial.discardEcho'), 0), false);
  eq('coerce 开关「关」（字符串 0）', coerce(SCHEMA_BY_KEY.get('serial.discardEcho'), '0'), false);
  eq('coerce 开关「关」（false）', coerce(SCHEMA_BY_KEY.get('serial.discardEcho'), false), false);
  eq('coerce 数字（页面给的是字符串）', coerce(SCHEMA_BY_KEY.get('poll.retry'), '3'), 3);
  eq('coerce JSON 文本框', coerce(SCHEMA_BY_KEY.get('simulate.nodes'), '[1,2]'), [1, 2]);
  check('coerce 空文本框 → null（交给 normalize 退回默认）',
    coerce(SCHEMA_BY_KEY.get('mapping.zones'), '') === null);
  let threw = false;
  try { coerce(SCHEMA_BY_KEY.get('simulate.nodes'), '[1,'); } catch (e) { threw = true; }
  check('coerce 非法 JSON 抛错', threw);
  threw = false;
  try { coerce(SCHEMA_BY_KEY.get('serial.slaveId'), 999); } catch (e) { threw = true; }
  check('coerce 超出范围抛错（从站地址 ≤ 247）', threw);
  eq('display 文本框渲染成 JSON 文本', display(SCHEMA_BY_KEY.get('simulate.nodes'), [17, 18]), '[17,18]');
  /* 开关必须回 '1'/'0'：回 'true' 会让页面把「开」判成「关」，且一比对就全成"已改动" */
  eq('display 开关统一成 1（配置里是布尔 true）', display(SCHEMA_BY_KEY.get('serial.discardEcho'), true), '1');
  eq('display 开关统一成 0（配置里是布尔 false）', display(SCHEMA_BY_KEY.get('simulate.offline'), false), '0');
}

/* ============ 11. 调试台：报文轨迹与手动 / 自动模式 ============ */
section('11. 调试台 —— 报文轨迹与手动 / 自动模式');
{
  const tr = new Trace(3);
  tr.push('tx', { fc: 0x42, hex: '01 42' });
  tr.push('rx', { fc: 0x42, hex: '01 42 40' });
  tr.push('timeout', { fc: 0x41 });
  tr.push('tx', { fc: 0x43, hex: '01 43' });
  eq('轨迹按容量截断（max=3）', tr.list().length, 3);
  eq('轨迹新的排在最前', tr.list()[0].fc, 0x43);
  tr.clear();
  eq('轨迹可清空', tr.list().length, 0);

  eq('toHex', toHex(Buffer.from([0x01, 0x41, 0xff])), '01 41 FF');
  eq('parseHex 容忍空格与 0x 前缀', toHex(parseHex('0x01 0x41 FF')), '01 41 FF');
  let bad = false;
  try { parseHex('014'); } catch (e) { bad = true; }
  check('parseHex 半字节数为奇数时报错', bad);

  /* 用假 collector 只验证模式联动，不真的动串口 */
  const fake = { paused: false, busy: false };
  const dbg = new DebugCtl({ collector: fake, log: silentLog, idleMs: 60000 });
  eq('初始是自动模式', dbg.mode, MODE_AUTO);
  check('自动模式下空闲倒计时为 null', dbg.idleLeftMs === null);
  dbg.setMode(MODE_MANUAL, { by: 'selftest' });
  eq('切手动后采集被暂停', fake.paused, true);
  check('手动模式下有空闲倒计时', dbg.idleLeftMs > 0);
  eq('模式切换记入历史', dbg.history.length, 1);
  dbg.setMode(MODE_MANUAL, { by: 'selftest' });
  eq('重复切同一模式不重复记历史（否则前端轮询会刷满）', dbg.history.length, 1);
  dbg.setMode(MODE_AUTO, { by: 'selftest', reason: '测试' });
  eq('恢复自动后采集继续', fake.paused, false);
  eq('恢复也记一条历史', dbg.history.length, 2);
  let threw2 = false;
  try { dbg.setMode('bogus'); } catch (e) { threw2 = true; }
  check('未知模式抛错', threw2);
  /* 模式只存在内存：一旦忘了切回来，进程重启必然回到 auto */
  eq('模式不落盘（重启必回 auto）', dbg.status().mode, MODE_AUTO);
  dbg.dispose();
}

function wsProbe(port) {
  return new Promise((resolve) => {
    const key = crypto.randomBytes(16).toString('base64');
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write('GET /ws HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\n' +
        'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Key: ' + key + '\r\nSec-WebSocket-Version: 13\r\n\r\n');
    });
    let buf = Buffer.alloc(0), handshaked = false, done = false;
    const finish = (msg, okv) => { if (!done) { done = true; check('WS ' + msg, okv); sock.destroy(); resolve(); } };

    sock.on('data', d => {
      buf = Buffer.concat([buf, d]);
      if (!handshaked) {
        const i = buf.indexOf('\r\n\r\n');
        if (i < 0) return;
        const head = buf.subarray(0, i).toString();
        const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        if (head.indexOf('101 Switching Protocols') < 0 || head.indexOf(accept) < 0) return finish('握手失败', false);
        handshaked = true;
        check('WS 握手通过（101 + Sec-WebSocket-Accept 校验）', true);
        buf = Buffer.from(buf.subarray(i + 4));
      }
      for (;;) {
        const f = decode(buf);
        if (!f) break;
        buf = Buffer.from(buf.subarray(f.consumed));
        if (f.opcode === 0x1) {
          const obj = JSON.parse(f.payload.toString());
          check('WS 握手后立刻收到首帧 snapshot', obj.type === 'snapshot');
          check('  首帧含 fans（8 台风机的温度）', Array.isArray(obj.data.fans) && obj.data.fans.length === 8);
          /* 首帧故意不带 zones：页面刚连上，我们还不知道它手里是哪份房间表，
             推过去只会多出房间行。它拉过 GET /api/v1/state 之后才开始推房间。 */
          check('  首帧不带 zones（房间要等拉过全量）', !('zones' in obj.data));
          return finish('端到端通了', true);
        }
      }
    });
    sock.on('error', () => finish('连接失败', false));
    setTimeout(() => finish('超时（没收到首帧快照）', false), 5000);
  });
}

/* ============ 13. 设置页改了要生效：开关归一 + 热生效分类 ============ */
section('13. 运行设置 —— 开关归一与热生效分类');
{
  /* 核心回归：设置页提交 0（关）之后，配置必须真的变成 false。
     以前 normalize 用 "!== false" 判断，0 !== false 成立 → 一直是 true。 */
  const w = [];
  const c = normalize({
    server: { openBrowser: 0, cors: 'false' },
    log: { toFile: 0 },
    push: { diffOnly: 0 },
    simulate: { offline: 1, jitter: 0 },
    serial: { discardEcho: 0 },
    store: { historyEnabled: false },
    auth: { enabled: 0 }
  }, w);
  eq('开关 关 → false（server.openBrowser 传 0）', c.server.openBrowser, false);
  eq('开关 关 → false（server.cors 传 "false"）', c.server.cors, false);
  eq('开关 关 → false（log.toFile 传 0）', c.log.toFile, false);
  eq('开关 关 → false（push.diffOnly 传 0）', c.push.diffOnly, false);
  eq('开关 关 → false（simulate.jitter 传 0）', c.simulate.jitter, false);
  eq('开关 关 → false（serial.discardEcho 传 0）', c.serial.discardEcho, false);
  eq('开关 关 → false（store.historyEnabled 传 false）', c.store.historyEnabled, false);
  eq('开关 关 → false（auth.enabled 传 0）', c.auth.enabled, false);
  eq('开关 开 → true（simulate.offline 传 1）', c.simulate.offline, true);
  /* 没传的字段必须回到出厂默认，不能因为归一逻辑变成 false */
  const d = normalize({}, []);
  eq('未指定的开关沿用默认（openBrowser 默认 true）', d.server.openBrowser, true);
  eq('未指定的开关沿用默认（simulate.offline 默认 false）', d.simulate.offline, false);

  /* 6 → 10：Modbus TCP 的 enabled / host / port / unit 原来不在任何一类里，改完回"已热生效"
     而采集器只在启动时创建，现场以为 PLC 通了、实际永远不采集。已归入 RESTART_KEYS。
     10 → 13：timeoutMs / pollMs / addrBase 也是在采集器构造 / 点位表构建时定死的，一并归入。
     13 → 14：store.historyKeepDays 只在启动时清理一次旧历史文件，同样是"假热生效"，归入。
     渠道字段（channels.count / channels.c1.*）不进 RESTART_KEYS：classifyKeys 按
     "channels.c" 前缀统一归重启类（下面单独断言），所以总数是 14。 */
  eq('需重启的字段有 14 个（端口 / 监听地址 / 目录类 / 历史保留天数 / Modbus 通道与轮询参数）', RESTART_KEYS.size, 14);
  eq('渠道字段统一归重启类（数量 + 槽位）',
    classifyKeys(['channels.count', 'channels.c1.tcp.host', 'channels.c2.mode']).restart.length, 3);
  eq('渠道字段不误入重连/刷新类',
    classifyKeys(['channels.count']).relink.length + classifyKeys(['channels.c1.mode']).reload.length, 0);
  const cls = classifyKeys(['poll.intervalMs', 'server.port', 'serial.port', 'log.dir', 'leaves.count']);
  eq('必须重启的归类', cls.restart, ['server.port', 'log.dir']);
  eq('要重开链路的归类', cls.relink, ['serial.port']);
  check('普通字段既不需重启也不需重开（保存当场生效）',
    classifyKeys(['poll.intervalMs', 'leaves.count']).restart.length === 0 &&
    classifyKeys(['poll.intervalMs', 'leaves.count']).relink.length === 0);
  eq('schema 里标记 restart 的字段与 RESTART_KEYS 一致',
    SCHEMA.filter(s => s.restart).map(s => s.key).sort(), [...RESTART_KEYS].sort());
}

/* ============ 14. AT 指令下发（ASCII 透传） ============ */
section('14. AT 指令 —— ASCII 组帧与透传收发');
{
  const b1 = fromAscii('AT');
  eq('AT 自动补 \\r\\n', toHex(b1), '41 54 0D 0A');
  eq('AT 不补结尾（crlf:false）', toHex(fromAscii('AT', { crlf: false })), '41 54');
  eq('多行/自带换行不重复补', toHex(fromAscii('AT+CSQ?\r\n')), '41 54 2B 43 53 51 3F 0D 0A');
  let threw = false;
  try { fromAscii('   '); } catch (e) { threw = true; }
  check('空 AT 指令抛错', threw);
  eq('回包 ASCII 还原（OK\\r\\n）', asciiOf(Buffer.from([0x4f, 0x4b, 0x0d, 0x0a])), 'OK..');
  eq('不可打印字符打点', asciiOf(Buffer.from([0x00, 0x41, 0xff])), '.A.');

  /* 假 transport：把收到的字节原样攒起来，按脚本回一段 ASCII */
  class FakeTransport extends EventEmitter {
    constructor(script) { super(); this.script = script || []; this.isOpen = true; this.written = []; }
    async open() { this.isOpen = true; }
    async close() { this.isOpen = false; }
    describe() { return { kind: 'fake' }; }
    write(buf) {
      this.written.push(Buffer.from(buf));
      const reply = this.script.shift();
      if (reply) setTimeout(() => this.emit('data', Buffer.from(reply, 'ascii')), 10);
    }
  }

  const t = new FakeTransport(['OK\r\n']);
  const m = new RtuMaster(t, { slaveId: 1, timeoutMs: 300, retry: 2, frameGapMs: 0, discardEcho: false });
  const got = await m.ask(0x54, fromAscii('AT'), 600, { raw: true, settleMs: 40 });
  eq('透传模式原样返回 ASCII 回包', got.toString('ascii'), 'OK\r\n');
  eq('透传模式发出的是 ASCII 原文', t.written[0].toString('ascii'), 'AT\r\n');
  eq('透传模式不计 CRC 错', m.stats.crcError, 0);
  eq('透传模式成功计数 +1', m.stats.ok, 1);

  /* 同样一问一答，走常规成帧必然超时：AT 回包既没有功能码也没有 CRC */
  const t2 = new FakeTransport(['OK\r\n']);
  const m2 = new RtuMaster(t2, { slaveId: 1, timeoutMs: 200, retry: 0, frameGapMs: 0, discardEcho: false });
  let timedOut = false;
  try { await m2.ask(0x41, fromAscii('AT'), 200); } catch (e) { timedOut = /超时/.test(e.message); }
  check('不走透传时 AT 回包会被判超时（所以必须开 raw）', timedOut);

  /* 透传也不重试：AT 指令重试等于把动作做两遍 */
  const t3 = new FakeTransport([]);
  const m3 = new RtuMaster(t3, { slaveId: 1, timeoutMs: 120, retry: 3, frameGapMs: 0, discardEcho: false });
  await m3.ask(0x54, fromAscii('AT+RESET'), 120, { raw: true, settleMs: 30 }).catch(() => {});
  eq('透传模式不重发（retry=3 也只发一次）', t3.written.length, 1);

  /* ★ 超时前的半截回包不丢：从站回了 20 个字节就断线，轨迹要能看到这 20 个字节
     （现场排"回包不完全"就靠它 —— 能看出从站回了几个、断在哪） */
  class PartialTransport extends EventEmitter {
    constructor() { super(); this.isOpen = true; }
    async open() { this.isOpen = true; }
    async close() { this.isOpen = false; }
    describe() { return { kind: 'fake' }; }
    write() {
      const leaves = Array.from({ length: 8 }, (_, i) => ({
        sid: i + 1, node: 17, battery: 88, co2: 467 + i, temp: 29.8, humidity: 54.8, hb: 82
      }));
      const good = respLeafData(1, leaves);                             // 8 片 = 85 字节
      setTimeout(() => this.emit('data', good.subarray(0, 20)), 10);    // 只回前 20 字节，剩下的永远不来
    }
  }
  const t5 = new PartialTransport();
  const m5 = new RtuMaster(t5, { slaveId: 1, timeoutMs: 200, retry: 0, frameGapMs: 0 });
  let partialEv = null;
  m5.on('timeout', e => { partialEv = e; });
  await m5.ask(FC_LEAF_DATA, reqLeafData(1, 1, 0, 0), 200).catch(() => {});
  check('超时事件带回半截回包（20 字节）',
    !!partialEv && partialEv.partialBytes === 20 && Buffer.isBuffer(partialEv.frame) && partialEv.frame.length === 20,
    JSON.stringify(partialEv ? { partialBytes: partialEv.partialBytes } : null));

  /* ★ 监听模式：设备主动上传、不知道地址/功能码，从任意字节流里按 CRC 扫帧 */
  const pushed = respLeafData(2, [{ sid: 3, node: 0x12, battery: 90, co2: 480, temp: 25.6, humidity: 58.1, hb: 7 }]);
  const noisy = Buffer.concat([Buffer.from([0xaa, 0x55, 0x00]), pushed, Buffer.from([0x01])]);
  const hit = takeAnyFrame(noisy);
  check('监听：噪声前后夹着也能扫出 0x41 主动上报帧',
    !!hit && hit.fc === 0x41 && hit.addr === 2 && hit.len === 3 + pushed.length,   // len = 前面噪声 3 字节 + 帧长（消费指针语义，同 takeFrame）
    JSON.stringify(hit ? { fc: hit.fc, addr: hit.addr, len: hit.len } : null));
  check('监听：扫出的帧内容完整（能按 0x41 解析）', (() => {
    if (!hit) return false;
    try { const p = parseLeafData(hit.frame); return p.count === 1 && p.records[0].sid === 3; } catch (e) { return false; }
  })());
  check('监听：纯噪声扫不出帧', takeAnyFrame(Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05])) === null);
  const nodePush = respNodeTable(1, [17, 18]);
  const hit2 = takeAnyFrame(Buffer.concat([Buffer.from([0x00]), nodePush]));
  check('监听：0x42 节点表主动上报也能扫出', !!hit2 && hit2.fc === 0x42 && hit2.addr === 1);
}

/* ============ 15. 房间表 ============
   现场反馈"mapping.zones 改了不生效"：原因是全量状态里的 zones 一直用前端基线那 8 行，
   配置只是"按名字去基线里找行填值"，改名 / 加房间找不到行就被静默丢掉。
   现在整张房间表由 mapping.zones 生成，这一章就守着这个行为。 */
section('15. 房间表 —— 名字 / 顺序 / 个数全部由 mapping.zones 决定');
{
  const mkLeaves = (n) => Array.from({ length: n }, (_, i) => ({
    index: i, sid: i + 1, node: 17, battery: 80, co2: 400 + i,
    temp: 20 + i, humidity: 40 + i, hb: i, stale: false, empty: false, ts: Date.now(), tsIso: ''
  }));
  const mkCfg = (zones) => Object.assign(JSON.parse(JSON.stringify(cfg)), {
    mapping: Object.assign({}, cfg.mapping, { zones })
  });
  const fake = mkLeaves(8);

  /* ① 改名：配置里写什么名字，上屏就是什么名字 */
  const sbRename = new StateBuilder({ cfg: mkCfg(['A区', 'B区', '站厅A端']), log: silentLog, baselineState: BASELINE });
  const full = sbRename.buildFull(fake);
  eq('全量 zones 就是配置里的那几个名字', full.zones.map(z => z.name), ['A区', 'B区', '站厅A端']);
  eq('改名后前端默认房间（站厅公共区）不再出现',
    full.zones.filter(z => z.name === '站厅公共区').length, 0);
  eq('第 1 个房间 = 第 1 片叶子的温度', full.zones[0].temp, 20);
  eq('  湿度 / CO₂ / 故障位都带上', [full.zones[0].humidity, full.zones[0].co2, full.zones[0].fault], [40, 400, 0]);
  eq('配置只写 3 个房间时，上屏就只有 3 行', full.zones.length, 3);
  eq('thRooms 自动落到真实存在的房间上（最多 3 个）', full.thRooms, ['A区', 'B区', '站厅A端']);

  /* ①b 改名的房间要继续留在主页「温湿度监测」卡上：上屏的是"位置"，名字跟着换 */
  const DEF8 = BASELINE.zones.map(z => z.name);
  const sbTh = new StateBuilder({
    cfg: mkCfg(['测试', '站台公共区', '设备管理区', '站厅A端', '站厅B端', '站台A端', '站台B端', '通道出入口']),
    log: silentLog, baselineState: BASELINE
  });
  sbTh.servedRoster = JSON.stringify(DEF8);          /* 上次发出去的是默认 8 个房间 */
  const thFull = sbTh.buildFull(fake);
  eq('把第 1 个房间改名为「测试」', thFull.zones[0].name, '测试');
  eq('  主页温湿度卡跟着换成新名字（按位置跟，不是丢了）',
    thFull.thRooms, ['测试', '站台公共区', '设备管理区']);

  /* ② 换序：名字一样、顺序不同，温度要跟着换 */
  const sbSwap = new StateBuilder({
    cfg: mkCfg(['站台公共区', '站厅公共区', '设备管理区', '站厅A端', '站厅B端', '站台A端', '站台B端', '通道出入口']),
    log: silentLog, baselineState: BASELINE
  });
  const swapped = sbSwap.buildFull(fake);
  eq('换序后第 1 行是「站台公共区」', swapped.zones[0].name, '站台公共区');
  eq('  它的温度来自第 1 片叶子（20）', swapped.zones[0].temp, 20);
  eq('  「站厅公共区」挪到第 2 行，温度变成 21', swapped.zones[1].temp, 21);

  /* ③ 房间表一变，版本号要 +1（谁拿着旧号就先不给它推房间，见 ws.js 的 markFresh） */
  const cfgD = mkCfg(BASELINE.zones.map(z => z.name));
  const sbDiff = new StateBuilder({ cfg: cfgD, log: silentLog, baselineState: BASELINE });
  const stampBefore = sbDiff.rosterStamp;
  cfgD.mapping.zones = ['A区', 'B区'];                   /* 运行中改房间表 */
  sbDiff.syncRoster();
  eq('房间表变了：版本号 +1', sbDiff.rosterStamp, stampBefore + 1);
  sbDiff.syncRoster();
  eq('  没再变就不动', sbDiff.rosterStamp, stampBefore + 1);
  sbDiff.resetDiff();
  const d1 = sbDiff.buildDiff(fake);
  check('  增量本身照旧带 zones（拦不拦由 WS 层按客户端决定）', !!d1 && Array.isArray(d1.zones));

  /* ③b WS 层：只给"拉过全量的页面"推房间，老页面不给（否则房间行翻倍） */
  const hub = new WsHub({ path: '/ws', heartbeatMs: 0, log: silentLog });
  const sent = [];
  const mkClient = (tag, at) => ({
    tag, joinedAt: at, rosterStamp: null,
    sendJson(o) { sent.push(tag + ':' + Object.keys(o.data).sort().join('+')); return true; }
  });
  const fresh = mkClient('fresh', Date.now());            /* 刚开的页面 */
  const old = mkClient('old', Date.now() - 120000);       /* 两分钟前就开着的老页面 */
  hub.clients.add(fresh); hub.clients.add(old);
  hub.markFresh(7);
  eq('刚接入的页面标记成已同步', fresh.rosterStamp, 7);
  eq('早就开着的页面不被误标（还是旧号）', old.rosterStamp, null);
  eq('还拿旧房间表的页面数', hub.staleCount(7), 1);

  sent.length = 0;
  const payload = { type: 'snapshot', data: { fans: [], cabinets: [], zones: [] } };
  hub.broadcast(payload, (c) => {
    if (c.rosterStamp === 7) return null;                 /* 发原样（带 zones） */
    const d = Object.assign({}, payload.data); delete d.zones;
    return { type: 'snapshot', data: d };                 /* 老页面：抠掉房间 */
  });
  eq('新页面收到 fans+cabinets+zones', sent[0], 'fresh:cabinets+fans+zones');
  eq('老页面只收到 fans+cabinets（不会多出房间行）', sent[1], 'old:cabinets+fans');

  /* ④ 表本身写坏了要清洗，不能默默退回默认让人以为"改了不生效" */
  const w = [];
  eq('清洗：去空白 / 丢空项 / 去重 / 转字符串',
    normalize({ mapping: { zones: [' A 区 ', 'A 区', '', null, 7] } }, w).mapping.zones, ['A 区', '7']);
  check('  清洗会在 warnings 里说清楚', w.some(x => /mapping\.zones/.test(x)));
  eq('整张表写空才退回默认 8 个房间',
    normalize({ mapping: { zones: ['', '  '] } }, []).mapping.zones.length, 8);
  eq('zoneSlots 与 normalize 口径一致', zoneSlots({ mapping: { zones: ['X', 'X', 'Y'] } }), ['X', 'Y']);

  /* ⑤ 改名不算映射错误，只是提示要刷新页面 */
  const { verify } = await import('../src/mapping.js');
  const r = verify(mkCfg(['A区', 'B区', '站厅A端', '站台A端', '站台B端', '设备管理区', '站厅B端', '通道出入口']), BASELINE);
  eq('改名不算映射错误（problems 为空）', r.problems, []);
  eq('  只列进 renamed 提示（刷新页面才生效）', r.renamed, ['A区', 'B区']);
}

/* ============ 16. Modbus TCP 点位表 ============ */
section('16. Modbus TCP 点位表 —— 162 点位 / 地址换算 / 系数 / 读写权限');
{
  eq('点位总数 162', POINTS.length, 162);
  eq('DI 反馈 40 个', POINTS.filter((p) => p.group === 'bool').length, 40);
  eq('DO 输出 20 个', POINTS.filter((p) => p.group === 'do').length, 20);
  eq('电气量 64 个（8 台 × 8 路）', POINTS.filter((p) => p.group === 'elec').length, 64);
  eq('全局参数 2 个', POINTS.filter((p) => p.group === 'global').length, 2);
  eq('区域最高温湿 8 个（4 区 × 2）', POINTS.filter((p) => p.group === 'zone-measure').length, 8);
  eq('区域控制参数 28 个（4 区 × 7）', POINTS.filter((p) => p.group === 'zone-param').length, 28);
  eq('可写点位 38 个（全局 2 + 区域温湿 8 + 控制参数 28）',
    POINTS.filter((p) => (p.rw || 'R') === 'R/W').length, 38);
  eq('DO 输出区 20 个全为只读（点表口径，不是 R/W）',
    [...new Set(POINTS.filter((p) => p.group === 'do').map((p) => p.rw))], ['R']);
  eq('电气量全为只读', [...new Set(POINTS.filter((p) => p.group === 'elec').map((p) => p.rw))], ['R']);
  eq('DI 反馈全为只读', [...new Set(POINTS.filter((p) => p.group === 'bool').map((p) => p.rw))], ['R']);
  eq('区域最高温湿按表是 R/W（不是只读）',
    [...new Set(POINTS.filter((p) => p.group === 'zone-measure').map((p) => p.rw))], ['R/W']);
  eq('DO 点位全部标记 risky', POINTS.filter((p) => p.group === 'do').every((p) => p.risky === true), true);
  eq('非 DO 点位不带 risky', POINTS.filter((p) => p.group !== 'do').some((p) => p.risky === true), false);

  /* 地址：表内编号 1-based → PDU 地址 */
  eq('cab1.mode   0x00001 → 0', findPoint('cab1.mode').addr, 0);
  eq('cab8.faultVfd 0x00040 → 39', findPoint('cab8.faultVfd').addr, 39);
  eq('cab1.current 4x00211 → 210', findPoint('cab1.current').addr, 210);
  eq('cab8.energyGwh 4x00288 → 287', findPoint('cab8.energyGwh').addr, 287);
  eq('zone1.tempMax 4x00291 → 290', findPoint('zone1.tempMax').addr, 290);
  eq('zone1.tempSet 4x00301 → 300', findPoint('zone1.tempSet').addr, 300);
  eq('zone4.freqManual 4x00328 → 327', findPoint('zone4.freqManual').addr, 327);
  eq('cab1.vfdOut 0x00041 → 40', findPoint('cab1.vfdOut').addr, 40);
  eq('cab8.mainsOut 0x00056 → 55', findPoint('cab8.mainsOut').addr, 55);
  eq('sys.faultOut 0x00060 → 59', findPoint('sys.faultOut').addr, 59);
  eq('global.freqLoadPeriod 4x00299 → 298', findPoint('global.freqLoadPeriod').addr, 298);

  /* 地址不重叠 */
  const regs = POINTS.filter((p) => p.fc === 3).map((p) => p.addr);
  eq('寄存器地址无重复', regs.length, new Set(regs).size);
  eq('寄存器地址范围 210~327', [Math.min(...regs), Math.max(...regs)], [210, 327]);
  const bits = POINTS.filter((p) => p.type === 'bit').map((p) => p.addr);
  eq('位地址无重复且范围 0~59', [Math.min(...bits), Math.max(...bits)], [0, 59]);
  eq('位地址连续无空洞', bits.length, new Set(bits).size);

  /* 系数 */
  eq('电流 ×0.01', findPoint('cab1.current').scale, 0.01);
  eq('电压 ×0.1', findPoint('cab1.voltage').scale, 0.1);
  eq('温度 ×0.1', findPoint('zone1.tempSet').scale, 0.1);
  eq('湿度 ×0.1', findPoint('zone1.humSet').scale, 0.1);
  eq('频率 ×0.01', findPoint('zone1.freqMax').scale, 0.01);
  eq('寄存器类型全是 i16', [...new Set(POINTS.filter((p) => p.type !== 'bit').map((p) => p.type))], ['i16']);

  /* 基址切换 */
  const t0 = buildPointTable({ addrBase: 0 });
  eq('基址 0 时 cab1.mode → 1', t0.find((p) => p.key === 'cab1.mode').addr, 1);
  eq('基址 0 时 zone1.tempSet → 301', t0.find((p) => p.key === 'zone1.tempSet').addr, 301);
  const t2 = buildPointTable({ boolFc: 0x02 });
  eq('boolFc=2 时功能码变 0x02', [...new Set(t2.filter((p) => p.type === 'bit').map((p) => p.fc))], [2]);

  /* PLC 地址互译（ISPSoft 对点用） */
  eq('DI 首点 cab1.mode = X0.0 / M0',
    findPoint('cab1.mode').plcAddr === 'X0.0' && findPoint('cab1.mode').plcReg === 'M0', true);
  eq('DI 末点 cab8.faultVfd = X2.7 / M39',
    findPoint('cab8.faultVfd').plcAddr === 'X2.7' && findPoint('cab8.faultVfd').plcReg === 'M39', true);
  eq('DO 第 13 点 cab5.mainsOut = Y1.0 / M52（跳过 Y0.12~15）',
    findPoint('cab5.mainsOut').plcAddr === 'Y1.0' && findPoint('cab5.mainsOut').plcReg === 'M52', true);
  eq('DO 末点 sys.faultOut = Y1.7 / M59',
    findPoint('sys.faultOut').plcAddr === 'Y1.7' && findPoint('sys.faultOut').plcReg === 'M59', true);
  eq('电气量 cab1.current = D210', findPoint('cab1.current').plcReg === 'D210', true);
  eq('区域参数 zone1.tempSet = D300', findPoint('zone1.tempSet').plcReg === 'D300', true);

  /* 歧义 / 缺失清单 */
  eq('KNOWN_GAPS 至少 4 条', KNOWN_GAPS.length >= 4, true);
  eq('AMBIGUOUS 至少 8 条且每条写清 assumed/risk',
    AMBIGUOUS.length >= 8 && AMBIGUOUS.every((a) => a.assumed && a.risk), true);
  eq('控制逻辑页 12 条', CONTROL_LOGIC.length, 12);

  /* 改动层：内置表 + 自定义/覆盖/停用 → 最终生效表；派生字段不进配置 schema */
  const applied = applyEdits(POINTS, { custom: [], overrides: {}, disabled: [] }, { addrBase: 1 });
  eq('无改动时 applyEdits 仍是 162 条', applied.stats.total, 162);
  const withCustom = applyEdits(POINTS, {
    custom: [normalizePoint({ key: 'x.tmp', name: '临时', noRaw: 400, fc: 3, type: 'i16', scale: 1, rw: 'R' }, { addrBase: 1 }).point],
    overrides: {}, disabled: ['cab1.mode'],
  }, { addrBase: 1 });
  eq('加 1 条 / 停用 1 条 → 仍 162 条', withCustom.stats.total, 162);
  eq('自定义点 origin=custom', withCustom.points.find((p) => p.key === 'x.tmp').origin, 'custom');
  eq('停用点 cab1.mode 被移除', withCustom.points.some((p) => p.key === 'cab1.mode'), false);
  eq('normalizePoint 校验非法 key', normalizePoint({ key: 'bad key!', noRaw: 1 }, {}).ok, false);

  /* 在点位表页改「表内编号」→ 地址 / 表内写法 / PLC 内部地址都要跟着重算。
     踩过：这里写死 noRaw: p.noRaw，把覆盖值吃掉 —— 页面上改了地址，
     实际还在读老地址，而且显示的 4x 编号还是旧的，现场照着找错地方。 */
  const moved = applyEdits(POINTS, {
    custom: [], disabled: [], overrides: { 'zone1.tempSet': { noRaw: 360 } },
  }, { addrBase: 1 });
  const mv = moved.points.find((p) => p.key === 'zone1.tempSet');
  eq('改编号后 addr 重算（360 → 359）', mv && mv.addr, 359);
  eq('改编号后表内写法重算（4x00360）', mv && mv.no, '4x00360');
  eq('表外编号不硬编 PLC 内部地址（D 号留空）', mv && mv.plcReg, null);
  eq('改编号不改 key', mv && mv.key, 'zone1.tempSet');
  /* points / pointStats / pointEdits 是代码派生字段，绝不能进配置 schema（否则 saveUserConfig 会把 162 条 dump 进 config.json） */
  eq('SCHEMA 不登记 modbus.points', SCHEMA_BY_KEY.has('modbus.points'), false);
  eq('SCHEMA 不登记 modbus.pointStats', SCHEMA_BY_KEY.has('modbus.pointStats'), false);
}

/* ============ 17. Modbus TCP 帧编解码 ============ */
section('17. Modbus TCP —— 位解码 / 数值往返 / 响应解析 / 写守卫');
{
  /* 位解码 */
  const buf = Buffer.from([0b00000101, 0xff, 0x00, 0xff, 0x00]);
  eq('byte0 位0', bitAt(buf, 0), 1);
  eq('byte0 位1', bitAt(buf, 1), 0);
  eq('byte0 位2', bitAt(buf, 2), 1);
  eq('byte1 位8', bitAt(buf, 8), 1);
  eq('前 8 位', decodeBits(buf, 8), [1, 0, 1, 0, 0, 0, 0, 0]);
  eq('越界不崩返回 0', bitAt(Buffer.from([0xff]), 20), 0);

  /* 数值往返 */
  for (const [v, t] of [[1234, 'i16'], [-1234, 'i16'], [32767, 'i16'], [-32768, 'i16'], [65535, 'u16'], [123456, 'i32'], [1.5, 'f32']]) {
    const b2 = encodeValue(v, t, 'ABCD');
    const back = decodeValue(b2, t, 'ABCD');
    eq(`${t} ${v} 往返一致`, back === v || Math.abs(back - v) < 1e-6, true);
  }
  let threw = null; try { encodeValue(40000, 'i16'); } catch (e) { threw = e.message; }
  check('i16 越界 40000 应拒绝', /超出/.test(threw || ''), threw);
  threw = null; try { encodeValue(26.5, 'i16'); } catch (e) { threw = e.message; }
  check('非整数写 i16 应拒绝', /不是整数/.test(threw || ''), threw);

  /* 响应解析 */
  const tid = 7;
  const readFrame = withMbap(Buffer.from([0x03, 0x06, 0x00, 0x01, 0x00, 0x02, 0x00, 0x03]), tid, 1);
  const data = parseResponse(readFrame, tid, 0x03, { addr: 210, count: 3 });
  eq('读 3 寄存器数据长度', data.length, 6);
  eq('第 2 个寄存器 = 2', data.readUInt16BE(2), 2);
  const shortFrame = withMbap(Buffer.from([0x03, 0x02, 0x00, 0x01]), tid, 1);
  threw = null; try { parseResponse(shortFrame, tid, 0x03, { addr: 210, count: 3 }); } catch (e) { threw = e.message; }
  check('响应字节数不符要报错', /长度不符/.test(threw || ''), threw);
  const exFrame = withMbap(Buffer.from([0x83, 0x02]), tid, 1);
  threw = null; try { parseResponse(exFrame, tid, 0x03, null); } catch (e) { threw = e.message; }
  check('异常码 0x02 → 非法数据地址', /非法数据地址/.test(threw || ''), threw);
  const writeFrame = withMbap(Buffer.from([0x06, 0x01, 0x2c, 0x01, 0x09]), tid, 1);
  const echo = parseResponse(writeFrame, tid, 0x06, { addr: 300, value: 265 });
  eq('写回显地址 300 值 265', [echo.addr, echo.value], [300, 265]);

  /* 合并读取 */
  const segs = mergeSegments([{ addr: 0, type: 'bit' }, { addr: 1, type: 'bit' }, { addr: 10, type: 'bit' }]);
  eq('相邻位合并成一段', segs.length, 2);

  /* 写守卫（假客户端，不联网） */
  const mc = new ModbusCollector({
    modbus: {
      enabled: true, host: '127.0.0.1', port: 502, unit: 1, pollMs: 30000, timeoutMs: 500,
      points: POINTS, writeEnabled: true, doWriteEnabled: false, verifyWrite: true, addrBase: 1, boolFc: 1,
    },
  }, silentLog);
  const calls = [];
  let readBackRaw = null;
  mc.client = {
    writeRegister: async (addr, value) => { calls.push({ op: 'wreg', addr, value }); return { addr, value }; },
    writeCoil: async (addr, on) => { calls.push({ op: 'wcoil', addr, on }); return { addr, value: on ? 0xff00 : 0 }; },
    readRegisters: async (fc, addr, count) => {
      const b = Buffer.alloc(count * 2);
      b.writeInt16BE(readBackRaw === null ? (calls.at(-1)?.value ?? 0) : readBackRaw, 0);
      return b;
    },
  };

  await (async () => {
    let r = null;
    try { await mc.writePoint('cab1.current', 12.3); } catch (e) { r = e.message; }
    check('只读点位不许写', /只读/.test(r || ''), r);
    r = null; try { await mc.writePoint('cab9.nope', 1); } catch (e) { r = e.message; }
    check('未知点位给出查法', /不在点位表里/.test(r || ''), r);
    r = null; try { await mc.writePoint('zone1.freqMax', 60); } catch (e) { r = e.message; }
    check('频率 60Hz 越界拒绝', /超出表内允许范围/.test(r || ''), r);
    r = null; try { await mc.writePoint('zone1.tempSet', 'abc'); } catch (e) { r = e.message; }
    check('非数字拒绝', /不是数字/.test(r || ''), r);

    const ok = await mc.writePoint('zone1.tempSet', 26.5);
    eq('写 26.5℃ → 原始值 265', [ok.ok, ok.addr, ok.raw], [true, 300, 265]);
    eq('回读确认通过', ok.verified, true);

    readBackRaw = 270;
    const r2 = await mc.writePoint('zone1.tempSet', 26.5);
    eq('回读不一致 → ok:false', r2.ok, false);
    eq('回读不一致 → verified:false', r2.verified, false);

    mc.cfg.modbus.writeEnabled = false;
    r = null; try { await mc.writePoint('zone1.tempSet', 26); } catch (e) { r = e.message; }
    check('writeEnabled=0 拒绝写入', /已关闭/.test(r || ''), r);
    mc.cfg.modbus.writeEnabled = true;

    /* DO 只读闸：DO 区是 PLC 物理输出点，点位表里标 R（点表 R/W 只有 38 个）。
       这层口径优先于 doWriteEnabled 开关 —— 即使开关被误打开，也打不出去。 */
    const before = calls.length;
    r = null; try { await mc.writePoint('cab1.mainsOut', 1); } catch (e) { r = e.message; }
    check('DO 点位是只读，写入被拒', /只读/.test(r || ''), r);
    eq('被拒时没发报文', calls.length, before);
    mc.cfg.modbus.doWriteEnabled = true;
    r = null; try { await mc.writePoint('cab1.mainsOut', 1); } catch (e) { r = e.message; }
    check('即使打开 doWriteEnabled，DO 仍是只读（点位表口径优先）', /只读/.test(r || ''), r);
  })();
}

/* ============ 18. 联动上报：区域分组与温度上限 ============ */
section('18. 联动上报 —— 8 房间两两合并 / 上限取最大 / 温度设定仅改时写');
{
  /* 默认分组 */
  eq('默认分组 8 房 → 4 区（两两合并）',
    computeZoneGroups({ linkage: { zoneMap: '' } }), { 1: [0, 1], 2: [2, 3], 3: [4, 5], 4: [6, 7] });
  eq('自定义 zoneMap 覆盖默认',
    computeZoneGroups({ linkage: { zoneMap: '1:S1,S2,S3;2:S4,S5' } })[1], [0, 1, 2]);

  /* 温度上限归一 */
  eq('上限 26.5 合法', normalizeLimit('26.5'), { ok: true, value: 26.5 });
  eq('上限 9℃ 越界', normalizeLimit('9').ok, false);
  eq('上限 41℃ 越界', normalizeLimit('41').ok, false);

  /* syncRoomSet：8 房间 → 4 区域上限（取最大），不碰 PLC（无 modbus） */
  const L = new Linkage({
    cfg: { linkage: { enabled: true, pushLimit: false }, modbus: { writeEnabled: false } },
    modbus: null, getSlots: () => [], getLinkUp: () => true,
    log: silentLog,
    runtime: { tempLimits: {} }, saveRuntime: () => {},
  });
  const roomSet = [25, 26, 24, 25, 27, 28, 23, 24];
  const Lcfg = L.cfg;
  const groups = computeZoneGroups(Lcfg);
  const expected = {};
  for (let z = 1; z <= ZONE_COUNT; z += 1) {
    expected[z] = Math.max(...groups[z].map((i) => roomSet[i]));
  }
  const calc = {};
  groups && Object.keys(groups).forEach((z) => {
    calc[z] = Math.max(...groups[z].map((i) => roomSet[i]));
  });
  eq('8 房 → 4 区上限 = {26,25,28,24}', calc, { 1: 26, 2: 25, 3: 28, 4: 24 });

  /* aggregate：从叶子槽位取每区最高温湿度 */
  const slots = Array.from({ length: 8 }, (_, i) => ({
    sid: i + 1, temp: 20 + i, humidity: 40 + i, stale: false, empty: false,
  }));
  const agg = L.aggregate(slots);
  eq('区域1 最高温 = max(20,21) = 21', agg.get(1).maxTemp, 21);
  eq('区域4 最高温 = max(26,27) = 27', agg.get(4).maxTemp, 27);
  eq('区域1 最高湿 = max(40,41) = 41', agg.get(1).maxHum, 41);
}

/* ============ 19. 实测能耗累计 ============ */
section('19. EnergyMeter —— 功率积分 / 缺数跳过 / 跨天跨月清零 / 落盘恢复');
{
  const dirT = path.join(tmpdir(), 'hvac-energy-selftest-' + Date.now());
  const fakeValues = new Map();
  const fakeModbus = { values: fakeValues };
  for (let d = 1; d <= 8; d++) fakeValues.set('cab' + d + '.powerNow', { ok: true, value: 10 + d });

  /* 时钟注入：从 2027-01-10 08:00 起步，手动推进 */
  const T0 = Date.UTC(2027, 0, 10, 8, 0, 0);
  let clock = T0;
  const meter = new EnergyMeter({ modbus: fakeModbus, log: silentLog, dir: dirT, pollMs: 5000, now: () => clock });
  meter.start();
  check('计时器已启动（modbus 存在）', meter.timer != null);

  let r = meter.accumulate(clock);
  check('首轮只起算不累计', r.accumulated === false && r.powerSum === 116);

  clock += 30 * 60 * 1000;
  r = meter.accumulate(clock);
  check('30 分钟 @116kW → 58kWh', r.accumulated && Math.abs(meter.summary().todayUse - 58) < 1e-6);

  /* 缺一台：整轮跳过，宁少不多 */
  fakeValues.set('cab3.powerNow', { ok: false, value: null });
  clock += 60 * 1000;
  r = meter.accumulate(clock);
  check('缺一台整轮跳过', r.accumulated === false && r.reason === 'power-unavailable');
  eq('跳过时段不累计', meter.summary().todayUse, 58);

  /* 恢复轮：断档时间不计，重新起算 */
  fakeValues.set('cab3.powerNow', { ok: true, value: 13 });
  clock += 30 * 60 * 1000;
  r = meter.accumulate(clock);
  check('恢复轮重新起算（断档不计）', r.accumulated === false && r.powerSum === 116);

  clock += 30 * 60 * 1000;
  meter.accumulate(clock);
  check('恢复后继续累计 58kWh（合计 116）', Math.abs(meter.summary().todayUse - 116) < 1e-6);
  check('当月账同步', Math.abs(meter.summary().monthUse - 116) < 1e-6 && Math.abs(meter.summary().monthlyUse[0] - 116) < 1e-6);

  /* 落盘恢复：新实例从 energy.json 读回账本 */
  const meter2 = new EnergyMeter({ modbus: fakeModbus, log: silentLog, dir: dirT, pollMs: 5000, now: () => clock });
  check('重启后账本恢复', Math.abs(meter2.summary().todayUse - 116) < 1e-6);

  /* 跨天清零：跳到次日（间隔超 1h，空洞不计入） */
  clock += 24 * 3600 * 1000;
  meter.accumulate(clock);
  eq('跨天 todayUse 清零', meter.summary().todayUse, 0);
  check('跨天后日空洞不计入当月', Math.abs(meter.summary().monthUse - 116) < 1e-6);

  /* 跨月：2 月 1 日 */
  clock = Date.UTC(2027, 1, 1, 8, 0, 0);
  meter.accumulate(clock);
  eq('跨月 monthUse 清零', meter.summary().monthUse, 0);
  check('1 月的账还在 monthlyUse[0]', Math.abs(meter.summary().monthlyUse[0] - 116) < 1e-6);

  /* 跨年：monthlyUse 整组清零 */
  clock = Date.UTC(2028, 0, 5, 8, 0, 0);
  meter.accumulate(clock);
  check('跨年 monthlyUse 全部清零', meter.summary().monthlyUse.every(v => v === 0));

  meter.stop();
  check('stop 后计时器已清', meter.timer == null);
}

/* ============ 第 6 轮：告警引擎（alarm-engine.js） ============
   交付前「告警信息」那块恒等于 baseline.json 里 3 条 2025-01-15 的演示记录，
   后端从来不产生告警。这一节验：规则命中、去抖、聚合、确认、恢复归档、落盘、sim 不生成。 */
{
  const ADIR = () => mkdtempSync(path.join(tmpdir(), 'hvac-alarm-'));
  const log6 = silentLog;
  /* 默认是一份"一切正常"的快照：真实模式、PLC 已连、没有电机也没有房间 */
  const S6 = (o) => Object.assign({
    mode: 'serial', modbusEnabled: true, modbusConnected: true, modbusLastError: null,
    fans: [], zones: [],
    settings: { warnTemp: 27, alarm2Temp: 32, humidityMax: 65, co2Threshold: 1000 }
  }, o);
  const fan = (id, state) => ({ id, name: id + '号风机', state });
  const zone = (name, o) => Object.assign({ name, temp: null, humidity: null, co2: null, fault: 0 }, o);

  /** 用一份快照造引擎，并连跑两轮让它越过去抖门槛（debounceTicks=2） */
  function once(snapInit) {
    const dir = ADIR();
    const s = S6(snapInit);
    const e = new AlarmEngine({ log: log6, dir, collect: () => s, debounceTicks: 2 });
    e.evaluate();
    const firstRound = e.list().length;
    e.evaluate();
    return { e, dir, firstRound, snap: s };
  }

  /* —— 去抖 —— */
  {
    const dir = ADIR();
    const s = S6({ modbusConnected: false });
    const e = new AlarmEngine({ log: log6, dir, collect: () => s, debounceTicks: 2 });
    e.evaluate();
    eq('告警去抖：门槛 2 轮，第 1 轮不产生', e.list().length, 0);
    e.evaluate();
    eq('告警去抖：第 2 轮产生 1 条', e.list().length, 1);
  }

  /* —— PLC 链路 —— */
  {
    const { e } = once({ modbusConnected: false });
    const a = e.list()[0] || {};
    check('PLC 已启用但连不上 → 一条「通讯中断」一级预警',
      e.list().length === 1 && a.level === '一级预警' && String(a.desc).indexOf('通讯中断') >= 0,
      JSON.stringify(a));
  }
  {
    const { e } = once({ modbusEnabled: false });
    const a = e.list()[0] || {};
    check('PLC 通道未启用 → 一条「未接入」预警（而不是静默无告警）',
      e.list().length === 1 && String(a.desc).indexOf('未启用') >= 0, JSON.stringify(a));
  }

  /* —— 电机 —— */
  {
    const { e } = once({ fans: [fan('K/B1', 'unknown'), fan('H/B1', 'unknown'), fan('K/B2', 'run')] });
    const a = e.list()[0] || {};
    check('部分电机无反馈 → 只出 1 条并点名（不是每台一条）',
      e.list().length === 1 && String(a.desc).indexOf('K/B1') >= 0 && String(a.desc).indexOf('H/B1') >= 0,
      JSON.stringify(a));
  }
  {
    const { e } = once({ fans: [fan('K/B1', 'unknown'), fan('H/B1', 'unknown'), fan('K/B2', 'unknown')] });
    const a = e.list()[0] || {};
    check('全部电机无反馈 → 聚合成 1 条「全部无反馈」',
      e.list().length === 1 && String(a.desc).indexOf('全部读不到') >= 0, JSON.stringify(a));
  }
  {
    const { e } = once({ fans: [fan('K/B1', 'fault')] });
    const a = e.list()[0] || {};
    check('电机故障反馈 → 二级告警', e.list().length === 1 && a.level === '二级告警', JSON.stringify(a));
  }

  /* —— 房间阈值：只认真实数，null 一律不判 —— */
  {
    const { e } = once({ zones: [zone('站厅公共区', { temp: 33.2, humidity: 50, co2: 500 })] });
    const a = e.list()[0] || {};
    check('温度 > alarm2Temp(32) → 二级告警，val 带实测值',
      e.list().length === 1 && a.level === '二级告警' && a.val === '33.2℃', JSON.stringify(a));
  }
  {
    const { e } = once({ zones: [zone('站厅A端', { temp: 28.4, humidity: 50, co2: 500 })] });
    const a = e.list()[0] || {};
    check('温度 > warnTemp(27) 但 ≤ 32 → 一级预警',
      e.list().length === 1 && a.level === '一级预警' && String(a.desc).indexOf('一级预警') >= 0,
      JSON.stringify(a));
  }
  {
    const { e } = once({ zones: [zone('站台A端', { temp: 24, humidity: 72, co2: 500 })] });
    const a = e.list()[0] || {};
    check('湿度 > humidityMax(65) → 一级预警', e.list().length === 1 && a.val === '72.0%RH', JSON.stringify(a));
  }
  {
    const { e } = once({ zones: [zone('通道出入口', { temp: 24, humidity: 50, co2: 1280 })] });
    const a = e.list()[0] || {};
    check('CO₂ > co2Threshold(1000) → 一级预警', e.list().length === 1 && a.val === '1280ppm', JSON.stringify(a));
  }
  {
    const { e } = once({ zones: [zone('设备管理区', { fault: 1 })] });
    const a = e.list()[0] || {};
    check('温湿度都为 null 且 fault=1 → 传感器故障预警',
      e.list().length === 1 && String(a.desc).indexOf('传感器') >= 0, JSON.stringify(a));
  }
  {
    const { e } = once({ zones: [zone('安静的房间', { temp: null, humidity: null, co2: null, fault: 0 })] });
    eq('温湿度都读不到但 fault=0（未接 485 以外的正常态）→ 不产生温度类告警', e.list().length, 0);
  }

  /* —— sim 演示模式：一条都不产生 —— */
  {
    const { e } = once({
      mode: 'sim', modbusConnected: false,
      fans: [fan('K/B1', 'fault'), fan('H/B1', 'unknown')],
      zones: [zone('站厅公共区', { temp: 40, humidity: 90, co2: 3000 })]
    });
    eq('sim 演示模式：即使数据全都越界也不产生告警（没有现场硬件，凭空报异常更假）', e.list().length, 0);
  }

  /* —— 确认 / 恢复 / 归档 / 落盘 —— */
  {
    const dir = ADIR();
    const s = S6({ modbusConnected: false });
    const e = new AlarmEngine({ log: log6, dir, collect: () => s, debounceTicks: 2 });
    e.evaluate(); e.evaluate();
    const a = e.list()[0];
    check('确认：ack 命中返回 true 且条目仍在（异常本身没消失）',
      e.ack(a.id) === true && e.list().length === 1 && e.list()[0].status === 1);
    eq('确认：不存在的 id 返回 false', e.ack(999999), false);

    /* 现场痛点：点了确认、刷新后又变回未确认（旧的 overlay 方案就这样）。这里验 status 落了盘。 */
    const eReload = new AlarmEngine({ log: log6, dir, collect: () => s, debounceTicks: 1 });
    check('确认：重启后 status 仍是 1（不是"确认了刷新又变回未确认"）',
      eReload.list().length === 1 && eReload.list()[0].status === 1,
      JSON.stringify(eReload.list()));

    s.modbusConnected = true;
    e.evaluate();
    eq('恢复去抖：刚恢复第 1 轮还留着（防临界值抖动）', e.list().length, 1);
    e.evaluate();
    eq('恢复去抖：第 2 轮移出活动列表', e.list().length, 0);
    eq('恢复：写进归档（只落盘，不下发）', e.archive.length, 1);

    const saved = JSON.parse(readFileSync(path.join(dir, 'alarms.json'), 'utf8'));
    check('落盘：alarms.json 含 seq 与归档记录',
      saved && typeof saved.seq === 'number' && saved.seq >= a.id
      && Array.isArray(saved.archive) && saved.archive.length === 1,
      JSON.stringify(saved).slice(0, 200));
    eq('落盘：活动列表已空', (saved.open || []).length, 0);

    const e2 = new AlarmEngine({ log: log6, dir, collect: () => s, debounceTicks: 1 });
    eq('重启：归档读得回来', e2.archive.length, 1);
    check('重启：seq 不会回退（否则新告警 id 撞旧条，前端按 id 去重会丢掉新的）', e2.seq >= a.id, 'seq=' + e2.seq);

    /* 新的异常 → id 必须比之前大 */
    s.modbusConnected = false;
    e2.evaluate();
    const a2 = e2.list()[0] || {};
    check('重启后新告警 id 递增（不覆盖历史）', a2.id > a.id, 'id=' + a2.id + ' 旧=' + a.id);
  }

  /* —— 与 StateBuilder 的接线：谁说了算 —— */
  {
    const cfgSim6 = Object.assign({}, cfg, {
      transport: Object.assign({}, cfg.transport, { mode: 'sim' }),
      store: Object.assign({}, cfg.store, { dir: mkdtempSync(path.join(tmpdir(), 'hvac-alarm-st-')) })
    });
    const sbEmpty = new StateBuilder({ cfg: cfgSim6, log: silentLog, baselineState: BASELINE });
    sbEmpty.alarmSource = { list: () => [] };
    eq('接线：sim 模式引擎没有活动告警 → 退回基线的演示记录（画面不空着）',
      (sbEmpty.buildFull([]).alarms || []).length, (BASELINE.alarms || []).length);

    const one = { id: 901, date: '2026-10-26', time: '10:00:00', level: '一级预警', val: 'x', desc: '引擎告警', ctrl: '-', status: 0, key: 'k:1' };
    sbEmpty.alarmSource = { list: () => [one] };
    const fullSim6 = sbEmpty.buildFull([]);
    check('接线：引擎有活动告警时以引擎为准（不被基线盖掉）',
      (fullSim6.alarms || []).length === 1 && fullSim6.alarms[0].id === 901,
      JSON.stringify(fullSim6.alarms));

    const cfgReal6 = Object.assign({}, cfg, {
      transport: Object.assign({}, cfg.transport, { mode: 'serial' }),
      store: Object.assign({}, cfg.store, { dir: mkdtempSync(path.join(tmpdir(), 'hvac-alarm-st2-')) })
    });
    const sbReal6 = new StateBuilder({ cfg: cfgReal6, log: silentLog, baselineState: BASELINE });
    sbReal6.alarmSource = { list: () => [] };
    eq('接线：真实模式引擎没有告警 → 就是空列表（不再拿 2025 年的演示记录凑数）',
      (sbReal6.buildFull([]).alarms || []).length, 0);
  }
}

/* ============ 汇总 ============ */
console.log(out.join('\n'));
console.log('\n' + (fail === 0
  ? '\x1b[32m全部通过：' + pass + ' 项\x1b[0m'
  : '\x1b[31m通过 ' + pass + ' 项，失败 ' + fail + ' 项\x1b[0m'));
process.exit(fail === 0 ? 0 : 1);

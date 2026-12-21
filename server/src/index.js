/* index.js — 后端入口：装配配置 / 采集 / 状态 / Web，然后跑起来
 *
 * 数据流（单向，很好排查）：
 *   RS-485 → rtu.js 成帧 → collector.js 编排 → store.js 落库
 *          → state.js 映射成前端认识的形状 → web/server.js 经 HTTP（首帧）与 WS（增量）推出去
 *
 * 前端零改动：它照旧 GET /api/v1/state 拿全量、连 /ws 收快照，业务代码一行都不用动。
 */

import { existsSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadConfig, resolveServerPath, SERVER_ROOT, PROJECT_ROOT } from './config.js';
import { createLogger } from './logger.js';
import { LeafStore } from './acq/store.js';
import { Collector } from './acq/collector.js';
import { ChannelHub } from './acq/channels.js';
import { StateBuilder } from './state.js';
import { EnergyMeter } from './energy.js';
import { portSlots, verify as verifyMapping } from './mapping.js';
import { createWebServer } from './web/server.js';
import { DebugCtl } from './debug/ctl.js';
import { FrameLog } from './debug/framestore.js';
import { toHex } from './debug/trace.js';
import { buildPointTable, CONTROL_LOGIC, AMBIGUOUS, TYPOS, KNOWN_GAPS, RESERVED_WINDOWS, DEVICES } from './modbus/points.js';
import { loadEdits, applyEdits, saveEdits, normalizePoint } from './modbus/pointstore.js';
import { ModbusCollector } from './modbus/collector.js';
import { Linkage } from './modbus/linkage.js';
import { CabinetStore } from './cabinets.js';
import { AlarmEngine } from './alarm-engine.js';
import { AutoControl } from './auto-control.js';
import { recoverFromBackup } from './cfgstore.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const BASELINE = path.join(here, '..', 'baseline.json');

function loadBaseline() {
  if (!existsSync(BASELINE)) {
    throw new Error('缺少 server/baseline.json。请先执行：node server/tools/gen-baseline.mjs');
  }
  const j = JSON.parse(readFileSync(BASELINE, 'utf8'));
  if (!j || !j.state) throw new Error('server/baseline.json 格式不对（缺 state 字段）');
  return j.state;
}

/** 用系统默认浏览器打开页面。三种平台各走各的命令，失败只记日志不影响服务 */
function openBrowser(url, log) {
  try {
    const p = process.platform;
    const cmd = p === 'win32' ? ['cmd', ['/c', 'start', '', url]]
      : p === 'darwin' ? ['open', [url]]
        : ['xdg-open', [url]];
    const child = spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    child.on('error', e => log.debug('[系统] 自动打开浏览器失败：' + e.message));
  } catch (e) {
    log.debug('[系统] 自动打开浏览器失败：' + e.message);
  }
}

function banner(lines) {
  const w = Math.max(...lines.map(l => visibleLen(l))) + 4;
  const bar = '─'.repeat(w);
  return ['┌' + bar + '┐', ...lines.map(l => '│  ' + l + ' '.repeat(w - visibleLen(l) - 2) + '│'), '└' + bar + '┘'].join('\n');
}
/** 中文字符按 2 列宽算，否则对齐会歪 */
function visibleLen(s) {
  let n = 0;
  for (const ch of s) n += /[\u1100-\uffff]/.test(ch) ? 2 : 1;
  return n;
}

async function main() {
  let cfg = loadConfig();
  const log = createLogger(cfg);

  (cfg.__warnings || []).forEach(w => log.warn('[配置] ' + w));

  /* ★ config.json 解析失败时**绝不能**以出厂默认站起来：出厂默认 transport.mode='sim'，
     服务会拿内置模拟数据对外，现场看到的是"接上了"，实际一条真数据都没有。
     先试着用最新一份备份自动恢复（坏文件留成 .bad 保证据）；备份也不行就明确停机 ——
     宁可停服务，也不要以模拟数据对外服务。停机原因写进日志，看门狗拉起后会再报一次。 */
  if (cfg.__configError) {
    const r = recoverFromBackup();
    if (!r.ok) {
      log.error('[配置] ' + cfg.__configError.file + ' 已损坏（' + cfg.__configError.message + '），' +
        '且自动恢复失败（' + r.reason + '）：拒绝以出厂默认（transport.mode=sim）对外服务，服务立即退出。' +
        '请修好或删除该文件后重启。');
      process.exit(1);
    }
    log.warn('[配置] ' + cfg.__configError.file + ' 已损坏（' + cfg.__configError.message + '），' +
      '已留证为 ' + cfg.__configError.file + '.bad，并用备份 ' + r.name + ' 自动恢复');
    cfg = loadConfig();
    (cfg.__warnings || []).forEach(w => log.warn('[配置] ' + w));
    if (cfg.__configError) {
      log.error('[配置] 备份 ' + r.name + ' 本身也解析不了（' + cfg.__configError.message + '）：' +
        '拒绝以出厂默认（transport.mode=sim）对外服务，服务立即退出。');
      process.exit(1);
    }
    if (log.setLevel) log.setLevel(cfg.log.level);
  }

  const baselineState = loadBaseline();

  /* 顺序表自检：风柜 / 电机 / 房间名写错，在这里一次性报出来 */
  const mapCheck = verifyMapping(cfg, baselineState);
  const problems = mapCheck.problems || [];
  if (problems.length) {
    problems.forEach(p => log.error('[映射] ' + p));
    log.warn('[映射] 顺序表有问题，上屏数据可能错位；请检查 server/config.json 的 mapping 段');
  }
  if ((mapCheck.renamed || []).length) {
    log.info('[映射] 房间名已自定义 ' + mapCheck.renamed.length + ' 个（' +
      mapCheck.renamed.join('、') + '），以 config.mapping.zones 为准；' +
      '改完名已打开的大屏页面要刷新（F5）才会换成新房间表');
  }

  const store = new LeafStore(cfg, log);
  /* 多渠道编排：cfg.channels 配了启用的渠道 → 每条一个 Collector 写同一个 store；
     没配 → 与老版本完全一致的单 Collector。对外接口一样，下游不用改。 */
  /* ★ r9d 模拟维度解耦：cfg.sim.leaves=true 时「叶子」走内置模拟从站，但 PLC 通道
     （modbus）与显示层不受影响 —— 顶栏 PLC 徽标照常显示在线/离线。用一份浅拷贝 cfg
     只覆盖 transport.mode 给采集器；全局 cfg 原样传给 state / energy-view（它们按
     sim.plc 各自判定）。sim.leaves 标了 restart:true，改完重启生效，浅拷贝的引用
     快照没有热更新问题。 */
  const simLeaves = (cfg.transport && cfg.transport.mode) === 'sim' || cfg.sim?.leaves === true;
  const simPlc = (cfg.transport && cfg.transport.mode) === 'sim' || cfg.sim?.plc === true;
  const leafCfg = simLeaves && (cfg.transport && cfg.transport.mode) !== 'sim'
    ? { ...cfg, transport: { ...cfg.transport, mode: 'sim' } }
    : cfg;
  const collector = new ChannelHub({ cfg: leafCfg, log, store });
  if (collector.multi) {
    const chLines = collector.list.map((c, i) => {
      const d = c.cfg.transport;
      const tgt = d.mode === 'tcp'
        ? ('TCP ' + ((d.tcp && d.tcp.host) || '?') + ':' + ((d.tcp && d.tcp.port) || '?'))
        : d.mode === 'serial'
          ? ('串口 ' + c.cfg.serial.port + ' @ ' + c.cfg.serial.baudRate)
          : '内置模拟从站';
      return '           ' + (i + 1) + '. ' + (c.chName || '通道' + (i + 1)) +
        ' · ' + tgt + ' · S# 偏移 +' + c.sidBase;
    });
    log.info('[渠道] 多渠道模式：' + collector.list.length + ' 条渠道并行采集，' +
      '叶子 S# 按渠道偏移（第 N 条 = N×1000 + 原始 S#），映射表按"渠道 1 全部 → 渠道 2 全部"排序');
    chLines.forEach(l => log.info(l));
  }
  /* 风柜增删的改动层（data/cabinets.json）：与点位表同一套「内置表 + 改动层」模型。
     现场点「新增风柜」落这里，重启不丢；基线 baseline.json 永远不动。 */
  const cabinetStore = new CabinetStore({
    cfg, log,
    /* leafCount 只是"文件不存在时"的兜底上限；清洗时以 cfg.leaves.count 现算为准
       （见 cabinets.js 的 leafMax）—— 运行中改「上屏叶子数」后新增风柜才不会被误判越界 */
    leafCount: cfg.leaves.count | 0,
    plcCount: DEVICES.length
  });
  if (cabinetStore.added().length || cabinetStore.removed().length) {
    log.info('[风柜] 改动层已加载：新增 ' + cabinetStore.added().length +
      ' 台，移除 ' + cabinetStore.removed().length + ' 台（' + cabinetStore.file + '）');
  }
  const state = new StateBuilder({ cfg, log, baselineState, cabinetStore });

  /* Modbus TCP 通道（后端 → PLC）：点位表内置（points.js）+ 可持久化改动层（pointstore.js）。
     现场加设备 / 改地址 / 停用某个点都落 data/modbus-points.json，不用改代码重发包。 */
  const pointEdits = loadEdits();
  const applyPoints = (edits) => {
    /* ★ 内置点位表按**当前配置**重建一次，而不是直接用模块加载时那份 POINTS：
       POINTS 是 buildPointTable() 无参构造的（地址基址 1、布尔量 FC01 写死），
       以前这里只把 addrBase 交给 applyEdits，于是 config.modbus.boolFc 从头到尾没有生效 ——
       设置页把「布尔量功能码」从 1 改成 2，实际请求还是 FC01。现场这类 PLC 会整段回
       非法功能，点位全红却查不到原因。现在按 cfg 重建，boolFc / addrBase 都以配置为准。 */
    const baseTable = buildPointTable({
      addrBase: cfg.modbus.addrBase,
      boolFc: cfg.modbus.boolFc,
    });
    const applied = applyEdits(baseTable, edits || pointEdits, { addrBase: cfg.modbus.addrBase });
    cfg.modbus.points = applied.points;
    cfg.modbus.pointStats = applied.stats;
    cfg.modbus.pointEdits = edits || pointEdits;
    return applied;
  };
  applyPoints(pointEdits);
  const modbus = cfg.modbus.enabled
    ? new ModbusCollector(cfg, log)
    : null;
  /* ★ 把 PLC 采集器交给状态组装器：buildPatch 据此把 PLC 的功率/频率/电流
     按「点位表设备名 ↔ 电机编号」映射进 fans（K/B3 → 5:K/B3），前端零改动就能显示真实功率。
     未启用 modbus 时保持 null，电气量一个字段都不推。 */
  if (modbus) state.modbus = modbus;

  /* 实测能耗累计：按 PLC 功率积分成 kWh（todayUse / monthUse / monthlyUse），
     落 data/energy.json，GET /api/v1/energy/summary 给前端 —— 替代"出厂演示数组"。
     PLC 未启用时实例照样创建（source: 'none'），前端拉到的只是零账本。 */
  const energy = new EnergyMeter({
    cfg, modbus, log,
    dir: resolveServerPath(cfg.store.dir || 'data'),
    pollMs: cfg.modbus.pollMs || 5000
  });
  energy.start();

  /* 群控总逻辑 · 自动调频策略引擎：按房间温度/CO₂ 自动调区域给定频率。
     写通道复用 ModbusCollector.writePoint（带回读校验）；引擎默认停止，
     在「功能设置 → 自动调频策略（群控）」页开启。 */
  const auto = new AutoControl({
    cfg, modbus, store, collector, log,
    dir: resolveServerPath(cfg.store.dir || 'data'),
    writePoint: modbus ? ((key, value) => modbus.writePoint(key, value, { verify: true })) : null,
  });
  auto.start();

  /* 温湿度联动上报（后端 → PLC）：定时把区域最高温湿度写给 PLC。
     温度上限持久化在 data/client-state.json 的 runtime.tempLimits（跨重启保留）。 */
  const runtime = { tempLimits: {} };
  /* ★ 走 state 的"私有 overlay"入口落盘：mergeOverlay 只认 CLIENT_KEYS，
     __tempLimits 被白名单直接丢掉 —— 于是 linkage 日志里那句"重启后仍保留"是假的，
     温度上限从来没落过盘。私有入口不进白名单、也不跟着全量发给前端。 */
  const saveRuntime = () => {
    try { state.setPrivateOverlay('__tempLimits', runtime.tempLimits); } catch (e) { /* 忽略 */ }
  };
  /* 从 overlay 恢复上次设的温度上限 */
  try {
    const saved = state.overlay.__tempLimits;
    if (saved && typeof saved === 'object') runtime.tempLimits = { ...saved };
  } catch (e) { /* 忽略 */ }

  const linkage = new Linkage({
    cfg, modbus, log, runtime, saveRuntime,
    getSlots: () => store.slots(),
    getLinkUp: () => collector.linkUp,
  });

  /* 调试台：手动 / 自动轮询开关 + 报文轨迹。默认 auto，进程重启一定回到 auto */
  const debug = new DebugCtl({ collector, log, idleMs: 600000, traceMax: 1000 });
  /* 回包存档：每一帧收发原样落 data/frames-日期.ndjson，默认保留 1 天（debug.traceKeepDays）。
     与内存轨迹（1000 条、重启即清）互补 —— 现场"上午出现过一次的怪回包下午还要查"就靠这份。 */
  const frames = new FrameLog({ cfg, log });
  collector.on('trace', e => {
    let note = e.exception ? ('从站异常 0x' + (e.code == null ? '?' : e.code.toString(16))) : (e.attempt ? ('第 ' + e.attempt + ' 次重试') : '');
    /* 超时前收到的半截帧：调试台要能看见"回了几个字节、断在哪" */
    if (e.dir === 'timeout' && e.partialBytes) note += (note ? ' · ' : '') + '超时前已收 ' + e.partialBytes + ' 字节半截帧';
    /* 监听模式（被动收）：标注这帧是设备主动上来的，不是本机请求的应答 */
    if (e.listen) note = (e.raw ? '监听 · 原始 ' + (e.rawBytes || 0) + ' 字节不成帧' : '监听收到') + (note ? ' · ' + note : '');
    debug.trace.push(e.dir, {
      fc: e.fc,
      hex: toHex(e.frame),
      note: e.ch ? ('(' + e.ch + ') ' + note) : note
    });
    frames.append({ dir: e.dir, fc: e.fc, hex: toHex(e.frame), note, ch: e.ch || null });
  });

  const getSlots = () => store.slots();

  collector.on('data', d => {
    log.debug('[采集] 本轮 ' + d.count + ' 片，耗时 ' + d.latencyMs + 'ms');
    pushIfChanged();
  });
  collector.on('error', () => { /* 周期性错误在 start() 的循环里已经打过日志了 */ });

  const web = createWebServer({
    cfg, log, store, collector, state, baselineState, debug, modbus, linkage, energy, frames,
    auto,
    pointEdits, applyPoints, cabinetStore,
    pointMeta: { CONTROL_LOGIC, AMBIGUOUS, TYPOS, KNOWN_GAPS, RESERVED_WINDOWS },
    getSlots,
    /**
     * 把刚落盘的配置热应用到正在跑的东西上。
     * 以前只有串口参数变了才应用一次，其余一律"等重启" —— 现场改个轮询周期也看不到变化，
     * 就以为设置页坏了。现在除了监听地址/端口、目录这类启动时就定死的东西，都当场生效。
     */
    applyConfig() {
      for (const c of collector.list) {
        if (c.master) {
          const o = c.master.opts;
          o.slaveId = c.cfg.serial.slaveId;
          o.timeoutMs = cfg.poll.timeoutMs;
          o.retry = cfg.poll.retry;
          o.frameGapMs = cfg.poll.frameGapMs;
          o.discardEcho = c.cfg.serial.discardEcho;
        }
      }
      /* 运行时端口表重建：state.ports（叶子 ↔ 风口绑定、电机 ↔ PLC 设备）只在
         rebuildTopology() 里算 —— 构造时一次，风柜增删后一次。改完 mapping.cabinets
         不重建的话，保存回的是"已热生效"，下一份全量却还在用旧绑定（改了不生效）。
         这个调用是幂等的，重建完下面 pushIfChanged() 会把新的风口温度推出去。 */
      state.rebuildTopology();
      /* 日志级别 */
      if (log.setLevel) log.setLevel(cfg.log.level);
      /* WebSocket 心跳间隔 */
      if (web && web.ws && web.ws.setHeartbeat) web.ws.setHeartbeat(cfg.push.heartbeatMs);
      /* 推送周期：改了要按新间隔重排定时器 */
      restartPushTimer();
      /* 立刻推一帧，让页面马上看到新配置的结果（比如叶子数 / 映射变了） */
      pushIfChanged();
    }
  });

  /** 推送定时器：改了 push.intervalMs 就重建一个 */
  let pushTimer = null;
  function restartPushTimer() {
    if (pushTimer) clearInterval(pushTimer);
    pushTimer = setInterval(pushIfChanged, Math.max(200, cfg.push.intervalMs));
  }

  /** 房间表变了之后，还拿着旧表（没刷新过）的页面数；变了才提醒一次 */
  let staleStamp = -1;

  /** 只在快照有变化时才推（契约 §3：只推变化测点，不要整包全量刷） */
  function pushIfChanged() {
    try {
      const diff = state.buildDiff(getSlots());
      if (!diff) return 0;

      /* 房间是按名字合并的增量：对"还拿着旧房间表"的页面推新房名，
         只会让它多出一行（旧行删不掉）。所以这类页面先把 zones 抠掉，
         等它刷新页面、拉过全量（markFresh）之后再恢复。 */
      let stale = 0;
      const vary = diff.zones ? (c) => {
        if (c.rosterStamp === state.rosterStamp) return null;
        stale++;
        const d = Object.assign({}, diff);
        delete d.zones;
        return Object.keys(d).length ? { type: 'snapshot', data: d } : false;
      } : undefined;

      const n = web.ws.broadcast({ type: 'snapshot', data: diff }, vary);
      if (stale && staleStamp !== state.rosterStamp) {
        staleStamp = state.rosterStamp;
        log.warn('[映射] 房间表（mapping.zones）已改：还有 ' + stale + ' 个页面拿着旧房间表，' +
          '已暂停给它们推房间数值（避免房间行翻倍）；这些页面刷新（F5）后自动恢复');
      }
      return n;
    } catch (e) {
      log.warn('[推送] ' + e.message);
      return 0;
    }
  }

  const addr = await web.listen();
  const host = cfg.server.host === '0.0.0.0' ? '127.0.0.1' : cfg.server.host;
  const url = 'http://' + host + ':' + addr.port + '/';

  /* 告警引擎（第 6 轮）：按实测数据判定「现在有哪些异常」，替代基线里那 3 条 2025-01-15 的演示记录。
     判定输入是现算的（电机状态走 buildPatch、房间走 buildZones），只读，不改任何状态、不落盘。
     sim 演示模式引擎不产生告警，此时 state.buildFull 会退回基线的演示记录（与能耗同一口径）。 */
  const alarmEngine = new AlarmEngine({
    log,
    dir: resolveServerPath(cfg.store.dir || 'data'),
    /* 温度告警按「持续时长」判定，与页面文案一致（一级 5 分钟 / 二级 10 分钟）。
       其它规则（湿度 / CO₂ / 电机 / 链路）仍按 3 个评估周期去抖。 */
    warnHoldMs: 5 * 60 * 1000,
    alarmHoldMs: 10 * 60 * 1000,
    /* 降到恢复温度以下还要持续 5 分钟才算恢复，与页面「低温恢复：持续 5 分钟」一致 */
    resolveHoldMs: 5 * 60 * 1000,
    collect() {
      const slots = getSlots();
      const patch = state.buildPatch(slots);
      const stats = (modbus && modbus.stats) || null;
      return {
        mode: simPlc ? 'sim' : cfg.transport.mode,
        modbusEnabled: !!modbus,
        modbusConnected: !!(stats && stats.connected),
        modbusLastError: stats ? stats.lastError : null,
        fans: patch.fans || [],
        /* 「变频运行反馈=1 但功率持续 0」的疑点（由 ModbusCollector 每轮统计，连续 N 轮才进来） */
        motorSuspects: modbus ? modbus.suspectList() : [],
        zones: state.buildZones(slots),
        /* 一帧数据都没采到时（刚启动 / 串口还没通）不判"传感器故障" */
        hasData: Array.isArray(slots) && slots.some((L) => L && !L.empty),
        /* 阈值取「基线 + 客户端改过的」：设置页改完 warnTemp 不该等重启才生效 */
        settings: Object.assign({}, state.baseline.settings || {}, state.overlay.settings || {})
      };
    }
  });
  alarmEngine.onRaise = (alarm) => {
    /* 前端 onEvent 收到 kind='alarm' 会把它插进列表（第 6 轮改成按 id upsert） */
    try { web.ws.broadcast({ type: 'event', data: { kind: 'alarm', alarm } }); } catch (e) { /* 没有客户端就算了 */ }
  };
  alarmEngine.onResolve = (alarm) => {
    /* 恢复的告警要从大屏上消失，否则"已经好了"的异常会一直挂在列表里 */
    try { web.ws.broadcast({ type: 'event', data: { kind: 'alarm-resolve', id: alarm.id } }); } catch (e) { /* 同上 */ }
  };
  state.alarmSource = alarmEngine;
  alarmEngine.start(3000);

  /* 静态产物自检：dist 缺文件是"白屏"最常见的原因，启动时就报出来 */
  {
    const idx = path.join(web.staticRoot, 'index.html');
    if (!existsSync(idx)) {
      log.error('[静态] 找不到 ' + idx + '，页面会白屏！请在项目根目录执行 npm run build');
    } else {
      const assetsDir = path.join(web.staticRoot, 'assets');
      /* match[0] 是 "assets/index-xxxx.js"（带目录），拼接时要用它，不能只用文件名 */
      const bundle = existsSync(assetsDir)
        ? readFileSync(idx, 'utf8').match(/assets\/(index-[^"']+\.js)/)
        : null;
      const rel = bundle ? bundle[0] : '';
      if (!rel || !existsSync(path.join(web.staticRoot, rel))) {
        log.error('[静态] index.html 引用的入口 bundle 不存在，页面会白屏！请重新 npm run build');
      } else {
        log.info('[静态] dist 自检通过：index.html + ' + rel);
      }
    }
  }

  const ports = portSlots(cfg);
  /* 数据来源三态：以前非 serial 一律写"模拟数据"，tcp 模式下这句是假的（页面显示的是网关透传的真数据） */
  const tm = cfg.transport.mode;
  const tcpCfg = cfg.transport.tcp || {};
  const tcpAddr = (tcpCfg.host || '192.168.1.100') + ':' + (Number(tcpCfg.port) || 8899);
  const mode = tm === 'serial' ? ('真实串口 ' + cfg.serial.port)
    : tm === 'tcp' ? ('TCP 透传 ' + tcpAddr)
      : '内置模拟从站（未接硬件）';

  log.info('\n' + banner([
    '微风智冷 · 空调小系统 后端服务已启动',
    '',
    '前端地址   ' + url,
    '数据来源   ' + (collector.multi
      ? ('多渠道 ' + collector.list.length + ' 条（明细见下方 [渠道] 日志）')
      : mode),
    '串口参数   ' + cfg.serial.port + ' · ' + cfg.serial.baudRate + ' ' +
      cfg.serial.dataBits + cfg.serial.parity[0].toUpperCase() + cfg.serial.stopBits +
      ' · 从站 ' + cfg.serial.slaveId,
    '轮询周期   ' + cfg.poll.intervalMs + 'ms · 超时 ' + cfg.poll.timeoutMs + 'ms · 重试 ' + cfg.poll.retry + ' 次',
    '叶子       ' + cfg.leaves.count + ' 片 · 排序 ' + (cfg.leaves.sort === 'sid' ? '按 S# 升序' : '先节点后 S#'),
    '映射       ' + ports.length + ' 个风口 · ' + (cfg.mapping.zones || []).length + ' 个房间',
    '推送周期   ' + cfg.push.intervalMs + 'ms（只推变化）',
    '',
    tm === 'serial'
      ? '接线不通先对调 A/B 再试'
      : tm === 'tcp'
        ? '★ 网关不通时页面数据会一直超时（先 ping 通 ' + tcpAddr + '，再核端口与波特率）'
        : '★ 当前未接真实串口，页面显示的是模拟数据'
  ]));

  collector.start();

  /* Modbus TCP 通道 + 温湿度联动上报：启用了才起，互不干扰 */
  if (modbus) modbus.start();
  if (linkage) linkage.start();

  /* 一体机场景：服务起来后自动把大屏打开，不用人工敲地址 */
  if (cfg.server.openBrowser) openBrowser(url, log);

  /* 定时兜底：即使采集端这一个周期没数据，超时判定（stale）也要及时反映到页面上 */
  restartPushTimer();

  let closing = false;
  async function shutdown(sig) {
    if (closing) return;
    closing = true;
    log.info('[系统] 收到 ' + sig + '，正在退出…');
    clearInterval(pushTimer);
    try { await collector.stop(); } catch (e) { /* 忽略 */ }
    try { modbus && modbus.stop(); } catch (e) { /* 忽略 */ }
    try { linkage && linkage.stop(); } catch (e) { /* 忽略 */ }
    try { await web.close(); } catch (e) { /* 忽略 */ }
    log.info('[系统] 已退出');
    process.exit(0);
  }
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  /* 未捕获异常之后进程内部状态已经不可信：继续跑就是"半死着对外服务"（采集停、页面数字
     不动，现场还会以为是硬件问题）。记完日志直接退出，把恢复交给看门狗 / 页面上的重启按钮。
     unhandledRejection 保持只记日志 —— 那里有已知可恢复的场景（某一次请求失败之类）。 */
  process.on('uncaughtException', e => {
    log.error('[系统] 未捕获异常，进程即将退出（需重启服务）：' + (e && e.stack ? e.stack : e));
    process.exit(1);
  });
  process.on('unhandledRejection', e => log.error('[系统] 未处理的 Promise 拒绝：' + (e && e.stack ? e.stack : e)));

  log.info('[系统] server 根目录 ' + SERVER_ROOT + ' · 项目根 ' + PROJECT_ROOT);
}

main().catch(e => {
  console.error('[启动失败] ' + (e && e.stack ? e.stack : e));
  process.exit(1);
});

/* transport.js — 传输层：真实串口 / TCP 透传（串口服务器）/ 内置模拟从站
 *
 * 三种模式通过 config.transport.mode 切换：
 *   'serial' 接真机 RS-485（走 serialport 原生模块）
 *   'tcp'    TCP 透传网关（串口服务器 / DTU）：线变成网线，帧还是同一套 0x41/0x42/0x43 RTU，
 *            网关只当字节管道。RtuMaster 的帧解析本来就是为串口字节流写的（流式扫描 + CRC），
 *            TCP 的粘包 / 半包天然兼容，协议层、超时重试、帧间隔全部原样复用。
 *   'sim'    内置一个虚拟从站，按同一套协议栈回包（没硬件也能跑通整条链路、也能做回归测试）
 *
 * 三者对上层（rtu.js）暴露完全相同的接口：open/close/write/isOpen + data/error/close 事件。
 */

import { EventEmitter } from 'node:events';
import {
  FC_LEAF_DATA, FC_LEAF_TABLE, FC_NODE_TABLE,
  parseLeafData, reqLeafData, respException, respLeafData, respLeafTable, respNodeTable
} from '../protocol/frames.js';
import { withCrc } from '../protocol/crc.js';
import { applyOverrides, loadOverrides } from '../sim-leaves.js';
import { resolveServerPath } from '../config.js';

/* ---------------- 真实串口 ---------------- */

async function createSerialTransport(cfg, log) {
  const s = cfg.serial;
  let SerialPort;
  try {
    ({ SerialPort } = await import('serialport'));
  } catch (e) {
    throw new Error('serialport 模块加载失败（请先在 server/ 目录执行 npm install）：' + e.message);
  }

  const t = new EventEmitter();
  t.isOpen = false;
  t.kind = 'serial';
  let sp = null;

  t.open = () => new Promise((resolve, reject) => {
    if (sp && sp.isOpen) return resolve();
    try {
      sp = new SerialPort({
        path: s.port,
        baudRate: s.baudRate,
        dataBits: s.dataBits,
        stopBits: s.stopBits,
        parity: s.parity,
        autoOpen: false,
        lock: true
      });
    } catch (e) {
      return reject(new Error('打开串口 ' + s.port + ' 失败：' + e.message));
    }

    let settled = false;
    sp.on('data', d => t.emit('data', d));
    sp.on('error', e => { log.warn('[串口] ' + e.message); t.emit('error', e); if (!settled) { settled = true; reject(e); } });
    sp.on('close', () => { t.isOpen = false; t.emit('close'); });

    sp.open(err => {
      if (err) { settled = true; return reject(new Error('打开串口 ' + s.port + ' 失败：' + err.message)); }
      settled = true;
      t.isOpen = true;
      log.info('[串口] 已打开 ' + s.port + ' · ' + s.baudRate + ' ' + s.dataBits + s.parity[0].toUpperCase() + s.stopBits);
      resolve();
    });
  });

  t.close = () => new Promise(resolve => {
    if (!sp || !sp.isOpen) { t.isOpen = false; return resolve(); }
    sp.close(() => { t.isOpen = false; resolve(); });
  });

  t.write = buf => { if (sp && sp.isOpen) sp.write(buf); else throw new Error('串口未打开'); };
  t.describe = () => ({
    kind: 'serial',
    port: s.port,
    baudRate: s.baudRate,
    frame: s.dataBits + s.parity[0].toUpperCase() + s.stopBits,
    slaveId: cfg.serial.slaveId
  });

  return t;
}

/* ---------------- TCP 透传（串口服务器 / DTU） ---------------- */

/* 连接建立超时：局域网网关正常 <100ms，黑洞 IP 却要卡操作系统 SYN 重传窗口（约 21s）。
   取 5s 是保守值：既不会误杀慢网关，也不会让采集端傻等 21 秒。 */
const TCP_CONNECT_TIMEOUT_MS = 5000;

/* keepAlive 首次探测前的空闲时长：网关断电重启后本机是"发得出去、收不到"的半开连接，
   内核要靠 keepAlive 才能把它判死。10s 对局域网够用，也不会给正常轮询的连接添噪音。 */
const TCP_KEEPALIVE_IDLE_MS = 10000;

/* 应用层空闲判据的检查周期 */
const TCP_IDLE_CHECK_MS = 5000;

async function createTcpTransport(cfg, log) {
  const net = await import('node:net');
  const tc = (cfg.transport && cfg.transport.tcp) || {};
  const host = String(tc.host || '192.168.1.100');
  const port = Number(tc.port) || 8899;

  const t = new EventEmitter();
  t.isOpen = false;
  t.kind = 'tcp';
  let sock = null;
  let gen = 0;          /* 建链代次：每次 open +1，上一代的回调不再对状态生效 */
  let closed = false;   /* close() 之后置 true：迟到的 connect 回调不许把 isOpen 再置回 true */
  /* 半开连接自愈：keepAlive 只在链路"没在发数据"时才探头，而采集端每个轮询周期都在发请求，
     光靠它判不出半开 —— 再加一条应用层判据：还在发请求、却连着 idleMs 收不到一个字节，
     就按半开处理，主动断开，交给既有 close → reopenMs 重连路径。 */
  let lastRxAt = Date.now();
  let lastTxAt = 0;
  let idleTimer = null;
  const idleMs = () => Math.max(30000, 6 * (Number(cfg.poll && cfg.poll.intervalMs) || 5000));
  const stopIdleWatch = () => { if (idleTimer) { clearInterval(idleTimer); idleTimer = null; } };

  t.open = () => new Promise((resolve, reject) => {
    if (sock && t.isOpen) return resolve();     /* 已经连着：原样返回，不动代次 */
    /* 上一次建链没成 / 半途留下的旧 socket 必须先清掉：留着它，它迟到的 close 事件
       会把刚建好的新连接标成"已断开"，旧监听也可能把旧数据回灌进新连接。 */
    if (sock) {
      const old = sock;
      sock = null;
      try { old.destroy(); } catch (err) { /* 忽略：本来就是要丢掉它 */ }
      try { old.removeAllListeners(); } catch (err) { /* 忽略 */ }
      /* 解绑之后旧 socket 再冒出一个 error 就没监听了，EventEmitter 会抛未捕获异常，挂个空监听吞掉 */
      old.on('error', () => { /* 旧 socket 的迟到错误已无归属 */ });
    }
    const myGen = ++gen;
    closed = false;
    let settled = false;
    let connectTimer = null;
    const clearConnectTimer = () => { if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; } };
    const sk = new net.Socket();                /* 引用本代 socket，回调里不去碰可能已被换掉的 sock */
    sock = sk;
    sk.setNoDelay(true);                    /* RTU 都是小帧，禁掉 Nagle 避免网关攒包引入额外延迟 */
    sk.setKeepAlive(true, TCP_KEEPALIVE_IDLE_MS);   /* 半开连接让内核也能判死（Windows 默认再探 10 次） */
    sk.on('data', d => { lastRxAt = Date.now(); t.emit('data', d); });
    sk.on('error', e => {
      clearConnectTimer();
      log.warn('[TCP] ' + host + ':' + port + ' ' + e.message);
      t.emit('error', e);
      if (!settled) { settled = true; reject(e); }
    });
    /* 迟到的 close 只对它自己那一代生效：既不把新连接的 isOpen 抹掉，也不误报一次断开 */
    sk.on('close', () => {
      clearConnectTimer();
      if (myGen !== gen) return;
      stopIdleWatch();
      t.isOpen = false;
      t.emit('close');
    });
    sk.connect(port, host, () => {
      if (closed || myGen !== gen) {            /* close() 之后（或已被新 open 顶掉）：这次回调一律不生效 */
        settled = true;
        clearConnectTimer();
        try { sk.destroy(); } catch (err) { /* 忽略 */ }
        return reject(new Error('TCP 连接 ' + host + ':' + port + ' 在建立完成前已被关闭'));
      }
      settled = true;
      clearConnectTimer();
      t.isOpen = true;
      lastRxAt = Date.now();
      /* 半开判据：还在发请求（lastTxAt 是新的）却连着 idleMs 收不到字节 → 主动断开等重连 */
      stopIdleWatch();
      idleTimer = setInterval(() => {
        if (!t.isOpen) return;
        const now = Date.now();
        if (now - lastTxAt > idleMs()) return;      /* 这段时间没发过请求：链路只是闲着，不算死 */
        if (now - lastRxAt <= idleMs()) return;     /* 还有回包：链路活着 */
        log.warn('[TCP] ' + host + ':' + port + ' 已 ' + Math.round((now - lastRxAt) / 1000) +
          's 收不到任何字节（仍在发请求），判定连接半开，主动断开重连');
        stopIdleWatch();
        try { sock.destroy(); } catch (err) { /* 忽略：后面的 close 事件会走既有重连路径 */ }
      }, TCP_IDLE_CHECK_MS);
      if (idleTimer.unref) idleTimer.unref();       /* 后台看门狗不该拖住进程退出 */
      log.info('[TCP] 已连接透传网关 ' + host + ':' + port + '（从站地址 ' + cfg.serial.slaveId + '）');
      resolve();
    });
    /* 连不通的网关地址会一直卡在操作系统 SYN 重传窗口（约 21 秒），这期间既没 error 也没 close，
       reopenMs 那套重连逻辑根本轮不到 —— 自己给一个连接建立超时，超时按既有失败路径（reject）处理。 */
    connectTimer = setTimeout(() => {
      connectTimer = null;
      if (settled) return;
      settled = true;
      /* close() 之后、或已被新一次 open 顶掉的这一代：不按"超时故障"报，也不再对外发 error
         （发了会让 RtuMaster 把新连接上的在途请求全打断）。这个定时器必须留着 —— 上面那条
         连接回调可能永远不会来，它是这一次 open 的唯一收尾者，清掉它会让调用方永久挂住。 */
      const stale = closed || myGen !== gen;
      const e = new Error('TCP 连接 ' + host + ':' + port + (stale
        ? ' 在建立完成前已被关闭'
        : ' 超时（' + TCP_CONNECT_TIMEOUT_MS + 'ms 未建立）'));
      log.warn('[TCP] ' + e.message);
      /* 有些调用点（自检里的裸 transport）此刻还没挂 error 监听，无监听时 emit('error') 会抛异常 */
      if (!stale && t.listenerCount('error')) t.emit('error', e);
      try { sk.destroy(); } catch (err) { /* 忽略：连接本来就没建成 */ }
      reject(e);
    }, TCP_CONNECT_TIMEOUT_MS);
  });

  t.close = () => new Promise(resolve => {
    closed = true;
    stopIdleWatch();
    if (sock) { sock.destroy(); sock = null; }
    t.isOpen = false;
    resolve();
  });

  t.write = buf => {
    if (sock && t.isOpen) { lastTxAt = Date.now(); sock.write(buf); }
    else throw new Error('TCP 透传未连接 ' + host + ':' + port);
  };

  t.describe = () => ({ kind: 'tcp', host, port, slaveId: cfg.serial.slaveId });
  return t;
}

/* ---------------- 内置模拟从站 ---------------- */

/** 叶子初值：取自协议文档的实测抓包（S1~S7），S8 补一个同量级的 */
const SIM_SEED = [
  { co2: 467, temp: 29.8, humidity: 54.8, hb: 82 },
  { co2: 554, temp: 29.8, humidity: 55.7, hb: 116 },
  { co2: 480, temp: 29.9, humidity: 53.8, hb: 84 },
  { co2: 451, temp: 29.9, humidity: 52.6, hb: 84 },
  { co2: 529, temp: 29.9, humidity: 55.5, hb: 120 },
  { co2: 505, temp: 29.9, humidity: 55.4, hb: 109 },
  { co2: 562, temp: 29.9, humidity: 55.7, hb: 83 },
  { co2: 470, temp: 29.7, humidity: 54.0, hb: 90 }
];

async function createSimTransport(cfg, log) {
  /* ⚠ cfg.simulate 会被 PUT /api/v1/config 整块替换掉（Object.assign 换的是引用），
     所以这里必须每次现取，不能把 sim 缓成常量 —— 否则改了 jitter 也不生效。 */
  const sim = () => cfg.simulate || {};
  const count = Math.max(1, Math.min(255, sim().leafCount | 0 || 8));
  const nodes = (sim().nodes && sim().nodes.length ? sim().nodes : [17, 18, 21, 24]).map(n => n & 0xff);
  const addr = cfg.serial.slaveId & 0xff;
  const baud = cfg.serial.baudRate || 9600;

  /* 叶子模型：S# 从 1 连续编号，轮转挂到各节点下。
     base* 是各片的固定基准，漂移只在基准上下浮动 —— 别把偏移累加进去，否则温度会一路爬。
     建完先应用「叶子数据自定义」覆盖（data/sim-leaves.json，功能设置 → 运行设置页可编辑），
     覆盖的是 base*，漂移仍围绕用户值浮动；enabled=false 的片从在册表剔除（模拟探头掉线）。 */
  const leaves = [];
  for (let i = 0; i < count; i++) {
    const seed = SIM_SEED[i % SIM_SEED.length];
    leaves.push({
      sid: i + 1,
      node: nodes[i % nodes.length],
      battery: sim().batteryMode === 'zero' ? 0 : 88 - (i % 5),
      baseCo2: seed.co2 + i * 3,
      baseTemp: Number((seed.temp + (i % 3) * 0.1).toFixed(1)),
      baseHum: Number((seed.humidity + (i % 4) * 0.2).toFixed(1)),
      co2: seed.co2 + i * 3,
      temp: Number((seed.temp + (i % 3) * 0.1).toFixed(1)),
      humidity: Number((seed.humidity + (i % 4) * 0.2).toFixed(1)),
      hb: seed.hb,
      __disabled: false
    });
  }
  try {
    applyOverrides(leaves, loadOverrides(resolveServerPath(cfg.store.dir || 'data')));
  } catch (e) {
    log.warn('[模拟] 叶子自定义数据应用失败（用内置默认值）：' + e.message);
  }

  const t = new EventEmitter();
  t.isOpen = false;
  t.kind = 'sim';
  let driftTimer = null;

  const tick = () => {
    const p = sim().jitter === false ? 0 : 1;
    const wob = (amp) => (Math.random() - 0.5) * 2 * amp * p;
    leaves.forEach((L) => {
      if (L.__disabled) return;
      /* 在基准值上下浮动，而不是累加 —— 累加会让温度/湿度单向跑偏 */
      L.co2 = Math.max(400, Math.round(L.baseCo2 + wob(6)));
      L.temp = Number(Math.min(45, Math.max(-10, L.baseTemp + wob(0.25))).toFixed(1));
      L.humidity = Number(Math.min(99, Math.max(20, L.baseHum + wob(0.5))).toFixed(1));
      L.hb = (L.hb + 1) & 0xff;
      if (sim().batteryMode !== 'zero' && sim.batteryMode !== 'fixed') {
        /* 电量缓慢下降，留个下限 1%（0 在协议里是"未接"，别让模拟器自己走到未接） */
        L.battery = Math.max(1, Math.min(100, L.battery + (Math.random() < 0.02 ? -1 : 0)));
      }
    });
  };
  /* 心跳与漂移每 3 秒走一次，让前端看得出数据在动 */
  driftTimer = setInterval(tick, 3000);
  t.__stopDrift = () => { if (driftTimer) clearInterval(driftTimer); driftTimer = null; };

  const visible = () => leaves.filter(L => !L.__disabled);
  const nodeSet = new Set(visible().map(L => L.node));
  const leafMap = new Map(visible().map(L => [L.sid, L.node]));

  /* 回包延时按字节数折算，让模拟链路的时序跟真机接近（协议 §10 的时序表） */
  const wireDelay = (len) => Math.max(3, (len * 10 / baud) * 1000);

  const reply = (buf) => {
    if (!t.isOpen) return;
    if (sim().offline) return;                                   // 模拟掉线：一个字都不回
    if (sim().dropRate && Math.random() < sim().dropRate) return;  // 模拟丢包：走超时重试
    setTimeout(() => { if (t.isOpen) t.emit('data', Buffer.from(buf)); }, wireDelay(buf.length));
  };

  t.open = async () => {
    t.isOpen = true;
    log.warn('[模拟] 未接真实串口，当前使用内置模拟从站（' + count + ' 片叶子 / 节点 ' +
      [...nodeSet].map(n => '0x' + n.toString(16)).join(' ') + '）');
    setTimeout(() => t.emit('open'), 0);
  };
  t.close = async () => { t.isOpen = false; t.__stopDrift(); t.emit('close'); };

  t.write = (req) => {
    const f = Buffer.from(req);
    if (f.length < 4) return;                                  // 帧长不对：不回（跟真机行为一致）
    if (f[0] !== addr) return;                                 // 地址不是我的：不回

    const payload = f.subarray(0, f.length - 2);
    const crcCalc = withCrc(payload);
    if (!crcCalc.equals(f)) return;                            // CRC 错：不回

    const fc = f[1];
    if (fc === FC_NODE_TABLE) return reply(respNodeTable(addr, nodeSet));
    if (fc === FC_LEAF_TABLE) return reply(respLeafTable(addr, leafMap));

    if (fc === FC_LEAF_DATA) {
      if (f.length !== 7) return reply(respException(addr, fc, 0x03));   // 请求长度不对
      const startSid = f[2] === 0 ? 1 : f[2];                            // 填 0 按 1 处理
      const qty = f[3];
      const node = f[4];
      if (qty > 100) return reply(respException(addr, fc, 0x03));        // 数量 > 100
      if (startSid > 255) return reply(respException(addr, fc, 0x02));   // 起始 S# 越界

      let list = visible().filter(L => L.sid >= startSid && (node === 0 || L.node === node))
        .sort((a, b) => a.sid - b.sid);
      if (qty > 0) list = list.slice(0, qty);
      return reply(respLeafData(addr, list));
    }
    /* 没实现的功能码 */
    return reply(respException(addr, fc, 0x01));
  };

  t.describe = () => ({
    kind: 'sim',
    leafCount: count,
    nodes: [...nodeSet],
    note: '内置模拟从站，未接真实串口'
  });

  t.__leaves = leaves;
  /* 热应用覆盖后调用：在册表（0x42/0x43）按 enabled 变化重建 */
  t.__rebuildTables = () => {
    nodeSet.clear();
    leafMap.clear();
    visible().forEach(L => {
      nodeSet.add(L.node);
      leafMap.set(L.sid, L.node);
    });
  };
  return t;
}

/* ---------------- 工厂 ---------------- */

export async function createTransport(cfg, log) {
  const mode = cfg.transport && cfg.transport.mode;
  if (mode === 'serial') return createSerialTransport(cfg, log);
  if (mode === 'tcp') return createTcpTransport(cfg, log);
  return createSimTransport(cfg, log);
}

/** 列出本机串口（给健康检查与现场排障用） */
export async function listSerialPorts() {
  try {
    const { SerialPort } = await import('serialport');
    const list = await SerialPort.list();
    return list.map(p => ({
      path: p.path,
      manufacturer: p.manufacturer || '',
      serialNumber: p.serialNumber || '',
      pnpId: p.pnpId || '',
      vendorId: p.vendorId || '',
      productId: p.productId || ''
    }));
  } catch (e) {
    return [];
  }
}

export { parseLeafData, reqLeafData };

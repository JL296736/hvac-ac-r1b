/* collector.js — Modbus TCP 定时采集器 + 点位写入
 *
 * 到点了 → 组读请求 → 等回包 → 解析 → 存下来。要控制 → 查点位表 → 校验 → 换算 → 写寄存器 → 回读。
 *
 * 现场要点：
 *   1. 合并读取：连续地址合成几段批量读，PLC 怕高频请求。
 *   2. 布尔量按位拆（bitAt）。
 *   3. 失败保留上值，标 ok=false 并记原因（"数据旧了"不是"变成 0"）。
 *   4. 失败退避：最多 5 秒试一次，日志节流。
 *   5. 写要过五道闸：只读点位 / 写开关 / 数值范围 / 原始值位宽 / 写后回读。
 */

import {
  ModbusTcpClient,
  FC_READ_COILS,
  FC_READ_DISCRETE,
  MAX_REGS_PER_READ,
  regsOf,
  decodeValue,
  bitAt,
} from './tcp.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MERGE_GAP = 8;

/** 点位 → 接口/页面看到的一行 */
export function describePoint(p, v) {
  return {
    key: p.key,
    name: p.name ?? null,
    group: p.group ?? null,
    device: p.device ?? null,
    deviceTag: p.deviceTag ?? null,
    zone: p.zone ?? null,
    no: p.no ?? null,
    noRaw: p.noRaw ?? null,
    addr: p.addr,
    fc: p.fc,
    type: p.type,
    scale: p.scale ?? 1,
    unit: p.unit ?? '',
    rw: p.rw ?? 'R',
    labels: p.labels ?? null,
    wordOrder: p.wordOrder ?? 'ABCD',
    min: p.min ?? null,
    max: p.max ?? null,
    remark: p.remark ?? null,
    preset: p.preset ?? null,
    plcAddr: p.plcAddr ?? null,
    plcReg: p.plcReg ?? null,
    note: p.note ?? null,
    origin: p.origin ?? 'builtin',
    value: v?.value ?? null,
    raw: v?.raw ?? null,
    ok: Boolean(v?.ok),
    at: v?.at ? new Date(v.at).toISOString() : null,
    error: v?.error ?? null,
  };
}

const BIT_FCS = new Set([FC_READ_COILS, FC_READ_DISCRETE]);

export function mergeSegments(points, maxCount = 100) {
  maxCount = Math.max(1, Math.min(MAX_REGS_PER_READ, Number(maxCount) || 100));
  const items = points
    .map((p) => ({ start: p.addr, count: regsOf(p.type) }))
    .sort((a, b) => a.start - b.start);

  const segs = [];
  for (const it of items) {
    const last = segs[segs.length - 1];
    const itEnd = it.start + it.count - 1;
    if (last && it.start <= last.start + last.count - 1 + MERGE_GAP) {
      const newEnd = Math.max(last.start + last.count - 1, itEnd);
      const newCount = newEnd - last.start + 1;
      if (newCount <= maxCount) {
        last.count = newCount;
        continue;
      }
    }
    segs.push({ start: it.start, count: it.count });
  }
  return segs;
}

export class ModbusCollector {
  /** key → { value, raw, at, ok, error } */
  values = new Map();
  /** 疑点：反馈说在运行、功率却持续为 0 —— dev → { dev, tag, n, power, since } */
  suspects = new Map();
  stats = {
    rounds: 0, ok: 0, fail: 0, timeouts: 0, reads: 0, writes: 0,
    lastOkAt: null, lastWriteAt: null, lastError: null, points: 0,
    connected: false, host: null, port: null, unit: null, pollMs: null,
    writeEnabled: false, doWriteEnabled: false, writable: 0, doWritable: 0, failStreak: 0,
  };

  constructor(cfg, log) {
    this.cfg = cfg;
    this.log = log;
    this.stopped = false;
    this.failStreak = 0;
    const m = cfg.modbus;
    /* 台达 AS 系列的 Modbus TCP 单次 FC3 最多读 100 个寄存器，101 起直接回
       「从站设备故障」——合并段上限默认压到 100，可用 config.modbus.maxReadRegs 调。 */
    this.maxReadRegs = Math.max(1, Math.min(MAX_REGS_PER_READ, Number(m.maxReadRegs) || 100));
    this.stats.host = m.host;
    this.stats.port = m.port;
    this.stats.unit = m.unit;
    this.stats.pollMs = m.pollMs;
    this.stats.points = m.points.length;
    this.stats.writeEnabled = Boolean(m.writeEnabled);
    this.stats.writable = m.points.filter((p) => (p.rw ?? 'R') === 'R/W').length;
    this.stats.doWriteEnabled = Boolean(m.doWriteEnabled);
    this.stats.doWritable = m.doWriteEnabled ? m.points.filter((p) => p.group === 'do').length : 0;
    /* 「反馈运行、功率为 0」这个疑点要连续多少轮才出声（默认 12 轮：5s 轮询约 1 分钟）。
       可在 config.modbus.suspectRounds 调；调小更快报，代价是启动瞬间会误报一次。 */
    this.suspectRounds = Math.max(1, Number(m.suspectRounds) || 12);
    /* 设备号 → 设备名（告警文案用，如 1 → 1:K/B1） */
    this.devTags = {};
    for (const p of m.points) {
      const mt = /^cab(\d+)\./.exec(String(p.key || ''));
      if (mt && p.deviceTag && !this.devTags[mt[1]]) this.devTags[mt[1]] = p.deviceTag;
    }
    this.client = new ModbusTcpClient({
      host: m.host,
      port: m.port,
      unit: m.unit,
      timeoutMs: m.timeoutMs,
      log,
    });
  }

  async pollOnce() {
    const points = this.cfg.modbus.points;
    const byFc = new Map();
    for (const p of points) {
      if (!byFc.has(p.fc)) byFc.set(p.fc, []);
      byFc.get(p.fc).push(p);
    }

    let anyOk = false;
    let firstErr = null;

    for (const [fc, pts] of byFc) {
      const isBit = BIT_FCS.has(fc);
      for (const seg of mergeSegments(pts, this.maxReadRegs)) {
        let data;
        try {
          data = isBit
            ? await this.client.readBits(fc, seg.start, seg.count)
            : await this.client.readRegisters(fc, seg.start, seg.count);
          this.stats.reads += 1;
        } catch (e) {
          if (!firstErr) firstErr = e.message;
          for (const p of pts) {
            if (p.addr < seg.start || p.addr + regsOf(p.type) > seg.start + seg.count) continue;
            const prev = this.values.get(p.key);
            this.values.set(p.key, {
              value: prev?.value ?? null,
              raw: prev?.raw ?? null,
              at: prev?.at ?? null,
              ok: false,
              error: e.message,
            });
          }
          continue;
        }

        for (const p of pts) {
          const span = regsOf(p.type);
          const off = p.addr - seg.start;
          if (p.addr < seg.start || off + span > seg.count) continue;
          try {
            let raw;
            if (p.type === 'bit') {
              raw = bitAt(data, off);
            } else {
              const slice = data.subarray(off * 2, off * 2 + span * 2);
              raw = decodeValue(slice, p.type, p.wordOrder);
            }
            const value = Number((raw * p.scale).toFixed(3));
            if (p.type === 'bit' && raw !== 0 && raw !== 1) {
              throw new Error(`布尔量解出 ${raw}（应为 0/1），位偏移可能不对`);
            }
            this.values.set(p.key, {
              value,
              raw,
              at: Date.now(),
              ok: true,
              error: null,
            });
            anyOk = true;
          } catch (e) {
            const prev = this.values.get(p.key);
            this.values.set(p.key, {
              value: prev?.value ?? null,
              raw: prev?.raw ?? null,
              at: prev?.at ?? null,
              ok: false,
              error: `解析失败：${e.message}`,
            });
            if (!firstErr) firstErr = e.message;
          }
        }
      }
    }

    this._updateSuspects();
    this.stats.rounds += 1;
    this.stats.connected = this.client.connected;
    this.stats.timeouts = this.client.stats_timeouts ?? 0;
    if (anyOk) {
      this.stats.ok += 1;
      this.stats.lastOkAt = new Date().toISOString();
      this.stats.lastError = null;
      if (this.failStreak > 0) {
        this.log.info('[采集-Modbus] Modbus TCP 已恢复通讯');
        this.failStreak = 0;
      }
    } else {
      this.stats.fail += 1;
      this.stats.lastError = firstErr ?? '本轮没读到任何点位';
      this.failStreak += 1;
      if (this.failStreak <= 3 || this.failStreak % 20 === 0) {
        this.log.warn(`Modbus TCP 读取失败（连续 ${this.failStreak} 轮）：${this.stats.lastError}`);
      }
      this.client.close();
    }
    this.stats.failStreak = this.failStreak;
  }

  /* --------------------------- 疑点判据 --------------------------- */

  /**
   * 「变频运行反馈 = 1，但输出功率连续为 0」—— 现场最常见的假数据组合。
   *
   * 为什么单列一条：VFD 的"运行"是硬触点信号（PLC 的 DI 读到 1），而电流/频率/功率
   * 是 PLC 轮询 VFD 的 485 才有的（MODRW 指令）。触点动作了、485 没通，就会出现
   * 「反馈说在运行、功率 0.00 kW、累计电量也是 0」——画面自洽性被破坏，值班最容易误判。
   *
   * 只看 runVfd（变频运行反馈）：工频运行时 VFD 本来就停着，功率 0 是正常的；
   * 工频/变频两个反馈只要有一个读失败（ok=false）就不判（读不到 ≠ 为 0）。
   * 连续 suspectRounds 轮命中才报，恢复（反馈变 0 / 功率有值 / 读失败）立刻清掉。
   */
  _updateSuspects() {
    const POWER_EPS = 0.05;   // kW：低于这个值视为"没在出力"
    for (let dev = 1; dev <= 8; dev++) {
      const key = 'cab' + dev;
      const run = this.values.get(key + '.runVfd');
      const pw = this.values.get(key + '.powerNow');
      const isRun = !!(run && run.ok && run.value === 1);
      const pwOk = !!(pw && pw.ok && typeof pw.value === 'number' && isFinite(pw.value));
      const cur = this.suspects.get(key);
      if (isRun && pwOk && pw.value <= POWER_EPS) {
        if (!cur) this.suspects.set(key, { dev, tag: this.devTags[String(dev)] || ('设备' + dev), n: 1, power: pw.value, since: Date.now() });
        else { cur.n += 1; cur.power = pw.value; }
      } else if (cur) {
        this.suspects.delete(key);
      }
    }
  }

  /** 达到门槛的疑点（告警引擎每 3s 来取一次） */
  suspectList() {
    const out = [];
    for (const s of this.suspects.values()) {
      if (s.n >= this.suspectRounds) out.push({ dev: s.dev, tag: s.tag, rounds: s.n, power: s.power, since: s.since });
    }
    return out.sort((a, b) => a.dev - b.dev);
  }

  /* --------------------------- 写点位 --------------------------- */

  pointDef(key) {
    const p = (this.cfg.modbus.points || []).find((x) => x.key === String(key));
    if (!p) {
      throw new Error(`点位「${key}」不在点位表里。可 GET /api/v1/modbus/points 查全部 key（如 zone1.tempSet）`);
    }
    return p;
  }

  async writePoint(key, value, { verify } = {}) {
    const m = this.cfg.modbus;
    const p = this.pointDef(key);
    const label = `${p.no} ${p.name || key}（${key}）`;

    if ((p.rw ?? 'R') !== 'R/W') {
      throw new Error(`点位 ${label} 在点位表里是只读（${p.rw ?? '未声明，按只读处理'}），不能写`);
    }
    if (!m.writeEnabled) {
      throw new Error('写点位已关闭（config.modbus.writeEnabled=0）：当前只读。要下发控制参数请先打开它并重启');
    }
    if (p.group === 'do' && !m.doWriteEnabled) {
      throw new Error(
        `点位 ${label} 属于 DO 输出区（物理输出点），写它会直接操设备、绕开 PLC 连锁逻辑。` +
          '当前已被安全开关挡住（config.modbus.doWriteEnabled=0）。' +
          '确认需要远程启停、且 PLC 侧有硬件级故障闭锁后，把它改成 1 并重启',
      );
    }

    if (p.type === 'bit') {
      const on = value === true || value === 1 || value === '1' || value === 'on';
      const off = value === false || value === 0 || value === '0' || value === 'off';
      if (!on && !off) throw new Error(`点位 ${label} 是布尔量，只能写 0/1（收到「${value}」）`);
      const t0 = Date.now();
      let echo;
      try {
        echo = await this.client.writeCoil(p.addr, on);
      } catch (e) {
        throw new Error(`写入 ${label} 失败：${e.message}`);
      }
      this.values.set(p.key, { value: on ? 1 : 0, raw: on ? 1 : 0, at: Date.now(), ok: true, error: null });
      this.noteWrite(p, on ? 1 : 0, on ? 1 : 0);
      return {
        ok: true, key: p.key, name: p.name, no: p.no, addr: p.addr,
        wrote: on ? 1 : 0, raw: on ? 1 : 0, echo: echo?.value, verified: true, ms: Date.now() - t0,
      };
    }

    const num = Number(value);
    if (!Number.isFinite(num)) throw new Error(`点位 ${label} 的写入值「${value}」不是数字`);
    if (typeof p.min === 'number' && num < p.min) {
      throw new Error(`点位 ${label} 写入值 ${num}${p.unit || ''} 低于表内允许范围（${p.min}~${p.max}${p.unit || ''}），已拒绝`);
    }
    if (typeof p.max === 'number' && num > p.max) {
      throw new Error(`点位 ${label} 写入值 ${num}${p.unit || ''} 超出表内允许范围（${p.min}~${p.max}${p.unit || ''}），已拒绝`);
    }

    const raw = Math.round(num / (p.scale || 1));
    if (raw < -32768 || raw > 32767) {
      throw new Error(
        `点位 ${label} 写入值 ${num} 换算成原始值 ${raw} 后超出 16 位有符号范围（-32768~32767）；` +
          `系数 ${p.scale}，表内该点位最大只能表示 ${(32767 * p.scale).toFixed(2)}${p.unit || ''}`,
      );
    }

    const t0 = Date.now();
    let echo;
    try {
      echo = await this.client.writeRegister(p.addr, raw);
    } catch (e) {
      throw new Error(`写入 ${label} 失败：${e.message}`);
    }
    const ms = Date.now() - t0;

    const doVerify = verify === undefined ? m.verifyWrite !== false : Boolean(verify);
    let readBack = null;
    let verified = null;
    let verifyError = null;
    if (doVerify) {
      try {
        await sleep(60);
        const buf = await this.client.readRegisters(0x03, p.addr, 1);
        readBack = decodeValue(buf, p.type, p.wordOrder);
        verified = readBack === raw;
        if (!verified) {
          verifyError =
            `回读不一致：写 ${raw}（${num}${p.unit || ''}），读回 ${readBack}` +
            `（${Number((readBack * (p.scale || 1)).toFixed(3))}${p.unit || ''}）——` +
            '可能被 PLC 内部逻辑改回去了，或地址错位一格';
        }
      } catch (e) {
        verifyError = `写成功但回读失败：${e.message}`;
      }
    }

    const ok = verified !== false;
    this.values.set(p.key, {
      value: ok ? Number((raw * (p.scale || 1)).toFixed(3)) : Number((num).toFixed(3)),
      raw: ok ? raw : readBack,
      at: Date.now(),
      ok,
      error: verifyError,
    });
    this.noteWrite(p, num, raw);

    return {
      ok, key: p.key, name: p.name, no: p.no, addr: p.addr,
      wrote: num, unit: p.unit || '', raw, scale: p.scale,
      echo: echo?.value, readBack, verified, verifyError, ms,
      error: ok ? null : verifyError,
    };
  }

  noteWrite(p, value, raw) {
    this.stats.writes += 1;
    this.stats.lastWriteAt = new Date().toISOString();
    this.log.info(`Modbus 写入 ${p.no} ${p.name || p.key} = ${value}（原始值 ${raw}）`);
  }

  async start() {
    const m = this.cfg.modbus;
    const writable = m.points.filter((p) => (p.rw ?? 'R') === 'R/W').length;
    this.log.info(
      `Modbus TCP 已启用：${m.host}:${m.port} 单元 ${m.unit}，${m.points.length} 个点位` +
        `（只读 ${m.points.length - writable} / 可写 ${writable}），周期 ${m.pollMs}ms，` +
        `写点位${m.writeEnabled ? '已允许' : '已关闭'}，` +
        `DO 输出区（${m.points.filter((p) => p.group === 'do').length} 个）` +
        `${m.doWriteEnabled ? '可写（注意：写它会直接启停风机）' : '只读（要启停请开 config.modbus.doWriteEnabled）'}`,
    );
    while (!this.stopped) {
      const t0 = Date.now();
      await this.pollOnce();
      const wait = this.stats.lastError ? Math.min(m.pollMs, 5000) : m.pollMs;
      await sleep(Math.max(200, wait - (Date.now() - t0)));
    }
  }

  stop() {
    this.stopped = true;
    this.client.close();
  }

  /** 纯数据视图（key → {value, at, ok, error}） */
  plain() {
    const out = {};
    for (const [k, v] of this.values) {
      out[k] = { value: v.value, at: v.at, ok: v.ok, error: v.error };
    }
    return out;
  }

  describePoints() {
    return (this.cfg.modbus.points || []).map((p) => describePoint(p, this.values.get(p.key)));
  }
}

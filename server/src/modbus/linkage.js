/* linkage.js — 温湿度联动上报（后端 → PLC）
 *
 * 负责：定时从 485 探头读到温湿度 → 算每个区域的最高值 → 按约定寄存器写给 PLC。
 * 不负责：任何控制判断。降频 / 启停 / 连锁全部在 PLC 侧完成。
 * 后端只是"把测到的数报给 PLC"，报完之后一个数也不参与控制。
 *
 * 通信角色：
 *   PLC  = Modbus TCP 服务端（Server / Slave），监听 192.0.2.10:502
 *   后端 = Modbus TCP 客户端（Client / Master），主动读写
 *
 * 寄存器映射（写入方向）：
 *   区域最高温度  B1=4x00291  B2=4x00293  B3=4x00295  A=4x00297
 *   区域最高湿度  B1=4x00292  B2=4x00294  B3=4x00296  A=4x00298
 *   温度上限      B1=4x00301  B2=4x00308  B3=4x00315  A=4x00322（控制温度设置，仅用户改动时写）
 *
 * 三条底线：
 *   1. 数据不可信就不写（485 链路断了，快照是旧数，写下去 PLC 会拿旧温度控制）。
 *   2. 某个区域没有在线探头时只跳该区域，不用别的区域的数、也不用 0 顶替。
 *   3. 温度上限只有用户改的时候才写，定时上报只读、一个字不改。
 *
 * ★ 区域映射（与雷同项目一致，用户确认"按风柜/房间顺序两两合并"）：
 *   8 个房间（叶子槽位 0..7）→ 4 个区域：区域1←槽0+1、区域2←槽2+3、区域3←槽4+5、区域4←槽6+7。
 *   每区域取两个房间的最高温 / 最高湿度。
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r1 = (v) => (v === null || v === undefined ? null : Math.round(v * 10) / 10);
const r0 = (v) => (v === null || v === undefined ? null : Math.round(v));

export const ZONE_COUNT = 4;
export const ZONE_TAGS = { 1: 'K、H/B1', 2: 'K、H/B2', 3: 'K、H/B3', 4: 'K、H/A' };

export const LIMIT_MIN_C = 10;
export const LIMIT_MAX_C = 40;
export const DEFAULT_LIMIT_C = 27;

const SCALE = 0.1;

const NO_MAX_TEMP = (zone) => 291 + (zone - 1) * 2;
const NO_MAX_HUM = (zone) => 292 + (zone - 1) * 2;
const NO_TEMP_SET = (zone) => 301 + (zone - 1) * 7;

function pduAddr(cfg, no) {
  const base = cfg?.modbus?.addrBase === 0 ? 0 : 1;
  return no - base;
}

/** 温度上限校验 + 归一（接口 / 页面 / 自测同一套口径） */
export function normalizeLimit(value) {
  const n = Number(String(value ?? '').trim());
  if (!Number.isFinite(n)) return { ok: false, error: `温度上限「${value}」不是数字` };
  const v = Math.round(n * 10) / 10;
  if (v < LIMIT_MIN_C || v > LIMIT_MAX_C) {
    return { ok: false, error: `温度上限 ${v}℃ 超出允许范围 ${LIMIT_MIN_C}~${LIMIT_MAX_C}℃` };
  }
  return { ok: true, value: v };
}

/**
 * 槽位 → 区域分组。默认两两合并：区域 i ← 槽位 [2i-2, 2i-1]。
 * 可在 config.linkage.zoneMap 里用 "1:S1,S2;2:S3,S4" 覆盖（S 编号 = 槽位下标 + 1）。
 */
export function computeZoneGroups(cfg) {
  const raw = String(cfg?.linkage?.zoneMap ?? '').trim();
  const groups = {};
  if (raw) {
    /* 形如 1:S1,S2;2:S3,S4 —— 键是区域号，值是 S 编号列表（S1 起算） */
    for (const part of raw.split(';')) {
      const m = part.match(/^(\d+)\s*:\s*(.+)$/);
      if (!m) continue;
      const z = Number(m[1]);
      const ss = m[2].split(',').map((s) => Number(String(s).trim().replace(/^S/i, '')));
      if (Number.isInteger(z) && z >= 1 && z <= ZONE_COUNT) {
        groups[z] = ss.filter((n) => Number.isInteger(n) && n >= 1).map((n) => n - 1);
      }
    }
  }
  /* 没配的区域用默认两两合并兜底 */
  for (let z = 1; z <= ZONE_COUNT; z++) {
    if (!groups[z]) groups[z] = [z * 2 - 2, z * 2 - 1];
  }
  return groups;
}

export class Linkage {
  constructor({ cfg, modbus, getSlots, getLinkUp, log, runtime, saveRuntime }) {
    this.cfg = cfg;
    this.modbus = modbus ?? null;
    this.getSlots = getSlots ?? (() => []);
    this.getLinkUp = getLinkUp ?? (() => true);
    this.log = log;
    this.runtime = runtime;
    this.saveRuntime = saveRuntime;
    this.stopped = false;
    this.failStreak = 0;
    this.stats = {
      enabled: Boolean(cfg?.linkage?.enabled),
      reportMs: cfg?.linkage?.reportMs ?? 10000,
      rounds: 0,
      writes: 0,
      fails: 0,
      lastOkAt: null,
      lastError: null,
      lastReason: null,
      failStreak: 0,
    };
    this.zones = new Map();
    for (let z = 1; z <= ZONE_COUNT; z += 1) {
      this.zones.set(z, {
        zone: z,
        tag: ZONE_TAGS[z],
        members: [],
        maxTemp: null,
        maxHum: null,
        lastWriteAt: null,
        lastRaw: null,
        lastError: null,
        lastRawHum: null,
        online: 0,
      });
    }
  }

  /* --------------------------- 温度上限 --------------------------- */

  limits() {
    const src = this.runtime?.tempLimits ?? {};
    const out = {};
    for (let z = 1; z <= ZONE_COUNT; z += 1) {
      const v = Number(src[z] ?? src[String(z)]);
      out[z] = Number.isFinite(v) ? Math.round(v * 10) / 10 : DEFAULT_LIMIT_C;
    }
    return out;
  }

  /** 用户从页面上改温度上限 —— 唯一的写入口 */
  setLimit(zone, value) {
    const chk = normalizeLimit(value);
    if (!chk.ok) return { ok: false, error: chk.error };

    const targets = zone === 'all' || Number(zone) === 0 ? [1, 2, 3, 4] : [Number(zone)];
    for (const z of targets) {
      if (!Number.isInteger(z) || z < 1 || z > ZONE_COUNT) {
        return { ok: false, error: `区域号 ${zone} 不在 1~${ZONE_COUNT} 之间` };
      }
    }

    this.runtime.tempLimits = this.runtime.tempLimits ?? {};
    for (const z of targets) this.runtime.tempLimits[z] = chk.value;
    this.saveRuntime?.();

    this.log.info(`温度上限已设置：区域 ${targets.join('、')} = ${chk.value}℃（由前端参数设置修改，重启后仍保留）`);
    return { ok: true, limits: this.limits(), changed: targets, value: chk.value, pushed: null };
  }

  /** 把某区域温度上限下发到 PLC 的「控制温度设置」，走正规写点位路（六道闸 + 台账） */
  async pushLimit(zone, value) {
    if (!this.modbus) return { ok: false, skipped: true, reason: 'Modbus 通道未启用' };
    const key = `zone${zone}.tempSet`;
    try {
      const r = await this.modbus.writePoint(key, value);
      return {
        ok: Boolean(r.ok),
        key,
        no: r.no,
        addr: r.addr,
        raw: r.raw,
        readBack: r.readBack,
        verified: r.verified,
        error: r.ok ? null : r.verifyError ?? r.error ?? null,
      };
    } catch (e) {
      return { ok: false, key, error: e.message };
    }
  }

  /**
   * 前端改了 8 房间温度设定（roomSet）后回写：把 8 房间两两合并成 4 区域，
   * 每区域取两个房间的上限（最大值）作为该区域的「控制温度设置」，写进 PLC。
   *
   * 这是前端「参数设置」页改温度的唯一后端入口 —— 只有这条路写 PLC 的 tempSet，
   * 定时上报绝不碰它（底线三）。
   *
   * @param {number[]} roomSet 8 个房间的温度设定值（℃）
   */
  async syncRoomSet(roomSet) {
    if (!Array.isArray(roomSet)) return { ok: false, error: 'roomSet 需要是数组' };
    const groups = computeZoneGroups(this.cfg);
    const results = [];
    for (let z = 1; z <= ZONE_COUNT; z += 1) {
      const idxs = groups[z] ?? [];
      const vals = idxs
        .map((i) => Number(roomSet[i]))
        .filter((n) => Number.isFinite(n));
      if (!vals.length) {
        results.push({ zone: z, ok: false, skipped: true, error: '该区域没有对应的房间设定值' });
        continue;
      }
      /* 上限 = 区域内各房间设定值的最大值（用户说"前端设好的上限"） */
      const limit = Math.max(...vals);
      /* 先记录（跨重启保留），再下发 */
      this.runtime.tempLimits = this.runtime.tempLimits ?? {};
      this.runtime.tempLimits[z] = Math.round(limit * 10) / 10;
      this.saveRuntime?.();

      let pushed = null;
      if (this.cfg.linkage?.pushLimit && this.cfg.modbus?.writeEnabled && this.modbus) {
        pushed = await this.pushLimit(z, Math.round(limit * 10) / 10);
      }
      results.push({ zone: z, value: Math.round(limit * 10) / 10, pushed });
    }
    const okAll = results.every((r) => r.pushed ? r.pushed.ok : r.skipped === true);
    this.log.info(`前端温度设定已回写：区域上限 ${results.map((r) => `${r.zone}=${r.value ?? '—'}℃`).join('、')}`);
    return { ok: true, results, limits: this.limits() };
  }

  /* --------------------------- 探头 → 区域 --------------------------- */

  /** 从叶子槽位快照聚合出每区域最高温湿度 */
  aggregate(slots) {
    const leaves = Array.isArray(slots) ? slots : [];
    const groups = computeZoneGroups(this.cfg);

    for (let z = 1; z <= ZONE_COUNT; z += 1) {
      const idxs = groups[z] ?? [];
      const members = idxs.map((i) => {
        const L = leaves[i];
        const dead = !L || L.empty || L.stale || (L.temp === null && L.humidity === null);
        return {
          index: i,
          s: L ? L.sid : 0,
          name: L ? `房间 ${i + 1}` : `槽位 ${i + 1}`,
          temp: dead || L.temp === null ? null : r1(L.temp),
          hum: dead || L.humidity === null ? null : r0(L.humidity),
          status: dead ? 'offline' : 'ok',
        };
      });
      const temps = members.filter((m) => m.status === 'ok' && m.temp !== null).map((m) => m.temp);
      const hums = members.filter((m) => m.status === 'ok' && m.hum !== null).map((m) => m.hum);

      const rec = this.zones.get(z);
      rec.members = members;
      rec.maxTemp = temps.length ? Math.max(...temps) : null;
      rec.maxHum = hums.length ? Math.max(...hums) : null;
      rec.online = members.filter((m) => m.status === 'ok').length;
    }
    return this.zones;
  }

  /* --------------------------- 上报一轮 --------------------------- */

  async reportOnce() {
    const cfg = this.cfg;
    this.stats.rounds += 1;

    const done = (reason) => {
      this.stats.lastReason = reason;
      return { wrote: 0, skipped: [...this.zones.keys()], reason };
    };

    if (!cfg?.linkage?.enabled) return done('disabled');
    if (!this.modbus) return done('modbus-disabled');
    if (!cfg.modbus.writeEnabled) return done('write-disabled');

    /* 底线一：485 链路断了就不写（快照是旧数，写下去 PLC 拿旧温度控制） */
    if (!this.getLinkUp()) return done('link-down');

    const slots = this.getSlots();
    this.aggregate(slots);

    const wrote = [];
    const skipped = [];
    let firstErr = null;

    for (let z = 1; z <= ZONE_COUNT; z += 1) {
      const rec = this.zones.get(z);
      if (rec.maxTemp === null && rec.maxHum === null) {
        skipped.push(z);
        rec.lastError = '本区域没有在线探头，跳过不上报';
        continue;
      }
      try {
        if (rec.maxTemp !== null) await this.writeRegister(z, 'maxTemp', rec.maxTemp);
        if (rec.maxHum !== null) await this.writeRegister(z, 'maxHum', rec.maxHum);
        wrote.push(z);
        rec.lastWriteAt = new Date().toISOString();
        rec.lastError = null;
      } catch (e) {
        skipped.push(z);
        rec.lastError = e.message;
        if (!firstErr) firstErr = e.message;
        this.stats.fails += 1;
      }
    }

    if (firstErr) {
      this.failStreak += 1;
      this.stats.failStreak = this.failStreak;
      this.stats.lastError = firstErr;
      if (this.failStreak <= 3 || this.failStreak % 20 === 0) {
        this.log.warn(`联动上报失败（连续 ${this.failStreak} 轮）：${firstErr}`);
      }
    } else {
      this.stats.writes += wrote.length ? 1 : 0;
      this.stats.lastOkAt = new Date().toISOString();
      this.stats.lastError = null;
      if (this.failStreak > 0) {
        this.log.info('联动上报已恢复');
        this.failStreak = 0;
      }
      this.stats.failStreak = 0;
    }

    this.stats.lastReason = wrote.length ? null : skipped.length ? 'no-data' : null;
    return { wrote: wrote.length, skipped, reason: this.stats.lastReason };
  }

  async writeRegister(zone, kind, value) {
    const no = kind === 'maxTemp' ? NO_MAX_TEMP(zone) : NO_MAX_HUM(zone);
    const addr = pduAddr(this.cfg, no);
    const raw = Math.round(Number(value) / SCALE);
    if (!Number.isFinite(raw) || raw < -32768 || raw > 32767) {
      throw new Error(`区域 ${zone} ${kind === 'maxTemp' ? '最高温度' : '最高湿度'} ${value} 换算成原始值 ${raw} 超出 INT16 范围`);
    }
    if (!this.modbus?.client) throw new Error('Modbus 客户端未就绪');

    await this.modbus.client.writeRegister(addr, raw);
    this.modbus.stats.writes = (this.modbus.stats.writes ?? 0) + 1;
    this.modbus.stats.lastWriteAt = new Date().toISOString();

    if (this.cfg.modbus.verifyWrite !== false) {
      const buf = await this.modbus.client.readRegisters(0x03, addr, 1);
      const back = buf.readInt16BE(0);
      if (back !== raw) {
        throw new Error(
          `区域 ${zone} ${kind === 'maxTemp' ? '最高温度' : '最高湿度'}（4x0${String(no).padStart(4, '0')}）回读不一致：` +
            `写 ${raw}，读回 ${back} —— 可能该地址在 PLC 侧是只读的，或地址基址不对`,
        );
      }
    }

    const rec = this.zones.get(zone);
    if (kind === 'maxTemp') rec.lastRaw = raw;
    else rec.lastRawHum = raw;
    return { addr, raw };
  }

  /* --------------------------- 定时循环 --------------------------- */

  async start() {
    const L = this.cfg?.linkage;
    if (!L?.enabled) {
      this.log.info('温湿度联动上报未启用（config.linkage.enabled=0）');
      return;
    }
    if (!this.modbus) {
      this.log.warn('联动上报已开启但 Modbus 通道没启用（modbus.enabled=0 或没填 modbus.host），本次不做上报');
      return;
    }
    this.log.info(
      `温湿度联动已启用：每 ${Math.round(L.reportMs / 1000)} 秒把区域最高温湿度写入 PLC ` +
        `（4x00291~298，后端=Modbus TCP 客户端 / PLC=服务端 ${this.cfg.modbus.host}:${this.cfg.modbus.port}）；` +
        `温度上限${L.pushLimit ? '改动时同步下发到 4x00301/308/315/322' : '仅保存在本地，不下发'}`,
    );

    while (!this.stopped) {
      const t0 = Date.now();
      try {
        await this.reportOnce();
      } catch (e) {
        this.stats.lastError = e.message;
        this.log.warn(`联动上报异常：${e.message}`);
      }
      const wait = Math.max(1000, L.reportMs - (Date.now() - t0));
      await sleep(wait);
    }
  }

  stop() {
    this.stopped = true;
  }

  status() {
    const cfg = this.cfg;
    const L = cfg?.linkage ?? {};
    return {
      enabled: Boolean(L.enabled),
      pushLimit: Boolean(L.pushLimit),
      reportMs: L.reportMs ?? 10000,
      reportSec: Math.round((L.reportMs ?? 10000) / 1000),
      role: {
        backend: 'Modbus TCP 客户端（主动写）',
        plc: `Modbus TCP 服务端（${cfg?.modbus?.host || '未配置'}:${cfg?.modbus?.port ?? 502}，只读这些寄存器）`,
        note: '后端只上报实测数据，控制逻辑全部在 PLC 侧 —— 后端不做任何控制判断',
      },
      modbusEnabled: Boolean(this.modbus),
      modbusWriteEnabled: Boolean(cfg?.modbus?.writeEnabled),
      registers: [1, 2, 3, 4].map((z) => ({
        zone: z,
        tag: ZONE_TAGS[z],
        maxTemp: `4x0${NO_MAX_TEMP(z)}`,
        maxTempAddr: pduAddr(cfg, NO_MAX_TEMP(z)),
        maxHum: `4x0${NO_MAX_HUM(z)}`,
        maxHumAddr: pduAddr(cfg, NO_MAX_HUM(z)),
        tempSet: `4x0${NO_TEMP_SET(z)}`,
        tempSetAddr: pduAddr(cfg, NO_TEMP_SET(z)),
        scale: SCALE,
      })),
      limits: this.limits(),
      limitRange: { min: LIMIT_MIN_C, max: LIMIT_MAX_C, step: 0.1, unit: '℃' },
      zones: [1, 2, 3, 4].map((z) => {
        const r = this.zones.get(z);
        return {
          zone: z,
          tag: r.tag,
          members: r.members,
          online: r.online ?? 0,
          maxTemp: r.maxTemp,
          maxHum: r.maxHum,
          lastWriteAt: r.lastWriteAt,
          lastRaw: r.lastRaw,
          lastRawHum: r.lastRawHum,
          lastError: r.lastError,
        };
      }),
      stats: { ...this.stats },
    };
  }
}

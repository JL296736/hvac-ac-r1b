/* cabinets.js — 风柜增删的「改动层」（内置表 + 改动层，与点位表 data/modbus-points.json 同一套模型）
 *
 * 为什么需要这一层：
 *   全量状态里的 cabinets / fans 一直是从前端基线 server/baseline.json 来的，
 *   而 baseline 由 `npm run baseline` 从前端 DEFAULT_STATE 抽取，是**只读**的。
 *   现场点「新增风柜」如果只改前端内存，刷新就没了；后端也不知道多了两台电机。
 *
 * 所以这里记两块差异，读的时候叠到基线上：
 *   added   ：新增的风柜 + 它的两台电机 + 这两个风口的绑定（485 叶子 / PLC 设备）
 *   removed ：被删掉的风柜（只记 id 与两台电机 id，用来把基线里那几行过滤掉）
 *
 * ★ 为什么不让前端 PUT /api/v1/state 直接改 cabinets：
 *   CLIENT_KEYS 里那几个键是"个人偏好"（布局、隐藏、台账…），任何人打开页面都能写。
 *   风柜表是设备台账，跟 mapping / 点位表同级，必须有单独的写入口和校验。
 *
 * 文件格式（data/cabinets.json）：
 * {
 *   "version": 1,
 *   "updatedAt": "2026-10-22T02:00:00.000Z",
 *   "added": [ { "cabinet": {...}, "motors": [进风电机, 出风电机],
 *                "ports": [ {"fan":"K/C1","which":"inlet","leaf":3,"plc":3},
 *                           {"fan":"H/C1","which":"outlet","leaf":null,"plc":null} ] } ],
 *   "removed": [ { "id":"AHU-B2", "inlet":"K/B2", "outlet":"H/B2" } ]
 * }
 *
 * leaf / plc 为 null 表示"这台电机不接数据"：温度 / 功率 / 频率 / 电流一律 null，
 * 前端显示 --。绝不拿"新增时填的预想值"顶替真实测量值。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { resolveServerPath } from './config.js';
import { normalizeCabId, normalizeFanId } from './mapping.js';

const clone = (o) => JSON.parse(JSON.stringify(o));

/** 回收站上限：删得多了不能无限涨（前端「显示设置」那一段也放不下） */
const TRASH_MAX = 20;

/** 单个绑定值清洗：必须是正整数且在 [1, max] 内，否则 null（= 不绑） */
const bindOf = (v, max) => {
  const n = Number(v);
  if (!isFinite(n) || n < 1) return null;
  const i = Math.floor(n);
  return i <= max ? i : null;
};

export class CabinetStore {
  /**
   * @param {{cfg:object, log:object, leafCount:number, plcCount:number, file?:string}} opts
   *   leafCount / plcCount 只用作清洗上限，真正的范围以运行时端口表为准
   *   file 只在自测里用：指向临时文件，避免把现场 data/cabinets.json 改成测试数据
   */
  constructor({ cfg, log, leafCount = 0, plcCount = 0, file = '' }) {
    this.cfg = cfg;
    this.log = log;
    this.leafCount = leafCount;
    this.plcCount = plcCount;
    this.file = file || path.join(resolveServerPath(cfg.store.dir || 'data'), 'cabinets.json');
    this.data = { version: 1, updatedAt: '', added: [], removed: [], trash: [] };
    this.load();
  }

  /**
   * 清洗上限 —— ★ 现读 cfg.leaves.count，不用构造时定死的那份：
   * 运行中把「上屏叶子数」从 8 改成 12 之后，新增风柜再绑第 10 片叶子是合法的，
   * 拿旧值清洗会把它当越界号解绑（现象：新柜温度一直 --）。
   */
  leafMax() {
    const n = this.cfg && this.cfg.leaves ? Number(this.cfg.leaves.count) : NaN;
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : (this.leafCount | 0);
  }

  /**
   * 读盘。文件不存在 / 坏了都退回空改动层（等于"现场还是基线的 4 台"），不让它挡住启动。
   * 落盘规则是「先写 <文件>.tmp，再 rename 成正式文件」，所以正式文件永远是完整的旧版或新版；
   * 上次断电留下的 .tmp 内容不可信（可能只写了一半），这里直接清掉。
   */
  load() {
    const tmp = this.file + '.tmp';
    try {
      if (existsSync(tmp)) {
        unlinkSync(tmp);
        this.log.warn('[风柜] 丢弃上次没写完的临时文件（写入过程中断电？）：' + tmp);
      }
    } catch (e) { /* 删不掉也不能挡启动 */ }
    try {
      if (!existsSync(this.file)) return this.data;
      const j = JSON.parse(readFileSync(this.file, 'utf8')) || {};
      this.data = {
        version: 1,
        updatedAt: String(j.updatedAt || ''),
        added: Array.isArray(j.added) ? j.added.filter(e => e && e.cabinet && e.cabinet.id) : [],
        removed: Array.isArray(j.removed) ? j.removed.filter(e => e && e.id) : [],
        /* 回收站：被删风柜的完整快照（含两台电机）。★ 必须存在后端：
           前端「显示设置」的回收站读的是全量状态里的 cabDeleted，而全量每次都由后端生成 ——
           后端不知道删除记录的话，删除触发的全量广播会把页面上的回收站清空。 */
        trash: Array.isArray(j.trash) ? j.trash.filter(t => t && t.cab && t.cab.id) : []
      };
      /* 半径内的脏数据就地修：叶子/PLC 号超出当前范围的一律解绑，不能带着越界号进 fanDevice */
      this.data.added.forEach(e => {
        /* 老编号兼容：把 K/A1 之类的旧叫法改写成点位表原文（K/B3），
           否则端口名和前端电机对不上，buildPatch 会凭空多出几台电机 */
        e.cabinet.id = normalizeCabId(e.cabinet.id);
        e.cabinet.inlet = normalizeFanId(e.cabinet.inlet);
        e.cabinet.outlet = normalizeFanId(e.cabinet.outlet);
        (e.motors || []).forEach(m => { if (m && m.id) m.id = normalizeFanId(m.id); });
        (e.ports || []).forEach(p => {
          if (p) p.fan = normalizeFanId(p.fan);
          p.leaf = bindOf(p.leaf, this.leafMax());
          p.plc = bindOf(p.plc, this.plcCount);
        });
      });
      this.data.removed.forEach(e => {
        e.id = normalizeCabId(e.id);
        e.inlet = normalizeFanId(e.inlet);
        e.outlet = normalizeFanId(e.outlet);
      });
      this.data.trash.forEach(t => {
        t.cab.id = normalizeCabId(t.cab.id);
        t.cab.inlet = normalizeFanId(t.cab.inlet);
        t.cab.outlet = normalizeFanId(t.cab.outlet);
        (t.motors || []).forEach(m => { if (m && m.id) m.id = normalizeFanId(m.id); });
      });
    } catch (e) {
      /* 解析失败：把坏文件改名成 .bad 留证（照 pointstore.js:70 的范式），别让下一轮写盘
         直接把它盖掉 —— 现场"删掉的风柜复活 / 回收站清空"的线索就丢在这里了。 */
      const bad = this.file + '.bad';
      try {
        renameSync(this.file, bad);
        this.log.error('[风柜] 改动层解析失败（' + e.message + '），原文件已改名保留：' + bad + '；本轮按基线输出');
      } catch (e2) {
        this.log.error('[风柜] 改动层解析失败（' + e.message + '），且无法改名保留原文件（' + e2.message + '）；本轮按基线输出');
      }
      this.data = { version: 1, updatedAt: '', added: [], removed: [], trash: [] };
    }
    return this.data;
  }

  /**
   * 落盘：先写 <文件>.tmp 再 rename 覆盖正式文件。
   * 直接截断写的话，断电正好停在写一半时，正式文件会变成半截 JSON —— 启动时只能按
   * "没有改动层"处理，删掉的风柜全复活、回收站清空。rename 是原子的：要么还是旧文件，
   * 要么已经是完整的新文件；留下的 .tmp 由下一次 load() 清掉。
   */
  save() {
    this.data.updatedAt = new Date().toISOString();
    const tmp = this.file + '.tmp';
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      renameSync(tmp, this.file);
      return true;
    } catch (e) {
      try { if (existsSync(tmp)) unlinkSync(tmp); } catch (e2) { /* 清不掉就算了 */ }
      this.log.error('[风柜] 改动层落盘失败：' + e.message);
      return false;
    }
  }

  /** 新增的风柜条目（含电机与端口绑定） */
  added() { return this.data.added; }

  /** 被删掉的风柜（基线里的那几台） */
  removed() { return this.data.removed; }

  addedCabinets() { return this.data.added.map(e => clone(e.cabinet)); }

  addedMotors() { return this.data.added.reduce((a, e) => a.concat(clone(e.motors || [])), []); }

  /** 新增风柜占用的端口（摊平），load 时已把越界绑定清成 null */
  extraPorts() {
    const out = [];
    this.data.added.forEach(e => {
      (e.ports || []).forEach(p => {
        if (!p || !p.fan) return;
        out.push({
          cabId: e.cabinet.id,
          fanId: p.fan,
          which: p.which === 'outlet' ? 'outlet' : 'inlet',
          leaf: p.leaf == null ? null : p.leaf,
          plc: p.plc == null ? null : p.plc
        });
      });
    });
    return out;
  }

  isRemovedCab(id) { return this.data.removed.some(e => e.id === id); }

  /** 这个 fan id 是不是被删风柜的电机（buildPatch 过滤端口用） */
  isRemovedMotor(fanId) {
    return this.data.removed.some(e => e.inlet === fanId || e.outlet === fanId);
  }

  /** 追加一台风柜；同 id 已存在时替换（幂等，避免重试写出两份） */
  addEntry(entry) {
    const at = this.data.added.findIndex(e => e.cabinet.id === entry.cabinet.id);
    const rec = clone(entry);
    /* 删过一次的同名风柜要撤销那条 removed，否则基线那行又会漏出来 */
    this.data.removed = this.data.removed.filter(e => e.id !== rec.cabinet.id);
    if (at >= 0) this.data.added[at] = rec; else this.data.added.push(rec);
    return this.save();
  }

  /**
   * 删一台风柜：新增的就从 added 里拿掉，基线的就记进 removed。
   * 同时把「风柜 + 两台电机」的完整快照放进回收站，前端「显示设置」里可以还原。
   * @param {object} cab     要删的风柜
   * @param {Array}  motors  它的两台电机（快照用，不传就只有风柜本身）
   * @returns {{from:'added'|'baseline'}|null} null = 这台本来就不存在
   */
  removeCabinet(cab, motors) {
    const at = this.data.added.findIndex(e => e.cabinet.id === cab.id);
    let from, ports = [];
    if (at >= 0) {
      /* 从 added 里拿走时先把它自己的端口绑定存下来，还原时才能原样还回去
         （否则恢复后这台柜的温度/功率会变成 --，用户以为"恢复把数据弄丢了"） */
      ports = clone(this.data.added[at].ports || []);
      this.data.added.splice(at, 1);
      from = 'added';
    } else if (this.isRemovedCab(cab.id)) {
      return null;
    } else {
      this.data.removed.push({ id: cab.id, inlet: cab.inlet, outlet: cab.outlet });
      from = 'baseline';
    }
    /* 回收站里同 id 只留一条（删了又恢复又删，不该堆两行） */
    this.data.trash = this.data.trash.filter(t => t.cab.id !== cab.id);
    this.data.trash.push({
      cab: clone(cab), motors: clone(Array.isArray(motors) ? motors : []), from, ports
    });
    /* 回收站上限：只留最近 TRASH_MAX 条，删得再多也不会把文件撑大 */
    if (this.data.trash.length > TRASH_MAX) this.data.trash = this.data.trash.slice(-TRASH_MAX);
    this.save();
    return { from };
  }

  /** 回收站快照（前端「显示设置」直接用这个结构：{cab, motors}） */
  trash() { return this.data.trash.map(t => ({ cab: clone(t.cab), motors: clone(t.motors || []) })); }

  /**
   * 从回收站还原一台风柜。
   * - 基线柜（from=baseline）：把 removed 里那条撤掉，config.mapping 的端口自动回来
   * - 新增柜（from=added）   ：放回 added，连原来那两个风口的绑定一起还回去
   * @returns {{cab:object, motors:Array}|null} null = 回收站里没有这台
   */
  restoreCabinet(id) {
    const i = this.data.trash.findIndex(t => t.cab.id === id);
    if (i < 0) return null;
    const rec = this.data.trash.splice(i, 1)[0];
    if (rec.from === 'added') {
      this.data.added.push({
        cabinet: clone(rec.cab),
        motors: clone(rec.motors || []),
        ports: Array.isArray(rec.ports) && rec.ports.length ? clone(rec.ports)
          : [{ fan: rec.cab.inlet, which: 'inlet', leaf: null, plc: null },
            { fan: rec.cab.outlet, which: 'outlet', leaf: null, plc: null }]
      });
    } else {
      this.data.removed = this.data.removed.filter(e => e.id !== id);
    }
    this.save();
    return { cab: rec.cab, motors: rec.motors || [] };
  }
}

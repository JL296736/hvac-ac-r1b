/* pointstore.js — Modbus 点位表的「改动层」
 *
 * 背景：点位表本身是**代码**（server/src/modbus/points.js），逐行来自厂家那份 Excel，
 * 改它需要动代码、重新发包。但现场一定会遇到这些情况：
 *   · 甲方加装了一台设备，要加几个点位
 *   · 表里某个地址抄错了，现场对不上，要改
 *   · 某个点位现场没接，一直读失败刷日志，想临时关掉
 *   · 换了个网关，布尔量得改用 0x02 读
 *
 * 所以这里做一层**可持久化的改动**，落在 data/modbus-points.json：
 *   custom    新增的点位（甲方自己加的）
 *   overrides 对内置点位的修改（按 key 覆盖字段，只存改过的字段）
 *   disabled  停用的内置点位（不采集、不显示，但随时能恢复）
 *
 * 合并顺序（applyEdits）：内置表 → 删掉 disabled → 套用 overrides → 追加 custom。
 * 好处是：内置表升级（厂家发新版点位表）时，甲方自己加的点位不会丢，
 * 被改过的字段仍然生效 —— 两边互不覆盖。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { plcBitAddr, plcWord } from './points.js';
import { resolveServerPath } from '../config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.resolve(here, '..', '..');

const DATA_DIR = process.env.AC_DATA_DIR
  ? path.resolve(process.env.AC_DATA_DIR)
  : path.join(SERVER_ROOT, 'data');

export const FILE = path.join(DATA_DIR, 'modbus-points.json');

export const TYPES = ['bit', 'u16', 'i16', 'u32', 'i32', 'f32'];
export const WORD_ORDERS = ['ABCD', 'BADC', 'CDAB', 'DCBA'];
export const GROUPS = [
  { id: 'bool', name: '布尔反馈（DI）' },
  { id: 'do', name: 'DO 输出' },
  { id: 'elec', name: '电气量' },
  { id: 'zone-measure', name: '区域最高温湿' },
  { id: 'zone-param', name: '区域控制参数' },
  { id: 'global', name: '全局参数' },
  { id: 'custom', name: '自定义' },
];

const EMPTY = { version: 1, updatedAt: null, note: '', custom: [], overrides: {}, disabled: [] };

/** 表内编号 → PDU 地址（与 points.js 的 pduAddr 同一个规则） */
export const pduAddr = (no, addrBase) => (Number(addrBase) === 0 ? no : no - 1);

/** 4x00211 / 0x00001 这种表里写法 */
export const fmtNo = (no) => (Number(no) <= 100 ? `0x${String(no).padStart(5, '0')}` : `4x${String(no).padStart(5, '0')}`);

export function loadEdits() {
  if (!existsSync(FILE)) return { ...EMPTY, custom: [], overrides: {}, disabled: [] };
  try {
    const j = JSON.parse(readFileSync(FILE, 'utf8'));
    return {
      version: Number(j.version) || 1,
      updatedAt: j.updatedAt ?? null,
      note: String(j.note ?? ''),
      custom: Array.isArray(j.custom) ? j.custom : [],
      overrides: j.overrides && typeof j.overrides === 'object' ? j.overrides : {},
      disabled: Array.isArray(j.disabled) ? j.disabled : [],
    };
  } catch (e) {
    /* 文件坏了不能让整个服务起不来：退回"没有改动"，并把坏文件留着（.bad 后缀） */
    try {
      writeFileSync(`${FILE}.bad`, readFileSync(FILE));
    } catch {
      /* ignore */
    }
    return { ...EMPTY, loadError: e.message, custom: [], overrides: {}, disabled: [] };
  }
}

export function saveEdits(edits) {
  mkdirSync(DATA_DIR, { recursive: true });
  const payload = {
    version: 1,
    updatedAt: new Date().toISOString(),
    note: String(edits.note ?? ''),
    custom: edits.custom ?? [],
    overrides: edits.overrides ?? {},
    disabled: edits.disabled ?? [],
  };
  /* tmp + rename 原子写：写一半断电会留下半截 JSON，loadEdits 读到就只能整份退回
     "没有改动" —— 甲方加的点位、改过的字段全丢。同一分区上 rename 是原子的，
     正式文件永远是完整的（要么旧的、要么新的）。写失败照旧往上抛，.bad 行为不变。 */
  const tmp = FILE + '.tmp';
  writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
  renameSync(tmp, FILE);
  return payload;
}

/* ================================================================== *
 * 校验
 * ================================================================== */

/**
 * 校验一个点位。返回的 point 只含"有意义的字段"，缺的按类型补默认。
 * @returns {{ok:boolean, errors:string[], point:object|null}}
 */
export function normalizePoint(input, { addrBase = 1, boolFc = 0x01 } = {}) {
  const errors = [];
  const s = (v) => String(v ?? '').trim();

  const key = s(input.key);
  if (!key) errors.push('点位标识（key）不能为空');
  else if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key)) errors.push(`点位标识 "${key}" 只能含字母、数字、下划线、点和短横线`);

  const noRaw = Number(input.noRaw ?? input.no);
  if (!Number.isInteger(noRaw) || noRaw < 0 || noRaw > 65535) {
    errors.push(`表内编号 "${input.noRaw ?? input.no}" 不是 0~65535 的整数（4x00211 就填 211）`);
  }

  const fc = Number(input.fc ?? 3);
  if (![1, 2, 3, 4].includes(fc)) errors.push(`功能码 "${input.fc}" 只能是 1/2/3/4（1=线圈 2=离散输入 3=保持寄存器 4=输入寄存器）`);

  const type = s(input.type).toLowerCase() || 'u16';
  if (!TYPES.includes(type)) errors.push(`数据类型 "${input.type}" 只能是 ${TYPES.join('/')}`);
  if ((fc === 1 || fc === 2) && type !== 'bit') {
    errors.push('功能码 1/2 是位读取，数据类型必须选 bit');
  }
  if ((fc === 3 || fc === 4) && type === 'bit') {
    errors.push('功能码 3/4 读的是寄存器，数据类型不能是 bit（要看某一位请用 bit 类型 + 功能码 1/2）');
  }

  const scaleRaw = input.scale === undefined || input.scale === '' || input.scale === null ? 1 : Number(input.scale);
  if (!Number.isFinite(scaleRaw) || scaleRaw <= 0) errors.push(`系数 "${input.scale}" 必须是大于 0 的数字`);

  const rwRaw = s(input.rw).toUpperCase();
  const rw = rwRaw === 'R/W' || rwRaw === 'RW' || rwRaw === 'W' ? 'R/W' : 'R';

  const wordOrder = s(input.wordOrder).toUpperCase() || 'ABCD';
  if (!WORD_ORDERS.includes(wordOrder)) errors.push(`字序 "${input.wordOrder}" 只能是 ${WORD_ORDERS.join('/')}`);

  const numOrNull = (v, label) => {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    if (!Number.isFinite(n)) {
      errors.push(`${label} "${v}" 不是数字`);
      return null;
    }
    return n;
  };
  const min = numOrNull(input.min, '最小值');
  const max = numOrNull(input.max, '最大值');
  if (min !== null && max !== null && min > max) errors.push(`最小值 ${min} 大于最大值 ${max}`);

  /* 备注：纯给人看的一段文字，允许甲方改成自己的说法。只限制长度、换行压成空格。 */
  const remarkRaw = String(input.remark ?? '').replace(/\s+/g, ' ').trim();
  if (remarkRaw.length > 200) errors.push(`备注最多 200 个字，现在 ${remarkRaw.length} 个`);

  if (errors.length) return { ok: false, errors, point: null };

  const no = Number.isInteger(noRaw) ? noRaw : 0;
  const point = {
    key,
    name: s(input.name) || key,
    group: s(input.group) || (fc === 1 || fc === 2 ? 'bool' : 'custom'),
    device: input.device === '' || input.device === undefined ? null : Number(input.device) || null,
    deviceTag: s(input.deviceTag),
    zone: input.zone === '' || input.zone === undefined ? null : Number(input.zone) || null,
    noRaw: no,
    no: fmtNo(no),
    addr: pduAddr(no, addrBase),
    fc,
    type,
    scale: scaleRaw,
    unit: s(input.unit),
    rw,
    wordOrder,
    min,
    max,
    remark: remarkRaw || null,
    preset: input.preset ? String(input.preset).slice(0, 120) : null,
    /* PLC 内部地址由编号自动推，不让手填 —— 手填必然和编号对不上 */
    plcAddr: fc === 1 || fc === 2 ? plcBitAddr(no) : null,
    plcReg: plcWord(no),
  };
  return { ok: true, errors: [], point };
}

/* ================================================================== *
 * 合并
 * ================================================================== */

/**
 * 内置表 + 改动层 → 最终生效的点位表
 * @param {Array} base  内置点位（buildPointTable 的结果）
 * @param {object} edits  loadEdits() 的结果
 * @returns {{points:Array, stats:object}}
 */
export function applyEdits(base, edits, { addrBase = 1 } = {}) {
  const disabled = new Set((edits.disabled ?? []).map(String));
  const overrides = edits.overrides ?? {};
  const out = [];

  for (const p of base) {
    if (disabled.has(p.key)) continue;
    const ov = overrides[p.key];
    /* key 不允许被覆盖（overrides 是按 key 索引的，改了 key 就找不回来了）；
       noRaw 允许改 —— 点位表页上"表内编号"就是用来纠地址错的 */
    out.push({ ...p, ...(ov ?? {}), key: p.key, origin: ov ? 'edited' : 'builtin' });
  }

  for (const c of edits.custom ?? []) {
    if (disabled.has(String(c.key))) continue;
    out.push({ ...c, addr: pduAddr(c.noRaw ?? c.no, addrBase), origin: 'custom' });
  }

  /* 地址重算：addr_base 改了、或者网页上改了点位编号，PDU 地址/表内写法/PLC 内部地址
     都要跟着重算 —— 否则页面显示的 4x00xxx、D 号还是旧的，
     现场照着旧号去 ISPSoft 里找点，找到的是隔壁那个寄存器。 */
  for (const p of out) {
    const n = Number(p.noRaw);
    if (!Number.isInteger(n)) continue;
    p.noRaw = n;
    p.addr = pduAddr(n, addrBase);
    p.no = fmtNo(n);
    p.plcReg = plcWord(n);
    p.plcAddr = (p.fc === 1 || p.fc === 2) ? plcBitAddr(n) : null;
  }

  out.sort((a, b) => (a.fc ?? 0) - (b.fc ?? 0) || (a.addr ?? 0) - (b.addr ?? 0) || String(a.key).localeCompare(String(b.key)));

  return {
    points: out,
    stats: {
      total: out.length,
      builtin: out.filter((p) => p.origin === 'builtin').length,
      edited: out.filter((p) => p.origin === 'edited').length,
      custom: out.filter((p) => p.origin === 'custom').length,
      disabled: disabled.size,
      writable: out.filter((p) => (p.rw ?? 'R') === 'R/W').length,
    },
  };
}

export { resolveServerPath };

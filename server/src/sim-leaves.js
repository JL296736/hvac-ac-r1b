/* sim-leaves.js — 内置模拟从站的「叶子数据自定义」层
 *
 * 背景：数据来源 = 内置模拟从站（transport.mode=sim）时，叶子的温/湿/CO₂
 * 来自 SIM_SEED 种子 + 抖动，值是写死的，现场演示/测试时改不了。
 * 本文件提供一份「按 S# 覆盖」的可编辑配置：
 *   - 落盘 data/sim-leaves.json（重启保留）
 *   - createSimTransport 建 leaves 后应用（覆盖 base*，漂移仍围绕用户值）
 *   - PUT /api/v1/sim/leaves 更新后热应用到正在跑的 transport
 *
 * 配置形状：[{ sid, enabled, temp, humidity, co2, battery }]
 *   - sid 1~255 且唯一；enabled=false 的叶子从在册表剔除（模拟探头掉线）
 *   - 其余字段 null = 用内置默认值（不覆盖）
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const LIMITS = {
  temp: [-40, 45],
  humidity: [0, 99],
  co2: [0, 65535],
  battery: [1, 100],
};

/** 校验 + 归一。非法返回 { error }，合法返回 { list }（按 sid 升序）。 */
export function normalizeOverrides(input) {
  if (!Array.isArray(input) || input.length > 255) return { error: 'leaves 需为不超过 255 条的数组' };
  const seen = new Set();
  const list = [];
  for (const it of input) {
    const sid = Math.round(Number(it && it.sid));
    if (!Number.isInteger(sid) || sid < 1 || sid > 255) return { error: 'S# 必须是 1~255 的整数（收到 ' + JSON.stringify(it && it.sid) + '）' };
    if (seen.has(sid)) return { error: 'S# 重复：' + sid };
    seen.add(sid);
    const item = { sid, enabled: it.enabled !== false };
    for (const k of Object.keys(LIMITS)) {
      const raw = it[k];
      if (raw === undefined || raw === null || raw === '') { item[k] = null; continue; }
      const n = Number(raw);
      if (!isFinite(n)) return { error: 'S#' + sid + ' 的 ' + k + ' 不是数字' };
      const [lo, hi] = LIMITS[k];
      if (n < lo || n > hi) return { error: 'S#' + sid + ' 的 ' + k + ' 超出范围 ' + lo + '~' + hi };
      item[k] = k === 'co2' || k === 'battery' ? Math.round(n) : Number(n.toFixed(1));
    }
    list.push(item);
  }
  list.sort((a, b) => a.sid - b.sid);
  return { list };
}

export function overridesFile(dir) {
  return path.join(dir, 'sim-leaves.json');
}

export function loadOverrides(dir) {
  const file = overridesFile(dir);
  try {
    const d = JSON.parse(readFileSync(file, 'utf8'));
    const n = normalizeOverrides(d.leaves || []);
    return n.error ? [] : n.list;
  } catch (e) {
    return [];
  }
}

export function saveOverrides(dir, list) {
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(overridesFile(dir), JSON.stringify({ leaves: list, updatedAt: new Date().toISOString() }, null, 2));
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * 把覆盖配置应用到 sim transport 的 leaves 数组（就地修改）。
 * 覆盖的是 base*（漂移仍围绕用户值浮动），enabled=false 标记 __disabled（从在册表剔除）。
 */
export function applyOverrides(leaves, overrides) {
  const bySid = new Map((overrides || []).map(o => [o.sid, o]));
  leaves.forEach(L => {
    const o = bySid.get(L.sid);
    if (!o) { L.__disabled = false; return; }
    L.__disabled = o.enabled === false;
    if (o.temp != null) { L.baseTemp = o.temp; L.temp = o.temp; }
    if (o.humidity != null) { L.baseHum = o.humidity; L.humidity = o.humidity; }
    if (o.co2 != null) { L.baseCo2 = o.co2; L.co2 = o.co2; }
    if (o.battery != null) L.battery = o.battery;
  });
  return leaves;
}

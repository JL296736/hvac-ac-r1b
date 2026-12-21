/* cfgstore.js — 配置写盘、自动备份与回滚
 *
 * 「改配置改崩了会不会回不来」是现场最实在的顾虑，所以每次保存都先留一份
 * 备份（server/data/config-backup/），最多 10 份，旧的自动淘汰；设置页的
 * 「回到上一版」就是从这里挑一份覆盖回去。
 *
 * 备份的是 config.json 原文（只存改动项的那种），不做规范化 —— 回滚要的是
 * "当时那份文件"，不是"归一化之后的结果"。
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { SERVER_ROOT, USER_FILE } from './config.js';

export const BACKUP_DIR = path.join(SERVER_ROOT, 'data', 'config-backup');
const MAX_BACKUPS = 10;

/** 2026-10-21T22-30-05-123（冒号在 Windows 文件名里非法；带毫秒，同一秒连存两次不会互相覆盖） */
function stamp(d = new Date()) {
  return d.toISOString().slice(0, 23).replace(/:/g, '-').replace('.', '-');
}

function ensureDir() {
  if (!existsSync(BACKUP_DIR)) mkdirSync(BACKUP_DIR, { recursive: true });
}

/** 保存前调一下：把当前 config.json 复制一份进备份目录 */
export function backupCurrent() {
  ensureDir();
  if (!existsSync(USER_FILE)) return null;
  /* 毫秒也不够：两次保存落在同一毫秒（脚本连存、页面双击）时再补一个序号，
     绝不能让后一次把前一次覆盖掉 —— 覆盖就等于"回滚跳版"，少了一份可回退的版本。 */
  const base = 'config-' + stamp();
  let name = base + '.json';
  let dest = path.join(BACKUP_DIR, name);
  for (let i = 2; existsSync(dest); i++) {
    name = base + '-' + i + '.json';
    dest = path.join(BACKUP_DIR, name);
  }
  try {
    copyFileSync(USER_FILE, dest);
  } catch (e) {
    return null;
  }
  prune();
  return name;
}

/** 只留最近 MAX_BACKUPS 份 */
function prune() {
  const items = listBackups();
  if (items.length <= MAX_BACKUPS) return;
  items.slice(MAX_BACKUPS).forEach(b => {
    try { unlinkSync(path.join(BACKUP_DIR, b.name)); } catch (e) { /* 删不掉就算了 */ }
  });
}

/** @returns {{name:string, at:string, size:number}[]} 新的在前 */
export function listBackups() {
  if (!existsSync(BACKUP_DIR)) return [];
  return readdirSync(BACKUP_DIR)
    .filter(f => /^config-.*\.json$/.test(f))
    .map(f => {
      const st = statSync(path.join(BACKUP_DIR, f));
      /* 文件名 → ISO：config-2026-10-21T22-30-05-123.json
         （老备份是秒级没有毫秒段；同一毫秒的第二份会带序号后缀 -2） */
      const raw = f.replace(/^config-/, '').replace(/\.json$/, '');
      const m = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})(?:-(\d{3}))?(?:-(\d+))?$/.exec(raw);
      const at = m
        ? m[1] + 'T' + m[2] + ':' + m[3] + ':' + m[4] + (m[5] ? '.' + m[5] : '') + (m[6] ? ' #' + m[6] : '')
        : raw;
      return { name: f, at, size: st.size };
    })
    .sort((a, b) => (a.name < b.name ? 1 : -1));
}

/**
 * 用一份备份覆盖当前 config.json（调用方负责之后重启服务）
 * @param {string} name 备份文件名（不是路径，防止 ../ 穿越）
 */
export function restoreBackup(name) {
  if (!/^config-[\w.-]+\.json$/.test(String(name || ''))) {
    throw new Error('备份文件名不合法');
  }
  const src = path.join(BACKUP_DIR, name);
  if (!existsSync(src)) throw new Error('没有这份备份：' + name);
  /* 回滚本身也留一份，万一滚错了还能再滚回来 */
  backupCurrent();
  copyFileSync(src, USER_FILE);
  return { restored: name, from: src };
}

/**
 * config.json 坏掉时的自动恢复：先把坏文件留成 .bad（保证据，照 pointstore.js:70 的范式），
 * 再用最新一份备份覆盖回去。
 * ★ 不走 restoreBackup()：那个入口会先把"当前这份坏文件"也备份进去，等于把坏文件顶到最新一位，
 *   下次「回到上一版」又把它滚回来。这里只读备份、不产生新备份。
 * @returns {{ok:true,name:string}|{ok:false,reason:string}}
 */
export function recoverFromBackup() {
  const items = listBackups();
  if (!items.length) return { ok: false, reason: '没有任何备份可用' };
  const name = items[0].name;
  const src = path.join(BACKUP_DIR, name);
  if (!existsSync(src)) return { ok: false, reason: '备份文件不存在：' + name };
  try {
    if (existsSync(USER_FILE)) writeFileSync(USER_FILE + '.bad', readFileSync(USER_FILE));
    copyFileSync(src, USER_FILE);
  } catch (e) {
    return { ok: false, reason: e.message };
  }
  return { ok: true, name };
}

/** 读一份备份的内容（预览用） */
export function readBackup(name) {
  if (!/^config-[\w.-]+\.json$/.test(String(name || ''))) throw new Error('备份文件名不合法');
  const src = path.join(BACKUP_DIR, name);
  if (!existsSync(src)) throw new Error('没有这份备份：' + name);
  return JSON.parse(readFileSync(src, 'utf8'));
}

/* writeUserFile（「恢复出厂设置」用的整包写盘）本轮删除：全库没有任何调用方，
   而且它绕过 backupCurrent() 直接覆盖 config.json —— 真要做这个功能时入口应该
   照 restoreBackup 那套先备份再写，单独留一个没人用的写盘口子只会误导。 */

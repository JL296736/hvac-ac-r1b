/* users.js — 账户与角色（r9l 三档权限：管理员 / 操作员 / 访客）
 *
 * 用户表落 data/users.json（换包时随 data 一起备份，不丢）。
 * 密码不存明文：sha256(name:pwd:SALT) —— 现场单机部署够用，注：SALT 固定，非高强度方案。
 * 首次启动无文件 → 自动创建默认管理员 admin / admin123（登录后请尽快在「用户管理」里改密）。
 *
 * 角色分档（r9m 起与原生前端契约对齐，role 存**中文**）：
 *   管理员   ：一切 —— 配置 / 点位表 / 重启 / 用户管理 / 调试台 / 写 PLC / 调频 / 确认告警
 *   操作员   ：运营 —— 写 PLC / 调频 / 自动调频开关 / 确认告警 / 温度设定 / 布局 / 风柜增删
 *   只读访客 ：只读（GET 全放行；PUT /api/v1/state 的界面偏好也放行）；未登录同此档
 * 兼容：admin/operator/guest 英文值入库时自动归一化为中文。
 *
 * 防呆：系统至少保留一名管理员（最后一个 admin 不许降级 / 删除）。
 */
import crypto from 'node:crypto';
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const FILE = 'users.json';
const SALT = 'hvac-ac-r9l';
export const ROLE_LEVEL = { 只读访客: 0, guest: 0, 操作员: 1, operator: 1, 管理员: 2, admin: 2 };
/** 英文内部档 → 中文角色（login 响应、用户列表统一中文，前端 badge/Ql() 直接判） */
export const ROLE_ZH = { admin: "管理员", operator: "操作员", guest: "只读访客" };

const hash = (name, pwd) =>
  crypto.createHash('sha256').update(name + ':' + pwd + ':' + SALT).digest('hex');

const fileOf = (dir) => path.join(dir, FILE);

/* mtime+size 缓存：文件没变就复用，读接口不反复读盘 */
let cache = { mtimeMs: -1, size: -1, list: [] };

function load(dir) {
  const f = fileOf(dir);
  let mtimeMs = -1, size = -1;
  try {
    const st = statSync(f);
    mtimeMs = st.mtimeMs; size = st.size;
  } catch {
    return null; // 无文件 → null（调用方决定是否初始化）；不能落进缓存判断，否则与空缓存撞车
  }
  if (cache.mtimeMs === mtimeMs && cache.size === size) return cache.list;
  if (!existsSync(f)) return null; // 调用方决定是否初始化
  let list = [];
  try {
    const raw = JSON.parse(readFileSync(f, 'utf8'));
    if (Array.isArray(raw.users)) list = raw.users.filter(u => u && u.name && u.role);
  } catch { /* 坏文件按空表处理，下次保存重写 */ }
  cache = { mtimeMs, size, list };
  return list;
}

function save(dir, list) {
  const f = fileOf(dir);
  const tmp = f + '.tmp';
  writeFileSync(tmp, JSON.stringify({ updatedAt: new Date().toISOString(), users: list }, null, 2), 'utf8');
  renameSync(tmp, f);
  cache = { mtimeMs: -1, size: -1, list }; // 失效缓存，下次读盘
}

/** 首次初始化：无用户表 → 建默认管理员。返回提示文本（供日志）。 */
export function usersEnsure(dir) {
  if (load(dir) !== null) return null;
  const now = new Date().toISOString();
  const list = [
    { name: 'admin', pwdHash: hash('admin', 'admin123'), role: '管理员', createdAt: now },
    { name: 'operator', pwdHash: hash('operator', 'oper123'), role: '操作员', createdAt: now },
    { name: 'guest', pwdHash: hash('guest', 'guest123'), role: '只读访客', createdAt: now },
  ];
  save(dir, list);
  return '已创建默认账户（admin/admin123 管理员 · operator/oper123 操作员 · guest/guest123 只读访客）—— 请登录后尽快修改密码';
}

export function usersList(dir) {
  const list = load(dir) || [];
  return list.map(u => ({ name: u.name, role: u.role, createdAt: u.createdAt || null }));
}

export function usersVerify(dir, name, pwd) {
  if (!name || !pwd) return null;
  if (load(dir) === null) usersEnsure(dir); // 自愈：文件被误删时自动重建默认账户（现场误删不停机）
  const list = load(dir) || [];
  const u = list.find(x => x.name === name);
  if (!u || u.pwdHash !== hash(name, pwd)) return null;
  return { name: u.name, role: u.role };
}

const validRole = (r) => (r === '管理员' || r === '操作员' || r === '只读访客' || r === 'admin' || r === 'operator' || r === 'guest');
const normRole = (r) => (r === 'admin' ? '管理员' : r === 'operator' ? '操作员' : r === 'guest' ? '只读访客' : r);

/** 新增或覆盖用户。返回 {error} 或 {ok}。防呆：唯一 admin 不可降级。 */
export function usersUpsert(dir, name, pwd, role) {
  name = String(name || '').trim();
  if (!name || name.length > 32) return { error: '用户名需要 1~32 个字符' };
  if (!validRole(role)) return { error: '角色只能是 管理员 / 操作员 / 只读访客' };
  if (!pwd || String(pwd).length < 4) return { error: '密码至少 4 位' };
  role = normRole(role);
  const list = load(dir) || [];
  const u = list.find(x => x.name === name);
  if (u && u.role === '管理员' && role !== '管理员') {
    const admins = list.filter(x => x.role === '管理员').length;
    if (admins <= 1) return { error: '系统至少要保留一名管理员，不能降级最后一个管理员账户' };
  }
  if (u) {
    u.pwdHash = hash(name, String(pwd));
    u.role = role;
  } else {
    list.push({ name, pwdHash: hash(name, String(pwd)), role, createdAt: new Date().toISOString() });
  }
  save(dir, list);
  return { ok: true };
}

/** 本人修改密码：验旧密码哈希 → 写新哈希。返回 {error} 或 {ok}。 */
export function usersChangePwd(dir, name, oldPwd, newPwd) {
  if (!name) return { error: '请先登录' };
  if (!newPwd || String(newPwd).length < 6) return { error: '密码长度至少 6 位' };
  const list = load(dir) || [];
  const u = list.find(x => x.name === name);
  if (!u) return { error: '没有这个用户：' + name };
  if (u.pwdHash !== hash(name, String(oldPwd || ''))) return { error: '原密码错误' };
  u.pwdHash = hash(name, String(newPwd));
  save(dir, list);
  return { ok: true };
}

/** 删除用户。防呆：最后一个 admin 不可删。 */
export function usersRemove(dir, name) {
  const list = load(dir) || [];
  const i = list.findIndex(x => x.name === name);
  if (i < 0) return { error: '没有这个用户：' + name };
  if (list[i].role === '管理员' && list.filter(x => x.role === '管理员').length <= 1) {
    return { error: '系统至少要保留一名管理员，不能删除最后一个管理员账户' };
  }
  list.splice(i, 1);
  save(dir, list);
  return { ok: true };
}

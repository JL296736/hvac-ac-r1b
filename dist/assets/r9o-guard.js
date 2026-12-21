/* r9o-guard.js — 登录态校验 + API 错误提示（r9o）
 *
 * 解决三个问题：
 *   1) 后端返回 401 时，原前端会把原始 JSON 写进顶栏「数据源」；现在改为 window 事件
 *      hvac-api-error → 这里统一弹顶部提示，数据源格只留链路状态。
 *   2) 顶栏「已登录」只是本地缓存（currentUser 存在 localStorage），令牌却可能已经失效；
 *      启动 / 每 60 秒 / 窗口重新可见时用 GET /api/v1/auth/me 校验：
 *        - guest 但本地显示已登录 → 清掉假登录态并提示重新登录
 *        - 服务端有效但本地没登录态 → 按服务端恢复（浏览器重启后令牌仍在时很有用）
 *        - BAD_TOKEN（auth=true）→ 立即清令牌 + 清 currentUser
 *   3) 只做提示与状态校正，不改动任何原有 UI 控件。
 */
(function () {
  'use strict';

  var TOKEN_KEY = 'wfzl_token';
  var PERSIST_KEY = 'wfzl_token_persist';
  var WT_KEY = 'wfzl_write_token';
  var ROLE_CN = { admin: '管理员', operator: '操作员', guest: '只读访客' };
  var timer = null;
  var fetching = false;

  function getState() {
    try { return (window.__hvac && window.__hvac.state) || null; } catch (e) { return null; }
  }
  function getToken() {
    try { return sessionStorage.getItem(TOKEN_KEY) || localStorage.getItem(PERSIST_KEY) || ''; } catch (e) { return ''; }
  }
  function clearTokens() {
    try { sessionStorage.removeItem(TOKEN_KEY); } catch (e) {}
    try { localStorage.removeItem(PERSIST_KEY); } catch (e) {}
    try { localStorage.removeItem(WT_KEY); } catch (e) {}
  }
  function persistState(st) {
    try { if (window.__hvac && typeof window.__hvac.persist === 'function') window.__hvac.persist(st); } catch (e) {}
  }
  function setUser(st, user) {
    try { st.currentUser = user; persistState(st); } catch (e) {}
  }

  function ensureToast() {
    var wrap = document.getElementById('r9o-toast-wrap');
    if (wrap) return wrap;
    var style = document.createElement('style');
    style.id = 'r9o-toast-style';
    style.textContent =
      '#r9o-toast-wrap{position:fixed;top:14px;left:50%;transform:translateX(-50%);z-index:2147483000;' +
      'display:flex;flex-direction:column;align-items:center;gap:8px;pointer-events:none;max-width:92vw}' +
      '#r9o-toast-wrap .r9o-toast{pointer-events:auto;background:rgba(15,23,42,.97);color:#e2e8f0;' +
      'border:1px solid rgba(148,163,184,.55);border-left-width:4px;border-radius:10px;padding:10px 16px;' +
      'font:14px/1.55 "Microsoft YaHei",system-ui,sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.45);' +
      'cursor:pointer;white-space:pre-wrap;word-break:break-word}' +
      '.r9o-toast.warn{border-left-color:#f59e0b;color:#fde68a}' +
      '.r9o-toast.err{border-left-color:#ef4444;color:#fecaca}';
    document.head.appendChild(style);
    wrap = document.createElement('div');
    wrap.id = 'r9o-toast-wrap';
    document.body.appendChild(wrap);
    return wrap;
  }

  function toast(msg, kind) {
    try {
      var wrap = ensureToast();
      var el = document.createElement('div');
      el.className = 'r9o-toast ' + (kind === 'warn' ? 'warn' : 'err');
      el.textContent = String(msg || '请求失败');
      el.title = '点击关闭';
      el.addEventListener('click', function () { if (el.parentNode) el.parentNode.removeChild(el); });
      wrap.appendChild(el);
      setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, kind === 'warn' ? 6000 : 4500);
    } catch (e) {}
  }

  function applyGuest(st, why) {
    var had = !!(st && st.currentUser);
    clearTokens();
    if (st && st.currentUser) setUser(st, null);
    if (had && why !== '401') toast('登录状态已失效，请重新登录（操作员/管理员）', 'warn');
  }

  function checkAuth() {
    var st = getState();
    if (!st || fetching) return;
    var tk = getToken();
    var tkAtCall = tk;
    fetching = true;
    var opt = tk ? { headers: { Authorization: 'Bearer ' + tk } } : {};
    fetch('/api/v1/auth/me', opt).then(function (r) { return r.json(); }).then(function (rec) {
      fetching = false;
      if (!rec || rec.authEnabled === false) return;
      if (tkAtCall !== getToken()) return; /* 检查期间登录/退出过，结果作废 */
      var st2 = getState();
      if (!st2) return;
      if (rec.role === 'guest') {
        if (rec.name) return; /* 理论上不会出现 */
        if (tk) applyGuest(st2, st2.currentUser ? 'expired' : 'silent');
        else if (st2.currentUser) applyGuest(st2, 'stale');
        return;
      }
      if (!rec.name) return; /* 登录总开关关闭时的匿名 admin，不动本地状态 */
      var cn = ROLE_CN[rec.role] || ROLE_CN.guest;
      var cur = st2.currentUser;
      if (!cur || cur.name !== rec.name || cur.role !== cn) {
        setUser(st2, { name: rec.name, role: cn });
      }
      if (tk) { try { localStorage.setItem(WT_KEY, tk); } catch (e) {} }
    }).catch(function () { fetching = false; });
  }

  window.addEventListener('hvac-api-error', function (e) {
    var d = (e && e.detail) || {};
    if (!d.message) return;
    toast(d.message, d.auth ? 'warn' : 'err');
    if (d.auth) {
      var st = getState();
      if (st && st.currentUser) applyGuest(st, '401');
      else clearTokens();
    }
  });

  function boot() {
    if (getState()) {
      checkAuth();
      timer = setInterval(checkAuth, 60000);
    } else {
      setTimeout(boot, 200);
    }
  }
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) checkAuth();
  });
  boot();
})();

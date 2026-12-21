(function () {
  'use strict';
  function loginToken() {
    try {
      return (sessionStorage.getItem('wfzl_token') ||
        localStorage.getItem('wfzl_token_persist') ||
        localStorage.getItem('wfzl_write_token') || '').trim();
    } catch (e) { return ''; }
  }
  function getToken() {
    try {
      return (loginToken() ||
        sessionStorage.getItem('ac_debug_token') ||
        localStorage.getItem('ac_token') || '').trim();
    } catch (e) { return ''; }
  }
  function sync() {
    var t = getToken();
    if (!t) return;
    try { localStorage.setItem('ac_token', t); } catch (e) {}
    try { sessionStorage.setItem('ac_debug_token', t); } catch (e) {}
  }
  sync();
  setInterval(sync, 3000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) sync(); });
  if (window.__hvacToolsAuthFetch) return;
  var origFetch = window.fetch;
  window.fetch = function (input, init) {
    var opts = init;
    try {
      var url = typeof input === 'string' ? input : (input && input.url) || '';
      var isApi = url.indexOf('/api/') === 0 || url.indexOf(location.origin + '/api/') === 0;
      if (isApi) {
        var headers = new Headers((opts && opts.headers) || (input && input.headers) || undefined);
        /* 账户登录令牌优先：工具页可能还缓存着上一个账号的 ac_token，
           这里按当前登录账号覆盖，避免操作员登录后仍用旧管理员/旧令牌。 */
        var lt = loginToken();
        if (lt) headers.set('Authorization', 'Bearer ' + lt);
        else if (!headers.has('Authorization')) {
          var t = getToken();
          if (t) headers.set('Authorization', 'Bearer ' + t);
        }
        opts = Object.assign({}, opts, { headers: headers });
      }
    } catch (e) {}
    if (typeof input === 'string') return origFetch.call(this, input, opts);
    return origFetch.call(this, input, init);
  };
  window.__hvacToolsAuthFetch = true;
})();

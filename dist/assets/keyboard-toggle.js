/* keyboard-toggle.js — 大屏「功能设置」旁边的屏幕键盘快捷开关（r9o 追加）
 *
 * 作用：不打开设置页，也能一键开/关触摸屏键盘。
 * 状态存后端 server.screenKeyboard（config.json 落盘），刷新/重启后保持。
 * 关闭后 keyboard.js 仍会监听，但服务端 /system/keyboard 直接返回“开关已关闭”，不会弹键盘。
 * 实现：在 a.tools-entry（功能设置）前插入一个 .btn.sm 按钮；Vue 重渲染把它冲掉时会自动补回。
 */
(function () {
  'use strict';

  var API = '/api/v1/system/screen-keyboard';
  var btn = null;
  var enabled = true;
  var busy = false;

  function ensureStyle() {
    if (document.getElementById('kb-quick-toggle-style')) return;
    var s = document.createElement('style');
    s.id = 'kb-quick-toggle-style';
    s.textContent =
      '#kb-quick-toggle[aria-pressed="true"]{color:#7dd3fc!important;border-color:rgba(56,189,248,.45)!important}' +
      '#kb-quick-toggle[aria-pressed="false"]{color:#94a3b8!important;opacity:.82}' +
      '#kb-quick-toggle:disabled{opacity:.55;cursor:wait}';
    document.head.appendChild(s);
  }

  function render() {
    if (!btn) return;
    var label = '屏幕键盘：' + (enabled ? '开' : '关');
    var tip = enabled
      ? '当前开启：点任意输入框会弹出屏幕键盘；点这里可关闭'
      : '当前关闭：点输入框不会弹键盘；点这里可重新开启';
    var pressed = enabled ? 'true' : 'false';
    /* 只在值变化时写 DOM：MutationObserver 监听全页，无条件写 textContent 会自己触发自己 */
    if (btn.textContent !== label) btn.textContent = label;
    if (btn.title !== tip) btn.title = tip;
    if (btn.getAttribute('aria-pressed') !== pressed) btn.setAttribute('aria-pressed', pressed);
    if (btn.disabled !== busy) btn.disabled = busy;
  }

  function load() {
    fetch(API).then(function (r) { return r.json(); }).then(function (d) {
      if (d && typeof d.enabled === 'boolean') {
        enabled = d.enabled;
        render();
      }
    }).catch(function () { /* 后台不在就保持默认显示 */ });
  }

  function toggle() {
    if (busy) return;
    busy = true;
    render();
    var next = !enabled;
    fetch(API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: next })
    }).then(function (r) { return r.json(); }).then(function (d) {
      if (d && d.ok) {
        enabled = !!d.enabled;
      } else if (d && d.error) {
        try { window.dispatchEvent(new CustomEvent('hvac-api-error', { detail: { message: d.error, auth: false } })); } catch (e) {}
      }
    }).catch(function () {
      try { window.dispatchEvent(new CustomEvent('hvac-api-error', { detail: { message: '屏幕键盘开关保存失败，请检查服务是否在线', auth: false } })); } catch (e) {}
    }).finally(function () {
      busy = false;
      render();
    });
  }

  function place() {
    var entry = document.querySelector('a.tools-entry');
    if (!entry || !entry.parentNode) return;
    if (!btn) {
      ensureStyle();
      btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'kb-quick-toggle';
      btn.className = 'btn sm kb-quick-toggle';
      btn.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        toggle();
      });
    }
    if (btn.parentNode !== entry.parentNode || entry.previousElementSibling !== btn) {
      entry.parentNode.insertBefore(btn, entry);
    }
    render();
  }

  function boot() {
    place();
    load();
    /* 不用 MutationObserver：它监听全页，插入/改字又会触发自己，页面时钟每秒跳一下会把
       renderer 拖死。改成低频补位，Vue 重渲染把按钮冲掉后最多 1.5 秒补回来。 */
    setInterval(place, 1500);
    /* 设置页也能改同一个开关：定时/回到前台时同步一次，避免大屏按钮文案过期 */
    setInterval(load, 10000);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) load();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();

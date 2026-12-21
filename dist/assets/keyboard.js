/* keyboard.js — 触摸屏屏幕键盘（r9o）：工控机无物理键盘，点编辑框自动弹 Windows 屏幕键盘
 *
 * 触发：全局 focusin + pointerdown 监听 —— 任何 input / textarea 被点中/获得焦点
 *       → POST /api/v1/system/keyboard → 服务端启动 Windows 屏幕键盘（osk.exe），
 *       已在运行则复用同一个窗口（不会叠出多个键盘）。
 *       pointerdown 覆盖“输入框已经处于焦点、再点一次也想弹键盘”的场景；
 *       前端 1.2 秒节流 + 服务端 2 秒防抖，不会重复拉起。
 * 滚动：键盘弹出后把当前输入框滚到屏幕中间，避免被键盘挡住（1366/1600 一体机尤其需要）。
 * 限制：checkbox / radio / button / file / hidden 与只读、禁用框不触发；
 *       select 是原生下拉，无需键盘。
 * 开关：设置页「触摸屏键盘」（server.screenKeyboard，默认开）。
 * 注入：大屏 index.html + settings/points/group/debug/tools 五个工具页。
 */
(function () {
  'use strict';

  var SKIP_TYPE = { checkbox: 1, radio: 1, button: 1, submit: 1, reset: 1, file: 1, hidden: 1, image: 1, range: 1, color: 1 };
  var GAP_MS = 1200;
  var lastAt = 0;
  var scrollTimer = null;

  function isEditable(t) {
    if (!t) return false;
    var tag = (t.tagName || '').toLowerCase();
    if (tag !== 'input' && tag !== 'textarea') return false;
    var type = (t.getAttribute('type') || 'text').toLowerCase();
    if (SKIP_TYPE[type]) return false;
    if (t.readOnly || t.disabled) return false;
    return true;
  }

  function fire(target) {
    var now = Date.now();
    if (now - lastAt < GAP_MS) return;
    lastAt = now;
    try {
      fetch('/api/v1/system/keyboard', { method: 'POST' }).catch(function () { /* 后台不在就算了 */ });
    } catch (err) { /* 忽略 */ }
    if (scrollTimer) clearTimeout(scrollTimer);
    scrollTimer = setTimeout(function () {
      try {
        if (target && target.scrollIntoView) target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      } catch (err) { /* 忽略 */ }
    }, 350);
  }

  document.addEventListener('focusin', function (e) {
    if (isEditable(e.target)) fire(e.target);
  }, true);

  document.addEventListener('pointerdown', function (e) {
    if (isEditable(e.target)) fire(e.target);
  }, true);
})();

/* topnav-toggle.js — 显示设置新增「顶部页签 · 单个显示开关」
 *
 * 需求：顶栏那排页签（实时数据 / 故障报警 / 参数设置 / 群控总逻辑 / 风阀调整 /
 * 自学习优化）支持在「显示设置」里**逐个**自定义显示/隐藏。
 *
 * 实现（纯 DOM + localStorage，不改 bundle）：
 *   1. 状态存 localStorage wfzl_navpages：{ realtime:true, alarm:true, settings:true,
 *      group:true, damper:true, learn:true }（缺省 = 显示；旧标量值自动视为全显示）
 *   2. 每次调度按状态设置 .top-stack .nav 里每个按钮的 display（Vue 重渲染也补回）
 *   3. 「显示设置」弹窗打开时，在 bundle 的「顶栏状态标签」行后注入 6 行单页签开关
 *      （bundle 重渲染弹窗时由 MutationObserver 补回）
 *
 * 隐藏的只是入口显示，功能本身（后端页面 /group.html、/settings.html 等）不受影响。
 */
(function () {
  'use strict';

  var KEY = 'wfzl_navpages';
  var timer = null;

  var PAGES = [
    { key: 'realtime', text: '实时数据' },
    { key: 'alarm', text: '故障报警' },
    { key: 'settings', text: '参数设置' },
    { key: 'group', text: '群控总逻辑' },
    { key: 'damper', text: '风阀调整' },
    { key: 'learn', text: '自学习优化' }
  ];

  function readState() {
    var base = {};
    PAGES.forEach(function (p) { base[p.key] = true; });
    try {
      var raw = localStorage.getItem(KEY);
      if (!raw) return base;
      var d = JSON.parse(raw);
      if (d && typeof d === 'object' && !Array.isArray(d)) {
        PAGES.forEach(function (p) { if (d[p.key] === false) base[p.key] = false; });
      }
    } catch (e) { /* 旧标量值 / 解析失败 → 全部显示 */ }
    return base;
  }

  function writeState(st) {
    try { localStorage.setItem(KEY, JSON.stringify(st)); } catch (e) { /* 隐私模式 */ }
  }

  function applyNav() {
    var st = readState();
    var byText = {};
    PAGES.forEach(function (p) { byText[p.text] = st[p.key] !== false; });
    document.querySelectorAll('.top-stack .nav button').forEach(function (b) {
      var t = (b.textContent || '').trim();
      if (t in byText) {
        var want = byText[t] ? 'flex' : 'none';
        if (b.style.display !== want) b.style.display = want;
      }
    });
  }

  function ensureModalRows() {
    var box = document.querySelector('.modal.show .modal-box');
    if (!box) return;
    if (box.querySelector('[data-wfzl-nav-row]')) return;
    /* bundle 的「顶栏状态标签」行：btn sm + 已显示/已隐藏 文本 */
    var chipBtn = null;
    box.querySelectorAll('button').forEach(function (b) {
      if (chipBtn) return;
      var t = (b.textContent || '').trim();
      if ((t === '已显示' || t === '已隐藏') && (b.className || '').indexOf('btn sm') >= 0) chipBtn = b;
    });
    if (!chipBtn || !chipBtn.parentElement) return;
    var anchor = chipBtn.parentElement;

    var container = document.createElement('div');
    container.dataset.wfzlNavRow = '1';
    container.style.cssText = 'margin:10px 0 14px;padding:8px 10px;border:1px solid rgba(148,163,184,.28);border-radius:8px';
    var title = document.createElement('div');
    title.style.cssText = 'font-size:13px;color:var(--c-muted);margin-bottom:8px';
    title.textContent = '顶部页签 · 单个显示开关（隐藏只收起入口，功能页面本身不受影响）';
    container.appendChild(title);

    var st = readState();
    PAGES.forEach(function (p) {
      var line = document.createElement('div');
      line.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:12px;margin:6px 0';
      var lab = document.createElement('span');
      lab.style.cssText = 'font-size:13px;color:var(--c-muted)';
      lab.textContent = p.text;
      var btn = document.createElement('button');
      btn.className = 'btn sm';
      btn.dataset.wfzlNavBtn = p.key;
      btn.textContent = st[p.key] !== false ? '已显示' : '已隐藏';
      btn.addEventListener('click', function () {
        var s = readState();
        s[p.key] = s[p.key] === false;   // false → 显示(true)；true/缺省 → 隐藏(false)
        writeState(s);
        applyNav();
        btn.textContent = s[p.key] === false ? '已隐藏' : '已显示';
      });
      line.appendChild(lab);
      line.appendChild(btn);
      container.appendChild(line);
    });

    if (anchor.parentNode) anchor.parentNode.insertBefore(container, anchor.nextSibling);
    else box.appendChild(container);
  }

  function schedule() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(function () {
      timer = null;
      applyNav();
      ensureModalRows();
    }, 120);
  }

  function boot() {
    applyNav();
    ensureModalRows();
    var root = document.getElementById('app') || document.body;
    new MutationObserver(schedule).observe(root, { childList: true, subtree: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();

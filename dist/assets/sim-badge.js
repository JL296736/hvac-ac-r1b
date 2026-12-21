/* sim-badge.js — 「哪一侧是模拟的」首页可视化（r9d 模拟维度解耦配套）
 *
 * 后端 /api/v1/health 现在给出 transport.leafSim / plcSim：
 *   leafSim=true  → 首页「温湿度监测」模块标题旁显示黄色「模拟」小标（叶子数据是模拟从站的）
 *   plcSim=true   → 顶栏 PLC 徽标已由 PLCof 显示「模拟」（bundle 补丁 patch-plc-badge.mjs），
 *                    这里再给「电机/功率」类模块补一个「模拟」小标，双保险
 *
 * 与 home-freq.js 同一套打法：只操作 DOM 与 HTTP，不动 Vue 内部；
 * MutationObserver 防抖补回（Vue 重渲染冲掉注入的小标时自动恢复）。
 */
(function () {
  'use strict';

  var lastLeaf = null;   // 上次 leafSim 状态，变了才动 DOM
  var lastPlc = null;
  var debounceTimer = null;

  function apiHealth() {
    return fetch('/api/v1/health', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .catch(function () { return null; });
  }

  /* 找「文本恰好等于 text」的最内层元素（模块标题） */
  function findByText(text) {
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
    var n;
    while ((n = walker.nextNode())) {
      if (n.textContent && n.textContent.trim() === text) {
        return n.parentElement;
      }
    }
    return null;
  }

  function setBadge(titleText, label, color, key) {
    var el = findByText(titleText);
    if (!el) return;
    var id = 'hvac-simtag-' + key;
    var cur = el.querySelector('#' + id);
    if (label) {
      if (!cur) {
        cur = document.createElement('span');
        cur.id = id;
        cur.textContent = label;
        cur.style.cssText = 'display:inline-block;margin-left:6px;padding:0 6px;border-radius:4px;' +
          'font-size:10px;font-weight:600;line-height:16px;vertical-align:middle;' +
          'color:' + color + ';border:1px solid ' + color + ';background:rgba(234,179,8,.12)';
        el.appendChild(cur);
      }
    } else if (cur) {
      cur.parentNode.removeChild(cur);
    }
  }

  function apply(leafSim, plcSim) {
    /* 叶子模拟 → 温湿度监测模块标「模拟」 */
    setBadge('温湿度监测', leafSim ? '模拟' : '', '#eab308', 'leaf');
    /* PLC 模拟 → 实时功率/能耗类模块也标一下（顶栏徽标之外的双保险）。
       模块标题逐个找，找不到就跳过（用户可能关闭了该模块）。 */
    setBadge('日能耗', plcSim ? '模拟' : '', '#eab308', 'plc-day-e');
    setBadge('日节能', plcSim ? '模拟' : '', '#eab308', 'plc-day-s');
    setBadge('月节能', plcSim ? '模拟' : '', '#eab308', 'plc-month-s');
    setBadge('年节能', plcSim ? '模拟' : '', '#eab308', 'plc-year-s');
    setBadge('告警信息', plcSim ? '模拟' : '', '#eab308', 'plc-alarm');
  }

  function tick() {
    apiHealth().then(function (d) {
      var leaf = !!(d && d.transport && d.transport.leafSim);
      var plc = !!(d && d.transport && d.transport.plcSim);
      if (leaf !== lastLeaf || plc !== lastPlc) {
        lastLeaf = leaf; lastPlc = plc;
        apply(leaf, plc);
      }
    });
  }

  function schedule() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(function () {
      debounceTimer = null;
      apply(lastLeaf === null ? false : lastLeaf, lastPlc === null ? false : lastPlc);
    }, 300);
  }

  function boot() {
    tick();
    setInterval(tick, 5000);
    var root = document.getElementById('app') || document.body;
    new MutationObserver(schedule).observe(root, { childList: true, subtree: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();

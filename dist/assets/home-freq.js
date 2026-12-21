/* home-freq.js — 首页「区域频率调节」弹窗（直读直写 PLC）
 *
 * 背景：首页 8 台电机卡上的「⚙ 调节预设功率」按钮原来走
 *   POST /api/v1/motors/:id/preset，后端明确返回 501（控制链路未接）。
 * 原因：功率是测量值（cabN.powerNow，只读），PLC 点表里没有「按台目标功率」寄存器；
 *   可写的频率点是按区域的 zone{1-4}.freqManual（手动给定频率，4x00306/313/320/327）。
 *
 * 本脚本（r5 交互修正）：
 *   ① 沿用 r3 的「预设功率调节」弹窗外观（.modal / .modal-box / .frow / .tip），
 *      把 8 个按钮改成「⚙ 调频（区域 N）」，点击后弹出同一个设计的弹窗。
 *   ② 弹窗内读 zoneN.freqManual 当前值，可 −/+、滑杆、快捷档位调节 0~50Hz。
 *   ③ POST /api/v1/modbus/write {key:'zoneN.freqManual', value, verify:true} 写并回读校验。
 *   ④ 三态禁用：Modbus 未启用 / 写点位关闭 / PLC 未连接。
 *   ⑤ 不再在首页插入常驻「区域频率调节」状态栏。
 *
 *   ⑤ 电机卡上误导性的「预设功率」行（纯前端演示值，无可写寄存器）改写为
 *      「给定频率」：显示 zoneN.freqManual 实时值（Hz），与下方实测频率行形成
 *      给定 vs 实际对比；5 秒刷新一次，弹窗写入成功后立即刷新。
 *   ⑥ 实测频率行（原来 "39.5Hz · 13.8A" 挤一行、无标签）改造成与其他行一致的
 *      「实际频率 | 40.5Hz/12.6A」结构：label 对齐 muted，值对齐实际功率行的
 *      白色粗体，格式 频率Hz/电流A。
 *
 * 不动 bundle、不动后端；Vue 重渲染冲掉按钮文案/行标签时由 MutationObserver 补回。
 */
(function () {
  'use strict';

  var MODAL_ID = 'hvac-home-freq-modal';
  var SCOPE = 'data-v-112f1260';
  var ZONE_NAME = { 1: 'K、H/B1', 2: 'K、H/B2', 3: 'K、H/B3', 4: 'K、H/A' };
  var QUICK_HZ = [25, 30, 40, 50];

  var busy = false;
  var debounceTimer = null;
  var closeTimer = null;
  var gateTimer = null;   /* 弹窗打开期间的「闸门自愈」轮询：PLC 恢复/写开关变化后自动解禁 */
  var activeZone = 0;
  var dirty = false;
  var point = null;
  var caps = { enabled: false, writeEnabled: false, connected: false };
  var given = { byZone: {}, at: 0 }; /* zone → freqManual 缓存（卡上「给定频率」用） */

  /* ---------------- 工具 ---------------- */

  function api(path, opt) {
    opt = opt || {};
    var headers = { 'Content-Type': 'application/json' };
    try {
      var t = localStorage.getItem('wfzl_write_token');
      if (t) headers['X-Write-Token'] = t;
    } catch (e) { /* 隐私模式 */ }
    return fetch(path, {
      method: opt.method || 'GET',
      headers: headers,
      body: opt.body ? JSON.stringify(opt.body) : undefined,
      cache: 'no-store'
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (json) {
        if (!res.ok || json.ok === false) {
          var err = new Error(json.error || ('HTTP ' + res.status));
          err.status = res.status;
          err.body = json;
          throw err;
        }
        return json;
      });
    });
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function fmt(v, d) {
    if (v === null || v === undefined || v === '' || !isFinite(Number(v))) return '--';
    return Number(v).toFixed(d == null ? 2 : d);
  }

  function byId(id) { return document.getElementById(id); }

  /* 禁用态要一眼能看出来：透明度 + 禁用光标；闸门徽标贴在滑条右侧 */
  function ensureCss() {
    if (byId('hvac-hf-css')) return;
    var st = document.createElement('style');
    st.id = 'hvac-hf-css';
    st.textContent =
      '#hvac-hf-range:disabled,#hvac-hf-num:disabled{opacity:.45;cursor:not-allowed}' +
      '#hvac-hf-minus:disabled,#hvac-hf-plus:disabled,#hvac-hf-save:disabled,.hvac-hf-quick:disabled{opacity:.45;cursor:not-allowed}' +
      '#hvac-hf-gate{margin-left:auto;font-size:12px;font-weight:600;white-space:nowrap}' +
      '#hvac-hf-gate.no{color:var(--c-warn,#eab308)}' +
      '#hvac-hf-gate.ok{color:var(--c-ok,#4ade80)}';
    (document.head || document.documentElement).appendChild(st);
  }

  /* 从电机卡判断区域：K/B1、H/B1 → 1；K/A、H/A → 4 */
  function zoneOfMotor(btn) {
    var motor = btn.closest ? btn.closest('.motor') : null;
    var port = btn.closest ? btn.closest('.port') : null;
    var box = motor || port;
    var img = box && box.querySelector('.mico');
    var s = (img && (img.getAttribute('alt') || img.getAttribute('title'))) || '';
    if (!s && box) s = box.textContent || '';
    if (/\/\s*A\b/.test(s) || /\bA$/.test(s.trim())) return 4;
    var m = s.match(/\/\s*B\s*([1-4])\b/);
    return m ? Number(m[1]) : 0;
  }

  function motorInfo(btn) {
    var motor = btn.closest ? btn.closest('.motor') : null;
    var port = btn.closest ? btn.closest('.port') : null;
    var box = motor || port;
    var img = box && box.querySelector('.mico');
    var rawId = (img && (img.getAttribute('alt') || img.getAttribute('title'))) || '';
    var text = box ? (box.textContent || '') : '';
    var fm = (rawId || text).match(/\b([KH])\s*\/\s*(A|B[1-4])\b/i);
    var fanId = fm ? (fm[1].toUpperCase() + '/' + fm[2].toUpperCase()) : '';
    var name = '';
    var m = text.match(/(?:[1-4]#)\s*[^\d]{0,10}(?:送风机|回风机)/);
    if (m) name = m[0].trim();
    if (!name && fanId) {
      name = fanId + (/\b进风口\b/.test(text) ? ' · 进风口' : (/\b出风口\b/.test(text) ? ' · 出风口' : ''));
    }
    return { fanId: fanId || '区域电机', name: name || '区域电机' };
  }

  /* ---------------- 弹窗（复用 r3 的样式） ---------------- */

  function buildModal() {
    var mask = el('div', 'modal show');
    mask.id = MODAL_ID;
    mask.setAttribute(SCOPE, '');
    mask.style.display = 'flex';

    var box = el('div', 'modal-box');
    box.setAttribute(SCOPE, '');
    mask.appendChild(box);

    box.appendChild(el('h4', null, '区域频率调节'));
    box.lastChild.id = 'hvac-hf-title';

    function row(label, valueId) {
      var r = el('div', 'frow');
      r.appendChild(el('label', null, label));
      var v = el('span', 'val', '--');
      if (valueId) v.id = valueId;
      r.appendChild(v);
      box.appendChild(r);
      return r;
    }

    row('电机名称', 'hvac-hf-name');
    row('所属区域', 'hvac-hf-zone');
    row('PLC 当前值', 'hvac-hf-current');

    var rSet = el('div', 'frow');
    rSet.appendChild(el('label', null, '手动给定频率'));
    var minus = el('button', 'btn sm', '−');
    minus.id = 'hvac-hf-minus';
    var num = el('input');
    num.type = 'number';
    num.id = 'hvac-hf-num';
    num.min = '0';
    num.max = '50';
    num.step = '0.1';
    num.value = '';
    num.style.cssText = 'width:88px;text-align:center';
    var unit = el('span', 'unit', 'Hz');
    var plus = el('button', 'btn sm', '＋');
    plus.id = 'hvac-hf-plus';
    [minus, num, unit, plus].forEach(function (n) { rSet.appendChild(n); });
    box.appendChild(rSet);

    var rRange = el('div', 'frow');
    rRange.appendChild(el('label', null, '滑动调节'));
    var range = el('input');
    range.type = 'range';
    range.id = 'hvac-hf-range';
    range.min = '0';
    range.max = '50';
    range.step = '0.1';
    range.value = '0';
    range.style.width = '200px';
    var pct = el('span', 'val', '0% 量程');
    pct.id = 'hvac-hf-pct';
    var gate = el('span', 'val', '');
    gate.id = 'hvac-hf-gate';
    rRange.appendChild(range);
    rRange.appendChild(pct);
    rRange.appendChild(gate);
    box.appendChild(rRange);

    var rQuick = el('div', 'frow');
    rQuick.appendChild(el('label', null, '快捷档位'));
    QUICK_HZ.forEach(function (hz) {
      var b = el('button', 'btn sm', hz + ' Hz');
      b.className = 'btn sm hvac-hf-quick';
      b.dataset.hz = String(hz);
      rQuick.appendChild(b);
    });
    box.appendChild(rQuick);

    var tip = el('div', 'tip', '');
    tip.id = 'hvac-hf-tip';
    box.appendChild(tip);

    var msg = el('div', 'tip', '');
    msg.id = 'hvac-hf-msg';
    msg.style.color = 'var(--c-accent)';
    box.appendChild(msg);

    var foot = el('div', 'frow');
    foot.style.marginTop = '14px';
    var save = el('button', 'btn primary', '保存并下发');
    save.id = 'hvac-hf-save';
    var cancel = el('button', 'btn', '取消');
    cancel.id = 'hvac-hf-cancel';
    foot.appendChild(save);
    foot.appendChild(cancel);
    box.appendChild(foot);

    mask.addEventListener('click', function (e) {
      if (e.target === mask) closeModal();
    });
    minus.addEventListener('click', function () { stepBy(-0.5); });
    plus.addEventListener('click', function () { stepBy(0.5); });
    num.addEventListener('input', function () { setVal(num.value, true); });
    range.addEventListener('input', function () { setVal(range.value, true); });
    rQuick.addEventListener('click', function (e) {
      var b = e.target && e.target.closest ? e.target.closest('.hvac-hf-quick') : null;
      if (b) setVal(b.dataset.hz, true);
    });
    save.addEventListener('click', saveZone);
    cancel.addEventListener('click', closeModal);

    (document.body || document.documentElement).appendChild(mask);
    return mask;
  }

  function openModal(zone, btn) {
    activeZone = zone;
    dirty = false;
    point = null;
    var old = byId(MODAL_ID);
    if (old && old.parentNode) old.parentNode.removeChild(old);
    var mask = buildModal();

    var info = motorInfo(btn);
    byId('hvac-hf-title').textContent = '区域频率调节 · ' + info.fanId;
    byId('hvac-hf-name').textContent = info.name;
    byId('hvac-hf-zone').textContent = zone + ' · ' + (ZONE_NAME[zone] || '未知区域');
    byId('hvac-hf-current').textContent = '读取中…';
    byId('hvac-hf-msg').textContent = '';
    setVal('0', false);
    setEnabled(false, '⏳ 读取中…');
    loadZone(zone, true);
    /* 闸门自愈：弹窗开着时每 2.5s 重评一次 —— PLC 恢复/写开关打开后自动解禁，
       不再要求「关掉弹窗重开」。以前只评一次，开窗瞬间 PLC 恰好没连上，
       滑条就永远禁用，用户拖了没反应还以为滑条坏了。 */
    if (gateTimer) clearInterval(gateTimer);
    gateTimer = setInterval(function () {
      if (!byId(MODAL_ID)) { clearInterval(gateTimer); gateTimer = null; return; }
      if (!busy) loadZone(activeZone);
    }, 2500);
    setTimeout(function () { try { byId('hvac-hf-num').focus(); } catch (e) {} }, 50);
    return mask;
  }

  function closeModal() {
    var m = byId(MODAL_ID);
    if (m && m.parentNode) m.parentNode.removeChild(m);
    if (gateTimer) { clearInterval(gateTimer); gateTimer = null; }
    activeZone = 0;
    dirty = false;
    point = null;
  }

  function setVal(v, user) {
    var n = Number(v);
    if (!isFinite(n)) return;
    n = Math.max(0, Math.min(50, Math.round(n * 100) / 100));
    var num = byId('hvac-hf-num');
    var range = byId('hvac-hf-range');
    var pct = byId('hvac-hf-pct');
    if (num && document.activeElement !== num) num.value = n.toFixed(2);
    if (range) range.value = String(n);
    if (pct) pct.textContent = Math.round(n / 50 * 100) + '% 量程';
    if (user) dirty = true;
  }

  function stepBy(delta) {
    var num = byId('hvac-hf-num');
    setVal((num && num.value !== '' ? Number(num.value) : 0) + delta, true);
  }

  function setEnabled(ok, gateText) {
    ['hvac-hf-num', 'hvac-hf-range', 'hvac-hf-minus', 'hvac-hf-plus', 'hvac-hf-save'].forEach(function (id) {
      var n = byId(id);
      if (n) n.disabled = !ok;
    });
    document.querySelectorAll('.hvac-hf-quick').forEach(function (b) { b.disabled = !ok; });
    /* 原因贴到滑条旁边，不再只藏在弹窗底部的小字里 */
    var g = byId('hvac-hf-gate');
    if (g) {
      g.textContent = gateText || '';
      g.className = 'val ' + (ok ? 'ok' : 'no');
      g.style.display = gateText ? '' : 'none';
    }
    var rng = byId('hvac-hf-range');
    if (rng) rng.title = ok ? '' : (gateText || '暂不可用：' + '见下方提示');
  }

  /* ---------------- 读 / 写 ---------------- */

  function loadZone(zone, first) {
    var cur = byId('hvac-hf-current');
    var tip = byId('hvac-hf-tip');
    if (!cur || !tip) return;
    if (first) cur.textContent = '读取中…';
    if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }

    api('/api/v1/modbus/points').then(function (d) {
      caps.enabled = !!d.enabled;
      caps.writeEnabled = !!d.writeEnabled;
      caps.connected = !!(d.stats && d.stats.connected);
      var key = 'zone' + zone + '.freqManual';
      point = (d.points || []).filter(function (p) { return p.key === key; })[0] || null;
      given.byZone[key] = point && point.ok && point.value != null ? point.value : null;
      relabelGiven();
      var src = d.source || {};

      if (point && point.ok && point.value != null) {
        cur.textContent = fmt(point.value, 2) + ' Hz';
        cur.style.color = 'var(--c-ok)';
        if (!dirty) setVal(point.value, false);
      } else {
        cur.textContent = point && point.error ? ('失败：' + point.error) : '无点位';
        cur.style.color = 'var(--c-warn)';
      }

      var can = caps.enabled && caps.writeEnabled && caps.connected && !!(point && point.ok);
      var gateText = !caps.enabled ? '⚠ Modbus 未启用'
        : !caps.writeEnabled ? '⚠ 写点位关闭'
        : !caps.connected ? '⚠ PLC 未连接'
        : !(point && point.ok) ? '⚠ 点位读取失败'
        : '✓ 可下发';
      setEnabled(can, gateText);

      if (!caps.enabled) {
        tip.textContent = 'Modbus 未启用：运行设置 → Modbus → 启用，然后重启服务。';
      } else if (!caps.writeEnabled) {
        tip.textContent = '写点位关闭：运行设置 → Modbus → 允许写点位。当前只能查看。';
      } else if (!caps.connected) {
        tip.textContent = 'PLC 未连接（' + (src.host || '?') + ':' + (src.port || '?') + '），当前只能查看缓存值。';
      } else if (!point || !point.ok) {
        tip.textContent = '没有读到 zone' + zone + '.freqManual 点位，无法下发。';
      } else {
        tip.textContent = '写的是「手动给定频率」，只有 PLC 处于手动模式时才生效；一个区域对应 2 台电机（进风 + 回风）。写入后自动回读校验。功率是测量值，没有可写的目标寄存器。';
      }
    }).catch(function (e) {
      cur.textContent = '读取失败';
      cur.style.color = 'var(--c-no)';
      tip.textContent = '读取点位失败：' + (e.message || e);
      setEnabled(false, '⚠ 读取失败');
    });
  }

  function saveZone() {
    if (!activeZone || busy) return;
    var num = byId('hvac-hf-num');
    var msg = byId('hvac-hf-msg');
    var v = Number(num && num.value);
    if (!isFinite(v) || v < 0 || v > 50) {
      if (msg) { msg.textContent = '请输入 0~50 之间的频率值'; msg.style.color = 'var(--c-warn)'; }
      return;
    }
    var zone = activeZone;
    busy = true;
    setEnabled(false);
    if (msg) { msg.textContent = '正在写入区域 ' + zone + '…'; msg.style.color = 'var(--c-muted)'; }

    api('/api/v1/modbus/write', {
      method: 'POST',
      body: { key: 'zone' + zone + '.freqManual', value: v, verify: true }
    }).then(function (r) {
      /* 后端 readBack / echo 是寄存器原始值（如 4500），freqManual 系数 0.01 → 45.00 Hz */
      var rawBack = r && (r.readBack != null ? r.readBack : (r.echo != null ? r.echo : null));
      var back = rawBack == null ? null : Number(rawBack) * 0.01;
      var bad = r && r.verified === false;
      var text = '区域 ' + zone + ' → ' + fmt(v, 2) + ' Hz' +
        (bad ? '（回读不一致：' + fmt(back, 2) + ' Hz，请检查 PLC）' : '（回读一致，写入成功）');
      if (msg) { msg.textContent = text; msg.style.color = bad ? 'var(--c-warn)' : 'var(--c-ok)'; }
      busy = false;
      if (!bad) {
        flash(text);
        refreshGiven();
        closeTimer = setTimeout(closeModal, 900);
      } else {
        setEnabled(true);
      }
    }).catch(function (e) {
      if (msg) { msg.textContent = '写入失败：' + (e.message || e); msg.style.color = 'var(--c-no)'; }
      busy = false;
      setEnabled(true);
    });
  }

  function flash(text) {
    var f = el('div', null, text);
    f.style.cssText = 'position:fixed;top:18px;left:50%;transform:translateX(-50%);z-index:9999;' +
      'padding:9px 16px;border-radius:8px;background:#0d162c;border:1px solid rgba(34,211,238,.45);' +
      'color:var(--c-accent);font-size:13px;box-shadow:0 8px 24px rgba(0,0,0,.35)';
    (document.body || document.documentElement).appendChild(f);
    setTimeout(function () { if (f.parentNode) f.parentNode.removeChild(f); }, 2600);
  }

  /* ---------------- 卡上「预设功率」行改「给定频率」 ---------------- */

  function zoneFromCabPre(id) {
    var m = /^cabPre_[KH]_(?:B([1-3])|A)$/.exec(id || '');
    if (!m) return 0;
    return m[1] ? Number(m[1]) : 4;
  }

  function setTextSafe(node, text) {
    /* 相同值不赋：避免 MutationObserver 回环 */
    if (node && node.textContent !== text) node.textContent = text;
  }

  function relabelGiven() {
    document.querySelectorAll('span[id^="cabPre_"]').forEach(function (val) {
      var row = val.closest('.mrow');
      if (!row) return;
      var zone = zoneFromCabPre(val.id);
      if (!zone) return;
      var label = row.querySelector('span:not(.mv):not([id])');
      var unit = row.querySelector('.mv i');
      setTextSafe(label, '给定频率');
      setTextSafe(unit, 'Hz');
      var v = given.byZone['zone' + zone + '.freqManual'];
      setTextSafe(val, v == null || !isFinite(Number(v)) ? '--' : Number(v).toFixed(2));
      val.style.color = v == null ? 'var(--c-dim)' : '';
    });
  }

  function refreshGiven() {
    return api('/api/v1/modbus/points').then(function (d) {
      (d.points || []).forEach(function (p) {
        if (/^zone[1-4]\.freqManual$/.test(p.key || '')) {
          given.byZone[p.key] = p.ok && p.value != null ? p.value : null;
        }
      });
      given.at = Date.now();
      relabelGiven();
    }).catch(function () { /* 卡上保留旧值 */ });
  }

  /* ---------------- 卡上「实测频率」行加标签、去电流 ---------------- */

  const SCOPE_MOTOR = 'data-v-21f6d687';

  function relabelRun() {
    document.querySelectorAll('span[id^="cabRun_"]').forEach(function (val) {
      var row = val.closest('.mrow');
      var mv = row && row.querySelector('.mv');
      if (!row || !mv) return;
      /* 标签：与其他行一致（.mrow.run 本身是暗色，label 显式对齐 muted） */
      var label = row.querySelector('span[data-hfreq-label]');
      if (!label) {
        label = el('span', null, '实际频率');
        label.setAttribute(SCOPE_MOTOR, '');
        label.dataset.hfreqLabel = '1';
        row.insertBefore(label, row.firstChild);
      }
      label.style.color = 'var(--c-muted)';
      /* 值：自己维护的节点，样式对齐实际功率行（白、粗、等宽，字号随 .mv 继承）；
         原 cabRun（Vue 动态绑定 "40.5Hz · 12.6A"）隐藏，绝不改写它的文本 */
      var ours = mv.querySelector('span[data-hfreq-run]');
      if (!ours) {
        ours = el('span', null, '--');
        ours.setAttribute(SCOPE_MOTOR, '');
        ours.dataset.hfreqRun = '1';
        mv.insertBefore(ours, val);
      }
      ours.style.fontWeight = '700';
      ours.style.color = 'var(--c-white)';
      val.style.display = 'none';
      /* 旧版插入的单位 i 清掉：现在格式是 40.5Hz/12.6A，Hz 在值里 */
      mv.querySelectorAll('i').forEach(function (n) {
        if (n.parentNode === mv) mv.removeChild(n);
      });
      var t = val.textContent || '';
      var mf = /^\s*(-?[\d.]+)\s*Hz/.exec(t);
      var mc = /([\d.]+)\s*A\s*$/.exec(t);
      var txt = mf
        ? Number(mf[1]).toFixed(1) + 'Hz' + (mc ? '/' + Number(mc[1]).toFixed(1) + 'A' : '')
        : '--';
      setTextSafe(ours, txt);
    });
  }

  /* ---------------- 原按钮改为调频入口 ---------------- */

  function repurposeButtons() {
    document.querySelectorAll('.preset-btn').forEach(function (b) {
      if (b.dataset.hfreq) return;
      var z = zoneOfMotor(b);
      b.dataset.hfreq = z || '0';
      b.textContent = z ? ('⚙ 调节频率(风柜' + z + '#)') : '⚙ 调节频率';
      b.title = '点击弹出调节频率窗口（风柜 ' + z + '#，原「预设功率」弹窗改版）';
    });
  }

  /* 捕获阶段拦截：阻止原 Vue 弹窗，改为打开同款调频弹窗 */
  document.addEventListener('click', function (e) {
    var b = e.target && e.target.closest ? e.target.closest('.preset-btn') : null;
    if (!b || !b.dataset.hfreq) return;
    e.preventDefault();
    e.stopPropagation();
    openModal(Number(b.dataset.hfreq) || 0, b);
  }, true);

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && byId(MODAL_ID)) closeModal();
  });

  /* ---------------- 注入与维持 ---------------- */

  function ensure() {
    repurposeButtons();
    relabelGiven();
    relabelRun();
  }

  function schedule() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(function () { debounceTimer = null; if (!busy) ensure(); }, 150);
  }

  function boot() {
    ensureCss();
    ensure();
    refreshGiven();
    setInterval(function () { if (!busy) refreshGiven(); }, 5000);
    var root = document.getElementById('app') || document.body;
    new MutationObserver(schedule).observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();

/* param-panel.js — 参数设置页增强（v16）
 *
 * 解决两件事：
 *   ① 参数设置页的告警/群控阈值原来只写浏览器 localStorage，后端永远拿不到，
 *      告警引擎一直用默认 27/32/65/1000。本文件提供「保存到后端」按钮 + 状态显示，
 *      写入 PUT /api/v1/state {settings}（后端 CLIENT_KEYS 白名单里有 settings）；
 *      另外加一张「分房间告警阈值」表，写 settings.roomLimits，后端按房间取阈值。
 *   ② 电机频率参数原来也是「只存浏览器」的一份副本，与 PLC 点位 zone1~4.freqMin/freqMax
 *      各说各话。本文件把那张卡隐藏，换成按区域直读/直写 PLC 点位的表格：
 *      GET /api/v1/modbus/points 读、POST /api/v1/modbus/write 写（后端带回读校验）。
 *   ④ 叶子数据模拟不在这里 —— 它在「功能设置 → 运行设置」页（settings.html），
 *      走后端 /api/v1/sim/leaves（数据来源 = 内置模拟从站时生效）。
 *
 * 依赖 bundle 里的 window.__hvac（由 PATCH/round11-params.mjs 注入）：
 *   __hvac.state    —— 前端 store 快照（含 settings）
 *   __hvac.persist  —— 触发一次偏好落盘（内部 1.5s 防抖）
 *
 * 只操作 DOM 与 HTTP，不改 Vue 内部状态；节点被框架重渲染冲掉时由 MutationObserver 补回。
 */
(function () {
  'use strict';

  var ZONES = { 1: 'K、H/B1', 2: 'K、H/B2', 3: 'K、H/B3', 4: 'K、H/A' };
  var busy = false;
  var timer = null;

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

  /* ---------------- ① 参数保存条 ---------------- */

  function saveBar() {
    var bar = el('div', 'card');
    bar.id = 'hvac-save-bar';
    bar.style.marginBottom = '12px';

    var head = el('div');
    head.style.cssText = 'display:flex;align-items:center;gap:12px;flex-wrap:wrap';
    var title = el('h3', null, '参数保存（后端）');
    title.style.margin = '0';
    var state = el('span', null, '正在读取后端当前值…');
    state.id = 'hvac-save-state';
    state.style.cssText = 'font-size:12px;color:var(--c-muted)';
    var btn = el('button', 'btn primary sm', '保存到后端');
    btn.id = 'hvac-save-btn';
    var msg = el('span');
    msg.id = 'hvac-save-msg';
    msg.style.cssText = 'font-size:12px;font-weight:600';

    head.appendChild(title);
    head.appendChild(state);
    head.appendChild(btn);
    head.appendChild(msg);

    var tip = el('div', 'tip',
      '保存的是告警/群控阈值（预警温度、告警温度、湿度上限、CO₂ 阈值等），写入 server/data/client-state.json，' +
      '告警引擎下一轮（约 3 秒）就按新值判定。风机频率不在这里改，见下方「电机频率参数」。');
    tip.style.marginTop = '6px';

    bar.appendChild(head);
    bar.appendChild(tip);

    btn.addEventListener('click', function () { saveSettings(btn, state, msg); });
    return bar;
  }

  function settingsOf() {
    var h = window.__hvac;
    var s = h && h.state && h.state.settings;
    return s || null;
  }

  function summary(s) {
    if (!s) return '--';
    return '预警 ' + fmt(s.warnTemp, 1) + '℃ · 告警 ' + fmt(s.alarm2Temp, 1) + '℃ · 湿度上限 ' +
      fmt(s.humidityMax, 0) + '% · CO₂ ' + fmt(s.co2Threshold, 0) + 'ppm';
  }

  function refreshSaveState() {
    var node = document.getElementById('hvac-save-state');
    if (!node) return;
    api('/api/v1/state').then(function (full) {
      var srv = (full && full.settings) || {};
      var loc = settingsOf() || {};
      node.textContent = '后端当前：' + summary(srv);
      node.style.color = 'var(--c-muted)';
      var diff = ['warnTemp', 'recoverTemp', 'alarm2Temp', 'humidityMax', 'co2Threshold', 'supplyTempSet']
        .some(function (k) { return Number(loc[k]) !== Number(srv[k]); });
      if (diff) {
        node.textContent += ' ｜ 本页有未同步的改动';
        node.style.color = 'var(--c-warn)';
      }
    }).catch(function () {
      node.textContent = '读取后端失败（服务未启动？）';
      node.style.color = 'var(--c-dim)';
    });
  }

  function saveSettings(btn, stateNode, msg) {
    var s = settingsOf();
    if (!s) { msg.textContent = '页面还没加载完，稍后再试'; msg.style.color = 'var(--c-warn)'; return; }
    btn.disabled = true;
    msg.textContent = '正在保存…';
    msg.style.color = 'var(--c-muted)';
    api('/api/v1/state', { method: 'PUT', body: { settings: s } }).then(function () {
      return api('/api/v1/state');
    }).then(function (full) {
      var srv = (full && full.settings) || {};
      var bad = ['warnTemp', 'alarm2Temp', 'humidityMax', 'co2Threshold'].filter(function (k) {
        return Number(srv[k]) !== Number(s[k]);
      });
      if (bad.length) {
        msg.textContent = '已提交，但后端回读不一致：' + bad.join('、');
        msg.style.color = 'var(--c-warn)';
      } else {
        msg.textContent = '已保存并生效：' + summary(srv);
        msg.style.color = 'var(--c-ok)';
      }
      stateNode.textContent = '后端当前：' + summary(srv);
      stateNode.style.color = 'var(--c-muted)';
      try { if (window.__hvac && window.__hvac.persist) window.__hvac.persist(); } catch (e) {}
    }).catch(function (e) {
      msg.textContent = '保存失败：' + (e.message || e);
      msg.style.color = 'var(--c-no)';
    }).then(function () {
      btn.disabled = false;
      setTimeout(function () {
        if (msg.textContent.indexOf('已保存并生效') === 0) msg.textContent = '';
      }, 8000);
    });
  }

  /* ---------------- ② 分房间告警阈值 ---------------- */

  var roomSig = '';

  function roomCard() {
    var card = el('div', 'card');
    card.id = 'hvac-room-limits';
    card.style.marginBottom = '12px';

    var h3 = el('h3');
    h3.appendChild(document.createTextNode('分房间告警阈值 '));
    h3.appendChild(el('span', 'tag', '可选 · 留空跟随全局'));
    card.appendChild(h3);

    var sub = el('div', 'sub', '');
    sub.id = 'hvac-room-sub';
    sub.style.marginBottom = '8px';
    card.appendChild(sub);

    var wrap = el('div');
    wrap.id = 'hvac-room-table';
    card.appendChild(wrap);

    var bar = el('div');
    bar.style.cssText = 'display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:12px';
    var btn = el('button', 'btn primary sm', '保存分房间阈值');
    btn.id = 'hvac-room-save';
    var clr = el('button', 'btn sm', '全部清空');
    clr.id = 'hvac-room-clear';
    var msg = el('span');
    msg.id = 'hvac-room-msg';
    msg.style.cssText = 'font-size:12px;font-weight:600';
    bar.appendChild(btn);
    bar.appendChild(clr);
    bar.appendChild(msg);
    card.appendChild(bar);

    var tip = el('div', 'tip',
      '只影响告警判定（温度一级 5 分钟、二级 10 分钟），不下发 PLC。' +
      '留空的项跟随上方全局值；房间名来自房间映射，改名后旧配置不再生效，需要重设。');
    tip.style.marginTop = '8px';
    card.appendChild(tip);

    btn.addEventListener('click', function () { saveRoomLimits(btn, msg); });
    clr.addEventListener('click', function () {
      document.querySelectorAll('#hvac-room-table input[data-room]').forEach(function (i) { i.value = ''; });
      saveRoomLimits(btn, msg);
    });
    return card;
  }

  function localSettings() { return settingsOf() || {}; }

  function renderRoomTable() {
    var wrap = document.getElementById('hvac-room-table');
    if (!wrap) return;
    var h = window.__hvac;
    var s = localSettings();
    var zones = (h && h.state && Array.isArray(h.state.zones)) ? h.state.zones : [];
    if (!zones.length) { wrap.textContent = '房间表还没加载完…'; return; }

    roomSig = zones.map(function (z) { return z.name; }).join('|');
    var lim = s.roomLimits || {};
    var g = {
      warnTemp: fmt(s.warnTemp, 1), alarm2Temp: fmt(s.alarm2Temp, 1),
      humidityMax: fmt(s.humidityMax, 0), co2Threshold: fmt(s.co2Threshold, 0)
    };
    var sub = document.getElementById('hvac-room-sub');
    if (sub) sub.textContent = '全局：预警 ' + g.warnTemp + '℃ · 告警 ' + g.alarm2Temp + '℃ · 湿度 ' + g.humidityMax + '% · CO₂ ' + g.co2Threshold + 'ppm';

    var tbl = el('table');
    tbl.style.cssText = 'width:100%;border-collapse:collapse;font-size:13px';
    var thead = el('thead'), hr = el('tr');
    ['房间', '预警 (℃)', '告警 (℃)', '湿度上限 (%)', 'CO₂ (ppm)', '状态'].forEach(function (t) {
      var th = el('th', null, t);
      th.style.cssText = 'text-align:left;padding:6px 8px;color:var(--c-muted);font-weight:500;' +
        'border-bottom:1px solid rgba(148,163,184,.2)';
      hr.appendChild(th);
    });
    thead.appendChild(hr); tbl.appendChild(thead);

    var tbody = el('tbody');
    zones.forEach(function (z) {
      var name = z.name;
      var cur = lim[name] || {};
      var tr = el('tr');
      var td0 = el('td', null, name);
      td0.style.cssText = 'padding:6px 8px;border-bottom:1px solid rgba(148,163,184,.12)';
      tr.appendChild(td0);

      [['warnTemp', g.warnTemp], ['alarm2Temp', g.alarm2Temp], ['humidityMax', g.humidityMax], ['co2Threshold', g.co2Threshold]]
        .forEach(function (pair) {
          var k = pair[0];
          var td = el('td');
          td.style.cssText = 'padding:6px 8px;border-bottom:1px solid rgba(148,163,184,.12)';
          var inp = el('input');
          inp.type = 'number';
          inp.step = k === 'co2Threshold' ? '50' : '0.5';
          inp.placeholder = pair[1];
          inp.value = cur[k] === undefined || cur[k] === null ? '' : cur[k];
          inp.dataset.room = name;
          inp.dataset.k = k;
          inp.style.cssText = 'width:88px;padding:4px 8px;background:transparent;border:1px solid ' +
            'rgba(148,163,184,.35);border-radius:6px;color:var(--c-text);font-size:13px';
          inp.addEventListener('input', function () { markRoomState(); });
          td.appendChild(inp);
          tr.appendChild(td);
        });

      var st = el('td', null, Object.keys(cur).length ? '已覆盖' : '跟随全局');
      st.style.cssText = 'padding:6px 8px;border-bottom:1px solid rgba(148,163,184,.12);font-size:12px;' +
        'color:' + (Object.keys(cur).length ? 'var(--c-warn)' : 'var(--c-dim)');
      tr.appendChild(st);
      tbody.appendChild(tr);
    });
    tbl.appendChild(tbody);
    wrap.textContent = '';
    wrap.appendChild(tbl);
  }

  function markRoomState() {
    document.querySelectorAll('#hvac-room-table input[data-room]').forEach(function (i) {
      var tr = i.closest('tr');
      if (!tr) return;
      var any = Array.prototype.some.call(tr.querySelectorAll('input[data-room]'), function (x) {
        return String(x.value).trim() !== '';
      });
      var st = tr.lastElementChild;
      if (st) { st.textContent = any ? '待保存' : '跟随全局'; st.style.color = any ? 'var(--c-warn)' : 'var(--c-dim)'; }
    });
  }

  function saveRoomLimits(btn, msg) {
    var rows = {};
    document.querySelectorAll('#hvac-room-table input[data-room]').forEach(function (i) {
      var v = String(i.value).trim();
      if (v === '') return;
      var n = Number(v);
      if (!isFinite(n)) return;
      var room = i.dataset.room;
      rows[room] = rows[room] || {};
      rows[room][i.dataset.k] = n;
    });
    var next = JSON.parse(JSON.stringify(localSettings()));
    if (Object.keys(rows).length) next.roomLimits = rows; else delete next.roomLimits;

    btn.disabled = true;
    msg.textContent = '正在保存…';
    msg.style.color = 'var(--c-muted)';
    api('/api/v1/state', { method: 'PUT', body: { settings: next } }).then(function () {
      /* 同步到本地 store：后续 persist() 不会把刚存的 roomLimits 冲掉 */
      var s = localSettings();
      if (Object.keys(rows).length) s.roomLimits = rows; else delete s.roomLimits;
      try { if (window.__hvac && window.__hvac.persist) window.__hvac.persist(); } catch (e) {}
      renderRoomTable();
      msg.textContent = Object.keys(rows).length
        ? '已保存：' + Object.keys(rows).length + ' 个房间使用独立阈值（其余跟随全局）'
        : '已清空：所有房间恢复跟随全局阈值';
      msg.style.color = 'var(--c-ok)';
      refreshSaveState();
    }).catch(function (e) {
      msg.textContent = '保存失败：' + (e.message || e);
      msg.style.color = 'var(--c-no)';
    }).then(function () {
      btn.disabled = false;
      setTimeout(function () { if (msg.textContent.indexOf('已保存') === 0 || msg.textContent.indexOf('已清空') === 0) msg.textContent = ''; }, 8000);
    });
  }

  /* ---------------- ③ 电机频率参数（PLC 分区直读直写） ---------------- */

  function freqCard() {
    var card = el('div', 'card');
    card.id = 'hvac-plc-freq';
    card.style.marginBottom = '12px';

    var h3 = el('h3');
    h3.appendChild(document.createTextNode('电机频率参数 '));
    var tag = el('span', 'tag', 'PLC 分区 · 直读直写');
    h3.appendChild(tag);
    card.appendChild(h3);

    var status = el('div', 'sub', '正在读取 PLC 点位…');
    status.id = 'hvac-freq-status';
    status.style.marginBottom = '8px';
    card.appendChild(status);

    var wrap = el('div');
    wrap.id = 'hvac-freq-table';
    card.appendChild(wrap);

    var bar = el('div');
    bar.style.cssText = 'display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:12px';
    var btnRead = el('button', 'btn sm', '刷新');
    btnRead.id = 'hvac-freq-read';
    var btnWrite = el('button', 'btn primary sm', '下发改动');
    btnWrite.id = 'hvac-freq-write';
    btnWrite.disabled = true;
    var msg = el('span');
    msg.id = 'hvac-freq-msg';
    msg.style.cssText = 'font-size:12px;font-weight:600';
    var token = el('input');
    token.id = 'hvac-freq-token';
    token.type = 'password';
    token.placeholder = '写口令（没设可留空）';
    token.style.cssText = 'width:150px;font-size:12px;padding:4px 8px;background:transparent;' +
      'border:1px solid rgba(148,163,184,.35);border-radius:6px;color:var(--c-text)';
    try { token.value = localStorage.getItem('wfzl_write_token') || ''; } catch (e) {}
    token.addEventListener('change', function () {
      try { localStorage.setItem('wfzl_write_token', token.value); } catch (e) {}
    });

    bar.appendChild(btnRead);
    bar.appendChild(btnWrite);
    bar.appendChild(msg);
    bar.appendChild(token);
    card.appendChild(bar);

    var tip = el('div', 'tip',
      '区域划分与 PLC 点表一致（1=K、H/B1，2=K、H/B2，3=K、H/B3，4=K、H/A）。' +
      '写入 4x00305/312/319/326（最高频率）与 4x00306/313/320/327（最低频率），逐点回读确认。' +
      '原「频率下限 / 频率上限 / 单次调速步长 / 回排风机跟随偏差」只存在浏览器里、与 PLC 无关，已从本页移除；' +
      '其中步长与跟随偏差在 PLC 点表里没有对应点位。');
    tip.style.marginTop = '8px';
    card.appendChild(tip);

    btnRead.addEventListener('click', function () { loadFreq(true); });
    btnWrite.addEventListener('click', function () { writeFreq(btnWrite, msg); });
    return card;
  }

  var freqState = { points: [], canWrite: false, reason: '', retry: 0 };

  function loadFreq(showMsg) {
    var status = document.getElementById('hvac-freq-status');
    var wrap = document.getElementById('hvac-freq-table');
    var btnWrite = document.getElementById('hvac-freq-write');
    var msg = document.getElementById('hvac-freq-msg');
    if (!status || !wrap) return;
    if (showMsg && msg) { msg.textContent = '正在读取…'; msg.style.color = 'var(--c-muted)'; }

    api('/api/v1/modbus/points').then(function (d) {
      freqState.retry = 0;
      var pts = (d.points || []).filter(function (p) {
        return /^zone[1-4]\.(freqMin|freqMax)$/.test(p.key || '');
      });
      freqState.points = pts;
      freqState.canWrite = !!(d.enabled && d.writeEnabled && d.stats && d.stats.connected);

      var src = d.source || {};
      if (!d.enabled) {
        status.textContent = 'Modbus 通道未启用：运行设置 → Modbus → 启用，然后重启服务。';
        status.style.color = 'var(--c-warn)';
      } else if (!d.writeEnabled) {
        status.textContent = 'PLC 已配置（' + (src.host || '?') + ':' + (src.port || '?') +
          '），但「允许写点位」是关闭的：运行设置 → Modbus → 允许写点位。';
        status.style.color = 'var(--c-warn)';
      } else if (!(d.stats && d.stats.connected)) {
        status.textContent = 'PLC 未连接（' + (src.host || '?') + ':' + (src.port || '?') +
          '）：下面显示的是最后一次读到的缓存值，不能下发。';
        status.style.color = 'var(--c-warn)';
      } else {
        status.textContent = 'PLC 已连接 · ' + (src.host || '') + ':' + (src.port || '') +
          ' · 单元 ' + (src.unit || 1) + ' · 读取于 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false });
        status.style.color = 'var(--c-ok)';
      }

      renderFreqTable(wrap, pts);
      if (btnWrite) btnWrite.disabled = !freqState.canWrite;
      if (showMsg && msg) { msg.textContent = ''; }
      /* 刚打开页面时 Modbus 可能还没跑完第一轮（pollMs 默认 5s）：连不上就再试几次，
         别让现场看到 1 分钟"未连接"却其实马上就好了 */
      if (!freqState.canWrite && d.enabled && freqState.retry < 3) {
        freqState.retry += 1;
        setTimeout(function () {
          if (document.getElementById('hvac-plc-freq')) loadFreq(false);
        }, 4000);
      }
    }).catch(function (e) {
      status.textContent = '读取点位失败：' + (e.message || e);
      status.style.color = 'var(--c-no)';
      wrap.textContent = '';
      if (btnWrite) btnWrite.disabled = true;
    });
  }

  function renderFreqTable(wrap, pts) {
    var byKey = {};
    pts.forEach(function (p) { byKey[p.key] = p; });
    var tbl = el('table');
    tbl.style.cssText = 'width:100%;border-collapse:collapse;font-size:13px';
    var thead = el('thead');
    var hr = el('tr');
    ['区域', '最低频率 (Hz)', '最高频率 (Hz)', '读取状态'].forEach(function (t) {
      var th = el('th', null, t);
      th.style.cssText = 'text-align:left;padding:6px 8px;color:var(--c-muted);font-weight:500;' +
        'border-bottom:1px solid rgba(148,163,184,.2)';
      hr.appendChild(th);
    });
    thead.appendChild(hr);
    tbl.appendChild(thead);

    var tbody = el('tbody');
    [1, 2, 3, 4].forEach(function (z) {
      var tr = el('tr');
      var td0 = el('td', null, z + ' · ' + ZONES[z]);
      td0.style.cssText = 'padding:6px 8px;border-bottom:1px solid rgba(148,163,184,.12)';
      tr.appendChild(td0);

      ['freqMin', 'freqMax'].forEach(function (f) {
        var p = byKey['zone' + z + '.' + f];
        var td = el('td');
        td.style.cssText = 'padding:6px 8px;border-bottom:1px solid rgba(148,163,184,.12)';
        var inp = el('input');
        inp.type = 'number';
        inp.step = '0.01';
        inp.min = p && p.min != null ? p.min : 0;
        inp.max = p && p.max != null ? p.max : 50;
        inp.value = p && p.value != null ? Number(p.value).toFixed(2) : '';
        inp.placeholder = '--';
        inp.dataset.key = 'zone' + z + '.' + f;
        inp.dataset.orig = inp.value;
        inp.disabled = !freqState.canWrite;
        inp.style.cssText = 'width:92px;padding:4px 8px;background:transparent;border:1px solid ' +
          'rgba(148,163,184,.35);border-radius:6px;color:var(--c-text);font-size:13px';
        inp.addEventListener('input', markDirty);
        td.appendChild(inp);
        var unit = el('span', null, ' Hz');
        unit.style.cssText = 'font-size:11px;color:var(--c-dim);margin-left:4px';
        td.appendChild(unit);
        tr.appendChild(td);
      });

      var pmin = byKey['zone' + z + '.freqMin'];
      var pmax = byKey['zone' + z + '.freqMax'];
      var st = el('td');
      st.style.cssText = 'padding:6px 8px;border-bottom:1px solid rgba(148,163,184,.12);font-size:12px;color:var(--c-dim)';
      if (pmin && pmax) {
        st.textContent = (pmin.ok ? '读到 ' + fmt(pmin.value) + ' / ' + fmt(pmax.value) + ' Hz' :
          '读取失败：' + (pmin.error || pmax.error || '未知'));
      } else {
        st.textContent = '点位缺失';
      }
      tr.appendChild(st);
      tbody.appendChild(tr);
    });
    tbl.appendChild(tbody);
    wrap.textContent = '';
    wrap.appendChild(tbl);
    markDirty();
  }

  function markDirty() {
    var btn = document.getElementById('hvac-freq-write');
    if (!btn) return;
    var n = 0;
    document.querySelectorAll('#hvac-freq-table input[data-key]').forEach(function (i) {
      if (String(i.value) !== String(i.dataset.orig)) n++;
    });
    btn.textContent = n ? '下发改动（' + n + ' 处）' : '下发改动';
    btn.disabled = !freqState.canWrite || n === 0;
  }

  function writeFreq(btn, msg) {
    var inputs = Array.prototype.slice.call(
      document.querySelectorAll('#hvac-freq-table input[data-key]')
    ).filter(function (i) { return String(i.value) !== String(i.dataset.orig); });
    if (!inputs.length) return;
    busy = true;
    btn.disabled = true;
    msg.textContent = '正在下发…';
    msg.style.color = 'var(--c-muted)';

    var results = [];
    var chain = Promise.resolve();
    inputs.forEach(function (inp) {
      chain = chain.then(function () {
        var v = Number(inp.value);
        if (!isFinite(v)) { results.push(inp.dataset.key + ' 值非法'); return; }
        return api('/api/v1/modbus/write', {
          method: 'POST',
          body: { key: inp.dataset.key, value: v, verify: true }
        }).then(function (r) {
          var back = r && (r.readBack != null ? r.readBack : (r.echo != null ? r.echo : null));
          results.push(inp.dataset.key + ' → ' + fmt(v) + 'Hz' +
            (r && r.verified === false ? '（回读不一致：' + fmt(back) + '）' : '（回读一致）'));
        }).catch(function (e) {
          results.push(inp.dataset.key + ' 失败：' + (e.message || e));
        });
      });
    });

    chain.then(function () {
      var fail = results.filter(function (s) { return s.indexOf('失败') >= 0 || s.indexOf('不一致') >= 0 || s.indexOf('非法') >= 0; });
      msg.textContent = fail.length
        ? '部分失败：' + fail.join('；')
        : '已下发 ' + results.length + ' 个点位：' + results.join('；');
      msg.style.color = fail.length ? 'var(--c-warn)' : 'var(--c-ok)';
      busy = false;
      loadFreq(false);
      setTimeout(function () { if (msg.textContent.indexOf('已下发') === 0) msg.textContent = ''; }, 10000);
    });
  }

  /* ---------------- 注入与维持 ---------------- */

  function ensure() {
    var page = document.querySelector('.page-settings');
    if (!page) return;
    if (!window.__hvac || !window.__hvac.state) { setTimeout(schedule, 400); return; }

    /* 保存条：紧跟页面标题 */
    if (!document.getElementById('hvac-save-bar')) {
      var title = page.querySelector('.pg-title');
      var bar = saveBar();
      if (title && title.nextSibling) page.insertBefore(bar, title.nextSibling);
      else page.insertBefore(bar, page.firstChild);
      refreshSaveState();
    }

    /* 分房间阈值卡：跟在保存条后面；房间表变了就重画 */
    if (!document.getElementById('hvac-room-limits')) {
      var anchor = document.getElementById('hvac-save-bar');
      var rc = roomCard();
      if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(rc, anchor.nextSibling);
      else page.insertBefore(rc, page.firstChild);
    }
    if (document.getElementById('hvac-room-limits')) {
      var zs = (window.__hvac.state.zones || []).map(function (z) { return z.name; }).join('|');
      if (zs && zs !== roomSig) renderRoomTable();
      if (!zs) setTimeout(schedule, 600);
    }

    /* 频率卡：替换原来那张「只存浏览器」的卡 */
    var cards = Array.prototype.slice.call(page.querySelectorAll('.card'));
    var old = null;
    for (var i = 0; i < cards.length; i++) {
      var h = cards[i].querySelector('h3');
      if (h && h.textContent.replace(/\s+/g, '').indexOf('电机频率参数设置') === 0) { old = cards[i]; break; }
    }
    if (old && old.style.display !== 'none') old.style.display = 'none';

    if (!document.getElementById('hvac-plc-freq')) {
      var card = freqCard();
      if (old && old.parentNode) old.parentNode.insertBefore(card, old.nextSibling);
      else page.appendChild(card);
      loadFreq(false);
    }
  }

  function schedule() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(function () { timer = null; if (!busy) ensure(); }, 120);
  }

  function boot() {
    ensure();
    var root = document.getElementById('app') || document.body;
    new MutationObserver(schedule).observe(root, { childList: true, subtree: true });
    /* 「保存温度设定」按钮真的发完请求后会派这个事件，顺手把顶部状态刷新一遍 */
    window.addEventListener('hvac:settings-saved', function () {
      setTimeout(refreshSaveState, 300);
    });
    /* 频率卡每 60 秒自刷一次（只读，写按钮状态不受影响） */
    setInterval(function () {
      if (document.getElementById('hvac-plc-freq') && !busy) loadFreq(false);
    }, 60000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();

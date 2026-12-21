/* group-panel.js — 「群控总逻辑」页增强：把自动调频策略引擎嵌进原页面
 *
 * 原页面（bundle 的 page:group）已有：露点/冷负荷/安全送风区间实时表（真实计算）、
 * 过渡季判定（响应式）、群控参数编辑（写后端 settings）——这些都是真的。
 * 缺的是「自动执行」：本文件在页面标题下方注入一张「自动调频策略」卡，
 * 接后端 /api/v1/auto 引擎（按房间温度/CO₂ 自动写 zoneN.freqManual，带回读校验）。
 *
 * 与 group.html（功能设置里的完整控制台）共用同一个引擎与接口；
 * 本卡是大屏内的快捷控制，完整参数与长决策记录见完整控制台。
 *
 * 只操作 DOM 与 HTTP，不改 Vue 内部状态；节点被框架重渲染冲掉时由 MutationObserver 补回。
 */
(function () {
  'use strict';

  var busy = false;
  var timer = null;
  var lastJson = null;

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function hz(v) { return v == null || !isFinite(Number(v)) ? '--' : Number(v).toFixed(1); }

  function api(method, body) {
    var headers = { 'Content-Type': 'application/json' };
    try {
      var t = localStorage.getItem('wfzl_write_token');
      if (t) headers['X-Write-Token'] = t;
    } catch (e) { /* 隐私模式 */ }
    return fetch('/api/v1/auto', {
      method: method || 'GET',
      headers: headers,
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store'
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok || j.ok === false) throw new Error(j.error || ('HTTP ' + r.status));
        return j;
      });
    });
  }

  function buildCard() {
    var card = el('div', 'card');
    card.id = 'hvac-auto-card';
    card.style.cssText = 'margin:14px 0';

    var h3 = el('h3');
    h3.appendChild(document.createTextNode('自动调频策略（真实下发） '));
    var tag = el('span', 'tag', '按房间温度/CO₂ 自动写 zoneN.freqManual');
    h3.appendChild(tag);
    card.appendChild(h3);

    var status = el('div', null, '正在读取引擎状态…');
    status.id = 'hvac-auto-status';
    status.style.cssText = 'font-size:13px;line-height:1.7;color:var(--c-muted);margin-bottom:10px';
    card.appendChild(status);

    /* 参数行 */
    var frow = el('div', 'frow');
    frow.style.cssText = 'flex-wrap:wrap;gap:10px';

    function numField(label, id, min, max, step, unit) {
      var lab = el('label', null, label);
      lab.style.cssText = 'min-width:auto';
      var inp = el('input');
      inp.type = 'number'; inp.id = id; inp.min = String(min); inp.max = String(max); inp.step = String(step);
      inp.style.cssText = 'width:90px;padding:4px 8px;background:transparent;border:1px solid rgba(148,163,184,.35);border-radius:6px;color:var(--c-text);font-size:13px';
      var u = el('span', null, unit);
      u.style.cssText = 'font-size:11px;color:var(--c-dim);margin-left:4px';
      var wrap = el('span');
      wrap.style.cssText = 'display:inline-flex;align-items:center;gap:4px';
      wrap.appendChild(lab); wrap.appendChild(inp); wrap.appendChild(u);
      return wrap;
    }

    frow.appendChild(numField('周期', 'hvac-auto-interval', 1, 60, 1, '分钟'));
    frow.appendChild(numField('死区', 'hvac-auto-deadband', 0.1, 5, 0.1, '℃'));
    frow.appendChild(numField('步长', 'hvac-auto-step', 0.5, 5, 0.5, 'Hz'));
    frow.appendChild(numField('CO₂加成', 'hvac-auto-co2', 0, 3, 0.5, 'Hz'));

    var toggle = el('button', 'btn', '启动自动调频');
    toggle.id = 'hvac-auto-toggle';
    toggle.style.marginLeft = 'auto';
    frow.appendChild(toggle);

    /* ★ r9e 记忆设置：勾选后服务重启会自动恢复引擎的上次运行状态 */
    var memWrap = el('span');
    memWrap.style.cssText = 'display:inline-flex;align-items:center;gap:5px;margin-left:14px';
    var mem = el('input');
    mem.type = 'checkbox'; mem.id = 'hvac-auto-mem';
    var memLab = el('label', null, '重启后自动恢复');
    memLab.htmlFor = 'hvac-auto-mem';
    memLab.style.cssText = 'min-width:auto;cursor:pointer;font-size:12px;color:var(--c-muted)';
    memWrap.appendChild(mem); memWrap.appendChild(memLab);
    memWrap.title = '勾选：服务重启后记住引擎开关状态并自动恢复；不勾选：重启后引擎一律停止（安全默认）';
    frow.appendChild(memWrap);
    card.appendChild(frow);

    /* 操作行 */
    var bar = el('div', 'frow');
    bar.style.cssText = 'flex-wrap:wrap;gap:10px;margin-top:10px';
    var apply = el('button', 'btn primary sm', '应用参数');
    apply.id = 'hvac-auto-apply';
    var run = el('button', 'btn sm', '立即执行一轮');
    run.id = 'hvac-auto-run';
    var msg = el('span');
    msg.id = 'hvac-auto-msg';
    msg.style.cssText = 'font-size:12px;font-weight:600';
    bar.appendChild(apply);
    bar.appendChild(run);
    bar.appendChild(msg);
    card.appendChild(bar);

    /* 区域表 */
    var zoneWrap = el('div');
    zoneWrap.id = 'hvac-auto-zones';
    zoneWrap.style.cssText = 'margin-top:12px;overflow-x:auto';
    card.appendChild(zoneWrap);

    /* 决策表 */
    var decHead = el('h3', null, '最近决策（引擎每次升/降频与跳过原因）');
    decHead.style.cssText = 'margin:14px 0 8px;font-size:14px';
    card.appendChild(decHead);
    var decWrap = el('div');
    decWrap.id = 'hvac-auto-dec';
    decWrap.style.cssText = 'overflow-x:auto';
    card.appendChild(decWrap);

    var tip = el('div', 'tip',
      'PLC 必须处于手动模式（写的是「手动给定频率」）；叶子数据过期 / PLC 掉线时自动跳过本轮；' +
      '连续 3 次写失败引擎自动暂停；重启后默认停止，勾选「重启后自动恢复」可记住运行状态。完整控制台见「功能设置 → 自动调频策略」。');
    tip.style.marginTop = '10px';
    card.appendChild(tip);

    toggle.addEventListener('click', function () {
      var j = lastJson;
      if (!j || !j.conf) return;
      api('PUT', { conf: { enabled: !j.conf.enabled } }).then(function () { load(false); }).catch(function (e) {
        msg.textContent = '操作失败：' + (e.message || e);
        msg.style.color = 'var(--c-no)';
      });
    });

    mem.addEventListener('change', function () {
      var on = !!mem.checked;
      api('PUT', { conf: { autoStart: on } }).then(function () { return load(false); }).then(function () {
        msg.textContent = on ? '已记忆：重启后将自动恢复运行状态' : '已取消记忆：重启后引擎将停止';
        msg.style.color = 'var(--c-ok)';
        setTimeout(function () {
          if (msg.textContent.indexOf('记忆') >= 0) msg.textContent = '';
        }, 6000);
      }).catch(function (e) {
        msg.textContent = '记忆设置保存失败：' + (e.message || e);
        msg.style.color = 'var(--c-no)';
        mem.checked = !on;   // 回滚勾选状态
      });
    });
    apply.addEventListener('click', function () {
      var conf = {
        intervalMs: Math.round(Number(document.getElementById('hvac-auto-interval').value) * 60000),
        deadband: Number(document.getElementById('hvac-auto-deadband').value),
        step: Number(document.getElementById('hvac-auto-step').value),
        co2Boost: Number(document.getElementById('hvac-auto-co2').value),
      };
      api('PUT', { conf: conf }).then(function () { return load(false); }).then(function () {
        msg.textContent = '参数已应用';
        msg.style.color = 'var(--c-ok)';
        setTimeout(function () { if (msg.textContent === '参数已应用') msg.textContent = ''; }, 6000);
      }).catch(function (e) {
        msg.textContent = '应用失败：' + (e.message || e);
        msg.style.color = 'var(--c-no)';
      });
    });
    run.addEventListener('click', function () {
      busy = true;
      msg.textContent = '正在执行一轮…';
      msg.style.color = 'var(--c-muted)';
      fetch('/api/v1/auto/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
        .then(function (r) {
          return r.json().then(function (j) { return { status: r.status, j: j }; });
        })
        .then(function (res) {
          if (!res.status || res.status >= 400 || res.j.ok === false) {
            throw new Error(res.j.error || ('HTTP ' + res.status));
          }
          msg.textContent = (res.j.actions || []).map(function (a) { return '区域' + a.zone + ' ' + a.action; }).join('；') || '本轮无动作';
          msg.style.color = 'var(--c-text)';
          return load(false);
        })
        .catch(function (e) {
          msg.textContent = '执行失败：' + (e.message || e);
          msg.style.color = 'var(--c-no)';
        })
        .then(function () { busy = false; });
    });
    return card;
  }

  /* 「调后温度」单元格：追踪到效果就给结论色（朝预期方向=绿、反向=红），没追踪到如实说 */
  function fxCell(d) {
    var e = d && d.effect;
    if (!e) return '<td style="color:var(--c-muted)">待下一轮温度数据</td>';
    if (e.timeout) return '<td style="color:var(--c-muted)">' + (e.note || '温度未刷新，无法评估') + '</td>';
    var dT = Number(e.delta);
    var txt = Number(e.tempBefore).toFixed(1) + ' → ' + Number(e.tempAfter).toFixed(1) +
      '℃（' + (dT > 0 ? '+' : '') + dT.toFixed(1) + '）' +
      (e.waitedSec != null ? ' · 等' + Math.round(e.waitedSec / 60) + '分' : '');
    var hot = d.reason && d.reason.indexOf('偏热') >= 0;
    var good = hot ? dT <= 0 : dT >= 0;
    return '<td style="color:var(--c-' + (good ? 'ok' : 'danger') + ')">' + txt + '</td>';
  }

  function render(j) {
    lastJson = j;
    var st = document.getElementById('hvac-auto-status');
    if (!st) return;
    var g = j.gates || {};
    var last = j.lastRun;
    var badge = j.running ? '【运行中 · 每 ' + Math.round((j.conf.intervalMs || 0) / 1000) + ' 秒一轮】' : '【已停止】';
    st.innerHTML = badge +
      '<br>闸门：Modbus ' + (g.modbusConnected ? '已连接' : '未连接') +
      ' · 写点位' + (g.writeEnabled ? '已允许' : '关闭') +
      ' · 叶子链路' + (g.leafLinkOpen ? '已连接' : '未连接') +
      '<br>上一轮：' + (last ? new Date(last.at).toLocaleTimeString('zh-CN', { hour12: false }) + ' · ' + (last.note || '') + (last.changed != null ? '（调整 ' + last.changed + ' 个区域）' : '') : '还没执行过') +
      (j.conf.enabled && j.nextRunMs != null ? '<br>下一轮：约 ' + Math.ceil(j.nextRunMs / 1000) + ' 秒后' : '') +
      (j.failStreak > 0 ? '<br><span style="color:var(--c-danger)">连续写失败 ' + j.failStreak + ' 次（3 次将自动暂停）</span>' : '');

    var toggle = document.getElementById('hvac-auto-toggle');
    if (toggle) {
      toggle.textContent = j.conf.enabled ? '停止自动调频' : '启动自动调频';
      toggle.classList.toggle('primary', !!j.conf.enabled);
    }
    var memc = document.getElementById('hvac-auto-mem');
    if (memc) memc.checked = !!j.conf.autoStart;
    var iv = document.getElementById('hvac-auto-interval');
    if (iv && document.activeElement !== iv) iv.value = Math.round((j.conf.intervalMs || 300000) / 1000);
    var db = document.getElementById('hvac-auto-deadband');
    if (db && document.activeElement !== db) db.value = j.conf.deadband;
    var sp = document.getElementById('hvac-auto-step');
    if (sp && document.activeElement !== sp) sp.value = j.conf.step;
    var cb = document.getElementById('hvac-auto-co2');
    if (cb && document.activeElement !== cb) cb.value = j.conf.co2Boost;

    /* 区域表：引擎 zones + 叶子 live 合并 */
    var liveBySid = new Map((j.live || []).map(function (l) { return [l.sid, l]; }));
    var zrows = (j.zones || []).map(function (z) {
      var s1 = liveBySid.get((z.zone - 1) * 2 + 1), s2 = liveBySid.get((z.zone - 1) * 2 + 2);
      var temps = [s1, s2].filter(function (s) { return s && s.temp != null; }).map(function (s) { return s.temp; });
      var co2s = [s1, s2].filter(function (s) { return s && s.co2 != null; }).map(function (s) { return s.co2; });
      var maxT = temps.length ? Math.max.apply(null, temps).toFixed(1) + '℃' : '--';
      var co2 = co2s.length ? Math.round(co2s.reduce(function (a, b) { return a + b; }, 0) / co2s.length) + 'ppm' : '--';
      var over = co2s.length && z.co2Threshold && Math.round(co2s.reduce(function (a, b) { return a + b; }, 0) / co2s.length) > z.co2Threshold;
      return '<tr><td>区域 ' + z.zone + '</td><td class="num">' + (z.target != null ? z.target.toFixed(1) + '℃' : '--') + '</td>' +
        '<td class="num">' + maxT + (over ? ' ⚠CO₂超标' : '') + '</td><td class="num">' + co2 + '</td>' +
        '<td class="num">' + (z.cur != null ? z.cur.toFixed(1) + 'Hz' : '--') + '</td>' +
        '<td class="num">' + (z.min != null && z.max != null ? z.min.toFixed(0) + '~' + z.max.toFixed(0) + 'Hz' : '--') + '</td></tr>';
    }).join('');
    var zw = document.getElementById('hvac-auto-zones');
    if (zw) {
      zw.innerHTML = '<table style="width:100%;border-collapse:collapse;font-size:13px"><thead><tr>' +
        ['区域', '目标温度', '区域最高温', '平均 CO₂', '当前给定频率', '频率边界'].map(function (h) {
          return '<th style="text-align:left;padding:6px 8px;color:var(--c-muted);font-weight:500;border-bottom:1px solid rgba(148,163,184,.2)">' + h + '</th>';
        }).join('') + '</tr></thead><tbody>' +
        (zrows || '<tr><td colspan="6">引擎未连接（Modbus 未启用？）</td></tr>') + '</tbody></table>';
    }

    /* 决策表 */
    var dec = (j.decisions || []).map(function (d) {
      var at = new Date(d.at).toLocaleTimeString('zh-CN', { hour12: false });
      if (d.action === 'adjust') {
        return '<tr><td class="num">' + at + '</td><td>区域 ' + d.zone + '</td><td>' + d.reason + '</td>' +
          '<td class="num">' + Number(d.from).toFixed(1) + ' → ' + Number(d.to).toFixed(1) + 'Hz</td>' +
          '<td>' + (d.ok ? '已下发' : '失败：' + (d.error || '?')) + '</td>' + fxCell(d) + '</tr>';
      }
      if (d.action === 'auto-pause') {
        return '<tr><td class="num">' + at + '</td><td colspan="2">⚠ 引擎自动暂停：' + d.reason + '</td><td>—</td><td>—</td><td>—</td></tr>';
      }
      return '<tr><td class="num">' + at + '</td><td>' + (d.zone ? '区域 ' + d.zone : '—') + '</td><td>' + d.reason + '</td><td>—</td><td>—</td><td>—</td></tr>';
    }).join('');
    var dw = document.getElementById('hvac-auto-dec');
    if (dw) {
      dw.innerHTML = '<table style="width:100%;border-collapse:collapse;font-size:13px"><thead><tr>' +
        ['时间', '区域', '原因', '频率变化', '结果', '调后温度'].map(function (h) {
          return '<th style="text-align:left;padding:6px 8px;color:var(--c-muted);font-weight:500;border-bottom:1px solid rgba(148,163,184,.2)">' + h + '</th>';
        }).join('') + '</tr></thead><tbody>' +
        (dec || '<tr><td colspan="5">还没有决策记录（引擎跑起来后会记在这里）</td></tr>') + '</tbody></table>';
    }
  }

  function load(showMsg) {
    var msg = document.getElementById('hvac-auto-msg');
    if (showMsg && msg) { msg.textContent = '正在读取…'; msg.style.color = 'var(--c-muted)'; }
    return api().then(function (j) {
      render(j);
      if (showMsg && msg) msg.textContent = '';
    }).catch(function (e) {
      var st = document.getElementById('hvac-auto-status');
      if (st) { st.textContent = '读取引擎失败：' + (e.message || e); st.style.color = 'var(--c-danger)'; }
    });
  }

  function ensure() {
    var page = document.querySelector('.page-group');
    if (!page) return;
    if (document.getElementById('hvac-auto-card')) return;
    /* 放在群控页最底部：原内容（露点/过渡季/群控参数/冷负荷表）全部保留在前 */
    var card = buildCard();
    page.appendChild(card);
    load(false);
  }

  function schedule() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(function () { timer = null; if (!busy) ensure(); }, 150);
  }

  function boot() {
    ensure();
    var root = document.getElementById('app') || document.body;
    new MutationObserver(schedule).observe(root, { childList: true, subtree: true });
    setInterval(function () {
      if (document.getElementById('hvac-auto-card') && !busy) load(false);
    }, 10000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();

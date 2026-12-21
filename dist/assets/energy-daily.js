/* energy-daily.js — 「能耗数据管理」页注入两张卡（r9i/r9j，r9k 挪页）
 *
 * 挂载位置：能耗数据管理页「分项能耗（按电机）」卡片下方（r9k 前在节能数据管理页）。
 *
 * ① 逐日能耗记录：GET /api/v1/energy/daily —— 归档 energy-daily.json 的逐日 kWh + 今天实时值。
 *    逐日记录由服务跨天运行时自动归档（0 点后写前一天）；kwh=null 表示当天无运行数据。
 * ② 能耗核对（r9j）：GET/POST /api/v1/energy/audit —— 方法 A 的自动化：
 *    系统积分（功率×时间） vs 变频器内置累计器（度数寄存器）。两边同源不同积分者，
 *    对得上 = 记账方法没问题。基准点落 data/energy-audit.json；计数器回绕/断电清零的台自动排除。
 *
 * 与 sim-badge.js / group-panel.js 同一套打法：只操作 DOM 与 HTTP，不动 Vue 内部；
 * MutationObserver 防抖补回（Vue 重渲染冲掉注入的卡片时自动恢复）。
 */
(function () {
  'use strict';

  var LAST_DAILY = '';
  var LAST_AUDIT = '';
  var LAST_FETCH = 0;
  var J_AUDIT = null;

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.appendChild(document.createTextNode(text));
    return n;
  }

  function authHeaders() {
    var h = { 'Content-Type': 'application/json' };
    try {
      var t = localStorage.getItem('wfzl_write_token');
      if (t) h['X-Write-Token'] = t;
    } catch (e) { /* 隐私模式 */ }
    return h;
  }

  function fetchAll() {
    var now = Date.now();
    if (now - LAST_FETCH < 5000) return;          // 防抖：别连着刷
    LAST_FETCH = now;
    fetch('/api/v1/energy/daily', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (j) { if (j && j.ok !== false) renderDaily(j); })
      .catch(function () { /* 服务不在：保持现状 */ });
    fetch('/api/v1/energy/audit', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (j) { if (j && j.ok !== false) { J_AUDIT = j; renderAudit(j); } })
      .catch(function () { /* 服务不在：保持现状 */ });
  }

  function fmtKwh(v) {
    if (v == null) return '—';
    var n = Number(v);
    return (n >= 100 ? n.toFixed(1) : n.toFixed(2));
  }

  /* ---------------- ① 逐日能耗记录 ---------------- */

  function renderDaily(j) {
    var card = document.getElementById('hvac-daily-card');
    var body = card ? card.querySelector('[data-role=body]') : null;
    if (!card || !body) return;

    var rows = [];
    if (j.today) {
      rows.push('<tr style="background:rgba(37,99,235,.10)">' +
        '<td style="padding:6px 10px">' + j.today.date + '</td>' +
        '<td class="num" style="padding:6px 10px;font-weight:600">' + fmtKwh(j.today.kwh) + '</td>' +
        '<td style="padding:6px 10px;color:var(--c-ok)">今天 · ' + (j.today.accountingMode === 'vfd-counter' ? '变频器表底差值' : '功率积分') +
        ' · 可信 ' + (j.today.trusted == null ? '—' : j.today.trusted + '/8') +
        (j.today.gapEvents ? ' · 断档 ' + j.today.gapEvents + ' 次，估少 ' + fmtKwh(j.today.droppedEstimateKwh) + ' kWh' : '') +
        (j.today.counterResets ? ' · 表底回退 ' + j.today.counterResets + ' 次' : '') +
        (j.today.counterJumps ? ' · 异常跳变 ' + j.today.counterJumps + ' 次' : '') +
        ' · 跨天后自动归档</td></tr>');
    }
    var list = j.days || [];
    for (var i = 0; i < list.length; i++) {
      var d = list[i];
      rows.push('<tr>' +
        '<td style="padding:6px 10px">' + d.date + '</td>' +
        '<td class="num" style="padding:6px 10px">' + fmtKwh(d.kwh) + '</td>' +
        '<td style="padding:6px 10px;color:var(--c-muted)">' + (d.kwh == null ? '当天无运行数据' : '已归档') + '</td></tr>');
    }

    var arch = j.archive || {};
    var html = '<table style="width:100%;border-collapse:collapse;font-size:13px"><thead><tr>' +
      ['日期', '能耗 (kWh)', '状态'].map(function (h) {
        return '<th style="text-align:left;padding:6px 10px;color:var(--c-muted);font-weight:500;border-bottom:1px solid rgba(148,163,184,.2)">' + h + '</th>';
      }).join('') + '</tr></thead><tbody>' +
      (rows.join('') || '<tr><td colspan="3" style="padding:8px 10px;color:var(--c-muted)">还没有归档的日记录——服务跨天运行后，每天 0 点后自动多一条</td></tr>') +
      '</tbody></table>' +
      '<div style="margin-top:8px;font-size:12px;color:var(--c-muted)">归档进度：逐日 ' + (arch.dayCount || 0) +
      ' 条 · 逐月 ' + (arch.monthCount || 0) + ' 条 · ' + (j.note || '') + '</div>';

    if (html !== LAST_DAILY) {
      LAST_DAILY = html;
      body.innerHTML = html;
    }
  }

  /* ---------------- ② 能耗核对（方法 A 自动化） ---------------- */

  function pctCell(pct) {
    if (pct == null) return '<span style="color:var(--c-muted)">数据不足（变频器增量还是 0）</span>';
    var g = J_AUDIT && J_AUDIT.guide ? J_AUDIT.guide : { goodMin: -5, goodMax: 1 };
    var good = pct >= g.goodMin && pct <= g.goodMax;
    return '<span style="color:var(--c-' + (good ? 'ok' : 'danger') + ');font-weight:600">' +
      (pct > 0 ? '+' : '') + pct + '%</span>' +
      '<div style="font-size:11px;color:var(--c-muted)">' + (good ? '在合理范围内（系统略少=断档少计）' : '超出合理范围，按下表提示排查') + '</div>';
  }

  function renderAudit(j) {
    var card = document.getElementById('hvac-audit-card');
    var body = card ? card.querySelector('[data-role=body]') : null;
    if (!card || !body) return;

    var sys = (j.now && j.now.sys) || {};
    var d = j.delta;
    var html = '';

    html += '<div style="font-size:13px;margin-bottom:10px">当前值：系统累计 <b>' + fmtKwh(sys.sysKwh) +
      ' kWh</b>（今日 ' + fmtKwh(sys.todayUse) + ' + 已归档 ' + (sys.archCount || 0) + ' 天）' +
      ' · 变频器度数和 <b>' + fmtKwh(j.now && j.now.vfdSum) + ' kWh</b>' +
      '（' + (j.now ? j.now.vfdValid : 0) + '/' + (j.now ? j.now.vfdTotal : 8) + ' 台读得到）</div>';

    if (!j.baseline) {
      html += '<div style="font-size:12.5px;color:var(--c-muted);margin-bottom:10px">还没有基准点。原理：变频器自己也在累计度数（寄存器里那本账），' +
        '当前方式：<b>' + (sys.accountingMode === 'vfd-counter' ? '变频器表底差值' : '瞬时功率积分') + '</b>。变频器表底倍率需在「功能设置 → 运行设置 → 能耗累计」按现场寄存器确认后填写。记录基准点后跑几天，再比较两边增量。</div>';
    } else if (!d) {
      html += '<div style="font-size:12.5px;color:var(--c-warn);margin-bottom:10px">累计电量倍率与上次基准不同，旧基准不能直接比较。请先确认设置页中的三个倍率，再点「重新记录基准点」。</div>';
    } else {
      html += '<table style="width:100%;border-collapse:collapse;font-size:13px"><tbody>' +
        '<tr><td style="padding:6px 10px;color:var(--c-muted);width:130px">基准点</td><td style="padding:6px 10px">' +
        new Date(j.baseline.at).toLocaleString('zh-CN', { hour12: false }) +
        '（已跑 ' + d.days + ' 天）</td></tr>' +
        '<tr><td style="padding:6px 10px;color:var(--c-muted)">系统增量</td><td class="num" style="padding:6px 10px"><b>' +
        fmtKwh(d.sysDelta) + ' kWh</b></td></tr>' +
        '<tr><td style="padding:6px 10px;color:var(--c-muted)">变频器增量</td><td class="num" style="padding:6px 10px"><b>' +
        fmtKwh(d.vfdDelta) + ' kWh</b>（度数系数 ×' + d.vfdScale + '）</td></tr>' +
        '<tr><td style="padding:6px 10px;color:var(--c-muted)">偏差</td><td style="padding:6px 10px">' + pctCell(d.deviationPct) + '</td></tr>' +
        '<tr><td style="padding:6px 10px;color:var(--c-muted)">参与台数</td><td style="padding:6px 10px">' +
        d.usedDevs.length + '/8 台' +
        (d.excluded.length ? ' · <span style="color:var(--c-warn)">排除：' +
          d.excluded.map(function (x) { return '区' + x.dev + '（' + x.why + '）'; }).join('、') + '</span>' : '') +
        '</td></tr>' +
        '</tbody></table>';
    }

    var scaleNow = (j.baseline && j.baseline.vfdScale) || (d && d.vfdScale) || 1;
    html += '<div style="margin-top:10px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">' +
      '<span style="font-size:12px;color:var(--c-muted)">度数系数</span>' +
      '<input id="hvac-audit-scale" type="number" step="0.1" min="0.001" value="' + scaleNow + '" style="width:80px;padding:3px 6px">' +
      '<button id="hvac-audit-base" class="btn sm primary">' + (j.baseline ? '重新记录基准点' : '记录核对基准点') + '</button>' +
      (j.baseline ? '<button id="hvac-audit-clear" class="btn sm">清除基准点</button>' : '') +
      '<span id="hvac-audit-msg" style="font-size:12px;color:var(--c-muted)"></span></div>' +
      '<div style="margin-top:8px;font-size:11.5px;color:var(--c-muted)">表底倍率分别在「功能设置 → 运行设置 → 能耗累计」填写。首次切换到表底差值时，每台当前读数先作为起点，后续只累计增加量。' +
      '表底回退会重新立基准，异常大跳变会丢弃并记数。' + ((j.guide && j.guide.hint) || '') + '</div>';

    if (html !== LAST_AUDIT) {
      LAST_AUDIT = html;
      body.innerHTML = html;

      var bBtn = document.getElementById('hvac-audit-base');
      var cBtn = document.getElementById('hvac-audit-clear');
      var msg = document.getElementById('hvac-audit-msg');
      if (bBtn) bBtn.addEventListener('click', function () {
        if (!window.confirm('记录核对基准点？将以当前系统累计和变频器度数为起点。')) return;
        bBtn.disabled = true;
        msg.textContent = '正在记录…';
        var sc = Number(document.getElementById('hvac-audit-scale') && document.getElementById('hvac-audit-scale').value) || 1;
        fetch('/api/v1/energy/audit', { method: 'POST', headers: authHeaders(), body: JSON.stringify({ vfdScale: sc }) })
          .then(function (r) { return r.json().then(function (x) { return { status: r.status, j: x }; }); })
          .then(function (res) {
            if (res.status >= 400 || res.j.ok === false) throw new Error(res.j.error || ('HTTP ' + res.status));
            msg.textContent = '基准点已记录（' + (res.j.saved ? res.j.saved.vfd.length : 0) + ' 台参与）';
            msg.style.color = 'var(--c-ok)';
          })
          .catch(function (e) {
            msg.textContent = '失败：' + (e.message || e);
            msg.style.color = 'var(--c-danger)';
          })
          .then(function () { if (bBtn) bBtn.disabled = false; LAST_FETCH = 0; fetchAll(); });
      });
      if (cBtn) cBtn.addEventListener('click', function () {
        if (!window.confirm('清除基准点？只删核对基准，不动能耗账本。')) return;
        fetch('/api/v1/energy/audit', { method: 'POST', headers: authHeaders(), body: '{"clear":true}' })
          .then(function (r) { return r.json(); })
          .then(function (x) { if (x.ok !== false) { LAST_FETCH = 0; fetchAll(); } })
          .catch(function () {});
      });
    }
  }

  /* ---------------- 装配（两张卡挂在能耗数据管理页「分项能耗」卡片下方） ---------------- */

  function buildDailyCard() {
    var card = el('div', 'card');
    card.id = 'hvac-daily-card';
    card.style.cssText = 'margin:14px 0';
    var h3 = el('h3');
    h3.appendChild(document.createTextNode('逐日能耗记录 '));
    h3.appendChild(el('span', 'tag', '服务跨天运行时自动归档 · 每天 0 点后写前一天'));
    card.appendChild(h3);
    var body = el('div');
    body.setAttribute('data-role', 'body');
    body.innerHTML = '<div style="color:var(--c-muted);font-size:12px">加载中…</div>';
    card.appendChild(body);
    return card;
  }

  function buildAuditCard() {
    var card = el('div', 'card');
    card.id = 'hvac-audit-card';
    card.style.cssText = 'margin:14px 0';
    var h3 = el('h3');
    h3.appendChild(document.createTextNode('能耗核对（系统账 vs 变频器账） '));
    h3.appendChild(el('span', 'tag', '系统日账与变频器累计表底交叉核对'));
    card.appendChild(h3);
    var body = el('div');
    body.setAttribute('data-role', 'body');
    body.innerHTML = '<div style="color:var(--c-muted);font-size:12px">加载中…</div>';
    card.appendChild(body);
    return card;
  }

  function ensureCards() {
    var page = document.querySelector('.page-m-energy');
    if (!page) return;

    /* 挂载点：分项能耗（按电机）那张卡的下面（r9k：从节能数据页挪过来）；
       找不到再回退到页标题后面 */
    var anchor = null;
    var h3s = page.querySelectorAll('h3');
    for (var i = 0; i < h3s.length; i++) {
      if (h3s[i].textContent.indexOf('分项能耗') >= 0) {
        anchor = (h3s[i].closest && h3s[i].closest('.card')) || h3s[i].parentElement;
        break;
      }
    }
    if (!anchor) anchor = page.querySelector('.pg-title') || page;

    var daily = document.getElementById('hvac-daily-card');
    if (!daily) daily = buildDailyCard();
    if (!page.contains(daily)) {
      if (anchor === page) page.appendChild(daily);
      else if (anchor.nextSibling) page.insertBefore(daily, anchor.nextSibling);
      else page.appendChild(daily);
      LAST_DAILY = '';
    }

    var audit = document.getElementById('hvac-audit-card');
    if (!audit) audit = buildAuditCard();
    if (!page.contains(audit)) {
      page.insertBefore(audit, daily.nextSibling);
      LAST_AUDIT = '';
    }
    fetchAll();
  }

  /* Vue 重渲染会冲掉注入节点：观察 body，防抖补回 */
  var t = null;
  new MutationObserver(function () {
    if (t) return;
    t = setTimeout(function () { t = null; ensureCards(); }, 300);
  }).observe(document.body, { childList: true, subtree: true });

  /* 常规刷新：60 秒拉一次 */
  setInterval(fetchAll, 60000);
  ensureCards();
})();

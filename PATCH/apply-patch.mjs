#!/usr/bin/env node
/**
 * 首页大屏产物补丁重放脚本（幂等，可重复执行）
 *
 *   node PATCH/apply-patch.mjs        # 从原 bundle 生成新 bundle + 改 dist/index.html
 *   node PATCH/apply-patch.mjs --diff # 只打印每个锚点的 原文 -> 改后（带偏移）
 *   node PATCH/apply-patch.mjs --write-diff  # 重写 PATCH/patch.diff.txt
 *
 * v1/v2 = 自适应铺满（锚点 #1~#8）；v3 = 在其上追加「能耗 / 节能数据源口径」（锚点 #9~#30）：
 *   演示模式显示固定演示常量，真实模式显示真实数据，读不到就显示 -- 并带 title 说明原因。
 * v4 = 再加「电机运行状态真判定」（锚点 #31~#42 + 一条 CSS 规则）：
 *   后端下发 state='unknown'（证明不了在运行）时，图标灰显不发光、文案「无反馈」、气流停转，
 *   不再拿基线里的演示值假装 8 台电机都在跑。
 * v5 = 再加「风柜状态真判定」（锚点 #43~#46 + 三条 CSS 规则）：
 *   风柜卡右上角那个「运行 / 预警」标签改由名下两台电机的派生结果驱动，
 *   前端补上 fault（故障，红）与 unknown（无反馈，灰虚线）两个分支。
 * v6 = 修 v4 引入的连带问题（锚点 #47~#48，**只改 JS，CSS 与 v5 完全相同**）：
 *   「设备在线」口径原来是 state!=="off"，而 unknown 既不等于 off 也不等于 run，
 *   于是 8 台全无反馈时顶栏写着「设备在线 100%」。改成「有可信反馈（state 且不是 unknown）」。
 * v8 = 顶栏「模式 / 调节 / 群控」默认隐藏（锚点 #58~#61，**只改 JS，CSS 与 v7 相同**）：
 *   这三个格子没有一个是动态的（模式恒为基线"全自动"、调节与群控是字面量），
 *   而且「模式」和群控页自相矛盾。默认隐藏，需要时在「显示设置」面板里打开，
 *   开关存 localStorage 的 wfzl_topchips（不放 settings —— 那里会被后端全量覆盖）。
 * v7 = 三件事（锚点 #49~#57 + 一条 CSS）：
 *   ① 顶栏「PLC: 在线」原来拿 WS 通道状态冒充 PLC 状态，改成按 health 的四态；
 *   ② 告警事件改成按 id upsert + 支持 alarm-resolve（后端开始推真实告警）；
 *   ③ 能效比 / 制冷量 / 能效趋势曲线改成「演示 / 空」两态 —— 原来那个 2.8
 *      是「总功率×2.8 ÷ 总功率」的恒等式，不是实测，现场没有冷量计量表。
 *
 * v9 = 能耗 / 节能各拆成 3 个独立模块（锚点 #62~#76 + 两条 CSS）：
 *   「能耗数据」「节能数据」原来各是一个模块、内部三行（日/月/年）。现在拆成 6 张独立卡片，
 *   各自能拖、能缩放、能单独隐藏。布局不用重写 —— 布局算法本来就支持"两个一组横排"，
 *   把 6 个 key 配成 3 对，侧栏自动变成 3 行 × 2 列（左列能耗、右列节能）。
 *
 * v10 = 这 6 张卡压扁到页高的 1/3（锚点 #77~#79 + 两条 CSS）：
 *   v9 拆完以后侧栏 4 组（温湿度 + 3 对卡）均分 880 高，每张卡 208 高、三对合计 656
 *   （占页高 74.5%），一行数字撑着 208 的槽位，太占地方。改成：
 *     · jy() 支持"卡区"概念 —— 6 张卡合计锁死页高的 1/3（293），组数变化时每张自适应（3 对 → 每张 87）；
 *       温湿度不属于卡区，于是自动吃掉剩余高度（880 − 16 − 293 = 571），左栏铺满不留白。
 *       没配卡区标记的组（右栏的告警/月节能/年节能）仍然均分，最后一组仍贴底。
 *     88×3 + 16×2 = 296 = 880 的 33.6%，即"三张卡加起来占页高三分之一"。
 *     · 现场已保存的布局（v9 迁移过的 208 高、三行铺满）由 _mC() 一次性压扁；
 *       判据是"6 张卡等高 + 两两同行 + 每张卡高 > 110"，用户自己摆过的版面不会被冲掉。
 *
 * 只读写交付包内文件，不联网、不装依赖、不引入构建链。
 * 每处替换前先数命中次数，必须恰好 1 次，否则直接退出（绝不改半截）。
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');   /* PATCH/ -> 包根 */
const SRC = join(ROOT, 'dist/assets/index-DVYzGUmZ.js');               /* 原始产物，永不改动 */
const OUT_NAME = 'index-SaveState15.js';                                 /* v15：v13 + 显示设置（隐藏模块）跟随保存到后端 */
const OUT = join(ROOT, 'dist/assets', OUT_NAME);
const SRC_CSS = join(ROOT, 'dist/assets/index-B0pJsg8U.css');          /* 原始样式，永不改动 */
/* v10 起新增 2 条规则（88 高卡片的内边距收紧），所以 CSS 必须再换名 */
const OUT_CSS_NAME = 'index-SaveState15.css';
const OUT_CSS = join(ROOT, 'dist/assets', OUT_CSS_NAME);
const HTML = join(ROOT, 'dist/index.html');

/* v4 起只往 CSS 末尾追加规则，原文件一个字节都不动。
   之所以要单独出一个 CSS 文件：server.js 对 index-<hash>.css 发 immutable 一年缓存，
   同名改内容现场永远取不到新样式。 */
const CSS_APPEND = [
  /* v4：电机图标「无反馈」——比 .off 略亮，但同样不发光 */
  '.motor .mico.unknown{color:var(--c-dim);opacity:.62;' +
    'filter:grayscale(.35) drop-shadow(0 0 2px rgba(0,0,0,.6));animation:none}',
  /* v5：风柜卡右上角状态标签的两个新档 —— warn 改回琥珀色（原来是借用 alarm 的红色）、
     unk 用灰底虚线框（与「停机」的实线灰底区分开） */
  '.state-pill.warn{background:#fbbf2426;color:var(--c-warn);border:1px solid rgba(251,191,36,.4)}',
  '.state-pill.unk{background:#94a3b815;color:var(--c-dim);border:1px dashed rgba(148,163,184,.45)}',
  /* v5：整柜有故障时给卡片描红边（原来只有 warn 的黄边） */
  '.cab-card.fault{border-color:#f8717180}',
  /* v7：顶栏 PLC 状态的灰点（原样式只有 on 绿 / warn 黄两档；"未接入""模拟""未知"要灰） */
  '.dot.off{background:var(--c-dim);box-shadow:0 0 6px rgba(148,163,184,.35)}',
  /* v9：单卡模式下隐藏底部那行汇总结论（"去年同期当日… 去年同期同月…"）。
     一行卡片只需要自己那一个数；保留整行会让「日能耗」卡也写着"去年同期同月"，
     并且 6 个实例重复三遍。属性选择器前缀 en/sv 正好只命中这 6 个新模块。 */
  '.mod[data-mod^="en"] .sub.note,.mod[data-mod^="sv"] .sub.note{display:none!important}',
  /* v9：单卡内容垂直居中 —— 一行数字在 200px 高的槽位里贴顶会显得空。
     .mod-body 的内联样式只给了 display/flex-direction/gap，justify-content 从 class 生效。 */
  '.mod[data-mod^="en"] .mod-body,.mod[data-mod^="sv"] .mod-body{justify-content:center}',
  /* v10：卡片高度从 208 压到 88 以后，标题栏（.mod-head 5px 上下内边距）占掉的比例过高，
     内容区只剩不到 40px。上下内边距各收 2px，把省下的 6px 还给那一行数字。 */
  '.mod[data-mod^="en"] .mod-head,.mod[data-mod^="sv"] .mod-head{padding-top:3px;padding-bottom:3px}',
  '.mod[data-mod^="en"] .mod-body,.mod[data-mod^="sv"] .mod-body{padding-top:4px;padding-bottom:4px}',
].join('\n') + '\n';



/* ---------------- 锚点表 ----------------
 * 每条：[说明, 原文, 改后]。原文必须在原 bundle 里唯一出现，否则脚本直接失败。
 */
const PATCHES = [
  [
    '#1 Tt.W 的 clamp 放宽：W_MIN 1600→1200、W_MAX 3200→4800' +
      '（否则 1280x1024 被夹到 1600 下方长 145px 黑带、3840x1080 被夹到 3200 右侧长 580px 黑带）',
    'W_MIN:1600,W_MAX:3200',
    'W_MIN:1200,W_MAX:4800',
  ],
  [
    '#2 prepare 的布局分支：改为「按帧宽标记 k.layoutW 迁移旧坐标」，不再无条件 autoLayout 覆盖' +
      '（现场拖过的版面不再被冲掉）；同一帧宽只迁移一次（幂等）；同时新增 fillMig() 迁移函数',
    '(k.layoutAuto||!k.layout.cabinet)&&or()',
    'k.layoutW!==Tt.W&&(window.__fillRefit=(window.__fillRefit||0)+1,' +
      'k.layout&&Object.keys(k.layout).length?(fillMig(),k.layoutW=Tt.W):or())',
  ],
  [
    '#3 迁移函数 fillMig()（插在 or() 前面）+ or() 出口盖帧宽戳：' +
      "x'=round(x*Tt.W/W_src)、w'=round(w*Tt.W/W_src)，y/h 原样不动（W_src = k.layoutW，缺省 1920）",
    'function or(){',
    'function fillMig(){const L=k.layout,s=typeof k.layoutW==="number"&&k.layoutW>0?k.layoutW:1920;' +
      'if(!L||typeof L!=="object"||s===Tt.W)return;const q=Tt.W/s;' +
      'Object.keys(L).forEach(j=>{const I=L[j];' +
      'if(!I||typeof I!=="object"||typeof I.x!=="number"||typeof I.w!=="number"||' +
      'typeof I.y!=="number"||typeof I.h!=="number")return;' +
      'I.x=Math.round(I.x*q);I.w=Math.max(1,Math.round(I.w*q))})}' +
      'function or(){k.layoutW=Tt.W,',
  ],
  [
    '#4 整屏模式（无聚焦模块）下 f/c 强制 0：画布与模块包围盒相等时差额本来就是 0，这条只是兜底',
    'f.value=Math.floor(Math.max(0,w-C)*b/2),c.value=Math.floor(Math.max(0,x-A)*b/2)',
    'f.value=r.value?Math.floor(Math.max(0,w-C)*b/2):0,c.value=r.value?Math.floor(Math.max(0,x-A)*b/2):0',
  ],
  [
    '#5 布局落盘：写盘前把内存里的「当前帧」坐标换算回 1920 规范帧' +
      '（x*1920/(g.layoutW||1920)，w 同、y/h 不变）。于是磁盘上永远是 1920 帧那套坐标 ——' +
      '与 layout.default.json 同一坐标系、与旧 bundle 互相兼容、多窗口互不污染，且不需要改服务端、不用重启后端',
    'h("PUT","/api/v1/layout",g.layout)',
    'h("PUT","/api/v1/layout",(function(L,f){const q=1920/(f>0?f:1920);' +
      'if(q===1||!L||typeof L!=="object")return L;const O={};' +
      'Object.keys(L).forEach(function(j){const I=L[j];' +
      'if(!I||typeof I.x!=="number"||typeof I.w!=="number"||typeof I.y!=="number"||typeof I.h!=="number")return;' +
      'O[j]={x:Math.round(I.x*q),y:I.y,w:Math.max(1,Math.round(I.w*q)),h:I.h}});return O})(g.layout,g.layoutW||1920))',
  ],
  [
    '#6 hydrate 之后补一次 prepare+apply：等字体就绪 → 60ms → 派发 window resize，' +
      '走框架自己的 P（prepare+apply+重挂拖拽，自带 150ms 防抖）',
    'de.fetchInitial().then(t=>{t&&mg(t)}).catch(()=>{})',
    'de.fetchInitial().then(t=>{t&&mg(t)}).catch(()=>{}).then(()=>{const d=document,f=d.fonts,' +
      'go=()=>window.dispatchEvent(new Event("resize")),late=()=>setTimeout(go,60);' +
      'f&&f.ready?f.ready.then(late).catch(late):late()})',
  ],
  [
    '#7 prepare 次数计数器（验收用守卫日志：window.__fillPrep / __fillRefit，不参与业务）',
    'function g(){const y=p();',
    'function g(){window.__fillPrep=(window.__fillPrep||0)+1;const y=p();',
  ],
  [
    '#8 ★P2 WS 风柜全量推送补齐 prepare：mg(t.state) 会用服务端全量覆盖 k.layout（回到 1920 规范帧）、' +
      '并删掉 payload 里没有的 k.layoutW，之后原本没有任何重新测量 → 大屏退回 1920 坐标铺在 Tt.W 宽的画布上，' +
      '左右黑边稳定复发（而且那句 flash 文案还写着「大屏已自动重排」）。这里补一次 resize 派发，走 P 的 150ms 防抖。' +
      'cd.flash 文案与 console.warn 分支原样保留',
    'mg(t.state)?(Bt(),',
    'mg(t.state)?(Bt(),window.dispatchEvent(new Event("resize")),',
  ],

  /* ================= v3：能耗 / 节能数据源口径 ================= */

  [
    '#9 ★判定层入口：在 zn() 前面插入一组只读开关（__EV + EOk/SOk/BOk/EZero/ERsn/ENv/EBv/EVtitles）。' +
      'zn(e,t) 与 r0(e,t) 会把「没有数据」兜底成出厂演示常量（e 无效就返回 t），所以判定不能靠数据本身，' +
      '必须靠这组显式标志 —— 这是本次最容易踩的坑。标志来自 /api/v1/energy/summary 的 view 段，' +
      '并缓存在 localStorage（wfzl_energy_view_v1），刷新时先按上次结论渲染，避免「先出一组假数字再跳成 --」',
    'function zn(t,e){return typeof t=="number"&&isFinite(t)?t:e}',
    'let __EV=null;try{const c=JSON.parse(localStorage.getItem("wfzl_energy_view_v1")||"null");' +
      'c&&typeof c=="object"&&(__EV=c)}catch(e){}' +
      'function EVs(c){__EV=c||null;try{c?localStorage.setItem("wfzl_energy_view_v1",JSON.stringify(c)):' +
      'localStorage.removeItem("wfzl_energy_view_v1")}catch(e){}}' +
      'function EOk(){return !!(__EV&&__EV.energyOk)}function SOk(){return !!(__EV&&__EV.saveOk)}' +
      'function BOk(){return !!(__EV&&__EV.baseOk)}function EZero(){return !!(__EV&&__EV.zeroUse)}' +
      'function ERsn(w){const t=__EV&&__EV.reasonText;return (t&&t[w])||""}' +
      'function ENv(x){return EOk()&&typeof x=="number"&&isFinite(x)?x:void 0}' +
      'function EBv(x){return BOk()&&typeof x=="number"&&isFinite(x)?x:void 0}' +
      'function EVtitles(){const t=(__EV&&__EV.reasonText)||{},ids=[["enDay","energy"],["enMonth","energy"],' +
      '["enYear","energy"],["enNow","energy"],["enLastDay","base"],["enLastMo","base"],["moCur","saving"],' +
      '["moRate","saving"],["moUse","energy"],["moBase","base"],["moYear","saving"],["svPct","saving"],' +
      '["svDay","saving"],["svMonth","saving"],["svYear","saving"],["svDayRate","saving"],' +
      '["svMonthRate","saving"],["svYearRate","saving"],["svUseYear","energy"],["svLastYear","base"],' +
      '["svCoal","saving"],["yrSaved","saving"],["yrCoal","saving"],["yrCo2","saving"],["yrYoy","saving"],' +
      '["yrLast","base"]];ids.forEach(function(z){const el=document.getElementById(z[0]);if(!el)return;' +
      'const ok=z[1]=="energy"?EOk():z[1]=="saving"?SOk():BOk();' +
      'ok?el.removeAttribute("title"):el.setAttribute("title",t[z[1]]||"--")})}' +
      'function zn(t,e){return typeof t=="number"&&isFinite(t)?t:e}',
  ],
  [
    '#10 数字格式化 B()：null / undefined / NaN 一律输出 "--"（与温度读不到时的 -- 一致）。' +
      '门控值统一用 void 0 表示「不可显示」：undefined 参与算术会得到 NaN，' +
      '于是 B(yearSaved*0.32/1e3,2) 这类派生显示也自动变成 --，不会退化成一串 0.00',
    'function B(t,e=1){return(Number(t)||0).toFixed(e)}',
    'function B(t,e=1){return t==null||!isFinite(Number(t))?"--":(Number(t)||0).toFixed(e)}',
  ],
  [
    '#11 Rr() 头：拆出「节能侧今年实测」的副本。演示模式（view.zeroUse）下节能侧按 0 处理 —— ' +
      '这样节能三块显示的是固定演示常量（152.4 / 4010 / 42560 / 环比 +5080.9%），' +
      '而不是「去年同期 - 演示能耗」这种既不是实测也不是演示的混合数；能耗侧仍用演示月度数组',
    'i[r]=Number(l.toFixed(1));const f=Math.max(0,s-o)',
    'i[r]=Number(l.toFixed(1));const ZZ=EZero(),iz=ZZ?i.map(function(){return 0}):i,oz=ZZ?0:o,lz=ZZ?0:l;' +
      'const f=Math.max(0,s-oz)',
  ],
  [
    '#12 Rr() 尾：节能侧数学改用 iz/oz/lz；返回值按 view 门控 —— ' +
      '节能类（todaySaved/monthSaved/yearSaved/mom/rate/yearBase）在 !saveOk 时置 void 0，' +
      '去年基准（monthBase/lastBase）在 !baseOk 时置 void 0，年实测（yearUse）在 !energyOk 时置 void 0；' +
      'useYear/lastYear 两个数组原样保留（图表用 na 短路，导出用它们算 CSV）',
    'const f=Math.max(0,s-oz),c=s>0?f/s*100:0,h=a[r],v=Math.max(0,h-l),p=a[Math.max(0,r-1)],' +
      'g=Math.max(0,p-u),m=g>0?(v-g)/g*100:0;let y=0,_=0,b=0;' +
      'for(let w=0;w<n;w++)y+=Math.max(0,a[w]-i[w]),_+=a[w],b+=i[w];const S=_>0?y/_*100:0;' +
      'return{todaySaved:f,todayRate:c,monthSaved:v,lastSaved:g,mom:m,monthBase:h,lastBase:p,' +
      'useYear:i,lastYear:a,cur:r,days:n,yearSaved:y,yearBase:_,yearUse:b,yearRate:S}}',
    'const f=Math.max(0,s-oz),c=s>0?f/s*100:0,h=a[r],v=Math.max(0,h-lz),p=a[Math.max(0,r-1)],g=Math.max(0,p-u),' +
      'm=g>0?(v-g)/g*100:0;let y=0,_=0,bb=0;' +
      'for(let w=0;w<n;w++)y+=Math.max(0,a[w]-iz[w]),_+=a[w],bb+=i[w];const S=_>0?y/_*100:0,' +
      'OKs=SOk(),OKe=EOk(),OKb=BOk(),' +
      'R={todaySaved:f,todayRate:c,monthSaved:v,lastSaved:g,mom:m,monthBase:h,lastBase:p,' +
      'useYear:i,lastYear:a,cur:r,days:n,yearSaved:y,yearBase:_,yearUse:OKe?bb:void 0,yearRate:S,' +
      'na:!OKs,nea:!OKe};' +
      'OKs||(R.todaySaved=void 0,R.todayRate=void 0,R.monthSaved=void 0,R.lastSaved=void 0,' +
      'R.mom=void 0,R.yearSaved=void 0,R.yearRate=void 0,R.yearBase=void 0),' +
      'OKb||(R.monthBase=void 0,R.lastBase=void 0);return R}',
  ],
  [
    '#13 ex()（点开模块看分项）：能耗模式的今日 / 本月基数也走 EOk 门控，' +
      '否则「读不到数据」会以 0.0 的身份被分摊到 8 台电机上',
    'function ex(t){const e=Rr(),r=k.energy||{},n=t==="saving",' +
      'i=n?e.todaySaved:zn(r.todayUse,Hr.energy.todayUse),' +
      'a=n?e.monthSaved:zn(r.monthUse,Hr.energy.monthUse),o=n?e.yearSaved:e.yearUse,',
    'function ex(t){const e=Rr(),r=k.energy||{},n=t==="saving",' +
      'i=n?e.todaySaved:(EOk()?zn(r.todayUse,Hr.energy.todayUse):void 0),' +
      'a=n?e.monthSaved:(EOk()?zn(r.monthUse,Hr.energy.monthUse):void 0),o=n?e.yearSaved:e.yearUse,',
  ],
  [
    '#14 对比节能曲线（nL）：Rr().na 为真时直接给「无数据」图，' +
      '不进 lastSaved.toFixed() 那条会抛异常的分支（控制台不能报错）',
    'function nL(t,e){const n=Sg(11,(e||{}).k),i=[],a=[];',
    'function nL(t,e){if(t&&t.na)return{animation:!1,grid:{left:8,right:8,top:8,bottom:8},' +
      'xAxis:{show:!1},yAxis:{show:!1},series:[],title:{text:ERsn("saving")||"--",subtext:"",' +
      'left:"center",top:"middle",textStyle:{color:"#7f8ea3",fontSize:12,fontWeight:"normal"}}};' +
      'const n=Sg(11,(e||{}).k),i=[],a=[];',
  ],
  [
    '#15 年节能柱状（ax）：同上，na 时给「无数据」图，绕开 lastYear[u].toFixed()',
    'function ax(t,e){const r=e||{},n=r.fontSize?Math.round(r.fontSize):Sg(11,r.k),',
    'function ax(t,e){if(t&&t.na)return{animation:!1,grid:{left:8,right:8,top:8,bottom:8},' +
      'xAxis:{show:!1},yAxis:{show:!1},series:[],title:{text:ERsn("saving")||"--",subtext:"",' +
      'left:"center",top:"middle",textStyle:{color:"#7f8ea3",fontSize:12,fontWeight:"normal"}}};' +
      'const r=e||{},n=r.fontSize?Math.round(r.fontSize):Sg(11,r.k),',
  ],
  [
    '#16 顶栏「总功率」：EOk 为假（没有可信的 8 台功率）时显示 --，' +
      '并把原因写进 title。同时改用 B() 格式化 —— 原来的 .toFixed(1) 遇到 void 0 会抛异常',
    'd("b",null,T(L(Mn)().toFixed(1))+"kW",1)',
    'd("b",{title:EOk()?null:ERsn("energy")},T(EOk()?L(Mn)().toFixed(1):"--")+"kW",1)',
  ],
  [
    '#17 顶栏「今日节电」：SOk 为假时显示 --（这是纯节能指标，必须两条前提都成立）',
    'd("b",null,T(L(Jw)().toFixed(1))+"kWh",1)',
    'd("b",{title:SOk()?null:ERsn("saving")},T(SOk()?L(Jw)().toFixed(1):"--")+"kWh",1)',
  ],
  [
    '#17b 顶栏与被 Jw() 复用的那处算式：零实测模式下「今日实测」按 0 处理，' +
      '与节能模块同口径 —— 否则顶栏会算出 152.4-128.6=23.8，而节能模块显示 152.4，两处对不上',
    'function Jw(){return Math.max(0,(k.energy.lastYearToday||0)-k.energy.todayUse)}',
    'function Jw(){return Math.max(0,(k.energy.lastYearToday||0)-(EZero()?0:k.energy.todayUse))}',
  ],
  [
    '#18 能耗模块「日能耗」：k.energy.todayUse 是裸读，直接按 EOk 门控',
    '{name:"日能耗",sub:"今日",value:s.todayUse,id:"enDay"}',
    '{name:"日能耗",sub:"今日",value:ENv(s.todayUse),id:"enDay"}',
  ],
  [
    '#19 能耗模块「月能耗」：同上',
    '{name:"月能耗",sub:"本月",value:s.monthUse,id:"enMonth"}',
    '{name:"月能耗",sub:"本月",value:ENv(s.monthUse),id:"enMonth"}',
  ],
  [
    '#20 能耗模块标题右侧「实时 x kW」：EOk 为假时 -- 并带 title',
    'd("span",EI,"实时 "+T(L(B)(L(Mn)(),1))+" kW",1)',
    'd("span",Object.assign({},EI,{title:EOk()?null:ERsn("energy")}),' +
      '"实时 "+T(L(B)(EOk()?L(Mn)():void 0,1))+" kW",1)',
  ],
  [
    '#21 能耗模块脚注「去年同期当日」：这是去年基准，按 BOk 门控' +
      '（k.energy.lastYearToday 无论什么模式都还是 baseline.json 的出厂常量，真实模式下必须挡住）',
    'd("b",HI,T(L(B)(i.value.lastYearToday,1)),1)',
    'd("b",Object.assign({},HI,{title:BOk()?null:ERsn("base")}),T(L(B)(EBv(i.value.lastYearToday),1)),1)',
  ],
  [
    '#22 月节能模块「本月实际」：k.energy.monthUse 裸读，按 EOk 门控',
    'd("b",AV,T(L(B)(n.value.monthUse,1)),1)',
    'd("b",Object.assign({},AV,{title:EOk()?null:ERsn("energy")}),T(L(B)(ENv(n.value.monthUse),1)),1)',
  ],
  [
    '#23 月节能模块「环比」徽标：mom 为 void 0 时整段换成「环比 --」，' +
      '不要出现「环比 +--%」这种半截字符串',
    ',id:"moRate"},T(r.value.mom>=0?"环比 +":"环比 ")+T(L(B)(r.value.mom,1))+"% ",3)',
    ',id:"moRate",title:SOk()?null:ERsn("saving")},' +
      'T(r.value.mom==null?"环比 -- ":T(r.value.mom>=0?"环比 +":"环比 ")+T(L(B)(r.value.mom,1))+"% "),3)',
  ],
  [
    '#24 节能模块标题右侧「节能率 x%」：rate 为空时不拼字符串，直接显示「节能率 --」',
    'd("span",ZV,"节能率 "+T(L(B)(n.value.yearRate,1))+"%",1)',
    'd("span",Object.assign({},ZV,{title:SOk()?null:ERsn("saving")}),' +
      'T(n.value.yearRate==null?"节能率 --":"节能率 "+L(B)(n.value.yearRate,1)+"%"),1)',
  ],
  [
    '#25 节能模块每行的节能率：saved 为空时 rate 也跟着空（否则 0/基准 会算出 0.0%）',
    'rate:c>0?f/c*100:0',
    'rate:f!=null&&c>0?f/c*100:void 0',
  ],
  [
    '#26 节能模块每行「↓x%」徽标：rate 为空时显示 --，不要「↓--」',
    'd("span",{class:"badge ok erow-r",id:s.id+"Rate"},"↓"+T(L(B)(s.rate,1))+"%",9,r8)',
    'd("span",{class:"badge ok erow-r",id:s.id+"Rate"},' +
      'T(s.rate==null?"--":"↓"+L(B)(s.rate,1)+"%"),9,r8)',
  ],
  [
    '#27 fetchEnergy：把后端新增的 view / baseline 两段原样透传（不再只取三个数字）',
    ',source:g.source==="plc"?"plc":"none",ts:String(g.ts||"")}',
    ',source:g.source==="plc"?"plc":"none",ts:String(g.ts||""),view:g.view||null,baseline:g.baseline||null}',
  ],
  [
    '#28 ★落标志：节能汇总到达后写入 view（含原因文案）、把「已配置的去年基准」搬进 k.energy、' +
      '并给 26 个 id 节点补 title。k.energy.__evTs 是故意加的：标志本身不是响应式变量，' +
      '靠这一个响应式赋值保证门控变化当帧就重算',
    'k.energy.monthlyUse=t.monthlyUse.slice(),Bt())}',
    'k.energy.monthlyUse=t.monthlyUse.slice(),(function(b){' +
      'b&&b.configured&&Array.isArray(b.lastYearMonthly)&&b.lastYearMonthly.length===12&&' +
      'typeof b.lastYearToday=="number"&&(k.energy.lastYearToday=b.lastYearToday,' +
      'k.energy.lastYearMonthly=b.lastYearMonthly.slice(),' +
      'typeof b.lastMonthUse=="number"&&(k.energy.lastMonthUse=b.lastMonthUse))})(t.baseline),' +
      'EVs(t.view||null),k.energy.__evTs=Date.now(),Bt(),EVtitles(),' +
      'setTimeout(EVtitles,60),setTimeout(EVtitles,400))}',
  ],
  [
    '#30 ★干掉「本地模拟推进」里的能耗自增：sim 模式下 localTick() 为真，' +
      'setInterval 每 LS 毫秒跑一次 uP()，里面会把 Mn()*lP/60 加进 k.energy.todayUse/monthUse —— ' +
      '这就是用户说的「模拟从站积分出来的缓慢增长的累计值」（60s 后被 ZM() 打回演示常量，形成锯齿）。' +
      '演示模式（zeroUse）下把增量置 0，能耗三块稳定显示 128.6 / 3862.4；真实模式行为不变',
    'const e=k.energy,r=Mn()*lP/60;e.todayUse+=r,e.monthUse+=r,',
    'const e=k.energy,r=EZero()?0:Mn()*lP/60;e.todayUse+=r,e.monthUse+=r,',
  ],

  /* ================= v4：电机运行状态真判定（unknown） =================
   * 后端在「真实模式且 PLC 反馈不可信」时下发 state='unknown'。
   * 这四个字在前端要贯彻到五个地方：图标的发光 / 文案 / 气流是否转 / 表格徽标 / CSV 导出。
   * 少改一处，界面就会出现「灰着灯却写运行」这种自相矛盾。 */

  [
    '#31★ CabPort 取状态时的缺省值：电机对象整个找不到时给 unknown，' +
      '不再给 "alarm"（以前会亮黄灯，等于"没有数据"被当成"告警"）',
    'n.value?n.value.state:"alarm"',
    'n.value?n.value.state:"unknown"',
  ],
  [
    '#32★ 发光映射：unknown 单独一个 class（灰显不发光）。原来除 off/run/fault 之外' +
      '一律落到 warn 黄灯，所以"没接 PLC"会闪成"告警"，比假绿还误导',
    'p.value==="fault"?"fault":"warn"',
    'p.value==="fault"?"fault":p.value==="unknown"?"unknown":"warn"',
  ],
  [
    '#33 文案映射：unknown → 无反馈（写进图标的 alt / title，鼠标悬停可见）',
    'p.value==="fault"?"故障":"告警"',
    'p.value==="fault"?"故障":p.value==="unknown"?"无反馈":"告警"',
  ],
  [
    '#34★ 风口转子的气流是否停：unknown 也停（.rotor.stopped）。' +
      '以前只看 state==="off"，没有 PLC 时 8 台电机旁边全是流动的气流线 —— 那是最强的"在运行"暗示',
    '!n.value||n.value.state==="off"',
    '!n.value||n.value.state==="off"||n.value.state==="unknown"',
  ],
  [
    '#35 分项能耗弹窗 ex()：unknown → 无反馈（功率本来就是 --，文案别写"运行"）',
    'c.state==="alarm"?"告警":"运行"',
    'c.state==="unknown"?"无反馈":c.state==="alarm"?"告警":"运行"',
  ],
  [
    '#36 实时数据页 · 状态徽标颜色：unknown 归到灰（原来落到 no = 红点）',
    'i=_=>_.state==="run"?"ok":_.state==="off"?"gray":"no"',
    'i=_=>_.state==="run"?"ok":_.state==="off"||_.state==="unknown"?"gray":"no"',
  ],
  [
    '#37 实时数据页 · 状态文案：unknown → 无反馈（原来落到"停机"）',
    'a=_=>_.state==="run"?"运行":_.state==="alarm"?"告警"',
    'a=_=>_.state==="run"?"运行":_.state==="unknown"?"无反馈":_.state==="alarm"?"告警"',
  ],
  [
    '#38 风柜管理页 · 状态文案：unknown → 无反馈（原来落到"停机"）',
    'i=p=>p.state==="run"?"运行":p.state==="alarm"?"告警"',
    'i=p=>p.state==="run"?"运行":p.state==="unknown"?"无反馈":p.state==="alarm"?"告警"',
  ],
  [
    '#39 风柜管理页 · 状态徽标颜色：unknown 归到灰',
    'a=p=>p.state==="run"?"ok":p.state==="off"?"gray":"no"',
    'a=p=>p.state==="run"?"ok":p.state==="off"||p.state==="unknown"?"gray":"no"',
  ],
  [
    '#40 CSV 报表导出的「状态」列：unknown → 无反馈（原来落到"运行"，导出的表会撒谎）',
    'u.state==="off"?"停机":u.state==="fault"?"故障"',
    'u.state==="unknown"?"无反馈":u.state==="off"?"停机":u.state==="fault"?"故障"',
  ],
  [
    '#41 能耗数据页 · 分项表状态文案 + 徽标颜色：unknown → 无反馈 / 灰',
    'stateTxt:f.state==="run"?"运行":f.state==="off"?"停机"',
    'stateTxt:f.state==="run"?"运行":f.state==="unknown"?"无反馈":f.state==="off"?"停机"',
  ],
  [
    '#42 能耗数据页 · 徽标颜色：unknown 归到灰',
    'stateCls:f.state==="run"?"ok":f.state==="off"?"gray":"no"',
    'stateCls:f.state==="run"?"ok":f.state==="off"||f.state==="unknown"?"gray":"no"',
  ],

  /* ================= v5：风柜状态真判定 =================
   * 后端把 cabinet.state 改成「名下两台电机派生」的结果（run / warn / fault / off / unknown）。
   * 前端原来只有三档文案（运行/预警/停机）和三档配色（run/alarm/off），
   * 不补 fault 与 unknown 两个分支的话，故障会掉进"停机"灰、无反馈会掉进"预警"红 —— 都比不显示更糟。 */

  [
    '#43★ 风柜卡右上角标签的文案：补 fault（故障）与 unknown（无反馈）两档。' +
      '原来除 run/warn 之外一律显示"停机"，故障也会写成停机',
    'v=x=>x.state==="run"?"运行":x.state==="warn"?"预警":"停机"',
    'v=x=>x.state==="run"?"运行":x.state==="warn"?"预警":x.state==="fault"?"故障":' +
      'x.state==="unknown"?"无反馈":"停机"',
  ],
  [
    '#44★ 风柜卡标签的配色：warn 改走新的琥珀档（原来借用 alarm = 红色，预警和故障看起来一样）、' +
      'fault 用红、unknown 用灰虚线（与「停机」的实线灰底区分）',
    'p=x=>"state-pill "+(x.state==="run"?"run":x.state==="warn"?"alarm":"off")',
    'p=x=>"state-pill "+(x.state==="run"?"run":x.state==="warn"?"warn":' +
      'x.state==="fault"?"alarm":x.state==="unknown"?"unk":"off")',
  ],
  [
    '#45 风柜卡整卡描边：有故障也描边（原来只有 warn 的黄边，故障柜子看上去和正常一样）',
    'class:gt(["cab-card",{warn:A.state==="warn",off:h(A)}])',
    'class:gt(["cab-card",{warn:A.state==="warn",fault:A.state==="fault",off:h(A)}])',
  ],
  [
    '#46 风柜管理页 · 每张柜子的状态徽标：同样是 run/warn/fault/unknown/停机 五档',
    'd("span",{class:gt(["badge",m.c.state==="run"?"ok":"warn"])},T(m.c.state==="run"?"运行":"预警"),3)',
    'd("span",{class:gt(["badge",m.c.state==="run"?"ok":m.c.state==="warn"?"warn":' +
      'm.c.state==="fault"?"no":"gray"])},T(m.c.state==="run"?"运行":m.c.state==="warn"?"预警":' +
      'm.c.state==="fault"?"故障":m.c.state==="unknown"?"无反馈":"停机"),3)',
  ],

  /* ================= v6：在线率口径（v4 引入的连带问题） =================
   * v4 让电机有了第四个状态 unknown，但「设备在线」的统计口径还是 state!=="off" ——
   * unknown 既不等于 off 也不等于 run，于是「8 台全无反馈」被算成「8 台在线 = 100%」。
   * 正确口径是「有可信反馈」：state 有值且不是 unknown。
   * （真停机 off 仍算在线 —— 设备在线但停机，这两件事不一样。） */

  [
    '#47★ 顶栏「设备在线 %」口径：state!=="off" → 有可信反馈（state && state!=="unknown"）。' +
      '不改的话 PLC 一根线没接时这里也显示 100%',
    'function fP(){const t=k.fans.filter(e=>e.state!=="off").length;' +
      'return Math.round(t/k.fans.length*100)}',
    'function fP(){const t=k.fans.filter(e=>e.state&&e.state!=="unknown").length;' +
      'return Math.round(t/k.fans.length*100)}',
  ],
  [
    '#48 能耗数据页「kW · N 台在线」同一口径（否则两处数字对不上）',
    'i=Y(()=>k.fans.filter(u=>u.state!=="off").length)',
    'i=Y(()=>k.fans.filter(u=>u.state&&u.state!=="unknown").length)',
  ],
  /* ================= v7（第 6 轮）：PLC 真实状态 / 告警事件 / 能效比三态 ================= */
  [
    '#49 顶栏「PLC: 在线/离线」读的是 dataStatus.online —— 那是「前端到后端的 WS 通道」，' +
      'PLC 一根线没接也照样写"在线"。改成按 dataStatus.plc（由 #50 从 health 里算出来）四态：' +
      '在线 / 离线 / 未接入 / 模拟；通道断开时显示「未知」，不假装在线',
    'd("span",{class:gt(["dot",L(r).dataStatus.online?"on":"warn"])},null,2),' +
      's[0]||(s[0]=J("PLC:",-1)),d("b",null,T(L(r).dataStatus.online?"在线":"离线"),1)',
    'd("span",{class:gt(["dot",PLCdot(L(r).dataStatus)])},null,2),' +
      's[0]||(s[0]=J("PLC:",-1)),d("b",{title:PLCtip(L(r).dataStatus)},' +
      'T(PLCtxt(L(r).dataStatus)),1)',
  ],
  [
    '#50 health 每 5 秒拉一次（原来只在 WS 连上那一刻拉一次），把 PLC 状态一起算出来：' +
      'sim→模拟 / modbus 未启用→未接入 / 已启用但 connected=false→离线 / 否则在线。' +
      '这格以前是"通道状态冒充 PLC 状态"，现场一拔网线就能看出是假的',
    'o.ctx.onStatus(Object.assign({latency:0},f(y)))',
    'o.ctx.onStatus(Object.assign({latency:0,plc:PLCof(y)},f(y)))',
  ],
  [
    '#51 告警事件：由「来一条就 unshift 一条」改成按 id upsert，并支持 alarm-resolve —— ' +
      '后端第 6 轮起会推真实告警，异常恢复后必须从大屏消失（否则"已经好了"的东西一直挂着）；' +
      'upsert 同时避免"确认后又收到一次广播"插出重复行',
    't.kind==="alarm"&&t.alarm&&k.alarms.unshift(t.alarm)',
    't.kind==="alarm"&&t.alarm&&(k.alarms.some(x=>x.id===t.alarm.id)?' +
      'Object.assign(k.alarms.find(x=>x.id===t.alarm.id),t.alarm):k.alarms.unshift(t.alarm))' +
      ',t.kind==="alarm-resolve"&&t.id!=null&&(k.alarms=k.alarms.filter(x=>x.id!==t.id))',
  ],
  [
    '#52 能效比原来是个恒等式：tx() 算的是「总功率×2.8 ÷ 总功率」，与设备无关；' +
      '制冷量也是拿 ×2.8 反推的假设值 —— 现场没有冷量计量表。改成读后端 view.cool：' +
      '演示模式显示 2.8（title 标注"估算"），真实模式没有冷量计量就返回 null → 界面显示 --。' +
      '同时补齐顶栏 PLC 四态用的四个小函数',
    'function tx(){const t=Mn();return t>0?t*2.8/t:0}',
    'function PLCof(h){const t=h&&h.transport||{},m=h&&h.modbus||{};return t.kind==="sim"?"sim":' +
      '!m.enabled?"none":(m.stats&&m.stats.connected)?"on":"off"}' +
      'function PLCst(s){if(!s||s.online===!1)return"unknown";const p=s.plc;' +
      'return p==="on"?"on":p==="off"?"off":p==="sim"?"sim":p==="none"?"none":"unknown"}' +
      'function PLCtxt(s){const v=PLCst(s);return v==="on"?"在线":v==="off"?"离线":' +
      'v==="sim"?"模拟":v==="none"?"未接入":"未知"}' +
      'function PLCdot(s){const v=PLCst(s);return v==="on"?"on":v==="off"?"warn":"off"}' +
      'function PLCtip(s){const v=PLCst(s);return v==="on"?"PLC 已连通：Modbus 通道在轮询且读得到点位":' +
      'v==="off"?"PLC 离线：Modbus 通道已启用但连不上（查设置页的通讯参数）":' +
      'v==="sim"?"演示模式：内置模拟从站，没有真实 PLC":' +
      'v==="none"?"PLC 未接入：config.modbus.enabled=false，电机状态与能耗无法判定":' +
      '"前端到后端的实时通道已断开，PLC 状态未知"}' +
      'function COk(){void(k.energy&&k.energy.__evTs);return !!(__EV&&__EV.coolOk)}' +
      'function CoolCop(){if(!COk())return null;const c=Number(__EV.cool&&__EV.cool.cop);' +
      'return isFinite(c)?c:null}' +
      'function CoolP(){const t=Mn();return COk()&&CoolCop()!=null?t*CoolCop():null}' +
      'function CRsn(){const c=__EV&&__EV.cool;return (c&&c.reasonText)||""}' +
      'function tx(){return Mn()>0&&CoolCop()!=null?CoolCop():null}',
  ],
  [
    '#53 能效趋势曲线 hP()：原来固定用「当前功率×2.8×20 个系数」生成，不是历史记录。' +
      '没有冷量计量时返回 {na:true}，让图表走「无数据」分支，而不是画一条假曲线',
    'function hP(t){const e=Math.max(2,Math.min(120,Math.round(Number(t))||Lh.length)),r=Mn()*2.8,n=[];',
    'function hP(t){const e=Math.max(2,Math.min(120,Math.round(Number(t))||Lh.length));' +
      'if(!COk())return{na:!0};const r=CoolP(),n=[];',
  ],
  [
    '#54 折线图 iL() 增加 na 分支（与 #53 配套）：没有数据时在图表中央显示原因文案，' +
      '而不是把 {na:true} 当数组去算平均值',
    'function iL(t,e,r){const n=r||{},i=n.fontSize?Math.round(n.fontSize):Sg(11,n.k),a=n.unit||"kW",',
    'function iL(t,e,r){if(t&&t.na)return{animation:!1,grid:{left:8,right:8,top:8,bottom:8},' +
      'xAxis:{show:!1},yAxis:{show:!1},series:[],title:{text:CRsn()||"--",subtext:"",left:"center",' +
      'top:"middle",textStyle:{color:"#7f8ea3",fontSize:12,fontWeight:"normal"}}};' +
      'const n=r||{},i=n.fontSize?Math.round(n.fontSize):Sg(11,n.k),a=n.unit||"kW",',
  ],
  [
    '#55 实时数据页「系统制冷量」：原来写死 Mn()*2.8，没有冷量计量时就是编出来的数',
    'v=Y(()=>Mn()*2.8)',
    'v=Y(()=>CoolP())',
  ],
  [
    '#56 让 #52 的判定能挂到 title：EVtitles 的 id 表补 eCool（系统制冷量）/ eEer（综合能效比），' +
      '判定链加 cool 分支 —— 有值时清掉 title，没值时把原因写进 title（鼠标悬停可见）',
    '["yrLast","base"]];ids.forEach(function(z){const el=document.getElementById(z[0]);if(!el)return;' +
      'const ok=z[1]=="energy"?EOk():z[1]=="saving"?SOk():BOk();',
    '["yrLast","base"],["eCool","cool"],["eEer","cool"]];ids.forEach(function(z){' +
      'const el=document.getElementById(z[0]);if(!el)return;' +
      'const ok=z[1]=="energy"?EOk():z[1]=="saving"?SOk():z[1]=="cool"?COk():BOk();',
  ],
  [
    '#57 「能效趋势」标题上的 tag：原来写死"示例数据"，真实模式下会同时出现"示例数据"和"无数据"，' +
      '自相矛盾。改成按 COk() 显示；同时去掉 b[6] 静态缓存（缓存节点不会随状态更新）',
    'b[6]||(b[6]=d("span",{class:"tag"},"示例数据",-1))',
    'd("span",{class:"tag"},T(COk()?"示例数据":"无数据"),1)',
  ],
  /* ================= v8（第 7 轮）：顶栏「模式 / 调节 / 群控」默认隐藏 =================
     这三个格子没有一个是动态的：模式读 group.mode（后端从不写，恒为基线"全自动"），
     调节是常量 "温差预测"，群控是字面量 "露点安全边界"。
     而且「模式」和群控页自相矛盾（群控页按 outdoorTemp<=transTemp 判定为"过渡季"，顶栏写"全自动"）。
     既然都不可信，就别占着顶栏 —— 默认隐藏，需要时在「显示设置」里打开。
     开关存独立的 localStorage 键（wfzl_topchips），不放 settings：settings 会被后端下发的全量整体覆盖
     （hydrate 的 Fc() 是整体替换），放进去刷新就丢。 */
  [
    '#58 顶栏三格开关的读取函数 + ui store 增加 topChips（默认从 localStorage 读，读不到 = 隐藏）',
    'const Qt=kD("ui",()=>{',
    'function _TC(){try{return localStorage.getItem("wfzl_topchips")==="1"}catch(e){return !1}}' +
      'const Qt=kD("ui",()=>{',
  ],
  [
    '#59 ui store 的 state 里挂上 topChips（默认 false = 三个标签隐藏）',
    'screenScale:1});let e=null;',
    'screenScale:1,topChips:_TC()});let e=null;',
  ],
  [
    '#60 顶栏：模式 / 调节 / 群控 三格改成按 ui.topChips 条件渲染。用数组展开而不是 Fragment —— ' +
      '这三个节点原本是 d("div",N8,[...]) 的 children，展开后子节点数量随开关变化，不需要额外 vnode',
    'd("span",F8,[s[2]||(s[2]=J("模式:",-1)),d("b",null,T(L(k).group.mode),1)]),' +
      'd("span",{class:"chip"},[s[3]||(s[3]=J("调节:",-1)),d("b",null,T(W8))]),' +
      's[4]||(s[4]=d("span",{class:"chip"},[J("群控:"),d("b",{style:{color:"#a5b4fc"}},' +
      '"露点安全边界")],-1))',
    '...(L(r).topChips?[d("span",F8,[s[2]||(s[2]=J("模式:",-1)),' +
      'd("b",null,T(L(k).group.mode),1)]),d("span",{class:"chip"},' +
      '[s[3]||(s[3]=J("调节:",-1)),d("b",null,T(W8))]),d("span",{class:"chip"},' +
      '[J("群控:"),d("b",{style:{color:"#a5b4fc"}},"露点安全边界")])]:[])',
  ],
  [
    '#61 「显示设置」面板里加开关：说明文字之后、模块表之前。点一下切换并写 localStorage，' +
      '页面内立即生效（ui 是 reactive），刷新后由 #58 读回来',
    '"分别控制每个模块是否出现在首页大屏、底部导航入口是否显示，以及每台风柜的显隐。"+' +
      'T(a.value?"当前有 "+a.value+" 项被收起。":"当前全部显示。"),1)',
    '"分别控制每个模块是否出现在首页大屏、底部导航入口是否显示，以及每台风柜的显隐。"+' +
      'T(a.value?"当前有 "+a.value+" 项被收起。":"当前全部显示。"),1),' +
      'd("div",{style:{display:"flex","align-items":"center","justify-content":"space-between",' +
      'gap:"12px",margin:"10px 0 14px",padding:"8px 10px",' +
      'border:"1px solid rgba(148,163,184,.28)","border-radius":"8px"}},' +
      '[d("span",{style:{"font-size":"13px",color:"var(--c-muted)"}},' +
      '"顶栏状态标签（模式 / 调节 / 群控）"),d("button",' +
      '{class:gt(["btn sm",{primary:!!n.ui.topChips}]),onClick:()=>{' +
      'const nx=!n.ui.topChips;n.ui.topChips=nx;' +
      'try{localStorage.setItem("wfzl_topchips",nx?"1":"0")}catch(e){}}},' +
      'T(n.ui.topChips?"已显示":"已隐藏"),1)])',
  ],

  /* ================= v9（第 8 轮）：能耗 / 节能各拆成 3 个独立模块 =================
     原来「能耗数据」和「节能数据」各是一个模块，内部是三行（日 / 月 / 年）。
     现在拆成 6 张独立卡片，各自能拖、能缩放、能单独隐藏。

     布局为什么不用重写：布局算法（BD 分组 + jy 排列）本来就支持"两个一组横排"
     （原来正是用它把 energy / saving 并排放的）。只要把 6 个 key 用 $D 配成 3 对，
     侧栏就自动变成 3 行 × 2 列 —— 左列全年能耗、右列全节能，不用动 jy 一行代码。

     唯一要调的是分栏切分点（#66）：拆分后侧栏 7 组，floor 会切成 3/4 把「年度」挤到右栏。
  */
  [
    '#62 模块注册表：energy / saving 两项换成 6 项（日/月/年 × 能耗/节能）。' +
      'page 留空串 —— 底部导航另有两个固定入口指向 m-energy / m-saving 详情页，' +
      '不为每张卡片各开一个导航按钮（否则底部会从 8 个涨到 12 个）',
    'Oa=[{key:"cabinet",name:"风柜群",page:"m-cabinet"},{key:"th",name:"温湿度",page:"m-th"},' +
      '{key:"energy",name:"能耗数据",page:"m-energy"},{key:"saving",name:"节能数据",page:"m-saving"},' +
      '{key:"alarm",name:"告警",page:"m-alarm"},{key:"month",name:"月节能",page:"m-month"},' +
      '{key:"year",name:"年节能",page:"m-year"}]',
    'Oa=[{key:"cabinet",name:"风柜群",page:"m-cabinet"},{key:"th",name:"温湿度",page:"m-th"},' +
      '{key:"enDay",name:"日能耗",page:""},{key:"svDay",name:"日节能",page:""},' +
      '{key:"enMonth",name:"月度能耗",page:""},{key:"svMonth",name:"月度节能",page:""},' +
      '{key:"enYear",name:"年度能耗",page:""},{key:"svYear",name:"年度节能",page:""},' +
      '{key:"alarm",name:"告警",page:"m-alarm"},{key:"month",name:"月节能",page:"m-month"},' +
      '{key:"year",name:"年节能",page:"m-year"}]',
  ],
  [
    '#63 组件映射：6 个新 key 全部指向改造后的 EnergyModule / SaveModule。' +
      '同一个组件靠 props.only 决定只显示哪一行；energy / saving 两个老 key 保留不动' +
      '（老布局或回滚时还能用，DS 多两个键没有代价）',
    'DS={cabinet:hI,th:II,energy:VI,saving:l8,alarm:eL,month:LV,year:qV}',
    'DS={cabinet:hI,th:II,energy:VI,saving:l8,alarm:eL,month:LV,year:qV,' +
      'enDay:VI,svDay:l8,enMonth:VI,svMonth:l8,enYear:VI,svYear:l8}',
  ],
  [
    '#64 默认尺寸表：单卡只有原来双列模块的一半高（150×130）。' +
      '这张表只在"拖拽后恢复默认尺寸"和 QD 兜底时用，自动布局的高度由 jy 均分决定',
    'const QD={th:{w:240,h:170},energy:{w:240,h:180},saving:{w:240,h:180},' +
      'alarm:{w:240,h:170},month:{w:240,h:160},year:{w:220,h:160}}',
    'const QD={th:{w:240,h:170},energy:{w:240,h:180},saving:{w:240,h:180},' +
      'alarm:{w:240,h:170},month:{w:240,h:160},year:{w:220,h:160},' +
      'enDay:{w:150,h:130},svDay:{w:150,h:130},enMonth:{w:150,h:130},' +
      'svMonth:{w:150,h:130},enYear:{w:150,h:130},svYear:{w:150,h:130}}',
  ],
  [
    '#65 布局配对表：原来强制 energy+saving 并排（1 对）；改成 3 对，每对是一行' +
      '「能耗 | 节能」。BD 按 Oa 顺序生成组，所以侧栏的组序列变成' +
      '温湿度 / (日能耗,日节能) / (月能耗,月节能) / (年能耗,年节能) / 告警 / 月节能 / 年节能',
    'const $D=[["energy","saving"]]',
    'const $D=[["enDay","svDay"],["enMonth","svMonth"],["enYear","svYear"]]',
  ],
  [
    '#66 自动布局的分栏切分点：floor → ceil。拆分后侧栏共 7 组，floor(7/2)=3 会把' +
      '「年能耗 / 年节能」那一对挤到右栏、和告警排在一起；ceil(7/2)=4 才让' +
      '「温湿度 + 3 对卡片」全落在左栏，右栏留给告警 / 月节能 / 年节能三个大模块',
    'const a=BD(r),o=a.length<=1?a.length:Math.floor(a.length/2),s=n+Tt.GAP+i+Tt.GAP;',
    'const a=BD(r),o=a.length<=1?a.length:Math.ceil(a.length/2),s=n+Tt.GAP+i+Tt.GAP;',
  ],
  [
    '#67 EnergyModule 加 props.only，并把当前 key 取成 _o 供 setup / 渲染函数共用。' +
      '不声明 props 的话 createApp 的第二个参数（#73 传的 only）只会落到 attrs，setup 里读不到',
    'VI=zt({__name:"EnergyModule",setup(t){const e=Qt(),',
    'VI=zt({__name:"EnergyModule",props:{only:{type:String,default:""}},' +
      'setup(t){const _o=t.only||"",e=Qt(),',
  ],
  [
    '#68 三行数组按 only 过滤：整卡模式（only 为空）返回三行，单卡模式只留自己那一行。' +
      '数据源完全不变 —— 还是同一个 computed，只是返回值被筛过',
    'return[{name:"日能耗",sub:"今日",value:ENv(s.todayUse),id:"enDay"},' +
      '{name:"月能耗",sub:"本月",value:ENv(s.monthUse),id:"enMonth"},' +
      '{name:"年能耗",sub:`今年 1~${o.days} 月`,value:o.yearUse,id:"enYear"}]});',
    'const _l=[{name:"日能耗",sub:"今日",value:ENv(s.todayUse),id:"enDay"},' +
      '{name:"月能耗",sub:"本月",value:ENv(s.monthUse),id:"enMonth"},' +
      '{name:"年能耗",sub:`今年 1~${o.days} 月`,value:o.yearUse,id:"enYear"}];' +
      'return _o?_l.filter(x=>x.id===_o):_l});',
  ],
  [
    '#69 能耗单卡的根节点与标题：data-mod 必须是当前 key —— 拖拽（aP 里的 Ha(p) 用' +
      ' dataset.mod 取布局）、缩放、删除按钮（act-key）全靠它认模块。' +
      '原来写死 "energy"，6 个实例会同 key，拖一个动全部。标题用该行自己的名字',
    'return(o,s)=>(F(),H("div",LI,[ne(Ra,{title:"能耗数据","act-key":"energy"},',
    'return(o,s)=>(F(),H("div",{class:"mod","data-mod":_o||"energy"},' +
      '[ne(Ra,{title:_o?(a.value[0]?a.value[0].name:"能耗数据"):"能耗数据",' +
      '"act-key":_o||"energy"},',
  ],
  [
    '#70 SaveModule 加 props.only（同 #67）',
    's8=zt({__name:"SaveModule",setup(t){const e=Qt(),',
    's8=zt({__name:"SaveModule",props:{only:{type:String,default:""}},' +
      'setup(t){const _o=t.only||"",e=Qt(),',
  ],
  [
    '#71 节能三行数组按 only 过滤（同 #68）。注意这里 computed 的变量名是 i 不是 a',
    'return[s("日节能","今日",a.todaySaved,o.lastYearToday,"svDay"),' +
      's("月节能","本月",a.monthSaved,a.monthBase,"svMonth"),' +
      's("年节能",`今年 1~${a.days} 月`,a.yearSaved,a.yearBase,"svYear")]});',
    'const _l=[s("日节能","今日",a.todaySaved,o.lastYearToday,"svDay"),' +
      's("月节能","本月",a.monthSaved,a.monthBase,"svMonth"),' +
      's("年节能",`今年 1~${a.days} 月`,a.yearSaved,a.yearBase,"svYear")];' +
      'return _o?_l.filter(x=>x.id===_o):_l});',
  ],
  [
    '#72 节能单卡的根节点与标题（同 #69）。标题读 i.value[0].name',
    'return(a,o)=>(F(),H("div",KV,[ne(Ra,{title:"节能数据","act-key":"saving"},',
    'return(a,o)=>(F(),H("div",{class:"mod","data-mod":_o||"saving"},' +
      '[ne(Ra,{title:_o?(i.value[0]?i.value[0].name:"节能数据"):"节能数据",' +
      '"act-key":_o||"saving"},',
  ],
  [
    '#73 挂载时把模块 key 当 props 传给组件（createApp 的第二个参数就是根组件 props）。' +
      '只对 6 个新 key 传：判断条件是"key 第三个字母是 D/M/Y" —— ' +
      'th(长度 2)、energy(e)、saving(v)、cabinet(b)、alarm/month/year(a/n) 都不命中，' +
      '避免给老组件塞一个没声明的 props（会变成根节点上的 only="..." 脏属性）',
    'const c=Gw(f),h=SD();h&&c.use(h),e[u]=c,c.mount(l)',
    'const c=Gw(f,u.length>2&&"DMY".includes(u[2])?{only:u}:void 0),' +
      'h=SD();h&&c.use(h),e[u]=c,c.mount(l)',
  ],
  [
    '#74 底部导航：6 张卡片的 page 是空串（不进导航），所以显式补两个详情页入口，' +
      '否则底部会少了「能耗数据 / 节能数据」两个按钮。加 f.page 判断既过滤掉这 6 个，' +
      '也防止以后新增无 page 模块时导航里冒出空按钮',
    'const u=[{page:"home",text:"首页大屏"}];return Oa.forEach(f=>{' +
      'k.navHidden.indexOf(f.page)<0&&u.push({page:f.page,text:f.name})}),u',
    'const u=[{page:"home",text:"首页大屏"},{page:"m-energy",text:"能耗数据"},' +
      '{page:"m-saving",text:"节能数据"}];return Oa.forEach(f=>{' +
      'f.page&&k.navHidden.indexOf(f.page)<0&&u.push({page:f.page,text:f.name})}),u',
  ],
  [
    '#75 「显示设置」面板：没有 page 的模块，导航那列显示"已收起"而不是"显示中"' +
      '（它们本来就不进导航，写"显示中"会让人以为底部有按钮）',
    'navOn:k.navHidden.indexOf(c.page)<0',
    'navOn:!!c.page&&k.navHidden.indexOf(c.page)<0',
  ],
  [
    '#76 老布局迁移：把已保存的 energy / saving 矩形各按 1/3 高竖着拆给 6 张卡，' +
      '保持"能耗在左、节能在右"的原位置关系，拆完删掉老 key。' +
      '挂在 Si() 里调用 —— 渲染模块列表前一定会走一次；迁移完自己 return，幂等。' +
      '不做这一步：老用户手动摆过的布局会失效，6 张新卡没有坐标、全堆在左上角',
    'function Si(){return Oa.filter(t=>Hc(t.key))}',
    'function _mL(){const L=k.layout||{};if(!L.energy&&!L.saving)return;' +
      'const G=16,S=(r,ks)=>{if(!r){ks.forEach(x=>{L[x]||(L[x]={x:0,y:0,w:150,h:130})});return}' +
      'const h=Math.max(100,Math.floor((r.h-G*(ks.length-1))/ks.length));' +
      'ks.forEach((x,i)=>{L[x]||(L[x]={x:Math.round(r.x),y:Math.round(r.y+i*(h+G)),' +
      'w:Math.round(r.w),h:h})})};' +
      'S(L.energy,["enDay","enMonth","enYear"]);S(L.saving,["svDay","svMonth","svYear"]);' +
      'delete L.energy;delete L.saving}' +
      'function Si(){_mL();return Oa.filter(t=>Hc(t.key))}',
  ],

  /* ================= v10（第 9 轮）：6 张卡压扁到页高的 1/3，温湿度铺满剩余 =================
     v9 拆完以后，左栏是 4 组（温湿度 + 3 对卡）均分 Tt.H=880：
     每张卡 208 高、三对合计 656 = 74.5% 页高。一行数字撑着 208 的槽位太占地方，
     用户要求"三个卡加起来占页面三分之一"，即 296（88×3 + 16×2 = 33.6%）。

     中途试过"温湿度 208 不动"（留白 360）、"温湿度 388"（留白 180）、"6 卡固定 88"，都不合意。
     最终版：**卡区总高锁死页高的 1/3**（`round(880/3) = 293`），组数变化时每张自适应
     （3 对 → 每张 87；2 对 → 138；1 对 → 293）；**温湿度占剩下的全部**，
     880 − 16 − 293 = 571，左栏从上到下严丝合缝，不留白。

     做法不是改坐标（那样一按"自动重排"就弹回去），而是让布局函数 jy() 认得
     "固定高度组"：配了固定高度的组按固定高度堆，没配的组分剩下的高度。
     右栏三个组都没配 → 仍是 282 均分，最后一组仍贴底，观感一点不变。
  */
  [
    '#77 jy() 支持"卡区"组。CK 只是标记（哪些 key 属于能耗/节能卡区），不是高度 ——' +
      '卡区总高锁死在页高的 1/3（`Math.round(880/3) = 293`），组内均分：' +
      'n6 = 当前可见的卡区组数，`H6 = floor((293 − GAP × (n6−1)) / n6)`。' +
      '3 对（现场 6 张）时 H6 = 87、合计 293 = 33.3%；只开 2 对时 H6 自动变 138、1 对时 293 ——' +
      '**卡片数变了每张自动跟着变，但卡区始终占 1/3 页高**。' +
      '温湿度不登记为卡区组，于是自动吃掉剩余高度（880 − 16 − 293 = 571），左栏铺满不留白。' +
      '三处语义：' +
      '① 有组没配卡区高度时，剩余高度只摊给这些组（左栏摊给温湿度，右栏摊给告警/月节能/年节能 → 仍是 282）；' +
      '② 全都属于卡区时按 H6 堆叠、剩下的高度留空（只有把温湿度也隐藏了才会走到这条）；' +
      '③ 摊出来的高度小于 120 时整体退回老的"全部均分"分支，避免极端组合把模块压成一条线。' +
      '最后一组"贴底吃掉余量"的原有行为只在非卡区组的末位保留（温湿度不可能是末位，右栏 year 从 878 补到 880）',
    'function jy(t,e,r,n,i){const a=t.length;if(!a)return;' +
      'const o=Math.floor((i-Tt.GAP*(a-1))/a);' +
      't.forEach((s,l)=>{const u=r+l*(o+Tt.GAP),f=l===a-1?i-l*(o+Tt.GAP):o;' +
      'if(Array.isArray(s)){const c=Math.floor((n-Tt.GAP)/2);' +
      'k.layout[s[0]]={x:Math.round(e),y:Math.round(u),w:c,h:Math.round(f)},' +
      'k.layout[s[1]]={x:Math.round(e+c+Tt.GAP),y:Math.round(u),w:Math.round(n-c-Tt.GAP),h:Math.round(f)}}' +
      'else k.layout[s]={x:Math.round(e),y:Math.round(u),w:Math.round(n),h:Math.round(f)}})}',
    'function jy(t,e,r,n,i){const a=t.length;if(!a)return;' +
      'const CK={enDay:1,svDay:1,enMonth:1,svMonth:1,enYear:1,svYear:1},' +
      'ck=g=>Array.isArray(g)?(CK[g[0]]&&CK[g[1]]?1:0):(CK[g]?1:0),' +
      'n6=t.filter(g=>ck(g)).length,' +
      'H6=n6?Math.floor((Math.round(i/3)-Tt.GAP*(n6-1))/n6):0,' +
      'fx=g=>ck(g)?H6:0,' +
      'tot=t.reduce((q,g)=>q+fx(g),0),nf=t.filter(g=>!fx(g)).length,fr=i-Tt.GAP*(a-1)-tot;' +
      'if(nf>0&&fr/nf<120){const o=Math.floor((i-Tt.GAP*(a-1))/a);' +
      't.forEach((s,l)=>{const u=r+l*(o+Tt.GAP),f=l===a-1?i-l*(o+Tt.GAP):o;' +
      'if(Array.isArray(s)){const c=Math.floor((n-Tt.GAP)/2);' +
      'k.layout[s[0]]={x:Math.round(e),y:Math.round(u),w:c,h:Math.round(f)},' +
      'k.layout[s[1]]={x:Math.round(e+c+Tt.GAP),y:Math.round(u),w:Math.round(n-c-Tt.GAP),h:Math.round(f)}}' +
      'else k.layout[s]={x:Math.round(e),y:Math.round(u),w:Math.round(n),h:Math.round(f)}});return}' +
      'let yy=r;t.forEach((s,l)=>{const u=yy;let f=fx(s)||(nf?Math.floor(fr/nf):0);' +
      'if(l===a-1&&!fx(s)&&i-(yy+f)<=Tt.GAP)f=i-u;yy=u+f+Tt.GAP;' +
      'if(Array.isArray(s)){const c=Math.floor((n-Tt.GAP)/2);' +
      'k.layout[s[0]]={x:Math.round(e),y:Math.round(u),w:c,h:Math.round(f)},' +
      'k.layout[s[1]]={x:Math.round(e+c+Tt.GAP),y:Math.round(u),w:Math.round(n-c-Tt.GAP),h:Math.round(f)}}' +
      'else k.layout[s]={x:Math.round(e),y:Math.round(u),w:Math.round(n),h:Math.round(f)}})}',
  ],
  [
    '#78 现场已保存布局的一次性压扁。 _mC() 只认"自动布局堆出来的形态"：' +
      '6 张卡等高（±3）、日/月/年两两同行（±3）、**每张卡高 > 110**（还是老的 208 均分形态）——' +
      '三条同时成立才动手，压完 h 就是 87，第三条不再成立，天然幂等（不再用"底边 > 0.8 页高"做判据：' +
      '温湿度铺满后 6 张卡底边正好 880，那条会永远为真、每次渲染都重压一遍）。' +
      '用户自己拖过、改过尺寸的版面不满足前两条，不会被冲掉。' +
      '同时把温湿度撑到 TH = 880 − 16 − 293 = 571（铺满剩余高度），6 张卡的起点取 max(原 y, 温湿度底 + GAP) ——' +
      '不这样算的话，温湿度变高后会和卡片叠在一起。' +
      '只改内存里的 k.layout，不额外发 PUT：用户下一次拖任何模块，现有保存逻辑会整份落盘',
    'function Si(){_mL();return Oa.filter(t=>Hc(t.key))}',
    'function _mC(){const L=k.layout||{},K=["enDay","svDay","enMonth","svMonth","enYear","svYear"];' +
      'if(!K.every(x=>L[x]))return;' +
      'if(!(K.every(x=>Math.abs(L[x].h-L.enDay.h)<=3)&&' +
      '[[0,1],[2,3],[4,5]].every(p=>Math.abs(L[K[p[0]]].y-L[K[p[1]]].y)<=3)&&L.enDay.h>110))return;' +
      'const G=16,N=3,H=Math.floor((Math.round(Tt.H/3)-G*(N-1))/N),TH=Tt.H-G-(H*N+G*(N-1));' +
      'L.th&&(L.th.h=TH);' +
      'const y0=Math.max(Math.round(L.enDay.y),Math.round(L.th?L.th.y+TH+G:0));' +
      'K.forEach((x,i)=>{L[x].y=y0+Math.floor(i/2)*(H+G);L[x].h=H})}' +
      'function Si(){_mL();_mC();return Oa.filter(t=>Hc(t.key))}',
  ],
  [
    '#79 默认尺寸表：6 张卡的兜底尺寸跟着变（150×130 → 186×88）。' +
      '186 = (左栏 384 − GAP 16) / 2，和自动布局算出来的宽度一致；' +
      '这张表只在"重置单卡尺寸"和隐藏后恢复时用，不影响正常排版',
    'enDay:{w:150,h:130},svDay:{w:150,h:130},enMonth:{w:150,h:130},' +
      'svMonth:{w:150,h:130},enYear:{w:150,h:130},svYear:{w:150,h:130}',
    'enDay:{w:186,h:87},svDay:{w:186,h:87},enMonth:{w:186,h:87},' +
      'svMonth:{w:186,h:87},enYear:{w:186,h:87},svYear:{w:186,h:87}',
  ],

  /* ================= v14（第 10 轮）：主页「显示设置」的改动刷新后不再丢 =================
     现象：在「显示设置」里隐藏/显示模块，刷新后全部还原。
     根因：前端的 persist() 只把 layout PUT 给后端（PUT /api/v1/layout），
           dashHidden / navHidden / cabHidden / cabDeleted / thRooms 只写了浏览器 localStorage
           （wfzl_cache_v1）。而启动流程是「先读 localStorage 恢复 → 再 fetchInitial() 从
           /api/v1/state 拉全量 → refreshState() 整体覆盖 k」，后端 overlay 里从来没有这几个键，
           于是一次覆盖就把本地的隐藏列表清空了。

     后端本来就支持：CLIENT_KEYS 里就有这四个键（state.js:56），
     PUT /api/v1/state 走 sanitizeOverlay（非 layout 字段原样保留）+ mergeOverlay（只认 CLIENT_KEYS），
     buildFull 也会把它们原样下发。缺的只是"前端从来没发过"。

     实测（临时实例 8092）：PUT {"dashHidden":["alarm","month"]} → GET 回读一致。
  */
  [
    '#80 新增 __PF(g)：从 store 快照里摘出需要跟随保存的偏好键。' +
      '不带 layout —— 布局仍然走原来的 PUT /api/v1/layout（那条路径已经做过 1920 规范帧换算，#5 锚点），' +
      '这里再带一份会和它打架。也**不带 cabDeleted** —— 回收站是后端权威数据（buildFull 里由 store.trash() 给），' +
      '客户端回传只会让 overlay 里留一份过时副本。挂在 Bt() 前面定义（模块顶层，persist 里的闭包能看到）',
    'function Bt(){try{de.persist(k)}catch{}}',
    'function __PF(g){return{dashHidden:(g.dashHidden||[]).slice(),navHidden:(g.navHidden||[]).slice(),' +
      'cabHidden:(g.cabHidden||[]).slice(),thRooms:(g.thRooms||[]).slice(),layoutAuto:g.layoutAuto!==false}}' +
      'function Bt(){try{de.persist(k)}catch{}}',
  ],
  [
    '#81 persist() 的 1.5s 防抖里再补一个 PUT /api/v1/state：把 #80 摘出来的偏好键发给后端。' +
      '和 layout 请求同一时刻发（同一个防抖窗口），失败静默 —— 保存偏好失败不该弹错挡住交互',
    '})(g.layout,g.layoutW||1920)).catch(function(){})},1500))',
    '})(g.layout,g.layoutW||1920)).catch(function(){}),' +
      'h("PUT","/api/v1/state",__PF(g)).catch(function(){})},1500))',
  ],
  [
    '#82 hydrate 补默认值时不要无条件清空：原来「服务端没给这个键 → 置空数组」，' +
      '等于每次刷新都把本地缓存的隐藏列表抹掉。改成「服务端没给 → 保留当前 k 里的值（来自 localStorage 缓存）」，' +
      '服务端给了就以服务端为准。升级后的第一次刷新因此也不会丢先前设好的隐藏项',
    '["dashHidden","navHidden","cabHidden","cabDeleted"].forEach(l=>{Array.isArray(e[l])||(e[l]=[])})',
    '["dashHidden","navHidden","cabHidden","cabDeleted"].forEach(l=>{Array.isArray(e[l])||' +
      '(e[l]=Array.isArray(k[l])?k[l].slice():[])})',
  ],
];

function applyAll(src) {
  let out = src;
  for (const [what, from, to] of PATCHES) {
    let n = 0, i = 0;
    while ((i = out.indexOf(from, i)) !== -1) { n++; i += from.length; }
    if (n !== 1) throw new Error('锚点命中 ' + n + ' 次（要求恰好 1 次）：' + what + '\n  ' + from);
    out = out.replace(from, to);
  }
  return out;
}

const args = process.argv.slice(2);
const src = readFileSync(SRC, 'utf8');
const patched = applyAll(src);

const HEAD = [
  '# 大屏产物补丁逐锚点记录（' + PATCHES.length +
    ' 处：铺满 #1~#8 + 能效口径 #9~#30 + 电机状态 #31~#42 + 风柜状态 #43~#46 + 在线率 #47~#48' +
    ' + PLC 状态/告警事件/能效三态 #49~#57 + 顶栏三格默认隐藏 #58~#61' +
    ' + 能耗/节能拆成 6 卡 #62~#76 + 卡区锁 1/3 页高 / 温湿度铺满 #77~#79' +
    ' + 显示设置跟随保存 #80~#82）',
  '#',
  '# 目标文件：dist/assets/index-DVYzGUmZ.js （' + src.length + ' 字符，单行压缩产物，永不改动 = 回滚锚点）',
  '#        -> dist/assets/' + OUT_NAME + '（补丁后 ' + patched.length + ' 字符，+' + (patched.length - src.length) + '）',
  '#        -> dist/assets/' + OUT_CSS_NAME + '（原 CSS + ' + CSS_APPEND.trim().split('\n').length +
    ' 条追加规则，共 ' + CSS_APPEND.trim().length + ' 字符）',
  '# 同时改：  dist/index.html 的 script src 与 stylesheet href 两行',
  '# 历史锚点：index-Compact14.js/.css（v14 = 显示设置保存的第一版，含冗余的 cabDeleted）、index-Compact13.js/.css（v13 = 卡区锁 1/3、温湿度铺满）、index-Compact12.js/.css（v12 = 6 卡固定 88、温湿度 568）、index-Compact11.js/.css（v11 = 温湿度 388、留白 180）、index-Compact10.js/.css（v10 = 温湿度 208、留白 360）、' +
    'index-SplitFix9.js/.css（v9 = 能耗/节能拆 6 卡）、index-TopChipFix8.js（v8 = 顶栏三格默认隐藏）、' +
    'index-AlarmFix7.js/.css（v7 = PLC 状态/告警/能效三态）、' +
    'index-OnlineFix6.js（v6 = 在线率口径）、' +
    'index-CabFix5.js/.css（v5 = 风柜状态）、' +
    'index-StateFix4.js/.css（v4 = 电机状态）、index-EnrgFix3.js（v3 = 能效口径）、' +
    'index-F8llPack2.js（v2）、index-F7llPack.js（v1）以及原件 index-DVYzGUmZ.js / index-B0pJsg8U.css 全部保留，回滚用',
  '#',
  '# 重放：    runtime/node-win-x64/node.exe PATCH/apply-patch.mjs',
  '# 只打印：  runtime/node-win-x64/node.exe PATCH/apply-patch.mjs --diff',
  '# 回滚：    最近一级是 ./assets/index-Compact14.js + ./assets/index-Compact14.css' +
    '（v14：显示设置保存的第一版，偏好多带了一个 cabDeleted）；' +
    '再退是 ./assets/index-Compact13.js + ./assets/index-Compact13.css（v13：卡区锁 1/3、温湿度铺满，但显示设置仍不保存）；' +
    '再退是 ./assets/index-Compact12.js + ./assets/index-Compact12.css（v12：6 张卡固定 88、温湿度 568）；' +
    '再退是 ./assets/index-Compact11.js + ./assets/index-Compact11.css（温湿度 388、留白 180）；' +
    '再退是 ./assets/index-Compact10.js + ./assets/index-Compact10.css（温湿度 208、留白 360）；' +
    '再退是 ./assets/index-SplitFix9.js + ./assets/index-SplitFix9.css（6 张卡回到 208 高铺满左栏）；' +
    '更早的见 PATCH-README 第 9 轮 §54',
];

/* --write-diff：由 Node 自己写 PATCH/patch.diff.txt（不走 shell 重定向，避免编码问题） */
if (args.includes('--write-diff')) {
  const L = HEAD.slice();
  for (const [what, from, to] of PATCHES) {
    L.push('');
    L.push('### ' + what);
    L.push('偏移： ' + src.indexOf(from) + '（原 bundle 里的字符偏移，唯一命中）');
    L.push('- 原文： ' + from);
    L.push('+ 改后： ' + to);
  }
  L.push('');
  L.push('合计：原 ' + src.length + ' 字符 -> 改后 ' + patched.length + ' 字符（+' + (patched.length - src.length) + '）');
  writeFileSync(join(ROOT, 'PATCH/patch.diff.txt'), L.join('\n') + '\n', 'utf8');
  console.log('已写出 PATCH/patch.diff.txt（' + PATCHES.length + ' 个锚点，+' + (patched.length - src.length) + ' 字符）');
  process.exit(0);
}

if (args.includes('--diff')) {
  for (const [what, from, to] of PATCHES) {
    console.log('\n### ' + what);
    console.log('偏移： ' + src.indexOf(from) + '（原 bundle 里的字符偏移，唯一命中）');
    console.log('- 原文： ' + from);
    console.log('+ 改后： ' + to);
  }
  console.log('\n原 ' + src.length + ' 字符 -> 改后 ' + patched.length + ' 字符（+' +
    (patched.length - src.length) + '）');
  process.exit(0);
}

writeFileSync(OUT, patched, 'utf8');

/* v4：CSS 只追加一条 .mico.unknown 规则，原文件不动（它是回滚锚点 + 再生来源） */
const cssSrc = readFileSync(SRC_CSS, 'utf8');
if (cssSrc.includes('.motor .mico.unknown{')){
  throw new Error('原 CSS 里已经出现 .mico.unknown 规则：' + SRC_CSS + ' 不是交付原始样式，停止');
}
const cssOut = cssSrc + CSS_APPEND;
writeFileSync(OUT_CSS, cssOut, 'utf8');

const html = readFileSync(HTML, 'utf8');
/* 把 index.html 里当前那一个 ./assets/index-<hash>.js 引用换成新名字（幂等：
   不管现在指向原始包、v1/v2/v3 包还是已经指向本包，都能正确收敛到这个文件名） */
const next = html.replace(/\.\/assets\/index-[A-Za-z0-9_]+\.js/g, './assets/' + OUT_NAME)
  .replace(/\.\/assets\/index-[A-Za-z0-9_]+\.css/g, './assets/' + OUT_CSS_NAME);
if (next === html && !html.includes(OUT_NAME)) throw new Error('index.html 里找不到可替换的 bundle 引用');
if (next !== html) writeFileSync(HTML, next, 'utf8');

console.log('已写出 ' + OUT);
console.log('已写出 ' + OUT_CSS + '（+' + CSS_APPEND.trim().length + ' 字符）');
console.log('字符数 ' + src.length + ' -> ' + patched.length + '（+' + (patched.length - src.length) + '）');
console.log('index.html 引用 = assets/' + OUT_NAME + ' + assets/' + OUT_CSS_NAME +
  (next === html ? '（本来就已经是）' : ''));
console.log('原 bundle 保持不动（回滚锚点）：存在=' + existsSync(SRC));
console.log('原 CSS 保持不动（回滚锚点）：存在=' + existsSync(SRC_CSS));
console.log('v3 包保持不动（回滚锚点）：存在=' + existsSync(join(ROOT, 'dist/assets/index-EnrgFix3.js')));
console.log('v2 包保持不动（回滚锚点）：存在=' + existsSync(join(ROOT, 'dist/assets/index-F8llPack2.js')));
console.log('v1 包保持不动（回滚锚点）：存在=' + existsSync(join(ROOT, 'dist/assets/index-F7llPack.js')));

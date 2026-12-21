/* server.js — HTTP 服务：静态托管前端 dist + /api 路由 + /ws 升级
 *
 * 前端构建产物（dist/）由本服务直接托管，所以浏览器里同源访问，
 * 前端不用配任何跨域 / 后端地址，拷到一体机上换个 IP 就能用。
 */

import http from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { resolveServerPath, SERVER_ROOT } from '../config.js';
import { createApi } from './api.js';
import { WsHub } from './ws.js';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8'
};

/* ---------------- 纯函数（自验脚本 AUDIT/w1-check.mjs 直接引这两个） ---------------- */

/** decodeURIComponent 遇到畸形百分号编码会抛 URIError（实测 GET /% 就是）；失败返回 null */
export function safeDecode(s) {
  try { return decodeURIComponent(String(s == null ? '' : s)); }
  catch (e) { return null; }
}

/** 目标规范化后是否还在 root 里：比到分隔符为止，避免 dist.bak 这类同前缀兄弟目录越界。
    Windows 路径大小写不敏感，按平台习惯处理（platform 参数只为自验脚本能两边都测）。 */
export function isInside(root, target, platform = process.platform) {
  const R = path.normalize(root);
  const T = path.normalize(target);
  if (platform === 'win32') {
    const r = R.toLowerCase();
    return T.toLowerCase() === r || T.toLowerCase().startsWith(r + path.sep);
  }
  return T === R || T.startsWith(R + path.sep);
}

/**
 * @param {object} ctx { cfg, log, store, collector, state, baselineState, getSlots, applyConfig, onPush }
 */
export function createWebServer(ctx) {
  const { cfg, log } = ctx;
  const staticRoot = resolveServerPath(cfg.server.staticDir || '../dist');
  /* 工具页（运行设置 / 协议调试台）放在 server/public，和前端构建产物分开：
     dist 是 npm run build 的产物，往里塞文件会被下一次构建冲掉 */
  const publicRoot = path.join(SERVER_ROOT, 'public');
  const api = createApi(ctx);

  /* allowCrossOrigin 与 HTTP 侧同一个开关（server.cors）：开发期 vite dev server 要跨域连 WS */
  const ws = new WsHub({ path: '/ws', heartbeatMs: cfg.push.heartbeatMs, log, allowCrossOrigin: cfg.server.cors === true });
  ctx.wsCount = () => ws.size;
  /* 风柜增删是"结构变化"：增量快照只会按 id 合并 / 追加，删掉的元素推不掉。
     所以 api 处理完之后调这个，给所有已打开的页面推一份全量事件，前端 hydrate 整体替换。 */
  ctx.broadcast = (obj, vary) => ws.broadcast(obj, vary);

  const server = http.createServer(async (req, res) => {
    /* 兜底：async 回调里的 reject 没人接，以前的表现是"响应永不返回、连接挂到超时"。
       任何未捕获异常都必须变成 5xx，绝不能静默悬挂。 */
    try {
      await handleRequest(req, res);
    } catch (e) {
      log.warn('[HTTP] ' + (req.method || '') + ' ' + (req.url || '') + ' 处理失败：' + (e && e.message));
      try {
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('服务器内部错误');
      } catch (e2) { /* 响应已经结束 / 连接已断，无处可回 */ }
    }
  });

  async function handleRequest(req, res) {
    let url;
    try { url = new URL(req.url, 'http://' + (req.headers.host || '127.0.0.1')); }
    catch (e) { res.writeHead(400); return res.end('bad request'); }

    /* CORS：默认不发（同源部署本来就不需要）。以前是 cors !== false 就发 ACAO '*' +
       全部方法，配上 0.0.0.0 监听与空口令，等于任何网页都能跨域调全部写接口。
       现在只有 cfg.server.cors === true 才发，且不用 '*'：反射请求 Origin、方法限死。 */
    if (cfg.server.cors === true) {
      const origin = req.headers.origin;
      if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Write-Token');
    }
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

    if (url.pathname.startsWith('/api/')) return api(req, res, url);

    /* URL 里畸形百分号编码会让 decodeURIComponent 抛 URIError（GET /% 实测），
       以前没人接 → 响应永不返回。这里显式回 400。 */
    const decoded = safeDecode(url.pathname);
    if (decoded == null) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('bad request: URL 里有非法的百分号编码');
    }

    /* 工具页优先从 public 里找，找不到再回 dist */
    const pub = path.join(publicRoot, decoded.replace(/\/{2,}/g, '/'));
    if (existsSync(pub) && statSync(pub).isFile()) return serveStatic(req, res, url, publicRoot, log);
    return serveStatic(req, res, url, staticRoot, log);
  }

  /* 页面拉过全量 = 它手里的房间表就是最新的，之后才给它推房间增量 */
  ctx.onFullServed = () => ws.markFresh(ctx.state.rosterStamp);

  ws.attach(server);
  ws.on('connection', c => {
    log.info('[WS] 客户端接入 ' + c.remote + '（当前 ' + ws.size + ' 个）');
    /* 新连接立刻推一份实时值，别让它干等下一个推送周期。
       注意：这里推的是"实时测点增量"（fans / zones / cabinets），不是全量状态 ——
       ① 契约 §3 明确要求只推变化测点；
       ② 更重要：前端 main.ts 的数组合并只认 id / name，全量里 thRooms 这类"元素
          是字符串的数组"没法去重，会被逐个 push 进去，房间行会翻倍。
       全量同步走 GET /api/v1/state（前端首帧自己会拉），各司其职。 */
    try {
      const p = ctx.state.buildPatch(ctx.getSlots());
      /* 房间先不给：这个页面还没拉过全量，我们不知道它手里是哪份房间表。
         它拉完 GET /api/v1/state 之后（markFresh）自然就开始推了。 */
      delete p.zones;
      c.sendJson({ type: 'snapshot', data: p });
    } catch (e) { log.warn('[WS] 首帧推送失败：' + e.message); }
  });
  ws.on('message', (c, txt) => {
    /* 契约 §3：客户端回 pong。这里只记录，不作为在线判定依据（前端靠心跳判定） */
    if (txt && txt.indexOf('pong') >= 0) c.emit('pong');
  });

  function listen() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(cfg.server.port, cfg.server.host, () => {
        server.removeListener('error', reject);
        resolve(server.address());
      });
    });
  }

  function close() {
    ws.stop();
    return new Promise(resolve => server.close(() => resolve()));
  }

  return { server, ws, listen, close, staticRoot };
}

/** 静态文件：找不到就回 index.html（SPA 路由兜底） */
function serveStatic(req, res, url, root, log) {
  if (!existsSync(root)) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('前端产物目录不存在：' + root + '\n请先在项目根目录执行 npm run build');
  }

  const decoded = safeDecode(url.pathname);
  if (decoded == null) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('bad request: URL 里有非法的百分号编码');
  }
  const clean = decoded.replace(/\/{2,}/g, '/');
  let file = path.join(root, clean);

  /* 目录穿越防护：规范化后必须还在 root 里。
     不能用裸 startsWith —— 同前缀的兄弟目录（dist.bak）会被判成"在 root 里"，
     越界读到隔壁目录的文件。比到分隔符为止（见 isInside）。 */
  const norm = path.normalize(file);
  if (!isInside(root, norm)) {
    res.writeHead(403); return res.end('forbidden');
  }
  if (!existsSync(norm) || statSync(norm).isDirectory()) {
    /* 关键：带扩展名的资源（.js/.css/...）缺失时必须 404，绝不能回退 index.html ——
       否则浏览器缓存了旧版 index.html、去加载已经不存在的旧 hash 文件时，
       拿回来的是一份 HTML，MIME 校验不过，模块直接拒载，页面就是全白且没有任何报错。
       只有"无扩展名的路由"（SPA 前端路由）才回退到 index.html。 */
    if (path.extname(clean)) {
      log.warn('[静态] 404 ' + clean + '（dist 里没有这个文件；若浏览器白屏，多半是缓存了旧页面，Ctrl+F5 强刷）');
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('not found: ' + clean);
    }
    file = path.join(root, 'index.html');
    if (!existsSync(file)) { res.writeHead(404); return res.end('not found'); }
    return send(file, req, res, log);
  }
  return send(norm, req, res, log);
}

function send(file, req, res, log) {
  const ext = path.extname(file).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';
  /* 带 hash 的产物可以长缓存，index.html 不行（它会引用新的 hash 文件） */
  const cache = /-[A-Za-z0-9_]{6,}\./.test(path.basename(file))
    ? 'public, max-age=31536000, immutable'
    : 'no-cache';

  let st;
  try { st = statSync(file); } catch (e) { res.writeHead(404); return res.end('not found'); }

  const etag = 'W/"' + st.size + '-' + st.mtimeMs + '"';
  if (req.headers['if-none-match'] === etag) { res.writeHead(304); return res.end(); }

  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': st.size,
    'Cache-Control': cache,
    ETag: etag
  });
  if (req.method === 'HEAD') return res.end();

  const rs = createReadStream(file);
  rs.on('error', e => { log.warn('[静态] ' + file + ' 读取失败：' + e.message); res.end(); });
  rs.pipe(res);
}

/* wsprobe.js — 现场排障小工具：连上后端的 /ws，把收到的快照打成表格
 *
 * 用法：
 *   node server/tools/wsprobe.js                 默认连 127.0.0.1:8080
 *   node server/tools/wsprobe.js 8080
 *   node server/tools/wsprobe.js 8080 10        只看 10 条就退出
 *
 * 看到的每一行都带 wall-clock 时间。用来确认两件事：
 *   1. 增量推送是活的（数据变了才推，所以间隔 ≈ 采集周期）
 *   2. 8 个风口的温度确实来自 8 片叶子，顺序是"从上到下、从左到右"
 */

import net from 'node:net';
import crypto from 'node:crypto';

const PORT = Number(process.argv[2] || 8080);
const MAX = Number(process.argv[3] || 0);
const HOST = process.argv[4] || '127.0.0.1';

const key = crypto.randomBytes(16).toString('base64');
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

let buf = Buffer.alloc(0);
let handshaked = false;
let n = 0;

const sock = net.connect(PORT, HOST, () => {
  console.log('[wsprobe] 连接 ' + HOST + ':' + PORT + ' …');
  sock.write(
    'GET /ws HTTP/1.1\r\nHost: ' + HOST + ':' + PORT + '\r\n' +
    'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
    'Sec-WebSocket-Key: ' + key + '\r\nSec-WebSocket-Version: 13\r\n\r\n'
  );
});

sock.on('data', (d) => {
  buf = Buffer.concat([buf, d]);
  if (!handshaked) {
    const i = buf.indexOf('\r\n\r\n');
    if (i < 0) return;
    const head = buf.subarray(0, i).toString();
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    if (head.indexOf('101') < 0 || head.indexOf(accept) < 0) {
      console.error('[wsprobe] 握手失败：\n' + head);
      process.exit(1);
    }
    console.log('[wsprobe] 握手成功，等待推送（Ctrl+C 退出）\n');
    handshaked = true;
    buf = Buffer.from(buf.subarray(i + 4));
  }
  for (;;) {
    const f = decode(buf);
    if (!f) break;
    buf = Buffer.from(buf.subarray(f.consumed));
    if (f.opcode === 0x1) handleFrame(f.payload.toString());
    else if (f.opcode === 0x9) console.log('[wsprobe] ← ping');
    else if (f.opcode === 0x8) { console.log('[wsprobe] ← close'); process.exit(0); }
  }
});

sock.on('error', (e) => {
  console.error('[wsprobe] 连接失败：' + e.message);
  console.error('         后端起了吗？端口对吗？（默认 8080）');
  process.exit(1);
});
sock.on('close', () => { console.log('[wsprobe] 连接已关闭'); process.exit(0); });

function handleFrame(text) {
  let msg;
  try { msg = JSON.parse(text); } catch (e) { return; }
  if (msg.type !== 'snapshot') { console.log('[wsprobe] ' + text.slice(0, 200)); return; }

  n++;
  console.log('── 第 ' + n + ' 次推送 · ' + new Date().toLocaleTimeString('zh-CN', { hour12: false }) +
    ' · fans ' + (msg.data.fans || []).length + ' 台 / zones ' + (msg.data.zones || []).length + ' 个 ──');

  (msg.data.fans || []).forEach(f => {
    /* 首帧是全量快照（带 name / power / 等全部字段），增量帧只有 id + 一个温度字段，
       所以这里明确挑温度字段来显示 */
    const k = 'returnTemp' in f ? 'returnTemp' : ('supplyTemp' in f ? 'supplyTemp' : null);
    if (!k) return;
    console.log('   风口 ' + String(f.id).padEnd(6) + ' ' + (k === 'returnTemp' ? '回风' : '送风') +
      ' ' + String(f[k]).padStart(5) + ' ℃');
  });
  (msg.data.zones || []).slice(0, 3).forEach(z => {
    console.log('   房间 ' + z.name.padEnd(6) + ' ' + String(z.temp).padStart(5) + ' ℃  ' +
      String(z.humidity).padStart(5) + ' %  ' + String(z.co2).padStart(5) + ' ppm');
  });
  console.log('');

  if (MAX > 0 && n >= MAX) { sock.end(); process.exit(0); }
}

/** 只解服务端→客户端的帧（不掩码），够排障用 */
function decode(b) {
  if (b.length < 2) return null;
  const b0 = b[0], b1 = b[1];
  const fin = (b0 & 0x80) !== 0;
  const opcode = b0 & 0x0f;
  let len = b1 & 0x7f;
  let off = 2;
  if (len === 126) { if (b.length < 4) return null; len = b.readUInt16BE(2); off = 4; }
  else if (len === 127) { if (b.length < 10) return null; len = Number(b.readBigUInt64BE(2)); off = 10; }
  if (b.length < off + len) return null;
  return { fin, opcode, payload: Buffer.from(b.subarray(off, off + len)), consumed: off + len };
}

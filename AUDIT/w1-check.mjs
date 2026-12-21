/* AUDIT/w1-check.mjs — W1 自验：只测 safeDecode / isInside 两个纯函数（不起服务、不读配置）
 *
 * 跑法（包根）：
 *   runtime/node-win-x64/node.exe AUDIT/w1-check.mjs
 *
 * 这两个函数是 P2-1（畸形 URL 让请求悬挂）与 P2-2（静态服务前缀判断越界）的修复点，
 * 直接从被改的 server.js 里 import，测的就是线上那份实现。
 */
import { safeDecode, isInside } from '../server/src/web/server.js';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = Object.is(got, want);
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + '  →  ' + JSON.stringify(got) + (ok ? '' : '（期望 ' + JSON.stringify(want) + '）'));
  ok ? pass++ : fail++;
};

console.log('--- safeDecode：畸形百分号编码不许抛，回 null ---');
t("正常路径原样", safeDecode('/api/v1/state'), '/api/v1/state');
t("合法编码解开", safeDecode('/%E4%B8%AD%E6%96%87'), '/中文');
t("'/' 与 '+' 不解码", safeDecode('/a+b/c'), '/a+b/c');
t("孤零零的 % → null", safeDecode('/%'), null);
t("非法十六进制 → null", safeDecode('/%zz'), null);
t("截断的编码 → null", safeDecode('/a%2'), null);
t("截断的 UTF-8 → null", safeDecode('/%E4%B8'), null);
t("缺参数当空串", safeDecode(undefined), '');
t("畸形 URL 不再抛异常", (() => { try { safeDecode('/%'); return 'ok'; } catch (e) { return 'threw: ' + e.message; } })(), 'ok');

console.log('--- isInside：规范化后必须比到分隔符为止 ---');
t("root 自身算在里面", isInside('C:/srv/dist', 'C:/srv/dist'), true);
t("root 下的文件", isInside('C:/srv/dist', 'C:/srv/dist/assets/a.js'), true);
t("同前缀兄弟目录 dist.bak（旧写法会放行）", isInside('C:/srv/dist', 'C:/srv/dist.bak/secret.txt'), false);
t("隔壁目录", isInside('C:/srv/dist', 'C:/srv/other/a.js'), false);
t("用 .. 逃出去（normalize 后判定）", isInside('C:/srv/dist', 'C:/srv/dist/../../windows/win.ini'), false);
t("Windows 大小写不敏感", isInside('C:/SRV/dist', 'c:/srv/DIST/assets/a.js'), true);
t("posix 口径大小写敏感", isInside('/srv/dist', '/srv/DIST/a.js', 'linux'), false);
t("posix 口径正常放行", isInside('/srv/dist', '/srv/dist/a.js', 'linux'), true);
t("posix 口径兄弟目录拦住", isInside('/srv/dist', '/srv/dist.bak/a.js', 'linux'), false);

console.log('--- 对照：旧写法裸 startsWith 在 dist.bak 上会放行 ---');
console.log('  旧: "C:\\srv\\dist.bak\\secret.txt".startsWith("C:\\srv\\dist") = ' +
  ('C:\\srv\\dist.bak\\secret.txt'.startsWith('C:\\srv\\dist')));

console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);

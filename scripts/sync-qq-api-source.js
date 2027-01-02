/**
 * 同步 QQMusicApi 对应源码(2027-01-02 · GPL-3.0 合规)
 *   源:tools/qq-api/(本机修改版)
 *   目标:third_party/qq-api-1.1.2-rekg/(纳入发布仓库,并随安装包资源发布)
 *   - 只复制源码与构建所需文件;node_modules / .git / 运行期数据一律不带
 *   - 附带 SOURCE-NOTICE.txt(上游地址、版本、本地修改清单、构建方式)
 *   - 每次 npm run dist 前自动运行,保证安装包与源码始终对应
 * 用法:node scripts/sync-qq-api-source.js
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'tools', 'qq-api');
const DST = path.join(ROOT, 'third_party', 'qq-api-1.1.2-rekg');

const SKIP_DIRS = new Set(['node_modules', '.git', 'docs']);
const SKIP_ROOT_FILES = new Set(['.dockerignore', 'Dockerfile']);

function copyDir(src, dst, rel = '') {
  fs.mkdirSync(dst, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    const s = path.join(src, name);
    const d = path.join(dst, name);
    const r = rel ? `${rel}/${name}` : name;
    const st = fs.statSync(s);
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(name)) continue;
      if (r === 'data/record') continue;
      copyDir(s, d, r);
      continue;
    }
    // 运行期数据/凭据不进源码包
    if (r === 'data/cookie.json' || r.startsWith('data/record/')) continue;
    if (!rel && SKIP_ROOT_FILES.has(name)) continue;
    if (/\.log$/i.test(name)) continue;
    fs.copyFileSync(s, d);
  }
}

if (!fs.existsSync(path.join(SRC, 'LICENSE'))) throw new Error('tools/qq-api/LICENSE 不存在');
fs.rmSync(DST, { recursive: true, force: true });
copyDir(SRC, DST);

const NOTICE = `QQMusicApi 对应源码(REKG 修改版)
========================================================================
上游仓库：https://github.com/jsososo/QQMusicApi
上游版本：1.1.2(本地 HEAD 13b08af,2022-07-09)
许可证：GNU General Public License v3.0(见本目录 LICENSE)
本目录：third_party/qq-api-1.1.2-rekg/
同步自：tools/qq-api/(REKG 发布安装包内置的同一份修改版)
同步时间：${new Date().toISOString()}

本地修改(相对上游 1.1.2)
------------------------------------------------------------------------
1. bin/www：server.listen(port, host),HOST 默认 127.0.0.1(上游绑 0.0.0.0);
   增加 unhandledRejection / uncaughtException 兜底监听。
2. app.js：路由包装器 safe() 统一捕获 async 异常,回 {result:500} 而不是杀进程。
3. util/request.js：catch 改为抛出带 isUpstreamError 的上游错误。
4. routes/internal.js：新增 POST /internal/sign 内部端点,仅回环地址可调用,
   供 REKG 主服务取 musics.fcg 签名(主服务不再同进程 require util/sign.js)。
5. 其余文件与上游 1.1.2 一致。

重新构建 / 安装
------------------------------------------------------------------------
- 本目录是 QQMusicApi 子服务的完整源码。在 REKG 安装版中它位于
  resources/licenses/qq-api-source/;安装包其余部分(构建、打包脚本)见:
  https://github.com/Remilia-Scarlet-jpg/Re-Kugou
  (scripts/stage-app.js 会把本子服务复制到 build/staging/qq-api,
   electron/main.js 以 node bin/www 启动,默认端口 3004。)
- 单独运行:在工具链副本的 tools/qq-api 下 npm install --omit=dev,
  然后 PORT=3004 HOST=127.0.0.1 node bin/www。
- 修改说明与版权声明保留在本目录各源文件中;GPLv3 全文见本目录 LICENSE。
`;
fs.writeFileSync(path.join(DST, 'SOURCE-NOTICE.txt'), NOTICE, 'utf8');

let files = 0;
let bytes = 0;
(function walk(dir) {
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    if (st.isDirectory()) walk(p);
    else {
      files++;
      bytes += st.size;
    }
  }
})(DST);
console.log(`[qq-src] ${path.relative(ROOT, DST)} : ${files} files, ${(bytes / 1024).toFixed(0)} KB (LICENSE 已确认)`);

/**
 * 打包 staging:build/staging/api = api 运行时闭包(裁剪版,~11MB)。
 * - 按 api/package-lock.json(v3)图遍历,从 10 个运行时依赖出发复制 node_modules 闭包,
 *   确定、离线、不碰 api 源码树(dev 依赖 typescript/@rolldown 等原生二进制永不入包)
 * - 产物经 electron-builder extraResources 原样入包(绕开 files 收集器的
 *   node_modules 依赖树过滤 —— 根 package.json 无依赖时收集器会剥掉全部 node_modules)。
 *   extraResources 的 from 必须是 build/staging 整层:builder 的 filter.js 硬编码拒绝
 *   relative === "node_modules" 的根级条目,node_modules 需作为子层(api/node_modules)
 *   才能通过过滤 —— 任何 filter pattern 都救不回根级 node_modules(实测三连败)
 * - 只删自己目录(build/staging),无其他副作用
 * 用法:node scripts/stage-app.js
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const API_DIR = path.join(ROOT, 'api');
// 注意:不能放 release/ 下 —— electron-builder 的 files 收集器会排除输出目录,
// 且会把 node_modules 按根依赖树过滤掉;放 build/ 并经 extraResources 原样入包
const STAGE = path.join(ROOT, 'build', 'staging');

function copyFile(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    const s = path.join(src, name);
    const d = path.join(dst, name);
    const st = fs.statSync(s);
    if (st.isDirectory()) copyDir(s, d);
    else copyFile(s, d);
  }
}

// ---------- 1. 重建 staging ----------
fs.rmSync(STAGE, { recursive: true, force: true }); // 只删自己的目录
const DST_API = path.join(STAGE, 'api');
fs.mkdirSync(DST_API, { recursive: true });

// ---------- 2. 复制 api 源码(不含 .git/docs/node_modules 全量) ----------
for (const name of ['app.js', 'server.js', 'main.js', 'index.js', 'package.json']) {
  copyFile(path.join(API_DIR, name), path.join(DST_API, name));
}
copyFile(path.join(API_DIR, 'LICENSE'), path.join(DST_API, 'LICENSE'));
for (const name of ['module', 'util', 'public']) {
  copyDir(path.join(API_DIR, name), path.join(DST_API, name));
}

// ---------- 3. 按 lockfile 图复制 node_modules 运行时闭包 ----------
const apiPkg = JSON.parse(fs.readFileSync(path.join(API_DIR, 'package.json'), 'utf8'));
const lock = JSON.parse(fs.readFileSync(path.join(API_DIR, 'package-lock.json'), 'utf8'));
if (lock.lockfileVersion < 2) throw new Error('unsupported lockfileVersion: ' + lock.lockfileVersion);
const pkgs = lock.packages || {};

const seen = new Set();
function walk(depName) {
  const key = 'node_modules/' + depName;
  if (seen.has(key)) return;
  seen.add(key);
  const entry = pkgs[key];
  if (!entry) {
    console.warn('[stage] not in lockfile:', key);
    return;
  }
  const src = path.join(API_DIR, key);
  if (!fs.existsSync(src)) {
    console.warn('[stage] missing dir:', key);
    return;
  }
  copyDir(src, path.join(DST_API, key));
  // npm 会自动安装 peer/optional 依赖,运行时同样需要,一并跟随
  for (const sub of Object.keys({ ...entry.dependencies, ...entry.peerDependencies, ...entry.optionalDependencies })) {
    walk(sub);
  }
}
for (const dep of Object.keys(apiPkg.dependencies || {})) walk(dep);

// ---------- 4. 网易云 API staging(双平台接入 2026-11) ----------
// 与 api 同构:源码 + 依赖闭包,node_modules 必须作为子层(netease-api/node_modules),
// 否则 electron-builder 的 filter.js 会把根级 node_modules 剥掉(同 api 的坑)。
const NCM_DIR = path.join(ROOT, 'tools', 'netease-api');
const DST_NCM = path.join(STAGE, 'netease-api');
fs.mkdirSync(DST_NCM, { recursive: true });
for (const name of ['app.js', 'server.js', 'main.js', 'index.js', 'generateConfig.js', 'package.json']) {
  copyFile(path.join(NCM_DIR, name), path.join(DST_NCM, name));
}
copyFile(path.join(NCM_DIR, 'LICENSE'), path.join(DST_NCM, 'LICENSE'));
for (const name of ['module', 'util', 'plugins', 'public', 'data']) {
  copyDir(path.join(NCM_DIR, name), path.join(DST_NCM, name));
}
const ncmPkg = JSON.parse(fs.readFileSync(path.join(NCM_DIR, 'package.json'), 'utf8'));
const ncmLock = JSON.parse(fs.readFileSync(path.join(NCM_DIR, 'package-lock.json'), 'utf8'));
const ncmPkgs = ncmLock.packages || {};
// 按 lockfile 的实际安装位置全量复制(含嵌套 node_modules/xxx/node_modules/yyy):
// 不能只按依赖图从根走 —— readable-stream / escodegen 这类冲突版本是嵌套安装的,
// 根目录找不到会漏包;dev 依赖在 --omit=dev 安装下不存在,fs.existsSync 过滤即可。
let ncmCopied = 0;
let ncmSkipped = 0;
for (const key of Object.keys(ncmPkgs)) {
  if (!key.startsWith('node_modules/')) continue;
  const src = path.join(NCM_DIR, key);
  if (!fs.existsSync(src)) {
    ncmSkipped++;
    continue;
  }
  copyDir(src, path.join(DST_NCM, key));
  ncmCopied++;
}
console.log(`[stage] netease deps: ${ncmCopied} packages copied, ${ncmSkipped} not installed (dev/optional)`);

// ---------- 5. QQ 音乐 API staging(三平台接入 2026-12) ----------
// qq-api 没有 package-lock(仓库只带 yarn.lock),所以按 node_modules 实际内容复制:
// 它的依赖树是平的(npm install --omit=dev 装在根 node_modules),逐层复制即可。
const QQ_DIR = path.join(ROOT, 'tools', 'qq-api');
const DST_QQ = path.join(STAGE, 'qq-api');
fs.mkdirSync(DST_QQ, { recursive: true });
for (const name of ['app.js', 'package.json']) {
  copyFile(path.join(QQ_DIR, name), path.join(DST_QQ, name));
}
// GPL-3.0 合规(2027-01-02):许可证全文必须随分发的 QQMusicApi 一起提供
copyFile(path.join(QQ_DIR, 'LICENSE'), path.join(DST_QQ, 'LICENSE'));
// bin/www 是真正的入口(自己 createServer + 读 PORT),必须保留可执行结构
copyDir(path.join(QQ_DIR, 'bin'), path.join(DST_QQ, 'bin'));
for (const name of ['routes', 'util', 'views', 'public', 'data']) {
  copyDir(path.join(QQ_DIR, name), path.join(DST_QQ, name));
}
// 依赖:qq-api 无 lockfile,直接整体复制 node_modules(17.5MB,体量与网易云相当)
const qqDeps = path.join(QQ_DIR, 'node_modules');
if (!fs.existsSync(qqDeps)) {
  console.warn('[stage] qq-api/node_modules 不存在 —— 先在 tools/qq-api 跑 npm install --omit=dev');
} else {
  copyDir(qqDeps, path.join(DST_QQ, 'node_modules'));
}
// 运行期不该带 .git / docs / test(RAM 与体积都省)
for (const drop of ['.git', 'docs', 'test', 'node_modules/.cache']) {
  fs.rmSync(path.join(DST_QQ, drop), { recursive: true, force: true });
}

// ---------- 6. 报告 ----------
function dirSize(dir) {
  let size = 0;
  (function total(d) {
    for (const name of fs.readdirSync(d)) {
      const p = path.join(d, name);
      const st = fs.statSync(p);
      if (st.isDirectory()) total(p);
      else size += st.size;
    }
  })(dir);
  return size;
}
const mb = (dirSize(DST_API) / 1048576).toFixed(1);
const mbNcm = (dirSize(DST_NCM) / 1048576).toFixed(1);
const mbQq = (dirSize(DST_QQ) / 1048576).toFixed(1);
const hasDev = ['@rolldown', '@oxc-project', 'typescript'].filter((n) =>
  fs.existsSync(path.join(DST_API, 'node_modules', ...n.split('/')))
);
console.log(
  `[stage] build/staging ready: api ${mb} MB / ${seen.size} packages, netease ${mbNcm} MB / ${ncmCopied} packages, qq ${mbQq} MB` +
  (hasDev.length ? `  WARN dev deps present: ${hasDev.join(', ')}` : '  (no dev deps)')
);

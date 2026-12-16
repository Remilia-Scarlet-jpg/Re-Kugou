/**
 * Wallpaper Engine 场景壁纸发现层(纯 Node,零依赖)
 *
 * 职责:找 Steam 库 → 找 workshop/content/431960 → 读每个作品的 project.json → 出清单。
 * 供 server.js 的 /api/we/* 路由 require 使用(**只此一份**,不复制到第二处)。
 *
 * 纪律:
 *  1. 只有真实存在 steamapps/workshop/content/431960 的库才算数 —— 卸载残留的
 *     wallpaper_engine 目录不能登记成一个永远扫不出壁纸的库。
 *  2. 探测结果 60s TTL + inflight 去重(reg.exe 一次几百毫秒,不能每个请求都跑)。
 *  3. 清单里的 file / preview 只认「项目目录内的相对路径」—— project.json 是第三方
 *     上传的外部可控输入(`"preview":"/etc/passwd"`),越界项一律丢弃。
 *  4. token = base64url(绝对路径),路由侧解码后必须落在本次探测出的允许根内才发文件。
 */
'use strict';

const { execFile } = require('node:child_process');
const fsp = require('node:fs/promises');
const path = require('node:path');

const WE_APPID = '431960';
const PROBE_TTL_MS = 60 * 1000;
const SCAN_CHUNK = 24;

/** Common Steam install locations probed when the registry has nothing. */
const STEAM_PROBE_DIRS = [
  'C:\\Program Files (x86)\\Steam',
  'C:\\Program Files\\Steam',
  'D:\\Steam',
  'D:\\SteamLibrary',
  'E:\\SteamLibrary',
];

/** Relative paths that prove a directory is the Wallpaper Engine install root. */
const WE_INSTALL_MARKERS = [
  'wallpaper32.exe',
  'wallpaper64.exe',
  path.join('distribution', 'wallpaper32.exe'),
  path.join('distribution', 'wallpaper64.exe'),
  path.join('distribution', 'version.json'),
];

const VIDEO_EXT_RE = /\.(mp4|webm|mkv|m4v|avi|mov)$/i;

async function isDir(p) {
  try { return (await fsp.stat(p)).isDirectory(); } catch { return false; }
}
async function isFile(p) {
  try { return (await fsp.stat(p)).isFile(); } catch { return false; }
}

/** Steam root from HKCU\Software\Valve\Steam (async execFile: never block the event loop). */
function steamPathFromRegistry() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(null);
    const reg = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
    try {
      execFile(
        reg,
        ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath'],
        { encoding: 'utf8', windowsHide: true, timeout: 5000 },
        (err, stdout) => {
          if (err) return resolve(null);
          const m = /SteamPath\s+REG_SZ\s+(.+)/i.exec(stdout || '');
          resolve(m ? path.normalize(m[1].trim()) : null);
        }
      );
    } catch {
      resolve(null);
    }
  });
}

function steamRootsFromEnv() {
  const raw = String(process.env.REKG_STEAM_ROOT || '').trim();
  if (!raw) return [];
  return raw
    .split(/[,;]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => path.normalize(s));
}

/** libraryfolders.vdf → 每个 "path" 行(Valve KeyValues,只取路径)。 */
async function librariesFromVdf(steamRoot) {
  let text;
  try {
    text = await fsp.readFile(path.join(steamRoot, 'steamapps', 'libraryfolders.vdf'), 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /"path"\s+"([^"]+)"/.exec(line);
    if (!m) continue;
    const dir = path.normalize(m[1].replace(/\\\\/g, '\\'));
    if (dir && !out.includes(dir)) out.push(dir);
  }
  return out;
}

async function isWallpaperEngineRoot(dir) {
  for (const marker of WE_INSTALL_MARKERS) {
    if (await isFile(path.join(dir, marker))) return true;
  }
  return false;
}

/** 一次性探测:Steam 根 / 库列表 / WE 安装根 / workshop 内容根 */
async function probe() {
  const steamRoots = [];
  for (const r of steamRootsFromEnv()) if (!steamRoots.includes(r)) steamRoots.push(r);
  const reg = await steamPathFromRegistry();
  if (reg && !steamRoots.includes(reg)) steamRoots.push(reg);
  for (const r of STEAM_PROBE_DIRS) if (!steamRoots.includes(r)) steamRoots.push(r);

  const libraries = [];
  for (const root of steamRoots) {
    if (!(await isDir(root))) continue;
    if (!libraries.includes(root)) libraries.push(root);
    for (const lib of await librariesFromVdf(root)) {
      if (await isDir(lib) && !libraries.includes(lib)) libraries.push(lib);
    }
  }

  const contentRoots = [];
  for (const lib of libraries) {
    const content = path.join(lib, 'steamapps', 'workshop', 'content', WE_APPID);
    if (await isDir(content)) contentRoots.push(content);
  }

  let installDir = null;
  for (const lib of libraries) {
    const dir = path.join(lib, 'steamapps', 'common', 'wallpaper_engine');
    if (await isWallpaperEngineRoot(dir)) { installDir = dir; break; }
  }
  if (!installDir) {
    const fallback = 'C:\\Program Files (x86)\\Wallpaper Engine';
    if (await isWallpaperEngineRoot(fallback)) installDir = fallback;
  }

  return { steamRoots, libraries, contentRoots, installDir };
}

// 60s TTL + inflight 去重:reg.exe 与多个库的 stat 组合一次是几百毫秒级,
// 而 inventory 每次请求都要用;并发请求共享同一个在途 Promise。
const state = { value: null, t: 0, inflight: null };

async function getDiscovery(force = false) {
  if (!force && state.value && Date.now() - state.t < PROBE_TTL_MS) return state.value;
  if (state.inflight) return state.inflight;
  state.inflight = (async () => {
    const info = await probe();
    state.value = info;
    state.t = Date.now();
    return info;
  })();
  try {
    return await state.inflight;
  } finally {
    state.inflight = null;
  }
}

/** 允许读取的根:每个 workshop 内容根 + WE 安装根下的 projects/ 子目录 */
function allowedRoots(info) {
  const roots = [];
  for (const r of info.contentRoots) roots.push(r);
  if (info.installDir) {
    roots.push(path.join(info.installDir, 'projects', 'defaultprojects'));
    roots.push(path.join(info.installDir, 'projects', 'myprojects'));
  }
  return roots;
}

function resolveInside(baseDir, rel) {
  if (typeof rel !== 'string' || !rel) return null;
  const abs = path.resolve(baseDir, rel);
  const b = path.resolve(baseDir);
  const relOut = path.relative(b, abs);
  if (!relOut || relOut.startsWith('..') || path.isAbsolute(relOut)) return null;
  return abs;
}

/** 场景主文件:声明值存在就用它,否则试 scene.pkg / scene.json / 目录里唯一的 .pkg */
async function resolveSceneMain(dir, declared) {
  for (const candidate of [declared, 'scene.pkg', 'scene.json']) {
    if (!candidate) continue;
    const abs = resolveInside(dir, candidate);
    if (abs && (await isFile(abs))) return candidate;
  }
  let names;
  try {
    names = (await fsp.readdir(dir)).filter((n) => n.toLowerCase().endsWith('.pkg'));
  } catch {
    return null;
  }
  return names.length === 1 ? names[0] : null;
}

/** 视频主文件:声明值存在就用它,否则试目录里唯一的视频文件 */
async function resolveVideoMain(dir, declared) {
  if (declared) {
    const abs = resolveInside(dir, declared);
    if (abs && (await isFile(abs))) return declared;
  }
  let names;
  try {
    names = (await fsp.readdir(dir)).filter((n) => VIDEO_EXT_RE.test(n));
  } catch {
    return null;
  }
  return names.length === 1 ? names[0] : null;
}

/** 网页主文件:声明值存在就用它,否则试 index.html / index.htm,再否则目录里唯一的 .html/.htm */
async function resolveWebMain(dir, declared) {
  for (const candidate of [declared, 'index.html', 'index.htm']) {
    if (!candidate) continue;
    const abs = resolveInside(dir, candidate);
    if (abs && (await isFile(abs))) return candidate;
  }
  let names;
  try {
    names = (await fsp.readdir(dir)).filter((n) => /\.html?$/i.test(n));
  } catch {
    return null;
  }
  return names.length === 1 ? names[0] : null;
}

const IMAGE_EXT_RE = /\.(jpe?g|png|webp|gif|bmp|avif)$/i;

async function readProject(dir) {
  let raw;
  try {
    // 第三方上传的 project.json 可能带 UTF-8 BOM(Windows 记事本另存),JSON.parse 会直接抛
    const text = (await fsp.readFile(path.join(dir, 'project.json'), 'utf8')).replace(/^\uFEFF/, '');
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const declared = typeof raw.type === 'string' ? raw.type.toLowerCase() : '';
  const declaredFile = typeof raw.file === 'string' && raw.file ? raw.file : '';
  const type = declared || inferType(declaredFile);
  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : path.basename(dir);
  // 场景 = .pkg/.json 主文件;视频 = 视频主文件;网页 = index.html(2026-12 起三类同柜展出)
  const file = type === 'scene' ? await resolveSceneMain(dir, declaredFile)
    : type === 'video' ? await resolveVideoMain(dir, declaredFile)
    : type === 'web' ? await resolveWebMain(dir, declaredFile)
    : (declaredFile || null);
  if (!file) return null; // 没有可渲染主文件的条目(缺 project.json 指向)一律丢弃
  const fileAbs = resolveInside(dir, file);
  if (!fileAbs) return null; // 声明越界 → 整条丢弃

  let preview = typeof raw.preview === 'string' && raw.preview ? raw.preview : '';
  let previewAbs = preview ? resolveInside(dir, preview) : null;
  if (!previewAbs || !(await isFile(previewAbs))) {
    preview = '';
    previewAbs = null;
    for (const name of ['preview.jpg', 'preview.png', 'preview.gif', 'preview.webp']) {
      const abs = path.join(dir, name);
      if (await isFile(abs)) { preview = name; previewAbs = abs; break; }
    }
  }

  const color = raw.general && raw.general.properties && raw.general.properties.schemecolor
    ? String(raw.general.properties.schemecolor.value || '') : '';

  return {
    id: path.basename(dir),
    title,
    type: type || 'scene',
    file,
    preview,
    previewToken: previewAbs ? tokenOf(previewAbs) : '',
    token: tokenOf(dir),
    contentrating: typeof raw.contentrating === 'string' ? raw.contentrating : '',
    color: /^#[0-9a-f]{6}$/i.test(color) ? color : '',
  };
}

function inferType(file) {
  if (/\.(mp4|webm|mkv|avi|mov)$/i.test(file)) return 'video';
  if (/\.(html?|js)$/i.test(file)) return 'web';
  if (IMAGE_EXT_RE.test(file)) return 'image';
  return 'scene';
}

function tokenOf(absPath) {
  return Buffer.from(String(absPath), 'utf8').toString('base64url');
}

/** token → 绝对路径(UNIX 风格也不认:必须是绝对路径,解码失败返回 null) */
function pathFromToken(token) {
  if (typeof token !== 'string' || !token) return null;
  let abs;
  try {
    abs = Buffer.from(token, 'base64url').toString('utf8');
  } catch {
    return null;
  }
  if (!abs || !path.isAbsolute(abs)) return null;
  return path.normalize(abs);
}

/** 绝对路径是否落在允许根之内(失败即拒绝,fail-closed) */
function isAllowedPath(absPath, roots) {
  const target = path.resolve(String(absPath)).toLowerCase();
  for (const root of roots) {
    const r = path.resolve(root).toLowerCase();
    if (target === r) return true;
    if (target.startsWith(r.endsWith(path.sep) ? r : r + path.sep)) return true;
  }
  return false;
}

/** 扫描清单(每次请求重扫:106 个目录在 libuv 线程池里分块跑,几十毫秒) */
async function scanInventory(info) {
  const dirs = [];
  for (const root of info.contentRoots) {
    let entries;
    try { entries = await fsp.readdir(root, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      dirs.push(path.join(root, entry.name));
    }
  }
  if (info.installDir) {
    for (const sub of ['defaultprojects', 'myprojects']) {
      const root = path.join(info.installDir, 'projects', sub);
      let entries;
      try { entries = await fsp.readdir(root, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) if (entry.isDirectory()) dirs.push(path.join(root, entry.name));
    }
  }
  const found = new Map();
  for (let i = 0; i < dirs.length; i += SCAN_CHUNK) {
    const chunk = dirs.slice(i, i + SCAN_CHUNK);
    const rows = await Promise.all(chunk.map((dir) => readProject(dir)));
    for (const row of rows) {
      if (!row || found.has(row.id)) continue;
      found.set(row.id, row);
    }
  }
  return [...found.values()].sort((a, b) => String(a.title).localeCompare(String(b.title)));
}

module.exports = {
  WE_APPID,
  getDiscovery,
  scanInventory,
  allowedRoots,
  tokenOf,
  pathFromToken,
  isAllowedPath,
};

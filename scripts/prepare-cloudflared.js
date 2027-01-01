/**
 * 打包前准备 cloudflared(让安装版开箱即用):
 *   查找来源 = env REKG_CLOUDFLARED / CLOUDFLARED → party-tunnel.json(项目根 / tools/) → PATH
 *   复制到 tools/cloudflared/cloudflared.exe,供 package.json 的 extraResources 打进 resources/cloudflared
 * 用法:node scripts/prepare-cloudflared.js [--check]
 *   --check 只报告找到的来源,不复制
 * 找不到来源时不阻断打包(安装版退化为自动查找本机已装 cloudflared)
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'tools', 'cloudflared');
const OUT = path.join(OUT_DIR, process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
const checkOnly = process.argv.includes('--check');

function findSource() {
  const candidates = [];
  if (process.env.REKG_CLOUDFLARED) candidates.push(process.env.REKG_CLOUDFLARED);
  if (process.env.CLOUDFLARED) candidates.push(process.env.CLOUDFLARED);
  for (const rel of ['party-tunnel.json', path.join('tools', 'party-tunnel.json')]) {
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
      if (cfg && typeof cfg.exePath === 'string' && cfg.exePath.trim()) candidates.push(cfg.exePath.trim());
    } catch { /* 没有或损坏忽略 */ }
  }
  const names = process.platform === 'win32' ? ['cloudflared.exe'] : ['cloudflared'];
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) candidates.push(path.join(dir, name));
  }
  for (const c of candidates) {
    try {
      if (c && fs.existsSync(c) && fs.statSync(c).isFile()) return c;
    } catch { /* ignore */ }
  }
  return '';
}

const src = findSource();
if (!src) {
  try { fs.mkdirSync(OUT_DIR, { recursive: true }); } catch { /* ignore */ }
  console.warn('[cloudflared] 未找到 cloudflared：安装版不会内置；可在 tools/party-tunnel.json 写 exePath 或设置 REKG_CLOUDFLARED 后重跑。');
  process.exit(0);
}
if (checkOnly) {
  console.log(`[cloudflared] 找到 ${src}（--check，不复制）`);
  process.exit(0);
}
try {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  if (path.resolve(src) !== path.resolve(OUT)) fs.copyFileSync(src, OUT);
  const st = fs.statSync(OUT);
  console.log(`[cloudflared] 已内置：${path.relative(ROOT, OUT)}（${Math.round(st.size / 1048576)} MB）`);
  try {
    fs.writeFileSync(path.join(OUT_DIR, 'NOTICE.txt'),
      'cloudflared is distributed under the Apache License 2.0.\nSource: https://github.com/cloudflare/cloudflared\n', 'utf8');
  } catch { /* ignore */ }
} catch (e) {
  console.warn(`[cloudflared] 复制失败：${(e && e.message) || e}（安装版将退化为查找本机已装的 cloudflared）`);
}
process.exit(0);

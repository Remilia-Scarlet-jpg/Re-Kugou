/**
 * RE:KG 联机听歌 · 独立入口(可单独部署到公网 VPS)
 *
 * 用法:
 *   node party/server.js
 *   node party/server.js --port=3006 --host=127.0.0.1
 *   PARTY_PORT=8080 PARTY_HOST=0.0.0.0 node party/server.js
 *
 * 公网部署:请套 HTTPS 反代(TLS 终止)后对外提供 wss://;默认只监听回环。
 */
'use strict';

const os = require('node:os');
const { createPartyService } = require('./service.js');

function argValue(name) {
  const hit = process.argv.slice(2).find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return undefined;
  if (hit === `--${name}`) return '';
  return hit.slice(`--${name}=`.length);
}

const portArg = argValue('port');
const hostArg = argValue('host');
// PORT 是 Render 等 PaaS 约定的监听端口;PARTY_PORT 保留给本机/自建部署显式覆盖。
const port = Number(portArg || process.env.PARTY_PORT || process.env.PORT || 3006);
const host = hostArg || process.env.PARTY_HOST || '127.0.0.1';

function lanUrls(p) {
  const out = [];
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const it of list || []) {
        if (it && it.family === 'IPv4' && !it.internal) out.push(`http://${it.address}:${p}/`);
      }
    }
  } catch { /* ignore */ }
  return out;
}

const svc = createPartyService({ port, host });

svc.start().then(() => {
  console.log(`RE:KG 联机听歌房间服务已启动: http://127.0.0.1:${port}/`);
  if (host === '0.0.0.0' || host === '::') {
    for (const u of lanUrls(port)) console.log(`局域网访问: ${u}`);
    console.log('提示: 局域网 / 公网共享会暴露服务端口,请只在可信网络使用;公网请套 TLS 反代。');
  }
}).catch((e) => {
  if (e && e.code === 'EADDRINUSE') {
    console.error(`端口 ${port} 已被占用,联机听歌服务未启动。`);
  } else {
    console.error('联机听歌服务启动失败:', e && e.message ? e.message : e);
  }
  process.exit(1);
});

let closing = false;
async function shutdown(sig) {
  if (closing) return;
  closing = true;
  console.log(`收到 ${sig},正在关闭房间服务…`);
  try { await svc.stop(); } catch { /* ignore */ }
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

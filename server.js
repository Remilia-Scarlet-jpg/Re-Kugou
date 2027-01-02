/**
 * RE:KG — 本地服务(零依赖,仅 Node 内置模块)
 *
 * 职责:
 * 1. 托管 web/ 目录下的静态页面
 * 2. GET /api/url?hash=H 代理酷狗 trackercdn 解析播放地址
 *    (trackercdn 不返回 CORS 头,浏览器无法直连,必须经本服务转发;
 *     mp3 CDN 本身带 CORS 头,拿到地址后浏览器可直接播放并做频谱分析)
 *
 * 启动: node server.js [端口],默认 3001
 */
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { spawn } = require('node:child_process');
const weDiscovery = require('./electron/we-discovery.js');
const weWeb = require('./electron/we-web.js');
const { createPartyService } = require('./party/service.js');

const PORT = Number(process.env.PORT || process.argv[2] || 3001);
const PARTY_PORT = Number(process.env.PARTY_PORT || 3006);
const WEB_DIR = path.join(__dirname, 'web');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function send(res, status, body, headers = {}) {
  // 安全头(SECURITY_RULES):页面全同源,不再发 ACAO(收紧 CORS);
  // nosniff 防 MIME 嗅探;X-Frame-Options 防 iframe 嵌入;Referrer-Policy 避免泄露完整路径给第三方 CDN
  res.writeHead(status, {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Cache-Control': 'no-cache',
    ...headers,
  });
  res.end(body);
}

function sendJson(res, status, obj) {
  send(res, status, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8' });
}

/** 静态文件服务:路径穿越防护 + 按扩展名给 MIME */
function serveStatic(res, urlPath) {
  const p = path.normalize(path.join(WEB_DIR, urlPath));
  if (p !== WEB_DIR && !p.startsWith(WEB_DIR + path.sep)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
  // 根路径(win32 下 join 结果带尾部分隔符,不能直接与 WEB_DIR 比较)
  const filePath = urlPath === '/' ? path.join(WEB_DIR, 'index.html') : p;
  fs.readFile(filePath, (err, buf) => {
    if (err) return sendJson(res, 404, { ok: false, error: 'not found' });
    const ext = path.extname(filePath).toLowerCase();
    send(res, 200, buf, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      // 场景壁纸宿主页要被 index.html 自己 iframe 嵌入:DENY 会连同源一起挡掉
      ...(filePath.endsWith(`${path.sep}scene-wallpaper.html`) ? { 'X-Frame-Options': 'SAMEORIGIN' } : {}),
    });
  });
}

// 上游 trackercdn 协议开关(SECURITY_RULES 规则10:优先 https,明文 http 仅作回退)。
// 若 https 下 trackercdn v2 大面积 502(实测该接口时好时坏),curl -v 验证后置 false
// 并在 CLAUDE.md 记录回退原因
const TRACKERCDN_HTTPS = true;

/**
 * 解析播放地址:酷狗旧版 trackercdn 接口
 * key = md5(hash + "kgcloudv2"),appid=1005 / pid=2 / cmd=25
 */
function resolveUrl(res, query) {
  const hash = (query.get('hash') || '').trim();
  if (!/^[A-Za-z0-9]{1,64}$/.test(hash)) {
    return sendJson(res, 400, { ok: false, error: '无效的歌曲标识' });
  }

  const key = crypto.createHash('md5').update(hash + 'kgcloudv2').digest('hex');
  const upstream =
    `${TRACKERCDN_HTTPS ? 'https' : 'http'}://trackercdn.kugou.com/i/v2/?appid=1005&pid=2&cmd=25&behavior=play` +
    `&hash=${hash}&key=${key}`;

  let done = false;
  const finish = (status, obj) => {
    if (done) return;
    done = true;
    sendJson(res, status, obj);
  };

  const up = (TRACKERCDN_HTTPS ? https : http).get(
    upstream,
    {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
        Accept: '*/*',
      },
    },
    (upRes) => {
      const chunks = [];
      upRes.on('data', (c) => chunks.push(c));
      upRes.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (data.status === 1 && Array.isArray(data.url)) {
            finish(200, { ok: true, urls: data.url.filter((u) => typeof u === 'string') });
          } else {
            finish(200, { ok: false, error: '无可用音源,该歌曲可能为VIP或已下架' });
          }
        } catch {
          finish(502, { ok: false, error: '音源服务响应异常' });
        }
      });
    }
  );
  up.on('error', () => finish(502, { ok: false, error: '音源服务不可用' }));
  up.setTimeout(5000, () => {
    up.destroy();
    finish(504, { ok: false, error: '音源服务超时' });
  });
}

/**
 * SSRF 防护(SECURITY_RULES 规则3):上游 URL 白名单校验。
 * 只允许 http/https 的 kugou.com 及其子域;拒绝 userinfo(kugou.com@127.0.0.1 欺骗)、
 * 拒绝 file: 等协议、拒绝子串/伪子域伪造(kugou.com.evil.com)。
 * 返回规范化 href,非法返回 null。
 */
function safeUpstreamUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  if (u.hostname !== 'kugou.com' && !u.hostname.endsWith('.kugou.com')) return null;
  return u.href;
}

/**
 * 上游请求(自动跟随最多 3 次重定向,http/https 自适应;回调第二参数为最终 URL)
 * 入口与每一跳重定向都过 safeUpstreamUrl 白名单,非法立即回调 {ssrf:true}(调用方回 502)。
 * once 防重:超时 destroy 后 socket 仍可能再触发 error,且重试期间迟到的事件不得二次回调
 * (否则重试成功后 finishShare 撞上已发送的响应头 → ERR_HTTP_HEADERS_SENT,实测崩溃过)
 */
function upstreamGet(url, headers, hops, cb, timeoutMs = 6000) {
  const safe = safeUpstreamUrl(url);
  if (!safe) return cb({ ssrf: true });
  const lib = safe.startsWith('https:') ? https : http;
  let done = false;
  const once = (...a) => {
    if (done) return;
    done = true;
    cb(...a);
  };
  const up = lib.get(safe, { headers }, (upRes) => {
    if ([301, 302, 307, 308].includes(upRes.statusCode) && upRes.headers.location && hops > 0) {
      upRes.resume();
      return upstreamGet(new URL(upRes.headers.location, safe).href, headers, hops - 1, cb, timeoutMs);
    }
    once(upRes, safe);
  });
  up.on('error', () => once(null));
  up.setTimeout(timeoutMs, () => {
    up.destroy();
    once(null);
  });
}

/** 上游请求(带一次重试):网络抖动/超时后自动再试,仍失败回调 null;finish 防重(同 once) */
function upstreamGetRetry(url, headers, hops, cb, timeoutMs = 6000, tries = 2) {
  let done = false;
  const finish = (...a) => {
    if (done) return;
    done = true;
    cb(...a);
  };
  upstreamGet(url, headers, hops, (upRes, finalUrl) => {
    if (!upRes && tries > 1) {
      return upstreamGetRetry(url, headers, hops, finish, timeoutMs, tries - 1);
    }
    finish(upRes, finalUrl);
  }, timeoutMs);
}

/** HTML 实体解码(&amp; &#039; 等) */
function decodeHtml(s) {
  return String(s || '')
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#039;', "'")
    .replaceAll('&nbsp;', ' ');
}

/**
 * 从 wwwapi 分享页 HTML 提取 var dataFromSmarty = [...] 完整曲目数组
 * (JS 变量声明含尾部注释/逗号,无法直接 JSON.parse,用方括号计数截取)
 */
function parseShareTracks(body) {
  const start = body.indexOf('var dataFromSmarty');
  if (start < 0) return null;
  const eq = body.indexOf('[', start);
  if (eq < 0) return null;
  let depth = 0;
  let end = -1;
  for (let i = eq; i < body.length; i++) {
    const ch = body[i];
    if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) { end = i + 1; break; }
    }
  }
  if (end < 0) return null;
  try {
    return JSON.parse(body.slice(eq, end));
  } catch {
    return null;
  }
}

/**
 * 新式概念版分享页(activity.kugou.com SPA 壳,无内嵌曲目数据)解析:
 * 最终 URL 带 global_specialid(collection_ 开头)→ 走 pubsongscdn H5 签名接口
 * /v2/get_other_list_file **逐页取全量**(单页 300 首,page=1..N 直到不足一页或无新增,
 * 上限 20 页 = 6000 首;hash 去重防页边界重叠)。每首自带 cover/timelen(毫秒)/album_id,无需封面补全。
 * 签名 = md5(盐 + 按键排序的 key=value 串 + 盐),盐与参数形状来自分享页 SPA
 * 源码(@kg_request chunk),勿改动字段集合(实测缺失即 1001/20006)。
 * ⚠️ 2026-09-12 前只发 page=1、pagesize=1000(上游仍按 300 截断)→ 大歌单只能拿到前 300 首。
 */
// 注意:SECURITY_RULES 规则1 豁免——H5_SALT 是酷狗分享页 SPA 公开的客户端签名常量
// (浏览器端可见,非用户密钥/凭据),硬编码不构成泄露;真正的密钥一律走环境变量
const H5_SALT = 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt';
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';

function h5Sign(params) {
  const pre = Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('');
  return crypto.createHash('md5').update(H5_SALT + pre + H5_SALT).digest('hex');
}

function fetchCollectionPlaylist(globalId, res) {
  // 翻页取全量(先生 2026-09-12 反馈「只有前 300 首」):上游单页最多给 300 首,
  // 之前只发 page=1 → 大歌单被截断。现按 PAGE_SIZE=300 逐页取到「不足一页 / 无新增」为止。
  const PAGE_SIZE = 300;
  const MAX_PAGES = 20; // 上限 6000 首,防上游异常时无限翻页
  const songs = [];
  const seen = new Set();
  let page = 1;
  let finished = false;
  const finish = (obj) => {
    if (finished) return;
    finished = true;
    sendJson(res, 200, obj);
  };
  const nextPage = () => {
    if (page > MAX_PAGES) {
      return finish(
        songs.length
          ? { ok: true, id: '', name: '', songs, truncated: true }
          : { ok: false, error: '该分享链接暂不可用(可能是私密歌单),请确认后重试' }
      );
    }
    const t = String(Date.now());
    const p = {
      appid: '1058',
      type: '0',
      module: 'playlist',
      page: String(page),
      pagesize: String(PAGE_SIZE),
      global_collection_id: globalId,
      mid: t,
      uid: '0',
      token: '',
      dfid: '-',
      srcappid: '2919',
      clientver: '20000',
      clienttime: t,
      uuid: t,
    };
    p.signature = h5Sign(p);
    const qs = Object.entries(p)
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('&');
    upstreamGetRetry(
      `https://pubsongscdn.kugou.com/v2/get_other_list_file?${qs}`,
      { 'User-Agent': MOBILE_UA, Accept: '*/*', 'Accept-Encoding': 'identity' },
      0,
      (upRes) => {
        if (upRes?.ssrf) return finish({ ok: false, error: '非法上游地址' });
        if (!upRes || upRes.statusCode !== 200) {
          if (upRes) upRes.resume();
          // 已有曲目时不当致命错误:返回已取到的部分,避免整单失败
          return finish(
            songs.length
              ? { ok: true, id: '', name: '', songs, truncated: true }
              : { ok: false, error: '分享链接的歌曲列表暂不可用,请稍后重试' }
          );
        }
        const chunks = [];
        upRes.on('data', (c) => chunks.push(c));
        upRes.on('end', () => {
          let info = null;
          try {
            const d = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            info = d?.status === 1 ? d.data?.info : null;
          } catch {
            info = null;
          }
          if (!Array.isArray(info) || !info.length) {
            if (!songs.length) return finish({ ok: false, error: '该分享链接暂不可用(可能是私密歌单),请确认后重试' });
            return finish({ ok: true, id: '', name: '', songs });
          }
          let added = 0;
          for (const s of info) {
            if (!s || !s.hash || !s.name) continue;
            if (seen.has(s.hash)) continue; // 翻页边界重复(上游按页返回可能有重叠)
            seen.add(s.hash);
            added++;
            // name 形如 "歌手 - 歌名"(与 m.kugou filename 同构,复用同一拆分逻辑)
            const parts = String(s.name).split(' - ');
            songs.push({
              hash: s.hash,
              name: parts.length > 1 ? parts[parts.length - 1] : parts[0],
              artists: parts.length > 1 ? parts.slice(0, -1).join(' - ') : '',
              img: s.cover || '',
              albumId: s.album_id || '',
              duration: Number.isFinite(s.timelen) ? Math.round(s.timelen / 1000) : undefined,
            });
          }
          if (info.length < PAGE_SIZE || added === 0) {
            return finish({ ok: true, id: '', name: '', songs });
          }
          page++;
          nextPage();
        });
      },
      10000
    );
  };
  nextPage();
}

/**
 * 歌单曲目:酷狗旧版移动网页接口 m.kugou.com/plist/list/{id}?json=true
 * (exe 内两条曲目路由均因 cloudlist 服务签名失效,本接口仍存活但只返回前 10 首、仅公开歌单)
 * 支持 id= 或 url=(任意酷狗链接,含 t1.kugou.com 短链,先跟随重定向再提取歌单号)
 */
function proxyPlaylist(res, query) {
  const urlParam = String(query.get('url') || '').trim();
  const rawId = String(query.get('id') || '').trim();
  // 新式歌单号(global_collection_id,形如 collection_3_xxx,含字母下划线)直接走 H5 签名接口翻页取全量;
  // 必须在数字清洗之前判断,否则 collection_3_xxx 会被 replace 洗成 3
  if (/^collection_[0-9A-Za-z_]+$/.test(rawId)) return fetchCollectionPlaylist(rawId, res);
  const id = rawId.replace(/[^0-9]/g, '');
  if (!id && urlParam) {
    // SSRF 防护:入口过 kugou.com 白名单(禁 userinfo/子串/伪子域/非 http(s)),非法直接 502
    const safe = safeUpstreamUrl(urlParam);
    if (!safe) return sendJson(res, 502, { ok: false, error: '非法上游地址' });
    // 短链分享涉及 t1 → wwwapi 两跳,放宽超时并失败重试一次
    upstreamGetRetry(
      safe,
      {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
        Accept: '*/*',
        'Accept-Encoding': 'identity',
      },
      5,
      (upRes, finalUrl) => {
        // 重定向跳到白名单外(SSRF)→ 502
        if (upRes?.ssrf) return sendJson(res, 502, { ok: false, error: '非法上游地址' });
        // 上游失败按友好 200 返回,避免前端抛泛化的「无法连接歌单服务」
        if (!upRes) return sendJson(res, 200, { ok: false, error: '分享链接无法打开,请检查网络或稍后重试' });
        // 新式概念版分享页(activity.kugou.com SPA):无内嵌数据,URL 带 global_specialid → H5 签名接口
        const coll = (finalUrl || '').match(/[?&]global_specialid=([^&]+)/i);
        if (coll) {
          upRes.resume();
          return fetchCollectionPlaylist(decodeURIComponent(coll[1]), res);
        }
        // 分享页(wwwapi.kugou.com/share/...):页面内嵌完整曲目 JSON(酷狗 App 分享短链的落点)
        if (upRes.statusCode === 200 && /\/share\/[a-z]+\.html/i.test(finalUrl || '')) {
          const chunks = [];
          upRes.on('data', (c) => chunks.push(c));
          upRes.on('end', () => {
            const arr = parseShareTracks(Buffer.concat(chunks).toString('utf8'));
            if (!Array.isArray(arr) || !arr.length) {
              return sendJson(res, 200, { ok: false, error: '分享链接解析失败,请确认是歌单分享链接' });
            }
            const songs = arr
              .filter((s) => s && s.hash)
              .map((s) => {
                const audioName = decodeHtml(s.audio_name || '');
                const fallbackName = audioName.includes(' - ') ? audioName.split(' - ').slice(-1)[0] : audioName;
                return {
                  hash: s.hash,
                  name: decodeHtml(s.song_name || '') || fallbackName || '未知歌曲',
                  artists: decodeHtml(s.author_name || '') || '未知歌手',
                  img: '',
                  // 分享页无封面 URL 但有 album_id,前端按需用 /images(hash+album_id) 补全封面
                  albumId: s.album_id || '',
                  duration: Number.isFinite(s.timelength) ? Math.round(s.timelength / 1000) : undefined,
                };
              });
            // 分享页不含歌单名,交由前端命名(默认「分享歌单(n首)」,可重命名)
            finishShare(res, songs);
          });
          return;
        }
        upRes.resume();
        const m =
          (finalUrl || '').match(/(?:plist\/list|special\/single)\/(\d+)/i) ||
          (finalUrl || '').match(/\/(\d{6,})/);
        if (!m) return sendJson(res, 200, { ok: false, error: '链接解析失败,请确认是歌单分享链接' });
        proxyPlaylistById(res, String(m[1]));
      },
      12000
    );
    return;
  }
  if (!id) return sendJson(res, 400, { ok: false, error: '无效的歌单标识' });
  proxyPlaylistById(res, id);
}

function finishShare(res, songs) {
  sendJson(res, 200, { ok: true, id: '', name: '', songs });
}

function proxyPlaylistById(res, id) {
  let done = false;
  const finish = (status, obj) => {
    if (done) return;
    done = true;
    sendJson(res, status, obj);
  };

  upstreamGetRetry(
    `https://m.kugou.com/plist/list/${id}?json=true`,
    {
      // 移动网页接口按 UA 分流,需手机 UA 才返回 JSON
      'User-Agent':
        'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
      Accept: '*/*',
      'Accept-Encoding': 'identity',
    },
    3,
    (upRes) => {
      // 重定向跳到白名单外(SSRF)→ 502
      if (upRes?.ssrf) return finish(502, { ok: false, error: '非法上游地址' });
      // 上游失败按友好 200 返回,避免前端抛泛化的「无法连接歌单服务」
      if (!upRes) return finish(200, { ok: false, error: '歌单服务暂时不可用,请检查网络或稍后重试' });
      // 非 200(歌单不存在/私有 → 404/403 或重定向到错误页)→ 转友好提示,不抛 502
      if (upRes.statusCode !== 200) {
        upRes.resume();
        return finish(200, { ok: false, error: '该歌单不存在或为私有歌单(酷狗接口限制),请将歌单设为公开' });
      }
      const chunks = [];
      upRes.on('data', (c) => chunks.push(c));
      upRes.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        try {
          const d = JSON.parse(body);
          const info = d?.list?.list?.info;
          if (!Array.isArray(info) || !info.length) {
            return finish(200, { ok: false, error: '歌单为空或为私有歌单(酷狗接口限制),请将歌单设为公开' });
          }
          const meta = d?.info?.list || {};
          // filename 形如 "歌手 - 歌名";封面藏在 trans_param.union_cover
          const songs = info
            .filter((s) => s && s.hash && s.filename)
            .map((s) => {
              const parts = s.filename.split(' - ');
              const name = parts.length > 1 ? parts[parts.length - 1] : parts[0];
              const artists = parts.length > 1 ? parts.slice(0, -1).join(' - ') : meta.singername || '';
              return {
                hash: s.hash,
                name,
                artists: artists || '未知歌手',
                img: s.trans_param?.union_cover || meta.imgurl || '',
                // union_cover 缺失时前端可凭 album_id 走 /images 补封面
                albumId: s.album_id || '',
                duration: Number.isFinite(s.duration) ? s.duration : undefined,
              };
            });
          finish(200, { ok: true, id, name: meta.specialname || '', songs });
        } catch {
          // 返回 HTML(通常是重定向到了登录/错误页)→ 友好提示
          if (body.includes('<html')) {
            finish(200, { ok: false, error: '该歌单为私有歌单或已失效(酷狗接口限制),请将歌单设为公开' });
          } else {
            finish(502, { ok: false, error: '歌单服务响应异常' });
          }
        }
      });
    },
    12000
  );
}

// ---------- 网易云音乐代理(第二数据源,2026-11 接入) ----------
// 为什么经本服务转发而不是浏览器直连 :3002:
//   1) 网易云 API 进程(开源 NeteaseCloudMusicApi)不回 CORS 头,页面 fetch 会被浏览器拦截;
//   2) 登录 cookie(MUSIC_U)必须留在服务端 —— 127.0.0.1 下 cookie 不区分端口,放浏览器会与
//      酷狗 cookie 同域混发,而且任何脚本都能读;这里只回状态不回凭据。
// 只允许白名单接口,不把它变成任意代理。
const NETEASE_API = process.env.REKG_NETEASE_API || 'http://127.0.0.1:3002';
const NETEASE_COOKIE_FILE = process.env.APPDATA ? path.join(process.env.APPDATA, 'REKG', 'netease-cookie.json') : '';
const NETEASE_ROUTES = new Set([
  'search', 'song/url', 'song/url/v1', 'song/detail', 'lyric', 'search/suggest',
  // 歌单(2026-12):详情取 meta + trackIds;track/all 仅登录态分页取全量
  'playlist/detail', 'playlist/track/all',
  // 自己创建的歌单加歌(2026-12-11):user/playlist 拿本人歌单,playlist/track/add 写入。
  // 只对登录账号自己的歌单有效,他人歌单无写权限。
  'user/playlist', 'playlist/track/add',
  'login/qr/key', 'login/qr/create', 'login/qr/check', 'login/status', 'login/refresh',
  'user/account', 'user/detail', 'vip/info', 'logout',
]);
let ncmCookie = '';
try {
  if (NETEASE_COOKIE_FILE) ncmCookie = fs.readFileSync(NETEASE_COOKIE_FILE, 'utf8').trim();
} catch { /* 首次运行还没登录过 */ }

function saveNeteaseCookie() {
  try {
    if (!NETEASE_COOKIE_FILE) return;
    fs.mkdirSync(path.dirname(NETEASE_COOKIE_FILE), { recursive: true });
    fs.writeFileSync(NETEASE_COOKIE_FILE, ncmCookie, { encoding: 'utf8', mode: 0o600 });
  } catch { /* 写盘失败不影响本次登录 */ }
}

/** 合并上游 Set-Cookie(登录成功时 MUSIC_U 等写入;过期删除按空值/Max-Age=0 处理) */
function mergeNeteaseCookie(setCookie) {
  const map = new Map();
  for (const part of String(ncmCookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) map.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  for (const line of [].concat(setCookie || [])) {
    const text = String(line);
    const first = text.split(';')[0];
    const i = first.indexOf('=');
    if (i <= 0) continue;
    const key = first.slice(0, i).trim();
    const val = first.slice(i + 1).trim();
    if (!val || /max-age=0|expires=thu, 01 jan 1970/i.test(text)) map.delete(key);
    else map.set(key, val);
  }
  ncmCookie = [...map].map(([k, v]) => `${k}=${v}`).join('; ');
  saveNeteaseCookie();
}

/** 返给前端的响应一律剥掉 cookie 字段(上游 /login/qr/check 的 body 会带,凭据不进页面) */
function stripNeteaseSecrets(data) {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    delete data.cookie;
    if (data.body && typeof data.body === 'object') delete data.body.cookie;
  }
  return data;
}

/** 调网易云 API:GET 参数走 query;cookie 放 POST body,不落 URL(避免上游日志记录凭据) */
function neteaseRequest(route, query, cb) {
  const qs = new URLSearchParams();
  for (const [k, v] of query) if (k !== 'cookie') qs.append(k, v);
  const base = NETEASE_API.replace(/\/+$/, '');
  let u;
  try {
    u = new URL(`${base}/${route}?${qs}`);
  } catch {
    return cb(new Error('bad upstream'));
  }
  const payload = JSON.stringify({ cookie: ncmCookie || '' });
  const lib = u.protocol === 'https:' ? https : http;
  let done = false;
  const finish = (...a) => {
    if (done) return;
    done = true;
    cb(...a);
  };
  const up = lib.request(
    u,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        Accept: 'application/json',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
      },
    },
    (upRes) => {
      const chunks = [];
      upRes.on('data', (c) => chunks.push(c));
      upRes.on('end', () => {
        if (upRes.headers['set-cookie']) mergeNeteaseCookie(upRes.headers['set-cookie']);
        let data = null;
        try {
          data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          data = { code: -1, message: '网易云服务响应异常' };
        }
        // 登录模块的 cookie 也可能在 body.cookie(NeteaseCloudMusicApi 的模块返回形状)
        if (data && Array.isArray(data.cookie)) mergeNeteaseCookie(data.cookie);
        finish(null, upRes.statusCode, stripNeteaseSecrets(data));
      });
    }
  );
  up.on('error', () => finish(new Error('netease api offline')));
  up.setTimeout(10000, () => {
    up.destroy();
    finish(new Error('netease api timeout'));
  });
  up.end(payload);
}

function proxyNetease(pathname, searchParams, res) {
  const route = pathname.replace(/^\/api\/netease\/?/, '');
  if (!route || !NETEASE_ROUTES.has(route)) return sendJson(res, 404, { ok: false, error: '未知的网易云接口' });
  neteaseRequest(route, searchParams, (err, status, data) => {
    if (err) return sendJson(res, 502, { ok: false, error: '网易云服务不可用,请确认它已启动(:3002)' });
    if (route === 'logout') {
      ncmCookie = '';
      saveNeteaseCookie();
    }
    sendJson(res, 200, { ok: true, status, data });
  });
}

/**
 * 网易云分享短链解析(163cn.tv/xxxx):只跟一次跳转读 Location,从中提歌单 id。
 * 不抓正文(短链落点是 SPA 壳,页面里没有歌单数据);白名单只放网易云域,防被当成任意跳转代理。
 * → {ok:true,id} / {ok:false,error}
 */
const NETEASE_SHARE_HOSTS = new Set(['163cn.tv', 'music.163.com', 'y.music.163.com']);
function resolveNeteaseShare(rawUrl, res) {
  let u;
  try {
    u = new URL(String(rawUrl || ''));
  } catch {
    return sendJson(res, 400, { ok: false, error: '无效的链接' });
  }
  if (u.username || u.password) return sendJson(res, 502, { ok: false, error: '非法上游地址' });
  const pickId = (href) => {
    const m = String(href || '').match(/playlist\?(?:[^#]*?&)?id=(\d+)/i) || String(href || '').match(/[#?&]id=(\d+)/i);
    return m ? m[1] : '';
  };
  if (!/^https?:$/.test(u.protocol) || !NETEASE_SHARE_HOSTS.has(u.hostname)) {
    return sendJson(res, 502, { ok: false, error: '非法上游地址' });
  }
  const direct = pickId(u.href);
  if (direct) return sendJson(res, 200, { ok: true, id: direct });
  let done = false;
  const finish = (obj) => {
    if (done) return;
    done = true;
    sendJson(res, 200, obj);
  };
  const lib = u.protocol === 'https:' ? https : http;
  const req = lib.get(
    u,
    {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
        Accept: 'text/html,application/xhtml+xml',
      },
    },
    (upRes) => {
      upRes.resume();
      const loc = upRes.headers.location;
      const id = pickId(loc ? new URL(loc, u.href).href : u.href);
      if (id) return finish({ ok: true, id });
      finish({ ok: false, error: '短链未指向歌单(请用歌单分享链接)' });
    }
  );
  req.on('error', () => finish({ ok: false, error: '短链解析失败,请检查网络' }));
  req.setTimeout(8000, () => {
    req.destroy();
    finish({ ok: false, error: '短链解析超时' });
  });
}

// ---------- QQ 音乐代理(第三数据源,2026-12 接入) ----------
// 与网易云同构:QQ 音乐 API 进程(tools/qq-api)不回 CORS 头,cookie 也必须留在服务端。
// 区别:QQMusicApi 是「手动粘贴 cookie」形态的库,本服务额外自建扫码登录(见 qqLogin*),
// 拿到 cookie 后写进它自己的 data/cookie.json(等价 /user/setCookie 的效果)。
const QQ_API = process.env.REKG_QQ_API || 'http://127.0.0.1:3004';
const QQ_COOKIE_FILE = process.env.APPDATA ? path.join(process.env.APPDATA, 'REKG', 'qq-cookie.json') : '';
const QQ_ROUTES = new Set([
  'search', 'song', 'song/url', 'songlist', 'lyric',
  // 自己创建的歌单加歌(2026-12-11):songlist/add 写入,user/songlist 拿本人 dirid 列表。
  // 注意分享导入的歌单拿到的是 disstid,**不是 dirid,不可写**。
  'songlist/add', 'user/songlist',
  // 房间页导入歌单(2027-01-01):读取本人收藏的歌单列表(只读,分页)
  'user/collect/songlist',
  // 登录/账号(由本服务转发到 qq-api 或自行实现)
  'user/detail', 'user/cookie', 'user/refresh',
]);
let qqCookie = '';
try {
  if (QQ_COOKIE_FILE) qqCookie = fs.readFileSync(QQ_COOKIE_FILE, 'utf8').trim();
} catch { /* 首次运行还没登录过 */ }

function saveQqCookie() {
  try {
    if (!QQ_COOKIE_FILE) return;
    fs.mkdirSync(path.dirname(QQ_COOKIE_FILE), { recursive: true });
    fs.writeFileSync(QQ_COOKIE_FILE, qqCookie, { encoding: 'utf8', mode: 0o600 });
  } catch { /* 写盘失败不影响本次登录 */ }
}

/** 把 cookie 串解析成对象(上游 qq-api 需要 uin / qqmusic_key 分离) */
function qqCookieMap() {
  const map = {};
  for (const part of String(qqCookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) map[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return map;
}

/** cookie 串 → 上游 qq-api 期望的 data/cookie.json 形状(uin 去掉非数字) */
function qqCookieForUpstream() {
  const m = qqCookieMap();
  const uin = String(m.uin || m.p_uin || m.wxuin || '').replace(/\D/g, '');
  const key = m.qqmusic_key || m.qm_keyst || m.p_skey || '';
  return { uin, qqmusic_key: key, qm_keyst: key };
}

/** 登录成功后把 cookie 灌进 qq-api 的 data/cookie.json(它自己会读这个文件) */
function pushQqCookieToUpstream() {
  const rec = qqCookieForUpstream();
  if (!rec.uin || !rec.qqmusic_key) return false;
  try {
    const p = path.join(__dirname, 'tools', 'qq-api', 'data', 'cookie.json');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(rec, null, 2), { encoding: 'utf8' });
    return true;
  } catch {
    return false;
  }
}

/** 调 QQMusicApi:GET,带服务端 cookie(上游从 req.cookies 读,所以这里既发 query 也发 Cookie 头) */
function qqRequest(route, query, cb) {
  const qs = new URLSearchParams();
  for (const [k, v] of query) if (k !== 'ownCookie') qs.append(k, v);
  // ownCookie=1 让上游用本次请求带的 Cookie(而不是它自己的全局 cookie 文件)
  qs.set('ownCookie', '1');
  const base = QQ_API.replace(/\/+$/, '');
  let u;
  try {
    u = new URL(`${base}/${route}?${qs}`);
  } catch {
    return cb(new Error('bad upstream'));
  }
  const lib = u.protocol === 'https:' ? https : http;
  let done = false;
  const finish = (...a) => {
    if (done) return;
    done = true;
    cb(...a);
  };
  const rec = qqCookieForUpstream();
  const cookieHeader = rec.uin ? `uin=${rec.uin}; qqmusic_key=${rec.qqmusic_key}; qm_keyst=${rec.qqmusic_key}` : '';
  const up = lib.request(
    u,
    {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
      },
    },
    (upRes) => {
      const chunks = [];
      upRes.on('data', (c) => chunks.push(c));
      upRes.on('end', () => {
        let data = null;
        try {
          data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          data = { result: 400, errMsg: 'QQ 音乐服务响应异常' };
        }
        finish(null, upRes.statusCode, data);
      });
    }
  );
  up.on('error', () => finish(new Error('qq api offline')));
  up.setTimeout(12000, () => {
    up.destroy();
    finish(new Error('qq api timeout'));
  });
  up.end();
}

function proxyQq(pathname, searchParams, res) {
  const route = pathname.replace(/^\/api\/qq\/?/, '');
  if (!route || !QQ_ROUTES.has(route)) return sendJson(res, 404, { ok: false, error: '未知的 QQ 音乐接口' });
  qqRequest(route, searchParams, (err, status, data) => {
    if (err) return sendJson(res, 502, { ok: false, error: 'QQ 音乐服务不可用,请确认它已启动(:3004)' });
    sendJson(res, 200, { ok: true, status, data });
  });
}

// ---------- QQ 扫码登录(自建:QQMusicApi 没有登录接口) ----------
// 流程:ptqrshow 取二维码 + qrsig → 轮询 ptqrlogin(66 未扫/67 已扫/65 失效/0 成功)
//      → 成功后拿 u1 跳转 URL 里的 code → 换 access_token → 换 musicu 的 musickey
// 每一步的中间态存内存(qrsig 与二维码一一对应),不落盘;最终只把 cookie 串落盘。
const QQ_QR_TTL = 5 * 60 * 1000;
let qqQrState = { qrsig: '', at: 0, img: '' };

function qqHash33(t) {
  let e = 0;
  for (let i = 0; i < t.length; i++) e += (e << 5) + t.charCodeAt(i);
  return 2147483647 & e;
}

/** 极简 GET(返回 {status, headers, body(Buffer)}) */
function httpGetBuffer(u, headers = {}) {
  return new Promise((resolve) => {
    const lib = u.protocol === 'https:' ? https : http;
    let done = false;
    const finish = (o) => {
      if (done) return;
      done = true;
      resolve(o);
    };
    const req = lib.get(u, { headers: { 'User-Agent': QQ_UA, ...headers }, timeout: 12000 }, (r) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => finish({ status: r.statusCode, headers: r.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', (e) => finish({ status: 0, error: e.message }));
    req.on('timeout', () => {
      req.destroy();
      finish({ status: 0, error: 'timeout' });
    });
  });
}
const QQ_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

/** 取二维码:PNG 转 data URL 回前端(qrsig 留服务端) */
async function qqQrCreate(res) {
  const u = new URL(
    'https://ssl.ptlogin2.qq.com/ptqrshow?appid=716027609&e=2&l=M&s=3&d=72&v=4&t=' +
      Math.random() +
      '&daid=383&pt_3rd_aid=100497308'
  );
  const r = await httpGetBuffer(u, { Referer: 'https://xui.ptlogin2.qq.com/' });
  const cookies = [].concat(r.headers?.['set-cookie'] || []);
  const qrsig = (cookies.find((c) => String(c).startsWith('qrsig=')) || '').split(';')[0].replace('qrsig=', '');
  const isPng = r.body && r.body.slice(0, 4).toString('hex') === '89504e47';
  if (r.status !== 200 || !qrsig || !isPng) return sendJson(res, 200, { ok: false, error: '二维码获取失败' });
  qqQrState = { qrsig, at: Date.now(), img: `data:image/png;base64,${r.body.toString('base64')}` };
  sendJson(res, 200, { ok: true, img: qqQrState.img });
}

/** 轮询扫码状态 → {code, msg}:66 未扫 / 67 已扫待确认 / 65 失效 / 0 成功 */
async function qqQrCheck(qrsig, res) {
  if (!qqQrState.qrsig || Date.now() - qqQrState.at > QQ_QR_TTL) {
    return sendJson(res, 200, { ok: true, code: 65, msg: '二维码已失效' });
  }
  const u = new URL(
    'https://ssl.ptlogin2.qq.com/ptqrlogin?u1=https%3A%2F%2Fgraph.qq.com%2Foauth2.0%2Flogin_jump' +
      `&ptqrtoken=${qqHash33(qqQrState.qrsig)}&ptredirect=0&h=1&t=1&g=1&from_ui=1&ptlang=2052` +
      `&action=0-0-${Date.now()}&js_ver=20102616&js_type=1&login_sig=&pt_uistyle=40` +
      '&aid=716027609&daid=383&pt_3rd_aid=100497308&has_onekey=1'
  );
  const r = await httpGetBuffer(u, {
    Referer: 'https://xui.ptlogin2.qq.com/',
    Cookie: `qrsig=${qqQrState.qrsig}`,
  });
  const text = String(r.body || '').replace(/\s+/g, ' ');
  const m = text.match(/ptuiCB\('(\d+)','\d+','([^']*)','\d+','([^']*)'/);
  if (!m) return sendJson(res, 200, { ok: true, code: 66, msg: '等待扫码' });
  const code = Number(m[1]);
  const redirect = m[2] || '';
  const msg = m[3] || '';
  // 67 = 已扫码待确认;0 = 成功(此时 redirect 里带 code,需要换成 musickey)
  if (code !== 0) return sendJson(res, 200, { ok: true, code, msg });
  // 成功:走两次换取拿 cookie
  const got = await qqExchangeCookie(redirect);
  qqQrState = { qrsig: '', at: 0, img: '' };
  if (!got.ok) return sendJson(res, 200, { ok: false, code: 0, error: got.error || '登录信息换取失败' });
  qqCookie = got.cookie;
  saveQqCookie();
  pushQqCookieToUpstream();
  sendJson(res, 200, { ok: true, code: 0, msg: '登录成功', profile: got.profile || null });
}

/**
 * ptqrlogin 成功后的跳转 URL → musickey。
 * 链路(QQ 互联 → QQ 音乐):
 *   1) 跳转 URL 带 code,向 graph.qq.com/oauth2.0/token 换 access_token;
 *   2) 用 access_token 调 QQ 音乐 musicu 的 QQConnectLogin.LoginServer/QQLogin 换 musickey;
 *   3) 把 musickey 拼成 cookie 串(uin / qqmusic_key / qm_keyst)。
 * 任何一步失败都回 {ok:false},不写半截 cookie。
 */
async function qqExchangeCookie(redirect) {
  try {
    const ru = new URL(redirect);
    const code = ru.searchParams.get('code') || '';
    if (!code) return { ok: false, error: '登录回调缺少 code' };
    // 1) code → access_token
    const tokenUrl = new URL('https://graph.qq.com/oauth2.0/token');
    tokenUrl.searchParams.set('grant_type', 'authorization_code');
    tokenUrl.searchParams.set('client_id', '100497308');
    tokenUrl.searchParams.set('client_secret', '');
    tokenUrl.searchParams.set('code', code);
    tokenUrl.searchParams.set('redirect_uri', 'https://y.qq.com/portal/callback');
    tokenUrl.searchParams.set('fmt', 'json');
    const t = await httpGetBuffer(tokenUrl, { Referer: 'https://y.qq.com/' });
    let accessToken = '';
    try {
      const tj = JSON.parse(String(t.body || ''));
      accessToken = tj.access_token || '';
    } catch { /* 回退到 query 串形式 */ }
    if (!accessToken) {
      const q = new URLSearchParams(String(t.body || ''));
      accessToken = q.get('access_token') || '';
    }
    if (!accessToken) return { ok: false, error: '换取 access_token 失败' };
    // 2) access_token → musickey:交给 qq-api 自己的 /user/refresh 通道
    //    (musics.fcg 的 sign 是混淆过的商业签名,不重实现;qq-api 内置了正确实现)
    const payload = JSON.stringify({
      req1: {
        module: 'QQConnectLogin.LoginServer',
        method: 'QQLogin',
        param: { expired_in: 7776000, access_token: accessToken },
      },
    });
    const musicUrl = new URL('https://u6.y.qq.com/cgi-bin/musics.fcg');
    musicUrl.searchParams.set('sign', await qqUpstreamSign(payload));
    musicUrl.searchParams.set('format', 'json');
    musicUrl.searchParams.set('data', payload);
    const mr = await httpGetBuffer(musicUrl, { Referer: 'https://y.qq.com/' });
    let mj = null;
    try {
      mj = JSON.parse(String(mr.body || ''));
    } catch { /* 下面统一报错 */ }
    const key = mj?.req1?.data?.musickey || '';
    const uin = String(mj?.req1?.data?.musicid || mj?.req1?.data?.uin || '').replace(/\D/g, '');
    if (!key) return { ok: false, error: '换取 musickey 失败' };
    return {
      ok: true,
      cookie: `uin=${uin}; qqmusic_key=${key}; qm_keyst=${key}`,
      profile: { uin },
    };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

/**
 * musics.fcg 的 sign:经本机 qq-api 的 /internal/sign 端点取得(2027-01-02 隔离)。
 * 不自己重写 —— 那是 QQ 音乐的商业签名算法,重写必然对不上;
 * 也不在主进程 require qq-api 的 util/sign.js —— QQMusicApi 是 GPL-3.0,
 * 同进程加载会让本程序与 GPL 代码「结合」,合规风险更高(现在只跨 HTTP 调用)。
 * qq-api 不在/未就绪时返回空串,调用方会走失败分支,不会发出错误请求。
 */
function qqUpstreamSign(payload) {
  return new Promise((resolve) => {
    let u;
    try {
      u = new URL(`${QQ_API.replace(/\/+$/, '')}/internal/sign`);
    } catch {
      return resolve('');
    }
    const lib = u.protocol === 'https:' ? https : http;
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      resolve(typeof v === 'string' ? v : '');
    };
    const body = JSON.stringify({ payload: String(payload || '') });
    const up = lib.request(
      u,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
      },
      (r) => {
        const chunks = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => {
          try {
            const j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            finish(j && j.result === 0 ? j.sign : '');
          } catch {
            finish('');
          }
        });
      }
    );
    up.on('error', () => finish(''));
    up.setTimeout(5000, () => {
      up.destroy();
      finish('');
    });
    up.end(body);
  });
}

// ---------- AI 歌词翻译(可选:配置了 LLM 才工作) ----------
// 为什么放服务端:key 不能进页面(localStorage 谁都能看),浏览器直连第三方还有 CORS;
// 放这里还能统一做长度上限/超时/错误脱敏。未配置 key 时返回 {ok:false, reason:'nokey'},前端静默降级。
// 配置(任意 OpenAI 兼容端点):REKG_LLM_KEY / REKG_LLM_URL / REKG_LLM_MODEL
//   本地 Ollama:REKG_LLM_URL=http://127.0.0.1:11434/v1/chat/completions,KEY 随便填
//   DeepSeek  :默认 url,填 KEY 即可
// 调试:REKG_LLM_MOCK=1 → 不联网,直接回「第N行译文」,用来验前端链路
const LLM_URL = process.env.REKG_LLM_URL || 'https://api.deepseek.com/chat/completions';
/** 密钥文件:应用内设置写这里(%APPDATA%\REKG\llm-key.txt),环境变量优先但不会被它覆盖 */
const KEY_FILE = process.env.APPDATA ? path.join(process.env.APPDATA, 'REKG', 'llm-key.txt') : '';
/** 密钥兜底:没有环境变量时读 %APPDATA%\REKG\llm-key.txt(应用内「设置密钥」也写这里) */
function readKeyFile() {
  try {
    if (!KEY_FILE) return '';
    const text = fs.readFileSync(KEY_FILE, 'utf8');
    const first = text.trim().split(/\r?\n/)[0].trim();
    return first.startsWith('sk-') ? first : '';
  } catch {
    return '';
  }
}
// 可变:应用内保存后立刻生效,不需要重启
let llmKey = process.env.REKG_LLM_KEY || readKeyFile();
let llmKeySource = process.env.REKG_LLM_KEY ? 'env' : llmKey ? 'file' : '';
const maskKey = (k) => (!k ? '' : k.length <= 9 ? `${k.slice(0, 2)}****` : `${k.slice(0, 5)}****${k.slice(-4)}`);
const keyInfo = () => ({ configured: !!llmKey, masked: maskKey(llmKey), source: llmKeySource, file: KEY_FILE || '' });

function saveKeyFile(key) {
  fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true });
  fs.writeFileSync(KEY_FILE, `${key}\n`, { encoding: 'utf8', mode: 0o600 });
}

/** GET 读状态 / POST 保存、清除、把当前密钥落盘;一律只回掩码,不回明文 */
async function handleKeyApi(req, res) {
  // 必须是 JSON:浏览器跨站 <form> 设不了这个 Content-Type,fetch 则会触发 CORS 预检(本服务不回 ACAO)
  if (!/^application\/json/i.test(String(req.headers['content-type'] || ''))) {
    return sendJson(res, 415, { ok: false, error: '需要 application/json' });
  }
  const body = await readJsonBody(req, 8192);
  if (!body) return sendJson(res, 400, { ok: false, error: 'bad request' });
  try {
    if (body.action === 'persist') {
      if (!llmKey) return sendJson(res, 200, { ok: false, error: '当前没有可保存的密钥', ...keyInfo() });
      saveKeyFile(llmKey);
      llmKeySource = 'file';
      return sendJson(res, 200, { ok: true, persisted: true, ...keyInfo() });
    }
    const key = typeof body.key === 'string' ? body.key.trim() : null;
    if (key === '') {
      if (KEY_FILE && fs.existsSync(KEY_FILE)) fs.rmSync(KEY_FILE, { force: true });
      const envLocked = llmKeySource === 'env';
      if (!envLocked) {
        llmKey = '';
        llmKeySource = '';
      }
      return sendJson(res, 200, { ok: true, cleared: true, envLocked, ...keyInfo() });
    }
    if (!key || !key.startsWith('sk-')) {
      return sendJson(res, 400, { ok: false, error: '密钥需以 sk- 开头', ...keyInfo() });
    }
    if (!KEY_FILE) return sendJson(res, 500, { ok: false, error: '当前环境没有 APPDATA,无法保存' });
    saveKeyFile(key);
    llmKey = key;
    llmKeySource = 'file';
    return sendJson(res, 200, { ok: true, ...keyInfo() });
  } catch (e) {
    console.log('[llm-key] save failed:', e?.code || 'error');
    return sendJson(res, 500, { ok: false, error: '保存失败(可能被安全软件拦截)' });
  }
}
const LLM_MODEL = process.env.REKG_LLM_MODEL || 'deepseek-chat';
const LLM_MOCK = process.env.REKG_LLM_MOCK === '1';
const LLM_TIMEOUT = Number(process.env.REKG_LLM_TIMEOUT || 90000); // 整首一次翻,长歌词可能 40s+,给足
const TRANSLATE_MAX_LINES = 160;

/** 「先通读全篇再逐句翻」= 先生要的效果:整首歌词一次性交给模型,让它带着全局语境落每一行 */
const TRANSLATE_SYSTEM = [
  '你是资深歌词译者,负责把外文歌词译成简体中文。',
  '工作方式:先在内部完整通读全篇,把握整首歌的主题、情绪走向与叙事线索;再逐行翻译,让每一句都贴合上下文,不要逐字直译。',
  '要求:保持原文的语气与意象;人名与专有名词保留原文;输出行数必须与输入完全一致(空行也占位)。',
  '输出:只输出一个 JSON 字符串数组,元素是每行对应的中文译文,顺序与输入一致;不要解释、不要代码块标记、不要多余文字。',
].join('');

function readJsonBody(req, limit = 262144) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

/** 模型输出 → 定长译文数组(容忍 ```json 围栏、数组外层废话、逐行纯文本三种形态) */
function parseTranslations(content, expected) {
  const text = String(content || '')
    .trim()
    .replace(/^```(?:json)?/i, '')
    .replace(/```$/, '')
    .trim();
  let arr = null;
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start >= 0 && end > start) {
    try {
      arr = JSON.parse(text.slice(start, end + 1));
    } catch {
      arr = null;
    }
  }
  if (!Array.isArray(arr)) {
    arr = text
      .split(/\r?\n/)
      .map((l) => l.replace(/^\s*(?:\d+[.)、]|[-*])\s*/, '').trim())
      .filter(Boolean);
  }
  const out = arr.map((x) => String(x ?? '').replace(/\s+/g, ' ').trim());
  while (out.length < expected) out.push('');
  return out.slice(0, expected);
}

async function proxyTranslate(req, res) {
  const body = await readJsonBody(req);
  if (!body || !Array.isArray(body.lines)) return sendJson(res, 400, { ok: false, error: 'bad request' });
  const lines = body.lines.slice(0, TRANSLATE_MAX_LINES).map((l) => String(l ?? '').trim());
  if (!lines.some(Boolean)) return sendJson(res, 400, { ok: false, error: 'empty lines' });
  if (LLM_MOCK) {
    return sendJson(res, 200, { ok: true, mock: true, translations: lines.map((_, i) => `第${i + 1}行译文`) });
  }
  if (!llmKey) return sendJson(res, 200, { ok: false, reason: 'nokey', error: '未配置翻译密钥' });
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), LLM_TIMEOUT);
  try {
    const r = await fetch(LLM_URL, {
      method: 'POST',
      signal: ac.signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${llmKey}` },
      body: JSON.stringify({
        model: LLM_MODEL,
        temperature: 0.3,
        stream: false,
        messages: [
          { role: 'system', content: TRANSLATE_SYSTEM },
          {
            role: 'user',
            content: `歌名:${String(body.song || '').slice(0, 120)}\n歌词(JSON 数组,共 ${lines.length} 行):\n${JSON.stringify(lines)}`,
          },
        ],
      }),
    });
    if (!r.ok) {
      console.log(`[translate] upstream ${r.status}`); // 只打状态码,不打 key/正文
      // 把状态码回给前端:401=密钥无效/过期,402=余额不足,429=限流,5xx=服务端问题
      return sendJson(res, 200, { ok: false, reason: 'upstream', status: r.status, error: `翻译服务返回 ${r.status}` });
    }
    const data = await r.json();
    const translations = parseTranslations(data?.choices?.[0]?.message?.content, lines.length);
    if (!translations.some(Boolean)) return sendJson(res, 200, { ok: false, reason: 'empty', error: '翻译结果为空' });
    return sendJson(res, 200, { ok: true, translations });
  } catch (e) {
    console.log('[translate] failed:', e?.name || 'error');
    return sendJson(res, 200, {
      ok: false,
      reason: e?.name === 'AbortError' ? 'timeout' : 'error',
      error: '翻译服务调用失败',
    });
  } finally {
    clearTimeout(timer);
  }
}

// ---------- Wallpaper Engine 场景壁纸(2026-11 接入) ----------
// 浏览器侧在 iframe(web/scene-wallpaper.html)里跑 WebWallGL 引擎,引擎经 httpSource() 自己
// 拉 project.json / scene.pkg,所以这里必须给出一个**可访问的目录**:
//   GET /api/we/inventory            清单(60s 探测缓存 + 10s 清单缓存)
//   GET /api/we/files/<token>/<rel>  真实资源;**必须支持 Range**(scene.pkg 最大 336MB)
//   GET /api/we/preview/<token>      工坊预览图
// token = base64url(绝对路径);解码后必须落在本次探测出的允许根内(路径围栏 fail-closed)。
// 安全:token 是路径不是 ID,所以两层围栏 —— 先验目录在允许根内,再验拼接结果不越出该目录。
const WE_MIME = {
  '.pkg': 'application/octet-stream',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

const statP = (p) => new Promise((resolve) => fs.stat(p, (err, st) => resolve(err ? null : st)));

/** 文件响应:Range(206)/ 全量(200)/ HEAD / 416 —— 不给 Range 的 336MB 包会整包重拉 */
function sendFileRange(req, res, filePath, extraHeaders = {}) {
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) return sendJson(res, 404, { ok: false, error: 'not found' });
    const total = st.size;
    const mime = WE_MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    const headers = {
      'Content-Type': mime,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      ...extraHeaders,
    };
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || '').trim());
    const hasRange = !!(m && (m[1] || m[2]));
    if (!hasRange) {
      res.writeHead(200, { ...headers, 'Content-Length': total });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(filePath).pipe(res);
    }
    const start = m[1] ? Number(m[1]) : Math.max(0, total - Number(m[2]));
    const end = m[1] && m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
    if (!(start >= 0) || start > end || start >= total) {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${total}` });
      return res.end();
    }
    res.writeHead(206, {
      ...headers,
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': end - start + 1,
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(filePath, { start, end }).pipe(res);
  });
}

// 清单缓存:106 个目录每次全扫约百毫秒级,面板反复开关时没必要重复读盘
const weScanCache = { t: 0, value: null };

async function weInventory(res, force) {
  const info = await weDiscovery.getDiscovery(force);
  if (!force && weScanCache.value && Date.now() - weScanCache.t < 10 * 1000) {
    return sendJson(res, 200, { ok: true, ...weScanCache.value });
  }
  const items = await weDiscovery.scanInventory(info);
  const payload = {
    found: info.contentRoots.length > 0 || !!info.installDir,
    installDir: info.installDir || '',
    libraries: info.libraries.map((p) => path.basename(p)),
    total: items.length,
    sceneCount: items.filter((i) => i.type === 'scene').length,
    videoCount: items.filter((i) => i.type === 'video').length,
    webCount: items.filter((i) => i.type === 'web').length,
    items,
  };
  weScanCache.t = Date.now();
  weScanCache.value = payload;
  sendJson(res, 200, { ok: true, ...payload });
}

/** /api/we/files/<token>/<相对路径>:目录 token + 目录内相对路径,两层围栏 */
async function weFiles(req, res, url) {
  let rest;
  try {
    rest = decodeURIComponent(url.pathname.slice('/api/we/files/'.length));
  } catch {
    return sendJson(res, 400, { ok: false, error: 'bad path' });
  }
  const slash = rest.indexOf('/');
  if (slash < 0) return sendJson(res, 400, { ok: false, error: 'bad path' });
  const token = rest.slice(0, slash);
  const dir = weDiscovery.pathFromToken(token);
  const rel = rest.slice(slash + 1);
  if (!dir || !rel) return sendJson(res, 400, { ok: false, error: 'bad token' });
  const info = await weDiscovery.getDiscovery();
  const roots = weDiscovery.allowedRoots(info);
  if (!weDiscovery.isAllowedPath(dir, roots)) return sendJson(res, 403, { ok: false, error: 'forbidden' });
  const dirStat = await statP(dir);
  if (!dirStat || !dirStat.isDirectory()) return sendJson(res, 404, { ok: false, error: 'not found' });
  const abs = path.resolve(dir, rel);
  const dirPrefix = path.resolve(dir).toLowerCase() + path.sep;
  if (!abs.toLowerCase().startsWith(dirPrefix) || !weDiscovery.isAllowedPath(abs, roots)) {
    return sendJson(res, 403, { ok: false, error: 'forbidden' });
  }
  // 网页壁纸:HTML 响应要注入 WE API shim / 站点根 / 属性 seed / 焦点围栏 / Web Storage 桥,
  // 且沙箱 iframe(不透明源)里的 fetch/XHR 走 CORS —— 所有响应都带 ACAO *。
  const ext = path.extname(abs).toLowerCase();
  if ((ext === '.html' || ext === '.htm') && (req.method === 'GET' || req.method === 'HEAD')) {
    let st;
    try { st = await fs.promises.stat(abs); } catch { st = null; }
    if (!st || !st.isFile()) return sendJson(res, 404, { ok: false, error: 'not found' });
    let raw;
    try { raw = await fs.promises.readFile(abs, 'utf8'); } catch { return sendJson(res, 500, { ok: false, error: 'read failed' }); }
    const html = weWeb.injectEntryHtml(raw, { token, htmlPath: abs });
    const headers = {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Access-Control-Allow-Origin': '*',
      'Content-Length': Buffer.byteLength(html),
    };
    // 顶层文档导航:不可信壁纸 HTML 与宿主同源,直接打开会拿到完整同源权限 → 降级成不透明源沙箱文档。
    // iframe 里的壁纸本来就跑在 sandbox="allow-scripts" 中,不加这层。
    if (String(req.headers['sec-fetch-dest'] || '') === 'document') {
      headers['Content-Security-Policy'] = "sandbox allow-scripts; frame-ancestors 'none'";
    }
    res.writeHead(200, headers);
    return res.end(req.method === 'HEAD' ? undefined : html);
  }
  sendFileRange(req, res, abs, { 'Access-Control-Allow-Origin': '*' });
}

/** 网页壁纸 Web Storage 的落盘入口:POST /api/we/files/<token>/__we-storage(对齐插件) */
const WEB_STORAGE_WRITES_PER_SEC = 20;
const webStorageWriteBudget = new Map();
function allowWebStorageWrite(token) {
  const now = Date.now();
  if (webStorageWriteBudget.size > 256) {
    for (const [key, rec] of webStorageWriteBudget) {
      if (now - rec.at > 60_000) webStorageWriteBudget.delete(key);
    }
  }
  const rec = webStorageWriteBudget.get(token);
  if (!rec || now - rec.at >= 1000) {
    webStorageWriteBudget.set(token, { at: now, n: 1 });
    return true;
  }
  rec.n += 1;
  return rec.n <= WEB_STORAGE_WRITES_PER_SEC;
}
async function weWebStorageWrite(req, res, url) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  let rest;
  try {
    rest = decodeURIComponent(url.pathname.slice('/api/we/files/'.length));
  } catch {
    return sendJson(res, 400, { ok: false, error: 'bad path' });
  }
  const slash = rest.indexOf('/');
  if (slash < 0) return sendJson(res, 400, { ok: false, error: 'bad path' });
  const token = rest.slice(0, slash);
  const rel = rest.slice(slash + 1);
  if (rel !== weWeb.WEB_STORAGE_SUBPATH) return sendJson(res, 405, { ok: false, error: 'method not allowed' });
  const dir = weDiscovery.pathFromToken(token);
  if (!dir) return sendJson(res, 400, { ok: false, error: 'bad token' });
  const info = await weDiscovery.getDiscovery();
  if (!weDiscovery.isAllowedPath(dir, weDiscovery.allowedRoots(info))) {
    return sendJson(res, 403, { ok: false, error: 'forbidden' });
  }
  const dirStat = await statP(dir);
  if (!dirStat || !dirStat.isDirectory()) return sendJson(res, 404, { ok: false, error: 'not found' });
  if (!allowWebStorageWrite(token)) {
    res.setHeader('Retry-After', '1');
    return sendJson(res, 429, { ok: false, error: 'too many writes' });
  }
  const body = await readJsonBody(req, weWeb.WEB_STORAGE_BODY_MAX_BYTES);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return sendJson(res, 400, { ok: false, error: 'invalid JSON body' });
  }
  const clean = weWeb.sanitizeWebStorage(body.storage);
  if (!clean.ok) return sendJson(res, 400, { ok: false, error: clean.error });
  try {
    weWeb.writeWebStorage(token, clean.data);
  } catch {
    return sendJson(res, 500, { ok: false, error: 'write failed' });
  }
  sendJson(res, 200, { ok: true, keys: Object.keys(clean.data).length });
}

/** /api/we/preview/<token>:工坊预览图(清单里 previewToken 就是磁盘绝对路径) */
async function wePreview(req, res, url) {
  const abs = weDiscovery.pathFromToken(url.pathname.slice('/api/we/preview/'.length));
  if (!abs) return sendJson(res, 400, { ok: false, error: 'bad token' });
  const info = await weDiscovery.getDiscovery();
  if (!weDiscovery.isAllowedPath(abs, weDiscovery.allowedRoots(info))) {
    return sendJson(res, 403, { ok: false, error: 'forbidden' });
  }
  sendFileRange(req, res, abs);
}

// ---------- 检查更新(GitHub Releases) ----------
// 只回答「有没有新版本」,下载/安装都交给浏览器打开 Release 页(先生 2026-12-06 定调)。
// 版本号唯一来源 = package.json(安装版打包后仍在 app.asar 根目录,require 可直接读)。
const UPDATE_REPO = process.env.REKG_UPDATE_REPO || 'Remilia-Scarlet-jpg/Re-Kugou';
const APP_VERSION = (() => {
  try { return String(require('./package.json').version || '').trim(); } catch { return ''; }
})();

/** v1.2.3 → [1,2,3];非数字段按 0 处理(1.2.3-beta → [1,2,3]) */
function versionParts(v) {
  return String(v || '').trim().replace(/^v/i, '').split('.').map((s) => {
    const m = /^\d+/.exec(s);
    return m ? Number(m[0]) : 0;
  });
}

/** a>b → 1,a<b → -1,相等 → 0(分段数值比较,勿用字符串比较) */
function compareVersion(a, b) {
  const pa = versionParts(a);
  const pb = versionParts(b);
  const n = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < n; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

const UPDATE_TTL = 10 * 60 * 1000; // 手动重查不必每次都打 GitHub(匿名 60 次/小时)
const updateCache = { at: 0, value: null };

function fetchLatestRelease(cb) {
  let done = false;
  const once = (err, data) => { if (done) return; done = true; cb(err, data); };
  const req = https.request({
    host: 'api.github.com',
    path: `/repos/${UPDATE_REPO}/releases/latest`,
    method: 'GET',
    headers: { 'User-Agent': 'REKG-UpdateCheck', Accept: 'application/vnd.github+json' },
    timeout: 8000,
  }, (r) => {
    let buf = '';
    r.setEncoding('utf8');
    r.on('data', (d) => { if (buf.length < 200000) buf += d; });
    r.on('end', () => {
      if (r.statusCode === 404) return once({ error: '仓库还没有发布 Release' });
      if (r.statusCode === 403 || r.statusCode === 429) return once({ error: 'GitHub 接口访问过于频繁,请稍后再试' });
      if (r.statusCode !== 200) return once({ error: `GitHub 返回 ${r.statusCode}` });
      let data;
      try { data = JSON.parse(buf); } catch { return once({ error: 'GitHub 返回内容无法解析' }); }
      once(null, data);
    });
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', (e) => once({ error: e?.message === 'timeout' ? '请求 GitHub 超时' : '连不上 GitHub(网络或代理问题)' }));
  req.end();
}

function checkUpdate(res, refresh) {
  const current = APP_VERSION || '0.0.0';
  if (!refresh && updateCache.value && Date.now() - updateCache.at < UPDATE_TTL) {
    return sendJson(res, 200, { ...updateCache.value, cached: true });
  }
  fetchLatestRelease((err, data) => {
    if (err) return sendJson(res, 200, { ok: false, current, error: err.error });
    const latest = String(data.tag_name || data.name || '').trim().replace(/^v/i, '');
    const url = String(data.html_url || '').trim() || `https://github.com/${UPDATE_REPO}/releases/latest`;
    const payload = {
      ok: true,
      current,
      latest,
      hasUpdate: !!latest && compareVersion(latest, current) > 0,
      url,
      publishedAt: data.published_at || '',
      checkedAt: new Date().toISOString(),
    };
    updateCache.at = Date.now();
    updateCache.value = payload;
    sendJson(res, 200, payload);
  });
}

// ---------- 联机听歌(party)独立房间服务:默认关闭,开关才监听 ----------
// 不开启时没有监听端口、没有后台轮询;独立部署用 party/server.js(同一份 service.js)。
let partySvc = null;
let partyTunnelChild = null;
let partyTunnelState = { running: false, starting: false, url: '', error: '' };

function partyLanUrls(port) {
  const out = [];
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const it of list || []) {
        if (it && it.family === 'IPv4' && !it.internal) out.push(`http://${it.address}:${port}/`);
      }
    }
  } catch { /* 网卡枚举失败忽略 */ }
  return out;
}

function partyStatusPayload() {
  if (!partySvc) {
    return { ok: true, running: false, port: PARTY_PORT, mode: null, host: null, url: null, lanUrls: [] };
  }
  const st = partySvc.status();
  const mode = st.host === '0.0.0.0' || st.host === '::' ? 'lan' : 'local';
  return { ok: true, ...st, mode, lanUrls: mode === 'lan' ? partyLanUrls(st.port) : [] };
}

async function partyStart(mode) {
  const host = mode === 'lan' ? '0.0.0.0' : '127.0.0.1';
  if (partySvc && partySvc.status().running) {
    if (partySvc.status().host === host) return partyStatusPayload();
    await partyStop();
  }
  const svc = createPartyService({ port: PARTY_PORT, host });
  try {
    await svc.start();
  } catch (e) {
    return {
      ok: false,
      running: false,
      port: PARTY_PORT,
      error: e && e.code === 'EADDRINUSE' ? `端口 ${PARTY_PORT} 已被占用` : `启动失败：${String((e && e.message) || e)}`,
    };
  }
  partySvc = svc;
  return partyStatusPayload();
}

async function partyStop() {
  partyTunnelStop();
  if (partySvc) {
    try { await partySvc.stop(); } catch { /* 停服失败不阻断 */ }
    partySvc = null;
  }
  return partyStatusPayload();
}

// ---------- 联机听歌 · Cloudflare Quick Tunnel 自动启动(需本机已装 cloudflared) ----------
function findCloudflared() {
  const names = process.platform === 'win32' ? ['cloudflared.exe', 'cloudflared'] : ['cloudflared'];
  const candidates = [];
  if (process.env.REKG_CLOUDFLARED) candidates.push(process.env.REKG_CLOUDFLARED);
  if (process.env.CLOUDFLARED) candidates.push(process.env.CLOUDFLARED);
  // 允许用配置文件指定 cloudflared 路径:开发目录 party-tunnel.json 或 %APPDATA%\REKG\party-tunnel.json
  try {
    const cfgPaths = [
      path.join(__dirname, 'party-tunnel.json'),
      path.join(__dirname, 'tools', 'party-tunnel.json'),
    ];
    if (process.env.APPDATA) cfgPaths.push(path.join(process.env.APPDATA, 'REKG', 'party-tunnel.json'));
    for (const cfgPath of cfgPaths) {
      try {
        if (!fs.existsSync(cfgPath)) continue;
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        if (cfg && typeof cfg.exePath === 'string' && cfg.exePath.trim()) candidates.push(cfg.exePath.trim());
      } catch { /* 配置损坏忽略 */ }
    }
  } catch { /* ignore */ }
  // 安装版:electron-builder 的 extraResources 把 tools/cloudflared 放到 resources/cloudflared
  try {
    if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'cloudflared', names[0]));
  } catch { /* ignore */ }
  try {
    candidates.push(path.join(path.dirname(process.execPath), 'resources', 'cloudflared', names[0]));
  } catch { /* ignore */ }
  try {
    candidates.push(path.join(__dirname, '..', 'cloudflared', names[0]));
  } catch { /* ignore */ }
  candidates.push(path.join(__dirname, names[0]));
  candidates.push(path.join(__dirname, 'tools', 'cloudflared', names[0]));
  candidates.push(path.join(__dirname, 'tools', names[0]));
  if (process.platform === 'win32') {
    candidates.push('C:\\Program Files\\cloudflared\\cloudflared.exe');
    candidates.push('C:\\Program Files (x86)\\cloudflared\\cloudflared.exe');
    try {
      const local = process.env.LOCALAPPDATA;
      if (local) {
        candidates.push(path.join(local, 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe'));
        candidates.push(path.join(local, 'cloudflared', 'cloudflared.exe'));
      }
    } catch { /* ignore */ }
  }
  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch { /* ignore */ }
  }
  try {
    const dirs = String(process.env.PATH || process.env.Path || '').split(path.delimiter);
    for (const dir of dirs) {
      if (!dir) continue;
      for (const name of names) {
        const p = path.join(dir, name);
        try {
          if (fs.existsSync(p)) return p;
        } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
  return '';
}

function partyTunnelPayload() {
  return { ok: true, ...partyTunnelState, port: PARTY_PORT };
}

function partyTunnelStop() {
  const child = partyTunnelChild;
  partyTunnelChild = null;
  partyTunnelState = { running: false, starting: false, url: '', error: '' };
  if (child) {
    try { child.kill(); } catch { /* ignore */ }
  }
  return partyTunnelPayload();
}

async function partyTunnelStart() {
  if (!partySvc || !partySvc.status().running) {
    return { ...partyTunnelPayload(), ok: false, error: '请先开启联机听歌服务' };
  }
  if (partyTunnelChild) return { ...partyTunnelPayload(), ok: !!partyTunnelState.running || partyTunnelState.starting };
  const exe = findCloudflared();
  if (!exe) {
    return {
      ok: false,
      running: false,
      starting: false,
      url: '',
      error: '未找到 cloudflared：请先安装 Cloudflare Tunnel 客户端（Windows 可 winget install --id Cloudflare.cloudflared），或设置环境变量 REKG_CLOUDFLARED 指向 cloudflared.exe',
      port: PARTY_PORT,
    };
  }
  partyTunnelState = { running: false, starting: true, url: '', error: '' };
  let child;
  try {
    child = spawn(exe, ['tunnel', '--url', `http://127.0.0.1:${PARTY_PORT}`], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    partyTunnelState = { running: false, starting: false, url: '', error: `无法启动 cloudflared：${String((e && e.message) || e)}` };
    return { ...partyTunnelPayload(), ok: false };
  }
  partyTunnelChild = child;
  return new Promise((resolve) => {
    let settled = false;
    let out = '';
    let timer = null;
    const settle = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(partyTunnelPayload());
    };
    const scan = (buf) => {
      out = (out + buf.toString('utf8')).slice(-12000);
      const m = out.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
      if (m && partyTunnelChild === child && !partyTunnelState.running) {
        partyTunnelState = { running: true, starting: false, url: m[0].toLowerCase(), error: '' };
        settle();
      }
    };
    try {
      child.stdout.on('data', scan);
      child.stderr.on('data', scan);
    } catch { /* ignore */ }
    child.on('error', (e) => {
      if (partyTunnelChild === child) {
        partyTunnelChild = null;
        partyTunnelState = { running: false, starting: false, url: '', error: `cloudflared 启动失败：${String((e && e.message) || e)}` };
      }
      settle();
    });
    child.on('exit', (code) => {
      if (partyTunnelChild === child) {
        partyTunnelChild = null;
        partyTunnelState = { running: false, starting: false, url: '', error: code ? `cloudflared 已退出（code ${code}）` : 'cloudflared 已退出' };
      }
      settle();
    });
    timer = setTimeout(() => {
      if (partyTunnelState.running) return settle();
      partyTunnelState = { running: false, starting: false, url: '', error: '等待 cloudflared 分配公网地址超时（检查网络或 Cloudflare 是否可达）' };
      try { partyTunnelChild && partyTunnelChild.kill(); } catch { /* ignore */ }
      settle();
    }, 30000);
  });
}

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return sendJson(res, 400, { ok: false, error: 'bad request' });
  }

  // AI 歌词翻译密钥(读写本机密钥文件):GET 只回掩码,POST 保存/清除/落盘
  if (url.pathname === '/api/llm-key') {
    if (req.method === 'GET' || req.method === 'HEAD') return sendJson(res, 200, { ok: true, ...keyInfo() });
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
    return handleKeyApi(req, res);
  }

  // AI 歌词翻译(POST,唯一允许的非 GET 路由):key 只留在本进程,页面永远拿不到
  if (url.pathname === '/api/translate') {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
    return proxyTranslate(req, res);
  }

  // QQ 音乐扫码登录(POST):QQMusicApi 没有登录接口,由本服务自建。
  // ⚠️ 必须放在「只允许 GET」的守卫之前 —— 否则 POST 会先被那条 405 挡掉。
  if (url.pathname.startsWith('/api/qq-login/')) {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
    const act = url.pathname.slice('/api/qq-login/'.length);
    if (act === 'qr') return qqQrCreate(res);
    if (act === 'check') return qqQrCheck('', res);
    if (act === 'logout') {
      qqCookie = '';
      saveQqCookie();
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 404, { ok: false, error: '未知的 QQ 登录接口' });
  }

  // Wallpaper Engine 网页壁纸:文件路由的 CORS 预检(不透明源 iframe 里的 fetch/XHR)+ Web Storage 写入口。
  // ⚠️ 必须放在「只允许 GET/HEAD」的守卫之前,POST __we-storage 才不会先被 405 挡掉。
  if (url.pathname.startsWith('/api/we/files/')) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS, POST',
        'Access-Control-Allow-Headers': 'range, content-type',
        'Access-Control-Max-Age': '600',
        'Cache-Control': 'no-store',
      });
      return res.end();
    }
    if (req.method === 'POST') return weWebStorageWrite(req, res, url);
  }

  // 联机听歌:独立房间服务启停(默认关闭;不开启时不监听 3006)。必须放在只允许 GET/HEAD 的守卫之前
  if (url.pathname === '/api/party/status') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
    return sendJson(res, 200, partyStatusPayload());
  }
  if (url.pathname === '/api/party/start' || url.pathname === '/api/party/stop') {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
    readJsonBody(req, 4096).then(async (body) => {
      try {
        const out = url.pathname === '/api/party/start'
          ? await partyStart(body && body.mode === 'lan' ? 'lan' : 'local')
          : await partyStop();
        sendJson(res, 200, out);
      } catch (e) {
        sendJson(res, 200, { ok: false, error: String((e && e.message) || e) });
      }
    }).catch(() => sendJson(res, 200, { ok: false, error: 'bad request' }));
    return;
  }
  if (url.pathname === '/api/party/tunnel/status') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
    return sendJson(res, 200, partyTunnelPayload());
  }
  if (url.pathname === '/api/party/tunnel/start' || url.pathname === '/api/party/tunnel/stop') {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
    (async () => {
      try {
        const out = url.pathname.endsWith('/start') ? await partyTunnelStart() : partyTunnelStop();
        sendJson(res, 200, out);
      } catch (e) {
        sendJson(res, 200, { ok: false, running: false, starting: false, url: '', error: String((e && e.message) || e), port: PARTY_PORT });
      }
    })();
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendJson(res, 405, { ok: false, error: 'method not allowed' });
  }

  if (url.pathname === '/api/url') return resolveUrl(res, url.searchParams);
  if (url.pathname === '/api/playlist') return proxyPlaylist(res, url.searchParams);
  // 网易云分享短链(163cn.tv)→ 只是跟一次跳转取歌单 id,不抓正文
  if (url.pathname === '/api/netease-share') return resolveNeteaseShare(url.searchParams.get('url'), res);
  // 网易云数据源:统一经本服务转发(2026-11 双平台接入)
  if (url.pathname.startsWith('/api/netease/')) return proxyNetease(url.pathname, url.searchParams, res);
  if (url.pathname === '/api/qq-status') {
    const rec = qqCookieForUpstream();
    return sendJson(res, 200, { ok: true, loggedIn: !!(rec.uin && rec.qqmusic_key), uin: rec.uin });
  }
  // QQ 音乐数据源:统一经本服务转发(2026-12 三平台接入)
  if (url.pathname.startsWith('/api/qq/')) return proxyQq(url.pathname, url.searchParams, res);
  // 检查更新(设置页):只回版本信息,下载入口交给前端打开 Release 页
  if (url.pathname === '/api/update-check') return checkUpdate(res, url.searchParams.get('refresh') === '1');
  // Wallpaper Engine 场景壁纸(2026-11 接入):清单 / 资源(带 Range)/ 预览图
  if (url.pathname === '/api/we/inventory') return weInventory(res, url.searchParams.get('refresh') === '1');
  if (url.pathname.startsWith('/api/we/files/')) return weFiles(req, res, url);
  if (url.pathname.startsWith('/api/we/preview/')) return wePreview(req, res, url);

  let p;
  try {
    p = decodeURIComponent(url.pathname);
  } catch {
    return sendJson(res, 400, { ok: false, error: 'bad request' });
  }
  serveStatic(res, p);
});

// 进程退出时收掉 cloudflared 子进程(避免孤儿隧道占用/残留公网地址)
const cleanupPartyTunnel = () => {
  try { if (partyTunnelChild) partyTunnelChild.kill(); } catch { /* ignore */ }
};
process.on('exit', cleanupPartyTunnel);
process.on('SIGINT', () => { cleanupPartyTunnel(); process.exit(0); });
process.on('SIGTERM', () => { cleanupPartyTunnel(); process.exit(0); });

// 安全:只监听回环地址,不暴露局域网(SECURITY_RULES 规则4)
server.listen(PORT, '127.0.0.1', () => {
  console.log(`RE:KG 服务已启动: http://localhost:${PORT}`);
});

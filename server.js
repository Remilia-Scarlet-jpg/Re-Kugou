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
const weDiscovery = require('./electron/we-discovery.js');

const PORT = Number(process.env.PORT || process.argv[2] || 3001);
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
function sendFileRange(req, res, filePath) {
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
  const dir = weDiscovery.pathFromToken(rest.slice(0, slash));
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
  sendFileRange(req, res, abs);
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

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendJson(res, 405, { ok: false, error: 'method not allowed' });
  }

  if (url.pathname === '/api/url') return resolveUrl(res, url.searchParams);
  if (url.pathname === '/api/playlist') return proxyPlaylist(res, url.searchParams);
  // 网易云分享短链(163cn.tv)→ 只是跟一次跳转取歌单 id,不抓正文
  if (url.pathname === '/api/netease-share') return resolveNeteaseShare(url.searchParams.get('url'), res);
  // 网易云数据源:统一经本服务转发(2026-11 双平台接入)
  if (url.pathname.startsWith('/api/netease/')) return proxyNetease(url.pathname, url.searchParams, res);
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

// 安全:只监听回环地址,不暴露局域网(SECURITY_RULES 规则4)
server.listen(PORT, '127.0.0.1', () => {
  console.log(`RE:KG 服务已启动: http://localhost:${PORT}`);
});

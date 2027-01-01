/**
 * 全流程功能测试:通过 Chrome DevTools Protocol 驱动无头浏览器,零依赖(Node ≥22 自带 WebSocket)。
 *
 * 前置:app_win.exe(:3000)与 server.js(:3001)已运行。
 * 用法:node scripts/cdp_test.js [搜索关键词] [目标专辑名] [专辑行号]
 *
 * 覆盖:推荐页渲染 → 点歌播放(URL 解析 + Web Audio 管线)→ 空格暂停/恢复 →
 *      专辑搜索→专辑歌曲→歌词高亮+seek → 榜单两级 → 歌单两级可播(仅前 10 首)→
 *      我的歌单粘贴链接添加/持久化/移除 → 刷新后队列恢复 → 登录入口(抽屉用户大标题)S10 →
 *      音乐壁纸布局 S11 → 视觉 DIY 控制台 S12a/b → 电影运镜 S12d →
 *      壁纸模式 S12e → 桌面歌词小窗 S12c/f →
 *      视频壁纸大文件 S14(1000MB 上限判定/配额预检)→
 *      登录态持久化 S15(持久 cookie 重写)→ 歌单输入兜底 S16(按名称搜索添加)→
 *      歌曲搜索 S17(类型切换 + type=lyric 通道 + 点卡片即播)→
 *      分享歌单封面补全 S18(/images 通道 + 歌词抽屉封面)→
 *      新式概念版分享链接 S19(activity.kugou.com 壳 → H5 签名接口全量曲目)→
 *      音量数字 S20 / 本地音频播放 S21(合成 WAV + 刷新回放)/ ID3 解析 S21b /
 *      本地歌单 S22(建单·点播·移除 GC)→ 桌词三修复 S23(墙钟同步·字号连点·滑杆守卫·尺寸钳制)→
 *      安全断言 S24(CORS 白名单·禁用路由 404·SSRF 拦截·安全头·Cookie 属性·CSP meta)→
 *      旧登录态迁移 S25(legacy cookie → localStorage + /auth/logout)→
 *      播放模式 S26(btn-mode 三态·vmp.playmode.v1 持久化·ended 切歌行为)→
 *      本地歌单增强 S27(在线歌加入歌单·弹层选择·自定义封面)→
 *      生命周期内存优化 S28(hidden 壁纸视频解码休眠·rAF 挂起·Web Audio 挂起·恢复)→
 *      界面调整 S29(上/下一首 SVG 图标·模式钮同灰·抽屉避让播放条·桌词无背景·粒子开关)→
 *      面板收缩+歌名裁切 S30(分组点击折叠·vmp.fxcollapsed.v1·跑马灯不越「词」按钮)→
 *      弱网点歌切屏 S54(加载中切走回来自动播)→
 *      自己歌单加歌 S55(必须登录·只写自己创建的歌单·不跨平台·hash/id 本地校验)→
 *      全程无未捕获异常。每步失败互不阻断。
 */
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 默认打安装版/开发版的 3001;VMP_APP_URL 可指向另一个端口的开发服务
// (例如 PORT=3101 node server.js 起的第二份 web/,用于改前端后不重启安装版直接回归)
const APP_URL = process.env.VMP_APP_URL || 'http://localhost:3001';
const APP_HOST = APP_URL.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
const DEBUG_PORT = 9229;
const CHROME = process.env.CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
// VMP_CDP_USE_EXISTING=1:不自启 Chrome,attach 已运行的调试目标(Electron 安装版/开发版
// 以 --remote-debugging-port=9229 启动时使用;/json/new 在 Electron 下不可靠,直接 attach 现有 target)
const USE_EXISTING = process.env.VMP_CDP_USE_EXISTING === '1';

// 专辑流参数(酷狗版权导致不同专辑可播性差异大,可通过 argv 覆盖)
const [, , KW = '山风山风等等我', ALBUM = '山风山风等等我', ALBUM_ROW = '0'] = process.argv;

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- CDP 客户端 ----------
class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.consoleErrors = [];
    this.exceptions = [];
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const e = msg.params.exceptionDetails;
        this.exceptions.push(e.exception?.description || e.text || 'unknown exception');
      }
      if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
        this.consoleErrors.push(`${msg.params.entry.text} [${msg.params.entry.url || ''}]`);
      }
    };
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

function httpReq(method, url) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch { reject(new Error('bad json from ' + url)); }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

// 直连 HTTP 请求:返回原始 {status,headers,body}(headers 键为小写)。
// S24 安全段用:断言 CORS/安全头/Set-Cookie 属性,httpReq 只回 JSON 拿不到头
function httpRaw(method, url, headers = {}, payload = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      let data = '';
      res.on('data', (d) => (data += d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function waitDebugPort() {
  for (let i = 0; i < 50; i++) {
    try {
      await httpReq('GET', `http://127.0.0.1:${DEBUG_PORT}/json/version`);
      return;
    } catch { await sleep(200); }
  }
  throw new Error('Chrome debug port never came up');
}

async function newTarget() {
  if (USE_EXISTING) {
    // 首启竞态:CDP 端口先于主窗 target 出现(安装版实测),带 5s 重试
    for (let i = 0; i < 10; i++) {
      const list = await httpReq('GET', `http://127.0.0.1:${DEBUG_PORT}/json/list`);
      const arr = Array.isArray(list) ? list : [];
      const t = arr.find((x) => x.type === 'page' && (x.url || '').includes(APP_HOST))
        || arr.find((x) => x.type === 'page');
      if (t) return t;
      await sleep(500);
    }
    throw new Error('未找到 Electron 主窗 target(需先以 --remote-debugging-port 启动应用)');
  }
  try {
    return await httpReq('PUT', `http://127.0.0.1:${DEBUG_PORT}/json/new?about:blank`);
  } catch {
    return await httpReq('GET', `http://127.0.0.1:${DEBUG_PORT}/json/new?about:blank`);
  }
}

// ---------- 主流程 ----------
(async () => {
  const userDataDir = USE_EXISTING ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'vmp-cdp-'));
  const chrome = USE_EXISTING ? null : spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--mute-audio',
    '--autoplay-policy=no-user-gesture-required', '--disable-popup-blocking',
    // Chrome/Edge 111+ 会校验 DevTools WebSocket 的 Origin,不放开时 Node 侧握手被拒(ws connect failed)
    '--remote-allow-origins=*',
    '--window-size=1600,900',
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], { stdio: 'ignore' });

  let ws;
  try {
    await waitDebugPort();
    const target = await newTarget();
    // 握手在部分沙箱/杀软环境下会间歇失败(连接被重置后浏览器侧 target 仍在),
    // 用同一 target 重试而不是直接判定整轮失败;每次失败都换一条新连接。
    const connectWs = async (url, tries = 6) => {
      let lastErr = null;
      for (let i = 0; i < tries; i++) {
        const sock = new WebSocket(url);
        const ok = await new Promise((res) => {
          let settled = false;
          const done = (v) => { if (!settled) { settled = true; res(v); } };
          sock.onopen = () => done(true);
          sock.onerror = () => done(false);
          sock.onclose = () => done(false);
          setTimeout(() => done(false), 5000);
        });
        if (ok) return sock;
        lastErr = new Error(`ws connect failed (attempt ${i + 1}/${tries})`);
        try { sock.close(); } catch {}
        await sleep(600);
      }
      throw lastErr || new Error('ws connect failed');
    };
    ws = await connectWs(target.webSocketDebuggerUrl);
    const cdp = new CDP(ws);
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Page.enable');

    const ev = async (expr) => {
      const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) {
        const d = r.exceptionDetails;
        throw new Error('页面异常: ' + ((d.exception?.description || d.text || 'unknown').slice(0, 200)) + ' @ ' + expr.slice(0, 80));
      }
      return r.result?.value;
    };
    const poll = async (expr, timeout = 20000, interval = 500) => {
      const t0 = Date.now();
      while (Date.now() - t0 < timeout) {
        try { if (await ev(expr)) return true; } catch { return false; }
        await sleep(interval);
      }
      return false;
    };
    // 环境噪声判定(S9 审计豁免):酷狗 CDN CORS(无 ACAO,自动顺延下一候选是设计行为)、
    // trackercdn 超时 504、酷狗搜索/列表上游 502/504(内容断言由各 S 段把关,此处只免日志)
    const isEnvNoise = (e) =>
      (e.includes('kugou.com') && (e.includes('CORS policy') || e.includes('net::ERR_FAILED')))
      // 酷狗图片 CDN(imge.kugou.com)偶发 502:封面加载失败由 bindCoverFallback 兜底成占位图,
      // 不影响功能;内容断言由各 S 段把关,审计只免这条噪声
      || (e.includes('imge.kugou.com') && e.includes('502'))
      || (e.includes('/api/url') && e.includes('504'))
      || ((e.includes('502') || e.includes('504')) && e.includes('localhost:3000'))
      // 场景壁纸引擎在 pkg 路径下仍会探测松散工程入口 scene.json(引擎设计行为,功能不受影响)
      || (e.includes('/api/we/files/') && e.includes('scene.json') && e.includes('404'));
    // 在页面内通过 /api/url 逐个探测 data-hash,返回第一个可播元素的下标;探不到返回 -1
    const playableIdxExpr = (sel, limit) => `(async()=>{
      const els=[...document.querySelectorAll('${sel}')].slice(0,${limit});
      for(let i=0;i<els.length;i++){
        const h=els[i].dataset.hash; if(!h) continue;
        try{ const r=await fetch('/api/url?hash='+encodeURIComponent(h)); const d=await r.json();
          if(d.ok && d.urls && d.urls.length) return i; }catch{}
      }
      return -1;
    })()`;

    // 音乐壁纸布局:导航/搜索在右侧抽屉内,先开抽屉再操作(已开则直接返回)
    const openDrawer = async () => {
      await ev("(()=>{const d=document.getElementById('right-drawer'); if(d.classList.contains('open')) return true; document.querySelector('.drawer-tab').click(); return document.getElementById('right-drawer').classList.contains('open');})()");
      await sleep(400); // 等 0.28s 滑入过渡完成
    };

    // 搜索区默认收起(2026-11-25 改版):操作输入框/类型胶囊前先展开。
    // 已在展开态则直接返回,不影响连续调用。
    const openSearch = async () => {
      const isOpen = await ev("document.getElementById('drawer-search')?.dataset.open === '1'");
      if (!isOpen) {
        await ev("document.getElementById('search-toggle').click()");
        await sleep(120);
      }
    };
    // 选搜索类型并确保搜索区展开(替代旧的 .st-btn 直接点击)
    const pickSearchType = async (type) => {
      await openSearch();
      await ev(`document.querySelector('.st-btn[data-type=${type}]').click()`);
      await sleep(80);
    };

    // 找已打开的页面目标(桌面歌词小窗等),返回 target 或 null;
    // 带重试:Electron 下新 BrowserWindow 的 target 上 /json/list 有竞态(重开小窗时偶发)
    const attachTarget = async (urlPart, timeout = 10000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < timeout) {
        const list = await httpReq('GET', `http://127.0.0.1:${DEBUG_PORT}/json/list`);
        const arr = Array.isArray(list) ? list : [];
        const t = arr.find((x) => x.type === 'page' && (x.url || '').includes(urlPart));
        if (t) return t;
        await sleep(500);
      }
      return null;
    };

    const step = async (name, fn) => {
      try { await fn(); } catch (err) { check(name + '(驱动异常)', false, err.message); }
    };

    await cdp.send('Page.navigate', { url: APP_URL });
    await sleep(2500);

    // S1 推荐页渲染
    await step('S1', async () => {
      const cards = await ev("document.querySelectorAll('.card').length");
      const unknown = await ev("[...document.querySelectorAll('.card-sub')].filter(e=>e.textContent==='未知歌手').length");
      const name1 = await ev("document.querySelector('.card-name')?.textContent || ''");
      check('S1 推荐页:卡片 ≥20', cards >= 20, `${cards} 张`);
      check('S1 推荐页:歌手名已归一化(无「未知歌手」)', unknown === 0, `未知 ${unknown} 张,首张「${name1}」`);
      // 热搜功能已移除:抽屉内不得再有 #hot-chips 容器或热搜词条
      const hot = await ev("document.querySelectorAll('#hot-chips, .hot-chips, .hot-label').length");
      check('S1 热搜已移除:抽屉无热搜容器/词条', hot === 0, `${hot} 个残留`);
    });

    // S2 点歌播放:URL 解析 → audio 播放 → Web Audio 管线构建
    await step('S2', async () => {
      const pick = await ev(playableIdxExpr('.card', 12));
      await ev(`document.querySelectorAll('.card')[${pick >= 0 ? pick : 0}].click()`);
      const started = await poll(
        "(()=>{const a=document.getElementById('audio');return a.src.startsWith('http') && !a.paused;})()", 25000);
      const src = await ev("document.getElementById('audio').src");
      // 播放条同步要等 loadedmetadata + playing 事件(trackercdn 节点慢时二者晚到,
      // src 已设但时长仍是 --:--、按钮仍是 ▶)→ 用 poll 替代瞬时读,防上游抖动误报
      const sync = await poll(
        "(()=>{const a=document.getElementById('audio');return !a.paused && document.getElementById('np-name').textContent!=='未在播放' && document.getElementById('time-dur').textContent!=='--:--' && document.getElementById('btn-play').textContent==='⏸';})()", 15000);
      const np = await ev("document.getElementById('np-name').textContent");
      const dur = await ev("document.getElementById('time-dur').textContent");
      const btn = await ev("document.getElementById('btn-play').textContent");
      const analyser = await ev("(async()=>{const {player}=await import('/js/player.js');return !!player.getAnalyser();})()");
      const t1 = await ev("document.getElementById('audio').currentTime");
      await sleep(1600);
      const t2 = await ev("document.getElementById('audio').currentTime");
      check('S2 播放:点击卡片后开始出声', started, `src=${(src || '').slice(0, 60)}`);
      check('S2 播放:播放条同步(np-name/时长/按钮)', sync === true, `「${np}」 ${dur} ${btn}`);
      check('S2 播放:Web Audio 分析管线已构建', analyser === true);
      check('S2 播放:进度前进', t2 > t1, `${t1.toFixed(2)}s → ${t2.toFixed(2)}s`);
    });

    // S3 空格暂停/恢复(快捷键)
    await step('S3', async () => {
      const pressSpace = async () => {
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
        await sleep(400);
      };
      await pressSpace();
      check('S3 快捷键:空格暂停', await ev("document.getElementById('audio').paused") === true);
      await pressSpace();
      check('S3 快捷键:空格恢复', await ev("!document.getElementById('audio').paused") === true);
    });

    // S4 专辑流:搜索关键词 → 目标专辑 → 指定行 → 歌词抽屉高亮 + seek
    await step('S4', async () => {
      await openDrawer();
      await ev("document.querySelector('.nav-item[data-view=album]').click()");
      await pickSearchType('album'); // 2026-11-25:默认类型改为「歌曲」,专辑流必须显式切换
      await ev(`document.getElementById('search-input').value = ${JSON.stringify(KW)}`);
      await ev("document.getElementById('search-btn').click()");
      const albumOk = await poll("document.querySelectorAll('.card').length > 0");
      const firstAlbum = await ev("document.querySelector('.card-name')?.textContent || ''");
      check('S4 专辑:搜索出专辑卡片', albumOk, `首张「${firstAlbum}」`);

      await ev(`[...document.querySelectorAll('.card')].find(c=>c.querySelector('.card-name').textContent===${JSON.stringify(ALBUM)})?.click()`);
      const rows = await poll("document.querySelectorAll('.song-row').length > 0");
      const rowNames = await ev("[...document.querySelectorAll('.row-name')].slice(0,4).map(e=>e.textContent).join('/')");
      const rowCount = await ev("document.querySelectorAll('.song-row').length");
      check(`S4 专辑:${ALBUM} 歌曲列表`, rows && rowCount >= 1, `前四首:${rowNames}`);

      // 专辑里常有个别曲目下架(实测首曲 CE256D96… 已无音源)→ 先探测第一个可播行再点,
      // 否则断言会把「上游下架」误报成「播放坏了」
      const row = Number(ALBUM_ROW);
      const rowPick = await ev(playableIdxExpr('.song-row', 12));
      const idx = rowPick >= 0 ? rowPick : row;
      check('S4 专辑:存在可播行', rowPick >= 0, rowPick >= 0 ? `第 ${rowPick + 1} 行` : '全部无源(上游下架)');
      await ev(`document.querySelectorAll('.song-row')[${idx}].click()`);
      const rowPlaying = await poll(
        // 行标题里带来源角标(「歌名酷狗」),与播放条的纯歌名比较前必须去掉角标后缀
        `(()=>{const a=document.getElementById('audio');const np=document.getElementById('np-name').textContent;
          const r=[...document.querySelectorAll('.song-row')][${idx}];
          const rn=(r?.querySelector('.row-name')?.textContent||'').replace(/(酷狗|网易云)$/,'');
          return a.src && !a.paused && r && rn===np;})()`, 25000);
      check(`S4 专辑:第 ${idx + 1} 首开始播放且播放条同步`, rowPlaying);
      check('S4 专辑:当前行均衡条动画', await poll("!!document.querySelector('.song-row.playing .eq')"));

      // 歌词
      await ev("document.getElementById('lyric-toggle').click()");
      const lyricOk = await poll("document.querySelectorAll('.lyric-line').length > 0", 15000);
      const lineCount = await ev("document.querySelectorAll('.lyric-line').length");
      check('S4 歌词:抽屉出歌词行', lyricOk, `${lineCount} 行`);

      if (lyricOk) {
        const target = await ev("(()=>{const l=[...document.querySelectorAll('.lyric-line')];return l.length>1 ? Number(l[1].dataset.t)+0.3 : 0;})()");
        await ev(`(async()=>{const {player}=await import('/js/player.js');player.seek(${target});return true;})()`);
        const activeOk = await poll(
          `(()=>{const act=document.querySelector('.lyric-line.active');return act && Number(act.dataset.t) <= ${target};})()`, 8000);
        check('S4 歌词:seek 后高亮跟随', activeOk, `seek→${target}s`);
      }
      await ev("document.getElementById('lyric-close').click()");
    });

    // S5 榜单两级
    await step('S5', async () => {
      await openDrawer();
      await ev("document.querySelector('.nav-item[data-view=rank]').click()");
      const rankOk = await poll("document.querySelectorAll('.card').length > 0");
      const rankName = await ev("document.querySelector('.card-name')?.textContent || ''");
      check('S5 榜单:榜单列表渲染', rankOk, `首榜「${rankName}」`);
      await ev("document.querySelector('.card').click()");
      const rankRows = await poll("document.querySelectorAll('.song-row').length > 0");
      const rankRowCount = await ev("document.querySelectorAll('.song-row').length");
      check('S5 榜单:榜单歌曲列表 ≥10', rankRows && rankRowCount >= 10, `${rankRowCount} 首`);
      // 榜单热门曲版权锁定多,探测第一个可播行再点击
      const pick = await ev(playableIdxExpr('.song-row', 30));
      check('S5 榜单:存在可播行', pick >= 0, pick >= 0 ? `第 ${pick + 1} 行` : '全部无源');
      if (pick >= 0) {
        await ev(`document.querySelectorAll('.song-row')[${pick}].click()`);
        check('S5 榜单:榜单歌曲可播放', await poll("!document.getElementById('audio').paused", 25000));
      }
    });

    // S6 歌单:搜索 → 卡片 → 曲目列表(接口仅前 10 首)→ 可播行播放 → 返回列表
    await step('S6', async () => {
      await openDrawer();
      await pickSearchType('playlist');
      await ev("document.getElementById('search-input').value = '轻音乐'");
      await ev("document.getElementById('search-btn').click()");
      const pOk = await poll("document.querySelectorAll('.card').length > 0");
      const pCount = await ev("document.querySelectorAll('.card').length");
      check('S6 歌单:搜索出歌单卡片', pOk, `${pCount} 个`);
      if (!pOk) return;
      // 逐个尝试卡片(私有歌单会出错误提示),直到打开曲目列表
      let rowCount = 0;
      for (let i = 0; i < Math.min(pCount, 6) && rowCount === 0; i++) {
        if (await ev("document.querySelectorAll('.card').length") <= i) break; // 卡片列表未恢复则不再点
        await ev(`document.querySelectorAll('.card')[${i}].click()`);
        // 等待曲目列表或错误空态(注意排除加载态:loadingBox 也带 state-box 类但含 spinner)
        await poll(
          "document.querySelectorAll('.song-row').length > 0 || [...document.querySelectorAll('.state-box')].some(b=>!b.querySelector('.spinner'))",
          8000);
        rowCount = await ev("document.querySelectorAll('.song-row').length");
        if (rowCount === 0) {
          await ev("document.querySelector('.back-btn')?.click()"); // 错误提示 → 返回卡片列表
          const cardsBack = await poll("document.querySelectorAll('.card').length > 0", 8000);
          if (!cardsBack) break;
        }
      }
      check('S6 歌单:点击卡片出曲目列表', rowCount > 0, `${rowCount} 行`);
      check('S6 歌单:接口仅提供前 10 首(≤10)', rowCount > 0 && rowCount <= 10);
      if (rowCount > 0) {
        const pick = await ev(playableIdxExpr('.song-row', 10));
        check('S6 歌单:存在可播行', pick >= 0, pick >= 0 ? `第 ${pick + 1} 行` : '全部无源');
        if (pick >= 0) {
          await ev(`document.querySelectorAll('.song-row')[${pick}].click()`);
          check('S6 歌单:歌单歌曲可播放', await poll("!document.getElementById('audio').paused", 25000));
        }
        await ev("document.querySelector('.back-btn').click()");
        check('S6 歌单:返回歌单列表', await poll("document.querySelectorAll('.card').length > 0"));
      }
    });

    // S7 刷新后队列恢复(不自动播放)
    await step('S7', async () => {
      await cdp.send('Page.reload');
      await sleep(2500);
      const np = await ev("document.getElementById('np-name').textContent");
      const btn = await ev("document.getElementById('btn-play').textContent");
      // 恢复路径可能有短暂 ⏸ 瞬态,轮询最终不自动播放的稳态
      const restored = await poll("document.getElementById('np-name').textContent !== '未在播放' && document.getElementById('btn-play').textContent === '▶'", 10000);
      check('S7 持久化:刷新后队列恢复', restored, `当前「${np}」按钮 ${btn}`);
    });

    // S8 我的歌单:粘贴歌单链接添加 → 出卡片 → 点开出曲目列表 → 可播 → 返回/移除
    await step('S8', async () => {
      await openDrawer();
      await ev("document.querySelector('.nav-item[data-view=my]').click()");
      const hasInput = await poll("!!document.getElementById('my-input')", 8000);
      check('S8 我的歌单:添加输入框存在', hasInput);
      if (!hasInput) return;
      await ev("localStorage.removeItem('vmp.myplaylists.v1')"); // 清空旧数据保证可重复
      await ev("document.getElementById('my-input').value = 'https://m.kugou.com/plist/list/4172964'");
      await ev("document.getElementById('my-add-btn').click()");
      const cardOk = await poll("document.querySelectorAll('#main .card').length > 0", 15000);
      const cardName = await ev("document.querySelector('#main .card .card-name')?.textContent || ''");
      check('S8 我的歌单:粘贴链接添加成功', cardOk, `「${cardName}」`);
      if (!cardOk) return;
      // store.js 防抖写盘(约 300ms),读前轮询等落盘
      const savedOk = await poll("JSON.parse(localStorage.getItem('vmp.myplaylists.v1') || '[]').length === 1", 4000);
      const saved = await ev("JSON.parse(localStorage.getItem('vmp.myplaylists.v1') || '[]').length");
      check('S8 我的歌单:已持久化到本地', savedOk, `${saved} 条`);
      await ev("document.querySelector('#main .card').click()");
      const rows = await poll("document.querySelectorAll('.song-row').length > 0", 10000);
      const rowCount = await ev("document.querySelectorAll('.song-row').length");
      check('S8 我的歌单:歌单曲目列表', rows, `${rowCount} 行`);
      if (rows) {
        const pick = await ev(playableIdxExpr('.song-row', 10));
        check('S8 我的歌单:存在可播行', pick >= 0, pick >= 0 ? `第 ${pick + 1} 行` : '全部无源');
        if (pick >= 0) {
          await ev(`document.querySelectorAll('.song-row')[${pick}].click()`);
          check('S8 我的歌单:歌单歌曲可播放', await poll("!document.getElementById('audio').paused", 25000));
        }
        await ev("document.querySelector('.back-btn').click()");
        check('S8 我的歌单:返回我的歌单', await poll("document.querySelectorAll('#main .card').length > 0"));
        await ev("document.querySelector('.card-remove').click()");
        check('S8 我的歌单:移除歌单', await poll("document.querySelectorAll('#main .card').length === 0", 5000));
      }
    });

    // S8b 我的歌单:真实 t1 短链(酷狗 App 分享)→ 分享页完整曲目列表(>10 首)→ 重命名 → 移除
    await step('S8b', async () => {
      await openDrawer();
      await ev("localStorage.removeItem('vmp.myplaylists.v1')"); // 清空旧数据再进视图,与 S8 残留解耦
      await ev("document.querySelector('.nav-item[data-view=my]').click()");
      await poll("!!document.getElementById('my-input')", 8000);
      await ev("document.getElementById('my-input').value = 'https://t1.kugou.com/3siURc0G4V2'");
      await ev("document.getElementById('my-add-btn').click()");
      const cardOk = await poll("document.querySelectorAll('#main .card').length > 0", 25000);
      const cardName = await ev("document.querySelector('#main .card .card-name')?.textContent || ''");
      check('S8b 短链:分享链接添加成功', cardOk, `「${cardName}」`);
      if (!cardOk) return;
      const saved = await ev("JSON.parse(localStorage.getItem('vmp.myplaylists.v1') || '[]')");
      check(
        'S8b 短链:以链接为持久化键',
        saved.length === 1 && /^https?:/.test(saved[0]?.specialid || ''),
        saved[0]?.specialid ? saved[0].specialid.slice(0, 40) + '…' : '无'
      );
      const sub = await ev("document.querySelector('#main .card .card-sub')?.textContent || ''");
      check('S8b 短链:卡片标注分享链接+首数', sub.includes('分享链接') && sub.includes('100'), sub);
      await ev("document.querySelector('#main .card').click()");
      const rows = await poll("document.querySelectorAll('.song-row').length > 10", 15000);
      const rowCount = await ev("document.querySelectorAll('.song-row').length");
      check('S8b 短链:完整曲目列表(>10 首)', rows, `${rowCount} 首`);
      if (rows) {
        const pick = await ev(playableIdxExpr('.song-row', Math.min(rowCount, 40)));
        check('S8b 短链:存在可播行', pick >= 0, pick >= 0 ? `第 ${pick + 1} 行` : '全部无源');
        if (pick >= 0) {
          await ev(`document.querySelectorAll('.song-row')[${pick}].click()`);
          check('S8b 短链:歌曲可播放', await poll("!document.getElementById('audio').paused", 25000));
        }
        await ev("document.querySelector('.back-btn').click()");
        await poll("document.querySelectorAll('#main .card').length > 0");
        // 重命名:✏️ → 输入 → Enter → 卡片名更新且持久化
        await ev("document.querySelector('.card-rename').click()");
        const hasInput = await poll("!!document.querySelector('.card-rename-input')", 5000);
        await ev("document.querySelector('.card-rename-input').value = '重命名测试'");
        await ev("const el = document.querySelector('.card-rename-input'); el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))");
        const renamed = await poll("document.querySelector('#main .card .card-name')?.textContent === '重命名测试'", 5000);
        check('S8b 短链:卡片可重命名', hasInput && renamed);
        await ev("document.querySelector('.card-remove').click()");
        check('S8b 短链:移除分享歌单', await poll("document.querySelectorAll('#main .card').length === 0", 5000));
      }
    });

    // S18 分享歌单封面补全:导入的歌 img 为空 → 播放后凭 album_id 走 /images 补全 → 播放条 + 歌词抽屉显示
    await step('S18', async () => {
      await openDrawer();
      await ev("localStorage.removeItem('vmp.myplaylists.v1')");
      await ev("document.querySelector('.nav-item[data-view=my]').click()");
      await poll("!!document.getElementById('my-input')", 8000);
      await ev("document.getElementById('my-input').value = 'https://t1.kugou.com/3siURc0G4V2'");
      await ev("document.getElementById('my-add-btn').click()");
      const cardOk = await poll("document.querySelectorAll('#main .card').length > 0", 25000);
      check('S18 封面:分享歌单导入成功', cardOk);
      if (!cardOk) return;
      await ev("document.querySelector('#main .card').click()");
      const rows = await poll("document.querySelectorAll('.song-row').length > 10", 15000);
      check('S18 封面:曲目列表加载(>10 行)', rows);
      if (!rows) return;
      const pick = await ev(playableIdxExpr('.song-row', 40));
      check('S18 封面:存在可播行', pick >= 0, pick >= 0 ? `第 ${pick + 1} 行` : '全部无源');
      if (pick < 0) return;
      // 分享页解析的歌 img 为空(占位音符),播放后 onSongChange 触发补全
      await ev(`document.querySelectorAll('.song-row')[${pick}].click()`);
      const coverFilled = await poll(
        "(()=>{const c=document.getElementById('np-cover');return c.src.startsWith('http');})()",
        20000
      );
      check('S18 封面:播放条封面补全', coverFilled, await ev("document.getElementById('np-cover').src.slice(0, 90)"));
      await ev("document.getElementById('lyric-toggle').click()");
      const lyricCover = await poll("document.getElementById('lyric-cover').src.startsWith('http')", 8000);
      check('S18 封面:歌词抽屉封面显示', lyricCover);
      const title = await ev("document.getElementById('lyric-title').textContent || ''");
      check('S18 封面:歌词标题为歌曲名', title.length > 2 && title !== '歌词', title.slice(0, 40));
      await ev("document.getElementById('lyric-close').click()");
      await ev("document.querySelector('.back-btn').click()");
      await poll("document.querySelectorAll('#main .card').length > 0");
      await ev("document.querySelector('.card-remove').click()");
      check('S18 封面:移除分享歌单', await poll("document.querySelectorAll('#main .card').length === 0", 5000));
    });

    // S19 新式概念版分享链接(activity.kugou.com SPA 壳):t1 短链 → global_specialid → H5 签名接口全量 145 首,自带封面
    await step('S19', async () => {
      await openDrawer();
      await ev("localStorage.removeItem('vmp.myplaylists.v1')");
      await ev("document.querySelector('.nav-item[data-view=my]').click()");
      await poll("!!document.getElementById('my-input')", 8000);
      await ev("document.getElementById('my-input').value = 'https://t1.kugou.com/4q6A9d6G4V2'");
      await ev("document.getElementById('my-add-btn').click()");
      const cardOk = await poll("document.querySelectorAll('#main .card').length > 0", 30000);
      check('S19 概念版短链:分享链接添加成功', cardOk);
      if (!cardOk) return;
      const cardName = await ev("document.querySelector('#main .card .card-name')?.textContent || ''");
      // 该分享歌单的曲目数由歌单主人维护、会变(实测 145 → 432):只断言「全量」形态,
      // 不写死数字,否则上游一改就误报
      const total = Number((cardName.match(/\((\d+)首\)/) || [])[1] || 0);
      check('S19 概念版短链:全量歌曲数(超过单页 300 上限,说明已翻页)', total > 300, `${cardName} total=${total}`);
      const sub = await ev("document.querySelector('#main .card .card-sub')?.textContent || ''");
      check('S19 概念版短链:卡片标注完整列表', sub.includes(String(total)) && sub.includes('分享链接'), sub);
      await ev("document.querySelector('#main .card').click()");
      const rows = await poll("document.querySelectorAll('.song-row').length > 100", 20000);
      const rowCount = await ev("document.querySelectorAll('.song-row').length");
      check('S19 概念版短链:完整曲目列表(>100 首)', rows, `${rowCount} 首`);
      if (!rows) return;
      // 新通道每首自带封面({size} 占位经 fixImgUrl 替换),行内缩略图应为 http 真封面
      const rowCover = await ev("document.querySelector('.song-row .row-cover')?.src || ''");
      check('S19 概念版短链:曲目自带封面(无需补全)', rowCover.startsWith('http'), rowCover.slice(0, 80));
      const pick = await ev(playableIdxExpr('.song-row', 40));
      check('S19 概念版短链:存在可播行', pick >= 0, pick >= 0 ? `第 ${pick + 1} 行` : '全部无源');
      if (pick < 0) return;
      await ev(`document.querySelectorAll('.song-row')[${pick}].click()`);
      const npCover = await poll("document.getElementById('np-cover').src.startsWith('http')", 20000);
      check('S19 概念版短链:播放条封面显示', npCover);
      await ev("document.querySelector('.back-btn').click()");
      await poll("document.querySelectorAll('#main .card').length > 0");
      await ev("document.querySelector('.card-remove').click()");
      check('S19 概念版短链:移除分享歌单', await poll("document.querySelectorAll('#main .card').length === 0", 5000));
    });

    // ---------- S20-S23 音量数字 + 本地音乐 + 桌词三修复(2026-08-16) ----------
    // 合成 WAV 夹具:8kHz/8bit 单声道静音(30s=240KB,确定性字节流,原生可解码);
    // Page.reload 会清空 window 变量,各段开始处按需重建
    const mkWavFixtures = () => ev(`(()=>{
      window.__mkWav = (sec, fill) => {
        const rate = 8000, n = rate * sec;
        const b = new ArrayBuffer(44 + n), dv = new DataView(b), u8 = new Uint8Array(b);
        const ws = (o, s) => { for (let i = 0; i < s.length; i++) u8[o + i] = s.charCodeAt(i); };
        ws(0, 'RIFF'); dv.setUint32(4, 36 + n, true); ws(8, 'WAVE');
        ws(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
        dv.setUint32(24, rate, true); dv.setUint32(28, rate, true); dv.setUint16(32, 1, true); dv.setUint16(34, 8, true);
        ws(36, 'data'); dv.setUint32(40, n, true);
        for (let i = 0; i < n; i++) u8[44 + i] = fill;
        return b;
      };
      window.__wavA = new File([window.__mkWav(30, 0x80)], '测试静音A.wav', { type: 'audio/wav' });
      window.__wavB = new File([window.__mkWav(10, 0x80)], '测试静音B.wav', { type: 'audio/wav' });
      return true;
    })()`);

    // S20 音量条数字显示:滑杆 → 数字/player/audio/轨道填充全联动 + 静音 + 键盘快捷键
    await step('S20', async () => {
      // 快照 S19 留下的网络队列:S23 收尾恢复,保证其后 S11 队列断言有行可验
      // (存 localStorage 而非 window:S21 有 Page.reload,window 变量会被清空)
      await ev("(async()=>{const {player}=await import('/js/player.js'); localStorage.setItem('__queue0', JSON.stringify({ items: player.getQueue().map((s) => ({ ...s })), index: player.index })); return true;})()");
      await ev("(()=>{if(document.activeElement && document.activeElement.blur) document.activeElement.blur(); return true;})()");
      check('S20 音量:初始数字 80%', await poll("document.getElementById('volume-num').textContent === '80%'", 5000),
        await ev("document.getElementById('volume-num').textContent"));
      await ev("(()=>{const s=document.getElementById('volume'); s.value='35'; s.dispatchEvent(new Event('input',{bubbles:true})); return true;})()");
      const vol35 = await poll("document.getElementById('volume-num').textContent === '35%' && document.getElementById('volume').style.getPropertyValue('--fill') === '35%'", 5000);
      check('S20 音量:滑杆 35 联动数字+轨道填充', vol35);
      const vols = await ev("(async()=>{const {player}=await import('/js/player.js'); return {p: player.volume, a: player.audio.volume};})()");
      check('S20 音量:player/audio 均为 0.35', !!vols && Math.abs(vols.p - 0.35) < 1e-6 && Math.abs(vols.a - 0.35) < 1e-6, JSON.stringify(vols));
      await ev("document.getElementById('btn-mute').click()");
      const muted = await poll("document.getElementById('volume-num').textContent === '0%' && document.getElementById('btn-mute').textContent === '🔇'", 5000);
      check('S20 音量:静音 → 0% + 🔇', muted);
      await ev("document.getElementById('btn-mute').click()");
      check('S20 音量:解除静音恢复 35%', await poll("document.getElementById('volume-num').textContent === '35%'", 5000));
      // 快捷键 ArrowUp/Down 走 setVolume → volumechange → 数字联动(零改动)
      const pressArrow = async (k, vk) => cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code: k, windowsVirtualKeyCode: vk });
      for (let i = 0; i < 3; i++) { await pressArrow('ArrowUp', 38); await sleep(200); }
      check('S20 音量:ArrowUp×3 → 50%', await poll("document.getElementById('volume-num').textContent === '50%'", 5000),
        await ev("document.getElementById('volume-num').textContent"));
      for (let i = 0; i < 2; i++) { await pressArrow('ArrowDown', 40); await sleep(200); }
      check('S20 音量:ArrowDown×2 → 40%', await poll("document.getElementById('volume-num').textContent === '40%'", 5000));
      await ev("(async()=>{const {player}=await import('/js/player.js'); player.setVolume(0.8); return true;})()");
      check('S20 音量:恢复 80%', await poll("document.getElementById('volume-num').textContent === '80%'", 5000));
    });

    // S21 本地音频播放:合成 WAV 导入 → blob: 播放 → 时长补全 → 进度 → 刷新后 IDB 回放
    await step('S21', async () => {
      await mkWavFixtures();
      await ev("window.__APP_LOCAL_API.reset()");
      const imp = await ev("(async()=>{const {importFiles}=await import('/js/local-music.js'); const r=await importFiles([window.__wavA]); window.__s21=r.songs[0]; const s=r.songs[0]; return {id: s?.localId, name: s?.name, format: s?.format, hash: s?.hash, skipped: r.skipped.length};})()");
      check('S21 本地:导入元数据(localId/名称/格式/空 hash)', !!imp && typeof imp.id === 'string' && imp.name === '测试静音A' && imp.format === 'wav' && imp.hash === '' && imp.skipped === 0, JSON.stringify(imp));
      await ev("(async()=>{const {player}=await import('/js/player.js'); player.setQueue([window.__s21], 0); return true;})()");
      const playing = await poll("document.getElementById('audio').src.startsWith('blob:') && !document.getElementById('audio').paused && document.getElementById('np-name').textContent === '测试静音A'", 15000);
      check('S21 本地:blob: 播放 + 播放条名称', playing);
      const dur = await poll("document.getElementById('time-dur').textContent === '00:30'", 15000);
      check('S21 本地:loadedmetadata 补时长 00:30', dur, await ev("document.getElementById('time-dur').textContent"));
      const t1 = await ev("(async()=>{const {player}=await import('/js/player.js'); return player.getPosition();})()");
      await sleep(1600);
      const t2 = await ev("(async()=>{const {player}=await import('/js/player.js'); return player.getPosition();})()");
      check('S21 本地:进度前进', typeof t1 === 'number' && typeof t2 === 'number' && t2 > t1, `${t1} → ${t2}`);
      // 刷新后队列恢复(不自动播放)→ 点播放 → IDB 懒取 blob 回放成立
      await cdp.send('Page.reload');
      await sleep(2500);
      const restored = await poll("document.getElementById('np-name').textContent === '测试静音A' && document.getElementById('btn-play').textContent === '▶'", 10000);
      check('S21 本地:刷新后队列恢复', restored, await ev("document.getElementById('np-name').textContent + ' / ' + document.getElementById('btn-play').textContent"));
      await ev("document.getElementById('btn-play').click()");
      const replay = await poll("document.getElementById('audio').src.startsWith('blob:') && !document.getElementById('audio').paused", 15000);
      check('S21 本地:恢复后 IDB 回放', replay);
      await ev("(async()=>{const {player}=await import('/js/player.js'); player.clear(); return true;})()");
      await sleep(600);
      await ev("window.__APP_LOCAL_API.reset()");
    });

    // S21b ID3 解析:合成 ID3v2.3(中文+APIC)/ v1 尾部兜底 / 非 mp3 文件名回退 / IDB 封面往返
    await step('S21b', async () => {
      await ev(`(()=>{
        window.__utf16bom = (s) => { const b = [0xff, 0xfe]; for (const ch of s) { const c = ch.charCodeAt(0); b.push(c & 0xff, c >> 8); } return b; };
        window.__frame = (id, data) => new Uint8Array([...[...id].map((c) => c.charCodeAt(0)),
          (data.length >> 24) & 0xff, (data.length >> 16) & 0xff, (data.length >> 8) & 0xff, data.length & 0xff, 0, 0, ...data]);
        window.__mkID3v23 = () => {
          const tit2 = window.__frame('TIT2', [1, ...window.__utf16bom('合成测试歌')]);
          const tpe1 = window.__frame('TPE1', [1, ...window.__utf16bom('合成歌手')]);
          const apic = window.__frame('APIC', [0, ...[...'image/jpeg'].map((c) => c.charCodeAt(0)), 0, 3, 0, 0xff, 0xd8]);
          const body = new Uint8Array([...tit2, ...tpe1, ...apic]);
          const head = [0x49, 0x44, 0x33, 3, 0, 0, (body.length >> 21) & 0x7f, (body.length >> 14) & 0x7f, (body.length >> 7) & 0x7f, body.length & 0x7f];
          return new Uint8Array([...head, ...body]);
        };
        window.__mkID3v1 = () => { const b = new Uint8Array(128); const ws = (o, s) => { for (let i = 0; i < s.length; i++) b[o + i] = s.charCodeAt(i); }; ws(0, 'TAG'); ws(3, 'V1Title'); ws(33, 'V1Artist'); return b; };
        return true;
      })()`);
      const v2 = await ev("(async()=>{const {readAudioMeta}=await import('/js/id3.js'); const f=new File([window.__mkID3v23()], 'x.mp3', {type:'audio/mpeg'}); const m=await readAudioMeta(f); return {name:m.name, artists:m.artists, cover:m.coverBlob?.size ?? null, format:m.format};})()");
      check('S21b ID3v2.3:中文标签+APIC 封面', !!v2 && v2.name === '合成测试歌' && v2.artists === '合成歌手' && v2.cover === 2 && v2.format === 'mp3', JSON.stringify(v2));
      const v1 = await ev("(async()=>{const {readAudioMeta}=await import('/js/id3.js'); const f=new File([window.__mkID3v1()], 'old.mp3', {type:'audio/mpeg'}); const m=await readAudioMeta(f); return {name:m.name, artists:m.artists};})()");
      check('S21b ID3v1:尾部兜底', !!v1 && v1.name === 'V1Title' && v1.artists === 'V1Artist', JSON.stringify(v1));
      const fb = await ev("(async()=>{const {readAudioMeta}=await import('/js/id3.js'); const f=new File([new Uint8Array([0,0,0,0])], '01 - 无标签.m4a', {type:'audio/mp4'}); const m=await readAudioMeta(f); return {name:m.name, artists:m.artists, cover:m.coverBlob, format:m.format};})()");
      check('S21b 非mp3:文件名回退(去序号前缀)', !!fb && fb.name === '无标签' && fb.artists === '未知歌手' && fb.cover === null && fb.format === 'm4a', JSON.stringify(fb));
      // IDB 封面往返:导入 → getCoverUrl → 字节一致 → reset 归零(合成 mp3 只解析不播放,防解码噪音)
      await ev("window.__APP_LOCAL_API.reset()");
      const cv = await ev("(async()=>{const {importFiles}=await import('/js/local-music.js'); const r=await importFiles([new File([window.__mkID3v23()], 'x.mp3', {type:'audio/mpeg'})]); if(!r.songs.length) return null; const url=await window.__APP_LOCAL_API.getCoverUrl(r.songs[0].localId); if(!url) return null; const bl=await fetch(url); const b=await bl.blob(); return {size:b.size, skipped:r.skipped.length};})()");
      check('S21b 封面:IDB 往返 blob 一致', !!cv && cv.size === 2 && cv.skipped === 0, JSON.stringify(cv));
      await ev("window.__APP_LOCAL_API.reset()");
      const cnt = await ev("window.__APP_LOCAL_API.idbCount()");
      check('S21b 封面:reset 后 IDB 归零', cnt === 0, `${cnt}`);
    });

    // S22 本地歌单:建单(即播+写卡)→ 我的歌单卡 → 曲目页点播 → 移除卡 GC 全清
    await step('S22', async () => {
      // 清场:剔除残留 local: 卡(历史脏数据),保留网络歌单
      await ev("(()=>{try{const k='vmp.myplaylists.v1'; const a=JSON.parse(localStorage.getItem(k)||'[]'); localStorage.setItem(k, JSON.stringify(a.filter((p)=>!(String(p.specialid||'').startsWith('local:')))));}catch{} return true;})()");
      await ev("window.__APP_LOCAL_API.reset()");
      await mkWavFixtures();
      const made = await ev("(async()=>{const {createLocalPlaylistFromFiles}=await import('/js/ui.js'); await createLocalPlaylistFromFiles([window.__wavA, window.__wavB]); return true;})()");
      check('S22 本地歌单:创建管线执行', made === true);
      const pl1 = await poll("JSON.parse(localStorage.getItem('vmp.myplaylists.v1')||'[]').some((p)=>String(p.specialid||'').startsWith('local:') && p.local === true && p.count === 2)", 10000);
      check('S22 本地歌单:写入 local: 卡(count=2)', pl1);
      const plName = await ev("JSON.parse(localStorage.getItem('vmp.myplaylists.v1')||'[]').find((p)=>String(p.specialid||'').startsWith('local:'))?.specialname || ''");
      check('S22 本地歌单:默认名「测试静音A 等2首」', plName === '测试静音A 等2首', plName);
      check('S22 本地歌单:创建即播 A', await poll("document.getElementById('np-name').textContent === '测试静音A' && !document.getElementById('audio').paused", 15000));
      // 我的歌单页:卡渲染(名称/副标题/占位封面)
      await openDrawer();
      await ev("document.querySelector('.nav-item[data-view=my]').click()");
      const cardOk = await poll("document.querySelector('#main .card .card-name')?.textContent === '测试静音A 等2首'", 5000);
      check('S22 本地歌单:卡渲染', cardOk, await ev("document.querySelector('#main .card .card-name')?.textContent || ''"));
      const sub = await ev("document.querySelector('#main .card .card-sub')?.textContent || ''");
      check('S22 本地歌单:副标题「本地 · 2 首」', sub.includes('本地') && sub.includes('2 首'), sub);
      const cov = await ev("document.querySelector('#main .card img')?.src || ''");
      check('S22 本地歌单:占位封面(无内嵌图)', cov.startsWith('data:'), cov.slice(0, 40));
      // 点卡 → 曲目页 2 行(data-hash 为 lm- 本地 ID)→ 点第 2 行播 B → 行高亮(songKey)
      await ev("document.querySelector('#main .card').click()");
      const rowsOk = await poll("document.querySelectorAll('.song-row').length === 2", 5000);
      check('S22 本地歌单:曲目页 2 行', rowsOk);
      const hashes = await ev("[...document.querySelectorAll('.song-row')].map((r)=>r.dataset.hash)");
      check('S22 本地歌单:行 data-hash 为本地 ID', Array.isArray(hashes) && hashes.length === 2 && hashes.every((h) => typeof h === 'string' && h.startsWith('lm-')), JSON.stringify(hashes));
      await ev("document.querySelectorAll('.song-row')[1].click()");
      check('S22 本地歌单:点第 2 行播 B', await poll("document.getElementById('np-name').textContent === '测试静音B' && !document.getElementById('audio').paused", 15000));
      const hl = await poll(`document.querySelector('.song-row.playing')?.dataset.hash === '${hashes && hashes[1] || ''}'`, 5000);
      check('S22 本地歌单:播放行高亮(songKey)', hl);
      await ev("document.querySelector('.back-btn').click()");
      await poll("document.querySelectorAll('#main .card').length > 0", 5000);
      // 清队列后移除卡 → GC 孤儿(受保护集为空 → 两首歌+封面全删)
      await ev("(async()=>{const {player}=await import('/js/player.js'); player.clear(); return true;})()");
      await sleep(600);
      await ev("document.querySelector('.card-remove').click()");
      const gcOk = await poll("(async()=>{const c=await window.__APP_LOCAL_API.idbCount(); return c===0 && window.__APP_LOCAL.songs.length===0;})()", 10000);
      check('S22 本地歌单:移除卡后 GC 全清(IDB 0 + 索引空)', gcOk);
      const savedOk = await poll("!(JSON.parse(localStorage.getItem('vmp.myplaylists.v1')||'[]').some((p)=>String(p.specialid||'').startsWith('local:')))", 5000);
      check('S22 本地歌单:local: 卡已从持久化移除', savedOk);
      await ev("window.__APP_LOCAL_API.reset()");
    });

    // S23 桌词三修复:墙钟同步(中途打开不卡句/外推走动)/ 字号连点 / 面板推送 / 滑杆拖动守卫 / 尺寸钳制
    await step('S23', async () => {
      await ev("window.__fx0 = JSON.parse(JSON.stringify(window.__APP_FX))");
      await ev("window.__APP_LOCAL_API.reset()");
      await mkWavFixtures();
      // 本地 WAV + 注入确定歌词(0.5/3/6s 三句);先 setQueue 后注入(setQueue 的 songchange 会 loadFor(null) 清空 lines)
      const prep = await ev(`(async()=>{
        const {importFiles}=await import('/js/local-music.js');
        const r=await importFiles([window.__wavA]); window.__s23=r.songs[0];
        const {player}=await import('/js/player.js');
        player.setQueue([window.__s23], 0);
        const {lyricsView}=await import('/js/ui.js');
        lyricsView.lines=[{time:0.5,text:'第一句'},{time:3,text:'第二句'},{time:6,text:'第三句'}];
        const {setFx}=await import('/js/fx.js');
        setFx('dlFontSize', 40); setFx('dlOpacity', 0.92);
        return true;
      })()`);
      check('S23 桌词:本地歌+歌词注入', prep === true);
      await poll("document.getElementById('audio').src.startsWith('blob:') && !document.getElementById('audio').paused", 15000);
      // 时长就绪后 seek 到 3s(第二句区间 [3,6),开窗延迟 1-2s 也不会越过 6s 边界)→ 开小窗
      check('S23 桌词:时长就绪(30s)', await poll("(async()=>{const {player}=await import('/js/player.js'); return player.getDuration() === 30;})()", 10000));
      await ev("(async()=>{const {player}=await import('/js/player.js'); player.seek(3); return true;})()");
      await sleep(400);
      await ev("document.getElementById('desktop-lyrics-btn').click()");
      const opened = await poll("window.__APP_DESKTOP_LYRICS === '1'", 3000);
      check('S23 桌词:主窗标记打开', opened);
      if (!opened) return;
      const t2 = await attachTarget('desktop-lyrics.html');
      check('S23 桌词:小窗目标存在', !!t2);
      if (!t2) return;
      const ws2 = new WebSocket(t2.webSocketDebuggerUrl);
      await new Promise((res, rej) => { ws2.onopen = res; ws2.onerror = () => rej(new Error('ws2 connect failed')); });
      const cdp2 = new CDP(ws2);
      await cdp2.send('Runtime.enable');
      await cdp2.send('Log.enable');
      const ev2 = async (expr) => {
        const r = await cdp2.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
        if (r.exceptionDetails) {
          const d = r.exceptionDetails;
          throw new Error('小窗异常: ' + ((d.exception?.description || d.text || 'unknown').slice(0, 200)) + ' @ ' + expr.slice(0, 80));
        }
        return r.result?.value;
      };
      const poll2 = async (expr, timeout = 20000, interval = 500) => {
        const t0 = Date.now();
        while (Date.now() - t0 < timeout) {
          try { if (await ev2(expr)) return true; } catch { return false; }
          await sleep(interval);
        }
        return false;
      };
      const waitGone = async () => {
        for (let i = 0; i < 10; i++) {
          await sleep(400);
          const list = await httpReq('GET', `http://127.0.0.1:${DEBUG_PORT}/json/list`);
          const arr = Array.isArray(list) ? list : [];
          if (!arr.some((t) => (t.url || '').includes('desktop-lyrics.html'))) return true;
        }
        return false;
      };
      check('S23 桌词:小窗就绪(快照含 3 行)', await poll2("window.__APP_DESKTOP_LYRICS === '1' && window.__APP_DL_STATE?.lineCount === 3", 8000));
      check('S23 桌词:artist 字段修复(artists)', await poll2("window.__APP_DL_STATE?.artist === '未知歌手'", 5000),
        await ev2("JSON.stringify(window.__APP_DL_STATE)"));
      // 墙钟同步:3.5s 开窗 → 立即第二句(旧 bug 卡第一句/暂无歌词)
      check('S23 桌词:中途打开落在第二句', await poll2("document.getElementById('dl-current').textContent === '第二句'", 8000),
        await ev2("document.getElementById('dl-current').textContent"));
      // 外推走动:t=6s 跨行 → 第三句(旧 bug 歌词不动)
      check('S23 桌词:跨行外推 → 第三句', await poll2("document.getElementById('dl-current').textContent === '第三句'", 8000),
        await ev2("document.getElementById('dl-current').textContent"));
      // 字号连点:font-down×3 本地立即生效(旧 bug 过期快照基准连点失效)
      // ⚠️ 2026-11-05 起语义变了:当前句固定(2026-11-06 40→30→20,2026-11-17 放大 0.2 倍到 24px),滑杆只调「下一句」的等待字号
      await ev2("(()=>{const b=document.getElementById('dl-font-down'); b.click(); b.click(); b.click(); return true;})()");
      check('S23 桌词:连点 font-down×3 → 下一句 14.28px,当前句仍固定 24px', await poll2(`(()=>{
        const cur=getComputedStyle(document.getElementById('dl-current')).fontSize;
        const nxt=parseFloat(getComputedStyle(document.getElementById('dl-next')).fontSize);
        return cur==='24px' && Math.abs(nxt-34*0.42)<0.5;
      })()`, 5000),
        await ev2("[getComputedStyle(document.getElementById('dl-current')).fontSize,getComputedStyle(document.getElementById('dl-next')).fontSize].join(' / ')"));
      check('S23 桌词:回写主窗 fx 收敛 34', await poll("window.__APP_FX.dlFontSize === 34", 5000), `${await ev('window.__APP_FX.dlFontSize')}`);
      // 面板改值 → subscribe 推小窗 48px(同样只作用于下一句)
      await ev("(async()=>{const {setFx}=await import('/js/fx.js'); setFx('dlFontSize', 48); return true;})()");
      check('S23 桌词:面板 48 推小窗生效(只影响下一句)', await poll2(`(()=>{
        const cur=getComputedStyle(document.getElementById('dl-current')).fontSize;
        const nxt=parseFloat(getComputedStyle(document.getElementById('dl-next')).fontSize);
        return cur==='24px' && Math.abs(nxt-48*0.42)<0.5;
      })()`, 5000),
        await ev2("[getComputedStyle(document.getElementById('dl-current')).fontSize,getComputedStyle(document.getElementById('dl-next')).fontSize].join(' / ')"));
      // 透明度滑杆:本地即时 + 回写收敛 + 拖动守卫(快照流不顶回拖动中的滑杆)
      await ev2("(()=>{const s=document.getElementById('dl-opacity'); s.value='0.5'; s.dispatchEvent(new Event('input',{bubbles:true})); return true;})()");
      // 读内联 CSS 变量:computed opacity 会被 reenter 动画插值(改 --dl-opacity 触发 Chrome 重启动画)
      check('S23 桌词:透明度本地即时生效', await ev2("document.documentElement.style.getPropertyValue('--dl-opacity') === '0.5'"),
        await ev2("document.documentElement.style.getPropertyValue('--dl-opacity')"));
      check('S23 桌词:透明度回写主窗 fx', await poll("window.__APP_FX.dlOpacity === 0.5", 5000));
      await sleep(1500);
      check('S23 桌词:透明度未被快照顶回', await ev2("getComputedStyle(document.getElementById('dl-current')).opacity === '0.5' && document.getElementById('dl-opacity').value === '0.5'"),
        await ev2("document.getElementById('dl-opacity').value"));
      await ev2("(()=>{const s=document.getElementById('dl-opacity'); s.dispatchEvent(new Event('pointerdown')); s.value='0.9'; return true;})()");
      await sleep(1500);
      check('S23 桌词:拖动中快照不顶回滑杆', await ev2("document.getElementById('dl-opacity').value === '0.9'"),
        await ev2("document.getElementById('dl-opacity').value"));
      await ev2("(()=>{const s=document.getElementById('dl-opacity'); s.dispatchEvent(new Event('pointerup')); s.value='0.5'; s.dispatchEvent(new Event('input',{bubbles:true})); return true;})()");
      await sleep(600);
      // 中途打开回归:关窗 → seek(1.5) → 播至 3.6s+ → 重开 → 第二句(旧 bug 卡第一句)
      await ev("document.getElementById('desktop-lyrics-btn').click()");
      await poll("window.__APP_DESKTOP_LYRICS === '0'", 3000);
      await waitGone();
      ws2.close();
      await ev("(async()=>{const {player}=await import('/js/player.js'); player.seek(1.5); return true;})()");
      check('S23 桌词:重开前播放推进', await poll("(async()=>{const {player}=await import('/js/player.js'); return player.getPosition() >= 3.6;})()", 8000));
      await ev("document.getElementById('desktop-lyrics-btn').click()");
      const opened3 = await poll("window.__APP_DESKTOP_LYRICS === '1'", 3000);
      check('S23 桌词:播放中途重开', opened3);
      if (opened3) {
        const t3 = await attachTarget('desktop-lyrics.html');
        if (t3) {
          const ws3 = new WebSocket(t3.webSocketDebuggerUrl);
          await new Promise((res, rej) => { ws3.onopen = res; ws3.onerror = () => rej(new Error('ws3 connect failed')); });
          const cdp3 = new CDP(ws3);
          await cdp3.send('Runtime.enable');
          await cdp3.send('Log.enable');
          const ev3 = async (expr) => {
            const r = await cdp3.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
            if (r.exceptionDetails) throw new Error('小窗异常: ' + ((r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'unknown').slice(0, 200)) + ' @ ' + expr.slice(0, 80));
            return r.result?.value;
          };
          const poll3 = async (expr, timeout = 20000, interval = 500) => {
            const t0 = Date.now();
            while (Date.now() - t0 < timeout) {
              try { if (await ev3(expr)) return true; } catch { return false; }
              await sleep(interval);
            }
            return false;
          };
          check('S23 桌词:重开即当前句(墙钟)', await poll3("document.getElementById('dl-current').textContent === '第二句'", 8000),
            await ev3("document.getElementById('dl-current').textContent"));
          // 尺寸钳制:拦截 window.open 的 features 参数(无头下 popup 实际尺寸恒 800x600,
          // 不可直接断言 outerWidth)→ 注入 99999 脏尺寸重开 → 请求尺寸被钳制 ≤ avail×0.8;
          // 心跳落盘(小窗上报真实 outerWidth → 主窗 saveWinCfg 再钳制)同为钳制值
          await ev("document.getElementById('desktop-lyrics-btn').click()");
          await poll("window.__APP_DESKTOP_LYRICS === '0'", 3000);
          await waitGone();
          ws3.close();
          await ev("(()=>{window.__openFeatures=null; const o=window.open; window.open=function(u,n,f){window.__openFeatures=f; return o.call(window,u,n,f);}; return true;})()");
          await ev("localStorage.setItem('vmp.desktopLyrics.v1', JSON.stringify({...JSON.parse(localStorage.getItem('vmp.desktopLyrics.v1')||'{}'), w:99999, h:99999}))");
          await ev("document.getElementById('desktop-lyrics-btn').click()");
          const opened4 = await poll("window.__APP_DESKTOP_LYRICS === '1'", 3000);
          check('S23 桌词:脏尺寸重开', opened4);
          const req = await ev("(()=>{const f=window.__openFeatures||''; const mw=/width=(\\d+)/.exec(f); const mh=/height=(\\d+)/.exec(f); const w=mw?Number(mw[1]):0; const h=mh?Number(mh[1]):0; return {f, w, h, ok: w>0 && h>0 && w<=Math.floor(window.screen.availWidth*0.8)+1 && h<=Math.floor(window.screen.availHeight*0.8)+1};})()");
          check('S23 桌词:重开请求尺寸被钳制(≤avail×0.8)', req.ok, `${req.f} → ${req.w}x${req.h} (avail ${await ev('window.screen.availWidth')}x${await ev('window.screen.availHeight')})`);
          if (opened4) {
            const t4 = await attachTarget('desktop-lyrics.html');
            if (t4) {
              const ws4 = new WebSocket(t4.webSocketDebuggerUrl);
              await new Promise((res, rej) => { ws4.onopen = res; ws4.onerror = () => rej(new Error('ws4 connect failed')); });
              const cdp4 = new CDP(ws4);
              await cdp4.send('Runtime.enable');
              await cdp4.send('Log.enable');
              check('S23 桌词:心跳保存钳制尺寸', await poll("(JSON.parse(localStorage.getItem('vmp.desktopLyrics.v1')||'{}').w||0) <= Math.floor(screen.availWidth*0.8) && (JSON.parse(localStorage.getItem('vmp.desktopLyrics.v1')||'{}').h||0) <= Math.floor(screen.availHeight*0.8)", 8000));
              ws4.close();
            }
          }
        }
      }
      // 收尾:关窗 → 恢复 fx → 清队列/本地库 → 恢复 S19 网络队列(供其后 S11 队列断言)
      await ev("window.__APP_DESKTOP_LYRICS === '1' && document.getElementById('desktop-lyrics-btn').click(), true");
      await poll("window.__APP_DESKTOP_LYRICS === '0'", 3000);
      await ev("(async()=>{const {player}=await import('/js/player.js'); player.clear(); return true;})()");
      await sleep(600);
      await ev("window.__APP_LOCAL_API.reset()");
      await ev("(async()=>{const {player}=await import('/js/player.js'); const q0=JSON.parse(localStorage.getItem('__queue0')||'null'); if (q0 && q0.items.length) player.setQueue(q0.items, q0.index); localStorage.removeItem('__queue0'); return true;})()");
      await ev("(async()=>{const {setFx}=await import('/js/fx.js'); const s=window.__fx0; setFx('dlFontSize', s.dlFontSize); setFx('dlOpacity', s.dlOpacity); return true;})()");
    });

    // S10 登录界面:入口 = 抽屉用户大标题(主页 login-btn 已移除)→ 弹窗打开 → 二维码渲染 → 轮询发出 → 关闭
    await step('S10', async () => {
      check('S10 登录:主页登录按钮已移除', await ev("!document.getElementById('login-btn')") === true);
      await ev("document.getElementById('drawer-user').click()");
      const modalOpen = await poll("document.getElementById('login-modal').classList.contains('open')", 5000);
      check('S10 登录:弹窗打开', modalOpen);
      if (!modalOpen) return;
      const imgOk = await poll("document.getElementById('qr-img').src.startsWith('data:image/png')", 10000);
      check('S10 登录:二维码图片渲染(API 返回 PNG)', imgOk);
      const statusOk = await poll("document.getElementById('qr-status').textContent.includes('扫码')", 10000);
      check('S10 登录:轮询状态提示', statusOk, await ev("document.getElementById('qr-status').textContent"));
      await sleep(2600); // 轮询周期 2s,等首个 /login/qr/check 发出
      const polls = await ev(
        "performance.getEntriesByType('resource').filter((e) => e.name.includes('/login/qr/check')).length"
      );
      check('S10 登录:扫码状态轮询已发出', polls >= 1, `${polls} 次`);
      await ev("document.getElementById('login-close').click()");
      check('S10 登录:关闭弹窗', await poll("!document.getElementById('login-modal').classList.contains('open')", 3000));
      // 抽屉用户大标题:未登录文案
      check('S10 用户大标题:未登录文案', await ev("document.getElementById('drawer-user-title').textContent") === '未登录');
    });

    // S11 音乐壁纸布局:抽屉开关四条路径 + 队列标签页切歌高亮 + 3D 渲染模式
    await step('S11', async () => {
      await openDrawer();
      check('S11 抽屉:边缘按钮可打开', await ev("document.getElementById('right-drawer').classList.contains('open')") === true);

      // 队列标签页:显示队列行 + 当前曲高亮
      await ev("document.querySelector('.drawer-tab-btn[data-tab=queue]').click()");
      const qShown = await poll("!document.getElementById('queue-pane').hidden && document.querySelectorAll('#queue-view .song-row').length > 0", 5000);
      check('S11 队列:标签页显示队列行', qShown, `${await ev("document.querySelectorAll('#queue-view .song-row').length")} 行`);
      check('S11 队列:当前曲高亮 .playing', await ev("!!document.querySelector('#queue-view .song-row.playing')") === true);

      // 点击队列中可播行切歌 → 播放条同步 + 高亮跟随
      const pick = await ev(playableIdxExpr('#queue-view .song-row', 50));
      if (pick >= 0) {
        const targetName = await ev(`document.querySelectorAll('#queue-view .song-row')[${pick}].querySelector('.row-name').textContent`);
        await ev(`document.querySelectorAll('#queue-view .song-row')[${pick}].click()`);
        check(
          'S11 队列:点击行切歌(播放条同步)',
          await poll(`document.getElementById('np-name').textContent === ${JSON.stringify(targetName)} && !document.getElementById('audio').paused`, 25000),
          `第 ${pick + 1} 行「${targetName}」`
        );
        check(
          'S11 队列:高亮跟随新行',
          await poll(`document.querySelectorAll('#queue-view .song-row')[${pick}].classList.contains('playing')`, 5000)
        );
      } else {
        check('S11 队列:点击行切歌', false, '队列中无可播行');
      }

      // 沉浸模式:进入榜单歌曲页隐藏抽屉装饰(搜索/标签页/导航),返回后恢复
      await ev("document.querySelector('.nav-item[data-view=rank]').click()");
      await poll("document.querySelectorAll('#main .card').length > 0", 8000);
      await ev("document.querySelector('#main .card').click()");
      await poll("document.querySelectorAll('#main .song-row').length > 0", 15000);
      check('S11 沉浸:歌曲列表页进入沉浸模式', await ev("document.getElementById('right-drawer').classList.contains('immersive')") === true);
      check('S11 沉浸:搜索区已隐藏', await ev("getComputedStyle(document.querySelector('.drawer-search')).display === 'none'") === true);
      await ev("document.querySelector('#main .back-btn').click()");
      await poll("document.querySelectorAll('#main .card').length > 0", 8000);
      check('S11 沉浸:返回后恢复面板', await ev("!document.getElementById('right-drawer').classList.contains('immersive')") === true);

      // 关闭 ✕ → 边缘标签重开 → Esc 关闭(左上角 RE:KG 悬浮 logo 已删除,入口只剩 .drawer-tab)
      await ev("document.getElementById('drawer-close').click()");
      check('S11 抽屉:✕ 关闭', await poll("!document.getElementById('right-drawer').classList.contains('open')", 3000));
      await ev("document.getElementById('drawer-tab').click()");
      check('S11 抽屉:边缘标签打开', await poll("document.getElementById('right-drawer').classList.contains('open')", 3000));
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      check('S11 抽屉:Esc 关闭', await poll("!document.getElementById('right-drawer').classList.contains('open')", 3000));

      // 点击播放条歌曲名 → 打开面板并切到队列标签页(歌单界面)
      await ev("document.getElementById('np-name').click()");
      check('S11 歌单界面:点击播放条歌曲名打开面板', await poll("document.getElementById('right-drawer').classList.contains('open')", 3000));
      check('S11 歌单界面:自动切到队列标签页', await ev("!document.getElementById('queue-pane').hidden") === true);
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      check('S11 歌单界面:Esc 可关闭', await poll("!document.getElementById('right-drawer').classList.contains('open')", 3000));

      // 3D 渲染模式标记(无 GPU 机器允许回退 2D,只断言标记存在)
      const flag = await ev("window.__APP_STARFIELD_3D");
      check('S11 3D:渲染模式标记存在', flag === '1' || flag === '0', `mode=${flag}`);
      if (flag === '1') {
        check('S11 3D:THREE 已加载', await ev("typeof window.THREE === 'object'") === true);
      }
    });

    // S12a 视觉 DIY 控制台:参数滑块 → fx 状态 → localStorage 持久化 → 恢复默认
    await step('S12a', async () => {
      await openDrawer();
      await ev("document.querySelector('.drawer-tab-btn[data-tab=visual]').click()");
      const paneShown = await poll("!document.getElementById('visual-pane').hidden", 3000);
      check('S12a 视觉面板:标签页打开', paneShown);
      if (!paneShown) return;
      const paramCount = await ev("document.querySelectorAll('#visual-pane .fx-param').length");
      check('S12a 视觉面板:参数控件 ≥13', paramCount >= 13, `${paramCount} 个`);
      const slotCount = await ev("document.querySelectorAll('#visual-pane .fx-slot').length");
      check('S12a 视觉面板:预设槽 4 个', slotCount === 4, `${slotCount} 个`);
      // 拖滑块(设 value + 派发 input)→ fx 状态即时生效
      await ev("(()=>{const s=document.getElementById('fx-orbScale'); s.value='1.5'; s.dispatchEvent(new Event('input',{bubbles:true})); return true;})()");
      check('S12a 参数:orbScale 即时生效', await poll("window.__APP_FX.orbScale === 1.5", 3000));
      // 防抖 300ms 后落盘
      check('S12a 参数:持久化 vmp.fx.v1', await poll("JSON.parse(localStorage.getItem('vmp.fx.v1')||'{}').orbScale === 1.5", 3000));
      // 恢复默认
      await ev("document.getElementById('fx-reset').click()");
      check('S12a 参数:恢复默认', await poll("window.__APP_FX.orbScale === 1", 3000));
    });

    // S12b 预设槽:保存当前 → 改值 → 应用快照 → 刷新后仍在
    await step('S12b', async () => {
      await openDrawer();
      await ev("document.querySelector('.drawer-tab-btn[data-tab=visual]').click()");
      await poll("!document.getElementById('visual-pane').hidden", 3000);
      // 设 orbScale=1.5 保存到槽 0
      await ev("(()=>{const s=document.getElementById('fx-orbScale'); s.value='1.5'; s.dispatchEvent(new Event('input',{bubbles:true})); return true;})()");
      await poll("window.__APP_FX.orbScale === 1.5", 3000);
      await ev("document.getElementById('fx-slot-name-0').value = '测试预设'");
      await ev("document.getElementById('fx-slot-save-0').click()");
      const saved = await ev("(()=>{const d=JSON.parse(localStorage.getItem('vmp.fxpresets.v1'));return d && d.slots[0];})()");
      check('S12b 预设槽:保存快照', !!saved && saved.name === '测试预设' && saved.snapshot?.orbScale === 1.5, saved?.name || '空');
      // 改到 1.2 → 应用槽 0 → 回到 1.5
      await ev("(()=>{const s=document.getElementById('fx-orbScale'); s.value='1.2'; s.dispatchEvent(new Event('input',{bubbles:true})); return true;})()");
      await poll("Math.abs(window.__APP_FX.orbScale - 1.2) < 1e-9", 3000);
      await ev("document.getElementById('fx-slot-apply-0').click()");
      check('S12b 预设槽:应用快照生效', await poll("window.__APP_FX.orbScale === 1.5", 3000));
      // 刷新后持久化保持
      await cdp.send('Page.reload');
      await sleep(2500);
      const persisted = await ev("window.__APP_FX.orbScale");
      check('S12b 预设槽:刷新后参数保持', persisted === 1.5, `orbScale=${persisted}`);
    });

    // S12d 电影运镜:3D 可用才测(2D 回退环境直接 PASS)
    await step('S12d', async () => {
      const mode = await ev("window.__APP_STARFIELD_3D");
      if (mode !== '1') {
        check('S12d 运镜:2D 回退环境跳过', true, 'mode=0');
        return;
      }
      const hasCam = await ev("!!(window.__APP_VIZ3D && window.__APP_VIZ3D.cameraman)");
      check('S12d 运镜:cameraman 实例存在', hasCam);
      if (!hasCam) return;
      // fx → cameraman 参数管线(走滑块路径,1.2 经 step 取整后为浮点近似,用容差比较)
      await ev("(()=>{const s=document.getElementById('fx-cineShake'); s.value='1.2'; s.dispatchEvent(new Event('input',{bubbles:true})); return true;})()");
      check('S12d 运镜:fx→cameraman 参数管线', await poll("Math.abs(window.__APP_VIZ3D.cameraman.params.cineShake - 1.2) < 1e-9", 2000));
      // 合成节拍:punch 立即 >0
      await ev("window.__APP_VIZ3D.cameraman.beat(1)");
      check('S12d 运镜:beat(1) → punch>0', await poll("window.__APP_VIZ3D.cameraman.punch > 0.1", 1000));
      // 相机位置漂移(0.4s 位移 >1 单位:轨道 + 漂移,headless 下 RAF 正常运行)
      const p1 = await ev("(()=>{const p=window.__APP_VIZ3D.camera.position;return [p.x,p.y,p.z];})()");
      await sleep(400);
      const p2 = await ev("(()=>{const p=window.__APP_VIZ3D.camera.position;return [p.x,p.y,p.z];})()");
      const drift = Math.hypot(p2[0] - p1[0], p2[1] - p1[1], p2[2] - p1[2]);
      check('S12d 运镜:相机位置漂移', drift > 1, `${drift.toFixed(2)} 单位`);
      // FOV 收缩:punch 残余 + 呼吸脉冲 → 低于 fovBase(58)
      const fov = await ev("window.__APP_VIZ3D.camera.fov");
      check('S12d 运镜:FOV 收缩 < fovBase', fov < 58, `fov=${fov.toFixed(1)}`);
      // 恢复默认,避免影响后续
      await ev("document.getElementById('fx-reset').click()");
    });

    // S12e 壁纸模式:页内合成图片 File/视频 Blob 走完整管线(压缩/IndexedDB/CSS 变量/恢复/清除)
    await step('S12e', async () => {
      // 图片:canvas 合成 PNG → File → handleImageFile → WebP dataURL
      await ev("(()=>{const cv=document.createElement('canvas');cv.width=800;cv.height=600;const g=cv.getContext('2d');g.fillStyle='#1a6f8f';g.fillRect(0,0,800,600);window.__wpImgBlob=null;cv.toBlob(b=>{window.__wpImgBlob=b;},'image/png');return true;})()");
      check('S12e 壁纸:合成图片 Blob', await poll("!!window.__wpImgBlob", 3000));
      await ev("window.__APP_WALLPAPER_API.handleImageFile(new File([window.__wpImgBlob], 'wp-test.png', {type:'image/png'}))");
      check('S12e 壁纸:图片应用(标记 image)', await poll("window.__APP_WALLPAPER === 'image'", 5000));
      const imgSrc = await ev("document.getElementById('wallpaper-img').src");
      const imgHidden = await ev("document.getElementById('wallpaper-img').hidden");
      check('S12e 壁纸:WebP dataURL 生效', imgSrc.startsWith('data:image/webp') && imgHidden === false, imgSrc.slice(0, 40));
      const wpCfg1 = await ev("JSON.parse(localStorage.getItem('vmp.wallpaper.v1'))");
      check('S12e 壁纸:配置持久化', wpCfg1?.enabled === true && wpCfg1?.type === 'image' && wpCfg1?.src?.startsWith('data:'), 'vmp.wallpaper.v1');
      // fx 滑块 → CSS 变量
      await ev("(()=>{const s=document.getElementById('fx-bgOpacity'); s.value='0.5'; s.dispatchEvent(new Event('input',{bubbles:true})); return true;})()");
      check('S12e 壁纸:bgOpacity→CSS 变量', await poll("getComputedStyle(document.getElementById('wallpaper-img')).opacity === '0.5'", 3000));
      // 视频:MediaRecorder 合成 1 帧 webm → applyVideoBlob → IndexedDB
      await ev("window.__wpChunks=[]; (()=>{const cv=document.createElement('canvas');cv.width=64;cv.height=64;cv.getContext('2d').fillRect(0,0,64,64);const st=cv.captureStream(5);window.__wpRec=new MediaRecorder(st);window.__wpRec.ondataavailable=(e)=>{if(e.data.size)window.__wpChunks.push(e.data);};window.__wpRec.start();return true;})()");
      await sleep(400);
      await ev("window.__wpRec.stop()");
      check('S12e 壁纸:合成视频 Blob', await poll("window.__wpChunks.length > 0", 5000));
      await ev("window.__APP_WALLPAPER_API.applyVideoBlob(new Blob(window.__wpChunks, {type:'video/webm'}))");
      check('S12e 壁纸:视频应用(标记 video)', await poll("window.__APP_WALLPAPER === 'video'", 5000));
      const vidSrc = await ev("document.getElementById('wallpaper-video').src");
      const idbN = await ev("window.__APP_WALLPAPER_API.idbCount()");
      const wpCfg2 = await ev("JSON.parse(localStorage.getItem('vmp.wallpaper.v1'))");
      check('S12e 壁纸:视频 blob: 回放 + IndexedDB 1 条', vidSrc.startsWith('blob:') && idbN === 1 && wpCfg2?.type === 'video', `idb=${idbN}`);
      // 刷新恢复(视频在 IndexedDB,不占 localStorage)
      await cdp.send('Page.reload');
      await sleep(2500);
      const restored = await poll("window.__APP_WALLPAPER === 'video'", 6000);
      const vidSrc2 = await ev("document.getElementById('wallpaper-video').src");
      check('S12e 壁纸:刷新后视频壁纸恢复', restored && vidSrc2.startsWith('blob:'), restored ? '已恢复' : '未恢复');
      // 清除归零
      await ev("window.__APP_WALLPAPER_API.clearWallpaper()");
      check('S12e 壁纸:清除归零', await poll("window.__APP_WALLPAPER === 'none'", 3000));
      const idbN2 = await ev("window.__APP_WALLPAPER_API.idbCount()");
      const wpCfg3 = await ev("JSON.parse(localStorage.getItem('vmp.wallpaper.v1'))");
      check('S12e 壁纸:清除后 IDB/配置归零', idbN2 === 0 && wpCfg3?.enabled === false, `idb=${idbN2}`);
      // 恢复默认 fx(透明度回 0.85),避免影响后续
      await ev("document.getElementById('fx-reset').click()");
    });

    // S12c 桌面歌词:独立小窗生命周期(打开/标记/推送/快照同步/seek/抽屉不联动/关闭)
    await step('S12c', async () => {
      // 前提:歌词抽屉保持关闭(桌词不依赖抽屉)
      await ev("(()=>{const d=document.getElementById('lyric-drawer'); if(d.classList.contains('open')) document.getElementById('lyric-close').click(); return true;})()");
      await ev("document.getElementById('desktop-lyrics-btn').click()");
      const opened = await poll("window.__APP_DESKTOP_LYRICS === '1'", 3000);
      check('S12c 桌词:主窗标记打开', opened);
      if (!opened) return;
      const t2 = await attachTarget('desktop-lyrics.html');
      check('S12c 桌词:小窗目标存在', !!t2);
      if (!t2) return;
      const ws2 = new WebSocket(t2.webSocketDebuggerUrl);
      await new Promise((res, rej) => { ws2.onopen = res; ws2.onerror = () => rej(new Error('ws2 connect failed')); });
      const cdp2 = new CDP(ws2);
      await cdp2.send('Runtime.enable');
      await cdp2.send('Log.enable');
      const ev2 = async (expr) => {
        const r = await cdp2.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
        if (r.exceptionDetails) {
          const d = r.exceptionDetails;
          throw new Error('小窗异常: ' + ((d.exception?.description || d.text || 'unknown').slice(0, 200)) + ' @ ' + expr.slice(0, 80));
        }
        return r.result?.value;
      };
      const poll2 = async (expr, timeout = 20000, interval = 500) => {
        const t0 = Date.now();
        while (Date.now() - t0 < timeout) {
          try { if (await ev2(expr)) return true; } catch { return false; }
          await sleep(interval);
        }
        return false;
      };
      check('S12c 桌词:小窗就绪(标记=1)', await poll2("window.__APP_DESKTOP_LYRICS === '1'", 5000));
      const dlTitle = await ev2("document.title");
      check('S12c 桌词:小窗标题', dlTitle.includes('桌面歌词'), dlTitle);
      // 播放中:timeupdate 节流推送 + 心跳 2s 回推,快照源源不断
      await ev("(async()=>{const {player}=await import('/js/player.js'); if(player.state!=='playing') player.toggle(); return true;})()");
      await poll("(async()=>{const {player}=await import('/js/player.js'); return player.state==='playing';})()", 15000);
      check('S12c 桌词:接收推送 ≥5', await poll2("window.__APP_LYRIC_RX_COUNT >= 5", 8000));
      // 快照标题与主窗播放条一致
      const np = await ev("document.getElementById('np-name').textContent");
      const dlState = await ev2("window.__APP_DL_STATE");
      check('S12c 桌词:快照标题同步', !!dlState && dlState.title === np, `小窗「${dlState?.title}」`);
      // seek(10) → 推送继续增加(外推随 receivedAt 更新)
      const rx0 = await ev2("window.__APP_LYRIC_RX_COUNT");
      await ev("(async()=>{const {player}=await import('/js/player.js'); player.seek(10); return true;})()");
      check('S12c 桌词:seek 后推送继续', await poll2(`window.__APP_LYRIC_RX_COUNT > ${rx0}`, 5000), `${rx0}→`);
      // 全程歌词抽屉保持关闭(闸门零改动)
      check('S12c 桌词:歌词抽屉未被动', await ev("!document.getElementById('lyric-drawer').classList.contains('open')"));
      // S12f 小窗审计:无异常/控制台错误
      check('S12f 小窗审计:无异常/控制台错误', (cdp2.exceptions || []).length === 0 && (cdp2.consoleErrors || []).length === 0,
        `异常 ${(cdp2.exceptions || []).length} · 控制台 ${(cdp2.consoleErrors || []).length}`);
      // 再点按钮 → bye 关闭,/json/list 无目标(测试侧查询,勿在页面内 fetch CDP 端口防 CORS 污染)
      await ev("document.getElementById('desktop-lyrics-btn').click()");
      check('S12c 桌词:主窗标记关闭', await poll("window.__APP_DESKTOP_LYRICS === '0'", 3000));
      let gone = false;
      for (let i = 0; i < 10; i++) {
        await sleep(500);
        const list = await httpReq('GET', `http://127.0.0.1:${DEBUG_PORT}/json/list`);
        const arr = Array.isArray(list) ? list : [];
        if (!arr.some((t) => (t.url || '').includes('desktop-lyrics.html'))) { gone = true; break; }
      }
      check('S12c 桌词:小窗已关闭(/json/list 无目标)', gone);
      ws2.close();
    });

    // S12f 小窗重开审计:第二次打开走全新 CDP 会话,再审计一次(覆盖重开路径)
    await step('S12f', async () => {
      // 先确保小窗处于关闭态(与 S12c 结果解耦:残留开启时先点关)
      await ev("window.__APP_DESKTOP_LYRICS === '1' && document.getElementById('desktop-lyrics-btn').click(), true");
      await poll("window.__APP_DESKTOP_LYRICS === '0'", 3000);
      await ev("document.getElementById('desktop-lyrics-btn').click()");
      const opened = await poll("window.__APP_DESKTOP_LYRICS === '1'", 3000);
      check('S12f 桌词:小窗重开', opened);
      if (!opened) return;
      const t3 = await attachTarget('desktop-lyrics.html');
      if (!t3) { check('S12f 桌词:重开目标存在', false); return; }
      check('S12f 桌词:重开目标存在', true);
      const ws3 = new WebSocket(t3.webSocketDebuggerUrl);
      await new Promise((res, rej) => { ws3.onopen = res; ws3.onerror = () => rej(new Error('ws3 connect failed')); });
      const cdp3 = new CDP(ws3);
      await cdp3.send('Runtime.enable');
      await cdp3.send('Log.enable');
      const ev3 = async (expr) => {
        const r = await cdp3.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
        if (r.exceptionDetails) throw new Error('小窗异常: ' + ((r.exceptionDetails.exception?.description || 'unknown').slice(0, 200)));
        return r.result?.value;
      };
      const poll3 = async (expr, timeout = 20000, interval = 500) => {
        const t0 = Date.now();
        while (Date.now() - t0 < timeout) {
          try { if (await ev3(expr)) return true; } catch { return false; }
          await sleep(interval);
        }
        return false;
      };
      check('S12f 桌词:重开后接收推送 ≥2', await poll3("window.__APP_LYRIC_RX_COUNT >= 2", 8000));
      await sleep(1500);
      check('S12f 小窗审计:无异常/控制台错误', (cdp3.exceptions || []).length === 0 && (cdp3.consoleErrors || []).length === 0,
        `异常 ${(cdp3.exceptions || []).length} · 控制台 ${(cdp3.consoleErrors || []).length}${(cdp3.consoleErrors || []).length ? ' · ' + cdp3.consoleErrors[0].slice(0, 80) : ''}`);
      await ev("document.getElementById('desktop-lyrics-btn').click()");
      check('S12f 桌词:重开后关闭', await poll("window.__APP_DESKTOP_LYRICS === '0'", 3000));
      ws3.close();
    });

    // S14 视频壁纸大文件:默认上限 1000MB、>18MB 通过上限判定、钩子调小超限拒绝、配额预检拒绝
    // (保存钩子 setSaveHook 拦截落库,只验证判定逻辑;真实管线 S12e 已覆盖,大文件落库交给用户实测)
    await step('S14', async () => {
      const defCap = await ev("window.__APP_WALLPAPER_MAX_VIDEO");
      check('S14 上限:默认 1000MB', defCap === 1000 * 1024 * 1024, `cap=${defCap}`);

      // >18MB(旧上限)的 20MB 文件通过判定:挂保存钩子拦截落库
      await ev("window.__wpOk = 0; window.__APP_WALLPAPER_API.setSaveHook((n) => { window.__wpOk = n; }), true");
      await ev("window.__APP_WALLPAPER_API.handleVideoFile(new File([new Uint8Array(20 * 1024 * 1024)], 'big.mp4', {type:'video/mp4'})), true");
      check('S14 接受:20MB 通过上限判定', await poll("window.__wpOk === 20 * 1024 * 1024", 8000));

      // 钩子调小上限 → 3MB 拒绝(不进保存钩子,壁纸状态不变)
      await ev("window.__APP_WALLPAPER_MAX_VIDEO = 2 * 1024 * 1024, true");
      await ev("window.__APP_WALLPAPER_API.handleVideoFile(new File([new Uint8Array(3 * 1024 * 1024)], 'mid.mp4', {type:'video/mp4'})), true");
      await sleep(500);
      check('S14 拒绝:调小上限后不进保存钩子', (await ev("window.__wpOk")) === 20 * 1024 * 1024 && (await ev("window.__APP_WALLPAPER")) === 'none');
      await ev("window.__APP_WALLPAPER_MAX_VIDEO = 1000 * 1024 * 1024, true");

      // 配额预检:伪造 estimate 配额不足(usage 9MB + 文件 3MB > quota 10MB)→ 拒绝
      await ev("window.__wpEstOrig = navigator.storage.estimate.bind(navigator.storage); navigator.storage.estimate = async () => ({quota: 10 * 1024 * 1024, usage: 9 * 1024 * 1024}), true");
      check('S14 配额:estimate 伪造生效', (await ev("navigator.storage.estimate().then((e) => e.quota)")) === 10 * 1024 * 1024);
      await ev("window.__APP_WALLPAPER_API.handleVideoFile(new File([new Uint8Array(3 * 1024 * 1024)], 'q.mp4', {type:'video/mp4'})), true");
      await sleep(500);
      check('S14 配额:预检不足拒绝', (await ev("window.__wpOk")) === 20 * 1024 * 1024);
      await ev("navigator.storage.estimate = window.__wpEstOrig; window.__wpEstOrig = null, true");

      // 收尾:摘钩 + 释放内存(未真实落库,无壁纸状态残留)
      await ev("window.__APP_WALLPAPER_API.setSaveHook(null); window.__wpOk = null, true");
    });

    // S15 登录态持久化:API Set-Cookie 无 Max-Age(会话 cookie,关闭即丢)→
    // 前端用响应体 token/userid 重写为持久 cookie,重启保持登录
    await step('S15', async () => {
      await cdp.send('Network.enable');
      await ev("(async()=>{const m = await import('/js/api.js'); m.persistLoginCookies({token:'tokS15', userid:'uidS15'}); return true;})()");
      const ls = await ev("JSON.parse(localStorage.getItem('vmp.login.v1') || 'null')");
      check('S15 持久化:token/userid 写入 localStorage',
        !!ls && ls.token === 'tokS15' && ls.userid === 'uidS15', JSON.stringify(ls));
      check('S15 持久化:登录态判定 hasLogin()',
        await ev("(async()=>{const m = await import('/js/api.js'); return m.hasLogin();})()") === true);
      // 安全改造核心:token 不再由前端写 document.cookie(服务端 HttpOnly cookie 才是唯一副本)
      check('S15 持久化:document.cookie 无 token=', !(await ev('document.cookie')).includes('token='));
      await ev("(async()=>{const m = await import('/js/api.js'); await m.logoutKugou(); return true;})()");
      check('S15 持久化:退出后 localStorage 已清', await ev("localStorage.getItem('vmp.login.v1') === null"));
      await cdp.send('Network.disable');
    });

    // S16 歌单输入兜底:粘的不是链接/歌单号(朋友常直接粘歌单名)→ 按名称搜索挑选添加
    await step('S16', async () => {
      await openDrawer();
      await ev("document.querySelector('.nav-item[data-view=my]').click()");
      await poll("!!document.getElementById('my-input')", 8000);
      await ev("localStorage.removeItem('vmp.myplaylists.v1')"); // 清空旧数据保证可重复
      await ev("document.getElementById('my-input').value = '轻音乐'");
      await ev("document.getElementById('my-add-btn').click()");
      const fallback = await poll("(document.querySelector('.view-title') || {}).textContent?.includes('按名称找歌单') && document.querySelectorAll('.card').length > 0", 15000);
      check('S16 兜底:非链接输入 → 按名称找歌单视图', fallback);
      if (!fallback) return;
      await ev("document.querySelectorAll('.card')[0].click()");
      const added = await poll("(JSON.parse(localStorage.getItem('vmp.myplaylists.v1') || '[]')).length === 1", 8000);
      check('S16 兜底:点卡片加入我的歌单', added);
      const plName = await ev("(JSON.parse(localStorage.getItem('vmp.myplaylists.v1') || '[]'))[0]?.specialname || ''");
      check('S16 兜底:已持久化歌单名', !!plName, plName);
      await poll("!!document.getElementById('my-input')", 8000); // 回到我的歌单视图
      await ev("document.querySelector('.card-remove').click()");
      check('S16 兜底:移除后归零', await poll("(JSON.parse(localStorage.getItem('vmp.myplaylists.v1') || '[]')).length === 0", 5000));
    });

    // S17 歌曲搜索:类型切「歌曲」→ 搜索 → 卡片 → 点卡片即播(lite 走 type=lyric 词曲检索通道)
    await step('S17', async () => {
      await openDrawer();
      await pickSearchType('song');
      const ph = await ev("document.getElementById('search-input').placeholder");
      check('S17 歌曲:类型切换 + 占位符', ph.includes('歌曲'), ph);
      await ev("document.getElementById('search-input').value = '晴天'");
      await ev("document.getElementById('search-btn').click()");
      const cards = await poll("document.querySelectorAll('#main .card').length > 0", 15000);
      const firstName = await ev("document.querySelector('#main .card-name')?.textContent || ''");
      check('S17 歌曲:搜索出歌曲卡片', cards, `首张「${firstName}」`);
      if (!cards) return;
      // 「晴天」本身是 VIP 锁定曲,未登录 128k 可能不可播 → 挑第一个可播卡片
      const pick = await ev(playableIdxExpr('.card', 12));
      const idx = pick >= 0 ? pick : 0;
      await ev(`document.querySelectorAll('#main .card')[${idx}].click()`);
      const playing = await poll(
        "(()=>{const a=document.getElementById('audio');return a.src.startsWith('http') && !a.paused && document.getElementById('time-dur').textContent!=='--:--';})()", 20000);
      check('S17 歌曲:点卡片即播(时长已载入)', playing, `idx=${idx}`);
    });

    // S24 安全断言:Node 直连两个服务(不经浏览器,不受浏览器 CORS 拦截影响,验证服务端头)。
    // 阶段 2 首批:CORS 白名单 + 根服务三安全头;后续阶段追加禁用路由/SSRF/Cookie 属性断言
    await step('S24', async () => {
      // CORS/Cookie 中间件先于路由注册,故响应头断言用一个 dot-free 路径即可;
      // 此处复用已停用的 /search/hot(热搜功能已移除、白名单已摘除)兼验「未注册路由 404 不影响安全头」
      // 恶意 origin:api 不回 ACAO(反射任意 origin 已封)
      const evil = await httpRaw('GET', 'http://127.0.0.1:3000/search/hot', { Origin: 'http://evil.example.com' });
      check('S24 CORS:恶意 origin 无 ACAO', evil.headers['access-control-allow-origin'] === undefined,
        JSON.stringify({ acao: evil.headers['access-control-allow-origin'], status: evil.status }));
      check('S24 白名单:/search/hot(热搜已移除)→ 404', evil.status === 404, `status=${evil.status}`);
      // 白名单 origin:精确回显 + 允许凭据
      const good = await httpRaw('GET', 'http://127.0.0.1:3000/search/hot', { Origin: 'http://localhost:3001' });
      check('S24 CORS:localhost:3001 精确 ACAO', good.headers['access-control-allow-origin'] === 'http://localhost:3001',
        String(good.headers['access-control-allow-origin']));
      check('S24 CORS:白名单回 Allow-Credentials', good.headers['access-control-allow-credentials'] === 'true');
      // 127.0.0.1 变体同样在白名单(双地址访问入口)
      const good2 = await httpRaw('GET', 'http://127.0.0.1:3000/search/hot', { Origin: 'http://127.0.0.1:3001' });
      check('S24 CORS:127.0.0.1:3001 精确 ACAO', good2.headers['access-control-allow-origin'] === 'http://127.0.0.1:3001',
        String(good2.headers['access-control-allow-origin']));
      // 根服务:三安全头 + 不再发 ACAO
      const web = await httpRaw('GET', 'http://127.0.0.1:3001/');
      check('S24 安全头:X-Content-Type-Options=nosniff', web.headers['x-content-type-options'] === 'nosniff',
        String(web.headers['x-content-type-options']));
      check('S24 安全头:X-Frame-Options=DENY', web.headers['x-frame-options'] === 'DENY',
        String(web.headers['x-frame-options']));
      check('S24 安全头:Referrer-Policy', web.headers['referrer-policy'] === 'strict-origin-when-cross-origin',
        String(web.headers['referrer-policy']));
      check('S24 根服务:无 ACAO', web.headers['access-control-allow-origin'] === undefined,
        String(web.headers['access-control-allow-origin']));
      // 模块白名单:5 条敏感能力路由(模块文件存在但未注册)→ 404
      for (const p of ['/captcha/sent', '/login/cellphone', '/login/token', '/register/dev', '/song/url/new']) {
        const r = await httpRaw('GET', `http://127.0.0.1:3000${p}`);
        check(`S24 白名单:${p} → 404`, r.status === 404, `status=${r.status}`);
      }
      // 错误脱敏:畸形 JSON body 触发中间件错误 → 400 JSON,响应体无堆栈/敏感字样
      const bad = await httpRaw('POST', 'http://127.0.0.1:3000/search', { 'Content-Type': 'application/json' }, '{bad json');
      const b = bad.body.toLowerCase();
      const leak = ['stack', 'token=', 'userid', 'kugou_api_proxy', 'node_modules', '.js:'].filter((k) => b.includes(k));
      check('S24 脱敏:错误响应无堆栈/敏感字样', bad.status === 400 && leak.length === 0,
        leak.length ? '泄漏:' + leak.join(',') : `status=${bad.status}`);
      // SSRF 拦截:4 类绕过(userinfo 欺骗/路径子串/伪子域/file:)均 502 且不出网
      for (const evilUrl of [
        'http://kugou.com@127.0.0.1:3001/api/url?hash=test',
        'http://127.0.0.1:3001/kugou.com',
        'http://kugou.com.evil.example.com/',
        'file:///etc/passwd',
      ]) {
        const r = await httpRaw('GET', `http://127.0.0.1:3001/api/playlist?url=${encodeURIComponent(evilUrl)}`);
        const ok2 = r.status === 502 && /非法上游地址/.test(r.body);
        check(`S24 SSRF:${evilUrl.slice(0, 42)} → 502`, ok2, `status=${r.status}`);
      }
      // Cookie 属性(阶段 5):身份 cookie 统一 HttpOnly + Max-Age + SameSite=Lax
      // (平台 cookie 注入中间件同样先于路由,未注册路径也带 Set-Cookie)
      const idc = await httpRaw('GET', 'http://127.0.0.1:3000/search/hot', { Cookie: '' });
      const setc = (idc.headers['set-cookie'] || []).map((s) => s.toLowerCase());
      check('S24 Cookie:身份 Set-Cookie 含 HttpOnly/Max-Age/SameSite',
        setc.length > 0 && setc.every((s) => s.includes('httponly') && s.includes('max-age=31536000') && s.includes('samesite=lax')),
        setc.slice(0, 2).join(' | '));
      // /auth/logout:9 键过期 Set-Cookie(Max-Age=0)+ 正常响应
      const lo = await httpRaw('POST', 'http://127.0.0.1:3000/auth/logout');
      const loc = (lo.headers['set-cookie'] || []).map((s) => s.toLowerCase());
      const names = ['token', 'userid', 'vip_token', 'dfid', 'kugou_api_mid', 'kugou_api_guid', 'kugou_api_dev', 'kugou_api_mac', 'kugou_api_webgl'];
      check('S24 Cookie:/auth/logout 清 9 键(Max-Age=0)',
        lo.status === 200 && names.every((n) => loc.some((s) => s.startsWith(n + '=') && s.includes('max-age=0'))),
        `status=${lo.status} 头数=${loc.length}`);
      // HttpOnly 不影响服务端读 cookie:携带 Cookie: token= 请求 /user/vip/detail 仍到达模块
      const vip = await httpRaw('GET', 'http://127.0.0.1:3000/user/vip/detail', { Cookie: 'token=testtoken; userid=999' });
      check('S24 Cookie:携带 token cookie 请求 /user/vip/detail 到达模块',
        vip.status !== 404 && vip.body.includes('{'), `status=${vip.status}`);
      // CSP meta:两个页面 head 均含 Content-Security-Policy,且 connect-src 白名单完整
      // (data: 壁纸 dataURL fetch、blob: 本地音乐封面 blob 回读,缺失任一 S12e/S14/S21b 必挂)
      const idx = await httpRaw('GET', 'http://127.0.0.1:3001/');
      const dl = await httpRaw('GET', 'http://127.0.0.1:3001/desktop-lyrics.html');
      check('S24 CSP:index.html 含 CSP meta 且 connect-src 完整',
        idx.status === 200 && idx.body.includes('Content-Security-Policy') && idx.body.includes("connect-src 'self' data: blob:"),
        `status=${idx.status}`);
      check('S24 CSP:desktop-lyrics.html 含 CSP meta 且 connect-src 完整',
        dl.status === 200 && dl.body.includes('Content-Security-Policy') && dl.body.includes("connect-src 'self' data: blob:"),
        `status=${dl.status}`);
    });

    // S25 旧登录态迁移冒烟(2026-08 安全改造):老版本把 token 写在非 HttpOnly cookie;
    // 升级后首次启动 migrateLegacyLogin 读旧 cookie → localStorage(vmp.login.v1),
    // 并后台调服务端 /auth/logout 幂等清除旧 cookie(响应到达前 UI 已按 localStorage 判定登录态)。
    await step('S25', async () => {
      await ev("localStorage.removeItem('vmp.login.v1'); document.cookie='token=legacyTok25; path=/'; document.cookie='userid=9527; path=/'");
      await cdp.send('Page.reload');
      const migrated = await poll("JSON.parse(localStorage.getItem('vmp.login.v1') || 'null')?.token === 'legacyTok25'", 8000);
      check('S25 迁移:旧 token cookie → localStorage', migrated);
      check('S25 迁移:userid 同步迁移',
        await ev("JSON.parse(localStorage.getItem('vmp.login.v1') || 'null')?.userid === '9527'") === true);
      check('S25 迁移:hasLogin() 判定为已登录',
        await ev("(async()=>{const m = await import('/js/api.js'); return m.hasLogin();})()") === true);
      const cleared = await poll("!document.cookie.includes('token=')", 8000);
      check('S25 迁移:旧 cookie 已清(/auth/logout)', cleared, await ev('document.cookie'));
      await ev("localStorage.removeItem('vmp.login.v1')"); // 恢复未登录态
    });

    // S26 播放模式:播放条 btn-mode 三态(顺序循环🔁/单曲循环🔂/随机播放🔀)+
    // 持久化(vmp.playmode.v1)+ ended 实际切歌行为(本地双曲队列,不依赖网络)
    await step('S26', async () => {
      // 重复运行安全:清持久键 + 内存态归位 order(构造时可能从上次运行残留的键恢复了非默认模式)
      await ev("localStorage.removeItem('vmp.playmode.v1')");
      await ev("(async()=>{const {player}=await import('/js/player.js'); player.clear(); player.setPlayMode('order'); return true;})()");
      check('S26 模式:默认顺序循环', (await ev("window.__APP_PLAY_MODE")) === 'order'
        && (await ev("document.getElementById('btn-mode').dataset.mode")) === 'order'
        && (await ev("!!document.querySelector('#btn-mode svg')")) === true,
        String(await ev("window.__APP_PLAY_MODE")));
      // 本地双曲队列(A 30s / B 10s):ended 行为断言不依赖网络
      await mkWavFixtures();
      const q = await ev(`(async()=>{
        const {importFiles}=await import('/js/local-music.js');
        const r=await importFiles([window.__wavA, window.__wavB]);
        const {player}=await import('/js/player.js');
        player.setQueue(r.songs, 0);
        return r.songs.map((s)=>s.name);
      })()`);
      check('S26 队列:本地双曲就绪(A+B)', Array.isArray(q) && q.length === 2, JSON.stringify(q));
      if (!Array.isArray(q) || q.length !== 2) return;
      await poll("document.getElementById('audio').src.startsWith('blob:') && !document.getElementById('audio').paused", 15000);
      // 三态循环切换:图标 / 标记 / 持久化 / 高亮 四联动
      await ev("document.getElementById('btn-mode').click()");
      check('S26 切换:→ 单曲循环(标记)', await poll("window.__APP_PLAY_MODE === 'loop-one' && document.getElementById('btn-mode').dataset.mode === 'loop-one'", 3000),
        String(await ev("window.__APP_PLAY_MODE")));
      check('S26 持久化:vmp.playmode.v1=loop-one', (await ev("localStorage.getItem('vmp.playmode.v1')")) === 'loop-one');
      check('S26 标记:非顺序模式带 active(class 仅状态标记,配色见 S29)', await ev("document.getElementById('btn-mode').classList.contains('active')") === true);
      await ev("document.getElementById('btn-mode').click()");
      check('S26 切换:→ 随机播放', await poll("window.__APP_PLAY_MODE === 'shuffle' && document.getElementById('btn-mode').dataset.mode === 'shuffle'", 3000));
      await ev("document.getElementById('btn-mode').click()");
      check('S26 切换:→ 顺序循环(+ active 熄灭)', await poll("window.__APP_PLAY_MODE === 'order' && document.getElementById('btn-mode').dataset.mode === 'order'", 3000)
        && (await ev("document.getElementById('btn-mode').classList.contains('active')")) === false);
      // ended 行为:单曲循环 → 重播当前曲(进度归零继续播)
      await ev("(async()=>{const {player}=await import('/js/player.js'); player.setPlayMode('loop-one'); const a=document.getElementById('audio'); a.currentTime=a.duration-0.15; return true;})()");
      check('S26 单曲循环:ended 重播当前曲(进度归零)', await poll(
        "(()=>{const a=document.getElementById('audio');return !a.paused && a.currentTime < 5 && document.getElementById('np-name').textContent==='测试静音A';})()", 15000),
        await ev("document.getElementById('np-name').textContent"));
      // ended 行为:随机播放 → 双曲队列必然切到另一首(B)
      await ev("(async()=>{const {player}=await import('/js/player.js'); player.setPlayMode('shuffle'); const a=document.getElementById('audio'); a.currentTime=a.duration-0.15; return true;})()");
      check('S26 随机播放:ended 切到另一首(B)', await poll(
        "(()=>{const a=document.getElementById('audio');return !a.paused && document.getElementById('np-name').textContent==='测试静音B';})()", 15000),
        await ev("document.getElementById('np-name').textContent"));
      // ended 行为:顺序循环 → 队尾(B)循环回队首(A)
      await ev("(async()=>{const {player}=await import('/js/player.js'); player.setPlayMode('order'); const a=document.getElementById('audio'); a.currentTime=a.duration-0.15; return true;})()");
      check('S26 顺序循环:ended 队尾循环回队首(A)', await poll(
        "(()=>{const a=document.getElementById('audio');return !a.paused && document.getElementById('np-name').textContent==='测试静音A';})()", 15000),
        await ev("document.getElementById('np-name').textContent"));
      // 收尾:归位 order + 清队列/本地库/持久键,不污染后续 S9 审计与可重复性
      await ev("(async()=>{const {player}=await import('/js/player.js'); player.setPlayMode('order'); player.clear(); return true;})()");
      await ev("window.__APP_LOCAL_API.reset()");
      await ev("localStorage.removeItem('vmp.playmode.v1')");
    });

    // S27 本地歌单增强:在线歌(推荐/搜索)加入本地歌单 + 自定义歌单封面
    await step('S27', async () => {
      await ev("(async()=>{ await window.__APP_LOCAL_API.reset(); localStorage.removeItem('vmp.myplaylists.v1'); return true;})()");
      // 模块级:建歌单 → 加入在线歌(hash 去重)→ 混合曲目读取
      const mix = await ev(`(async()=>{
        const {createPlaylist, addSongToPlaylist, getPlaylistSongs} = window.__APP_LOCAL_API;
        const pl = await createPlaylist('测试歌单', [], []);
        window.__s27pl = pl;
        addSongToPlaylist(pl.id, {hash:'fakehash27', name:'假在线歌', artists:'测试歌手', img:'', duration:200});
        addSongToPlaylist(pl.id, {hash:'fakehash27', name:'重复加', artists:'x'});
        const songs = getPlaylistSongs(pl);
        return {id: pl.id, n: songs.length, first: songs[0]?.hash, online: pl.onlineSongs?.length};
      })()`);
      check('S27 歌单:在线歌入列 + hash 去重', !!mix && mix.n === 1 && mix.first === 'fakehash27' && mix.online === 1, JSON.stringify(mix));
      // UI:队列行 ＋ 按钮 → 弹层选歌单 → 本地歌经弹层入歌单
      await mkWavFixtures();
      await ev(`(async()=>{
        const {importFiles}=await import('/js/local-music.js');
        const r=await importFiles([window.__wavA]);
        const {player}=await import('/js/player.js');
        player.setQueue(r.songs, 0);
        return true;
      })()`);
      await openDrawer();
      await ev("document.querySelector('.drawer-tab-btn[data-tab=queue]').click()");
      const hasAdd = await poll("!!document.querySelector('#queue-view .row-add')", 5000);
      check('S27 UI:队列行有「＋」按钮', hasAdd);
      if (!hasAdd) return;
      await ev("document.querySelector('#queue-view .row-add').click()");
      check('S27 UI:点击＋弹出歌单选择层', await poll("!!document.querySelector('.vmp-overlay')", 3000));
      check('S27 UI:选择层列出已有歌单', await ev("document.querySelectorAll('.vmp-item').length") >= 1);
      await ev("document.querySelector('.vmp-item').click()");
      check('S27 UI:选择后弹层关闭', await poll("!document.querySelector('.vmp-overlay')", 3000));
      const after = await ev("(async()=>{const pl=window.__s27pl; return {songIds: pl.songIds.length, online: pl.onlineSongs?.length};})()");
      check('S27 UI:本地歌经弹层入歌单(songIds+1)', after.songIds === 1 && after.online === 1, JSON.stringify(after));
      // 封面:合成 PNG → setCustomCover 存 IDB → 可读 blob URL
      const cov = await ev(`(async()=>{
        const cv=document.createElement('canvas'); cv.width=cv.height=8;
        const b=await new Promise(r=>cv.toBlob(r,'image/png'));
        const ok=await window.__APP_LOCAL_API.setCustomCover(window.__s27pl.id, b);
        const url=await window.__APP_LOCAL_API.getCustomCoverUrl(window.__s27pl.id);
        return {ok, blob: url.startsWith('blob:')};
      })()`);
      check('S27 封面:自定义封面写入 IDB 并可读 URL', cov?.ok === true && cov?.blob === true, JSON.stringify(cov));
      // 清理
      await ev("(async()=>{const {player}=await import('/js/player.js'); player.clear(); await window.__APP_LOCAL_API.reset(); localStorage.removeItem('vmp.myplaylists.v1'); return true;})()");
    });

    // S28 生命周期内存优化:hide 时视频壁纸解码休眠(src 摘除)+ 可视化 rAF 挂起 +
    // Web Audio 未播放挂起;show 后全部唤醒且播放链正常(桌面歌词不接入生命周期,心跳存活)
    await step('S28', async () => {
      check('S28 生命周期:初始标记 active', (await ev("window.__APP_LIFECYCLE")) === 'active');
      // 合成 1 帧 webm 视频壁纸(同 S12e 手法)→ 应用后 video 有 blob: src
      await ev("window.__wpChunks=[]; (()=>{const cv=document.createElement('canvas');cv.width=64;cv.height=64;cv.getContext('2d').fillRect(0,0,64,64);const st=cv.captureStream(5);window.__wpRec=new MediaRecorder(st);window.__wpRec.ondataavailable=(e)=>{if(e.data.size)window.__wpChunks.push(e.data);};window.__wpRec.start();return true;})()");
      await sleep(400);
      await ev("window.__wpRec.stop()");
      await ev("window.__APP_WALLPAPER_API.applyVideoBlob(new Blob(window.__wpChunks, {type:'video/webm'}))");
      check('S28 壁纸:视频就绪(标记 video + blob src)', await poll(
        "window.__APP_WALLPAPER === 'video' && document.getElementById('wallpaper-video').getAttribute('src')?.startsWith('blob:')", 5000));
      // hide:壁纸解码休眠(src 摘除 + paused)+ 可视化 rAF 挂起(时间冻结)
      await ev("window.__APP_LIFECYCLE_API.hide()");
      check('S28 生命周期:hide → 标记 hidden', await poll("window.__APP_LIFECYCLE === 'hidden'", 2000));
      const vidSrc = await ev("document.getElementById('wallpaper-video').getAttribute('src')");
      const vidPaused = await ev("document.getElementById('wallpaper-video').paused");
      check('S28 壁纸:hidden 摘除视频 src(解码休眠)', vidSrc === null && vidPaused === true, `src=${JSON.stringify(vidSrc)} paused=${vidPaused}`);
      const is3d = (await ev("window.__APP_STARFIELD_3D")) === '1';
      const vizKey = is3d ? '__APP_VIZ3D' : '__APP_VIZ2D';
      const susp = await ev(`window.${vizKey}._suspended === true`);
      const t1 = await ev(`window.${vizKey}.t`);
      await sleep(600);
      const t2 = await ev(`window.${vizKey}.t`);
      check(`S28 ${is3d ? '3D' : '2D'}:hidden 挂起 rAF(时间冻结)`, susp && Math.abs(t2 - t1) < 1e-9, `susp=${susp} t1=${t1.toFixed(2)} t2=${t2.toFixed(2)}`);
      // show:全部唤醒(标记/rAF 前进/壁纸 src 恢复)
      await ev("window.__APP_LIFECYCLE_API.show()");
      check('S28 生命周期:show → 标记 active', await poll("window.__APP_LIFECYCLE === 'active'", 2000));
      const tA = await ev(`window.${vizKey}.t`);
      await sleep(500);
      const tB = await ev(`window.${vizKey}.t`);
      check(`S28 ${is3d ? '3D' : '2D'}:show 后 rAF 恢复(时间前进)`, tB > tA, `tA=${tA.toFixed(2)} tB=${tB.toFixed(2)}`);
      check('S28 壁纸:show 恢复视频 src', await poll("document.getElementById('wallpaper-video').getAttribute('src')?.startsWith('blob:')", 5000));
      // Web Audio:本地 WAV 播 → ctx running;暂停 + hide → suspended;show → running;再播正常
      await mkWavFixtures();
      await ev(`(async()=>{
        const {importFiles}=await import('/js/local-music.js');
        const r=await importFiles([window.__wavA]);
        const {player}=await import('/js/player.js');
        player.setQueue(r.songs, 0);
        return true;
      })()`);
      check('S28 音频:播放后 ctx running',
        await poll("(async()=>{const {player}=await import('/js/player.js'); return player._ctx?.state === 'running';})()", 15000),
        String(await ev("(async()=>{const {player}=await import('/js/player.js'); return player._ctx?.state;})()")));
      await poll("!document.getElementById('audio').paused", 10000); // 确保已进入 playing 态
      await ev("(async()=>{const {player}=await import('/js/player.js'); player.toggle(); return true;})()"); // 暂停
      await ev("window.__APP_LIFECYCLE_API.hide()");
      check('S28 音频:hidden + 未播放 → ctx suspended', await poll(
        "(async()=>{const {player}=await import('/js/player.js'); return player._ctx?.state === 'suspended';})()", 3000),
        String(await ev("(async()=>{const {player}=await import('/js/player.js'); return player._ctx?.state;})()")));
      await ev("window.__APP_LIFECYCLE_API.show()");
      check('S28 音频:show → ctx running', await poll(
        "(async()=>{const {player}=await import('/js/player.js'); return player._ctx?.state === 'running';})()", 3000));
      await ev("(async()=>{const {player}=await import('/js/player.js'); player.toggle(); return true;})()"); // 续播
      check('S28 音频:挂起循环后播放链正常', await poll("!document.getElementById('audio').paused", 5000));
      // 收尾:清队列/本地库/壁纸,生命周期归位 active,不污染 S9 审计与可重复性
      await ev("(async()=>{const {player}=await import('/js/player.js'); player.clear(); return true;})()");
      await ev("window.__APP_LOCAL_API.reset()");
      await ev("window.__APP_WALLPAPER_API.clearWallpaper()");
      await ev("window.__APP_LIFECYCLE_API.show()");
    });

    // S29 界面调整(2026-09-12):播放条上/下一首改「单三角+竖条」SVG · 播放模式钮与兄弟钮同灰 ·
    // 右侧抽屉上下收高(底边停在播放条上方)· 桌词无背景(酷狗同款)+ 文字描边 · 粒子效果总开关
    await step('S29', async () => {
      const is3d2 = (await ev("window.__APP_STARFIELD_3D")) === '1';
      const vizKey2 = is3d2 ? '__APP_VIZ3D' : '__APP_VIZ2D';
      // 1) 上/下一首 = 单三角 + 竖条 SVG(fill=currentColor 跟随按钮色),不再是 ⏮/⏭ 字形
      const icons = await ev(`(()=>{
        const p=document.getElementById('btn-prev'), n=document.getElementById('btn-next');
        const shape=(b)=>!!b.querySelector('svg path') && !!b.querySelector('svg rect');
        return {
          svg: shape(p) && shape(n),
          glyph: /⏮|⏭/.test(p.textContent + n.textContent),
          fillSame: getComputedStyle(p.querySelector('svg')).fill === getComputedStyle(p).color
                 && getComputedStyle(n.querySelector('svg')).fill === getComputedStyle(n).color,
          w: Math.round(p.querySelector('svg').getBoundingClientRect().width),
        };
      })()`);
      check('S29 播放条:上/下一首为「单三角+竖条」SVG', icons?.svg === true && icons?.glyph === false, JSON.stringify(icons));
      check('S29 播放条:图标 fill 跟随按钮色(灰)+ 尺寸 ≥16px', icons?.fillSame === true && icons?.w >= 16, `w=${icons?.w}`);
      // 2) 播放模式钮:active 时也与兄弟钮同灰(不再薄荷高亮)
      await ev("(async()=>{const {player}=await import('/js/player.js'); player.setPlayMode('loop-one'); return true;})()");
      await poll("document.getElementById('btn-mode').classList.contains('active')", 2000);
      const modeColor = await ev(`(()=>{
        const m=document.getElementById('btn-mode'), p=document.getElementById('btn-prev');
        const svg=m.querySelector('svg');
        return {
          active: m.classList.contains('active'),
          mode: getComputedStyle(m).color, prev: getComputedStyle(p).color,
          svg: !!svg, stroke: svg ? getComputedStyle(svg).stroke : '',
          fill: svg ? getComputedStyle(svg).fill : '',
          emoji: /🔁|🔂|🔀/.test(m.innerHTML),
        };
      })()`);
      check('S29 模式钮:单色 SVG 描边 + 与兄弟钮同灰(无彩色 emoji)',
        modeColor?.active === true && modeColor.svg === true && modeColor.emoji === false
        && modeColor.stroke === modeColor.prev && modeColor.fill === 'none',
        JSON.stringify(modeColor));
      await ev("(async()=>{const {player}=await import('/js/player.js'); player.setPlayMode('order'); return true;})()");
      // 3) 右抽屉:上下收高,底边停在播放条上方
      await openDrawer();
      const geo = await ev(`(()=>{
        const d=document.getElementById('right-drawer').getBoundingClientRect();
        const pb=document.querySelector('.playerbar').getBoundingClientRect();
        return { top: Math.round(d.top), gap: Math.round(pb.top - d.bottom) };
      })()`);
      check('S29 抽屉:底边停在播放条上方(间隙 ≥8px)', geo?.gap >= 8, JSON.stringify(geo));
      check('S29 抽屉:顶部内收(top ≥16px,上下一起收高)', geo?.top >= 16, `top=${geo?.top}`);
      // 4) 桌词小窗:无背景(酷狗同款),可读性靠深色描边而非底衬
      await ev("document.getElementById('desktop-lyrics-btn').click()");
      const dlOpened = await poll("window.__APP_DESKTOP_LYRICS === '1'", 3000);
      const tdl = dlOpened ? await attachTarget('desktop-lyrics.html') : null;
      check('S29 桌词:小窗目标存在', !!tdl);
      if (tdl) {
        const ws3 = new WebSocket(tdl.webSocketDebuggerUrl);
        await new Promise((res, rej) => { ws3.onopen = res; ws3.onerror = () => rej(new Error('ws3 connect failed')); });
        const cdp3 = new CDP(ws3);
        await cdp3.send('Runtime.enable');
        const ev3 = async (expr) => (await cdp3.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })).result?.value;
        const bg = await ev3(`(()=>{
          const r=getComputedStyle(document.getElementById('dl-root'));
          const electron=document.documentElement.hasAttribute('data-electron');
          return {
            electron,
            rootClear: r.backgroundImage==='none' && r.backgroundColor==='rgba(0, 0, 0, 0)',
            bodyClear: !electron || getComputedStyle(document.body).backgroundColor==='rgba(0, 0, 0, 0)',
            outline: getComputedStyle(document.getElementById('dl-current')).textShadow.includes('rgba(0, 0, 0'),
          };
        })()`);
        check('S29 桌词:根节点无背景(无渐变/无底衬)', bg?.rootClear === true && bg?.bodyClear === true, JSON.stringify(bg));
        check('S29 桌词:文字深色描边(无底衬也可读)', bg?.outline === true);
        try { ws3.close(); } catch {}
      }
      await ev("window.__APP_DESKTOP_LYRICS === '1' && document.getElementById('desktop-lyrics-btn').click(), true");
      await poll("window.__APP_DESKTOP_LYRICS === '0'", 3000);
      // 5) 粒子效果总开关:关 → 画布隐藏 + rAF 挂起;开 → 全恢复
      await ev("document.querySelector('.drawer-tab-btn[data-tab=visual]').click()");
      check('S29 粒子:视觉面板存在「粒子效果」开关', (await ev("!!document.getElementById('fx-sceneEnabled')")) === true);
      await ev("document.getElementById('fx-sceneEnabled').click()");
      check('S29 粒子:关闭 → 画布隐藏 + rAF 挂起', await poll(
        `window.__APP_FX.sceneEnabled === false && getComputedStyle(document.getElementById('starfield')).visibility === 'hidden' && window.${vizKey2}._suspended === true`, 3000),
        `sceneEnabled=${await ev('window.__APP_FX.sceneEnabled')}`);
      await ev("document.getElementById('fx-sceneEnabled').click()");
      check('S29 粒子:再开 → 画布与 rAF 全恢复', await poll(
        `window.__APP_FX.sceneEnabled === true && getComputedStyle(document.getElementById('starfield')).visibility === 'visible' && !window.${vizKey2}._suspended`, 3000));
      check('S29 粒子:开关持久化 vmp.fx.v1', await poll("JSON.parse(localStorage.getItem('vmp.fx.v1')||'{}').sceneEnabled === true", 3000));
      check('S29 粒子:开关按钮文案联动(开)', (await ev("document.getElementById('fx-sceneEnabled').textContent")) === '开');
    });

    // S30 视觉面板分组收缩 + 播放条歌名裁切(2026-09-12 先生反馈)
    await step('S30', async () => {
      await openDrawer();
      await ev("document.querySelector('.drawer-tab-btn[data-tab=visual]').click()");
      await poll("!document.getElementById('visual-pane').hidden", 3000);
      const headSel = "(()=>[...document.querySelectorAll('#visual-pane .fx-group')].find(x=>x.querySelector('.fx-group-head')?.textContent==='场景'))()";
      const groups = await ev("document.querySelectorAll('#visual-pane .fx-group-head').length");
      check('S30 视觉面板:四个参数分组标题可点击收缩', groups === 4, `${groups} 个`);
      const before = await ev(`(()=>{const g=${headSel};return getComputedStyle(g.querySelector('.fx-group-body')).display;})()`);
      await ev(`(()=>{const g=${headSel};g.querySelector('.fx-group-head').click();return true;})()`);
      const after = await ev(`(()=>{const g=${headSel};return {collapsed:g.classList.contains('collapsed'),display:getComputedStyle(g.querySelector('.fx-group-body')).display,saved:JSON.parse(localStorage.getItem('vmp.fxcollapsed.v1')||'[]')};})()`);
      check('S30 收缩:点「场景」标题 → 本体 display:none',
        before !== 'none' && after?.collapsed === true && after?.display === 'none', JSON.stringify({ before, ...after }));
      check('S30 收缩:状态持久化 vmp.fxcollapsed.v1', Array.isArray(after?.saved) && after.saved.includes('场景'), JSON.stringify(after?.saved));
      check('S30 收缩:参数控件仍留在 DOM(S12a 计数不受影响)',
        (await ev("document.querySelectorAll('#visual-pane .fx-param').length")) >= 13);
      await ev(`(()=>{const g=${headSel};g.querySelector('.fx-group-head').click();return true;})()`);
      check('S30 展开:再点一次还原并清掉持久化', await poll(
        `(()=>{const g=${headSel};return !g.classList.contains('collapsed') && !JSON.parse(localStorage.getItem('vmp.fxcollapsed.v1')||'[]').includes('场景');})()`, 2000));
      // 长歌名跑马灯(translateX 负向滑动)必须在 .np-meta 内裁掉,不能盖到右侧「词」/「桌词」按钮
      const clip = await ev(`(()=>{
        const meta=document.querySelector('.np-meta');
        const m=meta.getBoundingClientRect(), btn=document.getElementById('lyric-toggle').getBoundingClientRect();
        return { overflow: getComputedStyle(meta).overflowX, gap: Math.round(btn.left - m.right) };
      })()`);
      check('S30 播放条:歌名容器裁切(右边界不越过「词」按钮)', clip?.overflow === 'hidden' && clip.gap >= 0, JSON.stringify(clip));
      await ev("document.querySelector('.drawer-tab-btn[data-tab=visual]').click()");
    });

    // S31 我的酷狗页 + 收藏入口(2026-09-12):徽章点击改「进用户页」,退出登录移入页面内
    await step('S31', async () => {
      await ev("localStorage.setItem('vmp.login.v1', JSON.stringify({ token: 's31tok', userid: '900393547' }))");
      await cdp.send('Page.reload');
      await sleep(2500);
      check('S31 登录态:徽章显示已登录', await poll("document.getElementById('drawer-user').dataset.logged === '1'", 8000),
        await ev("document.getElementById('drawer-user-title').textContent"));
      check('S31 徽章副标题:指向「我的账号」', /我的账号/.test(await ev("document.getElementById('drawer-user-sub').textContent")),
        await ev("document.getElementById('drawer-user-sub').textContent"));
      await openDrawer();
      await ev("document.getElementById('drawer-user').click()");
      check('S31 用户页:点徽章进入「我的酷狗」(非两击退出)', await poll("!!document.getElementById('user-logout')", 5000),
        `arm=${await ev("document.getElementById('drawer-user').dataset.arm")}`);
      check('S31 用户页:显示本地登录态 UID', /900393547/.test(await ev("document.getElementById('main').textContent")));
      // 退出登录 = 账号卡右侧的常显按钮(双平台改版后每张卡各自退出,不再挤「刷新」旁边)
      const logoutGeo = await ev(`(()=>{
        const card=document.querySelector('.account-card'), btn=document.getElementById('user-logout');
        if(!card||!btn) return null;
        const c=card.getBoundingClientRect(), b=btn.getBoundingClientRect();
        return { inCard: card.contains(btn), last: card.lastElementChild === btn, rightGap: Math.round(c.right - b.right) };
      })()`);
      check('S31 退出按钮:位于头像栏最右侧且常显', logoutGeo?.inCard === true && logoutGeo?.last === true && logoutGeo.rightGap <= 20,
        JSON.stringify(logoutGeo));
      check('S31 用户页:听歌排行区已渲染(拉取失败也有占位)', await poll("!!document.getElementById('user-rank')", 3000));
      check('S31 收藏:api.collectPlaylist 已暴露',
        (await ev("(async()=>{const m=await import('/js/api.js'); return typeof m.collectPlaylist === 'function';})()")) === true);
      await ev("document.getElementById('user-logout').click()");
      check('S31 退出:清登录态 + 徽章回未登录 + 回推荐页', await poll(
        "!localStorage.getItem('vmp.login.v1') && document.getElementById('drawer-user').dataset.logged === '0' && document.getElementById('drawer-user-title').textContent === '未登录'", 8000));
    });

    // S32 桌词锁定(2026-09-12):主窗锁按钮 = 唯一解锁入口;Electron 下走 setIgnoreMouseEvents 穿透,
    // 浏览器 popup 无穿透能力 → 锁定退化为「禁止拖动 + 控件不可点」,状态与外观仍然可断言
    await step('S32', async () => {
      await ev("localStorage.setItem('vmp.desktopLyrics.v1', '{}')");
      await cdp.send('Page.reload');
      await sleep(2500);
      const init = await ev(`(()=>{const b=document.getElementById('dl-lock-btn');return {exists:!!b,hidden:b?.hidden,flag:window.__APP_DL_LOCKED};})()`);
      check('S32 初始:锁按钮存在但隐藏(小窗未开)+ 未锁定',
        init?.exists === true && init.hidden === true && init.flag === '0', JSON.stringify(init));
      await ev("document.getElementById('desktop-lyrics-btn').click()");
      check('S32 小窗:打开后锁按钮可见', await poll(
        "document.getElementById('desktop-lyrics-btn') && window.__APP_DESKTOP_LYRICS === '1' && document.getElementById('dl-lock-btn').hidden === false", 5000));
      const t = await attachTarget('desktop-lyrics.html');
      check('S32 小窗:目标存在', !!t);
      if (!t) return;
      const ws4 = new WebSocket(t.webSocketDebuggerUrl);
      await new Promise((res, rej) => { ws4.onopen = res; ws4.onerror = () => rej(new Error('ws4 connect failed')); });
      const cdp4 = new CDP(ws4);
      await cdp4.send('Runtime.enable');
      const ev4 = async (expr) => (await cdp4.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })).result?.value;
      const poll4 = async (expr, timeout = 4000, interval = 300) => {
        const t0 = Date.now();
        while (Date.now() - t0 < timeout) {
          try { if (await ev4(expr)) return true; } catch { return false; }
          await sleep(interval);
        }
        return false;
      };
      // 2026-11-17 先生要求:小窗只展示当前句 / 译文 / 下一句,顶栏歌名与页脚信息去掉
      check('S32 小窗:只剩当前句·译文·下一句(无顶栏歌名与页脚)', await ev4(`(()=>{
        return !document.getElementById('dl-title')
          && !document.getElementById('dl-meta')
          && !!document.getElementById('dl-current')
          && !!document.getElementById('dl-trans')
          && !!document.getElementById('dl-next');
      })()`) === true);
      await ev("document.getElementById('dl-lock-btn').click()");
      const mainLock = await ev(`(()=>{const b=document.getElementById('dl-lock-btn');return {flag:window.__APP_DL_LOCKED,text:b.textContent,title:b.title,on:b.classList.contains('dl-lock-on')};})()`);
      check('S32 锁定:主窗标记 + 按钮变 🔒/点亮',
        mainLock?.flag === '1' && mainLock.text === '🔒' && mainLock.on === true, JSON.stringify(mainLock));
      check('S32 锁定:持久化 vmp.desktopLyrics.v1.locked',
        (await ev("JSON.parse(localStorage.getItem('vmp.desktopLyrics.v1')||'{}').locked")) === true);
      check('S32 小窗:同步锁定外观(只留 🔒,其余控件隐藏 + 拖拽光标取消 + 标记)', await poll4(`(()=>{
        const lock=document.getElementById('dl-lock');
        const others=[...document.querySelectorAll('.dl-ctrls > *')].filter(n=>n.id!=='dl-lock');
        return window.__APP_DL_LOCKED === '1'
          && document.documentElement.dataset.locked === '1'
          && others.length > 0
          && others.every(n=>getComputedStyle(n).display === 'none')
          && getComputedStyle(lock).display !== 'none'
          && getComputedStyle(document.getElementById('dl-drag')).cursor === 'default';
      })()`, 4000, 300));
      // 关键回归:锁定后 🔒 必须仍可点 —— 早先版本给锁定态加过 pointer-events:none,
      // 锁上就再也解不开;命中判定现已移到 Electron 主进程(轮询光标,不依赖 mousemove 转发)
      check('S32 锁定:🔒 仍可点,其余控件已禁用(不是淡化)', await ev4(`(()=>{
        const lock=document.getElementById('dl-lock');
        const others=[...document.querySelectorAll('.dl-ctrls > *')].filter(n=>n.id!=='dl-lock');
        const ls=getComputedStyle(lock);
        return ls.pointerEvents !== 'none' && ls.display !== 'none'
          && document.documentElement.dataset.locked === '1'   // 锁定态外观已生效
          && others.every(n=>getComputedStyle(n).display === 'none');
      })()`) === true);
      // 小窗点 🔒 → BroadcastChannel 回主窗 → 主窗解锁(穿透态下这条路径不可达,浏览器模式可验协议)
      await ev4("document.getElementById('dl-lock').click()");
      check('S32 解锁:小窗 🔒 经 toggle-lock 回主窗解锁', await poll(
        "window.__APP_DL_LOCKED === '0' && JSON.parse(localStorage.getItem('vmp.desktopLyrics.v1')||'{}').locked === false", 5000),
        await ev("document.getElementById('dl-lock-btn').textContent"));
      // 解锁后其余控件必须回来(锁定只是隐藏,不是永久移除)
      check('S32 解锁:其余控件恢复显示', await ev4(`(()=>{
        const others=[...document.querySelectorAll('.dl-ctrls > *')].filter(n=>n.id!=='dl-lock');
        return others.length > 0 && others.every(n=>getComputedStyle(n).display !== 'none');
      })()`) === true);
      try { ws4.close(); } catch {}
      await ev("window.__APP_DESKTOP_LYRICS === '1' && document.getElementById('desktop-lyrics-btn').click(), true");
      await poll("window.__APP_DESKTOP_LYRICS === '0'", 3000);
      check('S32 收尾:关窗后锁按钮隐藏', await poll("document.getElementById('dl-lock-btn').hidden === true", 3000));
      await ev("localStorage.setItem('vmp.desktopLyrics.v1', '{}')");
    });

    // S33 壁纸音量(2026-09-12):部分壁纸自带声音 → 视觉页音量 + 音乐播放时静音(可选)
    await step('S33', async () => {
      await ev("(async()=>{const {setFx}=await import('/js/fx.js'); setFx('bgVolume',0); setFx('bgDuck',false); return true;})()");
      await openDrawer();
      await ev("document.querySelector('.drawer-tab-btn[data-tab=visual]').click()");
      await poll("!document.getElementById('visual-pane').hidden", 3000);
      check('S33 视觉面板:壁纸组含音量滑杆与「音乐时静音」开关',
        (await ev("!!document.getElementById('fx-bgVolume') && !!document.getElementById('fx-bgDuck')")) === true);
      check('S33 默认:「音乐时静音」为关(拉了音量就该出声,不悄悄静音)',
        (await ev("window.__APP_FX.bgDuck")) === false);
      await ev("(()=>{const s=document.getElementById('fx-bgVolume'); s.value='0.6'; s.dispatchEvent(new Event('input',{bubbles:true})); return true;})()");
      check('S33 音量:滑杆 → fx 生效并写到 video 元素', await poll(
        "Math.abs(window.__APP_FX.bgVolume - 0.6) < 1e-9 && Math.abs(document.getElementById('wallpaper-video').volume - 0.6) < 0.001", 3000),
        JSON.stringify(await ev('window.__APP_WP_AUDIO')));
      check('S33 音量:持久化 vmp.fx.v1', await poll("Math.abs(JSON.parse(localStorage.getItem('vmp.fx.v1')||'{}').bgVolume - 0.6) < 1e-9", 3000));
      check('S33 默认静音:未交互解锁前 muted 恒 true(自动播放策略)',
        (await ev("document.getElementById('wallpaper-video').muted")) === true);
      await ev("window.__APP_WP_AUDIO_API.unlock()");
      check('S33 解锁:音量>0 且音乐未播放 → 出声(muted=false)',
        await poll("document.getElementById('wallpaper-video').muted === false", 2000));
      // 打开「音乐时静音」→ 音乐开播即让位;关掉 → 立即恢复出声
      await ev("(async()=>{const {setFx}=await import('/js/fx.js'); setFx('bgDuck', true); return true;})()");
      await mkWavFixtures();
      await ev(`(async()=>{
        const {importFiles}=await import('/js/local-music.js');
        const r=await importFiles([window.__wavA]);
        const {player}=await import('/js/player.js');
        player.setQueue(r.songs,0);
        return true;
      })()`);
      await poll("!document.getElementById('audio').paused", 20000);
      check('S33 duck:音乐播放中 → 壁纸自动静音', await poll(
        "!document.getElementById('audio').paused && document.getElementById('wallpaper-video').muted === true", 4000),
        JSON.stringify(await ev('window.__APP_WP_AUDIO')));
      await ev("(async()=>{const {setFx}=await import('/js/fx.js'); setFx('bgDuck', false); return true;})()");
      check('S33 duck 关闭:音乐仍在播也不静音壁纸', await poll(
        "!document.getElementById('audio').paused && document.getElementById('wallpaper-video').muted === false", 3000));
      // 收尾:音量归 0 回默认静音;清队列与本地库,不污染后续 S9 审计
      await ev("(async()=>{const {setFx}=await import('/js/fx.js'); setFx('bgVolume',0); setFx('bgDuck',false); const {player}=await import('/js/player.js'); player.clear(); return true;})()");
      check('S33 收尾:音量归 0 → 壁纸回到静音', await poll("document.getElementById('wallpaper-video').muted === true", 3000));
      await ev("window.__APP_LOCAL_API.reset()");
    });

    // S34 音量持久化(2026-09-12 先生反馈「音量不保存上一次的值」)
    // 根因:player 从不写盘 + ui 初始化用 HTML 默认值 80% 强行 setVolume 盖回
    await step('S34', async () => {
      await ev("localStorage.removeItem('vmp.volume.v1')");
      await ev("(()=>{const s=document.getElementById('volume'); s.value='35'; s.dispatchEvent(new Event('input',{bubbles:true})); return true;})()");
      check('S34 拖动:player.volume 与播放条数字同步', await poll(
        "(async()=>{const {player}=await import('/js/player.js'); return Math.abs(player.volume-0.35)<1e-6;})() && document.getElementById('volume-num').textContent === '35%'", 3000));
      check('S34 落盘:vmp.volume.v1 = 35%(防抖 300ms)', await poll(
        "JSON.parse(localStorage.getItem('vmp.volume.v1')||'{}').volume === 0.35", 3000),
        await ev("localStorage.getItem('vmp.volume.v1')"));
      await cdp.send('Page.reload');
      await sleep(2500);
      const restored = await ev(`(async()=>{const {player}=await import('/js/player.js');
        return { v: player.volume, slider: document.getElementById('volume').value, num: document.getElementById('volume-num').textContent };})()`);
      check('S34 刷新还原:滑杆/数字回到 35%(未被 HTML 默认 80% 盖回)',
        Math.abs(restored?.v - 0.35) < 1e-6 && restored.slider === '35' && restored.num === '35%', JSON.stringify(restored));
      await ev("document.getElementById('btn-mute').click()");
      check('S34 静音:落盘 muted=true', await poll("JSON.parse(localStorage.getItem('vmp.volume.v1')||'{}').muted === true", 3000));
      await cdp.send('Page.reload');
      await sleep(2500);
      const mutedState = await ev(`(async()=>{const {player}=await import('/js/player.js');
        return { muted: player.muted, icon: document.getElementById('btn-mute').textContent, num: document.getElementById('volume-num').textContent };})()`);
      check('S34 刷新还原:仍是静音(🔇 + 0%)',
        mutedState?.muted === true && mutedState.icon === '🔇' && mutedState.num === '0%', JSON.stringify(mutedState));
      // 收尾:恢复默认音量与未静音,清持久键(不污染后续 S9 审计、可重复运行)
      await ev("(async()=>{const {player}=await import('/js/player.js'); player.setMuted(false); player.setVolume(0.8); await new Promise(r=>setTimeout(r,450)); return true;})()");
      await ev("localStorage.removeItem('vmp.volume.v1')");
      check('S34 收尾:音量回到 80% 且已取消静音', await poll(
        "(async()=>{const {player}=await import('/js/player.js'); return Math.abs(player.volume-0.8)<1e-6 && player.muted === false;})() && document.getElementById('volume-num').textContent === '80%'", 3000));
    });

    // S35 纯净模式 + 左上角 logo 移除(2026-09-17 先生要求):播放条右端「隐藏」收起全部界面控件,
    // 右下角「显示界面」与 Esc 是仅有的两个恢复入口(少一个用户就被关在门外)
    await step('S35', async () => {
      check('S35 左上角 RE:KG 悬浮 logo 已移除', await ev("!document.getElementById('float-logo')") === true);
      check('S35 抽屉入口只剩边缘标签', await ev("!!document.getElementById('drawer-tab')") === true);
      const init = await ev(`(()=>{const b=document.getElementById('ui-hide-btn'),s=document.getElementById('ui-show-btn');
        return {btn:!!b,text:b?.textContent,show:!!s,flag:window.__APP_UI_HIDDEN,
          cls:document.body.classList.contains('ui-hidden'),
          showPe:getComputedStyle(s).pointerEvents};})()`);
      check('S35 初始:「隐藏」按钮存在且未处于纯净模式',
        init?.btn === true && init.text === '隐藏' && init.cls === false && init.flag === '0', JSON.stringify(init));
      check('S35 初始:恢复入口不可见不可点(不干扰画面)',
        init?.show === true && init.showPe === 'none', JSON.stringify(init));
      await ev("document.getElementById('ui-hide-btn').click()");
      check('S35 隐藏:播放栏淡出且不可点 + 标记置位', await poll(`(()=>{
        const bar=document.querySelector('.playerbar');
        return document.body.classList.contains('ui-hidden')
          && window.__APP_UI_HIDDEN === '1'
          && parseFloat(getComputedStyle(bar).opacity) < 0.1
          && getComputedStyle(bar).pointerEvents === 'none';
      })()`, 3000));
      check('S35 隐藏:恢复入口浮现且可点', await poll(`(()=>{
        const s=document.getElementById('ui-show-btn'), st=getComputedStyle(s);
        return parseFloat(st.opacity) > 0.1 && st.pointerEvents === 'auto';
      })()`, 3000));
      await ev("document.getElementById('ui-show-btn').click()");
      check('S35 显示:点击恢复入口后界面回来', await poll(`(()=>{
        const bar=document.querySelector('.playerbar');
        return !document.body.classList.contains('ui-hidden')
          && window.__APP_UI_HIDDEN === '0'
          && parseFloat(getComputedStyle(bar).opacity) > 0.9
          && getComputedStyle(bar).pointerEvents === 'auto';
      })()`, 3000));
      await ev("document.getElementById('ui-hide-btn').click()");
      await poll("document.body.classList.contains('ui-hidden')", 2000);
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      check('S35 Esc:也能退出纯净模式(两条退路都要好使)', await poll(
        "!document.body.classList.contains('ui-hidden') && window.__APP_UI_HIDDEN === '0'", 3000));

      // 2026-11-16 先生要求:纯净模式只收界面控件,已经打开的歌词页保留显示(不跟随收起)
      await ev("document.getElementById('lyric-toggle').click()");
      await poll("document.getElementById('lyric-drawer').classList.contains('open')", 3000);
      await ev("document.getElementById('ui-hide-btn').click()");
      const keepLyric = await poll(`(()=>{
        const d = document.getElementById('lyric-drawer'); const st = getComputedStyle(d);
        return document.body.classList.contains('ui-hidden')
          && d.classList.contains('open')
          && parseFloat(st.opacity) > 0.5
          && st.pointerEvents !== 'none';
      })()`, 3000);
      check('S35 纯净模式下已打开的歌词页保留(不跟随收起)', keepLyric === true, String(keepLyric));
      await ev("document.getElementById('ui-show-btn').click()");
      await poll("!document.body.classList.contains('ui-hidden')", 2000);
      await ev("document.getElementById('lyric-close').click()");
      await poll("!document.getElementById('lyric-drawer').classList.contains('open')", 2000);
    });

    // S36 手机视口布局(390x844):桌面三列定宽的播放条在窄屏必须改成三行堆叠,
    // 不许横向溢出、不许把按钮挤到点不到。
    await step('S36', async () => {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 390, height: 844, deviceScaleFactor: 3, mobile: true,
      });
      await sleep(700);
      const m = await ev(`(() => {
        const r = (s) => { const e = document.querySelector(s); if (!e) return null; const b = e.getBoundingClientRect();
          return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height), bottom: Math.round(b.bottom) }; };
        const bar = document.querySelector('.playerbar');
        return {
          vw: innerWidth, vh: innerHeight,
          scrollW: document.documentElement.scrollWidth,
          bar: r('.playerbar'), np: r('.np'), controls: r('.controls'), vol: r('.volume'),
          play: r('#btn-play'), prev: r('#btn-prev'), hide: r('#ui-hide-btn'),
          barOverflow: bar.scrollWidth - Math.ceil(bar.clientWidth),
        };
      })()`);
      check('S36 竖屏无横向溢出', !!m && m.scrollW <= m.vw + 1, `scrollW=${m?.scrollW} vw=${m?.vw}`);
      check('S36 播放条完整落在视口内',
        !!m && m.bar.x >= 0 && m.bar.x + m.bar.w <= m.vw + 1 && m.bar.bottom <= m.vh + 1, JSON.stringify(m?.bar));
      check('S36 播放条内部不溢出(三行装得下)', !!m && m.barOverflow <= 1, `overflow=${m?.barOverflow}px`);
      check('S36 三行堆叠:歌名在控件之上,控件在音量之上',
        !!m && m.np.bottom <= m.controls.y + 1 && m.controls.bottom <= m.vol.y + 1,
        JSON.stringify({ np: m?.np, controls: m?.controls, vol: m?.vol }));
      const touch = (b) => !!b && b.h >= 44 && b.w >= 44;
      check('S36 触控面 ≥44px(播放/上一首/隐藏)',
        touch(m?.play) && touch(m?.prev) && touch(m?.hide),
        JSON.stringify({ play: m?.play, prev: m?.prev, hide: m?.hide }));
      await cdp.send('Emulation.clearDeviceMetricsOverride');
      check('S36 收尾:视口恢复', await poll('document.documentElement.clientWidth !== 390', 3000));
    });

    // S37 全屏歌词:纯 DOM 覆盖层 —— 整屏大字,由歌词抽屉头「大字」进入,✕ / 点背景 / Esc 退出。
    await step('S37', async () => {
      const init = await ev(`(()=>{const el=document.getElementById('lyric-full');
        return { open: el.classList.contains('open'), display: getComputedStyle(el).display, flag: window.__APP_LYRIC_FULL }; })()`);
      check('S37 初始:全屏歌词关闭', init?.open === false && init.display === 'none', JSON.stringify(init));
      // 保证歌词抽屉是打开状态(前面的段落可能已开关过)
      await ev(`(()=>{const d=document.getElementById('lyric-drawer');
        if (!d.classList.contains('open')) document.getElementById('lyric-toggle').click(); return true; })()`);
      await poll("document.getElementById('lyric-drawer').classList.contains('open')", 3000);
      check('S37 抽屉头有「大字」入口', await ev("!!document.getElementById('lyric-full-btn')") === true);
      await ev("document.getElementById('lyric-full-btn').click()");
      check('S37 打开:覆盖层显示且标记置位', await poll(`(()=>{const el=document.getElementById('lyric-full');
        return el.classList.contains('open') && window.__APP_LYRIC_FULL === '1'
          && getComputedStyle(el).display === 'flex'; })()`, 3000));
      const txt = await ev(`(()=>({
        title: (document.getElementById('lyric-full-title').textContent || '').trim(),
        cur: (document.getElementById('lyric-full-cur').textContent || '').trim(),
      }))()`);
      check('S37 内容:标题与当前行都有文本', !!txt?.title && !!txt?.cur, JSON.stringify(txt));
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      check('S37 Esc 关闭', await poll(`!document.getElementById('lyric-full').classList.contains('open')
        && window.__APP_LYRIC_FULL === '0'`, 3000));
      await ev("document.getElementById('lyric-full-btn').click()");
      await poll("document.getElementById('lyric-full').classList.contains('open')", 2000);
      await ev("document.getElementById('lyric-full-close').click()");
      check('S37 ✕ 关闭', await poll("!document.getElementById('lyric-full').classList.contains('open')", 3000));
      // 收尾:把歌词抽屉关掉,恢复进入本段前的状态
      await ev(`(()=>{const d=document.getElementById('lyric-drawer');
        if (d.classList.contains('open')) document.getElementById('lyric-toggle').click(); return true; })()`);
      await poll("!document.getElementById('lyric-drawer').classList.contains('open')", 3000);
    });

    // S38 双语歌词(2026-11-05 先生要求):外文歌的译文挂在原句下方。
    // 酷狗 LRC 的形态 = 原文行 + 紧随其后的一行译文(时间戳约在原句结束处),配对在纯函数层完成,
    // 所以这里全部是确定性断言,不依赖网络。
    await step('S38', async () => {
      const pair = await ev(`(async()=>{
        const { parseLRC } = await import('/js/lyrics.js');
        const lrc = [
          '[00:01.00]There ain\\'t no gold',
          '[00:04.00]并没有宝藏',
          '[00:05.00]In this river',
          '[00:08.00]在这条河流中',
        ].join('\\n');
        const out = parseLRC(lrc);
        return { n: out.length, trans0: out[0]?.trans, trans1: out[1]?.trans, t0: out[0]?.time };
      })()`);
      check('S38 双语:译文并入原句(4 行 → 2 行)', pair?.n === 2 && pair.trans0 === '并没有宝藏' && pair.trans1 === '在这条河流中',
        JSON.stringify(pair));
      const same = await ev(`(async()=>{const { parseLRC } = await import('/js/lyrics.js');
        return parseLRC('[00:01.00]第一句中文\\n[00:02.00]第二句中文').length;})()`);
      check('S38 双语:同语种相邻行不合并', same === 2, String(same));
      const plain = await ev(`(async()=>{const { parsePlainLyric } = await import('/js/lyrics.js');
        const r = parsePlainLyric('English one\\n中文一\\nEnglish two\\n中文二');
        return { n: r.length, t0: r[0]?.trans, time0: r[0]?.time };})()`);
      check('S38 无时间轴歌词:按「原文/译文交替」静态配对', plain?.n === 2 && plain.t0 === '中文一' && plain.time0 === null,
        JSON.stringify(plain));
      const dom = await ev(`(async()=>{
        const { LyricsView } = await import('/js/lyrics.js');
        const body = document.getElementById('lyric-body');
        const save = body.innerHTML;
        const v = new LyricsView({ title: document.getElementById('lyric-title'), body, onSeek(){}, toast(){} });
        v.lines = [{ time: 1, text: 'Original line', trans: '译文一行' }, { time: 5, text: 'Second line' }];
        v._renderLines();
        const rows = document.querySelectorAll('#lyric-body .lyric-line');
        const tr = rows[0]?.querySelector('.lyric-trans');
        const ok = rows.length === 2 && !!tr && tr.textContent === '译文一行' && rows[1]?.querySelector('.lyric-trans') == null;
        body.innerHTML = save;
        return { ok, rows: rows.length, tr: tr ? tr.textContent : null };
      })()`);
      check('S38 歌词抽屉:译文渲染在原句下方,无译文的行不带', dom?.ok === true, JSON.stringify(dom));
    });

    // 通用轮询 helper:S39/S40 需要外层这一份(S23/S12c 段内各有局部同名实现,互不影响)
    const poll2 = async (expr, timeout = 4000, interval = 300) => {
      const t0 = Date.now();
      while (Date.now() - t0 < timeout) {
        try { const v = await ev(expr); if (v) return v; } catch { /* 页面重载中 */ }
        await sleep(interval);
      }
      return null;
    };

    // S39 AI 歌词翻译(2026-11-06 先生要求):酷狗接口不给译文的外文歌,按需调本地服务 → LLM。
    // 全部断言不联网(fetch 打桩 + 纯函数判据);真实调用需要服务端配 REKG_LLM_KEY,只能真机验。
    await step('S39', async () => {
      const btn = await ev(`(()=>{const b=document.getElementById('lyric-trans-btn');
        return {exists:!!b, on:b?.classList.contains('on'), text:b?.textContent};})()`);
      check('S39 「译」按钮在歌词抽屉头且默认关闭',
        btn?.exists === true && btn.text === '译' && btn.on === false, JSON.stringify(btn));
      // 打桩 /api/llm-key 让「译」认为密钥已配置(未配置时会弹设置窗,那是 S40 的事)
      await ev(`(()=>{window.__realFetch = window.fetch;
        window.fetch = (u, o) => String(u).includes('/api/llm-key')
          ? Promise.resolve({ json: async () => ({ ok:true, configured:true, masked:'sk-te****test', source:'file' }) })
          : window.__realFetch(u, o);
        return true;})()`);
      await ev("document.getElementById('lyric-trans-btn').click()");
      const st = await poll2(`(()=>{const s=JSON.parse(localStorage.getItem('vmp.lyricTrans.v1')||'{}');
        return s.on === true ? {on:s.on, cls:document.getElementById('lyric-trans-btn').classList.contains('on')} : null;})()`, 4000);
      check('S39 点开:开关落盘 + 按钮点亮', st?.on === true && st.cls === true, JSON.stringify(st));
      const stub = await ev(`(async()=>{
        const { translateLines, getCached, clearCached } = await import('/js/translate.js');
        const real = window.fetch;
        window.fetch = async () => ({ json: async () => ({ ok:true, translations:['译文一','译文二'] }) });
        let r;
        try { r = await translateLines({ hash: '__t39__', name:'x', artists:'y' }, ['Line A','Line B']); }
        finally { window.fetch = real; }
        const cached = getCached('__t39__');
        clearCached('__t39__');
        return { ok:r?.ok, first:r?.translations?.[0], cached:cached?.length, after:getCached('__t39__') };
      })()`);
      check('S39 链路:译文回填并写入按曲目 hash 的缓存',
        stub?.ok === true && stub.first === '译文一' && stub.cached === 2 && stub.after === null, JSON.stringify(stub));
      const need = await ev(`(async()=>{const { needsTranslation } = await import('/js/translate.js');
        return { zh: needsTranslation(['第一句中文','第二句中文','第三句中文']),
                 jp: needsTranslation(['水面を覗き込んだ','１人きりの夏の日']),
                 en: needsTranslation(['There aint no gold','In this river']) };})()`);
      check('S39 判据:中文歌不翻,日文/英文要翻',
        need?.zh === false && need.jp === true && need.en === true, JSON.stringify(need));
      // 收尾:恢复 fetch、关掉开关并清掉测试写入
      await ev("if (window.__realFetch) { window.fetch = window.__realFetch; delete window.__realFetch; } true");
      await ev("document.getElementById('lyric-trans-btn').click()");
      await ev("localStorage.removeItem('vmp.lyricTrans.v1')");
      await ev("document.getElementById('lyric-trans-btn').classList.remove('on')");
    });

    // S40 AI 翻译密钥设置(2026-11-06 先生要求):客户端内可配密钥,没密钥时点「译」直接给设置位置。
    // 不写真实密钥:全部靠 fetch 打桩,绝不碰用户机器上的 %APPDATA%\REKG\llm-key.txt。
    await step('S40', async () => {
      const base = await ev(`(()=>({ modal: !!document.getElementById('llm-modal'),
        open: document.getElementById('llm-modal')?.classList.contains('open') === true,
        marker: window.__APP_LLM_MODAL,
        hasInput: !!document.getElementById('llm-key-input'),
        inputType: document.getElementById('llm-key-input')?.type }))()`);
      check('S40 密钥弹窗存在、默认关闭、有密码输入框',
        base?.modal === true && base.open === false && base.marker === '0' && base.hasInput === true && base.inputType === 'password',
        JSON.stringify(base));

      // 打桩「未配置」→ 点「译」应弹设置窗,且开关不被打开
      // 前置:把上一段可能残留的翻译开关/失败态清干净(S39 收尾的点击在真实无 key 时会走「弹设置窗」分支)
      await ev(`(async()=>{
        const t = await import('/js/translate.js');
        t.setTransOn(false);
        const u = await import('/js/ui.js');
        u.lyricsView.transError = '';
        document.getElementById('lyric-trans-btn').classList.remove('on');
        window.__realFetch = window.fetch;
        window.fetch = (u2, o) => String(u2).includes('/api/llm-key')
          ? Promise.resolve({ json: async () => ({ ok:true, configured:false, masked:'', source:'' }) })
          : window.__realFetch(u2, o);
        localStorage.removeItem('vmp.lyricTrans.v1');
        return true;})()`);
      await ev("document.getElementById('lyric-trans-btn').click()");
      const noKey = await poll2(`(()=>{const m=document.getElementById('llm-modal');
        if (!m.classList.contains('open')) return null;
        const s = JSON.parse(localStorage.getItem('vmp.lyricTrans.v1')||'{}');
        return { open:true, marker:window.__APP_LLM_MODAL, transOn:s.on===true,
                 status:(document.getElementById('llm-status')?.textContent||'').length>0 };})()`, 4000);
      check('S40 未配置密钥:点「译」弹设置窗而不是直接开开关',
        noKey?.open === true && noKey.marker === '1' && noKey.transOn === false && noKey.status === true,
        JSON.stringify(noKey));

      // 关闭:✕ 与 Esc 都要能关
      await ev("document.getElementById('llm-close').click()");
      const closedByX = await poll2(`document.getElementById('llm-modal').classList.contains('open') === false && window.__APP_LLM_MODAL === '0'`, 3000);
      await ev("document.getElementById('lyric-trans-btn').click()");
      await poll2(`document.getElementById('llm-modal').classList.contains('open') === true`, 3000);
      await ev(`(()=>{document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
        window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); return true;})()`);
      const closedByEsc = await poll2(`document.getElementById('llm-modal').classList.contains('open') === false`, 3000);
      check('S40 ✕ 与 Esc 都能关闭弹窗', closedByX === true && closedByEsc === true, JSON.stringify({ closedByX, closedByEsc }));

      // 恢复真实 fetch 后读接口:只回掩码,绝不回明文
      await ev("if (window.__realFetch) { window.fetch = window.__realFetch; delete window.__realFetch; } true");
      const api = await ev(`(async()=>{const r=await fetch('/api/llm-key',{headers:{Accept:'application/json'}});
        const d=await r.json();
        return { ok:d.ok, hasConfigured: typeof d.configured === 'boolean',
                 masked: typeof d.masked === 'string', src: d.source ?? null,
                 leaksPlain: typeof d.key === 'string' && d.key.length > 0 };})()`);
      check('S40 GET /api/llm-key 只回掩码状态,不回明文',
        api?.ok === true && api.hasConfigured === true && api.masked === true && api.leaksPlain === false,
        JSON.stringify(api));

      await ev("localStorage.removeItem('vmp.lyricTrans.v1')");
    });

    // S41 「点了译也不翻」回归(2026-11-07 先生反馈):酷狗的英文署名行被误配成译文,
    // 再叠加「有任一行译文就整首跳过」,导致韩文/英文歌整首不翻。三处一起钉住。
    await step('S41', async () => {
      const pair = await ev(`(async()=>{
        const { parseLRC } = await import('/js/lyrics.js');
        const real = parseLRC(['[00:01.00]There aint no gold','[00:03.00]并没有宝藏','[00:05.00]In this river','[00:07.00]在这条河里'].join('\\n'));
        const kr = parseLRC(['[00:00.00]FAKE LOVE - BTS (防弹少年团)','[00:00.20]Produced by：Pdogg','[00:00.40]Piano by：Hen','[00:02.00]날카로운 말도','[00:04.00]모두 다 삼켜버려'].join('\\n'));
        return { realLines: real.length, realTrans: real.filter(l=>l.trans).length,
                 krTrans: kr.filter(l=>l.trans).length,
                 creditLeft: kr.some(l=>/by\\s*[:：]/i.test(l.text)),
                 krText: kr.map(l=>l.text) };})()`);
      check('S41 真双语仍配对(英→中 4 行 → 2 行且带译文)',
        pair?.realLines === 2 && pair.realTrans === 2, JSON.stringify(pair));
      check('S41 英文署名行不再被误配成译文,并从歌词区过滤',
        pair?.krTrans === 0 && pair.creditLeft === false, JSON.stringify(pair));

      // 覆盖率判据:只剩 1 行残留译文时,不能因此整首跳过,要把空缺补齐
      const fill = await ev(`(async()=>{
        const { LyricsView } = await import('/js/lyrics.js');
        const { setTransOn } = await import('/js/translate.js');
        setTransOn(true);
        const real = window.fetch;
        window.fetch = async (u, o) => String(u).includes('/api/translate')
          ? { json: async () => ({ ok:true, translations:['甲','乙','丙'] }) }
          : real(u, o);
        const v = new LyricsView({ title: document.createElement('div'), body: document.createElement('div'), onSeek(){}, toast(){} });
        v.songHash = 's41'; v.song = { hash: 's41', name:'t', artists:'a' };
        v.lines = [ { time:0, text:'Produced by：Pdogg', trans:'垃圾译文' },
                    { time:2, text:'날카로운 말도' }, { time:4, text:'모두 다 삼켜버려' } ];
        let r;
        try { r = await v._maybeTranslate(v.song); } finally { window.fetch = real; }
        const n = v.lines.filter(l=>l.trans).length;
        localStorage.removeItem('vmp.lyricTrans.v1');
        return { trans: n, kept: v.lines[0].trans, err: v.transError || '' };})()`);
      check('S41 只剩 1 行译文时仍会补译(覆盖率判据,不再 some() 一刀切)',
        fill?.trans === 3 && fill.kept === '垃圾译文' && fill.err === '', JSON.stringify(fill));
    });

    // S42 搜索相关性(2026-11-07 先生反馈「不按最相关排」):歌名检索通道优先 + 客户端重排。
    // 纯函数级,不联网:只验打分与排序规则,真实上行次数由人工抽查。
    await step('S42', async () => {
      const r = await ev(`(async()=>{
        const { rankByRelevance } = await import('/js/api.js');
        const base = [
          { hash:'a', name:'Window', artists:'Galdive' },
          { hash:'b', name:'I GOT YOU', artists:'TWICE' },
          { hash:'c', name:'The Story Unfolds', artists:'Sdorica' },
          { hash:'d', name:'the story unfolds (Live)', artists:'X' },
          { hash:'e', name:'Story', artists:'the unfolds band' },
        ];
        const s1 = rankByRelevance(base, 'the story unfolds').map(s=>s.hash);
        // 全角/空格/大小写的等价性
        const s2 = rankByRelevance([{hash:'x',name:'告白气球',artists:'周杰伦'},{hash:'y',name:'告白',artists:'某人'}], '　告白气球 ').map(s=>s.hash);
        // 歌手命中
        const s3 = rankByRelevance([{hash:'p',name:'晴天',artists:'周杰伦'},{hash:'q',name:'其他歌',artists:'别人'}], '周杰伦').map(s=>s.hash);
        // 不命中的不丢
        const s4 = rankByRelevance(base, 'zzzz-not-exist').length;
        return { s1, s2, s3, s4, n: base.length };})()`);
      check('S42 精确歌名排第一(前缀/全等优先于无关项)',
        Array.isArray(r?.s1) && (r.s1[0] === 'c' || r.s1[0] === 'd') && r.s1.indexOf('a') > 0, JSON.stringify(r?.s1));
      check('S42 全角空格与大小写不影响命中', JSON.stringify(r?.s2) === '["x","y"]', JSON.stringify(r?.s2));
      check('S42 歌手命中可召回 / 完全不命中时不丢结果', r?.s3?.[0] === 'p' && r?.s4 === 5, JSON.stringify({ s3: r?.s3, s4: r?.s4 }));
    });

    // S43 面板左右拉伸(2026-11-16 先生要求):歌词页与抽屉页都能拖左边缘改宽,
    // 上限 = 默认宽(左边界不再往左),下限 = 默认的一半;拖拽时实时回流,松手落盘。
    await step('S43', async () => {
      const zones = await ev(`(()=>{const pick=(id)=>{const p=document.getElementById(id);
        if(!p) return null; const st=getComputedStyle(p,'::before');
        return {cursor:st.cursor, w:st.width}};
        return {lyric:pick('lyric-drawer'), drawer:pick('right-drawer')};})()`);
      check('S43 两个面板都有左边缘拖拽热区(col-resize)',
        zones?.lyric?.cursor === 'col-resize' && zones?.drawer?.cursor === 'col-resize', JSON.stringify(zones));

      const drag = await ev(`(async()=>{
        const panel=document.getElementById('lyric-drawer');
        const closeLater = !panel.classList.contains('open');
        if (closeLater) { document.getElementById('lyric-toggle').click(); await new Promise(r=>setTimeout(r,420)); }
        // 统一从默认宽度起测,避免上次拖拽的残留宽度影响期望值
        panel.style.setProperty('--panel-w','380px');
        localStorage.removeItem('vmp.panelWidths.v1');
        await new Promise(r=>requestAnimationFrame(()=>r()));
        const r0=panel.getBoundingClientRect();
        const y=Math.round(r0.top+60);
        const before=Math.round(r0.width);
        const down=(x)=>panel.dispatchEvent(new PointerEvent('pointerdown',{clientX:x,clientY:y,button:0,bubbles:true}));
        const move=(x)=>window.dispatchEvent(new PointerEvent('pointermove',{clientX:x,clientY:y,bubbles:true}));
        const up=(x)=>window.dispatchEvent(new PointerEvent('pointerup',{clientX:x,clientY:y,bubbles:true}));
        down(r0.left+2);
        move(r0.left-120);                        // 往左拖:应被上限挡住
        const atMax=Math.round(panel.getBoundingClientRect().width);
        move(r0.left+102);                        // 往右拖 100px:应实时收窄
        const narrowed=Math.round(panel.getBoundingClientRect().width);
        const liveCls=panel.classList.contains('resizing');
        move(r0.left+1200);                       // 拖过头:应钳在下限(默认的一半)
        const atMin=Math.round(panel.getBoundingClientRect().width);
        up(r0.left+1200);
        const clsAfter=panel.classList.contains('resizing') || document.body.classList.contains('panel-resizing');
        const stored=JSON.parse(localStorage.getItem('vmp.panelWidths.v1')||'{}');
        const marker=window.__APP_PANEL_LYRIC;
        // 收尾:恢复默认宽并清掉本次落盘,免得影响后续断言
        panel.style.setProperty('--panel-w','380px');
        localStorage.removeItem('vmp.panelWidths.v1');
        window.__APP_PANEL_LYRIC='380';
        if (closeLater) { document.getElementById('lyric-close').click(); await new Promise(r=>setTimeout(r,320)); }
        return {before,atMax,narrowed,atMin,liveCls,clsAfter,stored:stored.lyric,marker};
      })()`);
      check('S43 拖左边缘:往左不增宽、往右实时收窄、拖过头钳在默认的一半',
        drag?.atMax === drag?.before && drag.narrowed === drag.before - 100 && drag.atMin === Math.round(drag.before / 2) && drag.liveCls === true,
        JSON.stringify(drag));
      check('S43 松手落盘 + 拖拽态清理干净',
        drag?.stored === Math.round(drag.before / 2) && drag.marker === String(Math.round(drag.before / 2)) && drag.clsAfter === false,
        JSON.stringify(drag));
    });

    // S44 桌词颜色 + 译文大小(2026-11-19 先生要求):视觉面板「桌词」组新增「歌词颜色」「译文颜色」
    // 两个原生取色器与「译文大小」滑杆;值随快照广播给桌词小窗(小窗写 --lyric-primary /
    // --dl-trans-color / --dl-trans-size 三个 CSS 变量),并落盘 vmp.fx.v1。
    await step('S44', async () => {
      await openDrawer();
      await ev("document.querySelector('.drawer-tab-btn[data-tab=visual]').click()");
      await poll("!document.getElementById('visual-pane').hidden", 3000);
      const ctrls = await ev(`(()=>{
        const q=(id)=>document.getElementById(id);
        const dlGroup=[...document.querySelectorAll('#visual-pane .fx-group')]
          .find(g=>g.querySelector('.fx-group-head')?.textContent==='桌词');
        return { size:!!q('fx-transFontSize'), lyric:!!q('fx-lyricColor'), trans:!!q('fx-transColor'),
                 lyricType:q('fx-lyricColor')?.type, transType:q('fx-transColor')?.type,
                 scope:!!q('fx-colorDrawer') && !!q('fx-colorFull') && !!q('fx-colorDl'),
                 inGroup:!!dlGroup?.querySelector('#fx-transFontSize') };
      })()`);
      check('S44 视觉面板「桌词」组:译文大小滑杆 + 两个取色器 + 三个配色范围开关',
        ctrls?.size === true && ctrls.lyric === true && ctrls.trans === true
        && ctrls.lyricType === 'color' && ctrls.transType === 'color'
        && ctrls.scope === true && ctrls.inGroup === true,
        JSON.stringify(ctrls));

      const applied = await ev(`(async()=>{
        const fx = await import('/js/fx.js');
        fx.setFx('transFontSize', 22);
        fx.setFx('lyricColor', '#ffcc00');
        fx.setFx('transColor', '#00ffcc');
        await new Promise(r=>setTimeout(r,450)); // 写盘防抖 300ms
        const cur = fx.getFx();
        const saved = JSON.parse(localStorage.getItem('vmp.fx.v1')||'{}');
        return { s:cur.transFontSize, l:cur.lyricColor, t:cur.transColor,
                 saved:{ s:saved.transFontSize, l:saved.lyricColor, t:saved.transColor } };
      })()`);
      check('S44 设值生效并落盘 vmp.fx.v1',
        applied?.s === 22 && applied.l === '#ffcc00' && applied.t === '#00ffcc'
        && applied.saved.s === 22 && applied.saved.l === '#ffcc00' && applied.saved.t === '#00ffcc',
        JSON.stringify(applied));

      const clamp = await ev(`(async()=>{
        const fx = await import('/js/fx.js');
        fx.setFx('transFontSize', 999); const hi = fx.getFx().transFontSize; // 钳到 28
        fx.setFx('transFontSize', 0);   const lo = fx.getFx().transFontSize; // 钳到 12
        fx.setFx('lyricColor', 'not-a-color'); const bad = fx.getFx().lyricColor; // 非法 → 回退默认色
        fx.setFx('transFontSize', 16); fx.setFx('lyricColor', '#f6fdff'); fx.setFx('transColor', '#a8f6ff');
        await new Promise(r=>setTimeout(r,450));
        return { hi, lo, bad, back:{ s:fx.getFx().transFontSize, l:fx.getFx().lyricColor } };
      })()`);
      check('S44 归一化:字号钳在 12–28、非法颜色回退默认色',
        clamp?.hi === 28 && clamp.lo === 12 && clamp.bad === '#f6fdff'
        && clamp.back.s === 16 && clamp.back.l === '#f6fdff', JSON.stringify(clamp));

      // 配色作用范围:勾上写 <html> 变量(抽屉/全屏各自一份),取消勾选 removeProperty → 回退原色
      const scope = await ev(`(async()=>{
        const fx = await import('/js/fx.js');
        fx.setFx('lyricColor', '#ff3366');
        fx.setFx('transColor', '#33ff66');
        fx.setFx('colorDrawer', true);
        fx.setFx('colorFull', true);
        fx.setFx('colorDl', false);
        await new Promise(r=>setTimeout(r,80));
        const cs = getComputedStyle(document.documentElement);
        const act = document.querySelector('.lyric-line.active');
        return {
          drawer: cs.getPropertyValue('--lyric-drawer-color').trim(),
          drawerTrans: cs.getPropertyValue('--lyric-drawer-trans').trim(),
          full: cs.getPropertyValue('--lyric-full-color').trim(),
          activeColor: act ? getComputedStyle(act).color : null,
        };
      })()`);
      const restored = await ev(`(async()=>{
        const fx = await import('/js/fx.js');
        fx.setFx('colorDrawer', false);
        fx.setFx('colorFull', false);
        fx.setFx('colorDl', true);
        fx.setFx('lyricColor', '#f6fdff');
        fx.setFx('transColor', '#a8f6ff');
        await new Promise(r=>setTimeout(r,450));
        const st = document.documentElement.style;
        const act = document.querySelector('.lyric-line.active');
        return {
          drawer: st.getPropertyValue('--lyric-drawer-color'),
          full: st.getPropertyValue('--lyric-full-color'),
          activeColor: act ? getComputedStyle(act).color : null,
          saved: (JSON.parse(localStorage.getItem('vmp.fx.v1')||'{}').colorDl),
        };
      })()`);
      check('S44 配色范围:勾选写入变量并染色、取消后移除并回退原色',
        scope?.drawer === '#ff3366' && scope.drawerTrans === '#33ff66' && scope.full === '#ff3366'
        && (!scope.activeColor || scope.activeColor === 'rgb(255, 51, 102)')
        && restored?.drawer === '' && restored.full === '' && restored.saved === true
        && (!restored.activeColor || restored.activeColor !== 'rgb(255, 51, 102)'),
        JSON.stringify({ scope, restored }));
    });

    // S45 场景壁纸(Wallpaper Engine .pkg,2026-11 接入):视觉面板「壁纸文件」组点「壁纸库…」
    // 入口 → 画廊(缩略图网格,2026-12 起与工坊视频混排)→ 点选场景后用 iframe(/scene-wallpaper.html)
    // + WebWallGL 实时渲染;隐藏窗口暂停、清除后 iframe 整块回收。本机没装 WE 时跳过(不伪造通过)。
    await step('S45', async () => {
      const inv = await ev(`fetch('/api/we/inventory').then(r=>r.json())
        .then(d=>({ok:d.ok,found:!!d.found,sceneCount:(d.items||[]).filter(i=>i.type==='scene').length,first:(d.items||[]).find(i=>i.type==='scene')||null}))`);
      if (!inv?.ok || !inv.sceneCount) {
        console.log(`SKIP  S45 场景壁纸(本机未检测到工坊场景:${JSON.stringify(inv)})`);
        return;
      }
      await openDrawer();
      await ev("document.querySelector('.drawer-tab-btn[data-tab=visual]').click()");
      await poll("!document.getElementById('visual-pane').hidden", 3000);
      const entry = await ev("!!document.getElementById('wp-scene-pick')");
      await ev("document.getElementById('wp-scene-pick')?.click()");
      const opened = await poll("document.getElementById('wp-scene-modal')?.classList.contains('open')===true", 6000, 300);
      const grid = await poll("document.querySelectorAll('#wp-scene-grid .wp-scene-item').length>0", 20000, 500);
      const gridInfo = await ev(`(()=>{
        const items=[...document.querySelectorAll('#wp-scene-grid .wp-scene-item')];
        return { n:items.length, img:items.filter(b=>b.querySelector('img')?.getAttribute('src')).length,
                 status:document.getElementById('wp-scene-status')?.textContent||'' };
      })()`);
      check('S45 场景壁纸入口:视觉面板按钮 + 画廊打开且缩略图铺满',
        entry === true && opened === true && grid === true && gridInfo.n > 0 && gridInfo.img > 0,
        JSON.stringify({ entry, opened, grid, ...gridInfo }));

      // 点第一张 → 应用;iframe 的出现是配置落盘的直接证据
      // 点第一张场景(画廊自 2026-12 起场景/视频混排,必须按类型选,否则可能点到视频)
      const clicked = await ev(`(()=>{const b=[...document.querySelectorAll('#wp-scene-grid .wp-scene-item')]
        .find(x=>x.dataset.type==='scene'); if(!b) return null; const t=b.dataset.title; b.click(); return t;})()`);
      const hasFrame = await poll("!!document.querySelector('.wallpaper-scene')", 8000, 300);
      const frameInfo = await ev(`(()=>{const f=document.querySelector('.wallpaper-scene');
        return f ? { src:f.getAttribute('src')||'', inLayer:!!f.closest('#wallpaper-layer'),
                     type:JSON.parse(localStorage.getItem('vmp.wallpaper.v1')||'{}').type||'' } : null;})()`);
      check('S45 选中后面板内出现场景 iframe(src 指向场景宿主、配置落盘为 scene)',
        hasFrame === true && !!frameInfo && frameInfo.inLayer === true
        && /\/scene-wallpaper\.html\?token=/.test(frameInfo.src) && frameInfo.type === 'scene',
        JSON.stringify({ clicked, frameInfo }));

      // 真实出帧:引擎 phase 到 live 且 canvas 抓图非空白(纯黑 JPEG 只有 1~2KB,真画面远大于此)
      const live = await poll("window.__APP_WALLPAPER_API.sceneState().phase==='live'", 90000, 1000);
      const cap = await ev(`(()=>{const f=document.querySelector('.wallpaper-scene');
        try{ return f?.contentWindow?.__wp?.capture(240) || null; }catch(e){ return null; }})()`);
      check('S45 WebWallGL 真出帧(phase=live 且 canvas 非空白)',
        live === true && typeof cap === 'string' && cap.startsWith('data:image') && cap.length > 8000,
        `live=${live} capLen=${typeof cap === 'string' ? cap.length : String(cap)}`);

      // 生命周期:隐藏暂停(省 GPU)/ 恢复续跑
      await ev('window.__APP_LIFECYCLE_API?.hide?.()');
      const paused = await poll("window.__APP_WALLPAPER_API.sceneState().paused===true", 6000, 300);
      await ev('window.__APP_LIFECYCLE_API?.show?.()');
      const resumed = await poll("window.__APP_WALLPAPER_API.sceneState().paused===false", 10000, 300);
      // 清除壁纸 → iframe 必须整块移除(WebGL 上下文回收,否则连切几次就黑屏)
      await ev('window.__APP_WALLPAPER_API.clearWallpaper()');
      const cleared = await poll("!document.querySelector('.wallpaper-scene')", 4000, 300);
      const after = await ev(`({ iframe:!!document.querySelector('.wallpaper-scene'),
        marker:window.__APP_WALLPAPER||'', type:JSON.parse(localStorage.getItem('vmp.wallpaper.v1')||'{}').type||'' })`);
      check('S45 生命周期暂停/恢复 + 清除后 iframe 回收',
        paused === true && resumed === true && cleared === true && after.iframe === false,
        JSON.stringify({ paused, resumed, cleared, after }));
    });

    // S49 工坊视频壁纸(2026-12 接入):Wallpaper Engine 视频类 project.json 与场景同柜展出。
    // ① 清单 video 条目带 token/file ② 画廊混排 + 「视频」角标 ③ 点选 → #wallpaper-video
    // src 指向 /api/we/files(Range)、配置落盘 type=wevideo ④ 真解码 ⑤ 生命周期挂起/恢复 ⑥ 清除回收
    await step('S49', async () => {
      const inv = await ev(`fetch('/api/we/inventory').then(r=>r.json())
        .then(d=>({ok:d.ok,found:!!d.found,
                   videoCount:(d.items||[]).filter(i=>i.type==='video').length,
                   sceneCount:(d.items||[]).filter(i=>i.type==='scene').length,
                   first:(d.items||[]).find(i=>i.type==='video')||null}))`);
      if (!inv?.ok || !inv.videoCount) {
        console.log(`SKIP  S49 工坊视频壁纸(本机未检测到视频项目:${JSON.stringify(inv)})`);
        return;
      }
      check('S49 清单:视频项目带目录 token + 主文件相对路径(与场景同一围栏)',
        !!inv.first?.token && !!inv.first?.file && /\.(mp4|webm|mkv|m4v|mov)$/i.test(inv.first.file),
        JSON.stringify({ title: inv.first?.title, file: inv.first?.file, hasToken: !!inv.first?.token }));

      await openDrawer();
      await ev("document.querySelector('.drawer-tab-btn[data-tab=visual]').click()");
      await poll("!document.getElementById('visual-pane').hidden", 3000);
      await ev("document.getElementById('wp-scene-pick')?.click()");
      await poll("document.getElementById('wp-scene-modal')?.classList.contains('open')===true", 6000, 300);
      const grid = await poll("document.querySelectorAll('#wp-scene-grid .wp-scene-item').length>0", 20000, 500);
      const mix = await ev(`(()=>{
        const items=[...document.querySelectorAll('#wp-scene-grid .wp-scene-item')];
        const vids=items.filter(b=>b.dataset.type==='video');
        return { n:items.length, vids:vids.length,
                 scenes:items.filter(b=>b.dataset.type==='scene').length,
                 badge:vids[0]?.querySelector('.wp-scene-badge')?.textContent||'',
                 img:vids.filter(b=>b.querySelector('img')?.getAttribute('src')).length,
                 status:document.getElementById('wp-scene-status')?.textContent||'' };
      })()`);
      check('S49 画廊:场景与视频混排、视频条目带「视频」角标与缩略图',
        grid === true && mix.n > 0 && mix.vids > 0 && mix.badge === '视频'
        && /视频 \d+/.test(mix.status), JSON.stringify(mix));

      // 点选第一个视频条目 → <video> 拿 /api/we/files 地址,配置落盘
      const picked = await ev(`(()=>{const b=[...document.querySelectorAll('#wp-scene-grid .wp-scene-item')]
        .find(x=>x.dataset.type==='video'); if(!b) return null; const t=b.dataset.title; b.click(); return t;})()`);
      const attached = await poll(`(()=>{const v=document.getElementById('wallpaper-video');
        return !v.hidden && /^\\/api\\/we\\/files\\//.test(v.getAttribute('src')||'');})()`, 8000, 300);
      const vInfo = await ev(`(()=>{const v=document.getElementById('wallpaper-video');
        return { src:v.getAttribute('src')||'', hidden:v.hidden, muted:v.muted,
                 inLayer:!!v.closest('#wallpaper-layer'),
                 cfg:JSON.parse(localStorage.getItem('vmp.wallpaper.v1')||'{}'),
                 marker:window.__APP_WALLPAPER||'' };})()`);
      check('S49 套用:视频元素接管壁纸层、src 指向 /api/we/files、配置落盘 wevideo',
        attached === true && vInfo.inLayer === true && vInfo.muted === true
        && vInfo.cfg.type === 'wevideo' && vInfo.marker === 'wevideo'
        && vInfo.cfg.token && vInfo.cfg.weFile && vInfo.cfg.weFile === inv.first.file,
        JSON.stringify({ picked, ...vInfo, cfg: { type: vInfo.cfg.type, weFile: vInfo.cfg.weFile } }));

      // 真解码:readyState 够 + duration > 0(Range 流能一直播,不是一张静态封面)
      const decoded = await poll(`(()=>{const v=document.getElementById('wallpaper-video');
        return v.readyState>=1 && Number.isFinite(v.duration) && v.duration>0;})()`, 30000, 500);
      const dur = await ev("(()=>{const v=document.getElementById('wallpaper-video');return {d:v.duration,rs:v.readyState,paused:v.paused};})()");
      check('S49 解码:视频元数据可读且时长 > 0(按需 Range 拉流)',
        decoded === true && dur?.d > 0, JSON.stringify(dur));

      // 生命周期:隐藏 → 暂停并摘 src 释放解码器;恢复 → 重建 src
      await ev('window.__APP_LIFECYCLE_API?.hide?.()');
      const suspended = await poll(`(()=>{const v=document.getElementById('wallpaper-video');
        return v.paused && !v.getAttribute('src');})()`, 6000, 300);
      await ev('window.__APP_LIFECYCLE_API?.show?.()');
      const resumed = await poll(`(()=>{const v=document.getElementById('wallpaper-video');
        return /^\\/api\\/we\\/files\\//.test(v.getAttribute('src')||'');})()`, 10000, 300);
      check('S49 生命周期:隐藏挂起(暂停+摘 src)、恢复重建地址',
        suspended === true && resumed === true, `suspended=${suspended} resumed=${resumed}`);

      // 清除 → src 摘除、配置回 none
      await ev('window.__APP_WALLPAPER_API.clearWallpaper()');
      const cleared = await poll("!document.getElementById('wallpaper-video').getAttribute('src')", 4000, 300);
      const after = await ev(`({ marker:window.__APP_WALLPAPER||'',
        type:JSON.parse(localStorage.getItem('vmp.wallpaper.v1')||'{}').type||'' })`);
      check('S49 清除:视频源释放、配置回 none',
        cleared === true && after.type === 'none', JSON.stringify(after));
    });

    // S46 抽屉标签收纳 + 导航归属(2026-11-25 先生要求「优化抽屉 UI 与跳转逻辑」):
    // ①搜索区只在「浏览」页显示(队列/视觉/设置下 display:none,把高度还给内容)
    // ②进子页时父导航项保留弱指示(.parent-active),四个标签不再「全灭」
    // ③Ctrl+B 开合面板(Notion/shadcn 默认手势)
    // ④沉浸页 Esc 先退回上一层,再按一次才关面板
    await step('S46', async () => {
      await openDrawer();
      await ev("document.querySelector('.drawer-tab-btn[data-tab=browse]').click()"); // 前置:上一段可能停在视觉页
      const searchShown = await ev("getComputedStyle(document.querySelector('.drawer-search')).display");
      check('S46 收纳:浏览页搜索区可见', searchShown !== 'none', searchShown);

      await ev("document.querySelector('.drawer-tab-btn[data-tab=queue]').click()");
      const qHide = await ev(`({ tab:document.getElementById('right-drawer').dataset.tab,
        search:getComputedStyle(document.querySelector('.drawer-search')).display,
        user:!!document.querySelector('.drawer-user') && getComputedStyle(document.querySelector('.drawer-user')).display })`);
      check('S46 收纳:切队列后搜索区隐藏、账号卡保留(登录入口常驻)',
        qHide?.tab === 'queue' && qHide.search === 'none' && qHide.user !== 'none', JSON.stringify(qHide));

      await ev("document.querySelector('.drawer-tab-btn[data-tab=visual]').click()");
      const vHide = await ev("getComputedStyle(document.querySelector('.drawer-search')).display");
      await ev("document.querySelector('.drawer-tab-btn[data-tab=settings]').click()");
      const sHide = await ev("getComputedStyle(document.querySelector('.drawer-search')).display");
      check('S46 收纳:视觉/设置页同样收起搜索区', vHide === 'none' && sHide === 'none', `${vHide}/${sHide}`);

      await ev("document.querySelector('.drawer-tab-btn[data-tab=browse]').click()");
      check('S46 收纳:切回浏览后搜索区恢复',
        (await ev("getComputedStyle(document.querySelector('.drawer-search')).display")) !== 'none');

      // ② 父级弱指示:进榜单歌曲页(子页)时 rank 导航项 parent-active 而非 active
      await ev("document.querySelector('.nav-item[data-view=rank]').click()");
      await poll("document.querySelectorAll('#main .card').length > 0", 15000);
      const topLevel = await ev(`(()=>{const b=document.querySelector('.nav-item[data-view=rank]');
        return { active:b.classList.contains('active'), parent:b.classList.contains('parent-active') };})()`);
      check('S46 导航:顶级页时主项 active、无 parent-active',
        topLevel?.active === true && topLevel?.parent === false, JSON.stringify(topLevel));
      const hasCard = await ev("!!document.querySelector('#main .card')");
      if (!hasCard) { check('S46 导航:榜单卡片可用(本段前置)', false, '榜单无卡片'); return; }
      await ev("document.querySelector('#main .card').click()");
      const subLoaded = await poll("!!document.querySelector('#main .back-btn')", 15000);
      if (!subLoaded) { check('S46 导航:榜单歌曲页可进(本段前置)', false, '未出现返回键'); return; }
      const subLevel = await ev(`(()=>{const b=document.querySelector('.nav-item[data-view=rank]');
        return { active:b.classList.contains('active'), parent:b.classList.contains('parent-active') };})()`);
      check('S46 导航:进子页后父项只留弱指示(.parent-active,不再整块高亮)',
        subLevel?.active === false && subLevel?.parent === true, JSON.stringify(subLevel));
      check('S46 导航:子页没有让四个标签全灭(至少一项有归属)',
        (await ev("document.querySelectorAll('.nav-item.active,.nav-item.parent-active').length")) >= 1);

      // ⑤ 歌曲行 title = 完整「歌名 - 歌手」(面板可拖窄到 210px,截断时要能悬停看全)
      // 借当前所在的榜单歌曲页验证 —— 队列在本段运行时可能已被前序测试清空,不拿它当样本
      await poll("document.querySelectorAll('#main .song-row').length > 0", 15000);
      const rowTitle = await ev(`(()=>{
        const r = document.querySelector('#main .song-row');
        if (!r) return null;
        return { t:r.getAttribute('title')||'', name:(r.querySelector('.row-name')||{}).textContent||'' };})()`);
      check('S46 可读性:歌曲行 title 带完整歌名(截断可悬停看全)',
        !!rowTitle && rowTitle.t.trim().length > 0
        && rowTitle.t.includes(rowTitle.name.trim().replace(/(酷狗|网易云)$/,'').trim()),
        JSON.stringify(rowTitle));

      // ④ 沉浸页 Esc 先退一层(不直接关面板)
      await ev("document.getElementById('right-drawer').classList.contains('immersive') && true");
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      const backOne = await poll(`(()=>{const d=document.getElementById('right-drawer');
        return d.classList.contains('open') && !d.classList.contains('immersive');})()`, 3000);
      check('S46 跳转:沉浸页 Esc 先退回上一层,面板仍开着', backOne === true);
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      check('S46 跳转:再按一次 Esc 才关闭面板',
        await poll("!document.getElementById('right-drawer').classList.contains('open')", 3000));

      // ③ Ctrl+B 开合
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'b', code: 'KeyB', windowsVirtualKeyCode: 66, modifiers: 2 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'b', code: 'KeyB', windowsVirtualKeyCode: 66, modifiers: 2 });
      const openedByKey = await poll("document.getElementById('right-drawer').classList.contains('open')", 3000);
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'b', code: 'KeyB', windowsVirtualKeyCode: 66, modifiers: 2 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'b', code: 'KeyB', windowsVirtualKeyCode: 66, modifiers: 2 });
      const closedByKey = await poll("!document.getElementById('right-drawer').classList.contains('open')", 3000);
      check('S46 快捷键:Ctrl+B 开合面板', openedByKey === true && closedByKey === true,
        JSON.stringify({ openedByKey, closedByKey }));

      // ⑥ 搜索改版(2026-11-25):默认收起 → 点按钮展开 → 类型滑动胶囊 → 搜完自动收起
      await openDrawer();
      await ev("document.querySelector('.drawer-tab-btn[data-tab=browse]').click()");
      await ev("(()=>{const b=document.getElementById('drawer-search'); b.dataset.open='0'; window.__APP_SEARCH_OPEN='0'; return true;})()");
      const collapsed = await ev(`({ toggle:getComputedStyle(document.getElementById('search-toggle')).display,
        body:getComputedStyle(document.getElementById('search-body')).display })`);
      check('S46 搜索:默认收起(只剩一个搜索按钮)',
        collapsed?.toggle !== 'none' && collapsed?.body === 'none', JSON.stringify(collapsed));

      await ev("document.getElementById('search-toggle').click()");
      const expanded = await ev(`({ open:document.getElementById('drawer-search').dataset.open,
        toggle:getComputedStyle(document.getElementById('search-toggle')).display,
        body:getComputedStyle(document.getElementById('search-body')).display,
        focused:document.activeElement === document.getElementById('search-input') })`);
      check('S46 搜索:点按钮展开输入行并自动聚焦',
        expanded?.open === '1' && expanded?.toggle === 'none' && expanded?.body !== 'none' && expanded?.focused === true,
        JSON.stringify(expanded));

      const typeDefault = await ev(`(()=>{const t=document.getElementById('search-type');
        const act=[...t.querySelectorAll('.st-btn')].find(b=>b.classList.contains('active'));
        return { active:t.dataset.active, type:act?.dataset.type||'', ph:document.getElementById('search-input').placeholder };})()`);
      check('S46 搜索:类型滑动胶囊默认「歌曲」',
        typeDefault?.type === 'song' && typeDefault?.active === '0' && typeDefault.ph.includes('歌曲'),
        JSON.stringify(typeDefault));

      // 先量「歌曲」态下滑块位置,再切「歌单」等过渡结束量第二次 —— 真验证它滑了,而不是只读属性
      const indAt = async () => ev(`(()=>{const i=document.querySelector('.st-indicator').getBoundingClientRect();
        const t=document.getElementById('search-type').getBoundingClientRect();
        return { left:Math.round(i.left), width:Math.round(i.width), typeW:Math.round(t.width) };})()`);
      const indSong = await indAt();
      await ev("document.querySelector('.st-btn[data-type=playlist]').click()");
      await sleep(450); // transition 0.28s
      const indPlaylist = await indAt();
      const moved = await ev(`(()=>{const t=document.getElementById('search-type');
        return { active:t.dataset.active, ph:document.getElementById('search-input').placeholder,
                 label:document.getElementById('search-toggle-label').textContent };})()`);
      const slid = indPlaylist.left - indSong.left;
      check('S46 搜索:切「歌单」→ 高亮滑块右移 + 占位符/按钮文案跟随',
        moved?.active === '2' && moved.ph.includes('歌单') && moved.label.includes('歌单')
        && slid > indSong.width * 1.5, // 跨两格 ≈ 两倍滑块宽
        JSON.stringify({ ...moved, slid, indSong, indPlaylist }));

      await ev("document.getElementById('search-input').value = '轻音乐'");
      await ev("document.getElementById('search-btn').click()");
      const afterSearch = await poll(`document.getElementById('drawer-search').dataset.open === '0'
        && document.querySelectorAll('#main .card').length > 0`, 15000);
      check('S46 搜索:搜完自动收起(高度还给结果列表)', afterSearch === true,
        await ev("document.getElementById('drawer-search').dataset.open"));
      await ev("document.querySelector('.st-btn[data-type=song]').click()"); // 复位给后续测试
      await ev("document.getElementById('search-input').value = ''");
    });

    // S47 歌曲展示切换 + 自定义播放队列(2026-12 先生要求):
    // ①全站歌曲区(推荐/搜索/歌曲列表/队列)都有「列表 / 卡片」双段切换,偏好分区落盘 vmp.viewmode.v1
    // ②每首歌都能「加入播放队列」(按钮 = 队尾,Shift+点击 = 插入下一首),重复入队去重并提示
    // ③队列页可拖手柄排序、逐行移除;拖拽只换数组不动音频链,正在播放的歌指针不丢
    await step('S47', async () => {
      // ---------- ① 推荐页:按钮存在 + 默认卡片 ----------
      await openDrawer();
      await ev("document.querySelector('.drawer-tab-btn[data-tab=browse]').click()");
      await ev("document.querySelector('.nav-item[data-view=recommend]').click()");
      await poll("document.querySelectorAll('#main .card').length > 0", 20000);
      const init = await ev(`(()=>{
        const t=document.querySelector('#main .view-toggle');
        return { has:!!t, ctx:t?.dataset.ctx||'', mode:(window.__APP_VIEW_MODE||{}).recommend||'',
                 cards:document.querySelectorAll('#main .song-cards .song-card').length,
                 list:document.querySelectorAll('#main .song-list .song-row').length,
                 btns:document.querySelectorAll('#main .view-toggle .vt-btn').length };})()`);
      check('S47 推荐页:有「列表/卡片」双段切换,默认卡片',
        init?.has === true && init.ctx === 'recommend' && init.mode === 'card'
        && init.cards > 0 && init.list === 0 && init.btns === 2, JSON.stringify(init));

      // 切列表 → 行渲染 + 偏好落盘
      await ev("document.querySelector('#main .view-toggle .vt-btn[data-mode=list]').click()");
      const toList = await poll(`document.querySelectorAll('#main .song-list .song-row').length>0
        && document.querySelectorAll('#main .song-cards .song-card').length===0`, 4000);
      const listMode = await ev(`({ mode:(window.__APP_VIEW_MODE||{}).recommend,
        saved:JSON.parse(localStorage.getItem('vmp.viewmode.v1')||'{}').recommend,
        active:document.querySelector('#main .view-toggle .vt-btn.active')?.dataset.mode })`);
      check('S47 推荐页:切列表 → 行渲染 + 偏好落盘 vmp.viewmode.v1',
        toList === true && listMode?.mode === 'list' && listMode.saved === 'list' && listMode.active === 'list',
        JSON.stringify(listMode));

      // 切回卡片
      await ev("document.querySelector('#main .view-toggle .vt-btn[data-mode=card]').click()");
      check('S47 推荐页:再切回卡片',
        await poll("document.querySelectorAll('#main .song-cards .song-card').length>0", 4000));

      // ---------- ② 其余三处歌曲区同样有按钮 ----------
      // 队列页(上下文 queue,默认列表)—— 先垫两首进队列,空队列只渲染空态,没有标题与切换钮
      await ev(`(async()=>{const {player}=await import('/js/player.js');
        player.restoreQueue([
          {localId:'q1', local:true, name:'队列歌一', artists:'甲', duration:120},
          {localId:'q2', local:true, name:'队列歌二', artists:'乙', duration:120},
        ], 0); return true;})()`);
      await ev("document.querySelector('.drawer-tab-btn[data-tab=queue]').click()");
      await poll("document.querySelectorAll('#queue-view [data-i]').length > 0", 5000);
      const qToggle = await ev(`(()=>{const t=document.querySelector('#queue-view .view-toggle');
        return { has:!!t, ctx:t?.dataset.ctx||'', mode:(window.__APP_VIEW_MODE||{}).queue||'' };})()`);
      // 歌曲列表页(上下文 songs):借榜单歌曲页,rank 列表已在前面缓存
      await ev("document.querySelector('.drawer-tab-btn[data-tab=browse]').click()");
      await ev("document.querySelector('.nav-item[data-view=rank]').click()");
      await poll("document.querySelectorAll('#main .card').length > 0", 20000);
      await ev("document.querySelector('#main .card').click()");
      const gotRows = await poll("!!document.querySelector('#main .song-list, #main .song-cards')", 25000);
      const sToggle = await ev(`(()=>{const t=document.querySelector('#main .view-toggle');
        return { has:!!t, ctx:t?.dataset.ctx||'', mode:(window.__APP_VIEW_MODE||{}).songs||'' };})()`);
      // 搜索页(上下文 search):走一次歌曲搜索
      await ev("document.querySelector('.drawer-tab-btn[data-tab=browse]').click()");
      await openSearch();
      await ev("document.querySelector('.st-btn[data-type=song]').click()");
      await ev("document.getElementById('search-input').value = '晴天'");
      await ev("document.getElementById('search-btn').click()");
      const gotSearch = await poll("!!document.querySelector('#main .view-toggle')", 25000);
      const seToggle = await ev(`(()=>{const t=document.querySelector('#main .view-toggle');
        return { has:!!t, ctx:t?.dataset.ctx||'', mode:(window.__APP_VIEW_MODE||{}).search||'' };})()`);
      check('S47 全站覆盖:队列/歌曲列表/搜索页都有切换按钮(各记各的偏好)',
        qToggle?.has === true && qToggle.ctx === 'queue' && qToggle.mode === 'list'
        && sToggle?.has === true && sToggle.ctx === 'songs' && sToggle.mode === 'list' && gotRows === true
        && seToggle?.has === true && seToggle.ctx === 'search' && seToggle.mode === 'card' && gotSearch === true,
        JSON.stringify({ qToggle, sToggle, seToggle }));

      // ---------- ③ 加入播放队列:队尾 / 插播 / 去重 ----------
      // 用本地合成 WAV 建一个干净队列:不联网、不触发歌词请求,也不会污染后面的 S9 审计
      await mkWavFixtures();
      const seeded = await ev(`(async()=>{
        const {importFiles}=await import('/js/local-music.js');
        const {player}=await import('/js/player.js');
        const f3=new File([window.__mkWav(8,0x80)],'测试静音C.wav',{type:'audio/wav'});
        const r=await importFiles([window.__wavA, window.__wavB]);
        const extra={localId:'fakeQ3', local:true, name:'测试静音C', artists:'队列测试', duration:8};
        player.restoreQueue([...r.songs.slice(0,2), extra], 0);
        return player.getQueue().map(s=>s.name);
      })()`);
      await openDrawer();
      await ev("document.querySelector('.drawer-tab-btn[data-tab=queue]').click()");
      await poll("document.querySelectorAll('#queue-view [data-i]').length >= 3", 5000);

      // 默认入队 = 「设为下一首」:插到当前播放曲之后(2026-12 先生定调,原默认是队尾)
      await ev("document.querySelector('.drawer-tab-btn[data-tab=browse]').click()");
      await ev("document.querySelector('.nav-item[data-view=recommend]').click()");
      await poll("document.querySelectorAll('#main .song-card').length>0", 20000);
      const firstSong = await ev("document.querySelector('#main .song-card .card-name')?.textContent?.replace(/(酷狗|网易云)$/,'') || ''");
      const beforeAdd = await ev("(async()=>{const {player}=await import('/js/player.js'); return player.getQueue().length;})()");
      const beforeCur = await ev("(async()=>{const {player}=await import('/js/player.js'); return {i:player.index, name:player.getCurrent()?.name};})()");
      await ev("document.querySelector('#main .song-card .card-queue').click()");
      const added = await poll(`(async()=>{const {player}=await import('/js/player.js'); const q=player.getQueue();
        return q.length===${beforeAdd + 1} && q[${beforeCur.i} + 1].name===${JSON.stringify(firstSong)};})()`, 6000);
      check('S47 入队:卡片「加入队列」钮 → 默认设为下一首(插到当前曲之后)并提示',
        added === true && (await ev("[...document.querySelectorAll('.toast')].some(t=>t.textContent.includes('已设为下一首'))")) === true,
        `「${firstSong}」 before=${beforeAdd} cur=${beforeCur.name}`);

      // 已就在下一首位置:再点不重复占位,只提示已经是下一首
      await ev("document.querySelector('#main .song-card .card-queue').click()");
      await sleep(300);
      const dup = await ev(`(async()=>{const {player}=await import('/js/player.js');
        return { n:player.getQueue().length,
                 toast:[...document.querySelectorAll('.toast')].map(t=>t.textContent).join('|') };})()`);
      check('S47 入队:已在下一首位置 → 不重复占位,提示已经是下一首',
        dup?.n === beforeAdd + 1 && dup.toast.includes('已经是下一首'), JSON.stringify(dup));

      // 已在队列里但不在下一首:点入队钮 = 把原位置搬到下一首(不新增、不报「已在队列」)
      await ev(`(async()=>{const {player}=await import('/js/player.js');
        const q=player.getQueue(); const i=q.findIndex(s=>s.name===${JSON.stringify(firstSong)});
        if(i>=0) player.moveInQueue(i,'bottom'); return true;})()`);
      await sleep(300);
      await ev("document.querySelector('#main .song-card .card-queue').click()");
      const movedNext = await poll(`(async()=>{const {player}=await import('/js/player.js'); const q=player.getQueue();
        return q.length===${beforeAdd + 1} && q[player.index + 1]?.name===${JSON.stringify(firstSong)};})()`, 6000);
      const movedToast = await ev("[...document.querySelectorAll('.toast')].map(t=>t.textContent).join('|')");
      check('S47 入队:已在队列的歌再点入队钮 → 原位置移到下一首(不新增)',
        movedNext === true && movedToast.includes('移到下一首') && movedToast.includes(firstSong),
        JSON.stringify({ movedNext, movedToast }));
      // 此时 firstSong 在 index+1(不是队尾):Shift+点击应把它搬到队尾(也不新增、不报「已在队列」)
      await ev(`(()=>{const b=document.querySelector('#main .song-card .card-queue');
        b.dispatchEvent(new MouseEvent('click',{bubbles:true,shiftKey:true})); return true;})()`);
      const movedBottom = await poll(`(async()=>{const {player}=await import('/js/player.js'); const q=player.getQueue();
        return q.length===${beforeAdd + 1} && q[q.length-1]?.name===${JSON.stringify(firstSong)};})()`, 6000);
      const movedBottomToast = await ev("[...document.querySelectorAll('.toast')].map(t=>t.textContent).join('|')");
      check('S47 入队:已在队列的歌 Shift+点击 → 搬到队尾(不新增)',
        movedBottom === true && movedBottomToast.includes('移到队尾'),
        JSON.stringify({ movedBottom, movedBottomToast }));

      // Shift+点击 = 追加到队尾(与默认相反)
      await ev(`(()=>{const b=document.querySelectorAll('#main .song-card .card-queue')[1];
        b.dispatchEvent(new MouseEvent('click',{bubbles:true,shiftKey:true})); return true;})()`);
      const ins = await poll(`(async()=>{const {player}=await import('/js/player.js');
        const q=player.getQueue(), i=player.index;
        return q.length===${beforeAdd + 2} && q[q.length-1].name!==q[i]?.name;})()`, 6000);
      const tailToast = await ev("[...document.querySelectorAll('.toast')].map(t=>t.textContent).join('|')");
      check('S47 入队:Shift+点击 → 追加到队尾并提示', ins === true && tailToast.includes('已追加到队尾'),
        JSON.stringify(await ev("(async()=>{const {player}=await import('/js/player.js'); const q=player.getQueue(),i=player.index; return {n:q.length,i,next:q[i+1]?.name,tail:q[q.length-1]?.name};})()")));

      // ---------- ④ 队列自定义:拖拽排序 / 移除 / 播放指针跟随 ----------
      // 回到干净可控的 3 首队列(前一步混进了真实歌,拖拽断言需要确定的顺序)
      await ev(`(async()=>{
        const {player}=await import('/js/player.js');
        player.restoreQueue([
          {localId:'q1', local:true, name:'队列歌一', artists:'甲', duration:120},
          {localId:'q2', local:true, name:'队列歌二', artists:'乙', duration:120},
          {localId:'q3', local:true, name:'队列歌三', artists:'丙', duration:120},
        ], 0);
        return true;})()`);
      await openDrawer();
      await ev("document.querySelector('.drawer-tab-btn[data-tab=queue]').click()");
      await poll("document.querySelectorAll('#queue-view [data-i]').length === 3", 5000);
      const qUi = await ev(`(()=>{
        const rows=[...document.querySelectorAll('#queue-view [data-i]')];
        return { rows:rows.length, tops:rows.filter(r=>r.querySelector('.q-top')).length,
                 bottoms:rows.filter(r=>r.querySelector('.q-bottom')).length,
                 removes:rows.filter(r=>r.querySelector('.q-remove')).length,
                 names:rows.map(r=>r.querySelector('.row-name, .card-name')?.textContent||''),
                 playing:rows.findIndex(r=>r.classList.contains('playing')) };})()`);
      check('S47 队列:每行都有「置顶/置底」按钮与移除钮,当前曲高亮在第 1 行',
        qUi?.rows === 3 && qUi.tops === 3 && qUi.bottoms === 3 && qUi.removes === 3
        && qUi.names[0] === '队列歌一' && qUi.playing === 0, JSON.stringify(qUi));

      // 置顶/置底:点击直达(2026-12 先生第三轮定调 —— 不是拖拽,而是这两颗按钮)
      await ev("document.querySelectorAll('#queue-view [data-i] .q-bottom')[0].click()");
      const toBottom = await poll(`(async()=>{const {player}=await import('/js/player.js');
        return player.getQueue().map(s=>s.name).join(',')==='队列歌二,队列歌三,队列歌一'
          && player.getCurrent()?.name==='队列歌一' && player.index===2;})()`, 5000);
      const bottomToast = await ev("[...document.querySelectorAll('.toast')].map(t=>t.textContent).join('|')");
      check('S47 队列:点「置底」→ 直接跳到最后一位,当前曲指针跟随',
        toBottom === true && bottomToast.includes('已置底'),
        JSON.stringify({ toBottom, bottomToast }));

      await ev("document.querySelectorAll('#queue-view [data-i] .q-top')[2].click()");
      const toTop = await poll(`(async()=>{const {player}=await import('/js/player.js');
        return player.getQueue().map(s=>s.name).join(',')==='队列歌一,队列歌二,队列歌三' && player.index===0;})()`, 5000);
      check('S47 队列:点「置顶」→ 直接跳到第一位,当前曲指针跟随', toTop === true);

      // 已在首/末位再点 → 提示而不动队列
      await ev("document.querySelectorAll('#queue-view [data-i] .q-top')[0].click()");
      const noop = await ev("(async()=>{const {player}=await import('/js/player.js'); return player.getQueue().map(s=>s.name).join(',');})()");
      check('S47 队列:首/末位再点置顶置底只提示、不改队列',
        noop === '队列歌一,队列歌二,队列歌三');

      // 当前曲在队首时点另一首「置顶」:放到当前曲正下方(成为下一首),不插到正在播放的上面
      await ev("document.querySelectorAll('#queue-view [data-i] .q-top')[2].click()");
      const topBelow = await poll(`(async()=>{const {player}=await import('/js/player.js');
        return player.getQueue().map(s=>s.name).join(',')==='队列歌一,队列歌三,队列歌二'
          && player.index===0 && player.getCurrent()?.name==='队列歌一';})()`, 5000);
      const topBelowToast = await ev("[...document.querySelectorAll('.toast')].map(t=>t.textContent).join('|')");
      check('S47 队列:当前曲在队首时「置顶」→ 放到它下面(不盖到正在播放曲上方)',
        topBelow === true && topBelowToast.includes('队列歌三') && topBelowToast.includes('已置顶'),
        JSON.stringify({ topBelow, topBelowToast }));

      // 复原成 一/二/三 再继续后面的拖拽断言
      await ev(`(async()=>{const {player}=await import('/js/player.js');
        player.restoreQueue([
          {localId:'q1', local:true, name:'队列歌一', artists:'甲', duration:120},
          {localId:'q2', local:true, name:'队列歌二', artists:'乙', duration:120},
          {localId:'q3', local:true, name:'队列歌三', artists:'丙', duration:120},
        ], 0); return true;})()`);
      await poll("document.querySelectorAll('#queue-view [data-i]').length === 3", 4000);

      // 整行可拖 + 方向语义(2026-12 先生两轮要求):在「歌名」上按下、向下拖一格 → 与下一行换位。
      // 移动规则是「向上拖上移 / 向下拖下移」,不再看指针压在哪一行上 ——
      // 所以这里只移动一个行高,断言的也只是一次相邻换位
      const dragFromName = await ev(`(()=>{
        const rows=[...document.querySelectorAll('#queue-view [data-i]')];
        if(rows.length<3) return 'rows';
        const nm=rows[0].querySelector('.row-meta, .card-name');
        const r0=nm.getBoundingClientRect();
        const step=rows[0].offsetHeight+2; // 略多于一行高,足以越过邻居中线
        nm.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,button:0,clientX:r0.left+6,clientY:r0.top+6}));
        window.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,clientX:r0.left+6,clientY:r0.top+6+step*0.4}));
        window.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,clientX:r0.left+6,clientY:r0.top+6+step}));
        window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));
        return 'ok';
      })()`);
      await sleep(500);
      const afterNameDrag = await ev("(async()=>{const {player}=await import('/js/player.js'); return { names:player.getQueue().map(s=>s.name), index:player.index };})()");
      check('S47 队列:整行任意位置都能拖,向下拖一格 = 下移一位',
        dragFromName === 'ok' && afterNameDrag?.names.join(',') === '队列歌二,队列歌一,队列歌三' && afterNameDrag.index === 1,
        JSON.stringify({ dragFromName, afterNameDrag }));

      // 没超过阈值的按下 + 松开 = 普通点击,必须照常切歌(不能把点击吃掉)。
      // 目标必须是「非当前曲」:点当前曲 player.playAt 是 no-op,断言读不出区别
      // (上一拖把顺序变成 二/三/一、指针在「队列歌一」,所以这里点第 1 行 = 队列歌二)
      const clickAfterDrag = await ev(`(async()=>{
        const rows=[...document.querySelectorAll('#queue-view [data-i]')];
        const r=rows[0].getBoundingClientRect();
        rows[0].dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,button:0,clientX:r.left+40,clientY:r.top+10}));
        window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));
        rows[0].click();
        await new Promise(x=>setTimeout(x,700));
        const {player}=await import('/js/player.js');
        return { cur:player.getCurrent()?.name, index:player.index };})()`);
      check('S47 队列:轻点(未超过拖拽阈值)仍按点击播放处理',
        clickAfterDrag?.index === 0 && clickAfterDrag.cur === '队列歌二', JSON.stringify(clickAfterDrag));

      // 复原成 一/二/三 再验手柄路径(上面两次拖拽已把顺序改了)
      await ev(`(async()=>{const {player}=await import('/js/player.js');
        player.restoreQueue([
          {localId:'q1', local:true, name:'队列歌一', artists:'甲', duration:120},
          {localId:'q2', local:true, name:'队列歌二', artists:'乙', duration:120},
          {localId:'q3', local:true, name:'队列歌三', artists:'丙', duration:120},
        ], 0); return true;})()`);
      await ev("document.querySelector('.drawer-tab-btn[data-tab=queue]').click()");
      await poll("document.querySelectorAll('#queue-view [data-i]').length === 3", 5000);

      // 拖拽路径:按住第 1 行(行体,不是按钮)向下拖两行高 → 连续下移两位
      const dragged = await ev(`(()=>{
        const rows=[...document.querySelectorAll('#queue-view [data-i]')];
        if(rows.length<3) return 'rows';
        const nm=rows[0].querySelector('.row-meta');
        const hr=nm.getBoundingClientRect();
        const hgt=rows[0].offsetHeight+2;
        nm.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,button:0,clientX:hr.left+6,clientY:hr.top+6}));
        // 分几次 move,模拟真实拖动轨迹;每越过一行边界就下移一格
        for (let k=1;k<=8;k++) window.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,clientX:hr.left+6,clientY:hr.top+6+hgt*k/4}));
        window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));
        return 'ok';
      })()`);
      await sleep(400);
      const afterDrag = await ev(`(async()=>{
        const {player}=await import('/js/player.js'); const q=player.getQueue();
        return { names:q.map(s=>s.name), index:player.index, cur:player.getCurrent()?.name,
                 saved:JSON.parse(localStorage.getItem('vmp.queue.v1')||'{}').items?.map(s=>s.name)||[] };})()`);
      check('S47 队列:向下连拖两位 → 连续下移,播放指针跟着走(不切歌)',
        dragged === 'ok' && afterDrag?.names.join(',') === '队列歌二,队列歌三,队列歌一'
        && afterDrag.index === 2 && afterDrag.cur === '队列歌一',
        JSON.stringify({ dragged, afterDrag }));

      // 拖拽结果落盘(store.js 防抖 500ms)
      check('S47 队列:新顺序落盘 vmp.queue.v1',
        await poll(`JSON.parse(localStorage.getItem('vmp.queue.v1')||'{}').items?.map(s=>s.name).join(',')==='队列歌二,队列歌三,队列歌一'`, 4000));

      // 移除一首 → 队列变 2 首,顺序与指针正确。
      // 紧接拖拽之后、不切视图就移除:专门钉「重排后行下标必须重绑」——
      // 拖拽只搬 DOM 不重绘的话,这里的 data-i 还是旧的,会删错歌
      await ev("document.querySelectorAll('#queue-view [data-i] .q-remove')[1].click()");
      const afterRemove = await poll(`(async()=>{const {player}=await import('/js/player.js');
        return player.getQueue().length===2;})()`, 5000);
      const rmInfo = await ev(`(async()=>{const {player}=await import('/js/player.js');
        return { names:player.getQueue().map(s=>s.name), cur:player.getCurrent()?.name, index:player.index };})()`);
      check('S47 队列:逐行移除后队列/当前曲都正确(重排后下标不错位)',
        afterRemove === true && rmInfo?.names.join(',') === '队列歌二,队列歌一' && rmInfo.cur === '队列歌一',
        JSON.stringify(rmInfo));

      // 卡片视图下同样有置顶/置底 + 移除(网格用同一套 pointer 拖拽逻辑)
      await ev("document.querySelector('#queue-view .view-toggle .vt-btn[data-mode=card]').click()");
      const cardQueue = await poll("document.querySelectorAll('#queue-view .song-cards .song-card').length===2", 4000);
      check('S47 队列:切卡片视图后每张卡也有置顶/置底与移除',
        cardQueue === true && (await ev("document.querySelectorAll('#queue-view .song-card .q-top').length")) === 2
        && (await ev("document.querySelectorAll('#queue-view .song-card .q-bottom').length")) === 2
        && (await ev("document.querySelectorAll('#queue-view .song-card .q-remove').length")) === 2);
      await ev("document.querySelector('#queue-view .view-toggle .vt-btn[data-mode=list]').click()");
      await poll("document.querySelectorAll('#queue-view .song-list .song-row').length===2", 4000);

      // ---------- ⑤ 方向语义的另外两条边界:向上拖上移 / 拖到顶就停在首位 ----------
      await ev(`(async()=>{const {player}=await import('/js/player.js');
        player.restoreQueue([
          {localId:'q1', local:true, name:'队列歌一', artists:'甲', duration:120},
          {localId:'q2', local:true, name:'队列歌二', artists:'乙', duration:120},
          {localId:'q3', local:true, name:'队列歌三', artists:'丙', duration:120},
        ], 0); return true;})()`);
      await ev("document.querySelector('.drawer-tab-btn[data-tab=queue]').click()");
      await poll("document.querySelectorAll('#queue-view [data-i]').length === 3", 5000);

      // 抓第 3 行行体向上拖「一行高」→ 上移一位。
      // 阈值 = h/2 + gap + 8px 迟滞 ≈ 0.7 行高(越过上一行下边界才算),
      // 所以测试位移必须给足一整行,给半行不会换位(实测 0.55 行高不动、0.75 才换)
      const dragUp = await ev(`(()=>{
        const rows=[...document.querySelectorAll('#queue-view [data-i]')];
        const nm=rows[2].querySelector('.row-meta'); const hr=nm.getBoundingClientRect();
        const hgt=rows[2].offsetHeight+2;
        nm.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,button:0,clientX:hr.left+6,clientY:hr.top+6}));
        for (let k=1;k<=6;k++) window.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,clientX:hr.left+6,clientY:hr.top+6-hgt*k/6}));
        window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));
        return 'ok';
      })()`);
      await sleep(400);
      const afterUp = await ev("(async()=>{const {player}=await import('/js/player.js'); return { n:player.getQueue().map(s=>s.name), i:player.index };})()");
      check('S47 队列:抓第 3 行向上拖一格 = 上移一位',
        dragUp === 'ok' && afterUp?.n.join(',') === '队列歌一,队列歌三,队列歌二' && afterUp.i === 0,
        JSON.stringify(afterUp));

      // 继续向上拖出列表上边界 → 停在首位,不会飞出/错位(此时第 2 行是「队列歌一」)
      const dragTop = await ev(`(()=>{
        const rows=[...document.querySelectorAll('#queue-view [data-i]')];
        const nm=rows[1].querySelector('.row-meta'); const hr=nm.getBoundingClientRect();
        const lr=document.querySelector('#queue-view .song-list').getBoundingClientRect();
        nm.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,button:0,clientX:hr.left+6,clientY:hr.top+6}));
        window.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,clientX:hr.left+6,clientY:lr.top-300}));
        window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));
        return 'ok';
      })()`);
      await sleep(400);
      const afterTop = await ev("(async()=>{const {player}=await import('/js/player.js'); return { n:player.getQueue().map(s=>s.name) };})()");
      check('S47 队列:向上拖出列表上边界 → 停在首位(不乱序/不飞出)',
        dragTop === 'ok' && afterTop?.n.join(',') === '队列歌三,队列歌一,队列歌二',
        JSON.stringify(afterTop));

      // ---------- ⑥ 队列上限可设置(2026-12 先生定调:默认 5000,设置页可改) ----------
      // 模块层:默认值 / 钳制 / 持久化
      const qlMod = await ev(`(async()=>{
        const m=await import('/js/queue-limit.js');
        localStorage.removeItem(m.QUEUE_LIMIT_KEY);
        const d=m.QUEUE_LIMIT_DEFAULT, g0=m.getQueueLimit();
        const set=m.setQueueLimit(1234), g1=m.getQueueLimit();
        const lo=m.setQueueLimit(0), hi=m.setQueueLimit(999999999);
        localStorage.removeItem(m.QUEUE_LIMIT_KEY);
        return { d, g0, set, g1, lo, hi, min:m.QUEUE_LIMIT_MIN, max:m.QUEUE_LIMIT_MAX };})()`);
      check('S47 队列上限:默认 5000,设置后落盘生效,越界自动钳制',
        qlMod?.d === 5000 && qlMod.g0 === 5000 && qlMod.set === 1234 && qlMod.g1 === 1234
        && qlMod.lo === qlMod.min && qlMod.hi === qlMod.max, JSON.stringify(qlMod));

      // UI:设置页有队列上限输入 + 保存 + 恢复默认
      await ev("document.querySelector('.drawer-tab-btn[data-tab=settings]').click()");
      await poll("!document.getElementById('settings-pane').hidden", 3000);
      const qlUi = await ev(`(()=>{const i=document.getElementById('set-queue-limit');
        return { input:!!i, val:i?.value||'', save:!!document.getElementById('set-queue-limit-save'),
                 reset:!!document.getElementById('set-queue-limit-reset'), type:i?.type||'' };})()`);
      check('S47 队列上限:设置页有输入框 / 保存 / 恢复默认 且初值 5000',
        qlUi?.input === true && qlUi.save === true && qlUi.reset === true && qlUi.type === 'number' && qlUi.val === '5000',
        JSON.stringify(qlUi));

      // 改值 → 保存 → 落盘 + 立即生效(addToQueue 读的是新上限)
      await ev("(()=>{const i=document.getElementById('set-queue-limit'); i.value='2000'; return true;})()");
      await ev("document.getElementById('set-queue-limit-save').click()");
      const qlSaved = await ev(`(async()=>{const m=await import('/js/queue-limit.js');
        return { limit:m.getQueueLimit(), marker:window.__APP_QUEUE_LIMIT,
                 raw:localStorage.getItem(m.QUEUE_LIMIT_KEY) };})()`);
      check('S47 队列上限:保存 2000 → 落盘 + 立即生效',
        qlSaved?.limit === 2000 && qlSaved.marker === 2000 && String(qlSaved.raw).includes('2000'),
        JSON.stringify(qlSaved));

      // 「只限制新增不裁剪已有」:先把队列置为 3 首,再把上限调到 2 → 队列仍 3 首,新增被拒并提示。
      // ⚠️ 顺序不能反:restoreQueue 本身按 getQueueLimit() 截断,先设 2 会把 3 首截成 2 首
      await ev(`(async()=>{
        const {player}=await import('/js/player.js');
        player.restoreQueue([
          {localId:'q1', local:true, name:'队列歌一', artists:'甲', duration:120},
          {localId:'q2', local:true, name:'队列歌二', artists:'乙', duration:120},
          {localId:'q3', local:true, name:'队列歌三', artists:'丙', duration:120},
        ], 0); return true;})()`);
      await ev(`(async()=>{const m=await import('/js/queue-limit.js'); m.setQueueLimit(2); return true;})()`);
      const capped = await ev(`(async()=>{const {player}=await import('/js/player.js');
        const before=player.getQueue().length;
        const r=player.addToQueue({localId:'qx',local:true,name:'超限歌',artists:'x',duration:1});
        return { before, after:player.getQueue().length, r,
                 toast:[...document.querySelectorAll('.toast')].map(t=>t.textContent).join('|') };})()`);
      check('S47 队列上限:满额拒绝新增并提示,已有队列不被裁剪',
        capped?.before === 3 && capped.after === 3 && capped.r == null && capped.toast.includes('队列已满'),
        JSON.stringify(capped));

      // 恢复默认 5000
      await ev("document.querySelector('#set-queue-limit-reset').click()");
      const qlReset = await ev("(async()=>{const m=await import('/js/queue-limit.js'); return { limit:m.getQueueLimit(), val:document.getElementById('set-queue-limit')?.value };})()");
      check('S47 队列上限:恢复默认 → 5000(落盘 + 输入框回填)',
        qlReset?.limit === 5000 && qlReset.val === '5000', JSON.stringify(qlReset));

      // ---------- ⑦ 队列页搜索(2026-12 先生定调:只从播放队列里检索对应项) ----------
      await ev("document.querySelector('.drawer-tab-btn[data-tab=queue]').click()");
      await poll("document.querySelectorAll('#queue-view [data-i]').length === 3", 5000);
      const qSearchUi = await ev(`(()=>{const i=document.getElementById('queue-search-input');
        return { input:!!i, placeholder:i?.placeholder||'', clear:!!document.getElementById('queue-search-clear') };})()`);
      check('S47 队列搜索:队列页有搜索框与清空按钮',
        qSearchUi?.input === true && qSearchUi.clear === true && /队列/.test(qSearchUi.placeholder),
        JSON.stringify(qSearchUi));

      // 输入「歌二」→ 只留匹配项,原队列下标保持为 1,队列本身长度不变
      await ev(`(()=>{const i=document.getElementById('queue-search-input');
        i.value='歌二'; i.dispatchEvent(new Event('input',{bubbles:true})); return true;})()`);
      await sleep(200);
      const filtered = await ev(`(async()=>{const {player}=await import('/js/player.js');
        const rows=[...document.querySelectorAll('#queue-view [data-i]')];
        return { n:rows.length, idx:rows.map(r=>r.dataset.i), names:rows.map(r=>r.querySelector('.row-name, .card-name')?.textContent||''),
                 qlen:player.getQueue().length, sub:document.getElementById('queue-sub')?.textContent||'' };})()`);
      check('S47 队列搜索:只过滤显示,不改队列;匹配行保留原队列下标',
        filtered?.n === 1 && filtered.idx.join(',') === '1' && filtered.names[0] === '队列歌二'
        && filtered.qlen === 3 && /匹配 1 \/ 共 3/.test(filtered.sub || ''), JSON.stringify(filtered));

      // 检索仅限队列:搜一个队列里不存在、但全站可能有的词 → 0 行
      await ev(`(()=>{const i=document.getElementById('queue-search-input');
        i.value='周杰伦'; i.dispatchEvent(new Event('input',{bubbles:true})); return true;})()`);
      await sleep(200);
      const noMatch = await ev(`({ rows:document.querySelectorAll('#queue-view [data-i]').length,
        empty:document.querySelector('#queue-view .state-box')?.textContent||'' })`);
      check('S47 队列搜索:只从播放队列里找(队列里没有的词 → 空态提示)',
        noMatch?.rows === 0 && /没有匹配/.test(noMatch.empty), JSON.stringify(noMatch));

      // 清空 → 恢复完整 3 首
      await ev("document.getElementById('queue-search-clear').click()");
      await sleep(200);
      const restoredQ = await ev(`(()=>({ rows:document.querySelectorAll('#queue-view [data-i]').length,
        val:document.getElementById('queue-search-input')?.value||'' }))()`);
      check('S47 队列搜索:清空搜索 → 完整队列恢复',
        restoredQ?.rows === 3 && restoredQ.val === '', JSON.stringify(restoredQ));

      // 清场:队列清空 + 视图偏好复位默认(重跑 S1 仍是卡片) + 队列上限复位
      await ev(`(async()=>{const {player}=await import('/js/player.js'); player.clear();
        localStorage.removeItem('vmp.viewmode.v1');
        localStorage.removeItem('vmp.queue.v1');
        localStorage.removeItem('vmp.queuelimit.v1'); return true;})()`);
      await ev("window.__APP_LOCAL_API.reset()");
      await sleep(600);
    });

    // S48 网易云歌单分享链接(2026-12 先生要求「我的歌单支持网易云分享格式」):
    // 链接解析(uct2 噪声参数 / #/ 路由 / y.music 分享页)→ 匿名取数 → 卡片来源角标 → 曲目页 → 可播 → 移除
    await step('S48', async () => {
      await openDrawer();
      await ev("localStorage.removeItem('vmp.myplaylists.v1')");
      await ev("document.querySelector('.nav-item[data-view=my]').click()");
      const hasInput = await poll("!!document.getElementById('my-input')", 8000);
      check('S48 网易云:我的歌单入口就绪', hasInput);
      if (!hasInput) return;

      // 链接解析:各种真实分享形态都要落到同一歌单 id(纯前端函数,不发请求)
      const parsed = await ev(`(async()=>{
        const api = await import('/js/api.js');
        const cases = [
          ['https://music.163.com/playlist?id=1998226596&uct2=U2FsdGVkX1+2D9VrWlalXR3JM91QWYOx5omnmr+VYgc=', '1998226596'],
          ['https://music.163.com/#/playlist?id=1998226596', '1998226596'],
          ['https://y.music.163.com/m/playlist?id=1998226596&userid=1', '1998226596'],
          ['分享自网易云音乐 https://music.163.com/playlist?id=3778678 。', '3778678'],
        ];
        const out = cases.map(([t, want]) => {
          const r = api.parsePlaylistInput(t);
          return { t: t.slice(0, 46), ok: r && r.neteaseId === want, got: r && (r.neteaseId || r.neteaseUrl || r.id) };
        });
        const kg = api.parsePlaylistInput('https://m.kugou.com/plist/list/4172964');
        const name = api.parsePlaylistInput('周杰伦');
        return { out, kugouOk: kg && kg.id === '4172964', nameNull: name === null };
      })()`);
      const parseOk = parsed?.out?.every((x) => x.ok) && parsed.kugouOk && parsed.nameNull;
      check('S48 解析:网易云链接四种形态都取到歌单 id(uct2/#/y.music/分享文案)',
        !!parseOk, (parsed?.out || []).map((x) => (x.ok ? 'ok' : 'FAIL:' + x.t)).join(' | '));
      check('S48 解析:酷狗链接与「按名称搜索」未被网易云分支影响',
        !!parsed?.kugouOk && !!parsed?.nameNull, `kugou=${parsed?.kugouOk} nameNull=${parsed?.nameNull}`);

      // 真实链接加入:未登录 → 匿名口径取数(本机 3002 未登录)
      await ev("document.getElementById('my-input').value = 'https://music.163.com/playlist?id=1998226596&uct2=U2FsdGVkX1+2D9VrWlalXR3JM91QWYOx5omnmr+VYgc='");
      await ev("document.getElementById('my-add-btn').click()");
      const cardOk = await poll("document.querySelectorAll('#main .card').length > 0", 60000);
      const cardName = await ev("document.querySelector('#main .card .card-name')?.textContent || ''");
      check('S48 添加:网易云分享链接加入我的歌单', cardOk, `「${cardName}」`);
      if (!cardOk) return;
      const entry = await ev("JSON.parse(localStorage.getItem('vmp.myplaylists.v1') || '[]')[0]");
      check('S48 添加:持久化键为 nc:<id> 且标记网易云来源',
        entry?.specialid === 'nc:1998226596' && entry?.source === 'netease',
        `${entry?.specialid} / ${entry?.source}`);
      check('S48 添加:缓存歌单名与曲目数(匿名取数)',
        entry?.specialname === 'AwaSubaruu喜欢的音乐' && entry?.count > 300,
        `name=${entry?.specialname} count=${entry?.count} trackCount=${entry?.trackCount}`);
      const tag = await ev("document.querySelector('#main .card .card-name .src-tag')?.textContent || ''");
      const sub = await ev("document.querySelector('#main .card .card-sub')?.textContent || ''");
      check('S48 卡片:来源角标「网易云」+ 首数', tag === '网易云' && /\d+ 首/.test(sub), `${tag} / ${sub}`);
      const coverOk = await ev("(document.querySelector('#main .card img')?.src || '').startsWith('http')");
      check('S48 卡片:封面取歌单 coverImgUrl(非占位图)', coverOk,
        await ev("(document.querySelector('#main .card img')?.src || '').slice(0, 70)"));

      // 曲目页:现拉全量 → 行带网易云角标 → 点一首能出声
      await ev("document.querySelector('#main .card').click()");
      const rows = await poll("document.querySelectorAll('.song-row').length > 100", 60000);
      const rowCount = await ev("document.querySelectorAll('.song-row').length");
      check('S48 曲目页:匿名口径拉到 >100 首', rows, `${rowCount} 首`);
      if (!rows) return;
      const rowTag = await ev("document.querySelector('.song-row .row-name .src-tag')?.textContent || ''");
      const pageSub = await ev("document.querySelector('#main .view-title .sub')?.textContent || ''");
      check('S48 曲目页:每行带「网易云」角标 + 副标题标注取数口径',
        rowTag === '网易云' && /匿名口径/.test(pageSub), `${rowTag} / ${pageSub}`);
      const firstHash = await ev("document.querySelector('.song-row')?.dataset.hash || ''");
      check('S48 曲目页:网易云曲目用 n:<id> 唯一键', /^n:\d+$/.test(firstHash), firstHash);
      // 匿名可播:直接走统一取链(网易云直链带 ACAO,<audio crossorigin> 可播)
      const urlOk = await ev(`(async()=>{
        const api = await import('/js/api.js');
        const r = await api.resolveSongUrlForPlay({ source:'netease', id: 2029397400, hash:'' });
        return { n:(r.urls||[]).length, vip: r.reason === 'vip' };
      })()`);
      check('S48 播放:匿名曲目可解析出直链', urlOk?.n >= 1, JSON.stringify(urlOk));
      if (urlOk?.n >= 1) {
        await ev("document.querySelector('.song-row').click()");
        const playing = await poll("!document.getElementById('audio').paused", 25000);
        const npSrc = await ev("(document.getElementById('audio').src||'').slice(0,40)");
        check('S48 播放:点网易云曲目开始出声', playing, npSrc);
        const npName = await ev("document.getElementById('np-name').textContent || ''");
        check('S48 播放:播放条曲名同步', npName.length > 0 && npName !== '未在播放', npName.slice(0, 30));
      }
      await ev("document.querySelector('.back-btn').click()");
      await poll("document.querySelectorAll('#main .card').length > 0");
      await ev("document.querySelector('.card-remove').click()");
      check('S48 移除:网易云歌单可移除且持久化清零',
        await poll("document.querySelectorAll('#main .card').length === 0 && JSON.parse(localStorage.getItem('vmp.myplaylists.v1')||'[]').length === 0", 5000));
    });

    // S50 QQ 音乐第三数据源(2026-12 接入):代理链路 / 歌单解析 / 播放权限判定 / 登录入口
    await step('S50', async () => {
      // 1) 代理层:搜索 → 详情 → 歌词 → 歌单,全部经 3001 的 /api/qq/* 白名单
      const qqSearch = await ev(`fetch('/api/qq/search?key=' + encodeURIComponent('晴天') + '&pageSize=5&t=0')
        .then(r=>r.json()).then(d=>({ok:d.ok,result:d.data?.result,list:(d.data?.data?.list||[]).map(x=>({mid:x.songmid,media:x.strMediaMid,alb:x.albummid,pay:x.pay?.payplay}))}))`);
      check('S50 代理:搜索可用且带 strMediaMid/albummid',
        qqSearch?.ok && qqSearch.result === 100 && qqSearch.list.length > 0 && !!qqSearch.list[0].media && !!qqSearch.list[0].alb,
        JSON.stringify(qqSearch).slice(0, 140));
      if (!qqSearch?.ok || !qqSearch.list?.length) return;
      const firstMid = qqSearch.list[0].mid;

      const qqLyric = await ev(`fetch('/api/qq/lyric?songmid=${firstMid}').then(r=>r.json())
        .then(d=>({ok:d.ok,result:d.data?.result,len:(d.data?.data?.lyric||'').length}))`);
      check('S50 代理:歌词可用且非空', qqLyric?.ok && qqLyric.result === 100 && qqLyric.len > 50, JSON.stringify(qqLyric));

      const qqPl = await ev(`fetch('/api/qq/songlist?id=3805603854').then(r=>r.json())
        .then(d=>({ok:d.ok,name:d.data?.data?.dissname,n:(d.data?.data?.songlist||[]).length,media:!!d.data?.data?.songlist?.[0]?.strMediaMid}))`);
      check('S50 代理:歌单一次取全量(>100 首)', qqPl?.ok && qqPl.n > 100 && qqPl.media, JSON.stringify(qqPl));

      // 2) 歌模型:mapQqSong 输出统一 Song,封面用 albummid 拼
      const mapped = await ev(`(async()=>{const m=await import('/js/qq.js');
        const s=m.mapQqSong({songmid:'ABC',strMediaMid:'DEF',songname:'测试',singer:[{name:'歌手'}],albummid:'ALB',interval:200,pay:{payplay:1},size320:1});
        return {source:s.source,id:s.id,mediaMid:s.mediaMid,img:s.img,dur:s.duration,pay:s.payplay};})()`);
      check('S50 歌模型:source=qq + mediaMid + albummid 拼封面',
        mapped?.source === 'qq' && mapped.id === 'ABC' && mapped.mediaMid === 'DEF' &&
        /T002R500x500M000ALB\.jpg$/.test(mapped.img || '') && mapped.dur === 200 && mapped.pay === 1,
        JSON.stringify(mapped));

      // 3) 播放权限:免费曲匿名有链,付费曲明确判 vip(不是笼统「播放失败」)
      const urlFree = await ev(`(async()=>{const a=await import('/js/qq.js');
        const r=await a.resolveQqUrl({id:'001b3yxJ17AH7C',mediaMid:'000RuUeD41h1wr',payplay:0,size320:0});
        return {n:(r.urls||[]).length,needsVip:r.needsVip};})()`);
      check('S50 播放:免费曲匿名可取链', urlFree?.n >= 1, JSON.stringify(urlFree));
      const urlPaid = await ev(`(async()=>{const a=await import('/js/qq.js');
        const r=await a.resolveQqUrl({id:'0039MnYb0qxYhV',mediaMid:'003Qui1q2u1Zho',payplay:1,size320:10792943});
        return {n:(r.urls||[]).length,needsVip:r.needsVip};})()`);
      check('S50 播放:付费曲判 needsVip(不播放半截/静默失败)', urlPaid?.n === 0 && urlPaid.needsVip === true, JSON.stringify(urlPaid));

      // 4) 统一取链入口按 source 分派,并给出平台专属 VIP 文案
      const dispatch = await ev(`(async()=>{const a=await import('/js/api.js');
        const r=await a.resolveSongUrlForPlay({source:'qq',id:'0039MnYb0qxYhV',mediaMid:'003Qui1q2u1Zho',payplay:1,size320:10792943});
        const p=await import('/js/player.js');
        return {reason:r.reason, msg:p.player._vipMsg({source:'qq'})};})()`);
      check('S50 取链:\u4ed8\u8d39\u66f2 reason=vip 且提示指向 QQ 登录',
        dispatch?.reason === 'vip' && /QQ 音乐|绿钻/.test(dispatch.msg || ''), JSON.stringify(dispatch));

      // 5) 歌单解析:QQ 链接四种形态 + 不影响网易云/酷狗分支
      const parsed = await ev(`(async()=>{const a=await import('/js/api.js');
        const q1=a.parsePlaylistInput('https://y.qq.com/n/ryqq/playlist/3805603854');
        const q2=a.parsePlaylistInput('https://i.y.qq.com/n2/m/share/details/taoge.html?id=8523075134&platform=11');
        const q3=a.parsePlaylistInput('https://y.qq.com/n/yqq/playlist/7244563411.html');
        const q4=a.parsePlaylistInput('去看看 https://y.qq.com/n/ryqq/playlist/999888777 。');
        const ne=a.parsePlaylistInput('https://music.163.com/playlist?id=24381616');
        const kg=a.parsePlaylistInput('https://www.kugou.com/yy/special/single/123456.html');
        return {qq:[q1?.qqId,q2?.qqId,q3?.qqId,q4?.qqId], ne:ne?.neteaseId, kg:kg?.id};})()`);
      check('S50 歌单解析:QQ 四种链接形态都取到 dissid',
        JSON.stringify(parsed?.qq) === JSON.stringify(['3805603854', '8523075134', '7244563411', '999888777']),
        JSON.stringify(parsed));
      check('S50 歌单解析:网易云/酷狗分支未受影响',
        parsed?.ne === '24381616' && parsed?.kg === '123456', JSON.stringify(parsed));

      // 6) 多源路由:SOURCES 含三平台,sourceLabel 正确
      const ms = await ev(`(async()=>{const m=await import('/js/multi-source.js');
        return {sources:m.SOURCES, label:m.sourceLabel('qq'), rel:m.bestRelevance([{name:'晴天',artists:'周杰伦'}],'晴天')};})()`);
      check('S50 多源:三平台都可选 + 来源名 + 相关度', 
        Array.isArray(ms?.sources) && ms.sources.length === 3 && ms.sources.includes('qq') &&
        ms.label === 'QQ音乐' && ms.rel === 1000, JSON.stringify(ms));

      // 7) UI:抽屉与登录弹窗都出现 QQ 音乐入口
      await openDrawer();
      const uiOk = await ev(`(()=>{
        const btn=document.getElementById('login-qq-btn');
        const tab=document.getElementById('login-tab-qq');
        return {btn:btn?.textContent||'', tab:tab?.textContent||'', sub:document.getElementById('drawer-user-sub')?.textContent||''};
      })()`);
      check('S50 UI:抽屉有 QQ 音乐登录按钮 + 未登录文案含三平台',
        /QQ/.test(uiOk?.btn || '') && /QQ/.test(uiOk?.sub || '') && /QQ/.test(uiOk?.tab || ''),
        JSON.stringify(uiOk));

      // 8) 扫码登录接口:出码是 PNG data URL,未扫码回 66(服务端自建 ptlogin2 链路)
      const qr = await ev(`fetch('/api/qq-login/qr',{method:'POST'}).then(r=>r.json())
        .then(d=>({ok:d.ok,png:String(d.img||'').startsWith('data:image/png;base64,')}))`);
      check('S50 登录:QQ 二维码可用(PNG data URL)', qr?.ok === true && qr.png === true, JSON.stringify(qr));
      const qrCheck = await ev(`fetch('/api/qq-login/check',{method:'POST'}).then(r=>r.json())`);
      check('S50 登录:未扫码状态码 66', qrCheck?.code === 66, JSON.stringify(qrCheck));

      // 9) 账号页出现第三张卡。用户页入口只在「已登录」时可达(未登录点大标题是开登录弹窗),
      //    所以这里先写一个假酷狗登录态,验完立即清掉 —— 不碰服务端 cookie。
      await ev("localStorage.setItem('vmp.login.v1', JSON.stringify({token:'__test__', userid:'900393547', ts:Date.now()}))");
      await ev("document.getElementById('drawer-user').click()");
      const userPage = await poll("document.querySelectorAll('.account-card').length === 3", 8000);
      const cards = await ev(`(()=>({n:document.querySelectorAll('.account-card').length,
        qq:!!document.getElementById('acct-qq'),
        btn:document.querySelector('#acct-qq [data-login-platform=qq]')?.textContent||''}))()`);
      check('S50 账号页:三张账号卡(含 QQ)', userPage && cards?.n === 3 && cards.qq === true && !!cards.btn,
        JSON.stringify(cards));
      await ev("localStorage.removeItem('vmp.login.v1')");
    });

    // S51 安装版窗口控件让位(2026-12-06 先生反馈「未最大化时歌词页顶部遮挡关闭按钮」):
    // 无边框窗的「─ ✕」是唯一出口,必须压在所有浮层之上,且面板顶部要让出 32px 拖拽条。
    // 浏览器回归没有 Electron 壳,这里按 electron-shell.js 的产物模拟一份(测完即拆)。
    await step('S51', async () => {
      await ev(`(()=>{
        document.body.dataset.electron = '1';
        if (!document.getElementById('win-bar')) {
          const bar = document.createElement('div'); bar.id = 'win-bar';
          const pill = document.createElement('div'); pill.id = 'win-controls';
          const mk = (i, t) => { const b = document.createElement('button'); b.id = i; b.className = 'win-btn'; b.textContent = t; return b; };
          pill.append(mk('win-min', '─'), mk('win-close', '✕'));
          bar.appendChild(pill); document.body.appendChild(bar);
        }
        const d = document.getElementById('lyric-drawer');
        if (!d.classList.contains('open')) document.getElementById('lyric-toggle').click();
        return true;})()`);
      // 抽屉滑入是 280ms 过渡:必须等它真正进入视口再测命中,否则 elementFromPoint 落在视口外
      await poll(`(()=>{const d=document.getElementById('lyric-drawer');
        return d.classList.contains('open') && d.getBoundingClientRect().left < innerWidth - 40;})()`, 3000);
      await sleep(120);
      const geo = await ev(`(()=>{
        const R=(s)=>{const e=document.querySelector(s); if(!e) return null; const b=e.getBoundingClientRect();
          return {x:b.x,y:b.y,right:b.right,bottom:b.bottom,w:b.width,h:b.height};};
        const inter=(a,b)=> a&&b ? Math.round(Math.max(0, Math.min(a.right,b.right)-Math.max(a.x,b.x))
          * Math.max(0, Math.min(a.bottom,b.bottom)-Math.max(a.y,b.y))) : 0;
        const hit=(s)=>{const e=document.querySelector(s); if(!e) return null;
          const b=e.getBoundingClientRect(); if(!b.width) return null;
          const t=document.elementFromPoint(Math.round(b.x+b.width/2), Math.round(b.y+b.height/2));
          return t ? (t.id||t.className||t.tagName) : null;};
        const win=R('#win-controls'), drawer=R('#lyric-drawer');
        return {top:Math.round(drawer.y), overlap:inter(win,drawer),
          hitWinClose:hit('#win-close'), hitTrans:hit('#lyric-trans-btn'), hitLyricClose:hit('#lyric-close'),
          zWin:getComputedStyle(document.getElementById('win-bar')).zIndex,
          zDrawer:getComputedStyle(document.getElementById('lyric-drawer')).zIndex};})()`);
      check('S51 安装版:歌词页顶部让出 32px 窗口拖拽条(top ≥36px)', geo?.top >= 36, JSON.stringify({ top: geo?.top }));
      check('S51 安装版:窗口控件不被歌词页压住(无重叠 + ─ ✕ 可点)',
        geo?.overlap === 0 && geo?.hitWinClose === 'win-close' && Number(geo?.zWin) > Number(geo?.zDrawer),
        JSON.stringify(geo));
      check('S51 安装版:歌词页自己的「译 / ✕」仍可点',
        geo?.hitTrans === 'lyric-trans-btn' && geo?.hitLyricClose === 'lyric-close',
        JSON.stringify({ trans: geo?.hitTrans, close: geo?.hitLyricClose }));

      // 全屏歌词:✕ 同样要让位,不能被窗口按钮盖住(否则全屏里退不出去)
      await ev("document.getElementById('lyric-full-btn').click()");
      await poll("document.getElementById('lyric-full').classList.contains('open')", 3000);
      const full = await ev(`(()=>{
        const R=(s)=>{const b=document.querySelector(s).getBoundingClientRect();
          return {x:b.x,y:b.y,right:b.right,bottom:b.bottom};};
        const inter=(a,b)=> Math.round(Math.max(0, Math.min(a.right,b.right)-Math.max(a.x,b.x))
          * Math.max(0, Math.min(a.bottom,b.bottom)-Math.max(a.y,b.y)));
        const hit=(s)=>{const b=document.querySelector(s).getBoundingClientRect();
          const t=document.elementFromPoint(Math.round(b.x+b.width/2), Math.round(b.y+b.height/2));
          return t ? (t.id||t.className||t.tagName) : null;};
        return {overlap:inter(R('#win-controls'), R('#lyric-full-close')),
          hitFullClose:hit('#lyric-full-close'), hitWinClose:hit('#win-close')};})()`);
      check('S51 安装版:全屏歌词 ✕ 与窗口按钮互不遮挡',
        full?.overlap === 0 && full?.hitFullClose === 'lyric-full-close' && full?.hitWinClose === 'win-close',
        JSON.stringify(full));

      // 纯净模式:标题条自己收起来了,面板应把 32px 还回去
      const pure = await ev(`(()=>{
        document.getElementById('lyric-full-close').click();
        document.getElementById('ui-hide-btn').click();
        return new Promise((r) => setTimeout(() => {
          const top = Math.round(document.getElementById('lyric-drawer').getBoundingClientRect().y);
          const hidden = document.body.classList.contains('ui-hidden');
          document.getElementById('ui-show-btn').click(); // 先把界面还回来再返回结果
          r({ top, hidden });
        }, 400));})()`);
      await poll("!document.body.classList.contains('ui-hidden')", 2000);
      check('S51 纯净模式:标题条已收起,歌词页恢复 12px 顶部', pure?.hidden === true && pure?.top === 12, JSON.stringify(pure));

      // 收尾:拆掉模拟壳,恢复浏览器回归环境
      await ev(`(()=>{
        const d=document.getElementById('lyric-drawer');
        if (d.classList.contains('open')) document.getElementById('lyric-close').click();
        document.getElementById('win-bar')?.remove();
        delete document.body.dataset.electron;
        return true;})()`);
      await poll("!document.getElementById('lyric-drawer').classList.contains('open') && !document.getElementById('win-bar')", 3000);
    });

    // S52 检查更新(2026-12-06 先生要求):设置页「关于」组手动检查 GitHub Releases,
    // 只提示 + 打开下载页,不下载不安装。服务端 10 分钟缓存,refresh=1 强制重查。
    await step('S52', async () => {
      await openDrawer();
      await ev("document.querySelector('.drawer-tab-btn[data-tab=settings]').click()");
      const ui = await ev(`(()=>{const g=document.getElementById('settings-pane');
        return {btn:!!document.getElementById('set-update-check'),
          open:!!document.getElementById('set-update-open'),
          openHidden:document.getElementById('set-update-open')?.hidden,
          state:document.getElementById('set-update-state')?.textContent||'',
          ver:document.getElementById('set-version')?.textContent||''};})()`);
      check('S52 设置页:关于组有「检查更新」按钮', ui?.btn === true, JSON.stringify(ui));
      // 版本号断言不写死:以 package.json 为唯一真值(发版进位后旧硬编码会假失败)
      const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version;
      check(`S52 设置页:版本号显示 v${PKG_VERSION}`, /^v\d+\.\d+\.\d+$/.test(ui?.ver || '') && ui.ver === `v${PKG_VERSION}`, ui?.ver);

      // 1) 自动检查:进设置页就会打一次(命中服务端缓存也算)
      const auto = await poll("window.__APP_UPDATE && window.__APP_UPDATE.state && window.__APP_UPDATE.state !== 'checking'", 20000);
      check('S52 自动检查:进设置页后状态落定(非 checking)', auto === true, await ev("JSON.stringify(window.__APP_UPDATE||{})"));

      // 2) 服务端接口:字段齐全 + 版本比较口径
      const api = await ev("fetch('/api/update-check?refresh=1').then(r=>r.json())");
      check('S52 接口:返回 current/latest/hasUpdate/url',
        api?.ok === true && typeof api.current === 'string' && typeof api.latest === 'string' &&
        typeof api.hasUpdate === 'boolean' && /^https:\/\/github\.com\//.test(api.url || ''),
        JSON.stringify({ ok: api?.ok, current: api?.current, latest: api?.latest, hasUpdate: api?.hasUpdate, url: api?.url }));
      check(`S52 接口:当前版本 = package.json(${PKG_VERSION})`, api?.current === PKG_VERSION, api?.current);

      // 3) 前端版本比较(纯函数,不联网):分段数值比 + 前缀/后缀容错
      const cmp = await ev(`(async()=>{const u=await import('/js/update.js');
        return [u.compareVersions('1.2.4','1.2.3'), u.compareVersions('1.2.3','1.2.3'),
          u.compareVersions('1.2.9','1.2.10'), u.compareVersions('v1.3.0','1.2.3'),
          u.compareVersions('1.2.3-beta','1.2.3')];})()`);
      check('S52 版本比较:1.2.4>1.2.3 / 相等 / 1.2.9<1.2.10 / v 前缀 / 预发布后缀忽略',
        JSON.stringify(cmp) === JSON.stringify([1, 0, -1, 1, 0]), JSON.stringify(cmp));

      // 4) 手动检查按钮:点击 → 请求发出 → 状态文案回填
      const manual = await ev(`(()=>{window.__APP_UPDATE = null;
        document.getElementById('set-update-check').click();
        return document.getElementById('set-update-state').dataset.state;})()`);
      const manualDone = await poll("window.__APP_UPDATE?.state && window.__APP_UPDATE.state !== 'checking'", 20000);
      const text = await ev("document.getElementById('set-update-state').textContent");
      check('S52 手动检查:点击先置 checking、随后落定且文案有版本号',
        manual === 'checking' && manualDone === true && /v\d+\.\d+\.\d+/.test(text || ''), `state=${manual} → ${text}`);

      // 5) 结果口径:hasUpdate 为 true 时「前往下载」可见,false 时隐藏
      const openVis = await ev(`(()=>{const b=document.getElementById('set-update-open');
        return {has:!!window.__APP_UPDATE?.last?.hasUpdate, hidden:b.hidden, state:window.__APP_UPDATE?.state};})()`);
      check('S52 按钮联动:hasUpdate 决定「前往下载」显隐',
        openVis?.has === true ? openVis.hidden === false : openVis.hidden === true, JSON.stringify(openVis));

      // 6) 下载入口:页面模式不依赖 Electron API(window.open 兜底),URL 必须指向 GitHub Release
      const link = await ev(`(()=>{const last=window.__APP_UPDATE?.last||{};
        const viaShell=typeof window.vmpShell?.openExternal==='function';
        return {url:last.url||'', viaShell};})()`);
      check('S52 下载链接:指向 GitHub Release 页', /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases/.test(link?.url || ''), link?.url);

      // 7) 失败兜底:坏响应不能让设置页崩(接口不可达时状态转 error 且保留按钮可重试)
      const guard = await ev(`(async()=>{const u=await import('/js/update.js');
        const r=await u.fetchUpdateInfo({refresh:false});
        return {ok:r.ok===true||r.ok===false, hasState:document.getElementById('set-update-state').dataset.state!=null};})()`);
      check('S52 兜底:接口返回可判定 + 设置页仍可用', guard?.ok === true && guard.hasState === true, JSON.stringify(guard));

      await ev("document.querySelector('.drawer-tab-btn[data-tab=browse]').click()");
    });

    // S53 歌词抽屉头部钉住(2026-12-06 先生反馈「非最大化时拖进度条后封面和歌名不见了」):
    // 根因是 scrollIntoView 会把 overflow:hidden 的抽屉当可滚动祖先一起滚走。
    // 修法是手算 body 的 scrollTop,祖先不动;同时歌词区高度不能再被 40vh padding 撑大。
    await step('S53', async () => {
      await openDrawer();
      await ev(`(()=>{const d=document.getElementById('lyric-drawer');
        if(!d.classList.contains('open')) document.getElementById('lyric-toggle').click();
        return true;})()`);
      await poll("document.getElementById('lyric-drawer').classList.contains('open')", 3000);
      await sleep(400);

      // 用真实 LyricsView 灌 40 行(带译文),覆盖首行/中间/末行三种滚动位置
      const seed = await ev(`(async()=>{
        const m = await import('/js/ui.js');
        const lv = m.lyricsView;
        lv.static = false;
        lv.lines = Array.from({length:40},(_,i)=>({time:i*3, text:'Am I even human '+i, trans:'我还算是有人性吗 '+i}));
        lv.currentIdx = -1;
        lv._renderLines();
        return {rows:document.querySelectorAll('#lyric-body .lyric-line').length};
      })()`);
      check('S53 歌词区:40 行真实渲染就绪', seed?.rows === 40, JSON.stringify(seed));

      const geo = await ev(`(()=>{
        const d=document.getElementById('lyric-drawer'), h=document.querySelector('.lyric-head'), b=document.getElementById('lyric-body');
        return {drawerH:Math.round(d.getBoundingClientRect().height), headH:Math.round(h.getBoundingClientRect().height),
          bodyH:Math.round(b.getBoundingClientRect().height)};
      })()`);
      check('S53 布局:歌词区高度 = 卡片高 − 头部高(不再被 40vh padding 撑出溢出)',
        !!geo && Math.abs(geo.bodyH - (geo.drawerH - geo.headH)) <= 1, JSON.stringify(geo));

      // 连续 seek:模拟拖进度条到不同时间点(含回到开头与跳到末行)
      await ev(`(async()=>{const m=await import('/js/ui.js'); const lv=m.lyricsView;
        for (const t of [30, 60, 90, 105, 60, 0]) { lv.update(t); await new Promise(r=>setTimeout(r,110)); }
        return true;})()`);
      await sleep(300);

      const after = await ev(`(()=>{
        const d=document.getElementById('lyric-drawer'), h=document.querySelector('.lyric-head');
        const cover=document.getElementById('lyric-cover'), title=document.getElementById('lyric-title');
        const dTop=d.getBoundingClientRect().top;
        return {drawerScrollTop:Math.round(d.scrollTop),
          headTop:Math.round(h.getBoundingClientRect().top - dTop),
          coverTop:Math.round(cover.getBoundingClientRect().top - dTop),
          titleTop:Math.round(title.getBoundingClientRect().top - dTop),
          headInside:h.getBoundingClientRect().top >= dTop - 1,
          coverInside:cover.getBoundingClientRect().top >= dTop - 1,
          bodyScrollTop:Math.round(document.getElementById('lyric-body').scrollTop)};
      })()`);
      check('S53 拖进度条后:抽屉自身未被滚走(scrollTop 恒 0)',
        after?.drawerScrollTop === 0, JSON.stringify({ drawerScrollTop: after?.drawerScrollTop }));
      check('S53 拖进度条后:封面与歌名仍钉在卡片顶部(头部/封面均在可视区内)',
        after?.headInside === true && after?.coverInside === true &&
        after?.headTop === 0 && after?.coverTop > 0 && after?.coverTop < 60,
        JSON.stringify(after));
      check('S53 拖进度条后:歌词区自己滚到了新位置(不是整块不动)',
        (after?.bodyScrollTop || 0) > 0, JSON.stringify({ bodyScrollTop: after?.bodyScrollTop }));

      // 跳到末行:仍不能把头部顶出去
      await ev(`(async()=>{const m=await import('/js/ui.js'); m.lyricsView.update(999); return true;})()`);
      await sleep(400);
      const last = await ev(`(()=>{
        const d=document.getElementById('lyric-drawer'), h=document.querySelector('.lyric-head'), cover=document.getElementById('lyric-cover');
        const dTop=d.getBoundingClientRect().top;
        return {drawerScrollTop:Math.round(d.scrollTop),
          headInside:h.getBoundingClientRect().top >= dTop - 1,
          coverInside:cover.getBoundingClientRect().top >= dTop - 1};
      })()`);
      check('S53 跳到末行:头部与封面依然钉住',
        last?.drawerScrollTop === 0 && last?.headInside === true && last?.coverInside === true, JSON.stringify(last));

      // 收尾:恢复真实歌词状态,关掉抽屉(后面的段依赖 lyricsView 的真实数据)
      await ev(`(async()=>{const m=await import('/js/ui.js');
        const lv=m.lyricsView;
        lv.lines=[]; lv.currentIdx=-1; lv.static=false;
        document.getElementById('lyric-body').innerHTML='';
        const d=document.getElementById('lyric-drawer');
        if (d.classList.contains('open')) document.getElementById('lyric-close').click();
        return true;})()`);
      await poll("!document.getElementById('lyric-drawer').classList.contains('open')", 3000);
    });

    // S54 弱网点歌后立刻切屏:加载未完成时切走,回来必须自动播(不用再点一次)- 2026-12-07
    // 根因:suspendGraph 在 resolving/loading 阶段就挂起 AudioContext → 取链回来 play() 被吞;
    // 且 resumeGraph 只在 state==='suspended' 时 resume,快速切走切回(suspend 未落地)会永久卡住。
    await step('S54', async () => {
      await mkWavFixtures();
      const seed = await ev(`(async()=>{
        const {player}=await import('/js/player.js');
        player.clear();
        window.__s54 = {resolveDelay:0};
        // 打桩:延迟返回本地 WAV 的 blob URL,模拟弱网取链慢
        window.__S54URL = URL.createObjectURL(new Blob([window.__mkWav(20, 0x80)], {type:'audio/wav'}));
        player._resolveWithCache = async () => {
          await new Promise(r=>setTimeout(r, window.__s54.resolveDelay));
          return { urls:[window.__S54URL], reason:'' };
        };
        return {ok:true};
      })()`);
      check('S54 夹具就绪(慢速解析打桩 + 本地音频)', seed?.ok === true);

      // 1) resolving 阶段切屏 → 上下文不得被挂起(否则回来无声)
      await ev("window.__s54.resolveDelay = 5000");
      await ev("(async()=>{const {player}=await import('/js/player.js'); player.setQueue([{hash:'s54a',name:'弱网测试'}],0); return true;})()");
      check('S54 点播后进入 resolving', await poll("(async()=>{const {player}=await import('/js/player.js'); return player.state==='resolving';})()", 3000));
      await ev("window.__APP_LIFECYCLE_API.hide()");
      await sleep(1200);
      const ctxHidden = await ev("(async()=>{const {player}=await import('/js/player.js'); return player._ctx?.state||null;})()");
      check('S54 resolving 中切屏:AudioContext 不被挂起(修复前会 suspended)', ctxHidden === 'running', `ctx=${ctxHidden}`);

      // 2) 解析完成后在 hidden 下也能真出声(进度前进),不是 paused=false 的假播放
      check('S54 切屏期间加载完成 → 自动出声(state=playing 且进度前进)', await poll(
        "(async()=>{const {player}=await import('/js/player.js'); return player.state==='playing' && player.audio.currentTime>0.3;})()", 12000));
      await ev("window.__APP_LIFECYCLE_API.show()");
      const t1 = await ev("(async()=>{const {player}=await import('/js/player.js'); return player.audio.currentTime;})()");
      await sleep(1500);
      const t2 = await ev("(async()=>{const {player}=await import('/js/player.js'); return player.audio.currentTime;})()");
      const ctxRunning = await ev("(async()=>{const {player}=await import('/js/player.js'); return player._ctx?.state==='running';})()");
      check('S54 切回可见后:上下文 running 且进度继续前进', ctxRunning && t2 > t1 + 0.5, `t=${t1.toFixed(2)}→${t2.toFixed(2)}`);

      // 3) 真正暂停后切屏:内存优化仍要挂起(不能被本轮修复破坏)
      await ev("(async()=>{const {player}=await import('/js/player.js'); player.toggle(); return true;})()");
      await poll("(async()=>{const {player}=await import('/js/player.js'); return player.state==='paused';})()", 4000);
      await sleep(300);
      await ev("window.__APP_LIFECYCLE_API.hide()");
      check('S54 paused 时切屏:AudioContext 仍挂起(内存优化保留)', await poll(
        "(async()=>{const {player}=await import('/js/player.js'); return player._ctx?.state==='suspended';})()", 4000));

      // 4) 暂停态极速切走切回(suspend 尚未落地时 state 仍读 running)→ 必须同样唤醒
      await ev("window.__APP_LIFECYCLE_API.show()");
      await sleep(600);
      await ev("window.__APP_LIFECYCLE_API.hide()");
      await sleep(40);
      await ev("window.__APP_LIFECYCLE_API.show()");
      check('S54 极速切走切回:上下文不回落到 suspended(旧版判空 bug)', await poll(
        "(async()=>{const {player}=await import('/js/player.js'); return player._ctx?.state==='running';})()", 4000));

      // 5) 挂起态点播放按钮:playAt/toggle 的同曲分支必须自己唤醒上下文,不能靠"再点一次"
      await ev("window.__APP_LIFECYCLE_API.hide()");
      await poll("(async()=>{const {player}=await import('/js/player.js'); return player._ctx?.state==='suspended';})()", 4000);
      await ev("(async()=>{const {player}=await import('/js/player.js'); player.toggle(); return true;})()");
      await sleep(1200);
      const resumed = await ev("(async()=>{const {player}=await import('/js/player.js'); const a=player.audio; return {ctx:player._ctx?.state, paused:a.paused};})()");
      check('S54 挂起态点播放:自动唤醒上下文并出声', resumed?.ctx === 'running' && resumed?.paused === false, JSON.stringify(resumed));

      // 收尾:清队列/生命周期归位(打桩随页面重载失效,后续段不依赖)
      await ev("(async()=>{const {player}=await import('/js/player.js'); player.clear(); return true;})()");
      await ev("window.__APP_LIFECYCLE_API.show()");
      await sleep(400);
    });

    // S55 自己创建的歌单加歌(2026-12-11 先生定调:必须登录 + 只写自己创建的歌单 + 不跨平台)
    // 覆盖:①弹层两区分开(本地/平台)②未登录给明确文案且不发请求 ③跨平台拒绝
    //      ④酷狗 hash 校验 ⑤歌单 id 校验 ⑥平台歌单只列自己创建(他人/订阅的过滤掉)
    await step('S55', async () => {
      const mod = await ev(`(async()=>{
        const m = await import('/js/platform-playlists.js');
        return {ok:true, hasGet:typeof m.getMyCreatedPlaylists==='function',
                hasAdd:typeof m.addSongToPlatformPlaylist==='function'};
      })()`);
      check('S55 模块:导出取歌单/加歌两个能力', mod?.hasGet === true && mod?.hasAdd === true, JSON.stringify(mod));

      // 跨平台:酷狗歌加进网易云歌单 → 必须拒绝且不发请求
      const cross = await ev(`(async()=>{
        const m = await import('/js/platform-playlists.js');
        const r = await m.addSongToPlatformPlaylist('netease', '123', {source:'kugou', hash:'B3A52A7A958BF0AED0EBFBA2E9A818B7', name:'晴天'});
        return r;
      })()`);
      check('S55 跨平台:酷狗歌加网易云歌单被拒', cross?.ok === false && /跨平台/.test(cross?.error || ''), JSON.stringify(cross));

      // 反向:网易云歌加酷狗歌单
      const cross2 = await ev(`(async()=>{
        const m = await import('/js/platform-playlists.js');
        return await m.addSongToPlatformPlaylist('kugou', '999', {source:'netease', id:12345, name:'测试'});
      })()`);
      check('S55 跨平台:网易云歌加酷狗歌单被拒', cross2?.ok === false && /跨平台/.test(cross2?.error || ''), JSON.stringify(cross2));

      // 酷狗 hash 校验:非法 hash 直接拒(不发上游)
      const badHash = await ev(`(async()=>{
        const m = await import('/js/platform-playlists.js');
        return await m.addSongToPlatformPlaylist('kugou', '123', {source:'kugou', hash:'not-a-hash', name:'x'});
      })()`);
      check('S55 酷狗:非法 hash 被本地拦截', badHash?.ok === false && /hash/.test(badHash?.error || ''), JSON.stringify(badHash));

      // 歌单 id 校验
      const badId = await ev(`(async()=>{
        const m = await import('/js/platform-playlists.js');
        return await m.addSongToPlatformPlaylist('kugou', 'abc', {source:'kugou', hash:'B3A52A7A958BF0AED0EBFBA2E9A818B7', name:'x'});
      })()`);
      check('S55 酷狗:非法歌单 id 被本地拦截', badId?.ok === false && /歌单 id/.test(badId?.error || ''), JSON.stringify(badId));

      // 未登录:取歌单列表返回空,不发上游请求
      const anon = await ev(`(async()=>{
        localStorage.removeItem('vmp.login.v1');
        localStorage.removeItem('vmp.login.netease.v1');
        const m = await import('/js/platform-playlists.js');
        const k = await m.getMyCreatedPlaylists('kugou');
        const n = await m.getMyCreatedPlaylists('netease');
        return {k:k.length, n:n.length};
      })()`);
      check('S55 未登录:三平台都拿不到可写歌单(空列表)', anon?.k === 0 && anon?.n === 0, JSON.stringify(anon));

      // 弹层结构:真实点开「加入歌单」弹层,断言分区标题出现(本地歌单 / 平台歌单)。
      // 钩子挂在 window 上(ui.js 不是 export),不是模块命名空间 —— 直接取 window.__APP_ADD_UI_TEST
      const layout = await ev(`(async()=>{
        await import('/js/ui.js');
        window.__APP_ADD_UI_TEST({source:'kugou', hash:'B3A52A7A958BF0AED0EBFBA2E9A818B7', name:'晴天'});
        await new Promise(r=>setTimeout(r,150));
        const heads=[...document.querySelectorAll('.vmp-sec')].map(e=>e.textContent);
        return {heads, secs:heads.length};
      })()`);
      check('S55 弹层:本地/平台两区分区标题都渲染',
        layout?.secs >= 2 && layout.heads.some((h)=>/本地歌单/.test(h)) && layout.heads.some((h)=>/账号歌单/.test(h)),
        JSON.stringify(layout));

      // 平台区未登录文案(上面已清 localStorage)
      const anonTip = await ev(`(()=>{const b=document.getElementById('vmp-plat-list'); return {text:(b?.textContent||'').trim()};})()`);
      check('S55 弹层未登录:平台区给出「登录后才能加进平台歌单」提示',
        /未登录/.test(anonTip?.text || '') && /登录/.test(anonTip?.text || ''), JSON.stringify(anonTip));

      // 关掉弹层,别影响后续段落
      await ev(`(()=>{document.querySelector('.vmp-overlay')?.remove(); return true;})()`);

      // 平台歌单列表:已登录但没建过歌单 → 空;这里用伪造非空以验证过滤逻辑不报错
      const filtered = await ev(`(async()=>{
        const m = await import('/js/platform-playlists.js');
        // 网易云:creator 不是自己的、subscribed=true 的必须被过滤(anonymous 返回空,过滤逻辑不抛错)
        const r = await m.getMyCreatedPlaylists('netease').catch(()=>null);
        return {isArray:Array.isArray(r)};
      })()`);
      check('S55 网易云:歌单过滤逻辑不抛错并返回数组', filtered?.isArray === true, JSON.stringify(filtered));
    });

    // S56 键位设置(2026-12-12):设置页「键位」组自定义播放控制快捷键
    // 覆盖:①组内 8 个动作渲染 ②默认键位生效(空格/方向键/M)③录制改键后新键生效、旧键失效
    //      ④冲突拒绝 ⑤清除绑定 ⑥恢复默认 ⑦输入框内不触发 ⑧持久化(刷新后仍生效)
    await step('S56', async () => {
      const press = async (combo) => {
        const [code, ...mods] = combo.split('+').reverse();
        const mod = { ctrlKey: mods.includes('Ctrl'), altKey: mods.includes('Alt'), shiftKey: mods.includes('Shift'), metaKey: mods.includes('Meta') };
        await ev(`(()=>{window.dispatchEvent(new KeyboardEvent('keydown', { key:'', code:${JSON.stringify(code)}, bubbles:true, ${Object.entries(mod).map(([k, v]) => `${k}:${v}`).join(', ')} })); return true;})()`);
        await sleep(120);
      };
      const lastAction = () => ev("window.__APP_KEYS?.last?.action || ''");

      // 1) 模块与设置页 UI
      await openDrawer();
      await ev("document.querySelector('.drawer-tab-btn[data-tab=settings]').click()");
      const ui = await ev(`(()=>{const l=document.getElementById('set-key-list');
        return {rows:l?l.querySelectorAll('.set-key-btn').length:0,
                names:[...document.querySelectorAll('.set-key-name')].map(e=>e.textContent),
                reset:!!document.getElementById('set-key-reset')};})()`);
      check('S56 设置页:键位组包含 8 个动作 + 恢复默认入口', ui?.rows === 8 && ui?.reset === true, JSON.stringify(ui));
      check('S56 设置页:动作名覆盖播放/切歌/音量',
        ['播放 / 暂停', '下一首', '上一首', '音量 +5%', '静音切换'].every((n) => ui?.names?.includes(n)), JSON.stringify(ui?.names));

      // 2) 默认键位:空格暂停 / → 下一首 / ↑ 音量
      await press('Space');
      const playHit = await lastAction();
      check('S56 默认键:空格命中「播放 / 暂停」', playHit === 'togglePlay', playHit);
      await press('ArrowRight');
      const nextHit = await lastAction();
      check('S56 默认键:→ 命中「下一首」', nextHit === 'next', nextHit);
      const volBefore = await ev("(async()=>{const {player}=await import('/js/player.js'); return player.volume;})()");
      await press('ArrowUp');
      const volAfter = await ev("(async()=>{const {player}=await import('/js/player.js'); return player.volume;})()");
      check('S56 默认键:↑ 音量 +5%', Math.abs(volAfter - Math.min(1, volBefore + 0.05)) < 1e-6, `${volBefore}→${volAfter}`);

      // 3) 录制改键:点「下一首」按钮 → 按 Ctrl+K → 新键生效、旧键（→）不再切歌
      const rebind = await ev(`(async()=>{
        const k = await import('/js/keybindings.js');
        document.querySelector('.set-key-btn[data-action=next]').click();
        window.dispatchEvent(new KeyboardEvent('keydown', { key:'k', code:'KeyK', ctrlKey:true, bubbles:true }));
        await new Promise(r=>setTimeout(r,80));
        return {b:k.getBindings().next, label:document.querySelector('.set-key-btn[data-action=next]').textContent,
                custom:document.querySelector('.set-key-btn[data-action=next]').classList.contains('custom'),
                stored:localStorage.getItem('vmp.keybinds.v1')};
      })()`);
      check('S56 改键:录制 Ctrl+K 后写入 next', rebind?.b === 'Ctrl+KeyK' && /Ctrl/.test(rebind?.label || ''),
        JSON.stringify({ b: rebind?.b, label: rebind?.label }));
      check('S56 改键:自定义键位高亮 + 落盘', rebind?.custom === true && /Ctrl\+KeyK/.test(rebind?.stored || ''), rebind?.stored);
      await ev("window.__APP_KEYS.last = null");
      await press('ArrowRight');
      check('S56 改键:旧键 → 已不再触发（未被新键占用则无命中）', (await lastAction()) === '', await lastAction());
      await press('Ctrl+KeyK');
      check('S56 改键:新键 Ctrl+K 触发下一首', (await lastAction()) === 'next', await lastAction());

      // 4) 冲突:把「上一首」也绑到 Ctrl+K 必须被拒,且原绑定不变
      const clash = await ev(`(async()=>{
        const k = await import('/js/keybindings.js');
        const r = k.setBinding('prev', 'Ctrl+KeyK');
        return {ok:r.ok, reason:r.reason, who:r.who, prev:k.getBindings().prev};
      })()`);
      check('S56 冲突:重复组合被拒绝且给出占用者',
        clash?.ok === false && clash?.reason === 'conflict' && /下一首/.test(clash?.who || ''), JSON.stringify(clash));

      // 5) 保留键:Esc / Ctrl+B 不可绑定
      const reserved = await ev(`(async()=>{const k=await import('/js/keybindings.js');
        return {esc:k.setBinding('mute','Escape').reason, b:k.setBinding('mute','Ctrl+KeyB').reason};})()`);
      check('S56 保留键:Esc 与 Ctrl+B 被拒', reserved?.esc === 'reserved' && reserved?.b === 'reserved', JSON.stringify(reserved));

      // 6) 清除绑定:Backspace → 显示「未绑定」且按键不再触发
      const cleared = await ev(`(async()=>{
        const k = await import('/js/keybindings.js');
        document.querySelector('.set-key-btn[data-action=togglePlay]').click();
        window.dispatchEvent(new KeyboardEvent('keydown', { key:'Backspace', code:'Backspace', bubbles:true }));
        await new Promise(r=>setTimeout(r,80));
        return {v:k.getBindings().togglePlay, label:document.querySelector('.set-key-btn[data-action=togglePlay]').textContent.trim()};
      })()`);
      check('S56 清除:Backspace 解绑并显示「未绑定」', cleared?.v === '' && cleared?.label === '未绑定', JSON.stringify(cleared));
      await ev("window.__APP_KEYS.last = null");
      await press('Space');
      check('S56 清除:空格不再命中', (await lastAction()) === '', await lastAction());

      // 7) 输入框内不触发(焦点在搜索框时按空格不该切播放)
      const guard = await ev(`(async()=>{
        const inp=document.getElementById('search-input');
        const before=window.__APP_KEYS?.last?.action||'';
        inp.dispatchEvent(new KeyboardEvent('keydown', {key:'KeyM', code:'KeyM', bubbles:true}));
        return {before, after:window.__APP_KEYS?.last?.action||''};
      })()`);
      check('S56 守卫:输入框内按键不触发全局键位', guard?.before === guard?.after, JSON.stringify(guard));

      // 8) 恢复默认:清覆盖表,next 回 →、togglePlay 回空格
      const reset = await ev(`(async()=>{
        document.getElementById('set-key-reset').click();
        await new Promise(r=>setTimeout(r,80));
        const k = await import('/js/keybindings.js');
        return {next:k.getBindings().next, play:k.getBindings().togglePlay, stored:localStorage.getItem('vmp.keybinds.v1')};
      })()`);
      check('S56 恢复默认:next→→ / 播放→空格 / 覆盖表清空',
        reset?.next === 'ArrowRight' && reset?.play === 'Space' && !JSON.parse(reset?.stored || '{}')?.next, JSON.stringify(reset));

      // 9) 持久化:改键后重新求值模块(带 ?v= 绕开 ESM 缓存)→ 新实例从 localStorage 读到同一份键位
      //    不真刷页面:本段紧邻 S9 审计,Page.reload 会带入队列恢复等网络噪声
      const persisted = await ev(`(async()=>{
        const k = await import('/js/keybindings.js');
        k.setBinding('mute','Ctrl+KeyM');
        const fresh = await import('/js/keybindings.js?fresh=1');
        const r = {st: fresh.getBindings().mute, raw: JSON.parse(localStorage.getItem('vmp.keybinds.v1')||'{}').mute};
        k.resetBindings();
        return r;
      })()`);
      check('S56 持久化:落盘后新实例读到同一键位', persisted?.st === 'Ctrl+KeyM' && persisted?.raw === 'Ctrl+KeyM', JSON.stringify(persisted));
      const afterReset = await ev("window.__APP_KEYS?.bindings?.mute || ''");
      check('S56 收尾:恢复默认后静音键回到 M', afterReset === 'KeyM', afterReset);
      await ev("document.querySelector('.drawer-tab-btn[data-tab=browse]').click()");
    });

    // S59 键位全局热键(2026-12-16):设置页每行动作可勾「全局」,主窗失焦 / 最小化后由
    // Electron 主进程 globalShortcut 注册、后台触发回传动作。默认全关;单键允许但有警告。
    // 覆盖:①UI 8 个全局开关、默认全关、网页版置灰 / 安装版可用 ②event.code → accelerator 转换
    //      ③单键可开、未绑定拒绝 ④持久化 _global + 清空键位自动关 + 新实例读回 + 恢复默认清空
    //      ⑤模拟 Electron 桥:下发清单 / 后台触发回传 via=global / 失败状态写 marker
    //      ⑥设置页勾选生效、单键勾选弹警告
    await step('S59', async () => {
      await openDrawer();
      await ev("document.querySelector('.drawer-tab-btn[data-tab=settings]').click()");
      await sleep(150);
      const ui = await ev(`(()=>{const l=document.getElementById('set-key-list');
        const cbs=[...document.querySelectorAll('.set-key-global-cb')];
        return {rows:l?l.querySelectorAll('.set-key-btn').length:0,
                globals:cbs.length, disabled:cbs.filter(c=>c.disabled).length,
                checked:cbs.filter(c=>c.checked).length,
                support: typeof window.vmpShell?.setGlobalKeys==='function'};})()`);
      check('S59 设置页:8 个动作各有全局开关', ui?.rows === 8 && ui?.globals === 8, JSON.stringify(ui));
      check('S59 设置页:默认全局全关', ui?.checked === 0, JSON.stringify(ui?.checked));
      check('S59 设置页:网页版置灰 / 安装版可用', ui?.disabled === (ui?.support ? 0 : 8), JSON.stringify(ui));

      // 纯函数:event.code 组合 → Electron accelerator
      const acc = await ev(`(async()=>{const k=await import('/js/keybindings.js');
        return {a:k.toAccelerator('Ctrl+ArrowRight'), b:k.toAccelerator('Space'), c:k.toAccelerator('KeyM'),
                d:k.toAccelerator('Shift+Digit1'), e:k.toAccelerator('Meta+ArrowUp'), f:k.toAccelerator('AudioVolumeUp'),
                mac:/Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '')};})()`);
      const wantMeta = acc?.mac ? 'Command+Up' : 'Super+Up';
      check('S59 accelerator: Ctrl+→ / Space / M / Shift+1 / Meta / 未知键为空',
        acc?.a === 'Control+Right' && acc?.b === 'Space' && acc?.c === 'M' && acc?.d === 'Shift+1' && acc?.e === wantMeta && acc?.f === '',
        JSON.stringify(acc));

      // 默认全关、单键允许、未绑定拒绝
      const api = await ev(`(async()=>{const k=await import('/js/keybindings.js');
        const defaults=k.getGlobals();
        const s1=k.setGlobal('mute', true);
        const g1=k.getGlobals().mute;
        k.setGlobal('mute', false);
        k.setBinding('prev','');
        const s2=k.setGlobal('prev', true);
        k.setBinding('prev','ArrowLeft');
        return {defaults:Object.values(defaults).every(v=>v===false), s1, g1, s2};})()`);
      check('S59 默认全局全关', api?.defaults === true);
      check('S59 单键 M 允许开启全局', api?.s1?.ok === true && api?.g1 === true, JSON.stringify(api?.s1));
      check('S59 未绑定键位不能开全局', api?.s2?.ok === false && api?.s2?.reason === 'unbound', JSON.stringify(api?.s2));

      // 开启 next 全局 → 落盘 _global + 清空键位自动关全局 + 新实例读回 + 恢复默认清空
      const persist = await ev(`(async()=>{const k=await import('/js/keybindings.js');
        const r=k.setGlobal('next', true);
        const raw=JSON.parse(localStorage.getItem('vmp.keybinds.v1')||'{}');
        k.setBinding('next','');
        const off=k.getGlobals().next;
        k.setBinding('next','ArrowRight');
        k.setGlobal('next', true);
        const fresh=await import('/js/keybindings.js?g=1');
        const freshG=fresh.getGlobals().next;
        k.resetBindings();
        return {r, saved:raw._global?.next, off, freshG, afterReset:k.getGlobals().next};})()`);
      check('S59 开启全局落盘 _global.next', persist?.r?.ok === true && persist?.saved === true, JSON.stringify(persist));
      check('S59 清除键位自动关全局', persist?.off === false);
      check('S59 持久化:新实例读到全局开关', persist?.freshG === true);
      check('S59 恢复默认:全局开关清空', persist?.afterReset === false);

      // 模拟 Electron 桥(仅浏览器版测试运行时注入;安装版自带真实 vmpShell 不覆盖)
      if (!ui?.support) {
        const bridge = await ev(`(async()=>{
          const sent=[];
          window.vmpShell = {
            setGlobalKeys: (list)=>{ sent.push(list); return Promise.resolve({ok:true,focused:true,active:false,count:0,total:list.length,failed:[]}); },
            onGlobalKey: (cb)=>{ window.__S59_FIRE=cb; },
            onGlobalStatus: (cb)=>{ window.__S59_STATUS=cb; },
          };
          const k=await import('/js/keybindings.js');
          k.setGlobal('next', true);
          await new Promise(r=>setTimeout(r,60));
          const list=sent[sent.length-1];
          window.__APP_KEYS.last=null;
          window.__S59_FIRE('next');
          const last=window.__APP_KEYS.last;
          window.__S59_STATUS({failed:['next']});
          const status=window.__APP_KEYS.globalStatus;
          k.resetBindings();
          return {list, last, status, hasFire:typeof window.__S59_FIRE==='function'};})()`);
        check('S59 桥:下发清单只含已开全局键位 + accelerator',
          bridge?.list?.length === 1 && bridge.list[0].id === 'next' && bridge.list[0].accelerator === 'Right', JSON.stringify(bridge?.list));
        check('S59 桥:后台触发回调执行动作(via=global)', bridge?.last?.action === 'next' && bridge?.last?.via === 'global', JSON.stringify(bridge?.last));
        check('S59 桥:注册失败状态写入 marker', bridge?.status?.failed?.[0] === 'next', JSON.stringify(bridge?.status));

        // 设置页 UI 交互:注入模拟桥后重新渲染 → 勾选「全局」;单键勾选弹警告
        const ui2 = await ev(`(async()=>{
          window.vmpShell = {
            setGlobalKeys: (l)=>Promise.resolve({ok:true,focused:true,active:false,count:l.length,total:l.length,failed:[]}),
            onGlobalKey: ()=>{}, onGlobalStatus: ()=>{},
          };
          const k=await import('/js/keybindings.js');
          document.querySelector('.drawer-tab-btn[data-tab=browse]').click();
          document.querySelector('.drawer-tab-btn[data-tab=settings]').click();
          await new Promise(r=>setTimeout(r,180));
          const cb=document.querySelector('.set-key-global-cb[data-action=next]');
          const before={enabled:!!cb && !cb.disabled};
          cb && cb.click();
          await new Promise(r=>setTimeout(r,150));
          const on=k.getGlobals().next;
          const cbMute=document.querySelector('.set-key-global-cb[data-action=mute]');
          cbMute && cbMute.click();
          await new Promise(r=>setTimeout(r,150));
          const warn=[...document.querySelectorAll('.toast')].map(t=>t.textContent).join('|');
          const muteGlobal=k.getGlobals().mute;
          k.resetBindings();
          delete window.vmpShell; delete window.__S59_FIRE; delete window.__S59_STATUS;
          return {before, on, warn, muteGlobal};})()`);
        check('S59 设置页:勾选 next 全局生效', ui2?.before?.enabled === true && ui2?.on === true, JSON.stringify(ui2));
        check('S59 设置页:单键全局勾选弹警告', /单键/.test(ui2?.warn || '') && ui2?.muteGlobal === true, JSON.stringify(ui2?.warn));
        // 收尾:重新渲染成无桥状态
        await ev("document.querySelector('.drawer-tab-btn[data-tab=browse]').click(); document.querySelector('.drawer-tab-btn[data-tab=settings]').click(); true");
        await sleep(120);
      }
      await ev("document.querySelector('.drawer-tab-btn[data-tab=browse]').click()");
    });

    // S58 列表内检索(2026-12 先生定调「播放列表做的是检索功能」):
    // 歌单曲目/专辑曲目/推荐/搜索结果页顶部检索框,只过滤当前列表,保留原下标,不改队列、不触发全站搜索
    await step('S58', async () => {
      await mkWavFixtures();
      await ev("window.__APP_LOCAL_API.reset()");
      await ev("(()=>{try{const k='vmp.myplaylists.v1'; const a=JSON.parse(localStorage.getItem(k)||'[]'); localStorage.setItem(k, JSON.stringify(a.filter(p=>!(String(p.specialid||'').startsWith('local:')))));}catch{} return true;})()");
      await ev("(async()=>{const {createLocalPlaylistFromFiles}=await import('/js/ui.js'); await createLocalPlaylistFromFiles([window.__wavA, window.__wavB]); return true;})()");
      await openDrawer();
      await ev("document.querySelector('.nav-item[data-view=my]').click()");
      await poll("document.querySelectorAll('#main .card').length > 0", 8000);
      // 只点本地歌单卡(避免前序测试残留的在线歌单卡抢先)
      await ev(`(()=>{const c=[...document.querySelectorAll('#main .card')].find(x=>/测试静音A/.test(x.querySelector('.card-name')?.textContent||''));
        (c||document.querySelector('#main .card')).click(); return true;})()`);
      await poll("document.querySelectorAll('#main .song-row, #main .song-card').length === 2", 8000);
      const listUi = await ev(`(()=>{const i=document.getElementById('list-search-input');
        return { input:!!i, clear:!!document.getElementById('list-search-clear'), ph:i?.placeholder||'' };})()`);
      check('S58 歌单曲目页:有列表内检索框与清空按钮',
        listUi?.input === true && listUi.clear === true && /当前列表/.test(listUi.ph), JSON.stringify(listUi));

      const globalBefore = await ev("document.getElementById('search-input')?.value || ''");
      await ev(`(()=>{const i=document.getElementById('list-search-input');
        i.value='静音B'; i.dispatchEvent(new Event('input',{bubbles:true})); return true;})()`);
      await sleep(250);
      const filtered = await ev(`(()=>{
        const rows=[...document.querySelectorAll('#main .song-row, #main .song-card')];
        return { n:rows.length, names:rows.map(r=>r.querySelector('.row-name, .card-name')?.textContent||''),
                 idx:rows.map(r=>r.dataset.i) };})()`);
      check('S58 列表检索:只过滤当前列表,匹配行保留原下标',
        filtered?.n === 1 && /静音B/.test(filtered.names[0] || '') && filtered.idx.join(',') === '1',
        JSON.stringify(filtered));

      // 检索只作用于当前列表:全局搜索框值不动、队列不被改
      const side = await ev(`(async()=>{const {player}=await import('/js/player.js');
        return { global:document.getElementById('search-input')?.value||'', queue:player.getQueue().length };})()`);
      check('S58 列表检索:不触发全站搜索、不改播放队列',
        side?.global === globalBefore && side.queue === 2, JSON.stringify({ side, globalBefore }));

      // 无匹配 → 空态;清空 → 恢复 2 首
      await ev(`(()=>{const i=document.getElementById('list-search-input');
        i.value='不存在的歌名xyz'; i.dispatchEvent(new Event('input',{bubbles:true})); return true;})()`);
      await sleep(200);
      const noMatch = await ev(`({ rows:document.querySelectorAll('#main .song-row, #main .song-card').length,
        text:document.querySelector('#main .state-box')?.textContent||'' })`);
      check('S58 列表检索:无匹配显示空态', noMatch?.rows === 0 && /没有匹配/.test(noMatch.text), JSON.stringify(noMatch));
      await ev("document.getElementById('list-search-clear').click()");
      await sleep(200);
      const restored = await ev(`({ rows:document.querySelectorAll('#main .song-row, #main .song-card').length,
        val:document.getElementById('list-search-input')?.value||'' })`);
      check('S58 列表检索:清空恢复完整列表', restored?.rows === 2 && restored.val === '', JSON.stringify(restored));

      // 推荐页也有同一套列表内检索
      await ev("document.querySelector('.nav-item[data-view=recommend]').click()");
      await poll("document.querySelectorAll('#main .song-card, #main .song-row').length > 0", 20000);
      const recUi = await ev("!!document.querySelector('#main #list-search-input')");
      check('S58 推荐页:同样有列表内检索框', recUi === true);

      // 清场
      await ev("(async()=>{const {player}=await import('/js/player.js'); player.clear(); return true;})()");
      await ev("localStorage.removeItem('vmp.myplaylists.v1')");
      await ev("window.__APP_LOCAL_API.reset()");
      await sleep(400);
    });

    // S57 工坊网页壁纸(2026-12 接入,对齐 dsh-wallpaper-engine 插件):project.json type=web。
    // ① 清单 web 计数 + HTML 入口 ② 画廊混排 + 网页角标 ③ 入口 HTML 由服务端注入 site-root / WE shim /
    // 焦点围栏 / 属性 seed / Web Storage 桥,响应带 CORS ④ WebWallGL 宿主页挂出 sandbox iframe
    // ⑤ 生命周期暂停/恢复 ⑥ POST __we-storage 落盘回种 ⑦ 清除回收
    await step('S57', async () => {
      const inv = await ev(`fetch('/api/we/inventory').then(r=>r.json())
        .then(d=>({ok:d.ok, webCount:d.webCount,
                   webs:(d.items||[]).filter(i=>i.type==='web'&&i.token&&i.file),
                   first:(d.items||[]).find(i=>i.type==='web'&&i.token&&i.file)||null}))`);
      if (!inv?.ok || !inv.webs?.length) {
        console.log(`SKIP  S57 工坊网页壁纸(本机未检测到网页项目:${JSON.stringify(inv)})`);
        return;
      }
      check('S57 清单:web 项目带 token + HTML 主文件 + webCount',
        inv.webCount === inv.webs.length && inv.webCount > 0
        && !!inv.first?.token && /\.html?$/i.test(inv.first.file),
        JSON.stringify({ webCount: inv.webCount, title: inv.first?.title, file: inv.first?.file }));

      // 服务端注入 + CORS/OPTIONS + 属性 seed(只有声明了 general.properties 的壁纸才有)
      const inj = await ev(`(async()=>{
        const w=${JSON.stringify(inv.first)};
        const base='/api/we/files/'+encodeURIComponent(w.token)+'/';
        const r=await fetch(base+w.file); const t=await r.text();
        let pj={}; try{ pj=await (await fetch(base+'project.json')).json(); }catch(e){}
        const hasProps=!!(pj&&pj.general&&pj.general.properties);
        const opt=await fetch(base+w.file,{method:'OPTIONS',headers:{Origin:'null','Access-Control-Request-Method':'GET'}});
        return { status:r.status, ctype:r.headers.get('content-type')||'',
                 acao:r.headers.get('access-control-allow-origin')||'',
                 siteRoot:t.includes('window.__weSiteRoot='), shim:t.includes('__weShimInstalled'),
                 focus:t.includes('__weFocusGuard'), seed:!hasProps||t.includes('__weSeedProps'),
                 storage:t.includes('__weStorageSeed'),
                 opt:opt.status, optAcao:opt.headers.get('access-control-allow-origin')||'' };
      })()`);
      check('S57 注入:入口 HTML 带 site-root/shim/focus-guard/seed/storage,ACAO * 且 OPTIONS 204',
        inj?.status === 200 && /text\/html/.test(inj.ctype || '') && inj.acao === '*'
        && inj.siteRoot === true && inj.shim === true && inj.focus === true && inj.seed === true
        && inj.storage === true && inj.opt === 204 && inj.optAcao === '*', JSON.stringify(inj));

      await openDrawer();
      await ev("document.querySelector('.drawer-tab-btn[data-tab=visual]').click()");
      await poll("!document.getElementById('visual-pane').hidden", 3000);
      await ev("document.getElementById('wp-scene-pick')?.click()");
      await poll("document.getElementById('wp-scene-modal')?.classList.contains('open')===true", 6000, 300);
      const grid = await poll("document.querySelectorAll('#wp-scene-grid .wp-scene-item').length>0", 20000, 500);
      const gallery = await ev(`(()=>{
        const items=[...document.querySelectorAll('#wp-scene-grid .wp-scene-item')];
        const webs=items.filter(b=>b.dataset.type==='web');
        return { n:items.length, webs:webs.length,
                 badge:webs[0]?.querySelector('.wp-scene-badge')?.textContent||'',
                 status:document.getElementById('wp-scene-status')?.textContent||'',
                 marker:window.__APP_WP_WEB_COUNT||0 };
      })()`);
      check('S57 画廊:网页壁纸与场景/视频混排,带「网页」角标 + 状态行计数',
        grid === true && gallery.webs > 0 && gallery.badge === '网页'
        && /网页 \d+/.test(gallery.status) && gallery.marker === gallery.webs, JSON.stringify(gallery));

      // 点选第一个网页壁纸 → 宿主 iframe(场景/网页共用 /scene-wallpaper.html)→ 引擎挂 sandbox iframe
      const picked = await ev(`(()=>{const b=[...document.querySelectorAll('#wp-scene-grid .wp-scene-item')].find(x=>x.dataset.type==='web');
        if(!b) return null; const t=b.dataset.title; b.click(); return t;})()`);
      const hasFrame = await poll("!!document.querySelector('.wallpaper-scene')", 8000, 300);
      const fInfo = await ev(`(()=>{const f=document.querySelector('.wallpaper-scene');
        return f ? { src:f.getAttribute('src')||'', inLayer:!!f.closest('#wallpaper-layer'),
                     type:JSON.parse(localStorage.getItem('vmp.wallpaper.v1')||'{}').type||'',
                     marker:window.__APP_WALLPAPER||'' } : null;})()`);
      check('S57 套用:出现宿主 iframe(src 指向 /scene-wallpaper.html),配置落盘 type=web',
        hasFrame === true && !!fInfo && fInfo.inLayer === true
        && /\/scene-wallpaper\.html\?token=/.test(fInfo.src) && fInfo.type === 'web' && fInfo.marker === 'web',
        JSON.stringify({ picked, fInfo }));

      const live = await poll("window.__APP_WALLPAPER_API.sceneState().phase==='live'", 90000, 1000);
      const inner = await ev(`(()=>{const f=document.querySelector('.wallpaper-scene');
        const d=f&&f.contentDocument; const i=d&&d.querySelector('#wp iframe');
        return i ? { src:i.getAttribute('src')||'', sandbox:i.getAttribute('sandbox')||'' } : null;})()`);
      check('S57 渲染:WebWallGL 挂出网页 iframe(sandbox=allow-scripts,src 指向 /api/we/files)',
        live === true && !!inner && inner.sandbox === 'allow-scripts'
        && String(inner.src || '').includes('/api/we/files/'),
        JSON.stringify({ live, inner }));

      await ev('window.__APP_LIFECYCLE_API?.hide?.()');
      const paused = await poll("window.__APP_WALLPAPER_API.sceneState().paused===true", 6000, 300);
      await ev('window.__APP_LIFECYCLE_API?.show?.()');
      const resumed = await poll("window.__APP_WALLPAPER_API.sceneState().paused===false", 10000, 300);
      check('S57 生命周期:隐藏暂停、恢复续跑', paused === true && resumed === true,
        `paused=${paused} resumed=${resumed}`);

      // Web Storage:POST → 落盘 → 再次取 HTML 带种子(写回空,不污染)
      const store = await ev(`(async()=>{
        const w=${JSON.stringify(inv.first)};
        const base='/api/we/files/'+encodeURIComponent(w.token)+'/';
        const post=(body)=>fetch(base+'__we-storage',{method:'POST',
          headers:{'Content-Type':'text/plain;charset=UTF-8'},body:JSON.stringify(body)});
        const r=await post({storage:{s57:'ok-57'}}); const j=await r.json().catch(()=>({}));
        const t=await (await fetch(base+w.file)).text();
        await post({storage:{}});
        return { status:r.status, ok:j.ok, injected:t.includes('ok-57') };
      })()`);
      check('S57 存储:POST __we-storage 落盘,再次取 HTML 带种子',
        store?.status === 200 && store?.ok === true && store?.injected === true, JSON.stringify(store));

      await ev('window.__APP_WALLPAPER_API.clearWallpaper()');
      const cleared = await poll("!document.querySelector('.wallpaper-scene')", 4000, 300);
      const after = await ev(`({ marker:window.__APP_WALLPAPER||'',
        type:JSON.parse(localStorage.getItem('vmp.wallpaper.v1')||'{}').type||'' })`);
      check('S57 清除:宿主 iframe 回收 + 配置回 none',
        cleared === true && after.type === 'none', JSON.stringify(after));
    });

    // S60 桌词位置预设(2026-12-27 先生要求):九宫格内置预设(下方居中等) + 自定义预设
    // + 拖动改 JS 拖动后不再因主进程 setAlwaysOnTop 打断系统移动循环而卡死
    await step('S60', async () => {
      await ev("localStorage.removeItem('vmp.dlPosPresets.v1')");
      await ev("document.getElementById('desktop-lyrics-btn').click()");
      check('S60 桌词:打开小窗', await poll("window.__APP_DESKTOP_LYRICS === '1'", 5000));
      const t60 = await attachTarget('desktop-lyrics.html');
      check('S60 小窗:目标存在', !!t60);
      if (!t60) return;
      const ws60 = new WebSocket(t60.webSocketDebuggerUrl);
      await new Promise((res, rej) => { ws60.onopen = res; ws60.onerror = () => rej(new Error('ws60 connect failed')); });
      const cdp60 = new CDP(ws60);
      await cdp60.send('Runtime.enable');
      await cdp60.send('Log.enable');
      const ev60 = async (expr) => {
        const r = await cdp60.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
        if (r.exceptionDetails) throw new Error('小窗异常: ' + ((r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'unknown').slice(0, 200)) + ' @ ' + expr.slice(0, 80));
        return r.result?.value;
      };
      const poll60 = async (expr, timeout = 4000, interval = 250) => {
        const t0 = Date.now();
        while (Date.now() - t0 < timeout) {
          try { if (await ev60(expr)) return true; } catch { return false; }
          await sleep(interval);
        }
        return false;
      };
      // 可调整大小(2026-12-27 回归):主进程保持 resizable:true,用户调整后清 dlMoveSize;
      // 拖动条边缘 8px 让给系统 resize(真实鼠标拖右边缘验证过)
      const mainSrc60 = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.js'), 'utf8');
      check('S60 小窗:主进程保持可调整大小(resizable: true + will-resize 清拖动尺寸缓存)',
        /resizable:\s*true/.test(mainSrc60) && !/resizable:\s*false/.test(mainSrc60)
        && /child\.on\('will-resize',\s*resetDlMoveSize\)/.test(mainSrc60)
        && !/child\.on\('resize',\s*resetDlMoveSize\)/.test(mainSrc60));
      check('S60 小窗:窗口边缘 8px 不启动拖动(留给系统调整大小)',
        await ev60("(async()=>{const m=await import('/js/dl-position.js'); return m.isWindowResizeEdge(100,2,560,300)===true && m.isWindowResizeEdge(100,20,560,300)===false;})()") === true);
      check('S60 小窗:有「位置」按钮且菜单默认隐藏',
        await ev60("!!document.getElementById('dl-pos') && document.getElementById('dl-pos-menu').hidden === true") === true);
      // 未锁定态显示窗口边框(2026-12-27 新增);锁定态隐藏
      check('S60 小窗:未锁定显示边框',
        await ev60("document.documentElement.dataset.locked !== '1' && getComputedStyle(document.getElementById('dl-root')).boxShadow !== 'none'") === true);
      await ev60("document.getElementById('dl-pos').click(); true");
      check('S60 菜单:打开后 9 个内置预设可见',
        await poll60("(()=>{const m=document.getElementById('dl-pos-menu'); return !m.hidden && m.querySelectorAll('.dl-pos-btn').length===9;})()"));
      // 下方居中:目标坐标 = 可用工作区居中、贴底留 16px 边距
      await ev60("document.querySelector('.dl-pos-btn[data-pos=bottom-center]').click(); true");
      const pos1 = await ev60(`(()=>{const a=window.screen; const w=window.outerWidth, h=window.outerHeight;
        const m=16; const sx=a.availLeft||0, sy=a.availTop||0;
        const ex=Math.round(sx+(a.availWidth-w)/2), ey=Math.round(sy+(a.availHeight-h))-m;
        const got=window.__APP_DL_POS_LAST||null;
        return {ex, ey, got, menuHidden:document.getElementById('dl-pos-menu').hidden};})()`);
      check('S60 下方居中:目标坐标正确 + 菜单自动关闭',
        !!pos1?.got && Math.abs(pos1.got.x - pos1.ex) <= 2 && Math.abs(pos1.got.y - pos1.ey) <= 2 && pos1.menuHidden === true,
        JSON.stringify(pos1));
      // 自定义预设:保存当前 → 列表出现 → 删除
      await ev60("document.getElementById('dl-pos').click(); true");
      await poll60("!document.getElementById('dl-pos-menu').hidden");
      await ev60("(()=>{const i=document.getElementById('dl-pos-name'); i.value='我的位置'; document.getElementById('dl-pos-save').click(); return true;})()");
      const saved = await ev60(`(()=>{try{const a=JSON.parse(localStorage.getItem('vmp.dlPosPresets.v1')||'[]');
        return {n:a.length, name:a[0]?.name, rows:document.querySelectorAll('#dl-pos-list .dl-pos-row').length};}catch(e){return {err:e.message};}})()`);
      check('S60 自定义预设:保存落盘 + 列表渲染',
        saved?.n === 1 && saved?.name === '我的位置' && saved?.rows === 1, JSON.stringify(saved));
      await ev60("document.querySelector('#dl-pos-list .dl-pos-del').click(); true");
      check('S60 自定义预设:删除后本地清空 + 列表归零',
        await poll60("(()=>{try{return JSON.parse(localStorage.getItem('vmp.dlPosPresets.v1')||'[]').length===0 && document.querySelectorAll('#dl-pos-list .dl-pos-row').length===0;}catch(e){return false;}})()"));
      // Esc 关闭菜单
      await ev60("document.getElementById('dl-pos').click(); true");
      await poll60("!document.getElementById('dl-pos-menu').hidden");
      await ev60("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); true");
      check('S60 菜单:Esc 可关闭', await poll60("document.getElementById('dl-pos-menu').hidden === true"));
      // 视觉面板「桌词」组里也有同一套位置预设(2026-12-27 追加)
      await openDrawer();
      await ev("document.querySelector('.drawer-tab-btn[data-tab=visual]').click()");
      await poll("!document.getElementById('visual-pane').hidden", 3000);
      const vp = await ev(`(()=>{const g=document.getElementById('fx-dlpos');
        return { has:!!g, btns:g?g.querySelectorAll('.fx-dlpos-btn').length:0,
                 inDl:!!g && g.closest('.fx-group')?.querySelector('.fx-group-head')?.textContent==='桌词' };})()`);
      check('S60 视觉面板:桌词组内有位置预设九宫格',
        vp?.has === true && vp.btns === 9 && vp.inDl === true, JSON.stringify(vp));
      // 当前句大小滑杆(2026-12-27 新增,放在视觉面板「桌词」组)
      const curSizeUi = await ev(`(()=>{const s=document.getElementById('fx-dlCurFontSize');
        return { exists:!!s, type:s?.type, inGroup:!!s && s.closest('.fx-group')?.querySelector('.fx-group-head')?.textContent==='桌词' };})()`);
      check('S60 视觉面板:桌词组内有「当前句大小」滑杆',
        curSizeUi?.exists === true && curSizeUi.type === 'range' && curSizeUi.inGroup === true, JSON.stringify(curSizeUi));
      await ev("(async()=>{const fx=await import('/js/fx.js'); fx.setFx('dlCurFontSize', 36); return true;})()");
      check('S60 当前句大小:视觉面板调节 → 小窗当前句字号同步 36px',
        await poll60("getComputedStyle(document.getElementById('dl-current')).fontSize === '36px'"));
      await ev("(async()=>{const fx=await import('/js/fx.js'); fx.setFx('dlCurFontSize', 24); return true;})()");
      await poll60("getComputedStyle(document.getElementById('dl-current')).fontSize === '24px'");
      await ev("document.querySelector('#fx-dlpos .fx-dlpos-btn[data-pos=top-center]').click(); true");
      const pos2 = await ev60(`(()=>{const a=window.screen; const w=window.outerWidth;
        const ex=Math.round((a.availLeft||0)+(a.availWidth-w)/2), ey=(a.availTop||0)+16;
        return {ex, ey, got:window.__APP_DL_POS_LAST||null};})()`);
      check('S60 视觉面板:点上方居中 → 小窗收到坐标',
        !!pos2?.got && Math.abs(pos2.got.x - pos2.ex) <= 2 && Math.abs(pos2.got.y - pos2.ey) <= 2,
        JSON.stringify(pos2));
      await ev("(()=>{const i=document.getElementById('fx-dlpos-name'); i.value='面板预设'; document.getElementById('fx-dlpos-save').click(); return true;})()");
      check('S60 视觉面板:保存当前 → 落盘 + 列表渲染',
        await poll("(()=>{try{return JSON.parse(localStorage.getItem('vmp.dlPosPresets.v1')||'[]').some(p=>p.name==='面板预设') && document.querySelectorAll('#fx-dlpos-list .fx-dlpos-row').length===1;}catch(e){return false;}})()"));
      await ev("document.querySelector('#fx-dlpos-list .fx-dlpos-del').click(); true");
      check('S60 视觉面板:删除预设 → 本地清空 + 列表归零',
        await poll("(()=>{try{return JSON.parse(localStorage.getItem('vmp.dlPosPresets.v1')||'[]').length===0 && document.querySelectorAll('#fx-dlpos-list .fx-dlpos-row').length===0;}catch(e){return false;}})()"));
      // 锁定态:菜单强制隐藏(不能残留可点浮层)
      await ev("document.getElementById('dl-lock-btn').click()");
      check('S60 锁定态:菜单不可见', await poll60("document.getElementById('dl-lock').closest('.dl-ctrls') && getComputedStyle(document.getElementById('dl-pos')).display==='none'"));
      check('S60 锁定态:边框隐藏',
        await poll60("document.documentElement.dataset.locked === '1' && getComputedStyle(document.getElementById('dl-root')).boxShadow === 'none'"));
      await ev("document.getElementById('dl-lock-btn').click()"); // 解锁
      check('S60 解锁:边框恢复显示',
        await poll60("document.documentElement.dataset.locked === '0' && getComputedStyle(document.getElementById('dl-root')).boxShadow !== 'none'"));
      try { ws60.close(); } catch {}
      await ev("window.__APP_DESKTOP_LYRICS === '1' && document.getElementById('desktop-lyrics-btn').click(), true");
      await poll("window.__APP_DESKTOP_LYRICS === '0'", 3000);
      await ev("localStorage.removeItem('vmp.dlPosPresets.v1')");
    });

    // S61 联机听歌 M0:设置开关 → 独立服务启停 → 房间页可达 → 房间协议
    await step('S61', async () => {
      const ui61 = await ev(`(()=>{const cb=document.getElementById('set-party-enabled');
        const sel=document.getElementById('set-party-mode');
        const open=document.getElementById('set-party-open');
        return { cb:!!cb, mode:!!sel, open:!!open,
          hostStart:!!document.getElementById('set-party-host-start'),
          hostStop:!!document.getElementById('set-party-host-stop'),
          room:!!document.getElementById('set-party-room'),
          copy:!!document.getElementById('set-party-copy-invite'),
          publicUrl:!!document.getElementById('set-party-public'),
          tunnelAuto:!!document.getElementById('set-party-tunnel-auto'),
          tunnelStart:!!document.getElementById('set-party-tunnel-start'),
          tunnelState:!!document.getElementById('set-party-tunnel-state'),
          usePublic:!!document.getElementById('set-party-use-public'),
          localControls:!!document.getElementById('set-party-local-controls') };})()`);
      check('S61 联机听歌:设置页有开关 / 监听模式 / 打开按钮 / 公共服务器选项', ui61?.cb && ui61?.mode && ui61?.open && ui61?.usePublic && ui61?.localControls, JSON.stringify(ui61));
      check('S61 联机听歌:有建房 / 结束房间 / 复制邀请链接控件',
        ui61?.hostStart && ui61?.hostStop && ui61?.room && ui61?.copy, JSON.stringify(ui61));
      check('S61 联机听歌:有公网地址输入框(隧道 / 常驻 Server)', ui61?.publicUrl === true, JSON.stringify(ui61));
      check('S61 联机听歌:有自动隧道开关 / 启动按钮 / 状态行',
        ui61?.tunnelAuto && ui61?.tunnelStart && ui61?.tunnelState, JSON.stringify(ui61));
      const csp61 = await ev("document.querySelector('meta[http-equiv=\\\"Content-Security-Policy\\\"]')?.content || ''");
      check('S61 联机听歌:CSP connect-src 放行本地 WS 与公共服务器', String(csp61).includes('ws://127.0.0.1:3006') && String(csp61).includes('https://musicparty-p7z1.onrender.com'));
      const st0 = await ev("fetch('/api/party/status').then(r=>r.json())");
      check('S61 联机听歌:默认关闭且未监听', st0?.ok === true && st0.running === false, JSON.stringify(st0));
      // 本段验证本机房间服务(默认现在是 RE:KG 公共服务器);先切到本机模式再启停
      await ev("(()=>{const cb=document.getElementById('set-party-use-public'); if(cb && cb.checked){cb.checked=false; cb.dispatchEvent(new Event('change',{bubbles:true}));} return true;})()");
      await poll("document.getElementById('set-party-local-controls') && !document.getElementById('set-party-local-controls').hidden", 4000);
      await ev("(()=>{const cb=document.getElementById('set-party-enabled'); cb.checked=true; cb.dispatchEvent(new Event('change',{bubbles:true})); return true;})()");
      const on61 = await poll("window.__APP_PARTY && window.__APP_PARTY.running === true", 6000);
      const stOn = await ev("fetch('/api/party/status').then(r=>r.json())");
      check('S61 联机听歌:开关开启 → 服务运行在 :3006', on61 && stOn?.running === true && stOn.port === 3006, JSON.stringify(stOn));
      await ev("document.getElementById('set-party-host-start').click(), true");
      const hostOn61 = await poll("window.__APP_PARTY_HOST && window.__APP_PARTY_HOST.active === true && /^[A-Z2-9]{6}$/.test(window.__APP_PARTY_HOST.code || '')", 8000);
      check('S61 联机听歌:房主建房走通(创建房间)', hostOn61, await ev('JSON.stringify(window.__APP_PARTY_HOST || null)'));
      await ev("document.getElementById('set-party-host-stop').click(), true");
      check('S61 联机听歌:结束房间', await poll("window.__APP_PARTY_HOST && window.__APP_PARTY_HOST.active === false", 4000));
      let home61 = null;
      try { const r = await fetch('http://127.0.0.1:3006/'); home61 = r.ok ? await r.text() : null; } catch {}
      check('S61 联机听歌:房间页可访问', !!home61 && home61.includes('一起听'), home61 ? `${home61.length} bytes` : 'no response');
      let room61 = null;
      try {
        const mk = () => new Promise((res, rej) => {
          const w = new WebSocket('ws://127.0.0.1:3006/ws');
          w.addEventListener('open', () => res(w), { once: true });
          w.addEventListener('error', () => rej(new Error('ws connect failed')), { once: true });
        });
        const waitMsg = (w, type, pred) => new Promise((res, rej) => {
          const timer = setTimeout(() => { w.removeEventListener('message', onMsg); rej(new Error('timeout ' + type)); }, 4000);
          function onMsg(e) {
            let m; try { m = JSON.parse(String(e.data)); } catch { return; }
            if (m.type === type && (!pred || pred(m))) { clearTimeout(timer); w.removeEventListener('message', onMsg); res(m); }
          }
          w.addEventListener('message', onMsg);
        });
        const a = await mk();
        const b = await mk();
        a.send(JSON.stringify({ type: 'room.create', name: '测试房主' }));
        const sa = await waitMsg(a, 'room.state');
        b.send(JSON.stringify({ type: 'room.join', code: sa.room.code, name: '测试听众' }));
        const sb = await waitMsg(b, 'room.state');
        a.send(JSON.stringify({ type: 'queue.add', opId: 's61a', canonical: { title: '联机测试曲', artists: '测试歌手' } }));
        const qa = await waitMsg(a, 'room.state', (m) => m.room.queue.items.length === 1);
        b.send(JSON.stringify({ type: 'queue.remove', opId: 's61b', queueId: qa.room.queue.items[0].queueId }));
        await waitMsg(b, 'room.state', (m) => m.room.queue.items.length === 0);
        room61 = { ok: true, code: sa.room.code, members: sb.room.members.length };
        try { a.close(); b.close(); } catch {}
      } catch (e) {
        room61 = { ok: false, error: e.message };
      }
      check('S61 联机听歌:建房 / 加入 / 队列增删协议通畅',
        room61?.ok === true && room61.members === 2 && /^[A-Z2-9]{6}$/.test(room61.code || ''), JSON.stringify(room61));
      await ev("(()=>{const cb=document.getElementById('set-party-enabled'); cb.checked=false; cb.dispatchEvent(new Event('change',{bubbles:true})); return true;})()");
      const off61 = await poll("window.__APP_PARTY && window.__APP_PARTY.running === false", 6000);
      const stOff = await ev("fetch('/api/party/status').then(r=>r.json())");
      check('S61 联机听歌:关闭开关 → 服务停止', off61 && stOff?.running === false, JSON.stringify(stOff));
      await sleep(400);
      let closed61 = false;
      try { await fetch('http://127.0.0.1:3006/'); } catch { closed61 = true; }
      check('S61 联机听歌:关闭后端口 3006 释放', closed61);
    });

    // S9 控制台/异常审计(始终执行,环境噪声豁免见 isEnvNoise)
    const errs = [...cdp.exceptions, ...cdp.consoleErrors].filter((e) => !isEnvNoise(e));
    check('S9 全程无未捕获异常/控制台报错', errs.length === 0, errs.slice(0, 3).join(' | '));
  } catch (err) {
    check('测试驱动异常', false, err.message);
  } finally {
    try { ws?.close(); } catch {}
    chrome?.kill();
    await sleep(300);
    if (userDataDir) { try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {} }
  }

  const fails = results.filter((r) => !r.ok);
  console.log(`\n========== ${results.length - fails.length}/${results.length} 通过 ==========`);
  process.exit(fails.length ? 1 : 0);
})();

/**
 * Wallpaper Engine 网页壁纸宿主侧支持(2026-12 接入,功能对齐 dsh-wallpaper-engine 插件)
 *
 * 参考 dsh-plugin-wallpaper-engine v1.5.4 的 lib/serve.js、lib/shim-seed.js、
 * lib/web-storage-shim.js、lib/web-storage-store.js、lib/we-focus-guard.js(MIT);
 * 这里按 REKG 的零依赖 CommonJS 形态重写,只保留网页壁纸需要的那部分。
 *
 * 网页壁纸(project.json type=web)由 WebWallGL 引擎在 /scene-wallpaper.html 的宿主 iframe 里加载:
 *   - 同源入口时引擎把 HTML 直接交给 sandbox="allow-scripts"(不透明源)iframe,不会自己改写 HTML,
 *     因此 WE API shim / 站点根 / 属性 seed / 焦点围栏 / Web Storage 桥都必须由本服务在
 *     /api/we/files/<token>/<rel> 的 HTML 响应里注入;
 *   - 不透明源下 fetch()/XHR 带 Origin: null,所以 /api/we/files 响应要带 Access-Control-Allow-Origin: *;
 *   - 不透明源下没有 localStorage,由 Web Storage 桥把写操作 POST 回本服务落盘。
 *
 * 纪律:
 *   1. 注入顺序是契约:site-root → shim → focus-guard → seed → storage(全在作者脚本之前);
 *   2. 全部走文本注入,不 eval 不可信 HTML;
 *   3. 注入幂等标记每次进程启动随机生成(防止壁纸 HTML 写死标记关掉注入);
 *   4. Web Storage 四道上限与插件一致(键数/键长/值长/总字节),超限整份拒写;
 *   5. 读/写用同一套校验,任何异常都软降级。
 */
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// ---------- WE web shim(从 vendor 的 UMD 包里提取) ----------
// 与插件同源:webwallgl 不单独发 web-shim.js,shim 正文就是 bundle 里的模板字面量。
// 我们只有 web/js/vendor/webwallgl.global.min.js(UMD),找含 __weShimInstalled 的模板字面量并
// 把转义序列还原(JS 模板字面量求值时的"煮熟"语义)。
const VENDOR_BUNDLE = path.join(__dirname, '..', 'web', 'js', 'vendor', 'webwallgl.global.min.js');

/** 模板字面量"煮熟":只处理转义,不碰其它字符(与插件 cookTemplateLiteral 同款)。 */
function cookTemplateLiteral(raw) {
  const simple = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' };
  return raw.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|\r\n|[\s\S])/g, (_, e) => {
    if (e[0] === 'u' && e.length > 1) return String.fromCodePoint(parseInt(e[1] === '{' ? e.slice(2, -1) : e.slice(1), 16));
    if (e[0] === 'x' && e.length === 3) return String.fromCharCode(parseInt(e.slice(1), 16));
    if (e === '\n' || e === '\r\n' || e === '\r') return '';
    return e in simple ? simple[e] : e;
  });
}

/** 从 bundle 里找到包住 __weShimInstalled 的模板字面量并还原。形态变了返回空串(上层静默降级)。 */
function extractWebShim(bundle) {
  const marker = '__weShimInstalled';
  let at = bundle.indexOf(marker);
  while (at !== -1) {
    let start = bundle.lastIndexOf('`', at);
    if (start === -1) return '';
    let end = -1;
    for (let k = start + 1; k < bundle.length; k++) {
      if (bundle[k] === '\\') { k++; continue; }
      if (bundle[k] === '`') { end = k; break; }
    }
    if (end > at) {
      const raw = bundle.slice(start + 1, end);
      if (!/(^|[^\\])\$\{/.test(raw)) return cookTemplateLiteral(raw);
    }
    at = bundle.indexOf(marker, at + marker.length);
  }
  return '';
}

let webShimCache;
function readWebShim() {
  if (webShimCache !== undefined && webShimCache !== '') return webShimCache;
  try {
    webShimCache = extractWebShim(fs.readFileSync(VENDOR_BUNDLE, 'utf8'));
  } catch {
    webShimCache = '';
  }
  return webShimCache;
}

// ---------- 用户属性 seed(project.json general.properties 的默认值) ----------
// 语义来自插件 lib/we-props.js:combo 保留声明类型;slider 要有限数字;file/directory 的值
// 相对壁纸根,下发前按入口所在目录补前缀;hidden(editable:false)照样下发 —— 只是面板不显示。
function entryDirPrefix(entryRel) {
  if (typeof entryRel !== 'string') return '';
  const rel = entryRel.trim().replace(/\\/g, '/');
  if (rel === '' || rel.startsWith('/') || rel.split('/').includes('..')) return '';
  const i = rel.lastIndexOf('/');
  return i < 0 ? '' : rel.slice(0, i + 1);
}

function wireValue(ptype, def) {
  if (!def || !('value' in def)) return undefined;
  const raw = def.value;
  if (raw === null || raw === undefined) return undefined;
  switch (ptype) {
    case 'color':
      return typeof raw === 'string' ? raw : undefined;
    case 'bool':
      return typeof raw === 'boolean' ? raw : undefined;
    case 'slider': {
      const n = typeof raw === 'number' ? raw : Number(raw);
      return Number.isFinite(n) ? n : undefined;
    }
    case 'combo':
      return raw;
    default:
      return typeof raw === 'string' ? raw : JSON.stringify(raw);
  }
}

/** project.json + (无用户覆盖) → { name: {value} }(只收 project.json 里声明过的强类型属性) */
function buildWireProps(project) {
  const props = project && project.general && project.general.properties;
  if (!props || typeof props !== 'object') return {};
  const filePrefix = entryDirPrefix(String(project.file || ''));
  const wire = {};
  for (const [name, def] of Object.entries(props)) {
    if (!def || typeof def !== 'object' || typeof def.type !== 'string') continue;
    const ptype = def.type.toLowerCase();
    let value = wireValue(ptype, def);
    if (value === undefined || value === null) continue;
    if ((ptype === 'file' || ptype === 'directory') && typeof value === 'string' && value !== '' && filePrefix) {
      value = `${filePrefix}${value}`;
    }
    wire[name] = { value };
  }
  return wire;
}

function buildSeedScript(htmlPath) {
  try {
    const pj = JSON.parse(fs.readFileSync(path.join(path.dirname(htmlPath), 'project.json'), 'utf8').replace(/^\uFEFF/, ''));
    const wire = buildWireProps(pj);
    if (!Object.keys(wire).length) return '';
    return `window.__weSeedProps(${JSON.stringify(wire)});`;
  } catch {
    return '';
  }
}

// ---------- 帧级 / 元素级夺焦围栏 ----------
// 插件 lib/we-focus-guard.js 的原样移植(自足函数,只碰 window 与标准内建)。
function weFocusGuardInstall() {
  var w = window;
  if (w.__weFocusGuard) return;
  var guard = {
    calls: 0, blocked: 0, allowed: 0, installed: false, allow: false,
    elCalls: 0, elAllowed: 0, elBlocked: 0, elInstalled: false, svgInstalled: false,
    gestureAt: 0, gestureWindowMs: 1000, gestureIgnored: 0, injectDepth: 0,
    elLastBlockedAt: 0, elLastBlockedStack: "",
  };
  w.__weFocusGuard = guard;
  var raw = null;
  try { raw = w.focus; } catch { raw = null; }
  if (typeof raw === 'function') {
    var patched = function () {
      guard.calls += 1;
      if (guard.allow) { guard.allowed += 1; return raw.apply(w, arguments); }
      guard.blocked += 1;
      return undefined;
    };
    try { w.focus = patched; } catch { /* 交给 defineProperty */ }
    if (w.focus !== patched) {
      try { Object.defineProperty(w, 'focus', { configurable: true, writable: true, value: patched }); } catch { /* 如实记账 */ }
    }
    guard.installed = w.focus === patched;
  }
  try {
    var doc = w.document;
    var mark = function (ev) {
      if (guard.injectDepth > 0 || (ev && ev.isTrusted === true)) { guard.gestureAt = Date.now(); return; }
      guard.gestureIgnored += 1;
    };
    var names = ['pointerdown', 'mousedown', 'touchstart', 'keydown'];
    var i;
    try {
      var rawPush = w.__wePushPointer;
      if (typeof rawPush === 'function' && rawPush.__weFocusGuardWrapped !== true) {
        var wrappedPush = function () {
          guard.injectDepth += 1;
          try { return rawPush.apply(this, arguments); } finally { guard.injectDepth -= 1; }
        };
        wrappedPush.__weFocusGuardWrapped = true;
        w.__wePushPointer = wrappedPush;
      }
    } catch { /* 拿不到 shim 注入面:合成点击按自派手势处理 */ }
    for (i = 0; i < names.length; i++) {
      try { w.addEventListener(names[i], mark, true); } catch { /* 少一个手势源不影响围栏 */ }
    }
    var fenceElementProto = function (proto, installedKey) {
      if (!doc || !proto || typeof proto.focus !== 'function') return false;
      var rawEl = proto.focus;
      var elPatched = function () {
        guard.elCalls += 1;
        var win = guard.gestureWindowMs > 0 ? guard.gestureWindowMs : 1000;
        var fresh = guard.gestureAt > 0 && (Date.now() - guard.gestureAt) <= win;
        if (guard.allow || fresh) { guard.elAllowed += 1; return rawEl.apply(this, arguments); }
        guard.elBlocked += 1;
        guard.elLastBlockedAt = Date.now();
        try {
          guard.elLastBlockedStack = String(new Error().stack || '').split('\n').slice(0, 4).join(' | ');
        } catch { /* 栈拿不到就算了 */ }
        return;
      };
      try { proto.focus = elPatched; } catch { /* 交给下一条腿 */ }
      if (proto.focus !== elPatched) {
        try { Object.defineProperty(proto, 'focus', { configurable: true, writable: true, value: elPatched }); } catch { /* 如实记账 */ }
      }
      guard[installedKey] = proto.focus === elPatched;
      return guard[installedKey];
    };
    if (w.HTMLElement && w.HTMLElement.prototype) fenceElementProto(w.HTMLElement.prototype, 'elInstalled');
    if (w.SVGElement && w.SVGElement.prototype) fenceElementProto(w.SVGElement.prototype, 'svgInstalled');
  } catch { /* 元素级整体装不上:帧级那一半仍然有效 */ }
}

function weFocusGuardSource() {
  return '(' + weFocusGuardInstall.toString() + ')();';
}

// ---------- 网页壁纸 Web Storage 的宿主持久化桥 ----------
const WEB_STORAGE_SUBPATH = '__we-storage';
const WEB_STORAGE_MAX_KEYS = 64;
const WEB_STORAGE_MAX_VALUE_LEN = 8192;
const WEB_STORAGE_MAX_KEY_LEN = 128;
const WEB_STORAGE_MAX_BYTES = 32 * 1024;
const WEB_STORAGE_BODY_MAX_BYTES = 64 * 1024;
const WEB_STORAGE_TOKEN_RE = /^[A-Za-z0-9_-]{1,512}$/;

function webStorageDir() {
  if (process.env.REKG_WEB_STORAGE_DIR) return process.env.REKG_WEB_STORAGE_DIR;
  if (process.env.APPDATA) return path.join(process.env.APPDATA, 'REKG', 'web-storage');
  return path.join(os.tmpdir(), 'rekg-web-storage');
}

function webStoragePath(token) {
  return WEB_STORAGE_TOKEN_RE.test(String(token || '')) ? path.join(webStorageDir(), `${token}.json`) : '';
}

function readWebStorage(token) {
  const p = webStoragePath(token);
  if (!p) return {};
  let raw;
  try { raw = fs.readFileSync(p, 'utf8'); } catch { return {}; }
  let obj;
  try { obj = JSON.parse(raw); } catch { return {}; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out = Object.create(null);
  let kept = 0;
  for (const key of Object.keys(obj)) {
    if (kept >= WEB_STORAGE_MAX_KEYS) break;
    const value = obj[key];
    if (typeof key !== 'string' || key === '' || key.length > WEB_STORAGE_MAX_KEY_LEN) continue;
    if (typeof value !== 'string' || value.length > WEB_STORAGE_MAX_VALUE_LEN) continue;
    out[key] = value;
    kept += 1;
  }
  let keys = Object.keys(out);
  while (keys.length > 0 && Buffer.byteLength(JSON.stringify(out), 'utf8') > WEB_STORAGE_MAX_BYTES) {
    delete out[keys[keys.length - 1]];
    keys = Object.keys(out);
  }
  return out;
}

function sanitizeWebStorage(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, data: {}, error: 'storage must be an object' };
  }
  const keys = Object.keys(input);
  if (keys.length > WEB_STORAGE_MAX_KEYS) {
    return { ok: false, data: {}, error: `too many keys (max ${WEB_STORAGE_MAX_KEYS})` };
  }
  const data = Object.create(null);
  for (const key of keys) {
    if (typeof key !== 'string' || key === '' || key.length > WEB_STORAGE_MAX_KEY_LEN) {
      return { ok: false, data: {}, error: 'invalid key' };
    }
    const value = input[key];
    if (typeof value !== 'string') return { ok: false, data: {}, error: 'values must be strings' };
    if (value.length > WEB_STORAGE_MAX_VALUE_LEN) return { ok: false, data: {}, error: 'value too long' };
    data[key] = value;
  }
  if (Buffer.byteLength(JSON.stringify(data), 'utf8') > WEB_STORAGE_MAX_BYTES) {
    return { ok: false, data: {}, error: 'payload too large' };
  }
  return { ok: true, data, error: '' };
}

function writeWebStorage(token, data) {
  const p = webStoragePath(token);
  if (!p) throw new Error('invalid web-storage token');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
  try {
    fs.renameSync(tmp, p);
  } catch {
    fs.writeFileSync(p, JSON.stringify(data), 'utf8');
  }
}

/** 生成注入脚本正文:先写种子,再装持久化 localStorage。 */
function webStorageBootstrapSource(seed) {
  const seedJson = JSON.stringify({ localStorage: seed && typeof seed === 'object' ? seed : {} })
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  const subpath = JSON.stringify(WEB_STORAGE_SUBPATH);
  return `window.__weStorageSeed=${seedJson};(function(){try{`
    + `var w=window;var seed=w.__weStorageSeed&&typeof w.__weStorageSeed==="object"?w.__weStorageSeed:{};`
    + `var data=Object.create(null);var seedData=seed.localStorage&&typeof seed.localStorage==="object"?seed.localStorage:{};`
    + `for(var sk in seedData){if(Object.prototype.hasOwnProperty.call(seedData,sk)){try{data[sk]=String(seedData[sk]);}catch(e){}}}`
    + `function has(k){return Object.prototype.hasOwnProperty.call(data,k);}`
    + `var pending=false,timer=null,warned=false;`
    + `function snapshot(){var o=Object.create(null);for(var k in data){if(has(k))o[k]=data[k];}return o;}`
    + `function flush(){timer=null;if(!pending)return;pending=false;try{`
    + `var root=w.__weSiteRoot;if(typeof root!=="string"||root.charAt(0)!=="/"){return;}`
    + `var url=root+${subpath};var body=JSON.stringify({storage:snapshot()});`
    + `if(typeof w.fetch==="function"){try{w.fetch(url,{method:"POST",headers:{"Content-Type":"text/plain;charset=UTF-8"},body:body,credentials:"omit",keepalive:true}).then(function(r){if(r&&r.ok===false&&!warned){warned=true;try{if(w.console&&w.console.warn)w.console.warn("[we-storage] 宿主拒绝了这次写入（HTTP "+r.status+"），本次状态不会跨重启保存");}catch(e){}}}).catch(function(){});}catch(e){}}`
    + `}catch(e){}}`
    + `function schedule(){pending=true;if(timer!==null)return;try{timer=w.setTimeout(flush,200);}catch(e){flush();}}`
    + `var base={};`
    + `Object.defineProperty(base,"getItem",{configurable:true,enumerable:false,writable:true,value:function(key){key=String(key);return has(key)?data[key]:null;}});`
    + `Object.defineProperty(base,"setItem",{configurable:true,enumerable:false,writable:true,value:function(key,val){key=String(key);data[key]=String(val);schedule();}});`
    + `Object.defineProperty(base,"removeItem",{configurable:true,enumerable:false,writable:true,value:function(key){key=String(key);if(has(key)){delete data[key];schedule();}}});`
    + `Object.defineProperty(base,"clear",{configurable:true,enumerable:false,writable:true,value:function(){data=Object.create(null);schedule();}});`
    + `Object.defineProperty(base,"key",{configurable:true,enumerable:false,writable:true,value:function(i){var ks=Object.keys(data);var n=Number(i)||0;return n>=0&&n<ks.length?ks[n]:null;}});`
    + `Object.defineProperty(base,"length",{configurable:true,enumerable:false,get:function(){return Object.keys(data).length;}});`
    + `var store=base;if(typeof Proxy==="function"){store=new Proxy(base,{`
    + `get:function(t,p){if(typeof p!=="string"||p in t){return t[p];}return has(p)?data[p]:undefined;},`
    + `set:function(t,p,v){if(typeof p!=="string"||p in t){t[p]=v;return true;}data[p]=String(v);schedule();return true;},`
    + `has:function(t,p){return (typeof p==="string"&&has(p))||(p in t);},`
    + `deleteProperty:function(t,p){if(typeof p==="string"&&has(p)){delete data[p];schedule();return true;}delete t[p];return true;},`
    + `ownKeys:function(){return Object.keys(data);},`
    + `getOwnPropertyDescriptor:function(t,p){if(typeof p==="string"&&has(p)){return {configurable:true,enumerable:true,writable:true,value:data[p]};}return Object.getOwnPropertyDescriptor(t,p);}`
    + `});}`
    + `try{Object.defineProperty(w,"localStorage",{configurable:true,enumerable:true,get:function(){return store;}});}catch(e){}`
    + `try{w.addEventListener("pagehide",flush);}catch(e){}`
    + `try{if(w.document&&w.document.addEventListener){w.document.addEventListener("visibilitychange",function(){try{if(w.document.visibilityState==="hidden"){flush();}}catch(e){}});}}catch(e){}`
    + `}catch(e){}})();`;
}

// ---------- 解析器创建的 <img>/<video> 补 crossorigin(与插件 serve.js 同款) ----------
// 网页壁纸跑在 sandbox="allow-scripts"(不透明源)里:HTML 解析器创建的 <img>/<video> 不带
// crossorigin → no-cors 取图 → canvas taint → texImage2D 抛 SecurityError。这里给**相对入口目录**
// 的引用补 crossorigin="anonymous";带 scheme / 根相对 / 已有 crossorigin / 别处 <base> 的一律不动。
const CORS_ATTR = ' crossorigin="anonymous"';
const RAW_TEXT_ELEMENTS = new Set(['script', 'style', 'textarea', 'title']);
const RAW_CLOSE_RE = new Map();
function rawCloseRe(name) {
  let re = RAW_CLOSE_RE.get(name);
  if (!re) { re = new RegExp(`</${name}(?=[\\s/>])`, 'gi'); RAW_CLOSE_RE.set(name, re); }
  return re;
}
function tagEndAt(html, from) {
  let quote = '';
  for (let i = from; i < html.length; i++) {
    const ch = html[i];
    if (quote) { if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '>') return i + 1;
  }
  return html.length;
}
function parseTag(tagText) {
  const nameM = /^<([a-zA-Z][^\s/>]*)/.exec(tagText);
  if (!nameM) return null;
  const name = nameM[1].toLowerCase();
  const attrs = new Map();
  const n = tagText.length;
  let i = nameM[0].length;
  while (i < n) {
    while (i < n && /\s/.test(tagText[i])) i++;
    if (i >= n) break;
    const ch = tagText[i];
    if (ch === '>' || (ch === '/' && tagText[i + 1] === '>')) break;
    if (ch === '/') { i++; continue; }
    let j = i;
    while (j < n && !/[\s/>=]/.test(tagText[j])) j++;
    const rawName = tagText.slice(i, j);
    if (!rawName) { i++; continue; }
    const attr = rawName.toLowerCase();
    i = j;
    while (i < n && /\s/.test(tagText[i])) i++;
    let value = '';
    if (tagText[i] === '=') {
      i++;
      while (i < n && /\s/.test(tagText[i])) i++;
      const q = tagText[i];
      if (q === '"' || q === "'") {
        const close = tagText.indexOf(q, i + 1);
        value = close < 0 ? tagText.slice(i + 1) : tagText.slice(i + 1, close);
        i = close < 0 ? n : close + 1;
      } else {
        let k = i;
        while (k < n && !/[\s>]/.test(tagText[k])) k++;
        value = tagText.slice(i, k);
        i = k;
      }
    }
    if (!attrs.has(attr)) attrs.set(attr, value);
  }
  return { name, attrs };
}
function refIsSameOrigin(value) {
  const v = String(value == null ? '' : value).trim();
  if (!v) return false;
  if (v[0] === '#') return false;
  if (v[0] === '/' || v[0] === '\\') return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(v)) return false;
  return true;
}
function srcsetIsSameOrigin(value) {
  let seen = 0;
  for (const part of String(value == null ? '' : value).split(',')) {
    const url = part.trim().split(/\s+/)[0] || '';
    if (!url) continue;
    if (!refIsSameOrigin(url)) return false;
    seen++;
  }
  return seen > 0;
}
function* htmlTags(html, from = 0) {
  let i = from;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) return;
    if (html.startsWith('<!--', lt)) {
      const stop = html.indexOf('-->', lt + 4);
      i = stop < 0 ? html.length : stop + 3;
      continue;
    }
    if (html.startsWith('<!', lt)) { i = tagEndAt(html, lt + 2); continue; }
    const closing = html.startsWith('</', lt);
    const end = tagEndAt(html, closing ? lt + 2 : lt + 1);
    const raw = html.slice(lt, end);
    const tag = parseTag(closing ? `<${raw.slice(2)}` : raw);
    if (!tag) { i = lt + 1; continue; }
    yield { start: lt, end, closing, tag };
    if (!closing && RAW_TEXT_ELEMENTS.has(tag.name)) {
      const closeRe = rawCloseRe(tag.name);
      closeRe.lastIndex = end;
      const m = closeRe.exec(html);
      i = m ? m.index : html.length;
      continue;
    }
    i = end;
  }
}
function hasForeignBase(html) {
  if (!/<base(?=[\s/>])/i.test(html)) return false;
  for (const t of htmlTags(html)) {
    if (t.closing || t.tag.name !== 'base') continue;
    const href = t.tag.attrs.get('href') || '';
    if (href && !refIsSameOrigin(href)) return true;
  }
  return false;
}
function videoSourcesAreSameOrigin(html, from) {
  const limit = Math.min(html.length, from + 2048);
  let seen = 0;
  let scanned = 0;
  for (const t of htmlTags(html, from)) {
    if (++scanned > 32 || t.start > limit) return false;
    if (t.closing) { if (t.tag.name === 'video') return seen > 0; continue; }
    if (t.tag.name !== 'source') continue;
    const src = t.tag.attrs.get('src');
    if (src === undefined || !refIsSameOrigin(src)) return false;
    seen++;
  }
  return false;
}
function mediaTagIsSameOrigin(tag, html, tagEnd) {
  const { attrs } = tag;
  if (tag.name === 'img') {
    let usable = 0;
    const src = attrs.get('src');
    if (src !== undefined) { if (!refIsSameOrigin(src)) return false; usable++; }
    const srcset = attrs.get('srcset');
    if (srcset !== undefined) { if (!srcsetIsSameOrigin(srcset)) return false; usable++; }
    return usable > 0;
  }
  const src = attrs.get('src');
  if (src !== undefined) {
    if (!refIsSameOrigin(src)) return false;
    const poster = attrs.get('poster');
    if (poster && !refIsSameOrigin(poster)) return false;
    return true;
  }
  return videoSourcesAreSameOrigin(html, tagEnd);
}
function withMediaCrossOrigin(html) {
  const src = String(html == null ? '' : html);
  if (!/<(?:img|video)(?=[\s/>])/i.test(src)) return src;
  if (hasForeignBase(src)) return src;
  let out = null;
  let cursor = 0;
  for (const t of htmlTags(src)) {
    const raw = src.slice(t.start, t.end);
    if (t.closing || (t.tag.name !== 'img' && t.tag.name !== 'video')
      || t.tag.attrs.has('crossorigin') || !mediaTagIsSameOrigin(t.tag, src, t.end)) {
      continue;
    }
    if (out === null) out = [];
    const nameEnd = /^<[a-zA-Z][^\s/>]*/.exec(raw)[0].length;
    out.push(src.slice(cursor, t.start), raw.slice(0, nameEnd) + CORS_ATTR + raw.slice(nameEnd));
    cursor = t.end;
  }
  if (out === null) return src;
  out.push(src.slice(cursor));
  return out.join('');
}

// ---------- 入口 HTML 注入 ----------
const INJECT_MARK = `data-we-host-${crypto.randomBytes(8).toString('hex')}`;

/**
 * @param {string} html 原始入口 HTML
 * @param {{ token: string, htmlPath: string, basePath?: string }} opts
 *   basePath 默认 '/api/we/files';站点根 = `${basePath}/${token}/`
 */
function injectEntryHtml(html, { token, htmlPath, basePath = '/api/we/files' }) {
  try { html = withMediaCrossOrigin(html); } catch { /* 改写失败按原 HTML 发 */ }
  const shim = readWebShim();
  if (!shim || html.indexOf(INJECT_MARK) !== -1) return html;
  const esc = (x) => x.replace(/<\/script/gi, '<\\/script');
  const seed = buildSeedScript(htmlPath);
  const storage = webStorageBootstrapSource(readWebStorage(token));
  const siteRoot = `${basePath}/${encodeURIComponent(String(token))}/`;
  const tag = `<script ${INJECT_MARK}="1" data-we-site-root="host">window.__weSiteRoot=${JSON.stringify(siteRoot)};</script>`
    + `<script data-we-shim="host">${esc(shim)}</script>`
    + `<script data-we-focus-guard="host">${esc(weFocusGuardSource())}</script>`
    + (seed ? `<script data-we-seed="host">${esc(seed)}</script>` : '')
    + `<script data-we-storage="host">${esc(storage)}</script>`;
  const m = /<head[^>]*>/i.exec(html);
  return m
    ? html.slice(0, m.index + m[0].length) + tag + html.slice(m.index + m[0].length)
    : tag + html;
}

module.exports = {
  readWebShim,
  buildWireProps,
  buildSeedScript,
  weFocusGuardSource,
  injectEntryHtml,
  readWebStorage,
  writeWebStorage,
  sanitizeWebStorage,
  webStorageBootstrapSource,
  WEB_STORAGE_SUBPATH,
  WEB_STORAGE_BODY_MAX_BYTES,
};

/**
 * RE:KG 联机听歌 · 独立房间服务(M0)
 *
 * 默认关闭:只有被显式 start()(或独立运行 party/server.js)时才监听端口。
 * 零依赖:HTTP 与 WebSocket 服务端都用 Node 内置模块实现(最小 RFC 6455 文本帧)。
 *
 * M0 范围:
 *  - 房间创建 / 加入 / 离开,上限 8 人
 *  - 文字聊天(内存保留最近 50 条,不落盘)
 *  - 共享队列:全员可加 / 可删(正在播放项不可删),上限 100 首,每人 1 秒 1 次队列操作
 *  - 房主解析回执 queue.resolve、WebRTC 信令中继(音频推流在 M1 接入)
 *
 * 独立部署:PARTY_PORT=8080 PARTY_HOST=0.0.0.0 node party/server.js(公网请套 TLS 反代出 wss://)
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const WEB_DIR = path.join(__dirname, 'web');
const DEFAULTS = {
  port: 3006,
  host: '127.0.0.1',
  maxMembers: 8,
  maxQueue: 100,
  queueCooldownMs: 1000,
};
const MAX_CHAT_HISTORY = 50;
const MAX_CHAT_LEN = 500;
const CHAT_MIN_GAP_MS = 250;
const MAX_WS_MESSAGE = 128 * 1024; // 歌单全量分批回传 / 批量导入(单批 canonical)需要更大帧
const MAX_WS_FRAME = 256 * 1024;
const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const SOURCES = new Set(['kugou', 'netease', 'qq', 'local']);
const DEFAULT_ICE_SERVERS = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "connect-src 'self' ws: wss:",
  "media-src 'self' blob:",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function sendJson(res, status, obj, extraHeaders) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
  };
  if (extraHeaders) Object.assign(headers, extraHeaders);
  res.writeHead(status, headers);
  res.end(JSON.stringify(obj));
}

function randHex(bytes) {
  return crypto.randomBytes(bytes).toString('hex');
}

function cleanLine(v, max) {
  return String(v ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function cleanName(v) {
  return cleanLine(v, 24) || '游客';
}

function cleanCode(v) {
  return String(v ?? '').replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 6);
}

function cleanMessage(v) {
  return String(v ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, MAX_CHAT_LEN);
}

function cleanCanonical(c) {
  if (!c || typeof c !== 'object') return null;
  const title = cleanLine(c.title, 120);
  if (!title) return null;
  let artists = '';
  if (Array.isArray(c.artists)) {
    artists = c.artists.map((a) => cleanLine(a, 60)).filter(Boolean).slice(0, 8).join(' / ');
  } else {
    artists = cleanLine(c.artists, 120);
  }
  const durationRaw = Number(c.duration);
  const duration = Number.isFinite(durationRaw) ? Math.max(0, Math.min(36000, Math.round(durationRaw))) : 0;
  const cover = typeof c.cover === 'string' && /^https?:\/\//i.test(c.cover) ? c.cover.slice(0, 500) : '';
  // source / songId 是点歌端带来的「房主端平台线索」;房主解析时可直接命中本地缓存
  return {
    title,
    artists,
    duration,
    cover,
    source: SOURCES.has(c.source) ? c.source : null,
    songId: cleanLine(c.songId, 64) || null,
  };
}

function sanitizeIceServers(raw) {
  if (!Array.isArray(raw)) return DEFAULT_ICE_SERVERS;
  const out = [];
  for (const item of raw.slice(0, 8)) {
    if (!item || typeof item !== 'object') continue;
    let urls = item.urls;
    if (typeof urls === 'string') urls = [urls];
    if (!Array.isArray(urls)) continue;
    urls = urls.map((u) => String(u || '').trim())
      .filter((u) => /^(stun|stuns|turn|turns):/i.test(u))
      .slice(0, 8);
    if (!urls.length) continue;
    const entry = { urls };
    if (item.username) entry.username = String(item.username).slice(0, 256);
    if (item.credential) entry.credential = String(item.credential).slice(0, 256);
    out.push(entry);
  }
  return out.length ? out : DEFAULT_ICE_SERVERS;
}

function parseIceServers(raw) {
  if (Array.isArray(raw)) return sanitizeIceServers(raw);
  if (typeof raw === 'string' && raw.trim()) {
    try {
      return sanitizeIceServers(JSON.parse(raw));
    } catch {
      return DEFAULT_ICE_SERVERS;
    }
  }
  return DEFAULT_ICE_SERVERS;
}

// 主应用(renderer)始终从 http://localhost:3001 打开;走公网 party 服务(公共 Render / VPS)时
// WS 的 Host 是公网域名、Origin 仍是主应用这个回环 origin,必须单独放行。
// 浏览器访客的房间页仍是同源(Origin host === Host);非浏览器客户端本来就能伪造 Origin,
// 这里不是鉴权边界(房间靠 6 位房间码)。
const DEFAULT_APP_ORIGINS = ['http://localhost:3001', 'http://127.0.0.1:3001'];
function parseAllowedOrigins(raw) {
  const out = new Set(DEFAULT_APP_ORIGINS);
  const list = Array.isArray(raw) ? raw : String(raw || '').split(',');
  for (const item of list) {
    const s = String(item || '').trim();
    if (!s) continue;
    try {
      const u = new URL(s);
      if (u.protocol === 'http:' || u.protocol === 'https:') out.add(u.origin);
    } catch { /* 忽略非法项 */ }
  }
  return out;
}

function wsAcceptKey(key) {
  return crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
}

/** 最小 WebSocket 连接:只支持文本帧 + 分片 + ping/pong/close(够房间协议用) */
class WsConn {
  constructor(socket, handlers) {
    this.socket = socket;
    this.handlers = handlers || {};
    this.buf = Buffer.alloc(0);
    this.closed = false;
    this.fragments = null;
    this.fragOpcode = 0;
    this.fragSize = 0;
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._onClose());
    socket.on('error', () => this._onClose());
    socket.on('end', () => this._onClose());
  }

  _onData(chunk) {
    if (this.closed) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_WS_FRAME)) return this.close(1009);
        len = Number(big);
        off = 10;
      }
      if (len > MAX_WS_FRAME) return this.close(1009);
      let mask = null;
      if (masked) {
        if (this.buf.length < off + 4 + len) return;
        mask = this.buf.subarray(off, off + 4);
        off += 4;
      } else if (this.buf.length < off + len) {
        return;
      }
      const payload = Buffer.from(this.buf.subarray(off, off + len));
      if (mask) {
        for (let i = 0; i < len; i += 1) payload[i] ^= mask[i & 3];
      }
      this.buf = this.buf.subarray(off + len);
      if (opcode === 0x8) {
        this._closeFrame(1000);
        try { this.socket.end(); } catch { /* ignore */ }
        return this._onClose();
      }
      if (opcode === 0x9) {
        this._sendFrame(0xa, payload);
        continue;
      }
      if (opcode === 0xa) continue;
      if (opcode === 0x1 || opcode === 0x2) {
        if (this.fragments) return this.close(1002);
        if (opcode === 0x2) return this.close(1003);
        if (fin) {
          if (len > MAX_WS_MESSAGE) return this.close(1009);
          this._deliver(payload.toString('utf8'));
        } else {
          this.fragments = [payload];
          this.fragOpcode = opcode;
          this.fragSize = len;
        }
        continue;
      }
      if (opcode === 0x0) {
        if (!this.fragments) return this.close(1002);
        this.fragments.push(payload);
        this.fragSize += len;
        if (this.fragSize > MAX_WS_MESSAGE) return this.close(1009);
        if (fin) {
          const op = this.fragOpcode;
          const full = Buffer.concat(this.fragments);
          this.fragments = null;
          this.fragOpcode = 0;
          this.fragSize = 0;
          if (op !== 0x1) return this.close(1003);
          this._deliver(full.toString('utf8'));
        }
        continue;
      }
      return this.close(1002);
    }
  }

  _deliver(text) {
    if (typeof this.handlers.onMessage === 'function') {
      try { this.handlers.onMessage(text); } catch { /* 业务异常不外溢 */ }
    }
  }

  _sendFrame(opcode, payload) {
    if (this.closed) return;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = 0x80 | opcode;
    try { this.socket.write(Buffer.concat([header, payload])); } catch { /* 连接已断 */ }
  }

  _closeFrame(code) {
    const b = Buffer.alloc(2);
    b.writeUInt16BE(code || 1000, 0);
    this._sendFrame(0x8, b);
  }

  send(obj) {
    if (this.closed) return;
    this._sendFrame(0x1, Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj), 'utf8'));
  }

  close(code) {
    if (this.closed) return;
    this._closeFrame(code || 1000);
    try { this.socket.end(); } catch { /* ignore */ }
    this._onClose();
  }

  _onClose() {
    if (this.closed) return;
    this.closed = true;
    try { this.socket.destroy(); } catch { /* ignore */ }
    if (typeof this.handlers.onClose === 'function') {
      try { this.handlers.onClose(); } catch { /* ignore */ }
    }
  }
}

/**
 * 创建房间服务实例(不监听,直到 start())。
 * options: { port, host, maxMembers, maxQueue, queueCooldownMs }
 */
function createPartyService(options = {}) {
  const port = Number(options.port ?? process.env.PARTY_PORT ?? DEFAULTS.port);
  const host = String(options.host ?? process.env.PARTY_HOST ?? DEFAULTS.host);
  const maxMembers = Math.max(2, Math.min(64, Number(options.maxMembers ?? DEFAULTS.maxMembers) || DEFAULTS.maxMembers));
  const maxQueue = Math.max(1, Math.min(2000, Number(options.maxQueue ?? DEFAULTS.maxQueue) || DEFAULTS.maxQueue));
  const cooldownRaw = Number(options.queueCooldownMs ?? DEFAULTS.queueCooldownMs);
  const queueCooldownMs = Number.isFinite(cooldownRaw) ? Math.max(0, cooldownRaw) : DEFAULTS.queueCooldownMs;
  const iceServers = parseIceServers(options.iceServers ?? process.env.PARTY_ICE_SERVERS);
  const allowedOrigins = parseAllowedOrigins(options.allowedOrigins ?? process.env.PARTY_ALLOWED_ORIGINS);

  const rooms = new Map();
  const connections = new Set();
  const sockets = new Set();
  let httpServer = null;
  let running = false;

  function newRoomCode() {
    let code = '';
    for (let i = 0; i < 6; i += 1) {
      code += ROOM_CODE_ALPHABET[crypto.randomInt(ROOM_CODE_ALPHABET.length)];
    }
    return code;
  }

  function memberCount() {
    let n = 0;
    for (const room of rooms.values()) n += room.members.size;
    return n;
  }

  function publicItem(it) {
    return {
      queueId: it.queueId,
      status: it.status,
      canonical: it.canonical,
      addedBy: it.addedBy,
      addedAt: it.addedAt,
      source: it.source,
      songId: it.songId,
      reason: it.reason,
    };
  }

  function publicRoom(room) {
    return {
      code: room.code,
      name: room.name,
      hostId: room.hostId,
      members: [...room.members.values()].map((m) => ({
        id: m.id,
        name: m.name,
        isHost: m.id === room.hostId,
        joinedAt: m.joinedAt,
      })),
      maxMembers,
      maxQueue,
      queue: {
        rev: room.queueRev,
        currentQueueId: room.currentQueueId,
        items: room.queue.map(publicItem),
      },
      currentQueueId: room.currentQueueId, // 顶层别名(与 queue.currentQueueId 等价)
      playing: room.playing,
      playback: room.playback,
      iceServers,
      messages: room.messages,
      createdAt: room.createdAt,
      serverTs: Date.now(),
    };
  }

  function stateFor(member, mirror) {
    const room = member.room;
    const you = { id: member.id, name: member.name, isHost: member.id === room.hostId };
    if (mirror) you.mirror = true;
    // 房主主连接的 state 带镜像凭据(只发给房主本人;房间页凭它复用房主成员身份,不占位置)
    else if (member.mirrorToken) you.mirrorToken = member.mirrorToken;
    return { type: 'room.state', you, room: publicRoom(room), serverTs: Date.now() };
  }

  function sendStateTo(member) {
    const room = member.room;
    if (!room) return;
    member.ws.send(stateFor(member, false));
    for (const mc of member.mirrors || []) mc.ws.send(stateFor(member, true));
  }

  function broadcastState(room) {
    for (const m of room.members.values()) sendStateTo(m);
  }

  function broadcast(room, msg) {
    for (const m of room.members.values()) {
      m.ws.send(msg);
      for (const mc of m.mirrors || []) mc.ws.send(msg);
    }
  }

  /** 定向回执(搜索结果 / 歌单解析):同一成员的多个连接(主应用 + 房主房间页)都要收到 */
  function deliverToMember(member, msg) {
    member.ws.send(msg);
    for (const mc of member.mirrors || []) mc.ws.send(msg);
  }

  function fail(conn, code, message, extra) {
    conn.ws.send({ type: 'error', code, message, ...(extra || {}) });
  }

  function queueReject(conn, opId, reason) {
    conn.ws.send({ type: 'queue.reject', opId: opId || null, reason });
  }

  function leaveRoom(conn) {
    const member = conn.member;
    const room = conn.room;
    conn.member = null;
    conn.room = null;
    if (!member || !room) return;
    if (conn.mirror) {
      conn.mirror = false;
      if (member.mirrors) member.mirrors.delete(conn);
      return;
    }
    if (room.members.get(member.id) !== member) return;
    room.members.delete(member.id);
    // 房间页镜像连接随房主主连接一起结束(不把镜像转为新成员,免占位置)
    if (member.mirrors && member.mirrors.size) {
      for (const mc of [...member.mirrors]) {
        mc.member = null;
        mc.room = null;
        mc.mirror = false;
        try { mc.ws.send({ type: 'error', code: 'host_left', message: '房主已离开房间' }); } catch { /* ignore */ }
        setTimeout(() => { try { mc.ws.close(1000); } catch { /* ignore */ } }, 200);
      }
      member.mirrors.clear();
    }
    if (room.members.size === 0) {
      rooms.delete(room.code);
      return;
    }
    if (room.hostId === member.id) {
      room.hostId = room.members.values().next().value.id;
      const nextHost = room.members.get(room.hostId);
      if (nextHost) {
        nextHost.mirrorToken = randHex(16);
        if (!nextHost.mirrors) nextHost.mirrors = new Set();
      }
      room.playback = null; // 房主离开即停播,避免残留旧曲目状态
      room.playing = false;
      room.lyrics = null;
    }
    broadcastState(room);
  }

  function handleCreate(conn, msg) {
    if (conn.room) return fail(conn, 'already_in_room', '已经在一个房间里');
    const name = cleanName(msg.name);
    let code = newRoomCode();
    for (let i = 0; i < 16 && rooms.has(code); i += 1) code = newRoomCode();
    if (rooms.has(code)) return fail(conn, 'server_busy', '房间码分配失败，请重试');
    const memberId = randHex(8);
    const member = {
      id: memberId,
      name,
      joinedAt: Date.now(),
      lastQueueAt: 0,
      lastChatAt: 0,
      lastSearchAt: 0,
      lastPlaylistAt: 0,
      lastPlaylistCatalogAt: 0,
      ws: conn.ws,
      mirrors: new Set(),
      mirrorToken: randHex(16),
      room: null,
    };
    const room = {
      code,
      name: `${name}的房间`,
      hostId: memberId,
      members: new Map(),
      queue: [],
      queueRev: 1,
      currentQueueId: null,
      playing: false,
      playback: null,
      lyrics: null,
      messages: [],
      createdAt: Date.now(),
    };
    member.room = room;
    room.members.set(memberId, member);
    rooms.set(code, room);
    conn.member = member;
    conn.room = room;
    sendStateTo(member);
  }

  function handleJoin(conn, msg) {
    if (conn.room) return fail(conn, 'already_in_room', '已经在一个房间里');
    const code = cleanCode(msg.code);
    const room = rooms.get(code);
    if (!room) return fail(conn, 'room_not_found', '房间不存在或已关闭');
    if (room.members.size >= maxMembers) return fail(conn, 'room_full', `房间已满（${maxMembers} 人）`);
    const member = {
      id: randHex(8),
      name: cleanName(msg.name),
      joinedAt: Date.now(),
      lastQueueAt: 0,
      lastChatAt: 0,
      lastSearchAt: 0,
      lastPlaylistAt: 0,
      lastPlaylistCatalogAt: 0,
      ws: conn.ws,
      mirrors: new Set(),
      room,
    };
    room.members.set(member.id, member);
    conn.member = member;
    conn.room = room;
    broadcastState(room);
    if (room.lyrics) member.ws.send({ type: 'lyrics.update', ...room.lyrics });
  }

  /**
   * 房主房间页(镜像连接):凭 room.state you.mirrorToken 复用房主成员身份。
   * 不进 room.members(不占名额、不出现在成员列表),只是同一成员的多一个连接。
   */
  function handleAttach(conn, msg) {
    if (conn.room) return fail(conn, 'already_in_room', '已经在一个房间里了');
    const code = cleanCode(msg.code);
    const room = rooms.get(code);
    if (!room) return fail(conn, 'room_not_found', '房间不存在或已关闭');
    const host = room.members.get(room.hostId);
    const token = cleanLine(msg.token, 64);
    if (!host || !host.mirrorToken || !token || token !== host.mirrorToken) {
      return fail(conn, 'invalid_token', '房主凭据无效，请从 RE:KG 重新打开房间页');
    }
    if (!host.mirrors) host.mirrors = new Set();
    host.mirrors.add(conn);
    conn.member = host;
    conn.room = room;
    conn.mirror = true;
    conn.ws.send(stateFor(host, true));
    if (room.lyrics) conn.ws.send({ type: 'lyrics.update', ...room.lyrics });
  }

  function handleChat(conn, member, room, msg) {
    const now = Date.now();
    if (now - member.lastChatAt < CHAT_MIN_GAP_MS) {
      return fail(conn, 'chat_rate_limited', '消息太快了，稍等一下');
    }
    const text = cleanMessage(msg.text);
    if (!text) return fail(conn, 'empty_message', '消息不能为空');
    member.lastChatAt = now;
    const entry = { id: randHex(6), from: member.id, name: member.name, text, ts: now };
    room.messages.push(entry);
    if (room.messages.length > MAX_CHAT_HISTORY) {
      room.messages.splice(0, room.messages.length - MAX_CHAT_HISTORY);
    }
    broadcast(room, { type: 'chat.new', message: entry });
  }

  function queueIndex(room, queueId) {
    return room.queue.findIndex((it) => it.queueId === queueId);
  }

  /** 从 startIdx 的下(上)一项开始找首个非 failed 项(环形) */
  function nextPlayableFrom(room, startIdx, dir) {
    const n = room.queue.length;
    if (!n) return null;
    for (let k = 1; k <= n; k += 1) {
      const idx = (((startIdx + dir * k) % n) + n) % n;
      if (room.queue[idx].status !== 'failed') return room.queue[idx].queueId;
    }
    return null;
  }

  function firstPlayable(room) {
    const it = room.queue.find((x) => x.status !== 'failed');
    return it ? it.queueId : null;
  }

  function handleQueueAdd(conn, member, room, msg) {
    const opId = msg.opId ? String(msg.opId).slice(0, 64) : null;
    const now = Date.now();
    if (now - member.lastQueueAt < queueCooldownMs) return queueReject(conn, opId, 'rate_limited');
    const rawList = Array.isArray(msg.items) ? msg.items : (msg.canonical ? [msg.canonical] : []);
    if (!rawList.length) return queueReject(conn, opId, 'invalid');
    const cleaned = [];
    for (const c of rawList.slice(0, maxQueue)) {
      const canon = cleanCanonical(c);
      if (canon) cleaned.push(canon);
    }
    if (!cleaned.length) return queueReject(conn, opId, 'invalid');
    if (room.queue.length >= maxQueue) return queueReject(conn, opId, 'queue_full');
    const accepted = cleaned.slice(0, maxQueue - room.queue.length);
    const place = msg.place === 'tail' ? 'tail' : 'next'; // 未指定 = 与单人一致:插到当前曲之后
    const items = accepted.map((canonical) => ({
      queueId: randHex(6),
      status: 'pending',
      canonical,
      addedBy: { id: member.id, name: member.name },
      addedAt: now,
      source: null,
      songId: null,
      reason: null,
    }));
    if (place === 'next') {
      const curIdx = room.currentQueueId ? queueIndex(room, room.currentQueueId) : -1;
      const at = curIdx >= 0 ? curIdx + 1 : room.queue.length;
      room.queue.splice(at, 0, ...items); // 与单人的「默认插到下一首」一致
    } else {
      room.queue.push(...items); // 歌单导入:默认队尾
    }
    member.lastQueueAt = now;
    room.queueRev += 1;
    conn.ws.send({
      type: 'queue.added',
      opId,
      added: accepted.length,
      requested: rawList.length,
      dropped: rawList.length - accepted.length,
      place,
    });
    broadcastState(room);
    return undefined;
  }

  function handleQueueRemove(conn, member, room, msg) {
    const opId = msg.opId ? String(msg.opId).slice(0, 64) : null;
    const now = Date.now();
    if (now - member.lastQueueAt < queueCooldownMs) return queueReject(conn, opId, 'rate_limited');
    const queueId = String(msg.queueId || '');
    const idx = queueIndex(room, queueId);
    if (idx < 0) return queueReject(conn, opId, 'not_found');
    member.lastQueueAt = now;
    const wasCurrent = room.currentQueueId === queueId;
    room.queue.splice(idx, 1);
    if (wasCurrent) {
      if (!room.queue.length) {
        room.currentQueueId = null;
        room.playing = false;
      } else {
        // 单人语义:删当前曲 → 同位置的下一个;删的是队尾 → 前一个
        room.currentQueueId = room.queue[Math.min(idx, room.queue.length - 1)].queueId;
      }
    }
    room.queueRev += 1;
    broadcastState(room);
  }

  function handleQueueMove(conn, member, room, msg) {
    const opId = msg.opId ? String(msg.opId).slice(0, 64) : null;
    const now = Date.now();
    if (now - member.lastQueueAt < queueCooldownMs) return queueReject(conn, opId, 'rate_limited');
    const queueId = String(msg.queueId || '');
    const idx = queueIndex(room, queueId);
    if (idx < 0) return queueReject(conn, opId, 'not_found');
    let to = -1;
    if (Number.isInteger(msg.toIndex)) to = msg.toIndex;
    else if (msg.where === 'top') {
      const curIdx = room.currentQueueId ? queueIndex(room, room.currentQueueId) : -1;
      // 当前播放曲就在队首时:置顶放到它正下方(下一首),不插到正在播放的上面
      to = curIdx === 0 && idx !== 0 ? 1 : 0;
    }
    else if (msg.where === 'bottom') to = room.queue.length - 1;
    else if (msg.where === 'up') to = idx - 1;
    else if (msg.where === 'down') to = idx + 1;
    else return queueReject(conn, opId, 'invalid');
    to = Math.max(0, Math.min(room.queue.length - 1, to));
    if (to === idx) return queueReject(conn, opId, 'noop');
    member.lastQueueAt = now;
    const [item] = room.queue.splice(idx, 1);
    room.queue.splice(to, 0, item);
    room.queueRev += 1;
    broadcastState(room);
  }

  function handleQueueClear(conn, member, room, msg) {
    const opId = msg.opId ? String(msg.opId).slice(0, 64) : null;
    const now = Date.now();
    if (now - member.lastQueueAt < queueCooldownMs) return queueReject(conn, opId, 'rate_limited');
    if (!room.queue.length) return queueReject(conn, opId, 'noop');
    member.lastQueueAt = now;
    room.queue = [];
    room.currentQueueId = null;
    room.playing = false;
    room.queueRev += 1;
    broadcastState(room);
  }

  function handleQueuePlay(conn, member, room, msg) {
    const opId = msg.opId ? String(msg.opId).slice(0, 64) : null;
    const queueId = String(msg.queueId || '');
    const item = room.queue.find((it) => it.queueId === queueId);
    if (!item) return queueReject(conn, opId, 'not_found');
    if (item.status === 'failed') return queueReject(conn, opId, 'unplayable');
    room.currentQueueId = queueId;
    room.playing = true;
    broadcastState(room);
    return undefined;
  }

  function handleQueueResolve(conn, member, room, msg) {
    const opId = msg.opId ? String(msg.opId).slice(0, 64) : null;
    if (room.hostId !== member.id) return queueReject(conn, opId, 'forbidden');
    const list = Array.isArray(msg.items) ? msg.items : [msg];
    let changed = false;
    for (const r of list.slice(0, maxQueue)) {
      if (!r || typeof r !== 'object') continue;
      const item = room.queue.find((it) => it.queueId === String(r.queueId || ''));
      if (!item) continue;
      if (r.status !== 'ready' && r.status !== 'failed') continue;
      item.status = r.status;
      if (r.status === 'ready') {
        item.source = SOURCES.has(r.source) ? r.source : null;
        item.songId = cleanLine(r.songId, 64) || null;
        item.reason = null;
        // 封面补全回写:房主解析后异步补到封面,更新队列项供房间页播放画面显示
        if (typeof r.cover === 'string' && /^https?:\/\//i.test(r.cover)) item.canonical.cover = r.cover.slice(0, 500);
      } else {
        item.reason = cleanLine(r.reason, 120) || '解析失败';
      }
      changed = true;
    }
    if (!changed) return queueReject(conn, opId, 'not_found');
    if (room.currentQueueId) {
      const cur = room.queue.find((it) => it.queueId === room.currentQueueId);
      if (cur && cur.status === 'failed') {
        const nextId = nextPlayableFrom(room, room.queue.indexOf(cur), 1);
        if (nextId) room.currentQueueId = nextId;
        else {
          room.currentQueueId = null;
          room.playing = false;
        }
      }
    }
    room.queueRev += 1;
    broadcastState(room);
    return undefined;
  }

  /** 房主重试解析失败的曲目:failed → pending,房主端 room.state 触发重新解析 */
  function handleQueueRetry(conn, member, room, msg) {
    const opId = msg.opId ? String(msg.opId).slice(0, 64) : null;
    if (room.hostId !== member.id) return queueReject(conn, opId, 'forbidden');
    const now = Date.now();
    if (now - member.lastQueueAt < queueCooldownMs) return queueReject(conn, opId, 'rate_limited');
    const queueId = String(msg.queueId || '');
    const item = room.queue.find((it) => it.queueId === queueId);
    if (!item) return queueReject(conn, opId, 'not_found');
    if (item.status !== 'failed') return queueReject(conn, opId, 'noop');
    member.lastQueueAt = now;
    item.status = 'pending';
    item.reason = null;
    room.queueRev += 1;
    broadcastState(room);
    return undefined;
  }

  /** 房主上报本机播放出错/超时:把当前曲标记 failed 并顺序接下一首(不绕回),避免静默卡住 */
  function handlePlaybackError(conn, member, room, msg) {
    if (room.hostId !== member.id) return fail(conn, 'forbidden', '只有房主可以上报播放错误');
    const queueId = String(msg.queueId || '');
    const idx = queueIndex(room, queueId);
    if (idx < 0) return undefined; // 已被移除/切走,忽略过期上报
    const item = room.queue[idx];
    item.status = 'failed';
    item.reason = cleanLine(msg.reason, 120) || '播放失败';
    if (room.currentQueueId === queueId) {
      const nextId = nextPlayableFrom(room, idx, 1);
      room.currentQueueId = nextId;
      room.playback = null;
      if (!nextId) {
        room.playing = false;
        room.lyrics = null;
      }
    }
    room.queueRev += 1;
    broadcastState(room);
    return undefined;
  }

  function handlePlaybackToggle(conn, member, room, msg) {
    const opId = msg.opId ? String(msg.opId).slice(0, 64) : null;
    if (!room.currentQueueId) return queueReject(conn, opId, 'no_current');
    room.playing = !room.playing;
    broadcastState(room);
    return undefined;
  }

  function handlePlaybackStep(conn, member, room, msg, dir) {
    const opId = msg.opId ? String(msg.opId).slice(0, 64) : null;
    if (!room.queue.length) return queueReject(conn, opId, 'no_playable');
    const curIdx = room.currentQueueId ? queueIndex(room, room.currentQueueId) : -1;
    let id = null;
    if (curIdx >= 0) id = nextPlayableFrom(room, curIdx, dir);
    else if (dir > 0) id = firstPlayable(room);
    else {
      for (let k = room.queue.length - 1; k >= 0; k -= 1) {
        if (room.queue[k].status !== 'failed') { id = room.queue[k].queueId; break; }
      }
    }
    if (!id) return queueReject(conn, opId, 'no_playable');
    room.currentQueueId = id;
    room.playing = true;
    broadcastState(room);
    return undefined;
  }

  /** 房主端上报「自然播完自动切歌 / 主应用里暂停」后的真实状态 */
  function handlePlaybackReport(conn, member, room, msg) {
    if (room.hostId !== member.id) return fail(conn, 'forbidden', '只有房主可以上报播放状态');
    let changed = false;
    if (msg.queueId) {
      const item = room.queue.find((it) => it.queueId === String(msg.queueId));
      if (item && room.currentQueueId !== item.queueId) {
        room.currentQueueId = item.queueId;
        changed = true;
      }
    }
    if (typeof msg.playing === 'boolean' && room.currentQueueId && room.playing !== msg.playing) {
      room.playing = msg.playing;
      changed = true;
    }
    if (changed) broadcastState(room);
    return undefined;
  }

  /** 房主上报「自然播完」:把这首从队列剔除;若它是当前曲则顺序接下一首,到队尾即停(不绕回开头) */
  function handlePlaybackFinished(conn, member, room, msg) {
    if (room.hostId !== member.id) return fail(conn, 'forbidden', '只有房主可以上报播放完成');
    const queueId = String(msg.queueId || '');
    const idx = queueIndex(room, queueId);
    if (idx < 0) return undefined; // 已被移除/已被切走,忽略过期的完成回报
    const wasCurrent = room.currentQueueId === queueId;
    room.queue.splice(idx, 1);
    room.queueRev += 1;
    if (wasCurrent) {
      let nextId = null;
      for (let k = idx; k < room.queue.length; k += 1) {
        if (room.queue[k].status !== 'failed') { nextId = room.queue[k].queueId; break; }
      }
      room.currentQueueId = nextId;
      room.playback = null;
      if (!nextId) {
        room.playing = false;
        room.lyrics = null;
      }
    }
    broadcastState(room);
    return undefined;
  }

  function rateOk(member, key, ms) {
    const now = Date.now();
    if (now - (Number(member[key]) || 0) < ms) return false;
    member[key] = now;
    return true;
  }

  function handlePlaybackSeek(conn, member, room, msg) {
    const opId = msg.opId ? String(msg.opId).slice(0, 64) : null;
    if (!room.currentQueueId) return queueReject(conn, opId, 'no_current');
    const raw = Number(msg.position);
    if (!Number.isFinite(raw)) return queueReject(conn, opId, 'invalid');
    const position = Math.max(0, Math.min(36000, Math.round(raw)));
    broadcast(room, { type: 'playback.seek', position, by: member.id });
    if (room.playback) {
      room.playback = { ...room.playback, position, updatedAt: Date.now() };
      broadcast(room, { type: 'playback.update', playback: room.playback });
    }
    return undefined;
  }

  function handleLyricsUpdate(conn, member, room, msg) {
    if (room.hostId !== member.id) return fail(conn, 'forbidden', '只有房主可以更新歌词');
    const queueId = String(msg.queueId || '');
    if (!room.queue.some((it) => it.queueId === queueId)) return fail(conn, 'not_found', '曲目不在队列中');
    const lines = [];
    if (Array.isArray(msg.lines)) {
      for (const raw of msg.lines.slice(0, 400)) {
        if (!raw || typeof raw !== 'object') continue;
        const text = cleanLine(raw.text, 500);
        if (!text) continue;
        const tRaw = raw.time;
        const time = typeof tRaw === 'number' && Number.isFinite(tRaw) ? Math.max(0, Math.round(tRaw * 100) / 100) : null;
        const trans = cleanLine(raw.trans, 500);
        lines.push(trans ? { time, text, trans } : { time, text });
      }
    }
    room.lyrics = { queueId, static: !!msg.static, lines };
    broadcast(room, { type: 'lyrics.update', queueId, static: room.lyrics.static, lines });
    return undefined;
  }

  function handleSearchRequest(conn, member, room, msg) {
    const requestId = cleanLine(msg.requestId, 64);
    const query = cleanLine(msg.query, 100);
    if (!requestId || !query) return fail(conn, 'invalid', '搜索词不能为空');
    if (!rateOk(member, 'lastSearchAt', 1000)) return fail(conn, 'rate_limited', '搜索太快了，每秒 1 次');
    const host = room.members.get(room.hostId);
    if (!host) return fail(conn, 'no_host', '房主不在房间');
    host.ws.send({ type: 'search.request', requestId, from: member.id, query });
    return undefined;
  }

  function handleSearchResult(conn, member, room, msg) {
    if (room.hostId !== member.id) return fail(conn, 'forbidden', '只有房主可以回传搜索结果');
    const target = room.members.get(String(msg.to || ''));
    if (!target) return fail(conn, 'member_not_found', '目标成员不在房间');
    const items = [];
    if (Array.isArray(msg.items)) {
      for (const raw of msg.items.slice(0, 20)) {
        const c = cleanCanonical(raw);
        if (c) items.push(c);
      }
    }
    deliverToMember(target, { type: 'search.result', requestId: cleanLine(msg.requestId, 64) || null, items });
    return undefined;
  }

  function handlePlaylistRequest(conn, member, room, msg) {
    const requestId = cleanLine(msg.requestId, 64);
    const url = cleanLine(msg.url, 500);
    const ref = cleanLine(msg.ref, 64);
    if (!requestId || (!url && !ref)) return fail(conn, 'invalid', '请先选择歌单或粘贴链接');
    if (!rateOk(member, 'lastPlaylistAt', 1000)) return fail(conn, 'rate_limited', '解析太快了，每秒 1 次');
    const host = room.members.get(room.hostId);
    if (!host) return fail(conn, 'no_host', '房主不在房间');
    host.ws.send({ type: 'playlist.request', requestId, from: member.id, url, ref });
    return undefined;
  }

  function handlePlaylistResult(conn, member, room, msg) {
    if (room.hostId !== member.id) return fail(conn, 'forbidden', '只有房主可以回传歌单解析');
    const target = room.members.get(String(msg.to || ''));
    if (!target) return fail(conn, 'member_not_found', '目标成员不在房间');
    const items = [];
    if (Array.isArray(msg.items)) {
      // 全量歌单分批回传:单批上限 250(每批 canonical 约 300~400B,仍远低于 128KB 帧上限)
      for (const raw of msg.items.slice(0, 250)) {
        const c = cleanCanonical(raw);
        if (c) items.push(c);
      }
    }
    const totalRaw = Number(msg.total);
    const seqRaw = Number(msg.seq);
    deliverToMember(target, {
      type: 'playlist.result',
      requestId: cleanLine(msg.requestId, 64) || null,
      name: cleanLine(msg.name, 120),
      total: Number.isFinite(totalRaw) ? Math.max(0, Math.round(totalRaw)) : items.length,
      truncated: !!msg.truncated,
      error: cleanLine(msg.error, 200),
      seq: Number.isInteger(seqRaw) && seqRaw >= 0 ? seqRaw : 0,
      last: msg.last !== false, // 旧房主不带 seq/last → 视为单批完整结果
      items,
    });
    return undefined;
  }

  function handlePlaylistCatalogRequest(conn, member, room, msg) {
    const requestId = cleanLine(msg.requestId, 64);
    if (!requestId) return fail(conn, 'invalid', '缺少请求 id');
    if (!rateOk(member, 'lastPlaylistCatalogAt', 1000)) return fail(conn, 'rate_limited', '歌单列表刷新太快了，每秒 1 次');
    const host = room.members.get(room.hostId);
    if (!host) return fail(conn, 'no_host', '房主不在房间');
    host.ws.send({ type: 'playlist.catalog.request', requestId, from: member.id });
    return undefined;
  }

  function handlePlaylistCatalogResult(conn, member, room, msg) {
    if (room.hostId !== member.id) return fail(conn, 'forbidden', '只有房主可以回传歌单列表');
    const target = room.members.get(String(msg.to || ''));
    if (!target) return fail(conn, 'member_not_found', '目标成员不在房间');
    const sections = [];
    const MAX_SECTIONS = 8;
    const MAX_PER_SECTION = 200;
    const MAX_TOTAL_ITEMS = 400;
    let total = 0;
    let truncated = !!msg.truncated;
    if (Array.isArray(msg.sections)) {
      for (const rawSec of msg.sections.slice(0, MAX_SECTIONS)) {
        if (!rawSec || typeof rawSec !== 'object') continue;
        const id = cleanLine(rawSec.id, 40);
        const title = cleanLine(rawSec.title, 80);
        if (!id || !title) continue;
        const source = ['kugou', 'netease', 'qq'].includes(rawSec.source) ? rawSec.source : '';
        const items = [];
        if (Array.isArray(rawSec.items)) {
          for (const rawIt of rawSec.items.slice(0, MAX_PER_SECTION)) {
            if (total >= MAX_TOTAL_ITEMS) { truncated = true; break; }
            const key = cleanLine(rawIt?.key, 40);
            const name = cleanLine(rawIt?.name, 120);
            if (!key || !name) continue;
            const item = {
              key,
              name,
              count: Math.max(0, Math.min(99999, Math.round(Number(rawIt?.count) || 0))),
            };
            if (['kugou', 'netease', 'qq'].includes(rawIt?.source)) item.source = rawIt.source;
            if (rawIt?.owned === true) item.owned = true;
            else if (rawIt?.owned === false) item.owned = false;
            items.push(item);
            total += 1;
          }
        }
        sections.push({ id, title, source, items });
      }
    }
    deliverToMember(target, {
      type: 'playlist.catalog.result',
      requestId: cleanLine(msg.requestId, 64) || null,
      sections,
      truncated,
      error: cleanLine(msg.error, 200),
    });
    return undefined;
  }

  function handleSignal(conn, member, room, msg) {
    const target = room.members.get(String(msg.to || ''));
    if (!target || target.id === member.id) return fail(conn, 'member_not_found', '目标成员不在房间');
    target.ws.send({ type: 'signal', from: member.id, data: msg.data ?? null });
  }

  function handlePlayback(conn, member, room, msg) {
    if (room.hostId !== member.id) return fail(conn, 'forbidden', '只有房主可以更新播放状态');
    const p = msg.playback;
    if (p === null) {
      room.playback = null;
      broadcast(room, { type: 'playback.update', playback: null });
      return undefined;
    }
    if (!p || typeof p !== 'object') return undefined;
    const title = cleanLine(p.title, 120);
    if (!title) return undefined;
    const dur = Number(p.duration);
    const pos = Number(p.position);
    room.playback = {
      title,
      artists: cleanLine(p.artists, 120),
      cover: typeof p.cover === 'string' && /^https?:\/\//i.test(p.cover) ? p.cover.slice(0, 500) : '',
      duration: Number.isFinite(dur) ? Math.max(0, Math.min(36000, Math.round(dur))) : 0,
      position: Number.isFinite(pos) ? Math.max(0, Math.min(36000, Math.round(pos))) : 0,
      playing: !!p.playing,
      source: SOURCES.has(p.source) ? p.source : null,
      updatedAt: Date.now(),
    };
    broadcast(room, { type: 'playback.update', playback: room.playback });
    return undefined;
  }

  function handleText(conn, text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return fail(conn, 'bad_json', '消息不是合法 JSON');
    }
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
      return fail(conn, 'bad_message', '缺少 type');
    }
    if (msg.type === 'ping') {
      return conn.ws.send({ type: 'pong', t: msg.t ?? null, serverTs: Date.now() });
    }
    if (msg.type === 'room.create') return handleCreate(conn, msg);
    if (msg.type === 'room.join') return handleJoin(conn, msg);
    if (msg.type === 'room.attach') return handleAttach(conn, msg);
    if (msg.type === 'room.leave') {
      leaveRoom(conn);
      conn.ws.send({ type: 'room.left' });
      return undefined;
    }
    const room = conn.room;
    const member = conn.member;
    if (!room || !member) return fail(conn, 'not_in_room', '还没有加入房间');
    if (msg.type === 'chat.send') return handleChat(conn, member, room, msg);
    if (msg.type === 'queue.add') return handleQueueAdd(conn, member, room, msg);
    if (msg.type === 'queue.remove') return handleQueueRemove(conn, member, room, msg);
    if (msg.type === 'queue.move') return handleQueueMove(conn, member, room, msg);
    if (msg.type === 'queue.clear') return handleQueueClear(conn, member, room, msg);
    if (msg.type === 'queue.play') return handleQueuePlay(conn, member, room, msg);
    if (msg.type === 'queue.resolve') return handleQueueResolve(conn, member, room, msg);
    if (msg.type === 'queue.retry') return handleQueueRetry(conn, member, room, msg);
    if (msg.type === 'playback.toggle') return handlePlaybackToggle(conn, member, room, msg);
    if (msg.type === 'playback.next') return handlePlaybackStep(conn, member, room, msg, 1);
    if (msg.type === 'playback.prev') return handlePlaybackStep(conn, member, room, msg, -1);
    if (msg.type === 'playback.report') return handlePlaybackReport(conn, member, room, msg);
    if (msg.type === 'playback.finished') return handlePlaybackFinished(conn, member, room, msg);
    if (msg.type === 'playback.error') return handlePlaybackError(conn, member, room, msg);
    if (msg.type === 'playback.seek') return handlePlaybackSeek(conn, member, room, msg);
    if (msg.type === 'lyrics.update') return handleLyricsUpdate(conn, member, room, msg);
    if (msg.type === 'signal') return handleSignal(conn, member, room, msg);
    if (msg.type === 'playback.update') return handlePlayback(conn, member, room, msg);
    if (msg.type === 'search.request') return handleSearchRequest(conn, member, room, msg);
    if (msg.type === 'search.result') return handleSearchResult(conn, member, room, msg);
    if (msg.type === 'playlist.request') return handlePlaylistRequest(conn, member, room, msg);
    if (msg.type === 'playlist.result') return handlePlaylistResult(conn, member, room, msg);
    if (msg.type === 'playlist.catalog.request') return handlePlaylistCatalogRequest(conn, member, room, msg);
    if (msg.type === 'playlist.catalog.result') return handlePlaylistCatalogResult(conn, member, room, msg);
    return fail(conn, 'unknown_type', '未知消息类型');
  }

  function attachConnection(ws) {
    const conn = { ws, member: null, room: null };
    connections.add(conn);
    ws.handlers.onMessage = (text) => {
      try {
        handleText(conn, text);
      } catch {
        try { fail(conn, 'internal', '服务端处理失败'); } catch { /* ignore */ }
      }
    };
    ws.handlers.onClose = () => {
      connections.delete(conn);
      leaveRoom(conn);
    };
    return conn;
  }

  function requestHandler(req, res) {
    let u;
    try {
      u = new URL(req.url, 'http://localhost');
    } catch {
      return sendJson(res, 400, { ok: false, error: 'bad request' });
    }
    if (u.pathname === '/api/party/health' || u.pathname === '/health') {
      // 主应用页(localhost:3001)用它轮询唤醒休眠的公共 Render 实例
      let extra = null;
      if (req.headers.origin) {
        try {
          const o = new URL(req.headers.origin);
          if (allowedOrigins.has(o.origin)) extra = { 'Access-Control-Allow-Origin': o.origin, Vary: 'Origin' };
        } catch { /* 非法 Origin 不给 CORS 头 */ }
      }
      return sendJson(res, 200, { ok: true, service: 'rekg-party', version: '0.1.0', rooms: rooms.size, members: memberCount() }, extra);
    }
    if (u.pathname === '/api/party/ice') {
      return sendJson(res, 200, { ok: true, iceServers });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { ok: false, error: 'method not allowed' });
    }
    let rel;
    try {
      rel = decodeURIComponent(u.pathname);
    } catch {
      return sendJson(res, 400, { ok: false, error: 'bad request' });
    }
    if (rel === '/' || rel === '') rel = '/index.html';
    const filePath = path.normalize(path.join(WEB_DIR, rel));
    if (filePath !== WEB_DIR && !filePath.startsWith(WEB_DIR + path.sep)) {
      return sendJson(res, 403, { ok: false, error: 'forbidden' });
    }
    fs.readFile(filePath, (err, buf) => {
      if (err) return sendJson(res, 404, { ok: false, error: 'not found' });
      const ext = path.extname(filePath).toLowerCase();
      const headers = {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
      };
      if (ext === '.html') headers['Content-Security-Policy'] = CSP;
      res.writeHead(200, headers);
      if (req.method === 'HEAD') res.end();
      else res.end(buf);
      return undefined;
    });
    return undefined;
  }

  function handleUpgrade(req, socket, head) {
    const origin = req.headers.origin;
    if (origin) {
      try {
        const o = new URL(origin);
        const h = new URL(`http://${req.headers.host || ''}`);
        const loop = (name) => name === '127.0.0.1' || name === 'localhost';
        const sameHost = o.host === h.host;
        // 主应用页(localhost:3001)连本机房间服务(127.0.0.1:3006):端口不同但都在回环
        const localBridge = loop(o.hostname) && loop(h.hostname);
        // 主应用连公网房间服务(公共 Render / VPS):Host 是公网域名,Origin 是主应用回环地址
        const appOrigin = allowedOrigins.has(o.origin);
        if (!sameHost && !localBridge && !appOrigin) {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
      } catch {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
    }
    const key = req.headers['sec-websocket-key'];
    if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket' || !key) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${wsAcceptKey(key)}\r\n\r\n`,
    );
    socket.setNoDelay(true);
    const ws = new WsConn(socket, {});
    attachConnection(ws);
    if (head && head.length) ws._onData(head);
  }

  function start() {
    if (running) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const srv = http.createServer(requestHandler);
      srv.on('upgrade', handleUpgrade);
      srv.on('connection', (sock) => {
        sockets.add(sock);
        sock.on('close', () => sockets.delete(sock));
      });
      const onError = (err) => reject(err);
      srv.once('error', onError);
      srv.listen(port, host, () => {
        srv.removeListener('error', onError);
        srv.on('error', () => {});
        httpServer = srv;
        running = true;
        resolve();
      });
    });
  }

  async function stop() {
    const srv = httpServer;
    httpServer = null;
    running = false;
    for (const conn of connections) {
      conn.member = null;
      conn.room = null;
      try { conn.ws.close(1001); } catch { /* ignore */ }
    }
    connections.clear();
    for (const sock of sockets) {
      try { sock.destroy(); } catch { /* ignore */ }
    }
    sockets.clear();
    rooms.clear();
    if (srv) {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        try { srv.close(finish); } catch { finish(); }
        setTimeout(finish, 300);
      });
    }
  }

  function status() {
    const visibleHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
    return {
      running,
      host,
      port,
      url: running ? `http://${visibleHost}:${port}/` : null,
      rooms: rooms.size,
      members: memberCount(),
      maxMembers,
      maxQueue,
      queueCooldownMs,
      iceServers,
    };
  }

  return { start, stop, status, port, host };
}

module.exports = { createPartyService, DEFAULTS };

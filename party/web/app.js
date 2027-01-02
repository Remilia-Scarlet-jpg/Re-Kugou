/* RE:KG 一起听 · 房间页逻辑(M2:共享队列 / 全员点播 / 搜索与歌单导入 / 房主音频接收) */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  // 房主房间页凭据:复用房主成员身份(不新增成员/不占位置);取走后从地址栏移除,邀请链接不带它
  let hostToken = String(params.get('hostToken') || '').slice(0, 64);
  if (hostToken) {
    try {
      const clean = new URL(location.href);
      clean.searchParams.delete('hostToken');
      history.replaceState(null, '', clean.toString());
    } catch { /* ignore */ }
  }
  // 房间页本机身份记忆:关闭窗口后再打开同一房间,自动以原昵称/房主身份重新进入
  // (点页面内「离开」会清掉这份记忆;邀请链接仍只带房间码)
  const IDENTITY_KEY = 'vmp.party.identities.v1';
  function loadIdentities() {
    try {
      const d = JSON.parse(localStorage.getItem(IDENTITY_KEY) || '{}');
      return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
    } catch {
      return {};
    }
  }
  function loadIdentity(code) {
    if (!code) return null;
    const it = loadIdentities()[String(code)];
    return it && typeof it === 'object' ? it : null;
  }
  function saveIdentity(code, name, token) {
    if (!/^[A-Z0-9]{6}$/.test(String(code || ''))) return;
    const cleanName = String(name || '').trim().slice(0, 24);
    if (!cleanName) return;
    const all = loadIdentities();
    all[code] = { name: cleanName, hostToken: token ? String(token).slice(0, 64) : '', at: Date.now() };
    const keys = Object.keys(all).sort((a, b) => (all[b].at || 0) - (all[a].at || 0));
    while (keys.length > 8) delete all[keys.pop()];
    try { localStorage.setItem(IDENTITY_KEY, JSON.stringify(all)); } catch { /* ignore */ }
  }
  function forgetIdentity(code) {
    if (!code) return;
    const all = loadIdentities();
    if (!(code in all)) return;
    delete all[code];
    try { localStorage.setItem(IDENTITY_KEY, JSON.stringify(all)); } catch { /* ignore */ }
  }
  const ui = {
    nameInput: $('nameInput'),
    codeInput: $('codeInput'),
    lobby: $('lobby'),
    createBtn: $('createBtn'),
    joinBtn: $('joinBtn'),
    lobbyNote: $('lobbyNote'),
    roomBar: $('roomBar'),
    roomName: $('roomName'),
    roomCode: $('roomCode'),
    memberCount: $('memberCount'),
    connState: $('connState'),
    roomView: $('roomView'),
    stageEmpty: $('stageEmpty'),
    stageHint: $('stageHint'),
    nowPlaying: $('nowPlaying'),
    cover: $('cover'),
    coverPlaceholder: $('coverPlaceholder'),
    npTitle: $('npTitle'),
    npArtist: $('npArtist'),
    npLyrics: $('npLyrics'),
    seats: $('seats'),
    roomBarBottom: $('roomBarBottom'),
    queueBtn: $('queueBtn'),
    chatBtn: $('chatBtn'),
    leaveBtn: $('leaveBtn'),
    inviteBtn: $('inviteBtn'),
    queuePanel: $('queuePanel'),
    queueRev: $('queueRev'),
    queueList: $('queueList'),
    queueFilterInput: $('queueFilterInput'),
    queueImportBtn: $('queueImportBtn'),
    queueClearBtn: $('queueClearBtn'),
    partySearchForm: $('partySearchForm'),
    partySearchInput: $('partySearchInput'),
    searchResults: $('searchResults'),
    chatPanel: $('chatPanel'),
    chatList: $('chatList'),
    chatForm: $('chatForm'),
    chatInput: $('chatInput'),
    toast: $('toast'),
    listenBar: $('listenBar'),
    listenText: $('listenText'),
    listenPlayBtn: $('listenPlayBtn'),
    listenMuteBtn: $('listenMuteBtn'),
    partyAudio: $('partyAudio'),
    prevBtn: $('prevBtn'),
    playBtn: $('playBtn'),
    nextBtn: $('nextBtn'),
    transportHint: $('transportHint'),
    seekBar: $('seekBar'),
    seekCur: $('seekCur'),
    seekDur: $('seekDur'),
    importModal: $('importModal'),
    importClose: $('importClose'),
    stageBg: $('stageBg'),
    importForm: $('importForm'),
    importUrl: $('importUrl'),
    importStatus: $('importStatus'),
    importCatalog: $('importCatalog'),
    importList: $('importList'),
    importBack: $('importBack'),
    importFull: $('importFull'),
    importSelectAll: $('importSelectAll'),
    importConfirm: $('importConfirm'),
  };

  let ws = null;
  let connected = false;
  let you = null;
  let room = null;
  let toastTimer = null;
  let opSeq = 0;
  let reqSeq = 0;

  // WebRTC 收听
  let pc = null;
  let pcHostId = null;
  let pendingIce = [];
  let audioStarted = false;

  // 队列 / 搜索 / 歌单导入
  let queueFilter = '';
  let dragQueueId = null;
  let searchItems = [];
  let searchPending = null;
  let searchError = '';
  let importItems = [];
  let importReqId = null;
  let importCatalogReqId = null;
  let importCatalogSections = [];
  let importCatalogTruncated = false;
  let importView = 'catalog';
  let importName = '';
  const pendingRequests = new Map(); // requestId -> { kind, timer }
  if (ui.stageBg) ui.stageBg.addEventListener('error', () => { ui.stageBg.hidden = true; ui.stageBg.removeAttribute('src'); });
  if (ui.cover) ui.cover.addEventListener('error', () => { ui.cover.hidden = true; if (ui.coverPlaceholder) ui.coverPlaceholder.hidden = false; });
  const pendingOps = new Map();      // opId -> { kind }
  let lyrics = null;
  let lyricIdx = -1;
  let progressBase = { position: 0, at: 0, duration: 0, playing: false };
  let seeking = false;
  let seekStartValue = 0;
  let selfName = '';
  let reconnectTimer = null;
  let reconnectAttempts = 0;
  let reconnecting = false;
  let iceServers = [];

  const REJECT_TEXT = {
    rate_limited: '队列操作太快了：每人每秒只能操作 1 次',
    queue_full: '队列已满（100 首）',
    not_found: '这首歌已经不在队列里了',
    invalid: '这首歌不可用（可能解析失败或信息不完整）',
    forbidden: '只有房主可以解析曲目',
    unplayable: '这首歌解析失败，无法播放',
    no_current: '当前没有正在播放的曲目',
    no_playable: '队列里没有可播放的曲目',
  };
  const ERROR_TEXT = {
    room_not_found: '房间不存在或已关闭',
    room_full: '房间已满（8 人）',
    already_in_room: '已经在一个房间里了',
    chat_rate_limited: '消息太快了，稍等一下',
    empty_message: '消息不能为空',
    not_in_room: '还没有加入房间',
    member_not_found: '目标成员不在房间',
    rate_limited: '操作太快了，稍后再试',
    no_host: '房主不在房间',
    invalid: '请求内容不合法',
    forbidden: '没有权限',
    invalid_token: '房主房间页凭据已失效，请从 RE:KG 重新打开房间页',
    host_left: '房主已离开房间',
  };

  function toast(text) {
    if (!ui.toast || !text) return;
    ui.toast.textContent = String(text);
    ui.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { ui.toast.hidden = true; }, 2800);
  }

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }

  function makeOpId() {
    opSeq += 1;
    return `op-${Date.now().toString(36)}-${opSeq.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  }

  function makeRequestId() {
    reqSeq += 1;
    return `r-${Date.now().toString(36)}-${reqSeq}`;
  }

  function guestName() {
    try {
      const saved = sessionStorage.getItem('vmp.party.guest');
      if (saved) return saved;
      const name = '游客' + String(Math.floor(100 + Math.random() * 900));
      sessionStorage.setItem('vmp.party.guest', name);
      return name;
    } catch {
      return '游客';
    }
  }

  // ---------- 房主音频接收(WebRTC 应答方) ----------
  function setListenState(text, needGesture) {
    if (!ui.listenBar) return;
    ui.listenBar.hidden = !text;
    if (ui.listenText) ui.listenText.textContent = text || '';
    if (ui.listenPlayBtn) ui.listenPlayBtn.hidden = !needGesture;
    if (ui.listenMuteBtn) {
      ui.listenMuteBtn.hidden = !text || !!needGesture;
      ui.listenMuteBtn.textContent = ui.partyAudio && ui.partyAudio.muted ? '取消静音' : '静音';
    }
  }

  async function startAudio(stream) {
    if (!ui.partyAudio) return;
    try { ui.partyAudio.srcObject = stream; } catch { /* ignore */ }
    try {
      await ui.partyAudio.play();
      audioStarted = true;
      setListenState('正在收听房主音频', false);
    } catch {
      audioStarted = false;
      setListenState('点击开始收听房主音频', true);
    }
  }

  function closePc() {
    if (pc) {
      try {
        pc.onicecandidate = null;
        pc.ontrack = null;
        pc.onconnectionstatechange = null;
        pc.close();
      } catch { /* ignore */ }
    }
    pc = null;
    pcHostId = null;
    pendingIce = [];
    audioStarted = false;
    if (ui.partyAudio) {
      try { ui.partyAudio.pause(); } catch { /* ignore */ }
      try { ui.partyAudio.srcObject = null; } catch { /* ignore */ }
    }
    setListenState('', false);
  }

  function ensurePc(hostId) {
    if (pc && pcHostId === hostId) return pc;
    closePc();
    pcHostId = hostId;
    pc = new RTCPeerConnection({ iceServers });
    pc.onicecandidate = (ev) => {
      if (!ev.candidate || !pcHostId) return;
      const cand = ev.candidate.toJSON ? ev.candidate.toJSON() : ev.candidate;
      sendRaw({ type: 'signal', to: pcHostId, data: { kind: 'ice', candidate: cand } });
    };
    pc.ontrack = (ev) => {
      const stream = (ev.streams && ev.streams[0]) || new MediaStream([ev.track]);
      startAudio(stream);
    };
    pc.onconnectionstatechange = () => {
      if (!pc) return;
      if (pc.connectionState === 'connected') setListenState(audioStarted ? '正在收听房主音频' : '点击开始收听房主音频', !audioStarted);
      else if (pc.connectionState === 'failed') setListenState('音频连接失败', false);
      else if (pc.connectionState === 'disconnected') setListenState('音频连接中断…', false);
      else if (pc.connectionState === 'closed') setListenState('', false);
    };
    return pc;
  }

  async function handleSignal(msg) {
    if (!room || !you) return;
    const data = msg.data || {};
    if (!room.hostId || msg.from !== room.hostId || room.hostId === you.id) return; // 只有房主推流
    if (data.kind === 'offer' && data.sdp) {
      try {
        const conn = ensurePc(msg.from);
        await conn.setRemoteDescription({ type: 'offer', sdp: data.sdp });
        for (const c of pendingIce.splice(0)) await conn.addIceCandidate(c).catch(() => {});
        const answer = await conn.createAnswer();
        await conn.setLocalDescription(answer);
        sendRaw({ type: 'signal', to: msg.from, data: { kind: 'answer', sdp: answer.sdp } });
      } catch {
        setListenState('音频协商失败', false);
      }
      return;
    }
    if (data.kind === 'ice' && data.candidate && pc && pcHostId === msg.from) {
      if (pc.remoteDescription) pc.addIceCandidate(data.candidate).catch(() => {});
      else pendingIce.push(data.candidate);
    }
  }

  // ---------- 连接 ----------
  function setConn(on) {
    connected = !!on;
    if (ui.connState) {
      ui.connState.textContent = on ? '已连接' : '离线';
      ui.connState.classList.toggle('on', !!on);
    }
  }

  function connect() {
    return new Promise((resolve, reject) => {
      if (ws && ws.readyState === WebSocket.OPEN) return resolve();
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      let sock;
      try {
        sock = new WebSocket(`${proto}//${location.host}/ws`);
      } catch (e) {
        return reject(e);
      }
      ws = sock;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { sock.close(); } catch { /* ignore */ }
        reject(new Error('连接超时'));
      }, 7000);
      sock.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        setConn(true);
        resolve();
      };
      sock.onmessage = (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        onMessage(msg);
      };
      sock.onerror = () => {
        setConn(false);
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error('连接失败'));
      };
      sock.onclose = () => {
        clearTimeout(timer);
        setConn(false);
        if (ws === sock) ws = null;
        if (!settled) {
          settled = true;
          reject(new Error('连接被关闭'));
        }
        if (room) {
          // 与房间断开:保留 room 信息,自动重连并重新加入
          closePc();
          clearAllRequests();
          pendingOps.clear();
          scheduleReconnect();
        }
      };
    });
  }

  function scheduleReconnect() {
    if (!room || reconnectTimer) return;
    if (reconnectAttempts >= 8) {
      toast('重连失败：房间可能已关闭');
      resetToLobby();
      return;
    }
    reconnectAttempts += 1;
    const delay = Math.min(1000 * Math.pow(1.6, reconnectAttempts - 1), 10000);
    if (ui.connState) {
      ui.connState.textContent = `重连中 ${reconnectAttempts}`;
      ui.connState.classList.remove('on');
    }
    reconnectTimer = setTimeout(async () => {
      reconnectTimer = null;
      if (!room) return;
      const code = room.code;
      try {
        await connect();
      } catch {
        scheduleReconnect();
        return;
      }
      reconnecting = true;
      const enter = hostToken
        ? { type: 'room.attach', code, token: hostToken }
        : { type: 'room.join', code, name: selfName || '游客' };
      if (!sendRaw(enter)) scheduleReconnect();
    }, delay);
  }

  function sendRaw(obj) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      toast('尚未连接到房间服务');
      return false;
    }
    ws.send(JSON.stringify(obj));
    return true;
  }

  // ---------- 请求超时管理 ----------
  function trackRequest(requestId, kind, ms, onTimeout) {
    const timer = setTimeout(() => {
      pendingRequests.delete(requestId);
      if (typeof onTimeout === 'function') onTimeout(requestId, kind);
    }, ms);
    pendingRequests.set(requestId, { kind, timer });
  }

  function settleRequest(requestId) {
    const r = pendingRequests.get(requestId);
    if (!r) return null;
    clearTimeout(r.timer);
    pendingRequests.delete(requestId);
    return r.kind;
  }

  function clearAllRequests() {
    for (const r of pendingRequests.values()) clearTimeout(r.timer);
    pendingRequests.clear();
  }

  /** 歌单导入超时计时:全量歌单可能较大,给 60s;每收到一批就重置 */
  function armImportTimer(rid) {
    trackRequest(rid, 'playlist', 60000, (id) => {
      if (importReqId !== id) return;
      importReqId = null;
      ui.importStatus.textContent = '加载超时：房主可能不在房间，或歌单太大';
    });
  }

  // ---------- 消息处理 ----------
  function onMessage(msg) {
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'room.state') {
      const prevHost = room ? room.hostId : null;
      you = msg.you || null;
      room = msg.room || null;
      if (!room) return;
      if (you && you.name) {
        const prevIdent = loadIdentity(room.code);
        const wantToken = you.mirror ? hostToken : '';
        if (!prevIdent || prevIdent.name !== you.name || (prevIdent.hostToken || '') !== wantToken) {
          saveIdentity(room.code, you.name, wantToken);
        }
      }
      if (Array.isArray(room.iceServers)) iceServers = room.iceServers;
      if (prevHost && prevHost !== room.hostId) closePc();
      if (you && room.hostId === you.id) closePc();
      if (!room.playback) room.playback = null;
      if (reconnecting) {
        reconnecting = false;
        reconnectAttempts = 0;
        toast('已重新连接房间');
      }
      if (room.playback) applyPlaybackBase(room.playback);
      enterRoomUi();
      renderAll();
      updateProgressUi();
      if (importView === 'tracks' && ui.importModal && !ui.importModal.hidden) updateImportCount();
      return;
    }
    if (msg.type === 'playback.update') {
      if (room) {
        room.playback = msg.playback || null;
        if (msg.playback) applyPlaybackBase(msg.playback);
        renderStage();
        updateProgressUi();
      }
      return;
    }
    if (msg.type === 'lyrics.update') {
      lyrics = {
        queueId: msg.queueId,
        static: !!msg.static,
        lines: Array.isArray(msg.lines) ? msg.lines : [],
      };
      lyricIdx = -1;
      renderLyrics();
      return;
    }
    if (msg.type === 'chat.new') {
      if (!room || !msg.message) return;
      if (!Array.isArray(room.messages)) room.messages = [];
      if (!room.messages.some((m) => m.id === msg.message.id)) room.messages.push(msg.message);
      if (room.messages.length > 50) room.messages.splice(0, room.messages.length - 50);
      renderChat();
      return;
    }
    if (msg.type === 'queue.added') {
      const pending = pendingOps.get(msg.opId);
      if (msg.opId) pendingOps.delete(msg.opId);
      const dropped = Number(msg.dropped) || 0;
      if (pending && pending.kind === 'import') {
        closeImport();
        toast(dropped > 0
          ? `已导入 ${msg.added} 首到队尾，${dropped} 首超出上限未加入`
          : `已导入 ${msg.added} 首到队尾`);
      } else {
        const placeText = msg.place === 'next' ? '下一首' : '队尾';
        toast(dropped > 0
          ? `已加入 ${msg.added} 首到${placeText}，${dropped} 首未加入`
          : `已加入${placeText}`);
      }
      return;
    }
    if (msg.type === 'queue.reject') {
      if (msg.opId) pendingOps.delete(msg.opId);
      if (msg.reason && msg.reason !== 'noop') {
        toast(REJECT_TEXT[msg.reason] || `队列操作被拒绝：${msg.reason}`);
      }
      return;
    }
    if (msg.type === 'search.result') {
      settleRequest(msg.requestId);
      // 清空搜索后(searchPending=null)或已发起新搜索时,丢弃迟到的旧结果
      if (!searchPending || msg.requestId !== searchPending) return;
      searchPending = null;
      searchError = '';
      searchItems = Array.isArray(msg.items) ? msg.items : [];
      renderSearchResults();
      return;
    }
    if (msg.type === 'playlist.catalog.result') {
      settleRequest(msg.requestId);
      if (!importCatalogReqId || msg.requestId !== importCatalogReqId) return;
      importCatalogReqId = null;
      if (msg.error) {
        importCatalogSections = [];
        if (importView === 'catalog') {
          renderImportCatalog();
          ui.importStatus.textContent = `加载歌单失败：${msg.error}`;
        }
        return;
      }
      importCatalogSections = Array.isArray(msg.sections) ? msg.sections : [];
      importCatalogTruncated = !!msg.truncated;
      if (importView === 'catalog') {
        renderImportCatalog();
        const total = importCatalogSections.reduce((n, s) => n + (Array.isArray(s.items) ? s.items.length : 0), 0);
        const note = importCatalogTruncated ? '（歌单较多，仅显示前一部分）' : '';
        ui.importStatus.textContent = total
          ? `共 ${total} 个歌单${note} · 点击歌单选择歌曲`
          : '房主没有可用的在线歌单，可在下方粘贴歌单链接';
      }
      return;
    }
    if (msg.type === 'playlist.result') {
      if (!importReqId || msg.requestId !== importReqId) { settleRequest(msg.requestId); return; }
      if (msg.error) {
        settleRequest(msg.requestId);
        importReqId = null;
        importItems = [];
        ui.importList.textContent = '';
        ui.importStatus.textContent = `加载失败：${msg.error}`;
        ui.importBack.hidden = false;
        ui.importFull.hidden = true;
        ui.importSelectAll.hidden = true;
        ui.importConfirm.hidden = true;
        return;
      }
      const batch = Array.isArray(msg.items) ? msg.items : [];
      const seq = Number(msg.seq) || 0;
      if (seq === 0) importItems = []; // 首批(或旧房主单批)重置累积
      importItems = importItems.concat(batch);
      importName = msg.name || importName || '';
      importView = 'tracks';
      ui.importCatalog.hidden = true;
      ui.importForm.hidden = true;
      ui.importList.hidden = false;
      ui.importBack.hidden = false;
      const isLast = msg.last !== false;
      if (!isLast) {
        // 还有后续批次:刷新超时计时,显示进度,暂不渲染列表(避免上千行反复重绘)
        settleRequest(msg.requestId);
        armImportTimer(msg.requestId);
        const total = Number(msg.total) || 0;
        ui.importStatus.textContent = `正在加载「${importName || '歌单'}」… ${importItems.length}${total ? ` / ${total}` : ''} 首`;
        return;
      }
      settleRequest(msg.requestId);
      importReqId = null;
      const total = Number(msg.total) || importItems.length;
      const free = queueFreeSlots();
      let status = `「${importName || '歌单'}」共 ${total} 首`;
      if (msg.truncated) status += '（歌单过长，上游仅返回部分）';
      status += ` · 队列还可加入 ${free} 首`;
      ui.importStatus.textContent = status;
      renderImportList();
      return;
    }
    if (msg.type === 'error') {
      if (msg.code === 'host_left' || msg.code === 'invalid_token' || msg.code === 'room_not_found') {
        forgetIdentity(room?.code || params.get('code') || '');
      }
      if (hostToken && (msg.code === 'host_left' || (reconnecting && (msg.code === 'room_not_found' || msg.code === 'room_full' || msg.code === 'invalid_token' || msg.code === 'forbidden')))) {
        toast(ERROR_TEXT[msg.code] || '房主房间页连接已失效');
        resetToLobby();
        return;
      }
      if ((msg.code === 'room_not_found' || msg.code === 'room_full') && reconnecting) {
        reconnecting = false;
        toast(ERROR_TEXT[msg.code] || '房间不存在或已关闭');
        resetToLobby();
        return;
      }
      if (msg.code === 'rate_limited' && searchPending) {
        settleRequest(searchPending);
        searchPending = null;
        searchError = '搜索太快了，每秒只能搜 1 次';
        renderSearchResults();
      }
      toast(ERROR_TEXT[msg.code] || msg.message || '操作失败');
      return;
    }
    if (msg.type === 'room.left') {
      forgetIdentity(room?.code || params.get('code') || '');
      resetToLobby();
      return;
    }
    if (msg.type === 'signal') {
      window.dispatchEvent(new CustomEvent('party:signal', { detail: msg }));
      handleSignal(msg);
      return;
    }
    if (msg.type === 'pong') {
      window.__APP_PARTY.lastPong = { t: msg.t, serverTs: msg.serverTs, at: Date.now() };
    }
  }

  // ---------- 进入/退出房间 ----------
  function enterRoomUi() {
    ui.lobby.hidden = true;
    ui.roomView.hidden = false;
    ui.roomBar.hidden = false;
    ui.roomBarBottom.hidden = false;
    if (ui.lobbyNote) ui.lobbyNote.textContent = '';
    if (room.name) document.title = `${room.name} · RE:KG 一起听`;
  }

  function resetToLobby() {
    closePc();
    clearAllRequests();
    closeImport();
    pendingOps.clear();
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    reconnectAttempts = 0;
    reconnecting = false;
    iceServers = [];
    hostToken = '';
    lyrics = null;
    lyricIdx = -1;
    progressBase = { position: 0, at: 0, duration: 0, playing: false };
    seeking = false;
    if (ui.seekBar) ui.seekBar.value = '0';
    if (ui.seekCur) ui.seekCur.textContent = '0:00';
    if (ui.seekDur) ui.seekDur.textContent = '--:--';
    if (ui.npLyrics) ui.npLyrics.textContent = '';
    room = null;
    you = null;
    try { if (ws) ws.close(); } catch { /* ignore */ }
    ws = null;
    setConn(false);
    ui.roomView.hidden = true;
    ui.roomBar.hidden = true;
    ui.roomBarBottom.hidden = true;
    ui.queuePanel.hidden = true;
    ui.chatPanel.hidden = true;
    ui.lobby.hidden = false;
    ui.memberCount.textContent = '未加入';
    ui.memberCount.classList.remove('on');
    ui.seats.textContent = '';
    ui.queueList.textContent = '';
    ui.chatList.textContent = '';
    ui.searchResults.hidden = true;
    ui.searchResults.textContent = '';
    ui.roomName.textContent = '';
    ui.roomCode.textContent = '';
    queueFilter = '';
    dragQueueId = null;
    searchItems = [];
    searchPending = null;
    searchError = '';
    if (ui.queueFilterInput) ui.queueFilterInput.value = '';
    if (ui.partySearchInput) ui.partySearchInput.value = '';
    document.title = 'RE:KG · 一起听';
  }

  function renderAll() {
    if (!room) return;
    renderHeader();
    renderSeats();
    renderStage();
    renderTransport();
    renderQueue();
    renderChat();
  }

  function renderHeader() {
    ui.roomName.textContent = room.name || '房间';
    ui.roomCode.textContent = room.code || '';
    const n = Array.isArray(room.members) ? room.members.length : 0;
    const max = room.maxMembers || 8;
    ui.memberCount.textContent = `${n}/${max} 人`;
    ui.memberCount.classList.toggle('on', n > 0);
  }

  function renderSeats() {
    ui.seats.textContent = '';
    const members = Array.isArray(room.members) ? room.members : [];
    for (const m of members) {
      const seat = el('div', 'seat' + (m.isHost || m.id === room.hostId ? ' host' : ''));
      const avatar = el('div', 'seat-avatar', String(m.name || '?').slice(0, 1).toUpperCase());
      avatar.title = m.name || '';
      const name = el('div', 'seat-name', m.name || '游客');
      name.title = m.name || '';
      seat.appendChild(avatar);
      seat.appendChild(name);
      if (m.isHost || m.id === room.hostId) seat.appendChild(el('div', 'seat-tag', '房主'));
      if (you && m.id === you.id) seat.title = '这是你';
      ui.seats.appendChild(seat);
    }
  }

  /** 封面地址规范化:酷狗模板里的 {size} 必须换成具体尺寸,http 统一升 https */
  function fixCoverUrl(raw) {
    let s = String(raw || '').trim();
    if (!s) return '';
    s = s.replace(/\{size\}/gi, '480').replace(/^http:\/\//i, 'https://');
    return /^https?:\/\//i.test(s) ? s : '';
  }

  function renderStage() {
    const items = (room.queue && Array.isArray(room.queue.items)) ? room.queue.items : [];
    const curId = room.currentQueueId || null;
    const item = curId ? items.find((it) => it.queueId === curId) : null;
    const pb = room.playback;
    let title = '';
    let artists = '';
    let cover = '';
    if (curId) {
      if (item && item.canonical) {
        title = item.canonical.title || '';
        artists = item.canonical.artists || '';
      }
      // 封面优先用房主实时播放元数据(可能刚异步补全),其次队列项 canonical.cover
      if (pb && pb.cover) cover = pb.cover;
      else if (item && item.canonical) cover = item.canonical.cover || '';
      if (!title && pb && pb.title) { title = pb.title; artists = pb.artists || ''; }
    }
    const bg = fixCoverUrl(cover);
    if (title) {
      ui.stageEmpty.hidden = true;
      ui.nowPlaying.hidden = false;
      ui.npTitle.textContent = title;
      ui.npArtist.textContent = artists;
      if (bg) {
        ui.cover.hidden = false;
        ui.coverPlaceholder.hidden = true;
        if (ui.cover.getAttribute('src') !== bg) ui.cover.src = bg;
        if (ui.stageBg) {
          ui.stageBg.hidden = false;
          if (ui.stageBg.getAttribute('src') !== bg) ui.stageBg.src = bg;
        }
      } else {
        ui.cover.hidden = true;
        ui.coverPlaceholder.hidden = false;
        if (ui.stageBg) { ui.stageBg.hidden = true; ui.stageBg.removeAttribute('src'); }
      }
    } else {
      ui.nowPlaying.hidden = true;
      ui.stageEmpty.hidden = false;
      if (ui.stageBg) { ui.stageBg.hidden = true; ui.stageBg.removeAttribute('src'); }
      ui.stageHint.textContent = items.length
        ? '房间当前没有播放的歌曲 —— 在队列里点一首开始播放'
        : '房间当前没有播放的歌曲 —— 在队列里搜索 / 导入歌曲后点击播放';
    }
  }

  function renderTransport() {
    if (!ui.playBtn) return;
    const items = room.queue?.items || [];
    const hasQueue = items.length > 0;
    const curId = room.currentQueueId || null;
    ui.playBtn.textContent = room.playing ? '暂停' : '播放';
    ui.playBtn.disabled = !curId;
    if (ui.prevBtn) ui.prevBtn.disabled = !hasQueue;
    if (ui.nextBtn) ui.nextBtn.disabled = !hasQueue;
    if (ui.transportHint) {
      ui.transportHint.textContent = room.playing
        ? `播放中 · 队列 ${items.length} 首`
        : (hasQueue ? `已暂停 · 队列 ${items.length} 首` : '房间默认无歌曲播放');
    }
  }

  function fmtTime(sec) {
    const n = Math.max(0, Math.round(Number(sec) || 0));
    const m = Math.floor(n / 60);
    const s = n % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  // ---------- 进度 / seek / 歌词(M3) ----------
  function currentDuration() {
    if (!room) return 0;
    const pb = room.playback;
    if (pb && Number(pb.duration)) return Number(pb.duration);
    const items = room.queue?.items || [];
    const it = items.find((x) => x.queueId === room.currentQueueId);
    return Number(it?.canonical?.duration) || 0;
  }

  function applyPlaybackBase(pb) {
    if (!pb) return;
    progressBase = {
      position: Math.max(0, Number(pb.position) || 0),
      duration: Math.max(0, Number(pb.duration) || 0),
      at: Date.now(),
      playing: !!(room && room.playing && pb.playing),
    };
    lyricIdx = -1;
  }

  function currentProgress() {
    if (!room || !room.currentQueueId) return { pos: 0, dur: 0 };
    const dur = progressBase.duration || currentDuration();
    if (!dur) return { pos: 0, dur: 0 };
    let pos = progressBase.position;
    if (progressBase.playing) pos += (Date.now() - progressBase.at) / 1000;
    return { pos: Math.max(0, Math.min(dur, pos)), dur };
  }

  function updateProgressUi() {
    if (!room) return;
    const { pos, dur } = currentProgress();
    const duration = dur || currentDuration();
    if (ui.seekBar) {
      ui.seekBar.max = String(Math.max(1, Math.round(duration)));
      if (!seeking) ui.seekBar.value = String(Math.round(pos));
      ui.seekBar.disabled = !room.currentQueueId;
    }
    if (ui.seekCur) ui.seekCur.textContent = fmtTime(seeking ? Number(ui.seekBar.value) : pos);
    if (ui.seekDur) ui.seekDur.textContent = duration ? fmtTime(duration) : '--:--';
    renderLyrics(pos);
  }

  function renderLyrics(pos) {
    const box = ui.npLyrics;
    if (!box) return;
    if (!room || !room.currentQueueId || !lyrics || lyrics.queueId !== room.currentQueueId || !lyrics.lines?.length) {
      if (lyricIdx !== -2) {
        box.textContent = '';
        lyricIdx = -2;
      }
      return;
    }
    if (lyrics.static) {
      if (lyricIdx === -3) return;
      lyricIdx = -3;
      box.textContent = '';
      for (const line of lyrics.lines.slice(0, 3)) {
        const d = el('div', 'ly-line', line.text || '');
        if (line.trans) d.appendChild(el('span', 'ly-trans', line.trans));
        box.appendChild(d);
      }
      return;
    }
    let idx = 0;
    for (let i = 0; i < lyrics.lines.length; i += 1) {
      const t = lyrics.lines[i].time;
      if (typeof t === 'number' && t <= pos) idx = i;
      else if (typeof t === 'number' && t > pos) break;
    }
    if (idx === lyricIdx) return;
    lyricIdx = idx;
    box.textContent = '';
    const cur = lyrics.lines[idx];
    if (!cur) return;
    const prev = idx > 0 ? lyrics.lines[idx - 1] : null;
    const next = idx + 1 < lyrics.lines.length ? lyrics.lines[idx + 1] : null;
    if (prev) {
      const prevEl = el('div', 'ly-line ly-prev', prev.text || '');
      if (prev.trans) prevEl.appendChild(el('span', 'ly-trans', prev.trans));
      box.appendChild(prevEl);
    }
    const curEl = el('div', 'ly-line cur', cur.text || '');
    if (cur.trans) curEl.appendChild(el('span', 'ly-trans', cur.trans));
    box.appendChild(curEl);
    if (next) {
      const nextEl = el('div', 'ly-line ly-next', next.text || '');
      if (next.trans) nextEl.appendChild(el('span', 'ly-trans', next.trans));
      box.appendChild(nextEl);
    }
  }

  const STATUS_TEXT = { pending: '等待房主解析', ready: '已解析', failed: '解析失败' };

  function queueMatches(it, words) {
    if (!words.length) return true;
    const hay = `${it.canonical?.title || ''} ${it.canonical?.artists || ''}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  }

  function renderQueue() {
    const q = room.queue || { items: [], rev: 0 };
    if (ui.queueRev) ui.queueRev.textContent = `rev ${q.rev || 0}`;
    ui.queueList.textContent = '';
    const items = Array.isArray(q.items) ? q.items : [];
    const words = queueFilter.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const filtering = words.length > 0;
    if (!items.length) {
      ui.queueList.appendChild(el('div', 'empty', '队列还是空的。搜索歌曲或点「导入歌单」加歌。'));
      return;
    }
    let shown = 0;
    for (let idx = 0; idx < items.length; idx += 1) {
      const it = items[idx];
      if (!queueMatches(it, words)) continue;
      shown += 1;
      const isCurrent = room.currentQueueId === it.queueId;
      const row = el('div', 'q-item' + (isCurrent ? ' current' : ''));
      row.draggable = !filtering;
      row.dataset.qid = it.queueId;

      const main = el('div', 'q-main');
      const titleLine = el('div', 'q-title');
      titleLine.appendChild(document.createTextNode(it.canonical?.title || '未命名'));
      if (isCurrent) titleLine.appendChild(el('span', 'qi-now', room.playing ? '播放中' : '当前'));
      main.appendChild(titleLine);
      const meta = el('div', 'q-meta');
      if (it.canonical?.artists) meta.appendChild(el('span', '', it.canonical.artists));
      meta.appendChild(el('span', '', `点歌：${it.addedBy?.name || '未知'}`));
      const chip = el('span', `q-status ${it.status || ''}`, STATUS_TEXT[it.status] || it.status || '');
      if (it.status === 'failed' && it.reason) chip.title = it.reason;
      meta.appendChild(chip);
      main.appendChild(meta);
      main.addEventListener('click', () => {
        sendRaw({ type: 'queue.play', queueId: it.queueId, opId: makeOpId() });
      });
      row.appendChild(main);

      const btns = el('div', 'q-btns');
      const top = el('button', 'q-btn', '↑');
      top.type = 'button';
      top.title = '置顶';
      top.disabled = idx === 0 || filtering;
      top.addEventListener('click', (e) => {
        e.stopPropagation();
        sendRaw({ type: 'queue.move', queueId: it.queueId, where: 'top', opId: makeOpId() });
      });
      const bottom = el('button', 'q-btn', '↓');
      bottom.type = 'button';
      bottom.title = '置底';
      bottom.disabled = idx === items.length - 1 || filtering;
      bottom.addEventListener('click', (e) => {
        e.stopPropagation();
        sendRaw({ type: 'queue.move', queueId: it.queueId, where: 'bottom', opId: makeOpId() });
      });
      const del = el('button', 'q-del', '✕');
      del.type = 'button';
      del.title = '从队列移除（当前播放的曲目删除后自动接下一首）';
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        sendRaw({ type: 'queue.remove', queueId: it.queueId, opId: makeOpId() });
      });
      btns.appendChild(top);
      btns.appendChild(bottom);
      // 解析/播放失败的曲目:房主可一键重试(重新解析)
      if (it.status === 'failed' && you && room.hostId === you.id) {
        const retry = el('button', 'q-btn q-retry', '⟳');
        retry.type = 'button';
        retry.title = '重试解析这首歌曲';
        retry.addEventListener('click', (e) => {
          e.stopPropagation();
          sendRaw({ type: 'queue.retry', queueId: it.queueId, opId: makeOpId() });
        });
        btns.appendChild(retry);
      }
      btns.appendChild(del);
      row.appendChild(btns);

      if (!filtering) {
        row.addEventListener('dragstart', (e) => {
          dragQueueId = it.queueId;
          row.classList.add('dragging');
          try {
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', it.queueId);
          } catch { /* ignore */ }
        });
        row.addEventListener('dragover', (e) => {
          if (!dragQueueId || dragQueueId === it.queueId) return;
          e.preventDefault();
          row.classList.add('drag-over');
        });
        row.addEventListener('dragleave', () => row.classList.remove('drag-over'));
        row.addEventListener('drop', (e) => {
          e.preventDefault();
          row.classList.remove('drag-over');
          const fromId = dragQueueId;
          dragQueueId = null;
          if (!fromId || fromId === it.queueId) return;
          sendRaw({ type: 'queue.move', queueId: fromId, toIndex: idx, opId: makeOpId() });
        });
        row.addEventListener('dragend', () => {
          dragQueueId = null;
          row.classList.remove('dragging');
          ui.queueList.querySelectorAll('.drag-over').forEach((n) => n.classList.remove('drag-over'));
        });
      }
      ui.queueList.appendChild(row);
    }
    if (!shown) {
      ui.queueList.appendChild(el('div', 'empty', '队列里没有匹配的歌曲'));
    }
  }

  function renderSearchResults() {
    if (!ui.searchResults) return;
    ui.searchResults.textContent = '';
    if (searchPending) {
      ui.searchResults.hidden = false;
      ui.searchResults.appendChild(el('div', 'empty', '搜索中…'));
      return;
    }
    if (searchError) {
      ui.searchResults.hidden = false;
      ui.searchResults.appendChild(el('div', 'empty', searchError));
      return;
    }
    if (!searchItems.length) {
      ui.searchResults.hidden = true;
      return;
    }
    ui.searchResults.hidden = false;
    searchItems.forEach((it) => {
      const row = el('div', 'sr-item');
      const main = el('div', 'sr-main');
      main.appendChild(el('div', 'sr-title', it.title || '未命名'));
      const metaText = [it.artists || '', it.duration ? fmtTime(it.duration) : ''].filter(Boolean).join(' · ');
      main.appendChild(el('div', 'sr-meta', metaText));
      const add = el('button', 'sr-add', '＋');
      add.type = 'button';
      add.title = '加入下一首；按住 Shift 点击 = 加到队尾';
      const doAdd = (ev) => {
        if (ev) { ev.preventDefault(); ev.stopPropagation(); }
        const append = !!(ev && ev.shiftKey);
        const opId = makeOpId();
        pendingOps.set(opId, { kind: 'search' });
        if (!sendRaw({ type: 'queue.add', items: [it], place: append ? 'tail' : 'next', opId })) {
          pendingOps.delete(opId);
        }
      };
      add.addEventListener('click', doAdd);
      row.addEventListener('click', doAdd);
      row.appendChild(main);
      row.appendChild(add);
      ui.searchResults.appendChild(row);
    });
  }

  function fmtChatTime(ts) {
    try {
      return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
    } catch {
      return '';
    }
  }

  function renderChat() {
    if (!room) return;
    const keepBottom = ui.chatList.scrollHeight - ui.chatList.scrollTop - ui.chatList.clientHeight < 60;
    ui.chatList.textContent = '';
    const messages = Array.isArray(room.messages) ? room.messages : [];
    if (!messages.length) {
      ui.chatList.appendChild(el('div', 'empty', '还没有人说话。'));
      return;
    }
    for (const m of messages) {
      const item = el('div', 'msg');
      const head = el('div', 'msg-head');
      head.appendChild(el('span', 'msg-name', m.name || '游客'));
      head.appendChild(el('span', '', fmtChatTime(m.ts)));
      item.appendChild(head);
      item.appendChild(el('div', 'msg-text', m.text || ''));
      ui.chatList.appendChild(item);
    }
    if (keepBottom || !ui.chatPanel.hidden) ui.chatList.scrollTop = ui.chatList.scrollHeight;
  }

  // ---------- 搜索 ----------
  function doSearch(ev) {
    if (ev) ev.preventDefault();
    const query = ui.partySearchInput.value.trim();
    if (!query) { clearSearch(); return; }
    if (searchPending) settleRequest(searchPending); // 取消上一次未回的搜索
    const requestId = makeRequestId();
    searchPending = requestId;
    searchError = '';
    searchItems = [];
    renderSearchResults();
    trackRequest(requestId, 'search', 12000, (rid) => {
      if (searchPending !== rid) return;
      searchPending = null;
      searchError = '搜索超时：房主可能不在房间';
      renderSearchResults();
    });
    sendRaw({ type: 'search.request', requestId, query });
  }

  /** 清空搜索:取消进行中的请求并隐藏结果(输入框清空 / 点 ✕ 时触发) */
  function clearSearch() {
    if (searchPending) { settleRequest(searchPending); searchPending = null; }
    searchError = '';
    searchItems = [];
    renderSearchResults();
  }

  // ---------- 歌单导入 ----------
  const IMPORT_SRC_LABEL = { kugou: '酷狗', netease: '网易云', qq: 'QQ 音乐' };

  function queueFreeSlots() {
    const max = Number(room?.maxQueue) || 100;
    const used = Array.isArray(room?.queue?.items) ? room.queue.items.length : 0;
    return Math.max(0, max - used);
  }

  function resetImportActions() {
    if (ui.importBack) ui.importBack.hidden = true;
    if (ui.importFull) ui.importFull.hidden = true;
    if (ui.importSelectAll) ui.importSelectAll.hidden = true;
    if (ui.importConfirm) ui.importConfirm.hidden = true;
  }

  function renderImportCatalog() {
    if (!ui.importCatalog) return;
    ui.importCatalog.textContent = '';
    ui.importCatalog.hidden = false;
    ui.importList.hidden = true;
    ui.importList.textContent = '';
    if (ui.importForm) ui.importForm.hidden = false;
    resetImportActions();
    for (const section of importCatalogSections) {
      if (!section || !Array.isArray(section.items)) continue;
      const sec = el('div', 'imp-sec');
      sec.appendChild(el('div', 'imp-sec-title', `${section.title || '歌单'}${section.items.length ? ` · ${section.items.length}` : ''}`));
      if (!section.items.length) sec.appendChild(el('div', 'imp-meta', '（暂无歌单）'));
      for (const item of section.items) {
        if (!item || !item.key) continue;
        const btn = el('button', 'imp-pl');
        btn.type = 'button';
        const main = el('div', 'imp-pl-main');
        main.appendChild(el('div', 'imp-pl-name', item.name || '未命名歌单'));
        const src = item.source || section.source || '';
        const meta = [
          IMPORT_SRC_LABEL[src] || '',
          Number(item.count) ? `${Number(item.count)} 首` : '',
          item.owned === false ? '收藏' : '',
        ].filter(Boolean).join(' · ');
        if (meta) main.appendChild(el('div', 'imp-pl-meta', meta));
        btn.appendChild(main);
        btn.appendChild(el('span', 'imp-pl-arrow', '›'));
        btn.addEventListener('click', () => requestImportByRef(item));
        sec.appendChild(btn);
      }
      ui.importCatalog.appendChild(sec);
    }
    if (!ui.importCatalog.querySelector('.imp-sec')) {
      ui.importCatalog.appendChild(el('div', 'imp-meta', '（没有可选的歌单）'));
    }
  }

  function requestCatalog() {
    if (!room) return;
    if (importCatalogReqId) {
      settleRequest(importCatalogReqId);
      importCatalogReqId = null;
    }
    importCatalogSections = [];
    importCatalogTruncated = false;
    renderImportCatalog();
    ui.importStatus.textContent = '正在加载歌单列表…（由房主从 REKG 读取我的歌单和账号歌单）';
    importCatalogReqId = makeRequestId();
    const rid = importCatalogReqId;
    trackRequest(rid, 'catalog', 45000, (id) => {
      if (importCatalogReqId !== id) return;
      importCatalogReqId = null;
      if (importView === 'catalog') ui.importStatus.textContent = '歌单列表加载超时：房主可能不在房间，或账号歌单读取较慢';
    });
    if (!sendRaw({ type: 'playlist.catalog.request', requestId: rid })) {
      settleRequest(rid);
      importCatalogReqId = null;
      ui.importStatus.textContent = '房间连接已断开，无法读取歌单列表';
    }
  }

  function openImport() {
    if (!room) return;
    if (importReqId) { settleRequest(importReqId); importReqId = null; }
    importItems = [];
    importName = '';
    importView = 'catalog';
    importReqId = null;
    if (ui.importModal) ui.importModal.hidden = false;
    if (ui.importUrl) ui.importUrl.value = '';
    ui.importList.textContent = '';
    ui.importStatus.textContent = '';
    renderImportCatalog();
    requestCatalog();
  }

  function closeImport() {
    if (ui.importModal) ui.importModal.hidden = true;
    if (importReqId) { settleRequest(importReqId); importReqId = null; }
    if (importCatalogReqId) { settleRequest(importCatalogReqId); importCatalogReqId = null; }
    importItems = [];
    importName = '';
    importView = 'catalog';
    importCatalogSections = [];
    if (ui.importCatalog) { ui.importCatalog.textContent = ''; ui.importCatalog.hidden = true; }
    if (ui.importList) ui.importList.textContent = '';
    if (ui.importForm) ui.importForm.hidden = false;
    resetImportActions();
  }

  function showCatalogView() {
    if (importReqId) { settleRequest(importReqId); importReqId = null; }
    importView = 'catalog';
    importItems = [];
    importName = '';
    renderImportCatalog();
    if (importCatalogSections.length) {
      const total = importCatalogSections.reduce((n, s) => n + ((s.items && s.items.length) || 0), 0);
      ui.importStatus.textContent = `共 ${total} 个歌单${importCatalogTruncated ? '（仅显示前一部分）' : ''} · 点击歌单选择歌曲`;
    } else if (!importCatalogReqId) {
      ui.importStatus.textContent = '点击上方歌单，或在下方粘贴歌单链接';
    }
  }

  function requestImportByRef(item) {
    if (!room) return;
    if (importReqId) { settleRequest(importReqId); importReqId = null; }
    importView = 'tracks';
    importName = item.name || '';
    importItems = [];
    ui.importCatalog.hidden = true;
    ui.importForm.hidden = true;
    ui.importList.hidden = false;
    ui.importList.textContent = '';
    ui.importBack.hidden = false;
    ui.importFull.hidden = true;
    ui.importSelectAll.hidden = true;
    ui.importConfirm.hidden = true;
    ui.importStatus.textContent = `正在加载「${importName || '歌单'}」…`;
    importReqId = makeRequestId();
    const rid = importReqId;
    armImportTimer(rid);
    if (!sendRaw({ type: 'playlist.request', requestId: rid, ref: item.key })) {
      settleRequest(rid);
      importReqId = null;
      ui.importStatus.textContent = '房间连接已断开，无法读取歌单';
    }
  }

  function updateImportCount() {
    const boxes = [...ui.importList.querySelectorAll('input[type=checkbox]')];
    const n = boxes.filter((b) => b.checked).length;
    const free = queueFreeSlots();
    ui.importConfirm.textContent = n ? `导入选中（${n} 首）` : '导入选中';
    ui.importConfirm.disabled = n === 0 || free <= 0;
    ui.importSelectAll.textContent = (boxes.length && n === boxes.length) ? '取消全选' : '全选';
    if (ui.importFull) {
      ui.importFull.disabled = importItems.length === 0 || free <= 0;
      ui.importFull.title = free > 0 ? `从歌单第一首开始，补满当前队列剩余 ${free} 个空位` : '队列已满';
    }
  }

  function renderImportList() {
    ui.importList.textContent = '';
    const has = importItems.length > 0;
    ui.importCatalog.hidden = true;
    ui.importForm.hidden = true;
    ui.importList.hidden = false;
    ui.importBack.hidden = false;
    ui.importFull.hidden = !has;
    ui.importSelectAll.hidden = !has;
    ui.importConfirm.hidden = !has;
    if (!has) return;
    importItems.forEach((it, idx) => {
      const row = el('label', 'imp-item');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.dataset.idx = String(idx);
      cb.addEventListener('change', updateImportCount);
      const main = el('div', 'imp-main');
      main.appendChild(el('div', 'imp-title', it.title || '未命名'));
      const metaText = [it.artists || '', it.duration ? fmtTime(it.duration) : ''].filter(Boolean).join(' · ');
      if (metaText) main.appendChild(el('div', 'imp-meta', metaText));
      row.appendChild(cb);
      row.appendChild(main);
      ui.importList.appendChild(row);
    });
    updateImportCount();
  }

  function submitImport(ev) {
    if (ev) ev.preventDefault();
    const url = ui.importUrl.value.trim();
    if (!url) {
      toast('请先选择歌单或粘贴歌单链接');
      return;
    }
    if (importReqId) { settleRequest(importReqId); importReqId = null; }
    importView = 'tracks';
    importName = '';
    importItems = [];
    ui.importCatalog.hidden = true;
    ui.importForm.hidden = true;
    ui.importList.hidden = false;
    ui.importList.textContent = '';
    ui.importBack.hidden = false;
    ui.importFull.hidden = true;
    ui.importStatus.textContent = '解析中…（由房主拉取歌单，较长的歌单可能要几秒）';
    ui.importSelectAll.hidden = true;
    ui.importConfirm.hidden = true;
    importReqId = makeRequestId();
    const rid = importReqId;
    armImportTimer(rid);
    if (!sendRaw({ type: 'playlist.request', requestId: rid, url })) {
      settleRequest(rid);
      importReqId = null;
      ui.importStatus.textContent = '房间连接已断开，无法解析歌单';
    }
  }

  function addImportItems(selected) {
    const opId = makeOpId();
    pendingOps.set(opId, { kind: 'import' });
    if (!sendRaw({ type: 'queue.add', items: selected, place: 'tail', opId })) {
      pendingOps.delete(opId);
      toast('房间连接已断开，导入失败');
    }
  }

  function confirmImport() {
    const selected = [];
    ui.importList.querySelectorAll('input[type=checkbox]:checked').forEach((cb) => {
      const it = importItems[Number(cb.dataset.idx)];
      if (it) selected.push(it);
    });
    if (!selected.length) {
      toast('请先勾选要导入的歌曲');
      return;
    }
    const free = queueFreeSlots();
    if (free <= 0) { toast('队列已满（100 首）'); return; }
    if (selected.length > free) {
      selected.length = free;
      toast(`队列只剩 ${free} 个空位，已导入勾选的前 ${free} 首`);
    }
    addImportItems(selected);
  }

  function confirmImportFull() {
    if (!importItems.length) { toast('这个歌单没有可添加的歌曲'); return; }
    const free = queueFreeSlots();
    if (free <= 0) { toast('队列已满（100 首）'); return; }
    const selected = importItems.slice(0, free);
    addImportItems(selected);
  }

  // ---------- 大厅 / 房间操作 ----------
  async function doCreate() {
    hostToken = '';
    const name = ui.nameInput.value.trim() || guestName();
    ui.nameInput.value = name;
    selfName = name;
    reconnectAttempts = 0;
    reconnecting = false;
    try {
      await connect();
    } catch (e) {
      ui.lobbyNote.textContent = String(e.message || e);
      toast('连不上房间服务，请确认已开启联机听歌服务');
      return;
    }
    sendRaw({ type: 'room.create', name });
  }

  async function doJoin() {
    hostToken = '';
    const code = ui.codeInput.value.trim().toUpperCase();
    if (code.length !== 6) {
      toast('请输入 6 位房间码');
      ui.codeInput.focus();
      return;
    }
    const name = ui.nameInput.value.trim() || guestName();
    ui.nameInput.value = name;
    selfName = name;
    reconnectAttempts = 0;
    reconnecting = false;
    try {
      await connect();
    } catch (e) {
      ui.lobbyNote.textContent = String(e.message || e);
      toast('连不上房间服务，请确认已开启联机听歌服务');
      return;
    }
    sendRaw({ type: 'room.join', code, name });
  }

  /** 房主房间页:凭主应用给的 hostToken 作为房主镜像进入(不占名额、不新增成员) */
  async function doAttach() {
    if (!hostToken) return;
    const code = (params.get('code') || ui.codeInput.value || '').trim().toUpperCase().slice(0, 6);
    if (code.length !== 6) {
      toast('缺少 6 位房间码');
      return;
    }
    reconnectAttempts = 0;
    reconnecting = false;
    try {
      await connect();
    } catch (e) {
      ui.lobbyNote.textContent = String(e.message || e);
      toast('连不上房间服务，请确认已开启联机听歌服务');
      return;
    }
    sendRaw({ type: 'room.attach', code, token: hostToken });
  }

  function inviteUrl() {
    const url = new URL(location.href);
    url.search = '';
    url.hash = '';
    if (room?.code) url.searchParams.set('code', room.code);
    return url.toString();
  }

  async function copyInvite() {
    const url = inviteUrl();
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(url);
        toast('邀请链接已复制');
        return;
      }
    } catch { /* 落到下面的兜底 */ }
    try {
      window.prompt('复制邀请链接发给朋友：', url);
    } catch {
      toast(url);
    }
  }

  // ---------- 事件绑定 ----------
  ui.createBtn.addEventListener('click', doCreate);
  ui.joinBtn.addEventListener('click', doJoin);
  ui.codeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') doJoin(); });
  ui.nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !ui.codeInput.value.trim()) doCreate(); });
  ui.inviteBtn.addEventListener('click', copyInvite);

  ui.listenPlayBtn?.addEventListener('click', async () => {
    try {
      await ui.partyAudio.play();
      audioStarted = true;
      setListenState('正在收听房主音频', false);
    } catch {
      toast('浏览器阻止了播放，请再点一次');
    }
  });
  ui.listenMuteBtn?.addEventListener('click', () => {
    if (!ui.partyAudio) return;
    ui.partyAudio.muted = !ui.partyAudio.muted;
    if (ui.listenMuteBtn) ui.listenMuteBtn.textContent = ui.partyAudio.muted ? '取消静音' : '静音';
  });

  ui.prevBtn?.addEventListener('click', () => sendRaw({ type: 'playback.prev', opId: makeOpId() }));
  ui.nextBtn?.addEventListener('click', () => sendRaw({ type: 'playback.next', opId: makeOpId() }));
  ui.playBtn?.addEventListener('click', () => sendRaw({ type: 'playback.toggle', opId: makeOpId() }));

  ui.seekBar?.addEventListener('pointerdown', () => {
    seeking = true;
    seekStartValue = Number(ui.seekBar.value) || 0;
  });
  ui.seekBar?.addEventListener('input', () => {
    seeking = true;
    if (ui.seekCur) ui.seekCur.textContent = fmtTime(Number(ui.seekBar.value));
  });
  ui.seekBar?.addEventListener('change', () => {
    const pos = Number(ui.seekBar.value) || 0;
    seeking = false;
    if (!room || !room.currentQueueId) return;
    sendRaw({ type: 'playback.seek', position: pos, opId: makeOpId() });
    applyPlaybackBase({ position: pos, duration: progressBase.duration, playing: !!(room && room.playing) });
    updateProgressUi();
  });
  ui.seekBar?.addEventListener('pointerup', () => {
    if (seeking && Number(ui.seekBar.value) === seekStartValue) seeking = false;
  });

  ui.queueBtn.addEventListener('click', () => {
    const open = ui.queuePanel.hidden;
    ui.queuePanel.hidden = !open;
    if (open) ui.chatPanel.hidden = true;
  });
  ui.chatBtn.addEventListener('click', () => {
    const open = ui.chatPanel.hidden;
    ui.chatPanel.hidden = !open;
    if (open) {
      ui.queuePanel.hidden = true;
      renderChat();
      ui.chatList.scrollTop = ui.chatList.scrollHeight;
    }
  });
  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const panel = $(btn.getAttribute('data-close'));
      if (panel) panel.hidden = true;
    });
  });
  ui.leaveBtn.addEventListener('click', () => {
    const code = room?.code || params.get('code') || '';
    if (ws && ws.readyState === WebSocket.OPEN) sendRaw({ type: 'room.leave' });
    forgetIdentity(code);
    resetToLobby();
  });

  ui.partySearchForm?.addEventListener('submit', doSearch);
  // 清空输入(含 type=search 的 ✕ / 退格到空)→ 结果立即消失
  ui.partySearchInput?.addEventListener('input', () => {
    if (!ui.partySearchInput.value.trim()) clearSearch();
  });
  ui.partySearchInput?.addEventListener('search', () => {
    if (!ui.partySearchInput.value.trim()) clearSearch();
  });
  ui.queueFilterInput?.addEventListener('input', () => {
    queueFilter = ui.queueFilterInput.value || '';
    if (room) renderQueue();
  });
  ui.queueImportBtn?.addEventListener('click', openImport);
  ui.queueClearBtn?.addEventListener('click', () => {
    if (!room?.queue?.items?.length) return;
    if (window.confirm('清空整个播放队列？所有成员的队列都会被清空，当前播放也会停止。')) {
      sendRaw({ type: 'queue.clear', opId: makeOpId() });
    }
  });

  ui.importClose?.addEventListener('click', closeImport);
  ui.importForm?.addEventListener('submit', submitImport);
  ui.importSelectAll?.addEventListener('click', () => {
    const boxes = [...ui.importList.querySelectorAll('input[type=checkbox]')];
    const all = boxes.length && boxes.every((b) => b.checked);
    boxes.forEach((b) => { b.checked = !all; });
    updateImportCount();
  });
  ui.importConfirm?.addEventListener('click', confirmImport);
  ui.importFull?.addEventListener('click', confirmImportFull);
  ui.importBack?.addEventListener('click', showCatalogView);
  ui.importModal?.addEventListener('click', (e) => {
    if (e.target === ui.importModal) closeImport();
  });

  ui.chatForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const text = ui.chatInput.value.trim();
    if (!text) return;
    if (!sendRaw({ type: 'chat.send', text })) return;
    ui.chatInput.value = '';
  });

  window.__APP_PARTY = {
    get connected() { return connected; },
    get you() { return you; },
    get room() { return room; },
    lastPong: null,
  };

  const qName = params.get('name') || '';
  const qCode = (params.get('code') || '').toUpperCase().slice(0, 6);
  const savedIdent = qCode ? loadIdentity(qCode) : null;
  if (qName) ui.nameInput.value = qName;
  else if (savedIdent && savedIdent.name) ui.nameInput.value = savedIdent.name;
  if (qCode) ui.codeInput.value = qCode;
  // 地址里没有房主凭据(例如重新打开邀请链接)时,用本机保存的该房间房主凭据恢复房主身份
  if (qCode && !hostToken && !qName && savedIdent && savedIdent.hostToken) hostToken = String(savedIdent.hostToken).slice(0, 64);
  if (qCode && hostToken) setTimeout(doAttach, 0);
  else if (qCode && qName) setTimeout(() => ui.joinBtn.click(), 0);
  else if (qCode && savedIdent && savedIdent.name) setTimeout(() => ui.joinBtn.click(), 0);

  setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) sendRaw({ type: 'ping', t: Date.now() });
  }, 15000);
  setInterval(() => {
    if (room) updateProgressUi();
  }, 500);

  window.addEventListener('beforeunload', () => {
    try { if (ws) ws.close(); } catch { /* ignore */ }
  });
})();

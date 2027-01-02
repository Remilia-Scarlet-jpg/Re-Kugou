/**
 * RE:KG 联机听歌(M0)协议测试 —— 零依赖(Node ≥22 自带 WebSocket / fetch)
 *
 * 覆盖:房间创建 / 加入 / 满员、聊天、共享队列(全员加删)、1 秒 1 次限速、
 *       队列上限、房主解析权限、信令中继、房主转移、独立入口启停与端口释放。
 * 用法:node scripts/party_test.js
 */
'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');
const { createPartyService } = require('../party/service.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let total = 0;
let failed = 0;

function check(name, ok, detail = '') {
  total += 1;
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : '  -- ' + detail}`);
}

function makeClient(url) {
  const ws = new WebSocket(url);
  const inbox = [];
  const waiters = [];
  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(String(ev.data)); } catch { return; }
    for (let i = 0; i < waiters.length; i += 1) {
      if (waiters[i].pred(msg)) {
        const w = waiters.splice(i, 1)[0];
        clearTimeout(w.timer);
        w.resolve(msg);
        return;
      }
    }
    inbox.push(msg);
  });
  return {
    ws,
    open: () => new Promise((resolve, reject) => {
      if (ws.readyState === WebSocket.OPEN) return resolve();
      const t = setTimeout(() => reject(new Error('ws open timeout')), 4000);
      ws.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(t); reject(new Error('ws connect error')); }, { once: true });
    }),
    send: (obj) => ws.send(JSON.stringify(obj)),
    wait: (pred, ms = 4000, label = 'message') => new Promise((resolve, reject) => {
      for (let i = 0; i < inbox.length; i += 1) {
        if (pred(inbox[i])) { resolve(inbox.splice(i, 1)[0]); return; }
      }
      const entry = { pred, resolve, timer: null };
      entry.timer = setTimeout(() => {
        const idx = waiters.indexOf(entry);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error('timeout waiting ' + label));
      }, ms);
      waiters.push(entry);
    }),
    drain: () => { inbox.length = 0; },
    close: () => { try { ws.close(); } catch { /* ignore */ } },
  };
}

async function testProtocol() {
  const port = 3196;
  const svc = createPartyService({ port, host: '127.0.0.1' });
  try {
    await svc.start();
  } catch (e) {
    check('协议测试:服务启动', false, e.message);
    return;
  }
  const A = makeClient(`ws://127.0.0.1:${port}/ws`);
  const B = makeClient(`ws://127.0.0.1:${port}/ws`);
  let R = null;
  let R2 = null;
  try {
    await Promise.all([A.open(), B.open()]);
    const health = await (await fetch(`http://127.0.0.1:${port}/api/party/health`)).json();
    check('服务健康:health 200', health.ok === true && health.service === 'rekg-party');
    const home = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    check('房间页:首页含「一起听」', home.includes('一起听'));

    A.send({ type: 'room.create', name: '房主' });
    const sA = await A.wait((m) => m.type === 'room.state' && m.you, 4000, 'create state');
    check('建房:返回 room.state 且 you.isHost',
      sA.you.isHost === true && /^[A-Z2-9]{6}$/.test(sA.room.code), JSON.stringify(sA.you));
    check('默认上限:8 人 / 队列 100',
      sA.room.maxMembers === 8 && sA.room.maxQueue === 100 && sA.room.queue.items.length === 0,
      JSON.stringify({ m: sA.room.maxMembers, q: sA.room.maxQueue }));
    const code = sA.room.code;

    B.send({ type: 'room.join', code, name: '听众' });
    const sB = await B.wait((m) => m.type === 'room.state' && m.you, 4000, 'join state');
    const sA2 = await A.wait((m) => m.type === 'room.state' && m.room.members.length === 2, 4000, 'member broadcast');
    check('加入:成员 2 人 / 房主不变 / you 正确',
      sB.room.members.length === 2 && sB.room.hostId === sA.you.id && sB.you.isHost === false && sA2.room.members.length === 2);
    check('建房/加入:you 带昵称(房间页本机身份记忆用)', sA.you.name === '房主' && sB.you.name === '听众');
    check('建房:房主 you 带镜像凭据(不进入房间公共状态)',
      typeof sA.you.mirrorToken === 'string' && sA.you.mirrorToken.length >= 16 && !JSON.stringify(sA.room).includes(sA.you.mirrorToken));
    check('加入:普通成员不带镜像凭据', !('mirrorToken' in sB.you));

    // 房主房间页(镜像连接):同一成员多一个连接,不占名额、不出现在成员列表
    R = makeClient(`ws://127.0.0.1:${port}/ws`);
    await R.open();
    R.send({ type: 'room.attach', code, token: 'bad-token' });
    const badToken = await R.wait((m) => m.type === 'error' && m.code === 'invalid_token', 4000, 'attach bad token');
    check('房间页:凭据错误被拒(invalid_token)', badToken.code === 'invalid_token');
    R.send({ type: 'room.attach', code, token: sA.you.mirrorToken });
    const sR = await R.wait((m) => m.type === 'room.state' && m.you, 4000, 'attach state');
    check('房间页:复用房主成员身份,不占名额也不重复成员',
      sR.you.mirror === true && sR.you.id === sA.you.id && sR.you.isHost === true && sR.room.members.length === 2,
      JSON.stringify({ you: sR.you, n: sR.room.members.length }));
    A.drain();
    R.send({ type: 'chat.send', text: '房间页发言' });
    const chatR = await A.wait((m) => m.type === 'chat.new' && m.message?.text === '房间页发言', 4000, 'mirror chat');
    const chatR2 = await R.wait((m) => m.type === 'chat.new' && m.message?.text === '房间页发言', 4000, 'mirror echo');
    check('房间页:以房主身份操作并收到广播(聊天名字为房主)',
      chatR.message?.name === '房主' && chatR.message?.from === sA.you.id && chatR2.message?.text === '房间页发言');
    B.drain();
    A.drain();
    R.send({ type: 'room.leave' });
    await R.wait((m) => m.type === 'room.left', 4000, 'mirror leave');
    let stateAfterMirror = null;
    try { stateAfterMirror = await B.wait((m) => m.type === 'room.state', 400); } catch { /* 无成员变化广播 */ }
    check('房间页:离开不影响房间成员', !stateAfterMirror || stateAfterMirror.room.members.length === 2);
    R.close();
    A.drain(); B.drain();

    B.send({ type: 'chat.send', text: '大家好' });
    const chat = await A.wait((m) => m.type === 'chat.new', 4000, 'chat broadcast');
    check('聊天:广播到房间且带昵称', chat.message?.text === '大家好' && chat.message?.name === '听众');

    A.send({ type: 'queue.add', opId: 'a1', canonical: { title: '测试歌曲', artists: '测试歌手', duration: 200 } });
    const qA = await A.wait((m) => m.type === 'room.state' && m.room.queue.items.length === 1, 4000, 'queue add');
    const first = qA.room.queue.items[0];
    check('队列:房主添加 → pending',
      first.status === 'pending' && first.canonical.title === '测试歌曲' && first.addedBy?.name === '房主');

    B.send({ type: 'queue.add', opId: 'b1', canonical: { title: '第二首', artists: '某人' } });
    const qB = await B.wait((m) => m.type === 'room.state' && m.room.queue.items.length === 2, 4000, 'audience add');
    check('队列:听众也能添加', qB.room.queue.items.some((it) => it.addedBy?.name === '听众'));

    B.send({ type: 'queue.remove', opId: 'b2', queueId: first.queueId });
    const rej = await B.wait((m) => m.type === 'queue.reject', 4000, 'rate limit reject');
    check('限速:1 秒内第二次队列操作被拒', rej.reason === 'rate_limited' && rej.opId === 'b2');

    await sleep(1100);
    B.send({ type: 'queue.remove', opId: 'b3', queueId: first.queueId });
    const afterRemove = await A.wait(
      (m) => m.type === 'room.state' && !m.room.queue.items.some((it) => it.queueId === first.queueId),
      4000, 'queue remove');
    check('队列:听众可删房主加的曲目', afterRemove.room.queue.items.length === 1);
    const remain = afterRemove.room.queue.items[0];

    B.send({ type: 'queue.resolve', queueId: remain.queueId, status: 'ready', source: 'netease', songId: '123' });
    const rejF = await B.wait((m) => m.type === 'queue.reject' && m.reason === 'forbidden', 4000, 'forbidden resolve');
    check('队列:非房主解析被拒(forbidden)', rejF.reason === 'forbidden');

    A.send({ type: 'queue.resolve', queueId: remain.queueId, status: 'ready', source: 'netease', songId: '123' });
    const resolved = await A.wait(
      (m) => m.type === 'room.state' && m.room.queue.items[0]?.status === 'ready', 4000, 'resolved');
    check('队列:房主解析 ready 带 source/songId',
      resolved.room.queue.items[0].source === 'netease' && resolved.room.queue.items[0].songId === '123');

    B.send({ type: 'signal', to: sA.you.id, data: { hello: 1 } });
    const sig = await A.wait((m) => m.type === 'signal', 4000, 'signal relay');
    check('信令:中继给目标成员', sig.from === sB.you.id && sig.data?.hello === 1);

    B.send({ type: 'ping', t: 123 });
    const pong = await B.wait((m) => m.type === 'pong', 4000, 'pong');
    check('时钟:ping → pong 带 serverTs', pong.t === 123 && typeof pong.serverTs === 'number');

    // 播放元数据(M1:房主广播当前曲目与播放态)
    B.send({ type: 'playback.update', playback: { title: '越权', playing: true } });
    const pbForbidden = await B.wait((m) => m.type === 'error' && m.code === 'forbidden', 4000, 'playback forbidden');
    check('播放:非房主 playback.update 被拒', pbForbidden.code === 'forbidden');
    A.send({ type: 'playback.update', playback: { title: '测试歌曲', artists: '测试歌手', duration: 200, position: 12, playing: true, source: 'netease' } });
    const pbA = await A.wait((m) => m.type === 'playback.update', 4000, 'playback broadcast');
    check('播放:房主广播 playback.update(元数据 / 状态 / 来源)',
      pbA.playback?.title === '测试歌曲' && pbA.playback?.playing === true && pbA.playback?.source === 'netease');
    const pbB = await B.wait((m) => m.type === 'playback.update', 4000, 'playback to member');
    check('播放:成员收到 playback.update', pbB.playback?.title === '测试歌曲');
    const C = makeClient(`ws://127.0.0.1:${port}/ws`);
    await C.open();
    C.send({ type: 'room.join', code, name: '晚到' });
    const sC = await C.wait((m) => m.type === 'room.state' && m.you, 4000, 'late join');
    check('播放:晚加入者 room.state 带 playback', sC.room.playback?.title === '测试歌曲' && sC.room.playback?.playing === true);
    C.close();

    R2 = makeClient(`ws://127.0.0.1:${port}/ws`);
    await R2.open();
    R2.send({ type: 'room.attach', code, token: sA.you.mirrorToken });
    const sR2 = await R2.wait((m) => m.type === 'room.state' && m.you, 4000, 'attach state2');
    check('房间页:房主凭据可再次进入(重开房间页)', sR2.you?.mirror === true && sR2.room.members.length === 2);
    A.close();
    const hostLeft = await R2.wait((m) => m.type === 'error' && m.code === 'host_left', 4000, 'mirror host_left');
    check('房间页:房主主连接断开后收到 host_left', hostLeft.code === 'host_left');
    const afterHostLeave = await B.wait(
      (m) => m.type === 'room.state' && m.room.hostId === sB.you.id, 4000, 'host transfer');
    check('房主离开:自动转移给下一位', afterHostLeave.room.hostId === sB.you.id && afterHostLeave.you.isHost === true);
    check('房主离开:新 host 的 state 带新的镜像凭据',
      typeof afterHostLeave.you.mirrorToken === 'string' && afterHostLeave.you.mirrorToken !== sA.you.mirrorToken);
    check('播放:房主离开后 playback 清空', afterHostLeave.room.playback === null);
  } catch (e) {
    check('协议测试:执行异常', false, e.message);
  } finally {
    if (R) R.close();
    if (R2) R2.close();
    A.close();
    B.close();
    await sleep(100);
    await svc.stop();
  }
  check('服务停止:状态 running=false', svc.status().running === false);
  let closed = false;
  try { await fetch(`http://127.0.0.1:${port}/`); } catch { closed = true; }
  check('服务停止:端口释放', closed);
}

async function testQueueOps() {
  const port = 3195;
  const svc = createPartyService({ port, host: '127.0.0.1', maxQueue: 5, queueCooldownMs: 0 });
  try {
    await svc.start();
  } catch (e) {
    check('队列操作测试:服务启动', false, e.message);
    return;
  }
  const H = makeClient(`ws://127.0.0.1:${port}/ws`);
  const M = makeClient(`ws://127.0.0.1:${port}/ws`);
  try {
    await Promise.all([H.open(), M.open()]);
    H.send({ type: 'room.create', name: '房主' });
    const sH = await H.wait((m) => m.type === 'room.state' && m.you, 4000, 'create');
    const code = sH.room.code;
    M.send({ type: 'room.join', code, name: '成员' });
    const sM = await M.wait((m) => m.type === 'room.state' && m.you, 4000, 'join');
    await H.wait((m) => m.type === 'room.state' && m.room.members.length === 2, 4000, 'join host');
    check('队列:进房默认无播放(空队列 / current=null / playing=false)',
      sH.room.queue.items.length === 0 && sH.room.currentQueueId === null && sH.room.playing === false);

    M.drain();
    M.send({ type: 'queue.add', opId: 'batch1', place: 'tail', items: [{ title: 'A' }, { title: 'B' }, { title: 'C' }] });
    const batchAck = await M.wait((m) => m.type === 'queue.added' && m.opId === 'batch1', 4000, 'batch ack');
    const stQ = await M.wait((m) => m.type === 'room.state' && m.room.queue.items.length === 3, 4000, 'batch state');
    const ids = stQ.room.queue.items.map((it) => it.queueId);
    check('队列:批量添加(队尾)+ queue.added 回执',
      batchAck.added === 3 && batchAck.dropped === 0 && batchAck.place === 'tail');
    check('队列:批量保持顺序且 pending', stQ.room.queue.items.map((it) => it.canonical.title).join(',') === 'A,B,C'
      && stQ.room.queue.items.every((it) => it.status === 'pending'));

    M.drain();
    M.send({ type: 'queue.play', queueId: ids[1], opId: 'p1' });
    const stPlay = await M.wait((m) => m.type === 'room.state' && m.room.currentQueueId === ids[1], 4000, 'play');
    check('播放:成员可直接点播(queue.play)', stPlay.room.currentQueueId === ids[1] && stPlay.room.playing === true);

    M.drain();
    M.send({ type: 'queue.add', opId: 'addD', canonical: { title: 'D' } });
    await M.wait((m) => m.type === 'queue.added' && m.opId === 'addD', 4000, 'addD ack');
    const stNext = await M.wait((m) => m.type === 'room.state' && m.room.queue.items.length === 4, 4000, 'addD state');
    check('队列:搜索点歌默认插到当前曲之后', stNext.room.queue.items.map((it) => it.canonical.title).join(',') === 'A,B,D,C');
    const dId = stNext.room.queue.items[2].queueId;

    M.drain();
    M.send({ type: 'queue.move', queueId: dId, where: 'top', opId: 'mv1' });
    const stTop = await M.wait((m) => m.type === 'room.state' && m.room.queue.items[0]?.canonical.title === 'D', 4000, 'move top');
    check('队列:置顶', stTop.room.queue.items.map((it) => it.canonical.title).join(',') === 'D,A,B,C');
    M.drain();
    M.send({ type: 'queue.move', queueId: dId, where: 'bottom', opId: 'mv2' });
    const stBottom = await M.wait((m) => m.type === 'room.state' && m.room.queue.items[3]?.canonical.title === 'D', 4000, 'move bottom');
    check('队列:置底', stBottom.room.queue.items.map((it) => it.canonical.title).join(',') === 'A,B,C,D');
    M.drain();
    M.send({ type: 'queue.move', queueId: dId, toIndex: 1, opId: 'mv3' });
    const stMove = await M.wait((m) => m.type === 'room.state' && m.room.queue.items[1]?.canonical.title === 'D', 4000, 'move index');
    check('队列:拖拽重排(toIndex)', stMove.room.queue.items.map((it) => it.canonical.title).join(',') === 'A,D,B,C');

    M.drain();
    M.send({ type: 'playback.toggle', opId: 'tg1' });
    const stPause = await M.wait((m) => m.type === 'room.state' && m.room.playing === false, 4000, 'pause');
    check('播放:成员可暂停', stPause.room.playing === false && stPause.room.currentQueueId === ids[1]);
    M.send({ type: 'playback.toggle', opId: 'tg2' });
    const stResume = await M.wait((m) => m.type === 'room.state' && m.room.playing === true, 4000, 'resume');
    check('播放:成员可继续播放', stResume.room.playing === true);
    M.drain();
    M.send({ type: 'playback.next', opId: 'nx1' });
    const stNextTrack = await M.wait((m) => m.type === 'room.state' && m.room.currentQueueId === ids[2], 4000, 'next');
    check('播放:下一首(成员可切歌)', stNextTrack.room.currentQueueId === ids[2] && stNextTrack.room.playing === true);
    M.drain();
    M.send({ type: 'playback.prev', opId: 'pv1' });
    const stPrev = await M.wait((m) => m.type === 'room.state' && m.room.currentQueueId === ids[1], 4000, 'prev');
    check('播放:上一首', stPrev.room.currentQueueId === ids[1]);

    M.drain();
    M.send({ type: 'queue.remove', queueId: ids[1], opId: 'rmc' });
    const stRmCur = await M.wait((m) => m.type === 'room.state' && !m.room.queue.items.some((it) => it.queueId === ids[1]), 4000, 'remove current');
    check('队列:允许删当前曲并自动接下一首', stRmCur.room.currentQueueId === ids[2] && stRmCur.room.playing === true,
      JSON.stringify({ cur: stRmCur.room.currentQueueId, playing: stRmCur.room.playing }));

    M.drain();
    M.send({ type: 'queue.clear', opId: 'clr' });
    const stClear = await M.wait((m) => m.type === 'room.state' && m.room.queue.items.length === 0, 4000, 'clear');
    check('队列:清空后无当前曲、停止播放', stClear.room.currentQueueId === null && stClear.room.playing === false);

    M.drain(); H.drain();
    M.send({ type: 'search.request', requestId: 'sq1', query: '晴天' });
    const srReq = await H.wait((m) => m.type === 'search.request', 4000, 'search relay');
    check('搜索:请求转给房主(带 from / requestId / query)',
      srReq.from === sM.you.id && srReq.requestId === 'sq1' && srReq.query === '晴天');
    M.send({ type: 'search.result', to: sM.you.id, requestId: 'sq1', items: [{ title: '越权' }] });
    const srForbidden = await M.wait((m) => m.type === 'error' && m.code === 'forbidden', 4000, 'search forbidden');
    check('搜索:非房主回传结果被拒', srForbidden.code === 'forbidden');
    H.send({ type: 'search.result', to: sM.you.id, requestId: 'sq1', items: [{ title: '晴天', artists: '周杰伦', source: 'netease', songId: '186016', duration: 269 }] });
    const srRes = await M.wait((m) => m.type === 'search.result', 4000, 'search result');
    check('搜索:房主回传结果并保留平台线索',
      srRes.requestId === 'sq1' && srRes.items?.[0]?.title === '晴天' && srRes.items[0].source === 'netease' && srRes.items[0].songId === '186016');

    M.drain(); H.drain();
    M.send({ type: 'playlist.request', requestId: 'pl1', url: 'https://music.163.com/playlist?id=1' });
    const plReq = await H.wait((m) => m.type === 'playlist.request', 4000, 'playlist relay');
    check('歌单:请求转给房主', plReq.from === sM.you.id && plReq.requestId === 'pl1' && plReq.url.includes('music.163.com'));
    H.send({ type: 'playlist.result', to: sM.you.id, requestId: 'pl1', name: '测试歌单', total: 2, truncated: false, error: '', items: [{ title: '歌1' }, { title: '歌2' }] });
    const plRes = await M.wait((m) => m.type === 'playlist.result', 4000, 'playlist result');
    check('歌单:房主回传歌单曲目', plRes.requestId === 'pl1' && plRes.name === '测试歌单' && plRes.items?.length === 2 && plRes.total === 2);

    M.drain(); H.drain();
    M.send({ type: 'playlist.catalog.request', requestId: 'cat1' });
    const catReq = await H.wait((m) => m.type === 'playlist.catalog.request', 4000, 'catalog relay');
    check('歌单目录:请求转给房主', catReq.from === sM.you.id && catReq.requestId === 'cat1');
    H.send({
      type: 'playlist.catalog.result', to: sM.you.id, requestId: 'cat1', truncated: false, error: '',
      sections: [
        { id: 'saved', title: 'REKG 我的歌单', source: '', items: [{ key: 'c1', name: '我的歌单', count: 2, source: 'netease' }] },
        { id: 'account-netease', title: '网易云账号歌单', source: 'netease', items: [{ key: 'c2', name: '收藏歌单', count: 1, owned: false }] },
      ],
    });
    const catRes = await M.wait((m) => m.type === 'playlist.catalog.result', 4000, 'catalog result');
    check('歌单目录:房主回传分组列表(保留 key/来源/收藏标记)',
      catRes.requestId === 'cat1' && catRes.sections?.length === 2 &&
      catRes.sections[0].items?.[0]?.key === 'c1' && catRes.sections[0].items?.[0]?.source === 'netease' &&
      catRes.sections[1].items?.[0]?.owned === false);
    M.drain();
    M.send({ type: 'playlist.catalog.result', to: sM.you.id, requestId: 'cat1', sections: [] });
    const catForbidden = await M.wait((m) => m.type === 'error' && m.code === 'forbidden', 4000, 'catalog forbidden');
    check('歌单目录:非房主回传被拒', catForbidden.code === 'forbidden');

    await sleep(1100);
    M.drain(); H.drain();
    M.send({ type: 'playlist.request', requestId: 'pl2', ref: 'c1' });
    const plReqRef = await H.wait((m) => m.type === 'playlist.request', 4000, 'playlist ref relay');
    check('歌单:按目录 ref 请求转给房主', plReqRef.from === sM.you.id && plReqRef.requestId === 'pl2' && plReqRef.ref === 'c1' && !plReqRef.url);
    H.send({ type: 'playlist.result', to: sM.you.id, requestId: 'pl2', name: '我的歌单', total: 2, truncated: false, error: '', items: [{ title: '歌A' }, { title: '歌B' }] });
    const plResRef = await M.wait((m) => m.type === 'playlist.result', 4000, 'playlist ref result');
    check('歌单:按目录 ref 回传曲目', plResRef.requestId === 'pl2' && plResRef.name === '我的歌单' && plResRef.items?.length === 2);

    M.drain();
    M.send({ type: 'queue.add', opId: 'cap1', place: 'tail', items: [{ title: 'x1' }, { title: 'x2' }, { title: 'x3' }, { title: 'x4' }, { title: 'x5' }, { title: 'x6' }] });
    const capAck = await M.wait((m) => m.type === 'queue.added' && m.opId === 'cap1', 4000, 'cap ack');
    check('队列:批量超过上限时截断并回报 dropped', capAck.added === 5 && capAck.dropped === 1, JSON.stringify(capAck));
    M.send({ type: 'queue.add', opId: 'cap2', canonical: { title: 'overflow' } });
    const capRej = await M.wait((m) => m.type === 'queue.reject' && m.opId === 'cap2', 4000, 'cap reject');
    check('队列:满后新添加被拒(queue_full)', capRej.reason === 'queue_full');
  } catch (e) {
    check('队列操作测试:执行异常', false, e.message);
  } finally {
    H.close();
    M.close();
    await sleep(100);
    await svc.stop();
  }
}

async function testLimits() {
  const port = 3197;
  const svc = createPartyService({ port, host: '127.0.0.1', maxMembers: 2, maxQueue: 2, queueCooldownMs: 0 });
  try {
    await svc.start();
  } catch (e) {
    check('限额测试:服务启动', false, e.message);
    return;
  }
  const clients = [];
  try {
    const C = makeClient(`ws://127.0.0.1:${port}/ws`);
    const D = makeClient(`ws://127.0.0.1:${port}/ws`);
    const E = makeClient(`ws://127.0.0.1:${port}/ws`);
    clients.push(C, D, E);
    await Promise.all([C.open(), D.open(), E.open()]);
    C.send({ type: 'room.create', name: '房主' });
    const sc = await C.wait((m) => m.type === 'room.state', 4000, 'create');
    const code = sc.room.code;
    D.send({ type: 'room.join', code, name: '二号' });
    await D.wait((m) => m.type === 'room.state', 4000, 'join');
    E.send({ type: 'room.join', code, name: '三号' });
    const full = await E.wait((m) => m.type === 'error', 4000, 'room full');
    check('人数上限:超过 2 人被拒(room_full)', full.code === 'room_full');
    const F = makeClient(`ws://127.0.0.1:${port}/ws`);
    clients.push(F);
    await F.open();
    F.send({ type: 'room.attach', code, token: sc.you.mirrorToken });
    const sf = await F.wait((m) => m.type === 'room.state' && m.you, 4000, 'mirror attach full');
    check('房间页:满员房间仍可挂房主镜像(不占名额)',
      sf.you?.mirror === true && sf.you?.id === sc.you.id && sf.room.members.length === 2);

    C.send({ type: 'queue.add', opId: 'q1', canonical: { title: '1' } });
    await C.wait((m) => m.type === 'room.state' && m.room.queue.items.length === 1, 4000, 'add1');
    C.send({ type: 'queue.add', opId: 'q2', canonical: { title: '2' } });
    await C.wait((m) => m.type === 'room.state' && m.room.queue.items.length === 2, 4000, 'add2');
    C.send({ type: 'queue.add', opId: 'q3', canonical: { title: '3' } });
    const qFull = await C.wait((m) => m.type === 'queue.reject', 4000, 'queue full');
    check('队列上限:超过上限被拒(queue_full)', qFull.reason === 'queue_full' && qFull.opId === 'q3');
  } catch (e) {
    check('限额测试:执行异常', false, e.message);
  } finally {
    for (const c of clients) c.close();
    await sleep(100);
    await svc.stop();
  }
}

async function testM3Features() {
  const port = 3194;
  const svc = createPartyService({
    port,
    host: '127.0.0.1',
    queueCooldownMs: 0,
    iceServers: [
      { urls: 'turn:turn.example.test:3478', username: 'u', credential: 'p' },
      { urls: ['stun:stun.example.test:3478'] },
    ],
  });
  try {
    await svc.start();
  } catch (e) {
    check('M3 测试:服务启动', false, e.message);
    return;
  }
  const H = makeClient(`ws://127.0.0.1:${port}/ws`);
  const M = makeClient(`ws://127.0.0.1:${port}/ws`);
  try {
    await Promise.all([H.open(), M.open()]);
    H.send({ type: 'room.create', name: '房主' });
    const sH = await H.wait((m) => m.type === 'room.state' && m.you, 4000, 'create');
    check('M4:room.state 带 iceServers(TURN 凭据 + STUN;字符串 urls 归一为数组)',
      Array.isArray(sH.room.iceServers) && sH.room.iceServers.length === 2
      && Array.isArray(sH.room.iceServers[0].urls) && sH.room.iceServers[0].urls[0] === 'turn:turn.example.test:3478'
      && sH.room.iceServers[0].username === 'u');
    const iceHttp = await (await fetch(`http://127.0.0.1:${port}/api/party/ice`)).json();
    check('M4:/api/party/ice 返回同样配置', iceHttp.ok === true && iceHttp.iceServers?.length === 2);
    const code = sH.room.code;
    M.send({ type: 'room.join', code, name: '成员' });
    const sM = await M.wait((m) => m.type === 'room.state' && m.you, 4000, 'join');
    M.drain();
    M.send({ type: 'queue.add', opId: 'm3a', place: 'tail', items: [{ title: '第一首' }, { title: '第二首' }] });
    const added = await M.wait((m) => m.type === 'queue.added' && m.opId === 'm3a', 4000, 'add');
    const stQ = await M.wait((m) => m.type === 'room.state' && m.room.queue.items.length === 2, 4000, 'states');
    const ids = stQ.room.queue.items.map((it) => it.queueId);
    check('M3:批量添加两首', added.added === 2);
    H.send({ type: 'queue.resolve', items: ids.map((id) => ({ queueId: id, status: 'ready', source: 'netease', songId: '1' })) });
    await M.wait((m) => m.type === 'room.state' && m.room.queue.items.every((it) => it.status === 'ready'), 4000, 'resolved');
    M.send({ type: 'queue.play', queueId: ids[0], opId: 'play1' });
    await M.wait((m) => m.type === 'room.state' && m.room.currentQueueId === ids[0] && m.room.playing, 4000, 'play');
    H.send({ type: 'playback.update', playback: { title: '第一首', duration: 200, position: 10, playing: true, source: 'netease' } });
    const pb1 = await M.wait((m) => m.type === 'playback.update', 4000, 'playback update');
    check('M3:房主 playback.update 带时长 / 位置', pb1.playback?.duration === 200 && pb1.playback?.position === 10);
    M.drain();
    H.drain();
    M.send({ type: 'playback.seek', position: 42 });
    const seekH = await H.wait((m) => m.type === 'playback.seek', 4000, 'seek relay host');
    const seekM = await M.wait((m) => m.type === 'playback.seek', 4000, 'seek relay member');
    check('M3:全员可 seek 并广播(带 by)', seekH.position === 42 && seekH.by === sM.you.id && seekM.position === 42);
    const pbAfterSeek = await M.wait((m) => m.type === 'playback.update' && m.playback?.position === 42, 4000, 'playback after seek');
    check('M3:seek 后服务端播放位置同步为 42', pbAfterSeek.playback.position === 42);
    M.drain();
    H.drain();
    H.send({ type: 'lyrics.update', queueId: ids[0], static: false, lines: [{ time: 0, text: '第一句', trans: 'first' }, { time: 5, text: '第二句' }] });
    const lyM = await M.wait((m) => m.type === 'lyrics.update', 4000, 'lyrics to member');
    check('M3:房主广播歌词(保留译文)', lyM.queueId === ids[0] && lyM.lines?.length === 2 && lyM.lines[0].trans === 'first');
    M.send({ type: 'lyrics.update', queueId: ids[0], lines: [{ time: 0, text: '越权' }] });
    const lyForbidden = await M.wait((m) => m.type === 'error' && m.code === 'forbidden', 4000, 'lyrics forbidden');
    check('M3:非房主 lyrics.update 被拒', lyForbidden.code === 'forbidden');
    const N = makeClient(`ws://127.0.0.1:${port}/ws`);
    await N.open();
    N.send({ type: 'room.join', code, name: '晚到' });
    await N.wait((m) => m.type === 'room.state' && m.you, 4000, 'late state');
    const lyN = await N.wait((m) => m.type === 'lyrics.update', 4000, 'late lyrics');
    check('M3:晚加入者拿到当前歌词', lyN.queueId === ids[0] && lyN.lines?.length === 2);
    N.close();
  } catch (e) {
    check('M3 测试:执行异常', false, e.message);
  } finally {
    H.close();
    M.close();
    await sleep(100);
    await svc.stop();
  }
}

async function testQueueFinishAndTop() {
  const port = 3193;
  const svc = createPartyService({ port, host: '127.0.0.1', maxQueue: 10, queueCooldownMs: 0 });
  try {
    await svc.start();
  } catch (e) {
    check('播完剔除/置顶测试:服务启动', false, e.message);
    return;
  }
  const H = makeClient(`ws://127.0.0.1:${port}/ws`);
  const M = makeClient(`ws://127.0.0.1:${port}/ws`);
  const orderOf = (m) => m.room.queue.items.map((it) => it.canonical.title).join(',');
  try {
    await Promise.all([H.open(), M.open()]);
    H.send({ type: 'room.create', name: '房主' });
    const sH = await H.wait((m) => m.type === 'room.state' && m.you, 4000, 'finish create');
    const code = sH.room.code;
    M.send({ type: 'room.join', code, name: '听众' });
    await M.wait((m) => m.type === 'room.state' && m.you, 4000, 'finish join');
    await H.wait((m) => m.type === 'room.state' && m.room.members.length === 2, 4000, 'finish join host');

    M.drain();
    M.send({ type: 'queue.add', opId: 'fin-add1', place: 'tail', items: [{ title: 'A' }, { title: 'B' }, { title: 'C' }, { title: 'D' }] });
    await M.wait((m) => m.type === 'queue.added' && m.opId === 'fin-add1', 4000, 'finish add ack');
    const sAdd = await M.wait((m) => m.type === 'room.state' && m.room.queue.items.length === 4, 4000, 'finish add state');
    const ids = sAdd.room.queue.items.map((it) => it.queueId);

    M.drain();
    M.send({ type: 'queue.play', queueId: ids[0], opId: 'fin-play1' });
    await M.wait((m) => m.type === 'room.state' && m.room.currentQueueId === ids[0], 4000, 'finish play A');
    M.drain();
    M.send({ type: 'queue.move', queueId: ids[3], where: 'top', opId: 'fin-top1' });
    const sTop = await M.wait((m) => m.type === 'room.state' && orderOf(m) === 'A,D,B,C', 4000, 'finish top below current');
    check('队列:当前曲在队首时置顶 → 放到当前曲正下方(不插到正在播放的上面)',
      orderOf(sTop) === 'A,D,B,C' && sTop.room.currentQueueId === ids[0]);

    M.drain();
    M.send({ type: 'queue.play', queueId: ids[2], opId: 'fin-play2' });
    await M.wait((m) => m.type === 'room.state' && m.room.currentQueueId === ids[2], 4000, 'finish play C');
    M.drain();
    M.send({ type: 'queue.move', queueId: ids[1], where: 'top', opId: 'fin-top2' });
    const sTop2 = await M.wait((m) => m.type === 'room.state' && orderOf(m) === 'B,A,D,C', 4000, 'finish top current not first');
    check('队列:当前曲不在队首时置顶 → 仍放到队首',
      orderOf(sTop2) === 'B,A,D,C' && sTop2.room.currentQueueId === ids[2]);

    M.drain();
    M.send({ type: 'queue.clear', opId: 'fin-clear' });
    await M.wait((m) => m.type === 'room.state' && m.room.queue.items.length === 0, 4000, 'finish clear');
    M.drain();
    M.send({ type: 'queue.add', opId: 'fin-add2', place: 'tail', items: [{ title: 'A' }, { title: 'B' }, { title: 'C' }] });
    await M.wait((m) => m.type === 'queue.added' && m.opId === 'fin-add2', 4000, 'finish add2 ack');
    const sAdd2 = await M.wait((m) => m.type === 'room.state' && m.room.queue.items.length === 3, 4000, 'finish add2 state');
    const ids2 = sAdd2.room.queue.items.map((it) => it.queueId);
    M.drain();
    M.send({ type: 'queue.play', queueId: ids2[0], opId: 'fin-play3' });
    await M.wait((m) => m.type === 'room.state' && m.room.currentQueueId === ids2[0], 4000, 'finish play A2');
    H.drain();
    H.send({ type: 'playback.finished', queueId: ids2[0] });
    const sF1 = await H.wait((m) => m.type === 'room.state' && m.room.queue.items.length === 2 && m.room.currentQueueId === ids2[1], 4000, 'finish A removed');
    check('播完剔除:自然播完的当前曲从队列移除,当前接到下一首',
      orderOf(sF1) === 'B,C' && sF1.room.playing === true);
    H.drain();
    H.send({ type: 'playback.finished', queueId: ids2[1] });
    const sF2 = await H.wait((m) => m.type === 'room.state' && m.room.queue.items.length === 1 && m.room.currentQueueId === ids2[2], 4000, 'finish B removed');
    check('播完剔除:下一首播完同样移除并接位', orderOf(sF2) === 'C');
    H.drain();
    H.send({ type: 'playback.finished', queueId: ids2[2] });
    const sF3 = await H.wait((m) => m.type === 'room.state' && m.room.queue.items.length === 0 && m.room.currentQueueId === null, 4000, 'finish C removed');
    check('播完剔除:最后一首播完后队列清空并停止(不绕回开头)',
      sF3.room.playing === false && sF3.room.playback === null);

    M.drain();
    M.send({ type: 'queue.add', opId: 'fin-addX', place: 'tail', items: [{ title: 'X' }] });
    const sAddX = await M.wait((m) => m.type === 'room.state' && m.room.queue.items.length === 1, 4000, 'finish add X');
    const xId = sAddX.room.queue.items[0].queueId;
    M.drain();
    M.send({ type: 'queue.play', queueId: xId, opId: 'fin-playX' });
    await M.wait((m) => m.type === 'room.state' && m.room.currentQueueId === xId, 4000, 'finish play X');
    M.drain();
    M.send({ type: 'playback.finished', queueId: xId });
    const forbidden = await M.wait((m) => m.type === 'error' && m.code === 'forbidden', 4000, 'finish non-host');
    check('播完剔除:非房主上报 playback.finished 被拒(forbidden)', forbidden.code === 'forbidden');
  } catch (e) {
    check('播完剔除/置顶测试:执行异常', false, e.message);
  } finally {
    H.close();
    M.close();
    await sleep(100);
    try { await svc.stop(); } catch { /* ignore */ }
  }
}

async function testRetryErrorAndBatch() {
  const port = 3192;
  const svc = createPartyService({ port, host: '127.0.0.1', maxQueue: 100, queueCooldownMs: 0 });
  try {
    await svc.start();
  } catch (e) {
    check('重试/播放错误/分批测试:服务启动', false, e.message);
    return;
  }
  const H = makeClient(`ws://127.0.0.1:${port}/ws`);
  const M = makeClient(`ws://127.0.0.1:${port}/ws`);
  const orderOf = (m) => m.room.queue.items.map((it) => it.canonical.title).join(',');
  try {
    await Promise.all([H.open(), M.open()]);
    H.send({ type: 'room.create', name: '房主' });
    const sH = await H.wait((m) => m.type === 'room.state' && m.you, 4000, 'rb create');
    const code = sH.room.code;
    M.send({ type: 'room.join', code, name: '听众' });
    const sM = await M.wait((m) => m.type === 'room.state' && m.you, 4000, 'rb join');
    await H.wait((m) => m.type === 'room.state' && m.room.members.length === 2, 4000, 'rb join host');

    M.drain();
    M.send({ type: 'queue.add', opId: 'rb-add', place: 'tail', items: [{ title: 'A' }, { title: 'B' }, { title: 'C' }] });
    await M.wait((m) => m.type === 'queue.added' && m.opId === 'rb-add', 4000, 'rb add ack');
    const sAdd = await M.wait((m) => m.type === 'room.state' && m.room.queue.items.length === 3, 4000, 'rb add state');
    const ids = sAdd.room.queue.items.map((it) => it.queueId);

    // 房主把 A 解析失败 → queue.retry
    H.drain();
    H.send({ type: 'queue.resolve', items: [{ queueId: ids[0], status: 'failed', reason: '测试失败' }] });
    await H.wait((m) => m.type === 'room.state' && m.room.queue.items[0].status === 'failed', 4000, 'rb A failed');
    M.drain();
    M.send({ type: 'queue.retry', queueId: ids[0], opId: 'rb-retry-m' });
    const forbRetry = await M.wait((m) => m.type === 'queue.reject' && m.reason === 'forbidden', 4000, 'rb retry non-host');
    check('重试:非房主 queue.retry 被拒(forbidden)', forbRetry.reason === 'forbidden');
    H.drain();
    H.send({ type: 'queue.retry', queueId: ids[0], opId: 'rb-retry-h' });
    const sRetry = await H.wait((m) => m.type === 'room.state' && m.room.queue.items[0].status === 'pending', 4000, 'rb retry pending');
    check('重试:房主 queue.retry 把 failed 重置为 pending', sRetry.room.queue.items[0].status === 'pending' && !sRetry.room.queue.items[0].reason);
    H.drain();
    H.send({ type: 'queue.retry', queueId: ids[1], opId: 'rb-retry-noop' });
    const noopRetry = await H.wait((m) => m.type === 'queue.reject' && m.reason === 'noop', 4000, 'rb retry noop');
    check('重试:非 failed 曲目 queue.retry 返回 noop', noopRetry.reason === 'noop');

    // playback.error:当前曲 B 播放出错 → 标记 failed 并接下一首 C
    M.drain();
    M.send({ type: 'queue.play', queueId: ids[1], opId: 'rb-play-b' });
    await M.wait((m) => m.type === 'room.state' && m.room.currentQueueId === ids[1], 4000, 'rb play B');
    H.drain();
    H.send({ type: 'queue.resolve', items: [{ queueId: ids[1], status: 'ready', source: 'kugou', songId: 'hB' }, { queueId: ids[2], status: 'ready', source: 'kugou', songId: 'hC' }] });
    await H.wait((m) => m.type === 'room.state' && m.room.queue.items[1].status === 'ready', 4000, 'rb B ready');
    H.drain();
    H.send({ type: 'playback.error', queueId: ids[1], reason: '测试播放错误' });
    const sErr = await H.wait((m) => m.type === 'room.state' && m.room.queue.items[1].status === 'failed', 4000, 'rb playback.error');
    check('播放错误:当前曲标记 failed 并顺序接下一首(不绕回)',
      sErr.room.queue.items[1].status === 'failed' && sErr.room.currentQueueId === ids[2] && sErr.room.playback === null);
    M.drain();
    M.send({ type: 'playback.error', queueId: ids[2] });
    const forbErr = await M.wait((m) => m.type === 'error' && m.code === 'forbidden', 4000, 'rb error non-host');
    check('播放错误:非房主 playback.error 被拒(forbidden)', forbErr.code === 'forbidden');

    // queue.resolve 回写封面
    H.drain();
    H.send({ type: 'queue.resolve', items: [{ queueId: ids[2], status: 'ready', source: 'kugou', songId: 'hC', cover: 'https://example.com/c.jpg' }] });
    const sCover = await H.wait((m) => m.type === 'room.state' && m.room.queue.items[2].canonical.cover === 'https://example.com/c.jpg', 4000, 'rb cover');
    check('封面:queue.resolve 携带 cover 回写队列项 canonical.cover', sCover.room.queue.items[2].canonical.cover === 'https://example.com/c.jpg');

    // 歌单全量分批回传:seq 递增 / last 标记 / 单批 250 上限
    M.drain();
    M.send({ type: 'playlist.request', requestId: 'rb-pl', url: 'https://example.com/playlist' });
    const plReq = await H.wait((m) => m.type === 'playlist.request' && m.requestId === 'rb-pl', 4000, 'rb playlist request');
    check('歌单:请求转给房主', plReq.from === sM.you.id);
    const mk = (n, start) => Array.from({ length: n }, (_, i) => ({ title: `T${start + i}` }));
    H.send({ type: 'playlist.result', to: sM.you.id, requestId: 'rb-pl', name: '大歌单', total: 304, truncated: false, error: '', seq: 0, last: false, items: mk(2, 0) });
    H.send({ type: 'playlist.result', to: sM.you.id, requestId: 'rb-pl', name: '大歌单', total: 304, truncated: false, error: '', seq: 1, last: false, items: mk(2, 2) });
    H.send({ type: 'playlist.result', to: sM.you.id, requestId: 'rb-pl', name: '大歌单', total: 304, truncated: false, error: '', seq: 2, last: true, items: mk(300, 4) });
    const b0 = await M.wait((m) => m.type === 'playlist.result' && m.seq === 0, 4000, 'rb batch0');
    const b1 = await M.wait((m) => m.type === 'playlist.result' && m.seq === 1, 4000, 'rb batch1');
    const b2 = await M.wait((m) => m.type === 'playlist.result' && m.seq === 2, 4000, 'rb batch2');
    check('歌单分批:seq/last 正确透传', b0.last === false && b1.last === false && b2.last === true);
    check('歌单分批:末批单批上限 250(300 → 250)', b2.items.length === 250);
    check('歌单分批:各批曲目累积完整', b0.items.length + b1.items.length + b2.items.length === 254);
  } catch (e) {
    check('重试/播放错误/分批测试:执行异常', false, e.message);
  } finally {
    H.close();
    M.close();
    await sleep(100);
    try { await svc.stop(); } catch { /* ignore */ }
  }
}

async function testStandalone() {
  const port = 3198;
  const entry = path.join(__dirname, '..', 'party', 'server.js');
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, PARTY_PORT: String(port), PARTY_HOST: '127.0.0.1' },
    stdio: 'ignore', // 沙箱/管道受限环境下也能启动;就绪用 health 轮询判断
  });
  let ok = false;
  for (let i = 0; i < 50 && !ok; i += 1) {
    await sleep(100);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/party/health`);
      if (r.ok) {
        const j = await r.json();
        ok = j.ok === true && j.service === 'rekg-party';
      }
    } catch { /* 还没起来 */ }
  }
  check('独立入口:node party/server.js 可单独启动', ok);
  try { child.kill(); } catch { /* ignore */ }
  await sleep(500);
  let closed = false;
  try { await fetch(`http://127.0.0.1:${port}/`); } catch { closed = true; }
  check('独立入口:进程结束后端口释放', closed);
}

(async () => {
  await testProtocol();
  await testQueueOps();
  await testQueueFinishAndTop();
  await testRetryErrorAndBatch();
  await testLimits();
  await testM3Features();
  await testStandalone();
  console.log(`\n========== ${total - failed}/${total} 通过 ==========`);
  process.exit(failed ? 1 : 0);
})();

/**
 * REKG 内部端点(2027-01-02 新增,本文件随 QQMusicApi 一并按 GPL-3.0 授权)。
 *
 * POST /internal/sign  body/query: { payload: string }  →  { result: 0, sign: string }
 *
 * 用途:REKG 主服务换取 musics.fcg 的专用签名。此前主服务(single process)直接
 * require('tools/qq-api/util/sign.js'),会让 MIT 主程序与 GPL-3.0 代码同进程
 * 「结合」;改为跨 HTTP 调用后主程序不再加载 QQMusicApi 源码。
 *
 * 安全:只接受回环地址(127.0.0.1 / ::1),即使 HOST=0.0.0.0 暴露也不给远端用;
 * 不访问上游、不读写 cookie、不落盘。payload 上限 64KB(正常请求约几百字节)。
 */
const getSign = require('../util/sign');

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

module.exports = {
  '/sign': ({ req, res }) => {
    if (req.method !== 'POST') {
      return res.status(405).json({ result: 405, errMsg: '仅支持 POST' });
    }
    const addr = (req.socket && req.socket.remoteAddress) || '';
    if (!LOOPBACK.has(addr)) {
      return res.status(403).json({ result: 403, errMsg: '仅本机可调用' });
    }
    const payload = req.query && req.query.payload;
    if (typeof payload !== 'string' || !payload || payload.length > 65536) {
      return res.status(400).json({ result: 400, errMsg: 'payload 无效' });
    }
    let sign;
    try {
      sign = getSign(payload);
    } catch {
      return res.status(500).json({ result: 500, errMsg: '签名失败' });
    }
    res.set('Cache-Control', 'no-store');
    return res.json({ result: 0, sign: String(sign || '') });
  },
};

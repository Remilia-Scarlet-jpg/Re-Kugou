const axios = require('axios');
const StringHelper = require('./StringHelper');
const xml2js = require('xml2js').parseString;

function handleXml(data) {
  return new Promise((resolve, reject) => {
    const handleObj = (obj) => {
      Object.keys(obj).forEach((k) => {
        const v = obj[k];
        if ((typeof v).toLowerCase() === 'object' && v instanceof Array && v.length === 1) {
          obj[k] = v[0];
        }
        if ((typeof obj[k]).toLowerCase() === 'object') {
          handleObj(obj[k]);
        }
      })
    };

    xml2js(data, (err, result) => {
      handleObj(result);
      resolve(result);
    })
  })
}

module.exports = (req, res, {globalCookie} = {}) => {
  const userCookie = globalCookie ? globalCookie.userCookie() : {};
  return async (obj, opts = {}) => {
    try {
      if (typeof obj === 'string') {
        obj = {
          url: obj,
          data: {},
        }
      }
      obj.method = obj.method || 'get';

      const {url, data} = obj;

      if (obj.method === 'get') {
        obj.url = StringHelper.changeUrlQuery(data, url);
        delete obj.data;
      }

      const cookieObj = (Number(req.query.ownCookie) ? req.cookies : userCookie) || {};
      obj.headers = obj.headers || {};
      obj.xsrfCookieName = 'XSRF-TOKEN';
      obj.withCredentials = true;
      obj.headers.Cookie = Object.keys(cookieObj).map((k) => `${k}=${encodeURI(cookieObj[k])}`).join('; ');

      const response = await axios(obj);

      if (opts.dataType === 'xml') {
        return handleXml(response.data.replace(/(<!--)|(-->)/g, ''));
      }

      if (opts.dataType === 'raw') {
        return response.data;
      }

      if (typeof response.data === 'string') {
        response.data = response.data.replace(/callback\(|MusicJsonCallback\(|jsonCallback\(|\)$/g, '');
        return JSON.parse(response.data);
      }

      return response.data;
    } catch (err) {
      // ⚠️ REKG 修复(2026-12-07):原实现在这里 res.send 之后没有 return 值也没有 throw,
      // 调用方拿到 undefined 再解构 result.data → TypeError → Express 4 不接 async rejection
      // → unhandledRejection → 整个 :3004 进程退出。
      // 现在改为抛出,由 app.js 的路由包装器统一回 500,调用方永远拿不到 undefined。
      const e = new Error(err?.message || '上游请求失败');
      e.isUpstreamError = true;
      throw e;
    }
  }
};
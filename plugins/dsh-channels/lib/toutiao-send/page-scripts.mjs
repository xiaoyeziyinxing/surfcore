/**
 * lib/toutiao-send/page-scripts.mjs —— 发微头条的页面脚本构造器（纯字符串）
 * 写接口必须站在 mp.toutiao.com / www.toutiao.com 页面上下文里发，
 * 外部签名 POST 会 403。发布端点按调研推断为
 *   POST https://mp.toutiao.com/mp/agw/article/publish_weitoutiao/
 * 真机抓包钉死后替换 ENDPOINT 即可。
 * dry 模式只构造请求体、绝不发 POST。
 * 本文件不用 && / || / ??（本包编码约定）。
 */

export const PUBLISH_ENDPOINT = 'https://mp.toutiao.com/mp/agw/article/publish_weitoutiao/'

/** 从文章链接/groupId/itemId 里解析 group_id（头条两个字段通常同值）。 */
export function parseGroupId(input) {
  const raw = String(input == null ? '' : input).trim()
  if (/^\d{6,30}$/.test(raw)) return raw
  let m = /[?&](?:group_id|item_id)=(\d{6,30})/.exec(raw)
  if (m) return m[1]
  m = /\/article\/(\d{6,30})/.exec(raw)
  if (m) return m[1]
  m = /\/group\/(\d{6,30})/.exec(raw)
  if (m) return m[1]
  return ''
}

/** 注入到 mp.toutiao.com 页面里执行的脚本。env: { text, images:[], endpoint, dry } */
export function buildPublishJs(env) {
  const e = env ? env : {}
  const inject = {
    TEXT: String(e.text ? e.text : ''),
    IMAGES: Array.isArray(e.images) ? e.images : [],
    ENDPOINT: String(e.endpoint ? e.endpoint : PUBLISH_ENDPOINT),
    DRY: e.dry === true,
  }
  return `(async function(){
  var TEXT = ${JSON.stringify(inject.TEXT)};
  var IMAGES = ${JSON.stringify(inject.IMAGES)};
  var ENDPOINT = ${JSON.stringify(inject.ENDPOINT)};
  var DRY = ${inject.DRY ? 'true' : 'false'};
  function em(e){ if (e) { if (e.message) return String(e.message); } return String(e); }
  var body = {
    title: '',
    content: TEXT,
    article_type: 0,
    image_list: JSON.stringify(IMAGES),
    source: 'weitoutiao',
    group_id: ''
  };
  var o = { ok: false, http: 0, dry: false, endpoint: ENDPOINT, text: TEXT, images: IMAGES };
  if (DRY) {
    o.ok = true;
    o.dry = true;
    o.would_post = { url: ENDPOINT, method: 'POST', content_type: 'application/json', body: body };
    return JSON.stringify(o);
  }
  // 真发：页面上下文 fetch，cookie 自动带上（含 httpOnly sessionid）。
  try {
    var r = await fetch(ENDPOINT, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'Referer': 'https://mp.toutiao.com/profile_v4/weitoutiao/publish'
      },
      body: JSON.stringify(body)
    });
    var txt = await r.text();
    o.http = r.status;
    o.head = txt.slice(0, 300);
    try {
      var j = JSON.parse(txt);
      o.code = j.code === undefined ? null : j.code;
      o.message = j.message === undefined ? null : j.message;
      // 真机抓包后按实际字段钉死（常见 data.group_id / data.item_id / data.id）
      var d = j.data ? j.data : {};
      o.id = d.group_id ? String(d.group_id) : (d.item_id ? String(d.item_id) : (d.id ? String(d.id) : ''));
    } catch (e2) { o.parse_error = em(e2); }
    o.ok = (r.status === 200);
  } catch (e3) { o.error = em(e3); }
  return JSON.stringify(o);
})()`
}

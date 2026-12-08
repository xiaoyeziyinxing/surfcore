/**
 * lib/toutiao-comments/page-scripts.mjs —— 注入头条页面上下文执行的两段脚本（纯字符串构造器）
 * 接口要点（2026-12-06 调研实测）：
 *   · 评论列表 GET www.toutiao.com/article/v4/tab_comments/
 *     ?aid=24&app_name=toutiao_web&count=20&group_id=<id>&item_id=<id>&offset=<n>
 *     未登录可读；登录态更稳。站在 toutiao.com 页面上 fetch 即可。
 *   · 评论发表端点先用推断的一族 /api/comment/post/（mp.toutiao.com 下），
 *     登录态下先 dry 试探；真机抓包钉死后改 POST_ENDPOINT。
 *   · 头条评论对象字段（tab_comments v4 实测结构）：comment:{ id, text, user_id,
 *     user_name, create_time, digg_count, reply_list:[...] }。
 * 本文件不用 && / || / ??（本包编码约定）。
 */

export const POST_ENDPOINT = 'https://mp.toutiao.com/api/comment/post/'

/** tab_comments 一页评论的解析函数源码（页面侧与 Node 冒烟共用同一段逻辑）。 */
export const PARSE_FN_SRC = `
function parseTabComments(data) {
  var out = { total: 0, items: [], replies: [] };
  if (!data) return out;
  var d = data.data ? data.data : data;
  if (!d) return out;
  var list = [];
  if (Array.isArray(d)) {
    // 实测形状（2026-12-06）：顶层 { data: [ {comment:...}, ... ], total }
    list = d;
    var tt = Number(data.total);
    if (isFinite(tt)) { if (tt > 0) out.total = tt; else out.total = list.length; }
    else out.total = list.length;
  } else {
    // 兼容旧文档形状：{ data: { total, data: [...] } } / { data: { comments: [...] } }
    out.total = Number(d.total) > 0 ? Number(d.total) : 0;
    if (Array.isArray(d.data)) list = d.data;
    else if (Array.isArray(d.comments)) list = d.comments;
  }
  function sv(v){ if (v === undefined) return ''; if (v === null) return ''; return String(v); }
  function nv(v){ var n = Number(v); if (isFinite(n)) return n; return 0; }
  for (var i = 0; i < list.length; i++) {
    var c = list[i];
    if (!c) continue;
    var cm = c.comment ? c.comment : c;
    var u = cm.user ? cm.user : {};
    var item = {
      cid: sv(cm.id),
      nick: sv(u.name ? u.name : (u.user_name ? u.user_name : cm.user_name)),
      uid: sv(u.id ? u.id : (u.user_id ? u.user_id : cm.user_id)),
      mine: null,
      text: sv(cm.text).replace(/\\s+/g, ' ').slice(0, 200),
      time: nv(cm.create_time),
      digg: nv(cm.digg_count),
      reply_count: nv(cm.reply_count),
      is_reply: false,
    };
    if (item.cid) out.items.push(item);
    var rl = cm.reply_list ? cm.reply_list : (c.reply_list ? c.reply_list : []);
    if (Array.isArray(rl)) {
      for (var k = 0; k < rl.length; k++) {
        var rc = rl[k];
        if (!rc) continue;
        var rcm = rc.comment ? rc.comment : rc;
        var ru = rcm.user ? rcm.user : {};
        var rp = {
          cid: sv(rcm.id),
          nick: sv(ru.name ? ru.name : (ru.user_name ? ru.user_name : rcm.user_name)),
          uid: sv(ru.id ? ru.id : (ru.user_id ? ru.user_id : rcm.user_id)),
          mine: null,
          text: sv(rcm.text).replace(/\\s+/g, ' ').slice(0, 200),
          time: nv(rcm.create_time),
          digg: nv(rcm.digg_count),
          root_cid: item.cid,
          reply_id: sv(rcm.reply_id ? rcm.reply_id : item.cid),
          reply_to_reply_id: sv(rcm.reply_to_reply_id ? rcm.reply_to_reply_id : (rcm.reply_to_id ? rcm.reply_to_id : '')),
          is_reply: true,
        };
        if (rp.cid) {
          rp.parent_cid = rp.root_cid;
        if (rp.reply_to_reply_id) {
          if (rp.reply_to_reply_id !== '0') {
            if (rp.reply_to_reply_id !== rp.root_cid) rp.parent_cid = rp.reply_to_reply_id;
          }
        }
          out.replies.push(rp);
        }
      }
    }
  }
  return out;
}
`

/** 读评论的页面脚本。env: { groupId, offset, count, withReplies } */
export function buildListJs(env) {
  const e = env ? env : {}
  const inject = {
    GROUP: String(e.groupId ? e.groupId : ''),
    OFFSET: Number(e.offset) > 0 ? Number(e.offset) : 0,
    COUNT: Number(e.count) > 0 ? Number(e.count) : 20,
  }
  return `(async function(){
  var GROUP = ${JSON.stringify(inject.GROUP)};
  var OFFSET = ${inject.OFFSET};
  var COUNT = ${inject.COUNT};
  function em(e){ if (e) { if (e.message) return String(e.message); } return String(e); }
  function sv(v){ if (v === undefined) return ''; if (v === null) return ''; return String(v); }
  ${PARSE_FN_SRC}
  var res = { ok: false, group_id: GROUP, total: 0, n: 0, items: [], replies: [], my: { nick: '', uid: '' } };
  var url = '/article/v4/tab_comments/?aid=24&app_name=toutiao_web&count=' + COUNT + '&group_id=' + GROUP + '&item_id=' + GROUP + '&offset=' + OFFSET + '&tab_index=0&callback=';
  try {
    var r = await fetch(url, { credentials: 'include', headers: { 'Referer': 'https://www.toutiao.com/' } });
    var txt = await r.text();
    res.http = r.status;
    res.head = txt.slice(0, 200);
    // 接口支持 JSONP 形参，直接返回纯 JSON；保险起见把 JSONP 壳剥掉再 parse
    var body = txt.trim();
    if (body.indexOf('(') === 0) {
      body = body.slice(1, body.lastIndexOf(')'));
    }
    // 大整数 id 防精度丢失：19 位 id 超出 JS 安全整数，先原地加引号再 parse
    // （否则 String(Number) 会把末几位抹成 0，回评时拿错目标）
    body = body.replace(/"(id|user_id|reply_id|reply_to_reply_id|group_id|item_id|comment_id)"(\\s*:\\s*)(\\d{15,})/g, '"$1"$2"$3"');
    var j = JSON.parse(body);
    var p = parseTabComments(j);
    res.total = p.total;
    res.items = p.items;
    res.replies = p.replies;
    res.n = p.items.length;
    res.ok = (r.status === 200);
    // 我是谁：从页面标题里拿个近似昵称（「xxx - 头条」），只作参考不作凭据
    try {
      var t = String(document.title ? document.title : '');
      var dash = t.indexOf(' - ');
      if (dash > 0) {
        if (dash < 40) res.my.nick = t.slice(0, dash);
      }
    } catch (e2) { /* 拿不到就算了 */ }
  } catch (e3) { res.error = em(e3); }
  return JSON.stringify(res);
})()`
}

/** 发评论/回评论的页面脚本。env: { groupId, text, replyCommentId, dry, endpoint } */
export function buildReplyJs(env) {
  const e = env ? env : {}
  const inject = {
    GROUP: String(e.groupId ? e.groupId : ''),
    TEXT: String(e.text ? e.text : ''),
    REPLY: String(e.replyCommentId ? e.replyCommentId : ''),
    ENDPOINT: String(e.endpoint ? e.endpoint : POST_ENDPOINT),
    DRY: e.dry === true,
  }
  return `(async function(){
  var GROUP = ${JSON.stringify(inject.GROUP)};
  var TEXT = ${JSON.stringify(inject.TEXT)};
  var REPLY = ${JSON.stringify(inject.REPLY)};
  var ENDPOINT = ${JSON.stringify(inject.ENDPOINT)};
  var DRY = ${inject.DRY ? 'true' : 'false'};
  var body = {
    group_id: GROUP,
    item_id: GROUP,
    content: TEXT,
    reply_comment_id: REPLY ? REPLY : '0',
    reply_to_reply_id: '0',
    api_type: '1'
  };
  var o = { endpoint: ENDPOINT, text: TEXT, group_id: GROUP };
  if (DRY) {
    o.ok = true;
    o.dry = { url: ENDPOINT, method: 'POST', content_type: 'application/x-www-form-urlencoded', body: body };
    return JSON.stringify(o);
  }
  function em(e){ if (e) { if (e.message) return String(e.message); } return String(e); }
  try {
    var r = await fetch(ENDPOINT, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Referer': 'https://www.toutiao.com/article/' + GROUP + '/'
      },
      body: new URLSearchParams(body).toString()
    });
    var txt = await r.text();
    o.http = r.status;
    o.head = txt.slice(0, 240);
    try {
      var j = JSON.parse(txt);
      o.code = j.code === undefined ? null : j.code;
      o.message = j.message === undefined ? null : j.message;
      var d = j.data ? j.data : {};
      o.cid = d.comment_id ? String(d.comment_id) : (d.id ? String(d.id) : '');
    } catch (e2) { o.parse_error = em(e2); }
    o.ok = (r.status === 200);
  } catch (e3) { o.error = em(e3); }
  return JSON.stringify(o);
})()`
}

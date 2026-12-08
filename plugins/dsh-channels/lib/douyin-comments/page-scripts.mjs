/**
 * lib/douyin-comments/page-scripts.mjs —— 注入抖音页面上下文执行的两段脚本（纯字符串构造器）
 * ============================================================================
 * 从 dsh-douyin-watch/tools/work-comments.mjs（读评论）与 tools/comment-api.mjs（发评论/回复）
 * 的页面脚本搬入（2026-12-05 阶段 A），拆成纯字符串构造器，方便隔离冒烟：
 *   · buildListJs(env)    读某视频的评论 + 楼中楼 + 我是谁（localStorage.user_info）
 *   · buildReplyJs(env)   POST /comment/publish/ 发评论/回评论（--dry 时只造请求体）
 *   · buildVideoStateJs() 探视频页有没有被验证码拦住
 *
 * 接口要点（watch README 2026-11-13 实测，照搬别再猜）：
 *   · /aweme/v1/web/comment/list/ 的门槛是「query 里带 a_bogus」+ cookie 里有 ttwid；
 *     在抖音页面上下文里 fetch 相对路径时，页面自己的签名器会把 a_bogus 补齐
 *     （所以这里**不自己算签名**，也不依赖 Python 签名器）。
 *   · 签名当前不被校验（编一个也能过），但"完全不签名"的直连会拿空 body ——
 *     必须站在 douyin.com 页面上发。
 *   · 读楼中楼用 /comment/list/reply/（item_id + comment_id）。
 *   · 回子评论时 reply_id = 根评论、reply_to_reply_id = 那条子评论；
 *     两个都填子评论 cid 时接口照样回 cid 但**服务端不落点**（watch 2026-10-25 实测）。
 *   · 无头 Chrome 的写接口对 HeadlessChrome UA 回 200 + 空 body —— 发之前必须盖 UA
 *     （chrome.mjs 的 connectPage 已盖；这里再盖一次兜底）。
 *
 * 本文件（含模板字符串里的页面脚本）一律不用 && / || / ?? —— 本包编码约定。
 * ============================================================================
 */

/** 页面侧的公共 query 参数（与 watch 保持同源，抖音按这些字段认请求）。 */
const COMMON_PARAMS = {
  device_platform: 'webapp', aid: '6383', channel: 'channel_pc_web', pc_client_type: '1',
  version_code: '190500', version_name: '19.5.0', cookie_enabled: 'true',
  screen_width: '1920', screen_height: '1080', browser_language: 'zh-CN', browser_platform: 'Win32',
  browser_name: 'Chrome', browser_version: '141.0.0.0', engine_name: 'Blink',
  engine_version: '141.0.0.0', os_name: 'Windows', os_version: '10', platform: 'PC',
}

/** 读某视频评论的页面脚本。env: { awemes:[], max, withReplies, maxReplyPages, maxListPages } */
export function buildListJs(env) {
  const e = env ? env : {}
  const inject = {
    COMMON: COMMON_PARAMS,
    IDS: Array.isArray(e.awemes) ? e.awemes : [],
    MAX: Number(e.max) > 0 ? Number(e.max) : 20,
    WITH_REPLIES: e.withReplies !== false,
    MAX_REPLY_PAGES: Number(e.maxReplyPages) > 0 ? Number(e.maxReplyPages) : 3,
    MAX_LIST_PAGES: Number(e.maxListPages) > 0 ? Number(e.maxListPages) : 6,
  }
  return `(async function(){
  var COMMON = ${JSON.stringify(inject.COMMON)};
  var IDS = ${JSON.stringify(inject.IDS)};
  var MAX = ${inject.MAX};
  var WITH_REPLIES = ${inject.WITH_REPLIES ? 'true' : 'false'};
  var MAX_REPLY_PAGES = ${inject.MAX_REPLY_PAGES};
  var MAX_LIST_PAGES = ${inject.MAX_LIST_PAGES};
  function sv(v){ if (v === undefined) return ''; if (v === null) return ''; return String(v); }
  function nv(v){ var n = Number(v); if (isFinite(n)) return n; return 0; }
  function em(e){ if (e) { if (e.message) return String(e.message); } return String(e); }
  function qs(d){ var ks = Object.keys(d); var out = []; for (var i = 0; i < ks.length; i++) { out.push(encodeURIComponent(ks[i]) + '=' + encodeURIComponent(d[ks[i]])); } return out.join('&'); }
  function wait(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
  var http429 = false;
  async function jget(path){
    try {
      var r = await fetch(path, { credentials: 'include', headers: { Referer: 'https://www.douyin.com/' } });
      if (r.status === 429) http429 = true;
      var t = await r.text();
      try { return JSON.parse(t); } catch (e2) { return { __head: t.slice(0, 100) }; }
    } catch (e3) { return { __err: em(e3) }; }
  }
  var res = { author: null, video: { desc: '' }, my: { nick: '', sec_uid: '', uid: '' }, items: [], replies: [], tree: [] };
  var myUid = '', mySec = '', myNick = '';

  // ① 我是谁：localStorage.user_info（见 douyin-send/identity.mjs 的说明，uid 字段装的是 sec_uid）
  try {
    var raw = localStorage.getItem('user_info');
    if (raw) {
      var j = JSON.parse(raw);
      if (j) {
        myNick = String(j.nickname ? j.nickname : (j.nickName ? j.nickName : ''));
        mySec = String(j.uid ? j.uid : (j.sec_uid ? j.sec_uid : (j.secUid ? j.secUid : '')));
      }
    }
  } catch (e0) { /* 没登录就空着；mine 会是 null，回复闸会拦住 */ }
  res.my.nick = myNick;
  res.my.sec_uid = mySec;

  // ② 作品作者 + 简介详情（author.uid 只有"评论的是我自己的作品"时才等于我）
  var d = await jget('/aweme/v1/web/aweme/detail/?' + qs(Object.assign({}, COMMON, { aweme_id: IDS[0] })));
  var aw = d.aweme_detail ? d.aweme_detail : {};
  var a = aw.author ? aw.author : {};
  var authorUid = sv(a.uid);
  var authorSec = sv(a.sec_uid);
  if (authorUid) {
    if (sv(a.nickname).length > 0) {
      res.author = { nick: sv(a.nickname), uid: authorUid, sec_uid: authorSec };
    } else {
      res.author = { nick: '', uid: authorUid, sec_uid: authorSec };
    }
  } else {
    if (sv(a.nickname)) res.author = { nick: sv(a.nickname), uid: '', sec_uid: authorSec };
  }
  res.video.desc = sv(aw.desc).slice(0, 120);
  // 本账号数字 uid：作者就是我时直接用；否则用作品接口（sec_user_id=self，identity.mjs 同款）
  if (mySec) {
    if (authorSec === mySec) myUid = authorUid;
  }
  if (!myUid) {
    try {
      var w = await jget('/aweme/v1/web/aweme/post/?' + qs(Object.assign({}, COMMON, { sec_user_id: 'self', max_cursor: '0', count: '1' })));
      var wl = w.aweme_list ? w.aweme_list : [];
      var w0 = wl[0] ? wl[0] : null;
      if (w0) {
        var wa = w0.author ? w0.author : {};
        if (sv(wa.uid)) {
          myUid = sv(wa.uid);
          if (!myNick) myNick = sv(wa.nickname);
          if (!mySec) mySec = sv(wa.sec_uid);
        }
      }
    } catch (e4) { /* 拿不到就算了 */ }
  }
  res.my.uid = myUid;
  res.my.nick = myNick;
  res.my.sec_uid = mySec;

  // ③ 逐个视频读评论（本阶段只处理第一个视频；ids 数组是给以后扩展留的）
  var aid = IDS[0];
  var all = [], cursor = 0, hasMore = true, pages = 0, listErr = '';
  while (all.length < MAX) {
    if (!hasMore) break;
    if (pages >= MAX_LIST_PAGES) break;
    var cl = await jget('/aweme/v1/web/comment/list/?' + qs(Object.assign({}, COMMON, { aweme_id: aid, cursor: String(cursor), count: '20', item_type: '0' })));
    if (!cl.comments) {
      if (cl.__head) listErr = cl.__head;
      if (cl.__err) listErr = cl.__err;
      if (!listErr) listErr = 'comment/list 失败';
      break;
    }
    res.total = nv(cl.total);
    all = all.concat(cl.comments);
    if (nv(cl.has_more) === 1) {
      if (cl.comments.length > 0) hasMore = true; else hasMore = false;
    } else {
      hasMore = false;
    }
    cursor = nv(cl.cursor);
    pages++;
    if (hasMore) {
      if (all.length < MAX) await wait(400);
    }
  }
  var cs = all.slice(0, MAX);
  function mineOf(u){
    if (myUid) {
      if (u) {
        if (sv(u.uid)) return sv(u.uid) === myUid ? true : false;
      }
      return null;
    }
    return null;
  }
  var items = [];
  for (var i = 0; i < cs.length; i++) {
    var c = cs[i];
    var u = c.user ? c.user : {};
    var rc = c.reply_comment ? c.reply_comment : null;
    var hint = 'none';
    if (rc) {
      if (rc.reply_comment_total === undefined) hint = 'unknown';
      else hint = String(nv(rc.reply_comment_total));
    }
    items.push({
      cid: sv(c.cid),
      nick: sv(u.nickname),
      uid: sv(u.uid),
      sec_uid: sv(u.sec_uid),
      mine: mineOf(u),
      is_video_author: (authorUid ? (sv(u.uid) === authorUid) : false),
      text: sv(c.text).replace(/\\s+/g, ' ').slice(0, 160),
      time: nv(c.create_time),
      digg: nv(c.digg_count),
      // 只作参考：抖音经常给 undefined，**不拿它当"要不要探楼中楼"的依据**
      reply_hint: hint,
      is_reply: false,
    });
  }
  res.n = items.length;
  res.items = items;
  res.error = listErr;

  // ④ 每条顶层评论探楼中楼（并发 4，翻页上限 MAX_REPLY_PAGES）
  //   收两样东西：①「我回过没有」的原始素材；②别人的回复（带真实父节点）
  var idx = 0;
  var rawReplies = {};
  async function worker(){
    while (idx < items.length) {
      var it = items[idx];
      idx++;
      if (!it.cid) continue;
      var rcs = [], rcursor = 0, rpage = 0, rmore = true;
      while (rmore) {
        if (rpage >= MAX_REPLY_PAGES) break;
        var rr = await jget('/aweme/v1/web/comment/list/reply/?' + qs(Object.assign({}, COMMON, { item_id: aid, comment_id: it.cid, cursor: String(rcursor), count: '50', item_type: '0' })));
        var pageR = rr.comments ? rr.comments : [];
        rcs = rcs.concat(pageR);
        if (nv(rr.has_more) === 1) {
          if (pageR.length > 0) rmore = true; else rmore = false;
        } else {
          rmore = false;
        }
        rcursor = nv(rr.cursor);
        rpage++;
        if (rmore) await wait(250);
      }
      rawReplies[it.cid] = rcs;
      await wait(120);
    }
  }
  if (WITH_REPLIES) {
    var ws = [];
    for (var k = 0; k < 4; k++) ws.push(worker());
    await Promise.all(ws);
  }

  // ⑤ 组装：cid → 节点索引，用 reply_to_reply_id 定父节点（不能一律挂顶层，挂错就张冠李戴）
  var byCid = {};
  for (var i2 = 0; i2 < items.length; i2++) byCid[items[i2].cid] = items[i2];
  var replyItems = [];
  var rootKeys = Object.keys(rawReplies);
  for (var r1 = 0; r1 < rootKeys.length; r1++) {
    var rootCid = rootKeys[r1];
    var arr = rawReplies[rootCid];
    for (var r2 = 0; r2 < arr.length; r2++) {
      var c2 = arr[r2];
      var u2 = c2.user ? c2.user : {};
      var node = {
        cid: sv(c2.cid),
        nick: sv(u2.nickname),
        uid: sv(u2.uid),
        sec_uid: sv(u2.sec_uid),
        mine: mineOf(u2),
        is_video_author: (authorUid ? (sv(u2.uid) === authorUid) : false),
        text: sv(c2.text).replace(/\\s+/g, ' ').slice(0, 160),
        time: nv(c2.create_time),
        digg: nv(c2.digg_count),
        root_cid: rootCid,
        reply_id: sv(c2.reply_id) ? sv(c2.reply_id) : rootCid,
        reply_to_reply_id: sv(c2.reply_to_reply_id),
        is_reply: true,
      };
      if (node.cid) {
        byCid[node.cid] = node;
        replyItems.push(node);
      }
    }
  }
  function parentOf(node){
    var p = node.reply_to_reply_id;
    if (p) {
      if (p !== '0') {
        if (p !== node.cid) {
          if (byCid[p]) return p;
        }
      }
    }
    if (node.reply_id) return node.reply_id;
    return node.root_cid;
  }
  for (var r3 = 0; r3 < replyItems.length; r3++) {
    var rp = replyItems[r3];
    var par = byCid[parentOf(rp)];
    rp.parent_cid = par ? par.cid : '';
    rp.parent_nick = par ? par.nick : '';
    rp.parent_text = par ? par.text : '';
    rp.to_hidden = false;
    if (rp.reply_to_reply_id) {
      if (rp.reply_to_reply_id !== '0') {
        if (rp.reply_to_reply_id !== rp.root_cid) {
          if (!byCid[rp.reply_to_reply_id]) rp.to_hidden = true;
        }
      }
    }
    rp.depth = 1;
    if (par) {
      if (par.cid !== rp.root_cid) rp.depth = 2;
    }
  }
  res.replies = replyItems;

  // ⑥ 树形视图（和抖音一致：顶层按时间，子回复按时间缩进）
  var tops = items.slice().sort(function(a, b){ return a.time - b.time; });
  for (var t1 = 0; t1 < tops.length; t1++) {
    var t = tops[t1];
    res.tree.push({ depth: 0, cid: t.cid, nick: t.nick, text: t.text, mine: t.mine });
    var kids = replyItems.filter(function(x){ return x.root_cid === t.cid; }).sort(function(a, b){ return a.time - b.time; });
    for (var t2 = 0; t2 < kids.length; t2++) {
      var kr = kids[t2];
      res.tree.push({ depth: kr.depth, cid: kr.cid, nick: kr.nick, text: kr.text, mine: kr.mine, to: kr.parent_nick, to_hidden: kr.to_hidden });
    }
  }
  res.ok = true;
  res.aweme = aid;
  // 读到限流就如实报给调用方，别让它被当成"没有评论"
  if (http429) {
    res.state = 'rate';
    res.evidence = '读评论接口返回 429（限流）';
  }
  return JSON.stringify(res);
})()`
}

/** 探视频页状态（验证码 / 登录 / 空页）。 */
export function buildVideoStateJs() {
  return `(function(){
  var t = String(document.title ? document.title : '');
  var vf = document.querySelector('iframe[src*="rc-verifycenter"], iframe[src*="verifycenter"], iframe[src*="/captcha"]');
  // ⚠️ 那个 iframe 是**页面常驻**的（没拦人也挂在 DOM 里），只看"存在"会误报。
  //    只有它真的可见、或者标题变成验证码页，才算被拦。
  var vis = false;
  if (vf) {
    if (vf.offsetWidth > 2) {
      if (vf.offsetHeight > 2) {
        if (getComputedStyle(vf).visibility !== 'hidden') vis = true;
      }
    }
  }
  var hasVideo = !!document.querySelector('video');
  var verify = false;
  if (/验证码|安全验证/.test(t)) verify = true;
  if (vis) {
    if (!hasVideo) verify = true;
  }
  return JSON.stringify({ title: t, verify: verify, hasVideo: hasVideo, iframeVisible: vis, href: String(location.href) });
})()`
}

/** 发评论/回评论的页面脚本。env: { aweme, reply, replyToReply, text, dry } */
export function buildReplyJs(env) {
  const e = env ? env : {}
  const inject = {
    COMMON: COMMON_PARAMS,
    aweme: String(e.aweme ? e.aweme : ''),
    reply: String(e.reply ? e.reply : ''),
    replyToReply: String(e.replyToReply ? e.replyToReply : ''),
    text: String(e.text ? e.text : ''),
    dry: e.dry === true,
  }
  return `(async function(){
  var COMMON = ${JSON.stringify(inject.COMMON)};
  var AWEME = ${JSON.stringify(inject.aweme)};
  var REPLY = ${JSON.stringify(inject.reply)};
  var REPLY_TO_REPLY = ${JSON.stringify(inject.replyToReply)};
  var TEXT = ${JSON.stringify(inject.text)};
  var DRY = ${inject.dry ? 'true' : 'false'};
  function qs(d){ var ks = Object.keys(d); var out = []; for (var i = 0; i < ks.length; i++) { out.push(encodeURIComponent(ks[i]) + '=' + encodeURIComponent(d[ks[i]])); } return out.join('&'); }
  function wait(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
  function em(e){ if (e) { if (e.message) return String(e.message); } return String(e); }
  async function getJSON(path){
    var r = await fetch(path, { credentials: 'include', headers: { 'Referer': 'https://www.douyin.com/' } });
    var t = await r.text();
    try { return { http: r.status, json: JSON.parse(t) }; } catch (e) { return { http: r.status, json: null, head: t.slice(0, 160) }; }
  }
  var o = { http: 0, cid: '', status_code: null, head: '', text: TEXT };

  var url = '/aweme/v1/web/comment/publish/?' + qs(Object.assign({}, COMMON, { app_name: 'aweme' }));
  var body = Object.assign({}, COMMON, {
    aweme_id: AWEME, text: TEXT, text_extra: '[]',
    aweme_type: '0', channel_id: '0', city: '', sticker_id: '', is_fold: '0'
  });
  if (REPLY) {
    body.reply_id = REPLY;
    // 回子评论：reply_id 是根、reply_to_reply_id 才是那条子评论。
    //   ⚠️ 两者都填子评论 cid 时接口照样回 cid，但服务端不落点（watch 2026-10-25 实测）。
    body.reply_to_reply_id = REPLY_TO_REPLY ? REPLY_TO_REPLY : REPLY;
  }
  // --dry：把**请求体**造出来就返回，绝不发出去。
  //   这一步在页面里做（不是 Node 里提前退出），所以能真正暴露"页面脚本引用了
  //   没注入的变量"这类只在页面侧才炸的错误（watch 2026-10-25 就是这么漏出去的）。
  if (DRY) {
    o.http = 200;
    o.dry = { url: url, body_form: new URLSearchParams(body).toString().slice(0, 600) };
    return JSON.stringify(o);
  }
  try {
    var r = await fetch(url, {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Referer': 'https://www.douyin.com/' },
      body: new URLSearchParams(body).toString()
    });
    var txt = await r.text();
    o.http = r.status;
    o.head = txt.slice(0, 240);
    // ⚠️ 必须在页面里就解析：整包可能好几 KB，截断后 Node 那边 JSON.parse 会失败（踩过）
    try {
      var j = JSON.parse(txt);
      o.status_code = j.status_code === undefined ? null : j.status_code;
      o.cid = j.comment ? (j.comment.cid ? String(j.comment.cid) : '') : '';
    } catch (e2) { o.parse_error = em(e2); }
  } catch (e3) { o.error = em(e3); }

  // ── 落点自检：拿到 cid 之后去楼中楼里找自己这条。
  //   ⚠️ watch 2026-10-25 教训：**"这一页没找到" ≠ "没发出去"**（子评论接口一页只给一部分）。
  //     所以现在：翻页找 + 找不到只当**未知**，绝不因此把一次成功的发送判成失败。
  if (REPLY) {
    if (o.cid) {
      if (!o.error) {
        var landed = false, tries = 0, seenN = 0;
        while (!landed) {
          if (tries >= 2) break;
          if (tries > 0) await wait(900);
          var cursor = 0, page = 0, acc = [];
          while (page < 3) {
            var chk = await getJSON('/aweme/v1/web/comment/list/reply/?' + qs(Object.assign({}, COMMON, { item_id: AWEME, comment_id: REPLY, cursor: String(cursor), count: '50', item_type: '0' })));
            var lst = chk.json ? (chk.json.comments ? chk.json.comments : []) : [];
            acc = acc.concat(lst);
            var hm = false;
            if (chk.json) {
              if (Number(chk.json.has_more) === 1) {
                if (lst.length > 0) hm = true;
              }
            }
            cursor = chk.json ? Number(chk.json.cursor ? chk.json.cursor : 0) : 0;
            page++;
            if (!hm) break;
            if (acc.length > 200) break;
            await wait(300);
          }
          seenN = acc.length;
          for (var q = 0; q < acc.length; q++) {
            if (String(acc[q].cid) === String(o.cid)) { landed = true; break; }
          }
          tries++;
        }
        o.landed = landed;
        o.thread_len = seenN;
        if (!landed) {
          o.land_note = '接口返回了 cid，但把「' + REPLY + '」的回复翻了页也没看到这条；可能挂在更深一层、或目标评论不可见。想看真假请到手机/creator 后台翻一下。';
        }
      }
    }
  }
  return JSON.stringify(o);
})()`
}

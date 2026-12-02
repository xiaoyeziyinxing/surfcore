/**
 * lib/douyin-send/identity.mjs —— 「本机登录的是哪个抖音号」的**唯一权威来源**
 * ============================================================================
 * 为什么单独抽出来（2026-12-02）：
 *   之前判「登录了没 / 是谁」用的是页面 <title>，踩了两个坑：
 *     ① 首页 title 是站点通用标题（"抖音精选电脑版 - 抖音旗下优质视频平台"），
 *        根本不是账号名；
 *     ② 聊天页 title 会变成**当前打开的那个会话的人**（"四叶草"），
 *        也不是登录账号。
 *   两者都会把身份认错 —— 认错主人比拿不到 ID 更糟。
 *
 * 权威来源是 localStorage.user_info（抖音网页自己写的登录用户信息）：
 *   { uid: "MS4wLjABAAAA…", nickname: "鲸鲸不肥", avatarUrl: "…" }
 *   注意：这里的 uid 字段装的就是 **sec_uid**（抖音的 sec_uid 就是 MS4wLjABAAAA… 格式），
 *   跟 B 站那种纯数字 uid 不是一回事，别混。
 *
 * 判定「登录了没」：localStorage.user_info 存在且 nickname 非空 = 已登录。
 * 这比正文里找「扫码登录」准得多（正文可能还没渲染）。
 *
 * 本模块只读，不写文件；不返回任何 cookie。
 */

/** 在页面上下文里执行的读取脚本（注入浏览器用）。 */
export const READ_IDENTITY_JS = `(function(){
  var out = { logged_in: false, nick: '', sec_uid: '', uid: '', avatar: '' };
  try {
    var raw = localStorage.getItem('user_info');
    if (raw) {
      var j = JSON.parse(raw);
      if (j) {
        out.nick = String(j.nickname || j.nickName || '');
        out.sec_uid = String(j.uid || j.sec_uid || j.secUid || '');
        out.avatar = String(j.avatarUrl || '');
        out.logged_in = !!out.nick;
      }
    }
  } catch (e) { out.err = String((e && e.message) || e); }
  if (!out.logged_in) {
    try {
      var body = String((document.body && document.body.innerText) || '');
      out.need_login = /扫码登录|立即登录|登录后/.test(body);
    } catch (e) {}
  }
  return out;
})()`

/** 作品接口补 uid（只有有作品的号才有），拿不到不影响昵称/sec_uid。 */
export const WORKS_JS = `(async function(){
  var out = {};
  try {
    var r = await fetch('/aweme/v1/web/aweme/post/?device_platform=webapp&aid=6383&channel=channel_pc_web&version_code=190500&version_name=19.5.0&cookie_enabled=true&platform=PC&sec_user_id=self&max_cursor=0&count=1', { credentials: 'include', headers: { referer: 'https://www.douyin.com/' } });
    out.http = r.status;
    var t = await r.text();
    var j = null;
    try { j = JSON.parse(t) } catch (e) { j = null }
    if (j) {
      out.status_code = j.status_code;
      var list = j.aweme_list || [];
      var a = (list[0] && list[0].author) || null;
      if (a && a.uid) {
        out.uid = String(a.uid);
        out.nick = String(a.nickname || '');
        out.sec_uid = String(a.sec_uid || '');
        out.has_works = true;
      }
    }
  } catch (e) { out.err = String((e && e.message) || e); }
  return out;
})()`

/**
 * 读当前登录身份。
 * @param {object} page  openPage() 拿到的连接
 * @returns {Promise<{ok:boolean,logged_in:boolean,nick:string,sec_uid:string,uid:string,why?:string}>}
 */
export async function readIdentity(page) {
  let base = { ok: false, logged_in: false, nick: '', sec_uid: '', uid: '' }
  try {
    const raw = await page.ev(READ_IDENTITY_JS)
    const id = (typeof raw === 'string') ? JSON.parse(raw) : (raw || {})
    base.logged_in = id.logged_in === true
    base.nick = String(id.nick || '')
    base.sec_uid = String(id.sec_uid || '')
    base.avatar = String(id.avatar || '')
  } catch (e) {
    base.err = String((e && e.message) || e)
  }
  // 作品接口只是补充数字 uid / 昵称，不作为判定依据
  try {
    const w = await page.ev(WORKS_JS)
    const wj = (typeof w === 'string') ? JSON.parse(w) : (w || {})
    if (wj.uid) base.uid = String(wj.uid)
    if (wj.sec_uid && !base.sec_uid) base.sec_uid = String(wj.sec_uid)
    if (wj.nick && !base.nick) base.nick = String(wj.nick)
  } catch (e) { /* 拿不到就算了 */ }

  base.ok = base.logged_in && !!base.nick
  if (!base.ok && !base.why) {
    base.why = '这个浏览器还没登录抖音号（localStorage 里没有 user_info）'
  }
  return base
}
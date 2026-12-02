/**
 * tools/whoami-self.mjs —— 识别「这台机器上登录的是哪个抖音号」
 *
 * 主路径：/aweme/v1/web/aweme/post/?sec_user_id=self&count=1
 *   拿返回里第一条的 author（一定是本号自己），得到 uid + nickname + sec_uid。
 *   ⚠️ 必须在**页面上下文**里 fetch：Node 直连会被 Argus 拦（403）。
 *
 * 兜底路径（2026-12-02 新增）：
 *   有些号**没有作品**，作品列表为空 → 主路径认不出来。
 *   这时改用「页面标题」：抖音网页 <title> 就是当前登录号的昵称（实测 /chat 页 title = 昵称）。
 *   sec_uid 从已认领的 owner.json 里取（认领过就有，是权威的）。
 *   两条都拿不到 → 如实报失败，不猜。
 *
 * 只读。不写任何文件，不回显 cookie。
 * 输出：{ ok, uid, nick, sec_uid, source?, why?, http?, status_code? }
 */
import { openPage } from './chrome.mjs'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homeDir } from './paths.mjs'

const JS = `(async function(){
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
        return JSON.stringify({ ok: true, http: r.status, uid: String(a.uid), nick: String(a.nickname || ''), sec_uid: String(a.sec_uid || ''), source: 'works' });
      }
      out.no_works = true;
    }
  } catch (e) {
    out.fetch_err = String((e && e.message) || e);
  }
  // 兜底：页面标题 = 当前登录号昵称
  try {
    // 抖音 /chat 页的 title = 昵称 + 换行 + 未读数，只取第一行就是昵称
    var rawTitle = String(document.title || '').trim();
    var title = rawTitle.split(String.fromCharCode(10))[0].trim();
    out.title = title;
    var body = String((document.body && document.body.innerText) || '');
    out.logged_in = !/扫码登录|立即登录|登录后/.test(body);
    return JSON.stringify({ ok: !!title, http: out.http, nick: title, source: 'title', logged_in: out.logged_in, status_code: out.status_code });
  } catch (e) {
    return JSON.stringify({ ok: false, why: '页面也读不到标题：' + String((e && e.message) || e) });
  }
})()`

let out
try {
  const c = await openPage({})
  try { out = JSON.parse(String(await c.ev(JS))) || {} } finally { c.close() }
} catch (e) {
  out = { ok: false, why: '打不开浏览器：' + String((e && e.message) || e) }
}

// 兜底补 sec_uid：认领过的号有 owner.json（sec_uid 是权威标识）
if (out && out.ok && !out.sec_uid) {
  try {
    const f = join(homeDir(), 'owner.json');
    if (existsSync(f)) {
      const rec = JSON.parse(readFileSync(f, 'utf8'));
      if (rec && rec.sec_uid) {
        out.sec_uid = String(rec.sec_uid);
        out.claimed_name = String(rec.nick || '');
        out.source = (out.source || '') + '+owner';
      }
    }
  } catch (e) { /* 读不到就算了，不影响昵称识别 */ }
}

process.stdout.write(JSON.stringify(out) + '\n')
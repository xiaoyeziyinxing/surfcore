/**
 * tools/bind-self.mjs —— 把「本机登录的这个抖音号」记为**紫轩自己**（self 身份）
 * ============================================================================
 * 为什么单独一个脚本（2026-12-02）：
 *   owner.json 和 self.json 是**两个身份，不能混**：
 *     · owner.json = 能命令我的人（主人账号）—— 私信对端的 sec_uid
 *     · self.json  = 我自己的账号（本机登录的这个号）—— uid / 昵称 / sec_uid
 *   所以「绑定主人账号」走 claim-owner.mjs（读当前打开的会话对端），
 *   「绑定紫轩账号」走本脚本（读本机浏览器登录态），两条路各写各的文件。
 *
 * 只识别 + 写 self.json（uid / nick / sec_uid / 时间戳）。**不存任何 cookie / 凭据。**
 * 覆盖更新：同一个号重复绑定直接覆盖；换号也覆盖（一个账号一条，跟 dsh-douyin-watch 一致）。
 *
 * 用法：
 *   node tools/bind-self.mjs          # 识别并写入
 *   node tools/bind-self.mjs --dry    # 只识别不写
 *
 * 输出：{ ok, uid, nick, sec_uid, written?, why? }
 */
import { openPage } from './chrome.mjs'
import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { homeDir } from './paths.mjs'

const DRY = process.argv.includes('--dry')

// 读本机登录态：作品接口优先（拿得到 uid+sec_uid），不行就用页面标题（= 登录号昵称）。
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
    }
  } catch (e) {
    out.fetch_err = String((e && e.message) || e);
  }
  // 兜底：页面标题 = 当前登录号昵称
  try {
    // 抖音 /chat 页的 title = 昵称 + 换行 + 未读数，只取第一行就是昵称
    var rawTitle = String(document.title || '').trim();
    var title = rawTitle.split(String.fromCharCode(10))[0].trim();
    var body = String((document.body && document.body.innerText) || '');
    var loggedIn = !/扫码登录|立即登录|登录后/.test(body);
    if (!title || !loggedIn) {
      return JSON.stringify({ ok: false, http: out.http, status_code: out.status_code, why: '这个浏览器还没登录抖音号（或页面标题读不到登录号）' });
    }
    return JSON.stringify({ ok: true, http: out.http, nick: title, source: 'title', logged_in: true, status_code: out.status_code });
  } catch (e) {
    return JSON.stringify({ ok: false, why: '页面读不到登录号：' + String((e && e.message) || e) });
  }
})()`

let out
try {
  const c = await openPage({})
  try { out = JSON.parse(String(await c.ev(JS))) || {} } finally { c.close() }
} catch (e) {
  out = { ok: false, why: '打不开浏览器：' + String((e && e.message) || e) }
}

// 补 sec_uid：已认领的 owner.json 里有权威的 sec_uid（认领过就有）
if (out && out.ok && !out.sec_uid) {
  try {
    const f = join(homeDir(), 'owner.json');
    if (existsSync(f)) {
      const rec = JSON.parse(readFileSync(f, 'utf8'));
      if (rec && rec.sec_uid) {
        out.sec_uid = String(rec.sec_uid);
        out.claimed_name = String(rec.nick || '');
      }
    }
  } catch (e) { /* 读不到就算了 */ }
}

if (out && out.ok && !DRY) {
  try {
    const dir = homeDir();
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'self.json');
    const rec = {
      uid: String(out.uid || ''),
      nick: String(out.nick || ''),
      sec_uid: String(out.sec_uid || ''),
      learned_at: new Date().toISOString(),
      via: String(out.source || ''),
    };
    writeFileSync(file, JSON.stringify(rec, null, 2), 'utf8');
    out.written = true;
    out.file = 'self.json';
  } catch (e) {
    out.ok = false;
    out.why = '写 self.json 失败：' + String((e && e.message) || e);
  }
} else if (out && out.ok && DRY) {
  out.written = false;
  out.dry = true;
}

process.stdout.write(JSON.stringify(out) + '\n')
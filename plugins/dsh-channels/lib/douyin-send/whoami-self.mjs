/**
 * tools/whoami-self.mjs —— 只读识别「本机登录的是哪个抖音号」
 * ============================================================================
 * 身份来源：localStorage.user_info（见 identity.mjs 的说明）。
 *   这不是扫码流程，是**只读**查看当前浏览器登录的是谁。
 *
 * 只读。不写任何文件，不回显 cookie。
 * 输出：{ ok, nick, sec_uid, uid, source }
 */
import { openPage } from './chrome.mjs'
import { readIdentity } from './identity.mjs'

let out
try {
  const c = await openPage({ url: 'https://www.douyin.com/chat' })
  try { out = await readIdentity(c) } finally { c.close() }
} catch (e) {
  out = { ok: false, logged_in: false, nick: '', sec_uid: '', uid: '', why: '打不开浏览器：' + String((e && e.message) || e) }
}
out.source = 'localStorage.user_info'
process.stdout.write(JSON.stringify(out) + '\n')
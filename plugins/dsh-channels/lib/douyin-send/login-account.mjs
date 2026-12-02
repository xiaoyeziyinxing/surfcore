/**
 * tools/login-account.mjs —— 打开可见浏览器让主人登录抖音账号，然后绑定
 * ============================================================================
 * 为什么需要这个（2026-12-02）：
 *   抖音**没有扫码绑定**这回事（那是 B站）。抖音的登录态就是「浏览器 profile 里的
 *   cookie + 登录的账号」。要绑另一个号，只能让人在浏览器里手动登录那个号。
 *   所以流程是：开一个**有头**（可见）窗口 → 停在抖音 → 主人自己登录
 *   → 脚本轮询到「已登录」→ 存 cookie（douyin_cookie.txt）→ 写 self.json（紫轩号）。
 *
 * 为什么切 headed：
 *   抖音登录要划滑块 / 收验证码，无头窗口看不见，主人过不去。
 *   chrome.mjs 的 ensureChrome 会读 $HOME/browser-mode.json，mode=headed 就不带 --headless。
 *
 * 重要：**绝不在这里替主人输入账号密码**。只开窗口、等人登录、读结果。
 * 身份来源：localStorage.user_info（见 identity.mjs），不靠页面标题（会认错人）。
 *
 * 用法：
 *   node tools/login-account.mjs              # 开窗口登录 + 绑定紫轩号
 *   node tools/login-account.mjs --owner      # 登录后不绑紫轩，只报登录成功
 *
 * 输出：{ ok, nick, sec_uid, uid, written, cookie_saved }
 */
import { execFileSync } from 'node:child_process'
import { writeFileSync, chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { openPage, sleep, writeBrowserMode, readBrowserMode } from './chrome.mjs'
import { readIdentity } from './identity.mjs'
import { homeDir } from './paths.mjs'

const WANT_OWNER = process.argv.includes('--owner')
const LOGIN_URL = 'https://www.douyin.com/'

const HOME = homeDir()
const COOKIE_FILE = join(HOME, 'douyin_cookie.txt')

/** 凭据文件收紧权限：只留当前用户 / SYSTEM / Administrators 可读。 */
function tighten(file) {
  if (process.platform !== 'win32') {
    try { chmodSync(file, 0o600); return { tightened: true, via: 'chmod 600' } } catch (e) {
      return { tightened: false, error: String((e && e.message) || e) }
    }
  }
  const domain = String(process.env.USERDOMAIN || '').trim()
  const user = String(process.env.USERNAME || '').trim()
  const me = user ? (domain ? domain + '\\' + user : user) : ''
  const grants = ['NT AUTHORITY\\SYSTEM:F', 'BUILTIN\\Administrators:F']
  if (me) grants.push(me + ':F')
  const args = [file, '/inheritance:r']
  for (const g of grants) args.push('/grant:r', g)
  try {
    execFileSync('icacls', args, { stdio: 'ignore' })
    return { tightened: true, via: 'icacls /inheritance:r', grants }
  } catch (e) {
    return { tightened: false, error: String((e && e.message) || e) }
  }
}

let out = { ok: false, nick: '', sec_uid: '', uid: '' }
let prevMode = 'headless'
try {
  // ① 切可见模式（起浏览器前必须先写，ensureChrome 会读）
  prevMode = readBrowserMode()
  writeBrowserMode('headed')

  // ② 开浏览器到抖音（可见窗口）
  const c = await openPage({ url: LOGIN_URL })
  try {
    // ③ 轮询等主人登录完成（最多 5 分钟）
    const deadline = Date.now() + 300000
    let id = { logged_in: false, nick: '' }
    while (Date.now() < deadline) {
      await sleep(2000)
      try {
        id = await readIdentity(c)
      } catch (e) {
        id = { logged_in: false, nick: '' }
      }
      if (id && id.logged_in) break
    }
    if (!id || !id.logged_in) {
      out.ok = false
      out.why = '5 分钟内没有等到登录完成（窗口里还是登录页）。请登录后重试。'
      writeBrowserMode(prevMode)
      process.stdout.write(JSON.stringify(out) + '\n')
      process.exit(0)
    }

    out.nick = String(id.nick || '')
    out.sec_uid = String(id.sec_uid || '')
    out.uid = String(id.uid || '')

    // ④ 存 cookie（含 HttpOnly 的完整登录态）
    try {
      await c.send('Network.enable')
      const r = await c.send('Network.getAllCookies')
      const douyin = (r.cookies || []).filter((x) => /douyin\.com$/.test(x.domain))
      if (douyin.length) {
        mkdirSync(HOME, { recursive: true })
        writeFileSync(COOKIE_FILE, douyin.map((x) => x.name + '=' + x.value).join('; '), 'utf8')
        out.cookie_saved = true
        out.cookie_count = douyin.length
        out.acl = tighten(COOKIE_FILE)
      } else {
        out.cookie_saved = false
      }
    } catch (e) {
      out.cookie_saved = false
      out.cookie_error = String((e && e.message) || e)
    }

    // ⑤ 绑定身份（默认绑紫轩号 → self.json；--owner 只报不写）
    if (!WANT_OWNER && out.nick) {
      const rec = {
        uid: out.uid,
        nick: out.nick,
        sec_uid: out.sec_uid,
        learned_at: new Date().toISOString(),
        via: 'login',
      }
      writeFileSync(join(HOME, 'self.json'), JSON.stringify(rec, null, 2), 'utf8')
      out.written = true
      out.file = 'self.json'
    }

    out.ok = !!out.nick
    if (!out.ok && !out.why) out.why = '登录了但没认出昵称'
  } finally {
    try { c.close() } catch (e) { /* 窗口留着，主人还能用 */ }
  }
} catch (e) {
  out.ok = false
  out.why = '开不了浏览器：' + String((e && e.message) || e)
}

// 恢复原来的浏览器模式：日常自动化默认无头，别让窗口一直弹
try { writeBrowserMode(prevMode) } catch (e) { /* 恢复失败就算了 */ }

process.stdout.write(JSON.stringify(out) + '\n')
/**
 * tools/bind-self.mjs —— 把「本机登录的这个抖音号」记为**紫轩自己**（self.json）
 * ============================================================================
 * 与 owner.json 分开：
 *   · owner.json = 能命令我的人（主人账号）—— 私信对端的 sec_uid
 *   · self.json  = 我自己的账号（本机登录的这个号）—— uid / nick / sec_uid
 *
 * 身份来源：localStorage.user_info（见 identity.mjs）。
 * 只写 uid / nick / sec_uid / 时间戳，**不存 cookie / 任何凭据**。
 *
 * 用法：
 *   node tools/bind-self.mjs          # 识别并写入
 *   node tools/bind-self.mjs --dry    # 只识别不写
 *
 * 输出：{ ok, nick, sec_uid, uid, written?, why? }
 */
import { openPage } from './chrome.mjs'
import { readIdentity } from './identity.mjs'
import { writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { homeDir } from './paths.mjs'

const DRY = process.argv.includes('--dry')

let out
try {
  const c = await openPage({ url: 'https://www.douyin.com/chat' })
  try { out = await readIdentity(c) } finally { c.close() }
} catch (e) {
  out = { ok: false, logged_in: false, nick: '', sec_uid: '', uid: '', why: '打不开浏览器：' + String((e && e.message) || e) }
}

if (out && out.ok && !DRY) {
  try {
    const dir = homeDir();
    mkdirSync(dir, { recursive: true });
    const rec = {
      uid: String(out.uid || ''),
      nick: String(out.nick || ''),
      sec_uid: String(out.sec_uid || ''),
      learned_at: new Date().toISOString(),
      via: 'localStorage.user_info',
    };
    writeFileSync(join(dir, 'self.json'), JSON.stringify(rec, null, 2), 'utf8');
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
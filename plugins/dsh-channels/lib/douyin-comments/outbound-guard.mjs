/**
 * lib/douyin-comments/outbound-guard.mjs —— 公开评论发出去之前的三道闸（去重 / 频次 / 话术）
 * ============================================================================
 * 从 dsh-douyin-watch/lib/outbound-guard.mjs 搬入（2026-12-05 阶段 A），
 * 只改一处：homeDir 改从本包的 lib/douyin-send/paths.mjs 取（不再跨包引用）；
 * 另外整体按本包编码约定重写（不用 && / || / ??）。
 *
 * 为什么要有（watch 2026-10-25 的教训）：
 *   ① 同一句评论对同一个视频/同一个人可以无感重复发（平台判定刷评）；
 *   ② 没有频次上限，一口气能连发十几条；
 *   ③ 话术里可以夹带站外引导（网址/手机号/微信/二维码），公开评论区这是
 *      最容易被判营销的。
 *
 * 边界（写死）：
 *   · 只做本地预检 + 记账，不联网、不改页面；
 *   · 拦下来的每条都给**人能看懂的 reason**，别静默丢；
 *   · 记账只在**确认发出（拿到 cid）之后**写，避免"失败了也占额度"；
 *     —— 但服务端回 200 却没给 cid 时（unverified）也要记账：
 *        那种"很可能已发出"，不记就会有人手贱重发（watch 2026-10-28 事故）。
 *
 * 「每次会话最多 N 条」的会话配额不在这份文件里 —— 它是插件进程内的内存
 * 计数器，放在 lib/douyin-comments/index.js（工具层）。
 * ============================================================================
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { homeDir } from '../douyin-send/paths.mjs'

/** 公开评论区里不该出现的东西（正则 + 人话理由） */
export const OUTBOUND_PATTERNS = [
  { re: /https?:\/\//i, why: '带网址（http/https）' },
  { re: /\bwww\./i, why: '带网址（www.）' },
  { re: /\b[a-z0-9][a-z0-9-]{0,40}\.(com|cn|net|org|io|me|top|xyz|cc|tv|app)\b/i, why: '带域名' },
  { re: /1[3-9]\d{9}/, why: '带手机号' },
  { re: /(微信|weixin|wechat|wx\s*[:：]|vx\s*[:：]|v信|加我|私聊|私我|扣扣|qq\s*[:：]|邮箱|e-?mail|二维码|扫码)/i, why: '引导站外联系方式' },
]

/**
 * 台账放哪个家目录。
 * ⚠️ watch 踩过的坑照搬：默认 homeDir()（= 环境变量 DOUYIN_HOME，没设就回落 ~/.dsh/douyin-duty）
 *    可能和工具层 resolveHome() 选出来的真 home 不是同一个 → **家目录分裂**。
 *    所以工具层每次调用前先 setGuardHome(真 home) 显式对齐。
 */
let HOME_OVERRIDE = ''
export function setGuardHome(dir) { HOME_OVERRIDE = String(dir == null ? '' : dir).trim() }
export const guardFile = () => join(HOME_OVERRIDE ? HOME_OVERRIDE : homeDir(), 'comment-ledger.jsonl')

/** Number 的安全版：不是有限正数就给 d（替代 `Number(x) || d` 的写法）。 */
function posNum(v, d) {
  const n = Number(v)
  if (Number.isFinite(n)) {
    if (n > 0) return n
  }
  return d
}

/** 台账行的 at 字段（缺行/缺字段/坏值都给 0）。 */
function numAt(r) {
  if (!r) return 0
  const n = Number(r.at)
  if (Number.isFinite(n)) return n
  return 0
}

const normText = (s) => String(s == null ? '' : s)
  .replace(/[\u200b\s]+/g, '')
  .replace(/[，。！？、,.!?~～…—\-"'（）()【】\[\]]/g, '')
  .toLowerCase()

const ledgerKey = (aweme, target, text) => `${aweme == null ? '' : aweme}|${normText(target)}|${normText(text)}`

function readLedger(limit) {
  const cap = Number(limit) > 0 ? Number(limit) : 4000
  const f = guardFile()
  if (!existsSync(f)) return []
  let raw = ''
  try { raw = readFileSync(f, 'utf8') } catch { return [] }
  const out = []
  const lines = raw.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (!line.trim()) continue
    try { out.push(JSON.parse(line)) } catch { /* 坏行跳过，别让整本台账炸掉 */ }
  }
  return out.slice(-cap)
}

/**
 * 发公开评论前的预检。
 * @param {{text:string, aweme:string, target?:string, maxChars?:number,
 *          bannedWords?:string|string[], perHour?:number, perDay?:number,
 *          dedupeHours?:number}} o
 * @returns {{ok:boolean, code?:string, detail?:string}}
 */
export function checkPublicComment(o) {
  const c = o ? o : {}
  const text = String(c.text == null ? '' : c.text).trim()
  const aweme = String(c.aweme == null ? '' : c.aweme).trim()
  const target = String(c.target == null ? '' : c.target).trim()

  if (!text) return { ok: false, code: 'empty', detail: '评论正文是空的' }

  // ① 长度
  const maxChars = posNum(c.maxChars, 60)
  if (text.length > maxChars) {
    return { ok: false, code: 'length', detail: `太长（${text.length} 字 > 上限 ${maxChars}）：公开评论越短越安全` }
  }

  // ② 禁止词（配置里填的，逗号/顿号分隔）
  let banned = []
  if (Array.isArray(c.bannedWords)) banned = c.bannedWords
  else banned = String(c.bannedWords == null ? '' : c.bannedWords).split(/[,，、\s]+/)
  const words = banned.map((w) => String(w == null ? '' : w).trim()).filter(Boolean)
  let hitWord = ''
  for (let i = 0; i < words.length; i += 1) {
    if (!words[i]) continue
    if (text.includes(words[i])) { hitWord = words[i]; break }
  }
  if (hitWord) return { ok: false, code: 'banned', detail: `命中禁止词「${hitWord}」` }

  // ③ 站外引导
  for (let i = 0; i < OUTBOUND_PATTERNS.length; i += 1) {
    const p = OUTBOUND_PATTERNS[i]
    if (p.re.test(text)) return { ok: false, code: 'pattern', detail: `公开评论里不能${p.why}` }
  }

  // ④ 去重 + 频次（读本地台账）
  const now = Date.now()
  const rows = readLedger()
  const dedupeHours = posNum(c.dedupeHours, 168)
  const dedupeMs = dedupeHours * 3600e3
  const key = ledgerKey(aweme, target, text)
  let dup = null
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]
    if (r) {
      if (r.key === key) {
        if (now - numAt(r) < dedupeMs) { dup = r; break }
      }
    }
  }
  if (dup) {
    const when = new Date(numAt(dup)).toLocaleString('zh-CN', { hour12: false })
    const who = dup.target ? `给「${dup.target}」` : ''
    return { ok: false, code: 'duplicate', detail: `这条已经发过了（${when} 发过同一句${who}），别重复刷` }
  }

  const perHour = posNum(c.perHour, 6)
  const perDay = posNum(c.perDay, 30)
  let inHour = 0
  let inDay = 0
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]
    if (!r) continue
    const at = numAt(r)
    if (now - at < 3600e3) inHour += 1
    if (now - at < 86400e3) inDay += 1
  }
  if (inHour >= perHour) return { ok: false, code: 'quota_hour', detail: `这一小时已经发了 ${inHour} 条（上限 ${perHour}），歇一会儿再发` }
  if (inDay >= perDay) return { ok: false, code: 'quota_day', detail: `今天已经发了 ${inDay} 条（上限 ${perDay}），明天再发` }

  return { ok: true }
}

/**
 * 确认发出后记账（拿到 cid 才调用；unverified 也记，见文件头），
 * 返回累计条数（1 小时 / 24 小时）。
 * source：'tool' = 本插件发的；'server' = 从子评论接口补录回来的。
 */
export function recordPublicComment(o) {
  const c = o ? o : {}
  const text = String(c.text == null ? '' : c.text).trim()
  const aweme = String(c.aweme == null ? '' : c.aweme).trim()
  const target = String(c.target == null ? '' : c.target).trim()
  const recAt = numAt(c)
  const rec = {
    at: recAt > 0 ? recAt : Date.now(),
    aweme,
    target,
    text: text.slice(0, 200),
    cid: String(c.cid == null ? '' : c.cid),
    source: String(c.source == null ? 'tool' : c.source),
    // state: 'unverified' = 服务端回了 200 但没给评论 id（很可能已发出）。
    //   这种也记账，靠去重闸拦住"同一句再发一次"。
    state: String(c.state == null ? '' : c.state),
    key: ledgerKey(aweme, target, text),
  }
  try { appendFileSync(guardFile(), `${JSON.stringify(rec)}\n`) } catch { /* 记账失败不影响发送结果 */ }
  const rows = readLedger()
  const now = Date.now()
  let hour = 0
  let day = 0
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]
    if (!r) continue
    const at = numAt(r)
    if (now - at < 3600e3) hour += 1
    if (now - at < 86400e3) day += 1
  }
  return { hour, day }
}

/** 给设置页/日志用：现在的额度用了多少 */
export function guardStats(o) {
  const c = o ? o : {}
  const rows = readLedger()
  const now = Date.now()
  let hour = 0
  let day = 0
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]
    if (!r) continue
    const at = numAt(r)
    if (now - at < 3600e3) hour += 1
    if (now - at < 86400e3) day += 1
  }
  return { hour, day, perHour: posNum(c.perHour, 6), perDay: posNum(c.perDay, 30), total: rows.length }
}

/**
 * 台账里出现过的「回复目标 cid」集合。
 * 用途：回复前先问"这条是不是已经回过了"——同一个线程回过就不再回，不然会复读。
 * ⚠️ 这只是**缓存**：真判据在服务端（子评论接口里有没有我的回复），
 *    因为台账看不见别人手动回的那些。
 */
export function repliedTargets() {
  const set = new Set()
  const rows = readLedger()
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]
    if (!r) continue
    const t = String(r.target == null ? '' : r.target).trim()
    if (/^\d{10,25}$/.test(t)) set.add(t)
  }
  return set
}

/** 台账里有没有这条线程的记账（补录前先查，别重复写） */
export function ledgerHasTarget(cid) {
  const t = String(cid == null ? '' : cid).trim()
  if (!t) return false
  const rows = readLedger()
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]
    if (!r) continue
    const rt = String(r.target == null ? '' : r.target).trim()
    if (rt === t) return true
  }
  return false
}

/** 清空台账（只删自己的记账文件） */
export function resetGuard() {
  try { writeFileSync(guardFile(), ''); return true } catch { return false }
}

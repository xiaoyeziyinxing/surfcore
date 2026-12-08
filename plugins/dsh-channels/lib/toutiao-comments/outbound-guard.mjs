/**
 * lib/toutiao-comments/outbound-guard.mjs —— 头条公开评论发出去之前的三道闸
 * 照 douyin-comments/outbound-guard.mjs 复制，台账文件名换成 toutiao-comment-ledger.jsonl。
 * 本文件不用 && / || / ??（本包编码约定）。
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { homeDir } from '../toutiao-send/paths.mjs'

export const OUTBOUND_PATTERNS = [
  { re: /https?:\/\//i, why: '带网址（http/https）' },
  { re: /\bwww\./i, why: '带网址（www.）' },
  { re: /\b[a-z0-9][a-z0-9-]{0,40}\.(com|cn|net|org|io|me|top|xyz|cc|tv|app)\b/i, why: '带域名' },
  { re: /1[3-9]\d{9}/, why: '带手机号' },
  { re: /(微信|weixin|wechat|wx\s*[:：]|vx\s*[:：]|v信|加我|私聊|私我|扣扣|qq\s*[:：]|邮箱|e-?mail|二维码|扫码)/i, why: '引导站外联系方式' },
]

let HOME_OVERRIDE = ''
export function setGuardHome(dir) { HOME_OVERRIDE = String(dir == null ? '' : dir).trim() }
export const guardFile = () => join(HOME_OVERRIDE ? HOME_OVERRIDE : homeDir(), 'toutiao-comment-ledger.jsonl')

function posNum(v, d) {
  const n = Number(v)
  if (Number.isFinite(n)) {
    if (n > 0) return n
  }
  return d
}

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

const ledgerKey = (article, target, text) => `${article == null ? '' : article}|${normText(target)}|${normText(text)}`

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
    try { out.push(JSON.parse(line)) } catch { /* 坏行跳过 */ }
  }
  return out.slice(-cap)
}

export function checkPublicComment(o) {
  const c = o ? o : {}
  const text = String(c.text == null ? '' : c.text).trim()
  const article = String(c.article == null ? '' : c.article).trim()
  const target = String(c.target == null ? '' : c.target).trim()

  if (!text) return { ok: false, code: 'empty', detail: '评论正文是空的' }

  const maxChars = posNum(c.maxChars, 60)
  if (text.length > maxChars) {
    return { ok: false, code: 'length', detail: `太长（${text.length} 字 > 上限 ${maxChars}）：公开评论越短越安全` }
  }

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

  for (let i = 0; i < OUTBOUND_PATTERNS.length; i += 1) {
    const p = OUTBOUND_PATTERNS[i]
    if (p.re.test(text)) return { ok: false, code: 'pattern', detail: `公开评论里不能${p.why}` }
  }

  const now = Date.now()
  const rows = readLedger()
  const dedupeHours = posNum(c.dedupeHours, 168)
  const dedupeMs = dedupeHours * 3600e3
  const key = ledgerKey(article, target, text)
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

export function recordPublicComment(o) {
  const c = o ? o : {}
  const text = String(c.text == null ? '' : c.text).trim()
  const article = String(c.article == null ? '' : c.article).trim()
  const target = String(c.target == null ? '' : c.target).trim()
  const recAt = numAt(c)
  const rec = {
    at: recAt > 0 ? recAt : Date.now(),
    article,
    target,
    text: text.slice(0, 200),
    cid: String(c.cid == null ? '' : c.cid),
    source: String(c.source == null ? 'tool' : c.source),
    state: String(c.state == null ? '' : c.state),
    key: ledgerKey(article, target, text),
  }
  try { appendFileSync(guardFile(), `${JSON.stringify(rec)}\n`) } catch { /* 记账失败不影响发送 */ }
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

export function resetGuard() {
  try { writeFileSync(guardFile(), ''); return true } catch { return false }
}

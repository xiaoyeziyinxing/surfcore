/**
 * lib/douyin-feed/cache.mjs —— 自动刷的本地台账（阶段 B）
 * ============================================================================
 * 三份 jsonl/json 都落在 douyinComments.homeDir（与阶段 A 的 comment-ledger.jsonl 同目录）：
 *   · feed-seen.jsonl   选片去重：同一 aweme 7 天内不再刷（dedupeHours 配置）
 *   · pick-sched.json   今天的时刻表（date + sig + slots[{at,done}]，跨签名重排，错格>60min 作废）
 *   · auto-scroll-state.json 今天的配额（date + count，本地日期）
 * 判据照抄 watch：本地日期用 localDateKey、签名 v2 + 方式/时段/条数/上限/节奏、错格不补。
 * 本文件不用 && / || / ??（本包编码约定）。
 * ============================================================================
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { localDateKey } from './sched.mjs'

let HOME_OVERRIDE = ''
export function setFeedHome(dir) { HOME_OVERRIDE = String(dir == null ? '' : dir).trim() }
function home() {
  if (HOME_OVERRIDE) return HOME_OVERRIDE
  const os = process.env.DSH_HOME || join(process.env.HOME || process.env.USERPROFILE || '.', '.dsh')
  return join(os, 'douyin-duty')
}
const seenFile = () => join(home(), 'feed-seen.jsonl')
const schedFile = () => join(home(), 'pick-sched.json')
const stateFile = () => join(home(), 'auto-scroll-state.json')

function readJson(file, fallback) {
  try {
    if (!existsSync(file)) return fallback
    const j = JSON.parse(readFileSync(file, 'utf8'))
    return j ? j : fallback
  } catch (e) { return fallback }
}
function writeJson(file, obj) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8')
    return true
  } catch (e) { return false }
}

/** 选片去重：某 aweme 在 dedupeHours 内是否刷过 */
export function wasPicked(aweme, dedupeHours = 168, now = Date.now()) {
  let f = ''
  try { f = readFileSync(seenFile(), 'utf8') } catch (e) { return false }
  const lines = f.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trim()) continue
    try {
      const r = JSON.parse(lines[i])
      if (String(r.aweme) === String(aweme)) {
        if (now - Number(r.at || 0) <= Number(dedupeHours) * 3600 * 1000) return true
      }
    } catch (e) { /* 坏行跳过 */ }
  }
  return false
}

/** 记一条选片进去重台账 */
export function markPicked(aweme, now = Date.now()) {
  try {
    mkdirSync(dirname(seenFile()), { recursive: true })
    appendFileSync(seenFile(), JSON.stringify({ aweme: String(aweme), at: now }) + '\n', 'utf8')
    return true
  } catch (e) { return false }
}

/** 今天的配额 */
export function readPickerState(now = new Date()) {
  const j = readJson(stateFile(), {})
  const today = localDateKey(now)
  if (j.date === today) return { date: today, count: Number(j.count || 0) }
  return { date: today, count: 0 }
}

export function writePickerState(count, now = new Date()) {
  return writeJson(stateFile(), { date: localDateKey(now), count: Number(count) || 0 })
}

/** 配置签名：改完时段/条数/上限/方式，今天的表要跟着重排 */
export function schedSig(cfg) {
  const c = cfg || {}
  return ['v2', String(c.autoScrollWhen || 'uptime'),
    (Array.isArray(c.autoScrollWindows) ? c.autoScrollWindows : []).join(','),
    (Array.isArray(c.autoScrollWindowPer) ? c.autoScrollWindowPer : []).join(','),
    String(c.autoScrollPerDay || 0),
    String(c.autoScrollSpread || 'spread')].join('|')
}

export function readSched() {
  const j = readJson(schedFile(), null)
  if (j && j.date && Array.isArray(j.slots)) return j
  return null
}

export function writeSched(s) { return writeJson(schedFile(), s) }

/** 到点该跑的那一条；没到点返回 null。错格超 60 分钟作废不补。 */
export function dueSlot(cfg, buildSlotTimes, now = Date.now()) {
  const today = localDateKey(new Date(now))
  const sig = schedSig(cfg)
  let s = readSched()
  if (!s || s.date !== today || s.sig !== sig) {
    const slots = buildSlotTimes().map((at) => ({ at: Number(at), done: false }))
    s = { date: today, sig, slots }
    writeSched(s)
  }
  if (!s.slots.length) return null
  let changed = false
  for (const x of s.slots) {
    if (!x.done && now - Number(x.at) > 60 * 60000) { x.done = true; changed = true }
  }
  if (changed) writeSched(s)
  const hit = s.slots.find((x) => !x.done && Number(x.at) <= now)
  return hit ? hit : null
}

export function markSlotDone(at) {
  const s = readSched()
  if (!s || !Array.isArray(s.slots)) return
  for (const x of s.slots) if (Number(x.at) === Number(at)) x.done = true
  writeSched(s)
}

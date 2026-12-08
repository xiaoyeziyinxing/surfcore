/**
 * lib/douyin-feed/index.mjs —— channels 自己的「刷推荐流→选片→看片→回评」runtime（阶段 B）
 * ============================================================================
 * 全链路搬自 dsh-douyin-watch，做成 channels 自包含模块，不跨包 import watch：
 *   ① 刷：跑本包 cli/tools/feed-pick.mjs（真浏览器页面内 fetch，4 个同源接口）拿候选；
 *   ② 选：pick-rules.mjs 的打分/硬筛/去重照抄 watch；再过本模块去重台账（7 天）；
 *   ③ 看：可选跑 cli/tools/analyze-video.mjs 转写，取 transcript（≤1500 字）交给 agent；
 *   ④ 回：读阶段 A 的 listComments 找候选评论 → pickReplyTargets 挑值得回的 →
 *      双闸门（阶段 A 的 replyComment 已内置出站过滤/自评论/频率/台账）→ 提交给 agent 决定。
 *
 * 安全闸一条不少：
 *   · 开关：douyinComments.autoWatch === true 才干活，默认 false（enabled 也要 true）；
 *   · 休息时段：inAutoWindow（uptime 全天 / window 时段，空时段=今天不刷，跨零点）；
 *   · 频率：autoScrollPerDay 日额 + pick-sched 到点才刷 + 错格>60min 不补；
 *   · 去重：feed-seen.jsonl（同一片 7 天）+ pickReplyTargets 的已回/不可见/批内重复；
 *   · 闸门：gate-state（verify/login 停手、rate 10min、unknown 2min 冷却）；
 *   · 评论闸：沿用阶段 A 的 outbound-guard/comment-self/perSession 台账，这里不重复实现。
 *
 * 本文件不用 && / || / ??（本包编码约定）。
 * ============================================================================
 */
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { readChannels } from '../store.js'
import { resolveHome, findBrowser } from '../douyin.js'
import { listComments, replyComment, parseAwemeId } from '../douyin-comments/index.js'
import { setGuardHome, repliedTargets, ledgerHasTarget } from '../douyin-comments/outbound-guard.mjs'
import { pickCandidates } from './pick-rules.mjs'
import { localDateKey, expandWindows, planWindowSlots, inAutoWindow } from './sched.mjs'
import { GATE, classifyPageState, decideGate, gateAllows } from './gate-state.mjs'
import { pickReplyTargets, buildCommentPrompt } from './notice-queue.mjs'
import {
  setFeedHome, wasPicked, markPicked, readPickerState, writePickerState,
  dueSlot, markSlotDone, schedSig,
} from './cache.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLI_TOOLS = path.join(HERE, 'cli', 'tools')
const SCHED_RULE_VERSION = 2

/** autoWatch 子开关默认值（阶段 B）。默认关，与手动评论工具共存。 */
export const AUTO_WATCH_DEFAULTS = {
  autoWatch: false,
  autoScrollWhen: 'uptime',
  autoScrollWindows: [],
  autoScrollWindowPer: [],
  autoScrollPerDay: 5,
  autoScrollSpread: 'spread',
  autoScrollMaxAgeHours: 48,
  autoScrollSkipNicks: '豆包,抖音求真',
  autoScrollSkipPureMention: true,
  autoScrollReplyPerVideo: 1,
  autoScrollAnalyze: false,
  autoScrollMinDescLen: 0,
  autoScrollMinComments: 0,
  feedDedupeHours: 168,
  autoScrollTickMinutes: 1,
  // ── 通知互动（阶段 C）：默认关，沿用 autoWatch 总开关 ──────────────────
  //   notify=false 时通知路完全不跑（不拉通知、不 spawn notice-read）。
  //   细分参数照抄 watch 的 commentScanMinutes / commentMaxPerRound 等判据。
  notify: false,
  notifyTypes: '31,45',
  notifyScanMinutes: 10,
  notifyMaxPerRound: 3,
  notifyMaxAgeHours: 48,
  notifySkipPureMention: true,
  notifySkipNicks: '',
  notifyAnnounceMinutes: 40,
  notifyTimeoutMs: 90000,
}

/** 合并 douyinComments 段：阶段 A 的键 + 阶段 B 的 autoWatch 子键。 */
export function readFeedConfig() {
  const cfg = readChannels()
  const raw = (cfg && cfg.douyinComments) ? cfg.douyinComments : {}
  const out = { ...AUTO_WATCH_DEFAULTS }
  const keys = Object.keys(AUTO_WATCH_DEFAULTS)
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i]
    if (raw[k] !== undefined) out[k] = raw[k]
  }
  out.enabled = raw.enabled === true
  out.autoWatch = raw.autoWatch === true
  // homeDir/browser 与阶段 A 共用
  out.homeDir = String(raw.homeDir || '')
  out.browser = String(raw.browser || '')
  return out
}

function n0(v, d) {
  const n = Number(v)
  if (Number.isFinite(n)) {
    if (n > 0) return n
  }
  return d
}

function errText(e) {
  if (!e) return String(e)
  if (e.message) return String(e.message)
  return String(e)
}

/** 测试钩子：设了就代替 spawn，生产恒为 null。 */
let SPAWN_HOOK = null
export function __setFeedSpawnHook(fn) {
  SPAWN_HOOK = typeof fn === 'function' ? fn : null
}
let FEED_HOME_HOOK = ''
export function __setFeedHome(dir) { FEED_HOME_HOOK = String(dir || '') }

function homeOf(cfg) {
  if (FEED_HOME_HOOK) return FEED_HOME_HOOK
  const picked = resolveHome(String(cfg.homeDir || ''))
  return picked.dir
}

/** spawn 一个本包 CLI，收它打印的那一行/多行 JSON。 */
function runScript(script, args, homeDir, timeoutMs) {
  if (SPAWN_HOOK) return SPAWN_HOOK(script, args, homeDir, timeoutMs)
  return new Promise((resolve) => {
    const env = {}
    const keys = Object.keys(process.env)
    for (let i = 0; i < keys.length; i += 1) env[keys[i]] = process.env[keys[i]]
    env.DOUYIN_HOME = homeDir
    let child = null
    try {
      child = spawn(process.execPath, [script, ...args], { cwd: HERE, env, windowsHide: true })
    } catch (e) {
      resolve({ ok: false, code: 'SPAWN_FAILED', error: errText(e) })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill() } catch (e) { /* ignore */ }
      resolve({ ok: false, code: 'TIMEOUT', error: '脚本超时' })
    }, n0(timeoutMs, 180000))
    child.stdout.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr.on('data', (chunk) => { stderr += String(chunk) })
    child.on('error', (e) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: false, code: 'SPAWN_FAILED', error: errText(e) })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const first = stdout.indexOf('{')
      const last = stdout.lastIndexOf('}')
      let parsed = null
      if (first >= 0 && last > first) {
        try { parsed = JSON.parse(stdout.slice(first, last + 1)) } catch (e) { parsed = null }
      }
      resolve({
        ok: parsed !== null, code: parsed !== null ? 'PARSED' : 'NO_JSON',
        exitCode: code, json: parsed,
        stdout: stdout.slice(0, 2000), stderr: stderr.slice(0, 800),
      })
    })
  })
}

/** 刷一轮推荐流：跑 feed-pick CLI 拿 4 个接口的原始响应，交给 pick-rules 打分选片。 */
export async function fetchFeed(homeDir, cfg, mockFetch) {
  const BASE = 'https://www.douyin.com'
  const COMMON = 'device_platform=webapp&aid=6383&channel=channel_pc_web&pc_client_type=1'
    + '&version_code=190500&version_name=19.5.0&cookie_enabled=true'
    + '&screen_width=1920&screen_height=1080&browser_language=zh-CN'
    + '&browser_platform=Win32&browser_name=Chrome&browser_version=141.0.0.0'
    + '&engine_name=Blink&engine_version=141.0.0.0&os_name=Windows&os_version=10'
    + '&platform=PC&downlink=10&effective_type=4g&round_trip_time=50'
  const paths = []
  for (let i = 1; i <= 3; i += 1) paths.push(BASE + '/aweme/v1/web/tab/feed/?' + COMMON + '&count=20&refresh_index=' + i)
  paths.push(BASE + '/aweme/v1/web/hot/search/list/?' + COMMON + '&detail_list=1')

  let responses = null
  if (typeof mockFetch === 'function') {
    responses = await mockFetch(paths)
  } else {
    // 生产：跑 feed-pick CLI，它把 4 个响应原文打到 stderr（--dump 太杂）；
    // 这里改为直接拿它落盘的 forward-pick.json（含 rows/meta/dropped/thresholds）。
    const r = await runScript(path.join(CLI_TOOLS, 'feed-pick.mjs'), ['--limit', String(n0(cfg.autoScrollPerDay, 5))], homeDir, 180000)
    // feed-pick.mjs 打的是人读文本、落盘的是 forward-pick.json（rows 已过 pick-rules 同款打分）。
    // 不靠 stdout 的 JSON 判定成败，直接读落盘文件；脚本 spawn 失败/超时才 early return。
    if (r.code === 'SPAWN_FAILED' || r.code === 'TIMEOUT') return { ok: false, code: r.code, error: r.error ? r.error : '推荐流脚本没跑起来' }
    let j = null
    const fs = await import('node:fs')
    try { j = JSON.parse(fs.readFileSync(path.join(homeDir, 'forward-pick.json'), 'utf8')) } catch (e) { j = r.json }
    if (!j || !Array.isArray(j.rows)) return { ok: false, code: 'NO_CANDIDATES', error: '推荐流没解析出候选' }
    return { ok: true, items: j.rows, meta: j.meta || [], dropped: j.dropped || {} }
  }
  const picked = pickCandidates(responses, {
    limit: n0(cfg.autoScrollPerDay, 5),
    minDescLen: n0(cfg.autoScrollMinDescLen, 0),
    minComments: n0(cfg.autoScrollMinComments, 0),
  })
  return { ok: picked.rows.length > 0, items: picked.rows, total: picked.total, meta: picked.meta, dropped: picked.dropped }
}

/** 建今天的时刻表（照抄 watch buildSlotTimes 的两套算法）。 */
export function buildSlotTimes(cfg, now = Date.now(), rand = Math.random) {
  const perDay = Math.max(1, n0(cfg.autoScrollPerDay, 5))
  const burst = String(cfg.autoScrollSpread || 'spread') === 'burst'
  const byWindow = String(cfg.autoScrollWhen || 'uptime') === 'window'
  const wins = byWindow ? (Array.isArray(cfg.autoScrollWindows) ? cfg.autoScrollWindows : []).filter(Boolean) : []
  const pers = Array.isArray(cfg.autoScrollWindowPer) ? cfg.autoScrollWindowPer : []
  const segs = wins.length ? expandWindows(wins, pers, now) : []
  if (byWindow && !segs.length) return []
  if (!segs.length) {
    const MIN = 5 * 60000
    const MAX = 20 * 60000
    let t = now + (10 + rand() * 20) * 60000
    const out = [Math.round(t)]
    for (let i = 1; i < perDay; i += 1) {
      t += burst ? 2 * 60000 : (MIN + rand() * (MAX - MIN))
      out.push(Math.round(t))
    }
    return out
  }
  const r = planWindowSlots(segs, perDay, now, burst, rand)
  return r.slots
}

/** 内部：配置签名（透传给 cache）。 */
function sig(cfg) { return schedSig(cfg) }

/**
 * 一轮 tick：开关/时段/日额/时刻表/闸门全过 → 刷 → 选 →（看）→ 交给评论链。
 * @param {{cfg?:object, now?:number, mockFetch?:Function, mockAnalyze?:Function, mockList?:Function, mockReply?:Function, message?:Function}} o
 */
export async function runFeedTick(o = {}) {
  const cfg = o.cfg ? o.cfg : readFeedConfig()
  const now = Number(o.now) || Date.now()
  const home = homeOf(cfg)
  const cfgWithVersion = { ...cfg }

  // ── 闸 1：双开关。enabled 来自阶段 A，autoWatch 是本阶段新增 ──────────
  if (cfg.enabled !== true) return { ok: false, code: 'COMMENTS_DISABLED', skipped: true }
  if (cfg.autoWatch !== true) return { ok: false, code: 'AUTO_WATCH_DISABLED', skipped: true }
  const browser = findBrowser(String(cfg.browser || ''))
  if (!browser && typeof o.mockFetch !== 'function') return { ok: false, code: 'NO_BROWSER', skipped: true }
  setGuardHome(home)
  setFeedHome(home)

  // ── 闸 2：休息时段（空时段=今天不刷）─────────────────────────────────
  if (!inAutoWindow(cfg, new Date(now))) return { ok: false, code: 'OUTSIDE_WINDOW', skipped: true }

  // ── 闸 3：闸门（verify/login 停手、rate/unknown 冷却）──────────────────
  const gate = o.gate ? o.gate : null
  if (!gateAllows(gate, now)) return { ok: false, code: 'GATE_BLOCKED', gate: gate.kind, skipped: true }

  // ── 闸 4：日额 + 时刻表 ───────────────────────────────────────────────
  const perDay = n0(cfg.autoScrollPerDay, 5)
  const st = readPickerState(new Date(now))
  if (st.count >= perDay) return { ok: false, code: 'DAY_QUOTA', skipped: true, count: st.count, limit: perDay }
  const due = dueSlot(cfgWithVersion, () => buildSlotTimes(cfgWithVersion, now), now)
  if (!due) return { ok: false, code: 'NO_DUE_SLOT', skipped: true }

  // ── 刷 + 选 ───────────────────────────────────────────────────────────
  const feed = await fetchFeed(home, cfg, o.mockFetch)
  if (!feed.ok) {
    if (feed.code === 'NO_CANDIDATES') {
      const verdict = classifyPageState({})
      return { ok: false, code: 'FEED_FAILED', gate: decideGate({ verdict, now }).action }
    }
    return { ok: false, code: 'FEED_FAILED', error: feed.error }
  }
  // 去重：同一片 7 天内刷过就不再选；已到日额就停
  const fresh = []
  for (const it of feed.items) {
    const aid = parseAwemeId(it.aweme_id || it.url || it.web_url)
    if (!aid) continue
    if (fresh.length >= Math.max(1, perDay - st.count)) break
    if (wasPicked(aid, n0(cfg.feedDedupeHours, 168), now)) continue
    fresh.push({ ...it, aweme_id: aid })
  }
  if (!fresh.length) return { ok: false, code: 'ALL_SEEN', skipped: true }

  // ── 看（可选）：转写拿 transcript，只取前 1500 字 ──────────────────────
  let say = ''
  const picked = fresh[0]
  if (cfg.autoScrollAnalyze === true) {
    let ar = null
    if (typeof o.mockAnalyze === 'function') ar = await o.mockAnalyze(picked.aweme_id)
    else ar = await runScript(path.join(CLI_TOOLS, 'analyze-video.mjs'), ['--aweme', picked.aweme_id], home, 8 * 60 * 1000)
    const j = ar && ar.json ? ar.json : (ar && ar.parsed ? ar.parsed : null)
    if (j && j.ok === true) say = String(j.transcript || '').replace(/\s+/g, ' ').slice(0, 1500)
  }

  // ── 回：读该片评论 → 挑值得回的 → 提交给 agent ────────────────────────
  const pickedTargets = []
  const skipped = []
  const limit = n0(cfg.autoScrollReplyPerVideo, 1)
  const replyCfg = {
    selfNick: '', maxAgeHours: n0(cfg.autoScrollMaxAgeHours, 48), limit,
    skipNicks: String(cfg.autoScrollSkipNicks || ''),
    skipPureMention: cfg.autoScrollSkipPureMention !== false,
    replied: repliedTargets(), now,
  }
  for (const it of fresh) {
    let listed = null
    if (typeof o.mockList === 'function') listed = await o.mockList(it.aweme_id)
    else listed = await listComments({ awemeId: it.aweme_id, withReplies: true })
    if (!listed || listed.ok !== true) continue
    if (listed.my && listed.my.nick) replyCfg.selfNick = String(listed.my.nick)
    const items = []
    for (const c of (listed.items || [])) {
      items.push({
        type: 35, comment_id: c.cid, aweme_id: it.aweme_id,
        nickname: c.nick, content: c.text, create_time: c.time,
      })
    }
    for (const r of (listed.replies || [])) {
      items.push({
        type: 31, comment_id: r.cid, aweme_id: it.aweme_id,
        nickname: r.nick, content: r.text, create_time: r.time,
        parent_cid: r.parent_cid, parent_nick: r.parent_nick, parent_text: r.parent_text,
      })
    }
    const pick = pickReplyTargets(items, replyCfg)
    for (const t of pick.targets) {
      if (ledgerHasTarget(t.cid)) continue
      pickedTargets.push(t)
    }
    for (const s of pick.skipped) skipped.push(s)
  }

  // 确认发出后才记账：这里只把候选交给 agent；replyComment 由 agent 调用时自己记账。
  // 为了让去重台账真正生效，本 runtime 也提供 commitReply()，由 agent 回评后调用。
  const dry = o.dry === true
  const result = {
    ok: true,
    dry,
    aweme: picked.aweme_id,
    title: picked.desc,
    url: picked.share_url || picked.web_url,
    say,
    targets: pickedTargets,
    skipped,
    prompt: pickedTargets.length ? buildCommentPrompt(pickedTargets, {
      maxChars: n0(cfg.maxChars, 60), maxAgeHours: n0(cfg.autoScrollMaxAgeHours, 48),
    }) : '',
    pickedCount: fresh.length,
    quota: { used: st.count, limit: perDay },
    needReply: pickedTargets.length > 0,
  }
  // 记账：选过的片 + 时刻表 + 配额（照抄 watch 的写回顺序）。dry 预检不记账。
  if (!dry) {
    for (const it of fresh) markPicked(it.aweme_id, now)
    writePickerState(st.count + fresh.length, new Date(now))
    markSlotDone(due.at)
  }
  if (typeof o.message === 'function' && result.prompt) o.message(result.prompt)
  return result
}

/** agent 回评后调用：走阶段 A 的 replyComment（双闸），成功即反馈。 */
export async function commitReply(request) {
  return replyComment(request)
}

/** 运行时状态，供设置页/诊断用。 */
export function feedStatus() {
  const cfg = readFeedConfig()
  return {
    enabled: cfg.enabled === true,
    autoWatch: cfg.autoWatch === true,
    when: String(cfg.autoScrollWhen || 'uptime'),
    windows: cfg.autoScrollWindows,
    perDay: n0(cfg.autoScrollPerDay, 5),
    tickMinutes: n0(cfg.autoScrollTickMinutes, 1),
    today: localDateKey(),
    sig: sig(cfg),
  }
}

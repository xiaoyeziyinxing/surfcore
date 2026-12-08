/**
 * lib/douyin-feed/notify.mjs —— 通知互动运行时（阶段 C）
 * ============================================================================
 * 把 dsh-douyin-watch 里 maybeScanComments 的「通知那条路」搬进 channels，
 * 复用阶段 B 的 host tick（tools.js 的 startAutoWatch），不另起定时器。
 *
 * 链路（照抄 watch，判据一条不改）：
 *   ① 定时拉通知：跑本包 cli/tools/notice-read.mjs（页面内同源只读请求），
 *      拿 notice_list_v2 → norm 后的 items（type/nickname/uid/content/comment_id/aweme_id/parent_id/create_time）；
 *   ② 筛 type 31（别人回了我的评论）/ 45（评论区 @ 我），其它类型（33 关注 / 34 点赞 /
 *      35 评论作品 / 46 作品 @）不进通知路 —— 35/46 已由阶段 B 的评论列表覆盖，免得重复回；
 *   ③ 自评论判定：读 home/self.json（本账号 uid/昵称，绝不用 owner 顶），
 *      classifyCommentSelf 三分类；self / unknown 都拦（fail-closed）；
 *   ④ 去重：pickReplyTargets 的「已回 / 不可见 / 批内重复 / 太旧 / 纯@ / 跳过名单」
 *      + 阶段 A 的 repliedTargets()（comment-ledger.jsonl，7 天台账）
 *      + 本模块内存的 announcedCids（40 分钟内提醒过的 cid 不重复投递，照抄 watch）；
 *   ⑤ 闸门：inAutoWindow（休息时段）、gate-state（verify/login/rate 冷却）、
 *      notifyScanMinutes（节流）、enabled + autoWatch + notify 三开关（全默认关）；
 *   ⑥ 交阶段 A 回复：runNotifyTick 产出 targets + prompt（指向 douyin_comment_reply），
 *      commitNotifyReply() 直接调 douyin-comments/index.js 的 replyComment ——
 *      出站过滤 / 自评论 / 频率 / 台账全部复用阶段 A，不重复实现。
 *
 * 本文件不用逻辑与/或运算符（本包编码约定，见其它模块）。
 * ============================================================================
 */
import path from 'node:path'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { readFeedConfig } from './index.js'
import { resolveHome, findBrowser } from '../douyin.js'
import { setGuardHome, repliedTargets } from '../douyin-comments/outbound-guard.mjs'
import { classifyCommentSelf, selfSkipReason } from '../douyin-comments/comment-self.mjs'
import { replyComment } from '../douyin-comments/index.js'
import { pickReplyTargets, buildCommentPrompt } from './notice-queue.mjs'
import { inAutoWindow } from './sched.mjs'
import { gateAllows } from './gate-state.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const NOTICE_SCRIPT = path.join(HERE, 'cli', 'tools', 'notice-read.mjs')

/** Number 的安全版：非有限数给 d。 */
function n0(v, d) {
  const n = Number(v)
  if (Number.isFinite(n)) {
    if (n > 0) return n
  }
  return d
}
function num(v, d) {
  const n = Number(v)
  if (Number.isFinite(n)) return n
  return d
}
function str(v) {
  if (v == null) return ''
  return String(v)
}
/** 首个非空字符串。 */
function firstStr(a, b, d) {
  const x = str(a).trim()
  if (x.length > 0) return x
  const y = str(b).trim()
  if (y.length > 0) return y
  return d
}
function errText(e) {
  if (!e) return String(e)
  if (e.message) return String(e.message)
  return String(e)
}
function homeOf(cfg) {
  const c = cfg ? cfg : {}
  const picked = resolveHome(str(c.homeDir))
  return picked.dir
}
function normalizeNotices(items, cfg) {
  const c = cfg ? cfg : {}
  const raw = firstStr(c.notifyTypes, '', '31,45')
  const types = raw.split(/[,，、\s]+/).map((s) => Number(s)).filter((x) => Number.isFinite(x))
  const allow = new Set()
  for (let i = 0; i < types.length; i += 1) allow.add(types[i])
  if (allow.size === 0) {
    allow.add(31)
    allow.add(45)
  }
  const out = []
  for (const it of (Array.isArray(items) ? items : [])) {
    if (!it) continue
    if (!allow.has(Number(it.type))) continue
    out.push({
      type: Number(it.type),
      comment_id: str(it.comment_id).trim(),
      aweme_id: str(it.aweme_id).trim(),
      nickname: str(it.nickname).trim(),
      uid: str(it.uid).trim(),
      content: str(it.content).trim(),
      create_time: num(it.create_time, 0),
      parent_id: str(it.parent_id).trim(),
      parent_nick: str(it.parent_nick).trim(),
      parent_text: str(it.parent_text).trim(),
    })
  }
  return out
}
/** 本账号身份：self.json.current（绝不拿 owner.json 顶，两个号不是一个人）。 */
function readSelf(home) {
  try {
    const j = JSON.parse(readFileSync(path.join(home, 'self.json'), 'utf8'))
    let cur = {}
    if (j) {
      if (j.current) cur = j.current
    }
    return { nick: str(cur.nick).trim(), uid: str(cur.uid).trim() }
  } catch (e) {
    return { nick: '', uid: '' }
  }
}

/** spawn notice-read.mjs，收它打印的那段 JSON。 */
function runNoticeScript(home, timeoutMs) {
  return new Promise((resolve) => {
    let child = null
    try {
      const env = {}
      const keys = Object.keys(process.env)
      for (let i = 0; i < keys.length; i += 1) env[keys[i]] = process.env[keys[i]]
      env.DOUYIN_HOME = home
      child = spawn(process.execPath, [NOTICE_SCRIPT], { cwd: HERE, env, windowsHide: true })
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
      resolve({ ok: false, code: 'TIMEOUT', error: '通知脚本超时' })
    }, n0(timeoutMs, 90000))
    child.stdout.on('data', (chunk) => { stdout += str(chunk) })
    child.stderr.on('data', (chunk) => { stderr += str(chunk) })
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
      if (first >= 0) {
        if (last > first) {
          try { parsed = JSON.parse(stdout.slice(first, last + 1)) } catch (e) { parsed = null }
        }
      }
      resolve({
        ok: parsed !== null,
        code: parsed !== null ? 'PARSED' : 'NO_JSON',
        exitCode: code,
        json: parsed,
        stdout: stdout.slice(0, 1200),
        stderr: stderr.slice(0, 800),
      })
    })
  })
}

/* ── 测试钩子（冒烟用，生产恒为 null / 0）───────────────────────────────── */
let NOTICE_FETCH_HOOK = null
export function __setNoticeFetchHook(fn) {
  NOTICE_FETCH_HOOK = typeof fn === 'function' ? fn : null
}
let LAST_SCAN_AT = 0
const ANNOUNCED = new Map()
export function __resetNotifyState() {
  LAST_SCAN_AT = 0
  ANNOUNCED.clear()
}
/** 让冒烟注入回复函数；生产恒为 null（走阶段 A 的 replyComment）。 */
let REPLY_FN_HOOK = null
export function __setNotifyReplyHook(fn) {
  REPLY_FN_HOOK = typeof fn === 'function' ? fn : null
}

/**
 * 一轮通知扫描：开关 / 时段 / 闸门 / 节流全过 → 拉通知 → 筛 31/45 →
 * 自评论 / 台账 / 纯@ / 40 分钟提醒去重 → 产出 prompt 交 agent。
 * @param {{cfg?:object,now?:number,mockFetch?:Function,self?:object,gate?:object,
 *          forceScan?:boolean,dry?:boolean,message?:Function}} o
 */
export async function runNotifyTick(o = {}) {
  const cfg = o.cfg ? o.cfg : readFeedConfig()
  const now = num(o.now, 0) > 0 ? num(o.now, 0) : Date.now()
  const home = homeOf(cfg)

  // ── 闸 1：三开关（enabled 阶段 A / autoWatch 阶段 B / notify 阶段 C）────
  if (cfg.enabled !== true) return { ok: false, code: 'COMMENTS_DISABLED', skipped: true }
  if (cfg.autoWatch !== true) return { ok: false, code: 'AUTO_WATCH_DISABLED', skipped: true }
  if (cfg.notify !== true) return { ok: false, code: 'NOTIFY_DISABLED', skipped: true }

  const browser = findBrowser(str(cfg.browser))
  let mocked = false
  if (typeof o.mockFetch === 'function') mocked = true
  if (typeof NOTICE_FETCH_HOOK === 'function') mocked = true
  if (!browser) {
    if (!mocked) return { ok: false, code: 'NO_BROWSER', skipped: true }
  }
  setGuardHome(home)

  // ── 闸 2：休息时段（空时段=今天不扫）──────────────────────────────────
  if (!inAutoWindow(cfg, new Date(now))) return { ok: false, code: 'OUTSIDE_WINDOW', skipped: true }

  // ── 闸 3：页面/接口闸门（verify/login 停手、rate/unknown 冷却）────────
  const gate = o.gate ? o.gate : null
  if (!gateAllows(gate, now)) {
    return { ok: false, code: 'GATE_BLOCKED', gate: gate.kind, skipped: true }
  }

  // ── 闸 4：扫描节流（照抄 watch 的 commentScanMinutes，默认 10 分钟）────
  const everyMs = Math.max(1, n0(cfg.notifyScanMinutes, 10)) * 60000
  if (o.forceScan !== true) {
    if (now - LAST_SCAN_AT < everyMs) {
      return { ok: false, code: 'TOO_SOON', skipped: true }
    }
  }
  LAST_SCAN_AT = now

  // ── ① 拉通知 ────────────────────────────────────────────────────────────
  let raw = null
  try {
    if (typeof o.mockFetch === 'function') {
      raw = await o.mockFetch(home, cfg)
    } else if (NOTICE_FETCH_HOOK) {
      raw = await NOTICE_FETCH_HOOK(home, cfg)
    } else {
      raw = await runNoticeScript(home, n0(cfg.notifyTimeoutMs, 90000))
    }
  } catch (e) {
    return { ok: false, code: 'NOTICE_FETCH_FAILED', error: errText(e) }
  }
  let notices = []
  if (raw) {
    if (Array.isArray(raw.items)) notices = raw.items
  }
  if (raw) {
    if (raw.ok === false) {
      if (!notices.length) {
        return { ok: false, code: 'NOTICE_FETCH_FAILED', error: firstStr(raw.error, '', str(raw.code)) }
      }
    }
  }

  // ── ② 筛 type 31/45（其它类型不进通知路）───────────────────────────────
  const candidates = normalizeNotices(notices, cfg)

  // ── ③ 自评论判定（uid/昵称都拿不到就 unknown，宁可不回）─────────────────
  let self = readSelf(home)
  if (o.self) {
    if (typeof o.self === 'object') self = o.self
  }
  const selfNick = str(self.nick).trim()
  const selfUid = str(self.uid).trim()
  const accepted = []
  const selfBlocked = []
  for (const it of candidates) {
    const kind = classifyCommentSelf({
      mine: null, nick: it.nickname, uid: it.uid,
      selfNick, selfUid,
    })
    if (kind !== 'ok') {
      selfBlocked.push({ cid: it.comment_id, nick: it.nickname, reason: selfSkipReason(kind) })
      continue
    }
    accepted.push(it)
  }

  // ── ④ 去重：阶段 A 台账 + notice-queue 全部判据 ─────────────────────────
  const replied = repliedTargets()
  const picked = pickReplyTargets(accepted, {
    replied,
    selfNick,
    maxAgeHours: n0(cfg.notifyMaxAgeHours, 48),
    limit: n0(cfg.notifyMaxPerRound, 3),
    skipNicks: firstStr(cfg.notifySkipNicks, cfg.autoScrollSkipNicks, '豆包,抖音求真'),
    skipPureMention: cfg.notifySkipPureMention !== false,
    now,
  })

  // 40 分钟内提醒过的 cid 不再重复投递（watch 的 announcedCids，别每 10 分钟吵一次）
  const announceMs = Math.max(1, n0(cfg.notifyAnnounceMinutes, 40)) * 60000
  const fresh = []
  for (const t of picked.targets) {
    const at = num(ANNOUNCED.get(t.cid), 0)
    if (now - at <= announceMs) continue
    fresh.push(t)
  }
  for (const t of fresh) ANNOUNCED.set(t.cid, now)

  const dry = o.dry === true
  const prompt = fresh.length > 0 ? buildCommentPrompt(fresh, {
    maxChars: n0(cfg.maxChars, 60),
    maxAgeHours: n0(cfg.notifyMaxAgeHours, 48),
    personaPublic: firstStr(cfg.personaPublic, '', ''),
  }) : ''
  const result = {
    ok: true,
    dry,
    notices: notices.length,
    candidates: candidates.length,
    selfBlocked,
    skipped: picked.skipped,
    targets: fresh,
    prompt,
    needReply: fresh.length > 0,
    pickedCount: fresh.length,
  }
  if (typeof o.message === 'function') {
    if (prompt) o.message(prompt)
  }
  return result
}

/**
 * 交阶段 A 回复：默认直接调 douyin-comments 的 replyComment，
 * 出站过滤 / 自评论 / 频率 / 台账全复用；冒烟可注入 replyFn 验调用参数。
 */
export async function commitNotifyReply(request, o = {}) {
  let fn = replyComment
  if (typeof REPLY_FN_HOOK === 'function') {
    fn = REPLY_FN_HOOK
  } else {
    if (o) {
      if (typeof o.replyFn === 'function') fn = o.replyFn
    }
  }
  return fn(request)
}

/** 运行时状态，供设置页/诊断用。 */
export function notifyStatus() {
  const cfg = readFeedConfig()
  return {
    enabled: cfg.enabled === true,
    autoWatch: cfg.autoWatch === true,
    notify: cfg.notify === true,
    scanMinutes: n0(cfg.notifyScanMinutes, 10),
    types: firstStr(cfg.notifyTypes, '', '31,45'),
    announced: ANNOUNCED.size,
  }
}

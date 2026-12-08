/**
 * lib/douyin-comments/index.js —— channels 自己的抖音评论模块（阶段 A）
 * ============================================================================
 * 对外只暴露三个函数：
 *   · listComments({ awemeId, url, max, withReplies })  → 看某视频的评论
 *   · replyComment({ awemeId, commentId, text, ... })   → 回某条评论（发顶层评论也行）
 *   · resetCommentSession()                            → 重置"每次会话最多 N 条"的计数器
 *
 * 设计要点（一条不少的安全闸）：
 *   ① 开关：channels.json 的 douyinComments.enabled === true 才干活，默认关；
 *      工具注册和本模块都查一次，关着的时候连浏览器都不碰。
 *   ② 出站过滤：outbound-guard.mjs 的 checkPublicComment（网址/手机号/站外引导/禁词/长度）。
 *   ③ 自评论判定：comment-self.mjs 的 classifyCommentSelf —— 不许回自己发的；
 *      uid/昵称都拿不到就 'unknown'，同样拦住（fail-closed）。
 *   ④ 回复频率限制：每次会话最多 N 条（douyinComments.perSession，默认 5），
 *      进程内内存计数器，重启 DSH 归零（"每次会话"的字面意思）。
 *   ⑤ 去重/频次/日额：outbound-guard 的本地 jsonl 台账（perHour/perDay/dedupeHours）。
 *   ⑥ 主人闸门：scope 走 store.js 的 assertOwnerScope（群聊/他人私聊一律拒绝）。
 *   ⑦ 凭据不入参：工具入参只接 awemeId / url / commentId / text / scope。
 *
 * 浏览器路径 / home 复用 channels 的 douyin.js：resolveHome() + findBrowser()；
 * 本模块只 spawn 本包内的 list.mjs/reply.mjs，不 import dsh-douyin-watch。
 *
 * 本文件不用 && / || / ??（本包编码约定）。
 * ============================================================================
 */
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { readChannels, assertOwnerScope } from '../store.js'
import { resolveHome, findBrowser } from '../douyin.js'
import { classifyCommentSelf, selfSkipReason } from './comment-self.mjs'
import {
  checkPublicComment, recordPublicComment, setGuardHome, repliedTargets,
} from './outbound-guard.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** douyinComments 段默认值。默认关闭。 */
export const DEFAULTS = {
  enabled: false,
  perSession: 5,
  maxChars: 60,
  perHour: 6,
  perDay: 30,
  dedupeHours: 168,
  bannedWords: '',
  withReplies: true,
  maxComments: 20,
  timeoutMs: 180000,
  homeDir: '',
  browser: '',
}

export function readCommentsConfig() {
  const cfg = readChannels()
  const raw = cfg.douyinComments
  const out = { ...DEFAULTS }
  if (raw) {
    if (typeof raw === 'object') {
      const keys = Object.keys(DEFAULTS)
      for (let i = 0; i < keys.length; i += 1) {
        const k = keys[i]
        const v = raw[k]
        if (v !== undefined) out[k] = v
      }
    }
  }
  out.enabled = out.enabled === true
  return out
}

/** 会话配额：进程内存计数。键是 aweme 维度共享的"本会话回复总数"。 */
let SESSION_REPLIED = 0
export function resetCommentSession() { SESSION_REPLIED = 0 }
export function commentSessionStats() {
  return { used: SESSION_REPLIED, limit: n0(readCommentsConfig().perSession, 5) }
}

/**
 * 从视频链接或纯 id 里解析 aweme id。
 * 认这些：https://www.douyin.com/video/123456789 / ?modal_id= / /note/ / 纯数字。
 * 解析不出来就返回 ''，绝不猜一个数字去请求。
 */
export function parseAwemeId(input) {
  const raw = String(input == null ? '' : input).trim()
  if (/^\d{5,30}$/.test(raw)) return raw
  let m = /\/video\/(\d{5,30})/.exec(raw)
  if (m) return m[1]
  m = /\/note\/(\d{5,30})/.exec(raw)
  if (m) return m[1]
  m = /[?&](?:modal_id|aweme_id)=(\d{5,30})/.exec(raw)
  if (m) return m[1]
  return ''
}

function errText(error) {
  if (!error) return String(error)
  if (error.message) return String(error.message)
  return String(error)
}

/** 测试钩子（冒烟脚本用）：设了就代替 spawn，生产恒为 null。 */
let SPAWN_HOOK = null
export function __setSpawnHook(fn) {
  SPAWN_HOOK = typeof fn === 'function' ? fn : null
}

function n0(v, d) {
  const n = Number(v)
  if (Number.isFinite(n)) {
    if (n > 0) return n
  }
  return d
}

/** spawn 一个本包 CLI，收它打印的那一行 JSON。 */
function runScript(script, args, homeDir, timeoutMs) {
  // 测试钩子（scripts/test-douyin-comments-smoke.mjs 用；生产恒为 null，不走这里）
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
      try { child.kill() } catch { /* ignore */ }
      resolve({
        ok: false, code: 'TIMEOUT',
        error: `脚本超过 ${Math.round(n0(timeoutMs, 180000) / 1000)} 秒没返回`,
        stdout: stdout.slice(0, 800), stderr: stderr.slice(0, 800),
      })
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
      // 可能有多行（日志混进来），从第一个 { 到最后一个 } 截出来
      const first = stdout.indexOf('{')
      const last = stdout.lastIndexOf('}')
      let parsed = null
      if (first >= 0) {
        if (last > first) {
          try { parsed = JSON.parse(stdout.slice(first, last + 1)) } catch { parsed = null }
        }
      }
      resolve({
        ok: parsed !== null,
        code: parsed !== null ? 'PARSED' : 'NO_JSON',
        exitCode: code,
        json: parsed,
        stdout: stdout.slice(0, 1200),
        stderr: stderr.slice(0, 1200),
      })
    })
  })
}

/** 所有入口共用：配置开关 + 主人闸门 + home / browser 对齐。 */
function prepare(request) {
  const cfg = readCommentsConfig()
  if (cfg.enabled !== true) {
    return {
      ok: false,
      code: 'COMMENTS_DISABLED',
      error: '抖音评论模块没开（douyinComments.enabled 默认 false）',
      hint: '在 channels.json 里加 "douyinComments": {"enabled": true} 才生效；本轮不会碰浏览器',
    }
  }
  const req = request ? request : {}
  const gate = assertOwnerScope(req.scope, readChannels())
  if (!gate.ok) {
    return { ok: false, code: gate.code, error: gate.error, hint: gate.hint }
  }
  const picked = resolveHome(String(cfg.homeDir ? cfg.homeDir : ''))
  const homeDir = picked.dir
  const browser = findBrowser(String(cfg.browser ? cfg.browser : ''))
  if (!browser) {
    return {
      ok: false,
      code: 'NO_BROWSER',
      error: '没找到 Chrome / Edge / Chromium（评论也要在抖音页面上下文里 fetch）',
      hint: '装一个浏览器，或在 channels.json 的 douyinComments.browser 里填完整路径',
    }
  }
  setGuardHome(homeDir)
  return { ok: true, cfg, homeDir, browser }
}

/** 看某视频的评论。awemeId 或 url 二选一。 */
export async function listComments(request) {
  const prep = prepare(request)
  if (!prep.ok) return prep
  const req = request ? request : {}
  const aweme = parseAwemeId(req.awemeId ? req.awemeId : req.url)
  if (!aweme) {
    return {
      ok: false, code: 'BAD_AWEME',
      error: '拿不到视频 id（要纯数字 /video/<id> / ?modal_id=<id> 链接）',
      hint: '把视频分享链接原样传进来就行',
    }
  }
  const cfg = prep.cfg
  const args = [
    '--aweme', aweme,
    '--max', String(n0(req.max, n0(cfg.maxComments, 20))),
  ]
  let noReplies = false
  if (req.withReplies === false) noReplies = true
  if (cfg.withReplies === false) noReplies = true
  if (noReplies) args.push('--no-replies')
  const r = await runScript(path.join(HERE, 'list.mjs'), args, prep.homeDir, cfg.timeoutMs)
  if (!r.ok) {
    return {
      ok: false, code: r.code,
      error: r.error ? r.error : 'list.mjs 没输出可解析的 JSON',
      output: `${r.stdout ? r.stdout : ''}${r.stderr ? r.stderr : ''}`.slice(0, 1200),
      hint: '常见原因：没登录（profile 过期）、验证码、CDP 起不来',
    }
  }
  const j = r.json
  if (j.ok !== true) {
    return {
      ok: false, code: j.code ? j.code : 'LIST_FAILED',
      error: String(j.error ? j.error : '读评论失败'),
      hint: String(j.code === 'verify_required' ? '去有头窗口划一次滑块，过了再试' : '跑 channel_status 看抖音通道状态'),
      output: JSON.stringify(j).slice(0, 1200),
    }
  }
  return {
    ok: true,
    aweme,
    total: n0(j.total, 0),
    n: n0(j.n, 0),
    author: j.author ? j.author : null,
    video: j.video ? j.video : null,
    my: j.my ? j.my : null,
    state: j.state ? j.state : undefined,
    evidence: j.evidence ? j.evidence : undefined,
    items: Array.isArray(j.items) ? j.items : [],
    replies: Array.isArray(j.replies) ? j.replies : [],
    tree: Array.isArray(j.tree) ? j.tree : [],
    chrome: j.chrome ? j.chrome : undefined,
  }
}

/** 回某条评论（不传 commentId 就发顶层评论）。所有闸门按顺序过。 */
export async function replyComment(request) {
  const prep = prepare(request)
  if (!prep.ok) return prep
  const req = request ? request : {}
  const cfg = prep.cfg
  const aweme = parseAwemeId(req.awemeId ? req.awemeId : req.url)
  if (!aweme) {
    return { ok: false, code: 'BAD_AWEME', error: '拿不到视频 id', hint: '传纯数字 id 或视频链接' }
  }
  const text = String(req.text ? req.text : '').trim()
  if (!text) return { ok: false, code: 'EMPTY_TEXT', error: '回复正文是空的', hint: '写点什么再发' }
  const commentId = String(req.commentId ? req.commentId : '').trim()

  // ── 闸 1：会话配额（每次会话最多 N 条）──────────────────────────────
  const limit = n0(cfg.perSession, 5)
  if (SESSION_REPLIED >= limit) {
    return {
      ok: false, code: 'SESSION_QUOTA',
      error: `本次会话已经回了 ${SESSION_REPLIED} 条（上限 ${limit}），别再连发`,
      hint: '重启 DSH（或调 resetCommentSession）后重新计数；下一阶段会做成按小时台账',
    }
  }

  // ── 闸 2：找出目标评论（传 commentId 时从列表里定位，顺带做自评论判定）──
  let target = null
  if (commentId) {
    const listed = await listComments({
      awemeId: aweme, max: n0(cfg.maxComments, 20), withReplies: true, scope: req.scope,
    })
    if (!listed.ok) {
      return {
        ok: false, code: 'TARGET_NOT_FOUND',
        error: `定位要回复的评论失败：${listed.error}`,
        hint: '也可以直接传 replyRootId + replyToReplyId 绕过定位',
      }
    }
    const all = [...listed.items, ...listed.replies]
    for (let i = 0; i < all.length; i += 1) {
      if (String(all[i].cid) === commentId) { target = all[i]; break }
    }
    if (!target) {
      // 兜底：调用方给了被回复评论的内容，按内容找（同一段文字，取第一条）
      const byText = String(req.matchText ? req.matchText : '').trim()
      if (byText) {
        for (let i = 0; i < all.length; i += 1) {
          if (String(all[i].text ? all[i].text : '').includes(byText)) { target = all[i]; break }
        }
      }
    }
    if (!target) {
      return {
        ok: false, code: 'TARGET_NOT_FOUND',
        error: `视频 ${aweme} 的评论里找不到 ${commentId}（可能已被删/折叠，或不在前 ${n0(cfg.maxComments, 20)} 条里）`,
        hint: '传 matchText 用评论内容定位，或传 replyRootId + replyToReplyId 直接给 id',
      }
    }
    // ── 闸 3：自评论判定（uid 比昵称可信；分不清也拦）────────────────────
    const selfKind = classifyCommentSelf({
      mine: target.mine,
      nick: target.nick,
      uid: target.uid,
      selfNick: listed.my ? listed.my.nick : '',
      selfUid: listed.my ? listed.my.uid : '',
    })
    if (selfKind !== 'ok') {
      return {
        ok: false, code: 'SELF_COMMENT',
        error: `不许回自己发的评论：${selfSkipReason(selfKind)}（${commentId}）`,
        hint: '换一条别人发的评论',
      }
    }
  }

  // ── 闸 4：出站内容过滤 + 去重 + 小时/日额 ──────────────────────────
  const targetNick = target ? String(target.nick ? target.nick : '') : ''
  const check = checkPublicComment({
    text,
    aweme,
    target: commentId,
    maxChars: n0(cfg.maxChars, 60),
    bannedWords: cfg.bannedWords,
    perHour: n0(cfg.perHour, 6),
    perDay: n0(cfg.perDay, 30),
    dedupeHours: n0(cfg.dedupeHours, 168),
  })
  if (!check.ok) {
    return { ok: false, code: String(check.code ? check.code : 'OUTBOUND_BLOCKED'), error: check.detail, hint: '改文案或换条评论，别重复刷' }
  }

  // ── 闸 5：同一线程回过就不再回（台账缓存；服务端是真判据）─────────────
  if (commentId) {
    const already = repliedTargets()
    if (already.has(commentId)) {
      return {
        ok: false, code: 'ALREADY_REPLIED',
        error: `这条线程（${commentId}）本机已经回过了，别复读`,
        hint: '真要再回，先到手机上确认有没有漏回，再清 comment-ledger.jsonl',
      }
    }
  }

  // ── 参数组装：根评论 id 与子评论 id 必须分开 ────────────────────────
  let rootId = commentId
  let toReplyId = ''
  if (target) {
    if (target.is_reply === true) {
      rootId = String(target.root_cid ? target.root_cid : target.reply_id)
      toReplyId = String(target.cid)
    }
  }
  if (req.replyRootId) rootId = String(req.replyRootId)
  if (req.replyToReplyId) toReplyId = String(req.replyToReplyId)

  const args = ['--aweme', aweme, '--text', text]
  if (rootId) {
    if (/^\d{5,30}$/.test(rootId)) args.push('--reply', rootId)
  }
  if (toReplyId) {
    if (/^\d{5,30}$/.test(toReplyId)) args.push('--reply-to-reply', toReplyId)
  }
  if (req.dry === true) args.push('--dry')

  const r = await runScript(path.join(HERE, 'reply.mjs'), args, prep.homeDir, cfg.timeoutMs)
  if (!r.ok) {
    return {
      ok: false, code: r.code,
      error: r.error ? r.error : 'reply.mjs 没输出可解析的 JSON',
      output: `${r.stdout ? r.stdout : ''}${r.stderr ? r.stderr : ''}`.slice(0, 1200),
      hint: '看 output：常见原因是没登录、验证码、或浏览器起不来',
    }
  }
  const j = r.json
  if (req.dry !== true) {
    if (j.ok !== true) {
      return {
        ok: false, code: j.code ? j.code : 'REPLY_FAILED',
        error: String(j.error ? j.error : '发评论失败'),
        hint: String(j.code === 'verify_required' ? '去有头窗口划一次滑块' : '短一点、别带链接，分条再发'),
        output: JSON.stringify(j).slice(0, 1200),
      }
    }
    // ── 闸 6：确认发出（拿到 cid，或 200 没 cid 的 unverified）后记账 ──
    //   两种都占会话配额；unverified 特别重要：不记就会有人重发（watch 2026-10-28 事故）。
    recordPublicComment({
      aweme,
      target: commentId,
      text,
      cid: j.cid ? String(j.cid) : '',
      state: j.state ? String(j.state) : '',
      source: 'tool',
    })
    SESSION_REPLIED += 1
  }
  return {
    ok: true,
    dry: req.dry === true,
    aweme,
    repliedTo: commentId ? commentId : '(顶层评论)',
    targetNick: targetNick ? targetNick : undefined,
    cid: j.cid ? String(j.cid) : undefined,
    state: j.state ? String(j.state) : undefined,
    landed: j.landed === undefined ? undefined : j.landed,
    landNote: j.land_note ? String(j.land_note) : undefined,
    sessionUsed: SESSION_REPLIED,
    sessionLimit: limit,
    wouldPost: j.would_post ? j.would_post : undefined,
    chrome: j.chrome ? j.chrome : undefined,
  }
}

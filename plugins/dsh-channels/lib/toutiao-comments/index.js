/**
 * lib/toutiao-comments/index.js —— channels 自己的头条评论模块
 * ============================================================================
 * 对外暴露：
 *   · listComments({ groupId, max, withReplies })  → 看某文章/微头条的评论
 *   · replyComment({ groupId, commentId, text, dry }) → 发评论/回评论
 *   · resetCommentSession() / commentSessionStats()
 * 安全闸（照抖音版一条不少）：
 *   ① toutiaoComments.enabled === true 才干活（默认关）；
 *   ② assertOwnerScope 主人闸门；
 *   ③ 出站过滤（网址/手机号/站外引导/禁词/长度）；
 *   ④ 自评论判定（fail-closed）；
 *   ⑤ 会话配额（内存计数，默认 5）；
 *   ⑥ 台账去重 + perHour/perDay（toutiao-comment-ledger.jsonl）；
 *   ⑦ dry 优先：dry=true 只预检不真发，也不记账。
 * 本文件不用 && / || / ??（本包编码约定）。
 * ============================================================================
 */
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { readChannels, assertOwnerScope } from '../store.js'
import { resolveHome } from '../douyin.js'
import { classifyCommentSelf, selfSkipReason } from './comment-self.mjs'
import {
  checkPublicComment, recordPublicComment, setGuardHome, repliedTargets,
} from './outbound-guard.mjs'
import { parseGroupId } from '../toutiao-send/page-scripts.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))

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

export function readToutiaoCommentsConfig() {
  const cfg = readChannels()
  const raw = cfg.toutiaoComments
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

let SESSION_REPLIED = 0
export function resetCommentSession() { SESSION_REPLIED = 0 }
export function commentSessionStats() {
  return { used: SESSION_REPLIED, limit: n0(readToutiaoCommentsConfig().perSession, 5) }
}

function errText(error) {
  if (!error) return String(error)
  if (error.message) return String(error.message)
  return String(error)
}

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

function runScript(script, args, homeDirPath, timeoutMs) {
  if (SPAWN_HOOK) return SPAWN_HOOK(script, args, homeDirPath, timeoutMs)
  return new Promise((resolve) => {
    const env = {}
    const keys = Object.keys(process.env)
    for (let i = 0; i < keys.length; i += 1) env[keys[i]] = process.env[keys[i]]
    env.TOUTIAO_HOME = homeDirPath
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

function prepare(request) {
  const cfg = readToutiaoCommentsConfig()
  if (cfg.enabled !== true) {
    return {
      ok: false,
      code: 'COMMENTS_DISABLED',
      error: '头条评论模块没开（toutiaoComments.enabled 默认 false）',
      hint: '在 channels.json 里加 "toutiaoComments": {"enabled": true} 才生效；本轮不会碰浏览器',
    }
  }
  const req = request ? request : {}
  const gate = assertOwnerScope(req.scope, readChannels())
  if (!gate.ok) {
    return { ok: false, code: gate.code, error: gate.error, hint: gate.hint }
  }
  // 头条家目录：显式 toutiaoComments.homeDir > TOUTIAO_HOME > ~/.dsh/toutiao-duty
  const envHome = String(process.env.TOUTIAO_HOME ? process.env.TOUTIAO_HOME : '').trim()
  const homeDirPath = String(cfg.homeDir ? cfg.homeDir : '').trim() ? String(cfg.homeDir) : (envHome ? envHome : path.join(process.env.DSH_HOME ? process.env.DSH_HOME : path.join(process.env.HOME ? process.env.HOME : process.env.USERPROFILE ? process.env.USERPROFILE : '', '.dsh'), 'toutiao-duty'))
  setGuardHome(homeDirPath)
  return { ok: true, cfg, homeDir: homeDirPath }
}

export async function listComments(request) {
  const prep = prepare(request)
  if (!prep.ok) return prep
  const req = request ? request : {}
  const gid = parseGroupId(req.groupId ? req.groupId : req.url ? req.url : '')
  if (!gid) {
    return {
      ok: false, code: 'BAD_GROUP',
      error: '拿不到 group_id（要纯数字 id 或文章/微头条链接）',
      hint: '把文章链接或微头条 id 原样传进来就行',
    }
  }
  const cfg = prep.cfg
  const args = [
    '--group', gid,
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
      hint: '常见原因：登录态失效、浏览器没起、CDP 连不上',
    }
  }
  const j = r.json
  if (j.ok !== true) {
    return {
      ok: false, code: j.code ? j.code : 'LIST_FAILED',
      error: String(j.error ? j.error : '读评论失败'),
      hint: '跑一次 toutiao_comments_list 前先确认 9334 浏览器还开着、mp.toutiao.com 登录态有效',
      output: JSON.stringify(j).slice(0, 1200),
    }
  }
  return {
    ok: true,
    groupId: gid,
    total: n0(j.total, 0),
    n: n0(j.n, 0),
    my: j.my ? j.my : null,
    items: Array.isArray(j.items) ? j.items : [],
    replies: Array.isArray(j.replies) ? j.replies : [],
    chrome: j.chrome ? j.chrome : undefined,
  }
}

export async function replyComment(request) {
  const prep = prepare(request)
  if (!prep.ok) return prep
  const req = request ? request : {}
  const cfg = prep.cfg
  const gid = parseGroupId(req.groupId ? req.groupId : req.url ? req.url : '')
  if (!gid) {
    return { ok: false, code: 'BAD_GROUP', error: '拿不到 group_id', hint: '传纯数字 id 或文章/微头条链接' }
  }
  const text = String(req.text ? req.text : '').trim()
  if (!text) return { ok: false, code: 'EMPTY_TEXT', error: '评论正文是空的', hint: '写点什么再发' }
  const commentId = String(req.commentId ? req.commentId : '').trim()

  // ── 闸 1：会话配额 ────────────────────────────────────────────────
  const limit = n0(cfg.perSession, 5)
  if (SESSION_REPLIED >= limit) {
    return {
      ok: false, code: 'SESSION_QUOTA',
      error: `本次会话已经回了 ${SESSION_REPLIED} 条（上限 ${limit}），别再连发`,
      hint: '重启 DSH（或调 resetCommentSession）后重新计数',
    }
  }

  // ── 闸 2：找出目标评论（传 commentId 时从列表里定位，顺带做自评论判定）──
  let target = null
  let listed = null
  if (commentId) {
    listed = await listComments({
      groupId: gid, max: n0(cfg.maxComments, 20), withReplies: true, scope: req.scope,
    })
    if (!listed.ok) {
      return {
        ok: false, code: 'TARGET_NOT_FOUND',
        error: `定位要回复的评论失败：${listed.error}`,
        hint: '确认 group_id 和 commentId 是同一篇文章的',
      }
    }
    const all = [...listed.items, ...listed.replies]
    for (let i = 0; i < all.length; i += 1) {
      if (String(all[i].cid) === commentId) { target = all[i]; break }
    }
    if (!target) {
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
        error: `文章 ${gid} 的评论里找不到 ${commentId}（可能已被删/折叠，或不在前 ${n0(cfg.maxComments, 20)} 条里）`,
        hint: '传 matchText 用评论内容定位',
      }
    }
    // ── 闸 3：自评论判定（fail-closed）─────────────────────────────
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
    article: gid,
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

  // ── 闸 5：同一线程回过就不再回（台账缓存）──────────────────────────
  if (commentId) {
    const already = repliedTargets()
    if (already.has(commentId)) {
      return {
        ok: false, code: 'ALREADY_REPLIED',
        error: `这条线程（${commentId}）本机已经回过了，别复读`,
        hint: '真要再回，先确认有没有漏回，再清 toutiao-comment-ledger.jsonl',
      }
    }
  }

  const args = ['--group', gid, '--text', text]
  if (commentId) args.push('--reply', commentId)
  if (req.dry === true) args.push('--dry')

  const r = await runScript(path.join(HERE, 'reply.mjs'), args, prep.homeDir, cfg.timeoutMs)
  if (!r.ok) {
    return {
      ok: false, code: r.code,
      error: r.error ? r.error : 'reply.mjs 没输出可解析的 JSON',
      output: `${r.stdout ? r.stdout : ''}${r.stderr ? r.stderr : ''}`.slice(0, 1200),
      hint: '看 output：常见原因是登录态失效或评论端点还没钉死（先 dry）',
    }
  }
  const j = r.json
  if (req.dry !== true) {
    if (j.ok !== true) {
      return {
        ok: false, code: j.code ? j.code : 'REPLY_FAILED',
        error: String(j.error ? j.error : '发评论失败'),
        hint: '短一点、别带链接，分条再发；端点若 404/403 先抓包钉死真实端点',
        output: JSON.stringify(j).slice(0, 1200),
      }
    }
    // ── 闸 6：确认发出（拿到 cid，或 200 没 cid 的 unverified）后记账 ──
    recordPublicComment({
      article: gid,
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
    groupId: gid,
    repliedTo: commentId ? commentId : '(顶层评论)',
    targetNick: targetNick ? targetNick : undefined,
    cid: j.cid ? String(j.cid) : undefined,
    state: j.state ? String(j.state) : undefined,
    sessionUsed: SESSION_REPLIED,
    sessionLimit: limit,
    wouldPost: j.would_post ? j.would_post : undefined,
    chrome: j.chrome ? j.chrome : undefined,
  }
}

export { parseGroupId, classifyCommentSelf, selfSkipReason }

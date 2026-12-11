/**
 * lib/toutiao-send/index.js —— 头条发微头条的工具层入口
 * 开关：channels.json 的 toutiao.enabled === true 才干活（默认关）。
 * 台账复用 toutiao-comments/outbound-guard.mjs（同一个 toutiao-comment-ledger.jsonl，
 * 防发重/超频）。本文件不用 && / || / ??（本包编码约定）。
 */
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { readChannels, assertOwnerScope } from '../store.js'
import { checkPublicComment, recordPublicComment, setGuardHome, guardStats } from '../toutiao-comments/outbound-guard.mjs'
import { homeDir as ttHomeDir, readRuntime } from './paths.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))

export const DEFAULTS = {
  enabled: false,
  maxChars: 1000,
  maxImages: 9,
  perHour: 3,
  perDay: 10,
  dedupeHours: 168,
  bannedWords: '',
  timeoutMs: 180000,
  homeDir: '',
  browser: '',
}

export function readToutiaoConfig() {
  const cfg = readChannels()
  const raw = cfg.toutiao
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
    // 2026-12-10：宿主进程没设 TOUTIAO_CDP_PORT 时，子进程 pickPort 会因 profile 不符跳过 9334，
    // 起一个没登录态的无头浏览器。这里把 runtime.json 记住的端口显式传下去（9334 复用登录态）。
    if (!String(env.TOUTIAO_CDP_PORT ? env.TOUTIAO_CDP_PORT : '').trim()) {
      try {
        const rt = readRuntime()
        const remembered = Number(rt.cdpPort)
        if (Number.isFinite(remembered)) { if (remembered > 0) env.TOUTIAO_CDP_PORT = String(remembered) }
      } catch { /* 读不到就算了 */ }
    }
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
  const cfg = readToutiaoConfig()
  if (cfg.enabled !== true) {
    return {
      ok: false,
      code: 'TOUTIAO_DISABLED',
      error: '头条模块没开（toutiao.enabled 默认 false）',
      hint: '在 channels.json 里加 "toutiao": {"enabled": true} 才生效；本轮不会碰浏览器',
    }
  }
  const req = request ? request : {}
  const gate = assertOwnerScope(req.scope, readChannels())
  if (!gate.ok) {
    return { ok: false, code: gate.code, error: gate.error, hint: gate.hint }
  }
  const envHome = String(process.env.TOUTIAO_HOME ? process.env.TOUTIAO_HOME : '').trim()
  let homeDirPath = ''
  if (String(cfg.homeDir ? cfg.homeDir : '').trim()) homeDirPath = String(cfg.homeDir).trim()
  else if (envHome) homeDirPath = envHome
  else homeDirPath = ttHomeDir()
  setGuardHome(homeDirPath)
  return { ok: true, cfg, homeDir: homeDirPath }
}

export async function sendWeitoutiao(request) {
  const prep = prepare(request)
  if (!prep.ok) return prep
  const req = request ? request : {}
  const cfg = prep.cfg
  const text = String(req.text ? req.text : '').trim()
  if (!text) return { ok: false, code: 'EMPTY_TEXT', error: '微头条正文是空的', hint: '写点什么再发' }

  const images = Array.isArray(req.images) ? req.images.map((s) => String(s ? s : '').trim()).filter(Boolean) : []
  const maxImages = n0(cfg.maxImages, 9)
  if (images.length > maxImages) {
    return { ok: false, code: 'TOO_MANY_IMAGES', error: `图片最多 ${maxImages} 张（传了 ${images.length} 张）` }
  }

  const limit = n0(cfg.perHour, 3)
  const st = guardStats({ perHour: limit, perDay: n0(cfg.perDay, 10) })

  // ── 出站闸（复用评论台账：同一本 toutiao-comment-ledger.jsonl）────────
  const check = checkPublicComment({
    text,
    article: 'weitoutiao',
    target: '',
    maxChars: n0(cfg.maxChars, 1000),
    bannedWords: cfg.bannedWords,
    perHour: n0(cfg.perHour, 3),
    perDay: n0(cfg.perDay, 10),
    dedupeHours: n0(cfg.dedupeHours, 168),
  })
  if (!check.ok) {
    return { ok: false, code: String(check.code ? check.code : 'OUTBOUND_BLOCKED'), error: check.detail, hint: '改文案再发' }
  }

  const args = ['--text', text]
  if (images.length) args.push('--images', images.join(','))
  if (req.dry === true) args.push('--dry')

  const r = await runScript(path.join(HERE, 'publish-weitoutiao.mjs'), args, prep.homeDir, cfg.timeoutMs)
  if (!r.ok) {
    return {
      ok: false, code: r.code,
      error: r.error ? r.error : 'publish-weitoutiao.mjs 没输出可解析的 JSON',
      output: `${r.stdout ? r.stdout : ''}${r.stderr ? r.stderr : ''}`.slice(0, 1200),
      hint: '常见原因：登录态失效、发布端点还没钉死（先 dry）、浏览器没起',
    }
  }
  const j = r.json
  if (req.dry !== true) {
    if (j.ok !== true) {
      return {
        ok: false, code: j.code ? j.code : 'PUBLISH_FAILED',
        error: String(j.error ? j.error : '发微头条失败'),
        hint: '端点 403/404 就先抓包钉死 mp/agw/article/publish_weitoutiao 的真实入参',
        output: JSON.stringify(j).slice(0, 1200),
      }
    }
    recordPublicComment({
      article: 'weitoutiao',
      target: '',
      text,
      cid: j.id ? String(j.id) : '',
      state: j.state ? String(j.state) : '',
      source: 'tool',
    })
  }
  return {
    ok: true,
    dry: req.dry === true,
    text,
    images,
    id: j.id ? String(j.id) : undefined,
    state: j.state ? String(j.state) : undefined,
    http: j.http === undefined ? undefined : Number(j.http),
    quota: st,
    wouldPost: j.would_post ? j.would_post : undefined,
    chrome: j.chrome ? j.chrome : undefined,
  }
}

export { guardStats }

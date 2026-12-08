/**
 * lib/toutiao-send/chrome.mjs —— 头条模块的 CDP 入口（照 douyin-send/chrome.mjs 独立实现）
 * ============================================================================
 * 要点：
 *   ① 端口：TOUTIAO_CDP_PORT 显式指定（例：9334 复用已登录浏览器）→ 扫 9334-9373
 *      且 profile 必须对得上本模块独立 home → 否则找空闲端口起独立浏览器。
 *   ② profile：独立 toutiao-home（~/.dsh/toutiao-duty/chrome-profile），
 *      **不和抖音共用 profile**；只连已登录浏览器的 CDP 端口属于显式复用，不算共用 profile。
 *   ③ 登录态检测：必须用浏览器级 CDP 的 Storage.getCookies 查 sessionid，
 *      页面 document.cookie 读不到 httpOnly 的 sessionid，绝不拿它误判。
 *   ④ 编辑器 iframe：publish 页面把编辑器放在独立 iframe 里，
 *      本文件提供 evInFrame(urlPart, expr) 按 frame 的 executionContext 求值。
 * 本文件不用 && / || / ??（本包编码约定）。
 * ============================================================================
 */
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'

import { homeDir, profileDir, readRuntime, writeRuntime } from './paths.mjs'

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const numOr0 = (v) => { const n = Number(v); if (Number.isFinite(n)) return n; return 0 }

/* ───────────────────── 浏览器查找 ───────────────────── */
const CANDIDATES = () => {
  const out = []
  const env = String(process.env.TOUTIAO_BROWSER ? process.env.TOUTIAO_BROWSER : '').trim()
  if (env) out.push(env)
  if (process.platform === 'win32') {
    const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'],
      process.env.LOCALAPPDATA, 'C:\\Program Files', 'C:\\Program Files (x86)']
    for (const r of roots) {
      if (!r) continue
      out.push(join(r, 'Google', 'Chrome', 'Application', 'chrome.exe'))
      out.push(join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
      out.push(join(r, 'Chromium', 'Application', 'chrome.exe'))
    }
  } else if (process.platform === 'darwin') {
    out.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
    out.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')
  } else {
    out.push('/usr/bin/google-chrome', '/usr/bin/microsoft-edge', '/usr/bin/chromium')
  }
  return out
}

export function findBrowser() {
  for (const p of CANDIDATES()) {
    try { if (p) { if (existsSync(p)) return p } } catch { /* 继续 */ }
  }
  return ''
}

/* ───────────────────── 端口 ───────────────────── */
const portFree = (port) => new Promise((res) => {
  const s = createServer()
  s.once('error', () => res(false))
  s.once('listening', () => s.close(() => res(true)))
  s.listen(port, '127.0.0.1')
})

const cdpAlive = async (port) => {
  try { return (await fetch(`http://127.0.0.1:${port}/json/version`)).ok } catch { return false }
}

export let lastPortDecision = {}

export function sameProfile(a, b) {
  const norm = (v) => String(v == null ? '' : v).trim()
    .replace(/^"+|"+$/g, '')
    .replace(/[\\/]+/g, '\\')
    .replace(/\\+$/, '')
    .toLowerCase()
  const x = norm(a)
  const y = norm(b)
  if (!x) return false
  return x === y
}

export function cmdArg(cmd, name) {
  const m = new RegExp('--' + name + '=(?:"([^"]*)"|(\\S+))').exec(String(cmd == null ? '' : cmd))
  if (!m) return ''
  if (m[1]) return String(m[1])
  if (m[2]) return String(m[2])
  return ''
}

let procCache = { at: 0, rows: [] }
async function browserProcesses() {
  if (Date.now() - procCache.at < 3000) return procCache.rows
  let rows = []
  try {
    if (process.platform === 'win32') {
      const script = [
        "$ErrorActionPreference='SilentlyContinue'",
        "$rows = Get-CimInstance Win32_Process -Filter \"Name='chrome.exe' or Name='msedge.exe'\"",
        "foreach ($r in $rows) { if ($r.CommandLine -and $r.CommandLine -match 'remote-debugging-port=') { $r.ProcessId.ToString() + '|' + $r.CommandLine } }",
      ].join('; ')
      const b64 = Buffer.from(script, 'utf16le').toString('base64')
      const stdout = await new Promise((resolve) => {
        execFile('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', b64],
          { timeout: 8000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
          (err, out) => resolve(String(out ? out : '')))
      })
      rows = stdout.split(/\r?\n/).map((line) => {
        const i = line.indexOf('|')
        if (i < 4) return null
        return { pid: numOr0(line.slice(0, i)), cmd: line.slice(i + 1) }
      }).filter(Boolean)
    } else if (process.platform === 'linux') {
      const pids = readdirSync('/proc').filter((d) => /^\d+$/.test(d))
      for (const pid of pids) {
        try {
          const raw = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
          if (!raw.includes('remote-debugging-port=')) continue
          rows.push({ pid: Number(pid), cmd: raw.replace(/\0/g, ' ') })
        } catch { /* 进程刚退出 */ }
      }
    } else {
      const stdout = await new Promise((resolve) => {
        execFile('ps', ['-Ao', 'pid=,args='], { timeout: 8000, maxBuffer: 8 * 1024 * 1024 },
          (err, out) => resolve(String(out ? out : '')))
      })
      rows = stdout.split(/\r?\n/).filter((l) => l.includes('remote-debugging-port=')).map((line) => {
        const t = line.trim()
        const sp = t.indexOf(' ')
        return { pid: numOr0(t.slice(0, sp)), cmd: sp > 0 ? t.slice(sp + 1) : '' }
      }).filter((r) => r.cmd)
    }
  } catch { rows = [] }
  procCache = { at: Date.now(), rows }
  return rows
}

export async function profileOfPort(port) {
  const want = numOr0(port)
  if (!want) return ''
  const rows = await browserProcesses()
  for (const r of rows) {
    if (Number(cmdArg(r.cmd, 'remote-debugging-port')) !== want) continue
    const dir = cmdArg(r.cmd, 'user-data-dir')
    if (dir) return dir
  }
  return ''
}

export async function pickPort() {
  const decision = { skipped: [] }
  const done = (o) => { lastPortDecision = { ...decision, ...o }; return o.port }
  const forced = numOr0(process.env.TOUTIAO_CDP_PORT)
  if (forced) return done({ forced: true, port: forced, reused: 'forced' })
  const remembered = numOr0(readRuntime().cdpPort)
  if (remembered) {
    if (await cdpAlive(remembered)) {
      const dir = await profileOfPort(remembered)
      if (sameProfile(dir, profileDir())) return done({ port: remembered, reused: 'remembered' })
      decision.skipped.push({ port: remembered, why: dir ? 'foreign-profile' : 'unknown-profile' })
    }
  }
  for (let p = 9334; p <= 9373; p += 1) {
    if (p === remembered) continue
    if (!(await cdpAlive(p))) continue
    const dir = await profileOfPort(p)
    if (!sameProfile(dir, profileDir())) {
      decision.skipped.push({ port: p, why: dir ? 'foreign-profile' : 'unknown-profile' })
      continue
    }
    writeRuntime({ cdpPort: p })
    return done({ port: p, reused: 'scanned' })
  }
  for (let p = 9334; p <= 9373; p += 1) {
    if (await portFree(p)) return done({ port: p, reused: 'fresh' })
  }
  throw new Error('9334-9373 没有可用调试端口')
}

/* ───────────────────── 起浏览器 ───────────────────── */
export async function ensureChrome({ url = 'https://mp.toutiao.com/' } = {}) {
  const port = await pickPort()
  if (await cdpAlive(port)) {
    writeRuntime({ cdpPort: port })
    return { port, status: 'reused' }
  }
  const browser = findBrowser()
  if (!browser) throw new Error('找不到 Chrome / Edge；可用 TOUTIAO_BROWSER 指定完整路径')
  const profile = profileDir()
  mkdirSync(profile, { recursive: true })
  const p = spawn(browser, [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check',
    '--window-size=1440,900', '--lang=zh-CN',
    '--disable-blink-features=AutomationControlled', '--test-type',
    url,
  ], { detached: true, stdio: 'ignore' })
  p.unref()
  for (let i = 0; i < 60; i += 1) {
    if (await cdpAlive(port)) {
      writeRuntime({ cdpPort: port, browser, browserPid: numOr0(p.pid) })
      return { port, status: 'launched' }
    }
    await sleep(500)
  }
  throw new Error(`头条浏览器起来了但 ${port} 连不上 CDP`)
}

/* ───────────────────── 通用 CDP 客户端 ───────────────────── */
async function attachWs(url) {
  const ws = new WebSocket(url)
  let id = 0
  const pend = new Map()
  const subs = new Map()
  const contexts = new Map()
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true })
    ws.addEventListener('error', () => rej(new Error('连不上 CDP WebSocket')), { once: true })
  })
  ws.addEventListener('message', (e) => {
    let m
    try { m = JSON.parse(e.data) } catch { return }
    if (m.id) {
      if (pend.has(m.id)) {
        const pair = pend.get(m.id)
        pend.delete(m.id)
        if (m.error) pair.rej(new Error(JSON.stringify(m.error)))
        else pair.res(m.result)
        return
      }
    }
    if (m.method === 'Runtime.executionContextCreated') {
      const c = m.params.context
      if (c) { if (c.id) contexts.set(c.id, c) }
    }
    if (m.method === 'Runtime.executionContextDestroyed') {
      const cid = m.params.executionContextId
      if (cid) contexts.delete(cid)
    }
    if (m.method) {
      if (subs.size) {
      const set = subs.get(m.method)
        if (set) for (const fn of set) { try { fn(m.params) } catch { /* 订阅方自己的错 */ } }
      }
    }
  })
  const send = (method, params = {}) => new Promise((res, rej) => {
    const mid = ++id
    pend.set(mid, { res, rej })
    ws.send(JSON.stringify({ id: mid, method, params }))
  })
  return {
    send,
    contexts,
    on: (method, fn) => {
      if (!subs.has(method)) subs.set(method, new Set())
      subs.get(method).add(fn)
      return () => { const s = subs.get(method); if (s) s.delete(fn) }
    },
    close: () => { try { subs.clear(); ws.close() } catch { /* 已关 */ } },
  }
}

/** 浏览器级连接：用于 Storage.getCookies（httpOnly sessionid 只能从这里读）。 */
export async function connectBrowser(port) {
  let usePort = numOr0(port)
  if (!usePort) usePort = await pickPort()
  const info = await (await fetch(`http://127.0.0.1:${usePort}/json/version`)).json()
  if (!info.webSocketDebuggerUrl) throw new Error('拿不到浏览器级 WebSocket 地址')
  const c = await attachWs(info.webSocketDebuggerUrl)
  return { ...c, port: usePort }
}

/** 登录态检测：Storage.getCookies 查 sessionid（不读 document.cookie）。 */
export async function checkToutiaoLogin(port) {
  let c = null
  try {
    c = await connectBrowser(port)
    const r = await c.send('Storage.getCookies', {})
    const cookies = r ? (Array.isArray(r.cookies) ? r.cookies : []) : []
    let hit = null
    for (const ck of cookies) {
      if (String(ck.name) !== 'sessionid') continue
      const domain = String(ck.domain ? ck.domain : '')
      if (domain.indexOf('toutiao.com') < 0) continue
      if (!hit) hit = ck
      else {
        if (numOr0(ck.expires) > numOr0(hit.expires)) hit = ck
      }
    }
    if (!hit) {
      return { ok: false, found: false, reason: '浏览器 cookie 库里没有 toutiao.com 的 sessionid', port }
    }
    const expires = Number(hit.expires)
    const nowSec = Date.now() / 1000
    if (expires > 0) {
      if (expires <= nowSec) {
      return {
        ok: false, found: true, expired: true,
        expiresAt: new Date(expires * 1000).toISOString(),
          reason: 'sessionid 已过期', port,
        }
      }
    }
    return {
      ok: true, found: true, expired: false,
      domain: String(hit.domain ? hit.domain : ''),
      expiresAt: expires > 0 ? new Date(expires * 1000).toISOString() : 'session',
      port,
    }
  } catch (e) {
    return { ok: false, error: String(e ? (e.message ? e.message : e) : e), port }
  } finally {
    try { if (c) c.close() } catch { /* ignore */ }
  }
}

export const hasSessionCookie = checkToutiaoLogin

/** 页面级连接：优先 mp.toutiao.com，再 www.toutiao.com。 */
export async function connectPage(port, opts = {}) {
  let usePort = numOr0(port)
  if (!usePort) usePort = await pickPort()
  const o = opts ? opts : {}
  const list = await (await fetch(`http://127.0.0.1:${usePort}/json/list`)).json()
  const pages = list.filter((t) => t.type === 'page')
  const prefer = String(o.prefer ? o.prefer : 'mp.toutiao.com')
  let page = pages.find((t) => String(t.url).includes(prefer))
  if (!page) page = pages.find((t) => String(t.url).includes('toutiao.com'))
  if (!page) page = pages[0]
  if (!page) throw new Error('没有可用的 page target')
  const c = await attachWs(page.webSocketDebuggerUrl)
  await c.send('Page.enable')
  await c.send('Runtime.enable')
  const ev = async (expr) => {
    const r = await c.send('Runtime.evaluate', {
      expression: String(expr), returnByValue: true, awaitPromise: true,
    })
    if (r.exceptionDetails) throw new Error('页面里抛错: ' + JSON.stringify(r.exceptionDetails).slice(0, 240))
    return r.result ? r.result.value : undefined
  }
  /**
   * 在编辑器 iframe 里求值：按 frame URL 关键字从 executionContext 里找。
   * 找不到时返回 null（调用方自己决定报错），绝不退回主页面去误操作。
   */
  const evInFrame = async (urlPart, expr) => {
    const part = String(urlPart ? urlPart : 'mp.toutiao.com')
    let cid = 0
    for (const [id, ctx] of c.contexts.entries()) {
      const u = String(ctx.origin ? ctx.origin : '')
      if (u.indexOf(part) >= 0) { cid = id; break }
      const name = String(ctx.name ? ctx.name : '')
      if (name.indexOf(part) >= 0) { cid = id; break }
    }
    if (!cid) {
      const tree = await c.send('Page.getFrameTree')
      const frames = []
      const walk = (f) => {
        if (!f) return
        frames.push(f.frame)
        const kids = f.childFrames ? f.childFrames : []
        for (const k of kids) walk(k)
      }
      walk(tree.frameTree)
      for (const f of frames) {
        if (String(f.url).indexOf(part) >= 0) {
          if (numOr0(f.id)) {
          // frameId 不等于 contextId；用 Runtime.evaluate 的 contextId=null + frameId 走 CDP 不直接支持，
          // 这里退而求其次：让调用方用主页面脚本通过 contentDocument 访问同源 iframe。
            return null
          }
        }
      }
      return null
    }
    const r = await c.send('Runtime.evaluate', {
      expression: String(expr), contextId: cid, returnByValue: true, awaitPromise: true,
    })
    if (r.exceptionDetails) throw new Error('iframe 里抛错: ' + JSON.stringify(r.exceptionDetails).slice(0, 240))
    return r.result ? r.result.value : undefined
  }
  return { ...c, ev, evInFrame, port: usePort, targetUrl: String(page.url) }
}

export async function openPage(opts = {}) {
  const o = opts ? opts : {}
  const res = await ensureChrome({ url: String(o.url ? o.url : 'https://mp.toutiao.com/') })
  const page = await connectPage(res.port, o)
  return { ...page, status: res.status }
}

/** 让当前标签页导航到指定头条页面并等一会儿。 */
export async function navigate(page, url, waitMs = 5000) {
  await page.send('Page.navigate', { url: String(url) })
  await sleep(Number(waitMs) > 0 ? Number(waitMs) : 5000)
}

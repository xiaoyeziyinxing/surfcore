/**
 * tools/snowluma-login.mjs —— cn SnowLuma + 一cn + cn QQ
 * ============================================================================
 * cn（2026-12-02 读 SnowLuma 2.4.2 cn）：
 *   SnowLuma 靠 hook cn**cn PC 版 QQ cn**cn（不cn）；
 *   OneBot HTTP 3000 / WS 3001 / cn token cn。
 *
 * cn（cn）：
 *   ① cn SnowLuma：cn → cn（cn/下载/cn）→ cn zip
 *   ② cn zip cn C:\SnowLuma（cn下cn，cn不cn下——
 *      EULA cn，cn个cn业cn）
 *   ③ cn launcher.bat（cn，cn）
 *   ④ 等 onebot_<QQ号>.json cn（= QQ cn、hook 挂上）
 *   ⑤ 读 token/cn → 写 channels.json → cn
 *
 * 绝不cn；cn不含 token。
 * cn：{ ok, uin, httpUrl, wsUrl, found, launched, port_alive, written, why? }
 */
import { spawn } from 'node:child_process'
import { readFileSync, readdirSync, existsSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'

const __net = createRequire(import.meta.url)('node:net')
const HOME = homedir()
const INSTALL_DIR = 'C:\\SnowLuma'
const STATE = join(HOME, '.dsh', 'surfcore')

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

/** cn launcher.bat（cn下一cn）。 */
function findLauncherDir(dir) {
  if (existsSync(join(dir, 'launcher.bat'))) return dir
  try {
    const names = readdirSync(dir, { withFileTypes: true })
    for (let i = 0; i < names.length; i++) {
      if (names[i].isDirectory()) {
        const sub = join(dir, names[i].name)
        if (existsSync(join(sub, 'launcher.bat'))) return sub
      }
    }
  } catch (e) { /* 读不cn */ }
  return null
}

/** cn：cn → cn → cn下cn zip。 */
function detectSnowluma() {
  if (existsSync(join(INSTALL_DIR, 'launcher.bat'))) return { dir: INSTALL_DIR, source: 'cn' }
  const bases = [join(HOME, 'Desktop'), join(HOME, 'Downloads'), HOME]
  for (let b = 0; b < bases.length; b++) {
    let names = []
    try { names = readdirSync(bases[b]) } catch (e) { continue }
    for (let i = 0; i < names.length; i++) {
      const n = names[i]
      if (/snowluma/i.test(n) && !/\.zip$/i.test(n)) {
        const d = findLauncherDir(join(bases[b], n))
        if (d) return { dir: d, source: 'cn ' + d }
      }
    }
  }
  for (let b = 0; b < bases.length - 1; b++) {
    let names = []
    try { names = readdirSync(bases[b]) } catch (e) { continue }
    const zips = names.filter((n) => /^snowluma.*\.zip$/i.test(n)).sort()
    if (zips.length) return { zip: join(bases[b], zips[zips.length - 1]), source: 'cn zip ' + zips[zips.length - 1] }
  }
  return null
}

/** cn zip 到 C:\SnowLuma（cn PowerShell Expand-Archive）。 */
function extractZip(zipPath) {
  return new Promise((resolve) => {
    const p = spawn('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
      'Expand-Archive', '-LiteralPath', zipPath, '-DestinationPath', INSTALL_DIR, '-Force',
    ], { windowsHide: true })
    let err = ''
    p.stderr.on('data', (d) => { err += String(d) })
    p.on('close', (code) => resolve({ ok: code === 0, error: err.slice(0, 300) }))
    p.on('error', (e) => resolve({ ok: false, error: String(e && e.message ? e.message : e) }))
  })
}

/** cn config cn onebot_*.json，cn。 */
function findOnebotConfig(configDirs) {
  for (let i = 0; i < configDirs.length; i++) {
    const dir = configDirs[i]
    try {
      const names = readdirSync(dir).filter((n) => /^onebot_\d+\.json$/.test(n))
      if (!names.length) continue
      const name = names[names.length - 1]
      const uin = name.replace(/^onebot_/, '').replace(/\.json$/, '')
      const j = JSON.parse(readFileSync(join(dir, name), 'utf8'))
      const http = ((j.networks && j.networks.httpServers) || [])[0] || {}
      const ws = ((j.networks && j.networks.wsServers) || [])[0] || {}
      return {
        uin,
        httpUrl: 'http://' + (http.host || '127.0.0.1') + ':' + (http.port || 3000),
        wsUrl: 'ws://' + (ws.host || '127.0.0.1') + ':' + (ws.port || 3001),
        accessToken: String(http.accessToken || ''),
      }
    } catch (e) { continue }
  }
  return null
}

/** TCP cn。 */
async function portAlive(port, host) {
  return new Promise((resolve) => {
    try {
      const s = __net.connect({ host: host || '127.0.0.1', port }, () => { s.end(); resolve(true) })
      s.on('error', () => resolve(false))
      s.setTimeout(900, () => { try { s.destroy() } catch (e) {} resolve(false) })
    } catch (e) { resolve(false) }
  })
}

let out = { ok: false, uin: '', httpUrl: '', wsUrl: '' }
try {
  // ① cn
  let det = detectSnowluma()
  if (det && det.zip) {
    out.found = det.source
    const ex = await extractZip(det.zip)
    if (!ex.ok) {
      out.why = 'cn：' + (ex.error ? ex.error : 'Expand-Archive cn 0')
      process.stdout.write(JSON.stringify(out) + '\n')
      process.exit(0)
    }
    det = detectSnowluma()
  }
  if (!det || !det.dir) {
    out.why = 'cn SnowLuma：cn下载 zip，cn「下载」或「cn」cn，cn一cn（cn不cn下）'
    process.stdout.write(JSON.stringify(out) + '\n')
    process.exit(0)
  }
  out.found = det.source
  const dir = det.dir
  const configDirs = [join(dir, 'config'), join(INSTALL_DIR, 'config')]

  // ② cn（detached，cn）
  try {
    const child = spawn('cmd.exe', ['/c', 'start', '""', join(dir, 'launcher.bat')], {
      cwd: dir, detached: true, stdio: 'ignore', windowsHide: false,
    })
    child.unref()
    out.launched = true
  } catch (e) {
    out.launched = false
    out.why = 'cn：' + String(e && e.message ? e.message : e)
    process.stdout.write(JSON.stringify(out) + '\n')
    process.exit(0)
  }

  // ③ 等 onebot_<QQ号>.json cn（= QQ cn、hook 挂上），cn 5 cn
  const deadline = Date.now() + 300000
  let cfg = null
  while (Date.now() < deadline) {
    cfg = findOnebotConfig(configDirs)
    if (cfg && cfg.accessToken) break
    await sleep(2000)
  }
  if (!cfg || !cfg.accessToken) {
    out.ok = false
    out.why = '5 cn QQ cn：cn PC 版 QQ cn上（SnowLuma cn QQ cn），cn'
    process.stdout.write(JSON.stringify(out) + '\n')
    process.exit(0)
  }

  out.uin = cfg.uin
  out.httpUrl = cfg.httpUrl
  out.wsUrl = cfg.wsUrl
  out.accessToken = cfg.accessToken

  // ④ 探 OneBot HTTP cn
  const port = Number((cfg.httpUrl.match(/:(\d+)/) || [])[1] || 3000)
  let alive = false
  for (let i = 0; i < 30; i++) {
    alive = await portAlive(port)
    if (alive) break
    await sleep(1000)
  }
  out.port_alive = alive

  // ⑤ 写 channels.json（cn）
  try {
    mkdirSync(STATE, { recursive: true })
    const file = join(STATE, 'channels.json')
    let store = { channels: {} }
    if (existsSync(file)) {
      try { store = JSON.parse(readFileSync(file, 'utf8')) } catch (e) { store = { channels: {} } }
    }
    if (!store.channels) store.channels = {}
    if (!store.channels.qq) store.channels.qq = {}
    Object.assign(store.channels.qq, {
      enabled: true,
      httpUrl: cfg.httpUrl,
      wsUrl: cfg.wsUrl,
      accessToken: cfg.accessToken,
      homeDir: dir,
      source: 'snowluma-config',
    })
    writeFileSync(file, JSON.stringify(store, null, 2), 'utf8')
    out.written = true
  } catch (e) {
    out.written = false
    out.why = '写 channels.json cn：' + String(e && e.message ? e.message : e)
  }

  out.ok = !!out.written
} catch (e) {
  out.ok = false
  out.why = String(e && e.message ? e.message : e)
}

// cn JSON（cn，不cn）
const safe = { ok: out.ok, uin: out.uin, httpUrl: out.httpUrl, wsUrl: out.wsUrl,
  found: out.found, launched: out.launched, port_alive: out.port_alive,
  written: out.written, why: out.why }
process.stdout.write(JSON.stringify(safe) + '\n')
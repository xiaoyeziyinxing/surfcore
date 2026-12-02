/**
 * tools/snowluma-login.mjs —— 一键启动 SnowLuma，等主人扫码登录，然后自动绑定 QQ
 * ============================================================================
 * 背景（2026-12-02 读 SnowLuma 2.4.2 源码确认）：
 *   SnowLuma 启动时就调用 loadOneBotConfig(uin, { persistDefaults: true })，
 *   自动把 OneBot HTTP 3000 / WS 3001 / 随机 token 写进 config/onebot_<QQ号>.json。
 *   ——所以「启用 OneBot + 生成 token」是 SnowLuma 自动做的，不用手动。
 *   真正要人工的只有：①下载解压（EULA 不许自动部署）②扫码登录。
 *   SnowLuma 的工作方式：hook 注入**已登录的 PC 版 QQ 客户端**（不是扫码！）；
 *   OneBot 3000/3001/token 由它启动时自动生成。人工步骤只有：装好 PC 版 QQ 并登录 + 启动 SnowLuma。
 *   本脚本负责：启动 SnowLuma → 等 onebot 配置出现（= QQ 客户端已登录）→ 写 channels.json → 验活。
 *
 * 绝不替主人输入账号密码，只开窗口、等人登录、读结果。
 *
 * 输出：{ ok, uin, httpUrl, wsUrl, written, why? }
 */
import { spawn } from 'node:child_process'
import { readFileSync, readdirSync, existsSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const LAUNCHER = 'C:\\SnowLuma\\launcher.bat'
const CONFIG_DIR = 'C:\\SnowLuma\\config'
const STATE = join(homedir(), '.dsh', 'surfcore')

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

/** 等 config 目录里出现 onebot_*.json，返回最新的那份。 */
function findOnebotConfig() {
  try {
    const names = readdirSync(CONFIG_DIR).filter((n) => /^onebot_\d+\.json$/.test(n))
    if (!names.length) return null
    // 取最近修改的
    names.sort((a, b) => {
      const ta = readFileSync(join(CONFIG_DIR, a), 'utf8')
      const tb = readFileSync(join(CONFIG_DIR, b), 'utf8')
      return tb.length - ta.length
    })
    const name = names[0]
    const uin = name.replace(/^onebot_/, '').replace(/\.json$/, '')
    const j = JSON.parse(readFileSync(join(CONFIG_DIR, name), 'utf8'))
    const http = ((j.networks && j.networks.httpServers) || [])[0] || {}
    const ws = ((j.networks && j.networks.wsServers) || [])[0] || {}
    return {
      uin,
      httpUrl: 'http://' + (http.host || '127.0.0.1') + ':' + (http.port || 3000),
      wsUrl: 'ws://' + (ws.host || '127.0.0.1') + ':' + (ws.port || 3001),
      accessToken: String(http.accessToken || ''),
    }
  } catch (e) {
    return null
  }
}

/** 探端口活没活。 */
async function portAlive(port, host) {
  return new Promise((resolve) => {
    try {
      const net = requireNet()
      const s = net.connect({ host: host || '127.0.0.1', port }, () => { s.end(); resolve(true) })
      s.on('error', () => resolve(false))
      s.setTimeout(900, () => { try { s.destroy() } catch (e) {} resolve(false) })
    } catch (e) { resolve(false) }
  })
}
function requireNet() {
  // ESM 里用 createRequire 拿 node:net
  return __net
}
import { createRequire } from 'node:module'
const __net = createRequire(import.meta.url)('node:net')

let out = { ok: false, uin: '', httpUrl: '', wsUrl: '' }
try {
  if (!existsSync(LAUNCHER)) {
    out.why = '没找到 C:\\SnowLuma\\launcher.bat——先从 SnowLuma 官方渠道下载解压到 C:\\SnowLuma（许可不允许本工具代装）'
    process.stdout.write(JSON.stringify(out) + '\n')
    process.exit(0)
  }

  // ① 起可见 SnowLuma 窗口（detached，不受本脚本退出影响）
  try {
    const child = spawn('cmd.exe', ['/c', 'start', '""', LAUNCHER], {
      cwd: 'C:\\SnowLuma', detached: true, stdio: 'ignore', windowsHide: false,
    })
    child.unref()
    out.launched = true
  } catch (e) {
    out.launched = false
    out.why = '启动 SnowLuma 失败：' + String(e && e.message ? e.message : e)
  }

  // ③ 轮询等 onebot_*.json 出现（最多 5 分钟，主人扫码登录）
  const deadline = Date.now() + 300000
  let cfg = null
  while (Date.now() < deadline) {
    cfg = findOnebotConfig()
    if (cfg && cfg.accessToken) break
    await sleep(2000)
  }
  if (!cfg || !cfg.accessToken) {
    out.ok = false
    out.why = '5 分钟内没等到 QQ 登录：SnowLuma 靠注入已登录的 PC 版 QQ 工作——请先把 PC 版 QQ 登录上（黑控制台窗口是 SnowLuma 的日志，不用管它），登录后配置会自动生成'
    process.stdout.write(JSON.stringify(out) + '\n')
    process.exit(0)
  }

  out.uin = cfg.uin
  out.httpUrl = cfg.httpUrl
  out.wsUrl = cfg.wsUrl
  out.accessToken = cfg.accessToken

  // ③ 等 HTTP 端口活
  const port = Number((cfg.httpUrl.match(/:(\d+)/) || [])[1] || 3000)
  let alive = false
  for (let i = 0; i < 30; i++) {
    alive = await portAlive(port)
    if (alive) break
    await sleep(1000)
  }
  out.port_alive = alive

  // ④ 写 channels.json（只写通道层，不碰别处）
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
      homeDir: 'C:\\SnowLuma',
      source: 'snowluma-config',
    })
    writeFileSync(file, JSON.stringify(store, null, 2), 'utf8')
    out.written = true
  } catch (e) {
    out.written = false
    out.why = '写 channels.json 失败：' + String(e && e.message ? e.message : e)
  }

  out.ok = !!out.written
} catch (e) {
  out.ok = false
  out.why = String(e && e.message ? e.message : e)
}

// 输出不带 token（凭据只写文件）
const safe = { ok: out.ok, uin: out.uin, httpUrl: out.httpUrl, wsUrl: out.wsUrl,
  launched: out.launched,
  port_alive: out.port_alive, written: out.written,
  token_written: !!out.accessToken, why: out.why }
process.stdout.write(JSON.stringify(safe) + '\n')
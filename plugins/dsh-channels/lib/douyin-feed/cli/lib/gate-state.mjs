/**
 * lib/douyin-feed/gate-state.mjs —— 页面闸门判定（阶段 B，照抄 dsh-douyin-watch/lib/gate-state.mjs）
 * ============================================================================
 * 四类坏法分开：verify/login 必须主人处理（永不过期）；rate 冷却 10 分钟；unknown 短冷却 2 分钟。
 * 判据一个字不改：只认看得见的滑块/明确验证页，拿不准一律 unknown，绝不误报验证码。
 * 本文件不用 && / || / ??（本包编码约定）。
 * ============================================================================
 */

export const GATE = {
  OK: 'ok',
  VERIFY: 'verify',
  LOGIN: 'login',
  RATE: 'rate',
  UNKNOWN: 'unknown',
}

export const NEEDS_OWNER = new Set([GATE.VERIFY, GATE.LOGIN])
export const COOLDOWN_MS = { [GATE.RATE]: 10 * 60e3, [GATE.UNKNOWN]: 2 * 60e3 }

const trim = (v) => String(v == null ? '' : v).trim()
const head = (body) => trim(body).slice(0, 400)

const LOGIN_RE = /扫码登录|密码登录|验证码登录|登录后查看|立即登录|登录已过期|登录已失效/
const VERIFY_TITLE_RE = /验证码中间页|安全验证|二次验证|请完成验证|验证中|验证失败/
const VERIFY_TEXT_RE = /拖动滑块|请完成下方验证|请完成验证|按住左边滑块/

/** 判定一次页面/接口回包的真实状态。 */
export function classifyPageState(s = {}) {
  const title = trim(s.title)
  const body = head(s.bodyText)
  const http = Number(s.httpStatus) || 0
  const code = trim(s.code)
  const msgs = Number(s.messageCount) || 0

  if (http === 429 || code === 'rate_limited' || /请求过于频繁|操作太频繁|稍后再试/.test(body)) {
    return { kind: GATE.RATE, evidence: http === 429 ? '接口返回 429' : '页面/接口提示请求频繁' }
  }
  if (s.verifyVisible === true) {
    return { kind: GATE.VERIFY, evidence: '页面上有一个看得见的验证码框（尺寸够大、在视口里）' }
  }
  if (code === 'verify_required') {
    return { kind: GATE.VERIFY, evidence: '扫描脚本报 verify_required' }
  }
  if (VERIFY_TITLE_RE.test(title)) {
    return { kind: GATE.VERIFY, evidence: '页签标题是「' + title + '」' }
  }
  if (!msgs && VERIFY_TEXT_RE.test(body)) {
    return { kind: GATE.VERIFY, evidence: '页面正文要求拖动滑块完成验证' }
  }
  if (!msgs && LOGIN_RE.test(body)) {
    return { kind: GATE.LOGIN, evidence: '页面出现登录入口，且一条聊天都读不到' }
  }
  const bodyLen = trim(s.bodyText).length
  if (!msgs && title === '') {
    return { kind: GATE.UNKNOWN, evidence: '页签没有标题、聊天 0 条（正文 ' + bodyLen + ' 字）⇒ 页面没渲染出来' }
  }
  if (!msgs && bodyLen < 20) {
    return { kind: GATE.UNKNOWN, evidence: '页面没内容（标题「' + title + '」、正文 ' + bodyLen + ' 字）' }
  }
  if (code === 'page_not_loaded') {
    return { kind: GATE.UNKNOWN, evidence: '脚本报页面没加载出来' }
  }
  return { kind: GATE.OK, evidence: '' }
}

/** 这次判定之后，插件该怎么走。 */
export function decideGate({ verdict, now = Date.now() } = {}) {
  const kind = (verdict && verdict.kind) || GATE.UNKNOWN
  const evidence = (verdict && verdict.evidence) || ''
  if (kind === GATE.OK) return { action: 'clear', kind, needsOwner: false, retryAt: null, reason: '' }
  if (NEEDS_OWNER.has(kind)) {
    return { action: 'block', kind, needsOwner: true, retryAt: null, reason: evidence }
  }
  const ms = COOLDOWN_MS[kind] || COOLDOWN_MS[GATE.UNKNOWN]
  return { action: 'cooldown', kind, needsOwner: false, retryAt: now + ms, reason: evidence }
}

/** 现在能不能动手 */
export function gateAllows(gate, now = Date.now()) {
  if (!gate || !gate.kind || gate.kind === GATE.OK) return true
  if (NEEDS_OWNER.has(gate.kind)) return false
  return now >= Number(gate.retryAt || 0)
}

/** 冷却类闸门已经过期该摘掉了 */
export function gateExpired(gate, now = Date.now()) {
  if (!gate || !gate.kind || gate.kind === GATE.OK) return false
  if (gate.needsOwner || NEEDS_OWNER.has(gate.kind)) return false
  return now >= Number(gate.retryAt || 0)
}

export function isDouyinUrl(href) {
  return /^https?:\/\/([^/]+\.)?douyin\.com(\/|$)/i.test(String(href || ''))
}

export function gateText(gate) {
  if (!gate || !gate.kind || gate.kind === GATE.OK) return ''
  if (gate.kind === GATE.VERIFY) return '需要你过验证码：在有头窗口里把滑块划一次，再恢复自动刷'
  if (gate.kind === GATE.LOGIN) return '登录态失效了：在有头窗口里重新登录一次，再恢复自动刷'
  if (gate.kind === GATE.RATE) return '被限流了，先歇到 ' + new Date(Number(gate.retryAt || 0)).toLocaleTimeString(undefined, { hour12: false }) + ' 再自动继续'
  return '页面状态没看懂，先停一会儿：' + (gate.reason || '（没拿到原因）')
}

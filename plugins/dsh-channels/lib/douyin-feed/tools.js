/**
 * lib/douyin-feed/tools.mjs —— 自动刷 runtime 工具注册（阶段 B）
 * 注册 douyin_feed_status / douyin_feed_tick 两个工具，douyinComments.autoWatch===true 才注册。
 * 本文件不用 && / || / ??（本包编码约定）。
 */
import { feedStatus, runFeedTick } from './index.js'
// 通知互动（阶段 C）：复用 startAutoWatch 的同一个 tick，不另起定时器。
import { runNotifyTick, notifyStatus, commitNotifyReply } from './notify.mjs'

const TEXT = (text) => [{ type: 'text', text }]
function errText(e) {
  if (!e) return String(e)
  if (e.message) return String(e.message)
  return String(e)
}

/** @returns {{ok:boolean, registered:string[], errors:string[]}} */
export function registerDouyinFeedTools(ctx) {
  const registered = []
  const errors = []
  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function') {
    return { ok: false, registered, errors: ['ctx.tools.register 不可用'] }
  }
  const reg = (spec) => {
    try { ctx.tools.register(spec); registered.push(spec.name) }
    catch (e) { errors.push(spec.name + ': ' + errText(e)) }
  }

  reg({
    name: 'douyin_feed_status',
    description: '看抖音自动刷模块的当前配置与开关状态（阶段 B）。autoWatch 默认关。',
    parameters: {},
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, autoWatch: { type: 'boolean' } } },
      render: (_a, v) => {
        if (!v) return TEXT('读不到自动刷状态')
        return TEXT('自动刷：' + (v.autoWatch ? '开' : '关') + '；方式=' + String(v.when)
          + '；日额=' + String(v.perDay) + '；今天=' + String(v.today))
      },
    },
    async execute() { return feedStatus() },
  })

  reg({
    name: 'douyin_feed_tick',
    description: '手动跑一轮自动刷（刷推荐流→选片→看片→挑评论）。autoWatch 开着才干活；dry 只选片不记账。',
    parameters: {
      dry: { type: 'boolean', description: '只选片、不给候选评论、不记账' },
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, code: { type: 'string' }, aweme: { type: 'string' } } },
      render: (_a, v) => {
        if (!v) return TEXT('自动刷没返回')
        if (v.ok !== true) {
          return TEXT('[' + String(v.code || 'SKIP') + '] ' + (v.skipped ? '本轮跳过（闸门未放行）' : String(v.error || '失败')))
        }
        return TEXT('选到 ' + String(v.pickedCount) + ' 条；本片 ' + String(v.aweme)
          + '；待回评论 ' + String(v.targets ? v.targets.length : 0) + ' 条'
          + (v.say ? '（带转写 ' + String(v.say.length) + ' 字）' : ''))
      },
    },
    async execute(args) {
      const a = args ? args : {}
      const r = await runFeedTick({ dry: a.dry === true })
      return {
        ok: r.ok === true, code: r.code ? String(r.code) : undefined,
        skipped: r.skipped === true, aweme: r.aweme ? String(r.aweme) : undefined,
        title: r.title ? String(r.title) : undefined,
        url: r.url ? String(r.url) : undefined,
        pickedCount: Number(r.pickedCount) || 0,
        targets: Array.isArray(r.targets) ? r.targets : [],
        prompt: r.prompt ? String(r.prompt) : undefined,
        say: r.say ? String(r.say) : undefined,
        quota: r.quota ? r.quota : undefined,
        error: r.error ? String(r.error) : undefined,
      }
    },
  })

  // 通知互动（阶段 C）：状态 + 手动跑一轮通知扫描。notify 默认关，跟 autoWatch 同一开关族。
  reg({
    name: 'douyin_notify_status',
    description: '看抖音通知互动的开关状态（阶段 C）。notify 默认关，需 enabled+autoWatch+notify 三者全开才跑。',
    parameters: {},
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, notify: { type: 'boolean' } } },
      render: (_a, v) => {
        if (!v) return TEXT('读不到通知互动状态')
        const on = v.notify === true
        return TEXT('通知互动：' + (on ? '开' : '关') + '；扫描间隔=' + String(v.scanMinutes)
          + ' 分；筛类型=' + String(v.types) + '；待提醒去重=' + String(v.announced) + ' 条')
      },
    },
    async execute() { return notifyStatus() },
  })

  reg({
    name: 'douyin_notify_tick',
    description: '手动跑一轮通知互动（拉通知→筛 31/45→自评论/去重/闸门→产出回评提示）。notify 开着才干活。',
    parameters: {
      dry: { type: 'boolean', description: '只扫描不投递提示' },
      force: { type: 'boolean', description: '忽略扫描间隔节流，强制跑一轮' },
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, code: { type: 'string' } } },
      render: (_a, v) => {
        if (!v) return TEXT('通知互动没返回')
        if (v.ok !== true) {
          const code = v.code ? String(v.code) : 'SKIP'
          const why = v.skipped ? '本轮跳过（闸门/节流未放行）' : String(v.error ? v.error : '失败')
          return TEXT('[' + code + '] ' + why)
        }
        return TEXT('通知 ' + String(v.notices) + ' 条；筛出 31/45 共 ' + String(v.candidates)
          + ' 条；待回 ' + String(v.pickedCount) + ' 条；自评论拦 ' + String(v.selfBlocked ? v.selfBlocked.length : 0) + ' 条')
      },
    },
    async execute(args) {
      const a = args ? args : {}
      const r = await runNotifyTick({ dry: a.dry === true, forceScan: a.force === true })
      const nn = Number(r.notices)
      const nc = Number(r.candidates)
      const np = Number(r.pickedCount)
      return {
        ok: r.ok === true, code: r.code ? String(r.code) : undefined,
        skipped: r.skipped === true, notices: Number.isFinite(nn) ? nn : 0,
        candidates: Number.isFinite(nc) ? nc : 0, pickedCount: Number.isFinite(np) ? np : 0,
        selfBlocked: Array.isArray(r.selfBlocked) ? r.selfBlocked : [],
        prompt: r.prompt ? String(r.prompt) : undefined,
        error: r.error ? String(r.error) : undefined,
      }
    },
  })

  return { ok: errors.length === 0, registered, errors }
}

/**
 * 宿主 tick 包装：每 N 分钟同一循环里跑两件事 —— ① 自动刷选片（阶段 B）
 * ② 通知互动（阶段 C，notify 子开关控制）。autoWatch 关着时整个 tick 直接跳过。
 * 不另起定时器：避免两个循环同时摸浏览器产生竞态（照抄 watch 复用私信循环的思路）。
 */
export function startAutoWatch(log) {
  const cfg = feedStatus()
  if (cfg.autoWatch !== true) return () => {}
  let busy = false
  const state = notifyStatus()
  const notifyOn = state.notify === true
  const ms = Math.max(1, Number(cfg.tickMinutes) || 1) * 60000
  const timer = setInterval(async () => {
    if (busy) return
    busy = true
    try {
      const r = await runFeedTick()
      if (r.ok === true && typeof log === 'function') {
        log('自动刷：选到 ' + r.aweme + '，待回 ' + (r.targets ? r.targets.length : 0) + ' 条'
          + (r.say ? '（带转写 ' + String(r.say.length) + ' 字）' : ''))
      }
    } catch (e) {
      if (typeof log === 'function') log('自动刷 tick 失败：' + errText(e))
    } finally {
      busy = false
    }
    // 通知互动：同一 tick 的第二步，notify 开着才做；节流由 notify.mjs 内部负责。
    if (notifyOn) {
      try {
        const nr = await runNotifyTick()
        if (nr.ok === true && nr.needReply === true && typeof log === 'function') {
          log('通知互动：待回 ' + String(nr.pickedCount) + ' 条（31/45，已过自评论/去重/闸门）')
        }
      } catch (e) {
        if (typeof log === 'function') log('通知互动 tick 失败：' + errText(e))
      }
    }
  }, ms)
  return () => clearInterval(timer)
}

/** agent 回评通知后调用：走阶段 A 的 replyComment（双闸）。 */
export { commitNotifyReply }

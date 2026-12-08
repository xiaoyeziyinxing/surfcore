#!/usr/bin/env node
/**
 * lib/douyin-comments/reply.mjs —— 在评论区发评论 / 回复某条评论（CLI，由工具层 spawn）
 * ============================================================================
 * 从 dsh-douyin-watch/tools/comment-api.mjs 搬入（2026-12-05 阶段 A）并收窄：
 *   · 去掉 @ mention 支持（阶段 A 用不上，要的时候从 watch 原文件里抄回来）；
 *   · 去掉 Python 签名器找回 cid 的兜底（可选依赖，不装报"probe_not_installed"）——
 *     服务端回 200 却没给 cid 时如实报 unverified，由工具层记账防重发。
 *
 * 为什么是"页面里 fetch"这一条路（watch 三种都实测过）：
 *   ① 点评论区 UI      → 能发，但抖音会弹**短信验证**（要主人给码）
 *   ② Python 自己签名 POST → HTTP 403（写接口要强签名，外部补不齐）
 *   ③ ⭐ 在无头页面的上下文里 fetch → HTTP 200，不弹验证（页面自己把签名补齐）
 *
 * 用法（工具层会这么调）:
 *   node reply.mjs --aweme <视频id> --text "..." [--reply <根评论cid>] [--reply-to-reply <子评论cid>] [--dry]
 *
 * 输出一行 JSON：{ ok, http, cid, verified?, reply_to, reply_to_reply?, landed?, land_note?,
 *                  state?('unverified'), aweme_id, text_sent, chrome, error?, head? }
 *
 * 本文件不用 && / || / ??（本包编码约定）。
 * ============================================================================
 */
import { openPage, sleep } from '../douyin-send/chrome.mjs'
import { buildReplyJs, buildVideoStateJs } from './page-scripts.mjs'

function argOf(k, d) {
  const i = process.argv.indexOf(k)
  if (i >= 0) {
    const v = process.argv[i + 1]
    if (v === undefined) return d
    return v
  }
  return d
}

const AWEME = String(argOf('--aweme', '')).trim()
const REPLY = String(argOf('--reply', '')).trim()
// 回「子评论」时必须分开传两个 id：
//   reply_id            = 顶层评论（根）
//   reply_to_reply_id   = 你要回的那条子评论
//   两者都填子评论 cid 时接口照样返回 cid，但**服务端不落点**（watch 2026-10-25 实测）。
const REPLY_TO_REPLY = String(argOf('--reply-to-reply', '')).trim()
const TEXT = String(argOf('--text', '')).trim()
const DRY = process.argv.includes('--dry')

const em = (e) => {
  if (e) {
    if (e.message) return String(e.message)
  }
  return String(e)
}

function out(o) {
  const okFlag = o.ok === true
  process.stdout.write(`${JSON.stringify(o)}\n`)
  if (okFlag) process.exitCode = 0
  else process.exitCode = 1
}

const withTimeout = (p, ms, label) => Promise.race([
  p,
  new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} 超时 ${Math.round(ms / 1000)}s`)), ms)),
])

async function main() {
  if (!/^\d{5,30}$/.test(AWEME)) { out({ ok: false, error: '缺/错 --aweme' }); return }
  if (!TEXT) { out({ ok: false, error: '正文是空的' }); return }
  if (TEXT.length > 500) { out({ ok: false, error: `正文太长（${TEXT.length} 字），抖音评论放不下` }); return }
  if (REPLY) {
    if (!/^\d{5,30}$/.test(REPLY)) { out({ ok: false, error: '错 --reply（要数字评论 cid）' }); return }
  }
  if (REPLY_TO_REPLY) {
    if (!/^\d{5,30}$/.test(REPLY_TO_REPLY)) { out({ ok: false, error: '错 --reply-to-reply（要数字子评论 cid）' }); return }
  }

  let c = null
  try {
    c = await openPage()
    const chromed = c.status

    // 🔴 无头 Chrome 的 UA 带 HeadlessChrome：抖音的**写接口**对它回 200 + 空 body
    //    （看起来成功、其实没发出去）。chrome.mjs 的 connectPage 已盖过一次，这里再盖一次兜底。
    try {
      const rawUa = String(await c.ev('navigator.userAgent'))
      if (/HeadlessChrome/i.test(rawUa)) {
        const realUA = rawUa.replace(/HeadlessChrome/g, 'Chrome').replace(/\sHeadless/g, '')
        await c.send('Network.enable')
        await c.send('Network.setUserAgentOverride', { userAgent: realUA, acceptLanguage: 'zh-CN,zh;q=0.9', platform: 'Win32' })
        await sleep(300)
      }
    } catch { /* 覆盖失败也照旧尝试 */ }

    // 必须站在 douyin.com 上，相对路径 fetch 才带得上 cookie / 页面签名器
    let cur = String(await c.ev('location.href'))
    if (!cur.includes('douyin.com')) {
      await c.send('Page.navigate', { url: 'https://www.douyin.com/' })
      await sleep(6000)
    }
    // ⚠️ 先导航到目标视频页再发（写接口在视频页上下文里才稳）。
    //    watch 2026-10-24 的真实链路：/chat → /video/<aweme> 这一跳**会触发验证码滑块**；
    //    人手工划过了导航才真的落地，写接口才返回 cid；
    //    没人过 = 页面被拦在验证页，发布接口回 200 + 空 body 或 403。
    //    所以下面要**检测是否被验证拦住**并如实报错，不许静默重试五次。
    cur = String(await c.ev('location.href'))
    if (!cur.includes(`/video/${AWEME}`)) {
      await c.send('Page.navigate', { url: `https://www.douyin.com/video/${AWEME}` })
      await sleep(6000)
    }
    try {
      let st = {}
      const p = JSON.parse(String(await withTimeout(c.ev(buildVideoStateJs()), 15000, '探页面状态')))
      if (p) st = p
      if (st.verify === true) {
        try { c.close() } catch { /* ignore */ }
        await sleep(200)
        out({
          ok: false,
          code: 'verify_required',
          error: '被验证码拦住：跳视频页会触发滑块，需要人工在**有头窗口**里划一次（设置页 → 维护 →「切有头 + 触发验证」），过了再重试',
          href: st.href,
          chrome: chromed,
        })
        return
      }
    } catch { /* 检测本身失败就继续（别因为探测失败就不发） */ }

    // 🔒 页面脚本的变量只从 ENV 一个对象注入。
    //    watch 2026-10-25 的事故：Node 侧加了参数、页面模板里忘了同步注入，
    //    结果所有回评在页面里抛 ReferenceError（fetch 都没发出去）。
    //    写成一个大对象就没法"忘一个"。
    const js = buildReplyJs({ aweme: AWEME, reply: REPLY, replyToReply: REPLY_TO_REPLY, text: TEXT, dry: DRY })

    // 先在 Node 侧编译一遍页面脚本：语法错能在这里发现，不用等页面抛
    try { new Function(js) } catch (e) {
      out({ ok: false, error: `页面脚本语法错误（没发出去）：${em(e)}` })
      return
    }

    let raw = ''
    try {
      raw = await withTimeout(c.ev(js), 90000, '发评论')
    } catch (e) {
      // 页面里抛的错会走到这里 —— 原样报出来，别翻译成"发送失败"
      out({
        ok: false,
        error: `页面脚本执行失败（请求没发出去）：${em(e)}`,
        hint: '这类错误通常是注入变量缺失/名字写错，属于代码问题，不是风控',
        chrome: chromed,
      })
      return
    }

    let res = null
    try { res = JSON.parse(String(raw)) } catch { res = null }
    if (!res) {
      out({ ok: false, error: '页面没返回可解析结果', raw: String(raw).slice(0, 400), chrome: chromed })
      return
    }

    // --dry：把将要 POST 的请求体原样打出来（真的没发）
    if (DRY) {
      out({
        ok: true, dry: true, aweme_id: AWEME,
        reply_to: REPLY ? REPLY : '(顶层评论)',
        reply_to_reply: REPLY_TO_REPLY ? REPLY_TO_REPLY : undefined,
        len: TEXT.length,
        would_post: res.dry ? res.dry : undefined,
        chrome: chromed,
      })
      return
    }

    const cid = String(res.cid ? res.cid : '')
    const httpRaw = Number(res.http)
    const http = Number.isFinite(httpRaw) ? httpRaw : 0
    // 🔴 watch 2026-10-28 事故补丁：服务端回 200 却没给 cid 时**不要直接判失败**。
    //   那天就是因为报「没拿到 cid」→ 当成失败重发了一次 → 两条一模一样的回复。
    //   这里如实标 unverified；工具层拿到 unverified 也会**记账**（去重闸挡住同一句重发）。
    const unverified = http === 200 ? (cid ? false : true) : false
    const ok = http === 200
    const landed = res.landed === undefined ? undefined : (res.landed === true)
    out({
      ok,
      http,
      cid: cid ? cid : undefined,
      state: unverified ? 'unverified' : undefined,
      verified: unverified ? undefined : true,
      reply_to: REPLY ? REPLY : '(顶层评论)',
      reply_to_reply: REPLY_TO_REPLY ? REPLY_TO_REPLY : undefined,
      landed: landed === undefined ? undefined : landed,
      land_note: res.land_note ? res.land_note : undefined,
      aweme_id: AWEME,
      len: TEXT.length,
      text_sent: res.text ? res.text : TEXT,
      chrome: chromed,
      status_code: res.status_code === null ? undefined : res.status_code,
      error: ok ? undefined : (res.error ? res.error : `发评论失败（http=${http}）`),
      head: ok ? undefined : String(res.head ? res.head : '').slice(0, 300),
      parse_error: res.parse_error ? res.parse_error : undefined,
    })
  } catch (e) {
    out({ ok: false, error: em(e) })
  } finally {
    try { if (c) c.close() } catch { /* ignore */ }
    await sleep(200) // 等 WebSocket 真正关掉再退出，否则 libuv 会断言
  }
}

main().catch((e) => {
  out({ ok: false, error: em(e) })
})

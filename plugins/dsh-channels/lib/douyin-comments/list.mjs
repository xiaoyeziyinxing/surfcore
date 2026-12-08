#!/usr/bin/env node
/**
 * lib/douyin-comments/list.mjs —— 读「某个视频」的评论列表（CLI，由工具层 spawn）
 * ============================================================================
 * 从 dsh-douyin-watch/tools/work-comments.mjs 搬入（2026-12-05 阶段 A）并收窄：
 *   · 去掉「发现我的全部作品」（aweme/post 翻页那条）—— 那是 watch 自动刷评论用的，
 *     阶段 A 只需要"看指定视频的评论"；
 *   · mine 改为对「本账号 uid」判（作品作者 uid 只在"评论我自己的作品"时等于我，
 *     看别人视频时不能拿 authorUid 当"我"—— 那会把我自己认成视频作者）；
 *   · cookie / ttwid 不单独读：页面上下文里 credentials:'include' 的 fetch 自动带上
 *     chrome-profile 里的登录 cookie（含 ttwid），这是 watch 实测唯一稳定的通路。
 *
 * 用法（工具层会这么调）:
 *   node list.mjs --aweme <视频id> [--max 20] [--no-replies]
 *
 * 输出一行 JSON：
 *   { ok, aweme, author:{nick,uid,sec_uid}, video:{desc},
 *     my:{nick,sec_uid,uid}, total, n, state?, evidence?,
 *     items:[{cid,nick,uid,sec_uid,mine,is_video_author,text,time,digg,reply_hint}],
 *     replies:[{...同上, root_cid,reply_id,reply_to_reply_id,parent_cid,parent_nick,depth,to_hidden}],
 *     tree:[{depth,cid,nick,text,mine,to?,to_hidden?}], error?, chrome }
 *
 * 本文件不用 && / || / ??（本包编码约定）。
 * ============================================================================
 */
import { openPage, sleep } from '../douyin-send/chrome.mjs'
import { buildListJs, buildVideoStateJs } from './page-scripts.mjs'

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
const MAX_RAW = Number(argOf('--max', '20'))
const MAX = Math.max(1, MAX_RAW > 0 ? MAX_RAW : 20)
const WITH_REPLIES = process.argv.includes('--no-replies') ? false : true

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
  if (!/^\d{5,30}$/.test(AWEME)) {
    out({ ok: false, error: '缺/错 --aweme（要数字视频 id，可先用 douyin_comments_list 的 url 入参由工具层解析）' })
    return
  }
  let done = false
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (done) break
    let c = null
    try {
      c = await openPage()
      const cur = String(await withTimeout(c.ev('location.href'), 15000, '探地址'))
      if (!cur.includes('douyin.com')) {
        await c.send('Page.navigate', { url: 'https://www.douyin.com/' })
        await sleep(6000)
      }
      // 页面状态：被验证码拦住时立刻报错，别傻等（判据只认"看得见的滑块/验证页标题"，别误报）
      let st = {}
      try {
        const p = JSON.parse(String(await withTimeout(c.ev(buildVideoStateJs()), 15000, '探页面状态')))
        if (p) st = p
      } catch { st = {} }
      if (st.verify === true) {
        out({
          ok: false,
          code: 'verify_required',
          error: '抖音弹了验证码，页面根本没加载，所以读不到评论。去有头窗口里把滑块划一次，过了再重试。',
          page: { href: st.href, title: st.title },
          chrome: c.status,
        })
        done = true
        break
      }
      const raw = await withTimeout(c.ev(buildListJs({
        awemes: [AWEME], max: MAX, withReplies: WITH_REPLIES,
      })), 120000, '读评论')
      let parsed = {}
      try {
        const p = JSON.parse(String(raw))
        if (p) parsed = p
      } catch { parsed = {} }
      parsed.chrome = c.status
      out(parsed)
      done = true
      break
    } catch (e) {
      const msg = em(e)
      if (attempt >= 3) {
        out({ ok: false, error: `读评论失败（试了 3 次）：${msg}` })
        done = true
        break
      }
      await sleep(2000)
    } finally {
      try { if (c) c.close() } catch { /* ignore */ }
    }
  }
  if (!done) {
    // 理论上到不了这里（循环内必 out），兜一行，别让调用方拿到空输出
    out({ ok: false, error: '读评论没有产出结果' })
  }
  await sleep(200) // 等 WebSocket 真正关掉再退出，否则 libuv 会断言（watch 踩过）
}

main().catch((e) => {
  out({ ok: false, error: em(e) })
})

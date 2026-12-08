#!/usr/bin/env node
/**
 * lib/toutiao-comments/reply.mjs —— 在头条发评论/回评论（CLI）
 * 用法：node reply.mjs --group <groupId> --text "..." [--reply <评论id>] [--dry]
 * 端点先用推断的 mp.toutiao.com/api/comment/post/（登录态下 dry 试探；
 * 真机抓包钉死后用 --endpoint 或改 page-scripts.mjs 的 POST_ENDPOINT 替换）。
 * 输出一行 JSON：{ ok, dry, http, cid, state?, would_post?, error? }
 * 200 无 cid 如实报 state:'unverified'。本文件不用 && / || / ??（本包编码约定）。
 */
import { openPage, navigate, checkToutiaoLogin, sleep } from '../toutiao-send/chrome.mjs'
import { buildReplyJs, POST_ENDPOINT } from './page-scripts.mjs'
import { parseGroupId } from '../toutiao-send/page-scripts.mjs'

function argOf(k, d) {
  const i = process.argv.indexOf(k)
  if (i >= 0) {
    const v = process.argv[i + 1]
    if (v === undefined) return d
    return v
  }
  return d
}

const GROUP = String(argOf('--group', '')).trim()
const REPLY = String(argOf('--reply', '')).trim()
const TEXT = String(argOf('--text', '')).trim()
const DRY = process.argv.includes('--dry')
const ENDPOINT = String(argOf('--endpoint', POST_ENDPOINT)).trim()

const em = (e) => {
  if (e) { if (e.message) return String(e.message) }
  return String(e)
}

function out(o) {
  process.stdout.write(`${JSON.stringify(o)}\n`)
  process.exitCode = o.ok === true ? 0 : 1
}

async function main() {
  const gid = parseGroupId(GROUP)
  if (!gid) { out({ ok: false, code: 'BAD_GROUP', error: '拿不到 group_id' }); return }
  if (!TEXT) { out({ ok: false, error: '正文是空的' }); return }
  if (TEXT.length > 500) { out({ ok: false, error: `正文太长（${TEXT.length} 字）` }); return }
  if (REPLY) {
    if (!/^[\w-]{5,40}$/.test(REPLY)) { out({ ok: false, error: '错 --reply（要评论 id）' }); return }
  }
  let c = null
  try {
    const login = await checkToutiaoLogin(Number(process.env.TOUTIAO_CDP_PORT ? process.env.TOUTIAO_CDP_PORT : 0))
    if (!login.ok) {
      out({ ok: false, code: 'NOT_LOGGED_IN', error: login.reason, detail: login })
      return
    }
    c = await openPage({ url: `https://www.toutiao.com/article/${gid}/` })
    let cur = String(await c.ev('location.href'))
    if (cur.indexOf('toutiao.com') < 0) {
      await navigate(c, `https://www.toutiao.com/article/${gid}/`, 6000)
    }
    const js = buildReplyJs({ groupId: gid, text: TEXT, replyCommentId: REPLY, dry: DRY, endpoint: ENDPOINT })
    try { new Function(js) } catch (e) {
      out({ ok: false, error: `页面脚本语法错误（没发出去）：${em(e)}` })
      return
    }
    const raw = String(await c.ev(js))
    let res = null
    try { res = JSON.parse(raw) } catch { res = null }
    if (!res) { out({ ok: false, error: '页面没返回可解析结果', raw: raw.slice(0, 400) }); return }
    if (DRY) {
      out({
        ok: true, dry: true, group_id: gid, reply_to: REPLY ? REPLY : '(顶层评论)',
        text: TEXT, len: TEXT.length,
        would_post: res.dry ? res.dry : undefined,
        chrome: c.status,
      })
      return
    }
    const http = Number(res.http) > 0 ? Number(res.http) : 0
    const cid = String(res.cid ? res.cid : '')
    const ok = http === 200
    out({
      ok,
      dry: false,
      http,
      cid: cid ? cid : undefined,
      state: ok ? (cid ? undefined : 'unverified') : undefined,
      code: res.code == null ? undefined : res.code,
      message: res.message ? String(res.message) : undefined,
      reply_to: REPLY ? REPLY : '(顶层评论)',
      group_id: gid,
      head: ok ? undefined : String(res.head ? res.head : '').slice(0, 300),
      error: ok ? undefined : (res.error ? String(res.error) : `发评论失败（http=${http}）`),
      chrome: c.status,
    })
  } catch (e) {
    out({ ok: false, error: em(e) })
  } finally {
    try { if (c) c.close() } catch { /* ignore */ }
    await sleep(200)
  }
}

main().catch((e) => out({ ok: false, error: em(e) }))

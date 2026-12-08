#!/usr/bin/env node
/**
 * lib/toutiao-comments/list.mjs —— 读「某篇头条文章/微头条」的评论列表（CLI）
 * 用法：node list.mjs --group <groupId或链接> [--max 20] [--no-replies]
 * 评论接口未登录可读；这里仍用已登录浏览器（9334 或独立头条浏览器），
 * 走 www.toutiao.com 页面上下文 fetch（tab_comments v4）。
 * 输出一行 JSON：{ ok, group_id, total, n, my, items, replies, http?, error? }
 * 本文件不用 && / || / ??（本包编码约定）。
 */
import { openPage, navigate, checkToutiaoLogin, sleep } from '../toutiao-send/chrome.mjs'
import { buildListJs } from './page-scripts.mjs'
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
const MAX_RAW = Number(argOf('--max', '20'))
const MAX = Math.max(1, MAX_RAW > 0 ? MAX_RAW : 20)
const WITH_REPLIES = process.argv.includes('--no-replies') ? false : true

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
  if (!gid) {
    out({ ok: false, code: 'BAD_GROUP', error: '拿不到 group_id（要纯数字 id 或文章/微头条链接）' })
    return
  }
  let c = null
  try {
    const login = await checkToutiaoLogin(Number(process.env.TOUTIAO_CDP_PORT ? process.env.TOUTIAO_CDP_PORT : 0))
    if (!login.ok) {
      out({ ok: false, code: 'NOT_LOGGED_IN', error: login.reason, detail: login })
      return
    }
    c = await openPage({ url: 'https://www.toutiao.com/' })
    let cur = String(await c.ev('location.href'))
    if (cur.indexOf('toutiao.com') < 0) {
      await navigate(c, 'https://www.toutiao.com/', 6000)
    }
    const js = buildListJs({ groupId: gid, offset: 0, count: MAX, withReplies: WITH_REPLIES })
    try { new Function(js) } catch (e) {
      out({ ok: false, error: `页面脚本语法错误：${em(e)}` })
      return
    }
    const raw = String(await c.ev(js))
    let res = null
    try { res = JSON.parse(raw) } catch { res = null }
    if (!res) { out({ ok: false, error: '页面没返回可解析结果', raw: raw.slice(0, 400) }); return }
    if (res.ok !== true) {
      out({
        ok: false,
        code: res.http === 403 ? 'FORBIDDEN' : 'LIST_FAILED',
        http: Number(res.http) > 0 ? Number(res.http) : 0,
        error: res.error ? String(res.error) : `读评论失败（http=${Number(res.http) > 0 ? Number(res.http) : 0}）`,
        head: String(res.head ? res.head : '').slice(0, 200),
      })
      return
    }
    // 截断到 max（接口 count 就是 MAX，这里兜一层）
    const items = Array.isArray(res.items) ? res.items.slice(0, MAX) : []
    const replies = Array.isArray(res.replies) ? res.replies.slice(0, MAX * 10) : []
    out({
      ok: true,
      group_id: gid,
      total: Number(res.total) > 0 ? Number(res.total) : 0,
      n: items.length,
      my: res.my ? res.my : { nick: '', uid: '' },
      items,
      replies,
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

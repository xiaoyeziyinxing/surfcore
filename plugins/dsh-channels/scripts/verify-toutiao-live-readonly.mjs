#!/usr/bin/env node
/**
 * scripts/verify-toutiao-live-readonly.mjs —— 真浏览器（9334）只读验证（2026-12-06）
 * 只做三件事，不导航、不点任何东西、绝不 POST：
 *   ① CDP Storage.getCookies 查 sessionid（登录态 + 有效期）
 *   ② 站在 www.toutiao.com 现有标签页里 GET 一次 tab_comments（真实评论列表解析）
 *   ③ 站在 mp.toutiao.com 现有标签页里 dry 构造一次微头条发布请求体（不真发）
 * 本文件不用 && / || / ??（本包编码约定）。
 */
import { connectBrowser, connectPage } from '../lib/toutiao-send/chrome.mjs'
import { buildListJs } from '../lib/toutiao-comments/page-scripts.mjs'
import { buildPublishJs } from '../lib/toutiao-send/page-scripts.mjs'

const PORT = Number(process.env.TOUTIAO_CDP_PORT ? process.env.TOUTIAO_CDP_PORT : 9334)
const out = (label, o) => process.stdout.write(`\n=== ${label} ===\n${JSON.stringify(o, null, 1).slice(0, 2200)}\n`)

const COLLECT_IDS_JS = [
  '(function(){',
  '  var ids = [];',
  '  var seen = {};',
  '  var anchors = document.querySelectorAll("a[href]");',
  '  for (var i = 0; i < anchors.length; i++) {',
  '    var segs = String(anchors[i].getAttribute("href")).split("/");',
  '    for (var k = 0; k < segs.length - 1; k++) {',
  '      var s = segs[k];',
  '      var okSeg = (s === "article") ? true : ((s === "wtt") ? true : false);',
  '      if (!okSeg) continue;',
  '      var num = segs[k + 1] ? String(segs[k + 1]).split("#")[0] : "";',
  '      if (num) {',
  '        if (/^[0-9]{10,25}$/.test(num)) { if (!seen[num]) { seen[num] = 1; ids.push(num); } }',
  '      }',
  '    }',
  '    if (ids.length >= 5) break;',
  '  }',
  '  return JSON.stringify(ids);',
  '})()',
].join('\n')

async function main() {
  // ① 登录态
  let loginCookie = null
  const cb = await connectBrowser(PORT)
  try {
    const r = await cb.send('Storage.getCookies', {})
    const cookies = r ? (Array.isArray(r.cookies) ? r.cookies : []) : []
    for (const ck of cookies) {
      if (String(ck.name) !== 'sessionid') continue
      if (String(ck.domain ? ck.domain : '').indexOf('toutiao.com') < 0) continue
      if (!loginCookie) loginCookie = ck
      else {
        if (Number(ck.expires) > Number(loginCookie.expires)) loginCookie = ck
      }
    }
  } finally {
    try { cb.close() } catch { /* ignore */ }
  }
  if (!loginCookie) {
    out('① 登录态', { ok: false, reason: 'cookie 库里没有 toutiao.com 的 sessionid' })
  } else {
    const exp = Number(loginCookie.expires)
    out('① 登录态（Storage.getCookies）', {
      ok: true,
      domain: String(loginCookie.domain ? loginCookie.domain : ''),
      httpOnly: loginCookie.httpOnly === true,
      expiresAt: exp > 0 ? new Date(exp * 1000).toISOString() : 'session',
      daysLeft: exp > 0 ? Math.round((exp - Date.now() / 1000) / 86400) : null,
    })
  }

  // ② 真实评论列表（www.toutiao.com 标签页上下文 GET）
  let listSummary = { ok: false, reason: '没有 www.toutiao.com 标签页' }
  let c1 = null
  try {
    c1 = await connectPage(PORT, { prefer: 'www.toutiao.com' })
    if (String(c1.targetUrl).indexOf('www.toutiao.com') < 0) {
      listSummary = { ok: false, reason: `找到的页面不是 www.toutiao.com（${c1.targetUrl.slice(0, 80)}）` }
    } else {
      const idsRaw = String(await c1.ev(COLLECT_IDS_JS))
      const ids = JSON.parse(idsRaw)
      if (!ids.length) {
        listSummary = { ok: false, reason: '页面 DOM 里没找到任何 group/article id' }
      } else {
        const gid = ids[0]
        const raw = await c1.ev(buildListJs({ groupId: gid, offset: 0, count: 20, withReplies: true }))
        const L = JSON.parse(String(raw))
        listSummary = {
          ok: L.ok === true,
          group_id: gid,
          http: L.http,
          total: L.total,
          parsed: L.n,
          sample: (L.items ? L.items.slice(0, 2) : []).map((it) => ({
            cid: it.cid, nick: it.nick, text: String(it.text ? it.text : '').slice(0, 40), digg: it.digg,
          })),
          replies: L.replies ? L.replies.length : 0,
          error: L.error ? String(L.error).slice(0, 160) : undefined,
        }
      }
    }
  } catch (e) {
    listSummary = { ok: false, error: String(e ? (e.message ? e.message : e) : e).slice(0, 200) }
  } finally {
    try { if (c1) c1.close() } catch { /* ignore */ }
  }
  out('② 真实评论列表（tab_comments v4，只读 GET）', listSummary)

  // ③ dry 发布请求体（mp.toutiao.com 标签页上下文，绝不 POST）
  let drySummary = { ok: false, reason: '没有 mp.toutiao.com 标签页' }
  let c2 = null
  try {
    c2 = await connectPage(PORT, { prefer: 'mp.toutiao.com' })
    if (String(c2.targetUrl).indexOf('mp.toutiao.com') < 0) {
      drySummary = { ok: false, reason: `找到的页面不是 mp.toutiao.com（${c2.targetUrl.slice(0, 80)}）` }
    } else {
      const raw = await c2.ev(buildPublishJs({ text: '（dry 验证占位正文，不会真的发出）', images: [], dry: true }))
      const D = JSON.parse(String(raw))
      drySummary = {
        ok: D.ok === true,
        dry: D.dry === true,
        would_post: D.would_post ? { url: D.would_post.url, method: D.would_post.method, body_keys: Object.keys(D.would_post.body ? D.would_post.body : {}) } : null,
      }
    }
  } catch (e) {
    drySummary = { ok: false, error: String(e ? (e.message ? e.message : e) : e).slice(0, 200) }
  } finally {
    try { if (c2) c2.close() } catch { /* ignore */ }
  }
  out('③ dry 发布请求体（未真发）', drySummary)

  process.exitCode = listSummary.ok === true ? 0 : 1
}

main().catch((e) => {
  process.stdout.write(`\n验证脚本失败：${String(e ? (e.message ? e.message : e) : e)}\n`)
  process.exitCode = 1
})

#!/usr/bin/env node
/**
 * lib/toutiao-send/publish-weitoutiao.mjs —— 发微头条的页面脚本执行器
 * 由 toutiao-send/index.js spawn 调用，参数：
 *   --text <正文> [--images <url逗号分隔>] [--dry] [--port 9334]
 * 流程：确保浏览器 → 找 mp.toutiao.com 页面（没有就导航）→ 页面上下文执行
 * page-scripts.mjs 的 buildPublishJs 产物（dry 只造请求体，真发 fetch POST）。
 * 本文件不用 && / || / ??（本包编码约定）。
 */
import { connectPage, navigate } from './chrome.mjs'
import { buildPublishJs } from './page-scripts.mjs'

function argValue(name, argv) {
  const i = argv.indexOf(name)
  if (i < 0) return ''
  if (i + 1 < argv.length) return String(argv[i + 1])
  return ''
}

function out(o) {
  process.stdout.write(JSON.stringify(o) + '\n')
  // CDP WebSocket 不关会让进程挂住；结果写完就退出
  setTimeout(() => { process.exit(0) }, 50)
}

async function main() {
  const argv = process.argv.slice(2)
  const text = argValue('--text', argv)
  const imagesArg = argValue('--images', argv)
  const dry = argv.includes('--dry')
  const portArg = Number(argValue('--port', argv)) || 0
  const images = imagesArg ? imagesArg.split(',').map((s) => s.trim()).filter(Boolean) : []

  if (!text) { out({ ok: false, code: 'EMPTY_TEXT', error: '正文为空' }); return }

  let page = null
  try {
    page = await connectPage(portArg, { prefer: 'mp.toutiao.com' })
  } catch (e) {
    out({ ok: false, code: 'NO_BROWSER', error: String(e ? (e.message ? e.message : e) : e) }); return
  }

  try {
    const target = page.targetUrl ? page.targetUrl : ''
    if (target.indexOf('mp.toutiao.com') < 0) {
      await navigate(page, 'https://mp.toutiao.com/profile_v4/index/', 6000)
    }
    const js = buildPublishJs({ text, images, dry })
    const r = await page.ev(js)
    if (!r) { out({ ok: false, code: 'NO_RESULT', error: '页面脚本没返回' }); return }
    let parsed = null
    try { parsed = JSON.parse(r) } catch { parsed = null }
    if (parsed) out(parsed)
    else out({ ok: false, code: 'PARSE_FAIL', error: '页面脚本返回不是 JSON', raw: String(r).slice(0, 400) })
  } catch (e) {
    out({ ok: false, code: 'PAGE_ERROR', error: String(e ? (e.message ? e.message : e) : e) })
  }
}

main().catch((e) => out({ ok: false, code: 'FATAL', error: String(e ? (e.message ? e.message : e) : e) }))

#!/usr/bin/env node
/**
 * lib/toutiao-send/upload-image.mjs —— 微头条配图上传通道（可复用函数）
 * ============================================================================
 * 背景 / 原理（2026-12-06 真机钉死）：
 *   微头条编辑器「图片」按钮会打开上传面板（.upload-image-panel），
 *   面板里的「本地上传」触发系统原生文件对话框 —— CDP 无法直接填。
 *   排查过的三条死路：
 *     ① Page.setInterceptFileChooserDialog + setFileInputFiles：
 *        backendNodeId 能拿到、files 也能塞进去，但 React 的 onChange 不触发，
 *        编辑器里不出现图片（onFileChange 没被调用）。
 *     ② DataTransfer 注入 input[type=file] + change 事件：同上，injected 但无请求。
 *     ③ DOM.setFileInputFiles(nodeId)：files 设置了，仍无 XHR。
 *   两条可行路径（本模块都实现）：
 *     A. drag-drop 注入（推荐，走编辑器自己的上传逻辑）：
 *        编辑器上传组件源码里有 onDrop handler，显式调用
 *        onFileChange(dataTransfer.files, input)。所以用页面上下文构造
 *        File + DataTransfer，对 .upload-handler-drag 派发 drop 事件即可触发
 *        编辑器真实上传（POST → CDN），面板出现缩略图。
 *     B. 直接复刻上传 XHR（无编辑器依赖）：
 *        POST /mp/agw/article_material/photo/upload_picture
 *          ?type=ueditor&pgc_watermark=0&action=uploadimage&encode=utf-8&is_private=0
 *        FormData 字段名必须是 upfile（image 会返回 code 1053 无效图片数据）。
 *        返回 {code:0, state:'S', web_uri, web_url, original, ...}。
 *   注意：写接口必须站在 mp.toutiao.com 页面上下文里发，外部签名 POST 会 403。
 *
 * 导出：
 *   uploadImageViaDrop(page, filePath, opts) -> {ok, url, uri, ...}
 *   uploadImageViaXhr(page, filePath, opts)  -> {ok, code, web_uri, web_url, ...}
 *   readImageAsBase64(filePath) -> {base64, name, mime, bytes}
 *   UPLOAD_ENDPOINT 常量
 *
 * CLI: node upload-image.mjs --file <图片路径> [--mode drop|xhr] [--port 9334]
 * 本文件不用 && / || / ??（本包编码约定）。
 * ============================================================================
 */
import { readFileSync, existsSync } from 'node:fs'
import { basename } from 'node:path'

import { connectPage, sleep } from './chrome.mjs'

export const UPLOAD_ENDPOINT = '/mp/agw/article_material/photo/upload_picture?type=ueditor&pgc_watermark=0&action=uploadimage&encode=utf-8&is_private=0'

const em = (e) => {
  if (e) { if (e.message) return String(e.message) }
  return String(e)
}

function mimeOf(name) {
  const n = String(name ? name : '').toLowerCase()
  if (n.endsWith('.png')) return 'image/png'
  if (n.endsWith('.gif')) return 'image/gif'
  if (n.endsWith('.webp')) return 'image/webp'
  if (n.endsWith('.jpeg')) return 'image/jpeg'
  return 'image/jpeg'
}

/** 读本地图片为 base64（页面上下文构造 File 用）。 */
export function readImageAsBase64(filePath) {
  const p = String(filePath ? filePath : '').trim()
  if (!p) throw new Error('图片路径是空的')
  if (!existsSync(p)) throw new Error('图片文件不存在：' + p)
  const buf = readFileSync(p)
  const name = basename(p)
  return { base64: buf.toString('base64'), name, mime: mimeOf(name), bytes: buf.length }
}

/** 页面上下文里把 base64 还原成 File 的公共脚本片段。 */
function fileFromBase64Snippet(base64, name, mime) {
  return `var bin=atob(${JSON.stringify(base64)});var arr=new Uint8Array(bin.length);
  for(var q=0;q<bin.length;q+=1){arr[q]=bin.charCodeAt(q);}
  var file=new File([arr],${JSON.stringify(name)},{type:${JSON.stringify(mime)}});`
}

/**
 * 路径 A（推荐）：drag-drop 注入，走编辑器真实上传逻辑。
 * 前置：编辑器图片面板需已打开（本函数会检查并自动点开工具栏「图片」）。
 * 成功判定：.upload-image-wrapper 里出现 img 且 src 非空。
 */
export async function uploadImageViaDrop(page, filePath, opts = {}) {
  const o = opts ? opts : {}
  const img = readImageAsBase64(filePath)
  const waitMs = Number(o.waitMs) > 0 ? Number(o.waitMs) : 15000

  await page.ev(`(function(){var b=document.querySelector('.weitoutiao-image-plugin');if(b){b.click();}return 'ok';})()`)
  await sleep(600)

  const expr = `(async function(){
    ${fileFromBase64Snippet(img.base64, img.name, img.mime)}
    var dt=new DataTransfer();dt.items.add(file);
    var target=document.querySelector('.upload-handler-drag');
    if(!target){return JSON.stringify({ok:false,error:'没有找到 .upload-handler-drag 拖拽上传区'});}
    var ev=new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:dt});
    target.dispatchEvent(ev);
    return JSON.stringify({ok:true,dispatched:true});
  })()`
  const fired = String(await page.ev(expr))
  let parsed = null
  try { parsed = JSON.parse(fired) } catch { parsed = null }
  if (!parsed) return { ok: false, error: 'drop 脚本没返回可解析结果', raw: fired.slice(0, 300) }
  if (parsed.ok !== true) return { ok: false, error: String(parsed.error ? parsed.error : 'drop 派发失败') }

  const deadline = Date.now() + waitMs
  let last = ''
  while (Date.now() < deadline) {
    const state = String(await page.ev(`(function(){
      var w=document.querySelector('.upload-image-wrapper');
      if(!w){return JSON.stringify({n:0});}
      var imgs=w.querySelectorAll('img');
      var urls=[];for(var i=0;i<imgs.length;i+=1){var s=String(imgs[i].src?imgs[i].src:'');if(s){urls.push(s);}}
      return JSON.stringify({n:urls.length,urls:urls});
    })()`))
    last = state
    let s = null
    try { s = JSON.parse(state) } catch { s = null }
    if (s) {
      const urls = Array.isArray(s.urls) ? s.urls : []
      if (urls.length > 0) {
        return { ok: true, mode: 'drop', url: urls[urls.length - 1], urls, count: urls.length, file: img.name, bytes: img.bytes }
      }
    }
    await sleep(500)
  }
  return { ok: false, mode: 'drop', error: '等待上传完成超时（面板未出现缩略图）', last: last.slice(0, 400), file: img.name }
}

/**
 * 路径 B：直接复刻上传 XHR，不依赖编辑器面板。
 * 返回头条图片素材的 web_uri / web_url / original。
 */
export async function uploadImageViaXhr(page, filePath, opts = {}) {
  const o = opts ? opts : {}
  const img = readImageAsBase64(filePath)
  const endpoint = String(o.endpoint ? o.endpoint : UPLOAD_ENDPOINT)
  const expr = `(async function(){
    ${fileFromBase64Snippet(img.base64, img.name, img.mime)}
    var fd=new FormData();
    fd.append('upfile',file,${JSON.stringify(img.name)});
    try {
      var r=await fetch(${JSON.stringify(endpoint)},{method:'POST',body:fd,credentials:'include'});
      var txt=await r.text();
      var j=null;try{j=JSON.parse(txt);}catch(e){}
      return JSON.stringify({http:r.status,code:j?j.code:null,state:j?j.state:'',web_uri:j?j.web_uri:'',web_url:j?j.web_url:'',original:j?j.original:'',message:j?j.message:'',head:txt.slice(0,400)});
    } catch(e){return JSON.stringify({error:String(e&&e.message?e.message:e)});}
  })()`
  const raw = String(await page.ev(expr))
  let res = null
  try { res = JSON.parse(raw) } catch { return { ok: false, error: '上传 XHR 没返回可解析结果', raw: raw.slice(0, 400) } }
  const ok = Number(res.http) === 200 && Number(res.code) === 0
  return {
    ok,
    mode: 'xhr',
    http: Number(res.http) > 0 ? Number(res.http) : 0,
    code: res.code === undefined ? null : Number(res.code),
    state: String(res.state ? res.state : ''),
    web_uri: String(res.web_uri ? res.web_uri : ''),
    web_url: String(res.web_url ? res.web_url : ''),
    original: String(res.original ? res.original : ''),
    message: String(res.message ? res.message : ''),
    file: img.name,
    bytes: img.bytes,
    error: ok ? undefined : String(res.error ? res.error : (res.message ? res.message : '上传失败')),
  }
}

/** CLI 入口。 */
async function main() {
  const arg = (k, d) => {
    const i = process.argv.indexOf(k)
    if (i >= 0) {
      const v = process.argv[i + 1]
      if (v === undefined) return d
      return v
    }
    return d
  }
  const file = String(arg('--file', '')).trim()
  const mode = String(arg('--mode', 'drop')).trim()
  const port = Number(arg('--port', '9334')) || 9334
  if (!file) {
    process.stdout.write(JSON.stringify({ ok: false, error: '缺少 --file 参数' }) + '\n')
    process.exitCode = 1
    return
  }
  let c = null
  try {
    c = await connectPage(port, { prefer: 'mp.toutiao.com' })
    let r = null
    if (mode === 'xhr') r = await uploadImageViaXhr(c, file)
    else r = await uploadImageViaDrop(c, file)
    process.stdout.write(JSON.stringify(r) + '\n')
    process.exitCode = r.ok === true ? 0 : 1
  } catch (e) {
    process.stdout.write(JSON.stringify({ ok: false, error: em(e) }) + '\n')
    process.exitCode = 1
  } finally {
    try { if (c) c.close() } catch { /* ignore */ }
  }
}

const invokedDirectly = process.argv[1] && basename(process.argv[1]).indexOf('upload-image') === 0
if (invokedDirectly) main().catch((e) => {
  process.stdout.write(JSON.stringify({ ok: false, error: em(e) }) + '\n')
  process.exitCode = 1
})

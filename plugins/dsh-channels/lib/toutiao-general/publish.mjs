/**
 * toutiao-general/publish.mjs —— 通用头条发布链路（文章/微头条）
 * 复用 dsh-channels 已登录的 9334 浏览器（CDP），参考 finance 插件：
 *   填标题+正文 → 从头条「免费正版图片」库插图（分散在段落后）→ 预览并发布 → 确认发布。
 * 可选本地图片（生图功能产出）通过 upload-image.mjs 的 drop 路径插入。
 */
import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
function playwright() {
  // playwright 装在 desktop profile 的 node_modules 顶层；用该目录作 resolve 基准
  try {
    const home = process.env.USERPROFILE || process.env.HOME
    const base = home + "/.dsh/profiles/desktop/node_modules/dsh-toutiao-finance/lib/x.js"
    const r = createRequire(base)
    return r("playwright")
  } catch {}
  try { return require("playwright") } catch {}
  return null
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms))

/** 找已登录的头条页面：优先复用 9334 CDP */
export async function connectToutiao({ cdpPort = 9334 } = {}) {
  const pw = playwright()
  if (!pw) throw new Error('未找到 playwright（发布链路依赖）')
  let browser
  try {
    browser = await pw.chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`)
  } catch (e) {
    throw new Error('连不上已登录浏览器（' + cdpPort + '）：' + e.message)
  }
  const ctx = browser.contexts()[0]
  const pages = ctx.pages()
  // 先确认有登录态
  const probe = pages.find(p => p.url().includes('mp.toutiao.com')) ?? pages[0]
  if (!probe) throw new Error('浏览器里没有头条页面')
  return { browser, ctx, pages }
}

/** 发布文章：title + 正文 + 配图（本地图或图库图），图分散插在段落后 */
export async function publishArticle({ title, content, images = [], recommendedCount = 3, cdpPort = 9334, autoSubmit = true } = {}) {
  if (!title || !content) return { ok: false, error: '标题和正文不能为空' }
  const { browser, ctx } = await connectToutiao({ cdpPort })
  let page = ctx.pages().find(p => p.url().includes('graphic/publish'))
  try {
    if (!page) {
      page = ctx.pages().find(p => p.url().includes('mp.toutiao.com')) ?? ctx.pages()[0]
      if (!page) page = await ctx.newPage()
      await page.goto('https://mp.toutiao.com/profile_v4/graphic/publish', { waitUntil: 'domcontentloaded', timeout: 30000 })
    }
    // 如果当前在登录页，直接失败（不尝试注入 cookie，之前验证过 mp 端有设备校验）
    if (page.url().includes('login')) return { ok: false, error: '头条未登录，请在弹窗浏览器里扫码登录一次' }
    await page.waitForSelector('textarea[placeholder*="文章标题"]', { timeout: 15000 }).catch(()=>{})
    // 填标题（React 受控组件用原生 setter + input 事件）
    await page.evaluate((t) => {
      const el = [...document.querySelectorAll('textarea')].find(x => (x.placeholder||'').includes('文章标题'))
      if (!el) return
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      setter.call(el, t); el.dispatchEvent(new Event('input', { bubbles: true }))
    }, title)
    await sleep(600)
    // 填正文（逐段）
    const paras = String(content).split('\n').map(x => x.trim()).filter(Boolean)
    await page.evaluate(async (ps) => {
      const ed = document.querySelector('.ProseMirror')
      if (!ed) return
      ed.focus()
      for (let i = 0; i < ps.length; i++) {
        document.execCommand('insertText', false, ps[i])
        if (i < ps.length - 1) document.execCommand('insertText', false, '\n')
        await new Promise(r => setTimeout(r, 120))
      }
    }, paras)
    await sleep(800)
    // 关闭可能残留的抽屉
    await page.keyboard.press('Escape'); await sleep(500)
    // 插图：本地图优先（生图产出），否则图库图
    let inserted = 0
    const imgs = (Array.isArray(images) ? images : []).filter(x => x && existsSync(x))
    if (imgs.length) inserted = await insertLocalImages(page, imgs, paras.length)
    else if (recommendedCount > 0) inserted = await insertGalleryImages(page, Math.min(5, recommendedCount), paras.length)
    if (!autoSubmit) return { ok: true, staged: true, title, inserted, message: '已填充内容，未发布' }
    // 勾合规声明
    for (const label of ['个人观点，仅供参考', '投资观点，仅供参考']) {
      const l = page.locator(`text=${label}`).first()
      if (await l.isVisible().catch(() => false)) { await l.click().catch(()=>{}); await sleep(400) }
    }
    // 预览并发布 → 确认发布
    await page.locator('button:has-text("预览并发布")').first().click()
    await sleep(5000)
    const cf = page.locator('button:has-text("确认发布")').first()
    if (await cf.isVisible().catch(() => false)) { await cf.click(); await sleep(9000) }
    const url = page.url()
    const ok = url.includes('/articles') || url.includes('/manage/')
    return { ok, title, inserted, url, message: ok ? '文章已发布' : '发布后未确认跳转，请到作品管理页核实' }
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) }
  } finally {
    // 只断开 CDP 连接，不关浏览器
    try { await browser.close() } catch {}
  }
}

async function insertGalleryImages(page, count, paraCount) {
  const fracs = count === 1 ? [0.4] : count === 2 ? [0.3, 0.7] : [0.25, 0.5, 0.75]
  let inserted = 0
  for (const frac of fracs) {
    await page.keyboard.press('Escape'); await sleep(500)
    await page.evaluate((f) => {
      const ed = document.querySelector('.ProseMirror'); if (!ed) return
      const ps = [...ed.querySelectorAll('p')].filter(p => (p.textContent||'').trim())
      const idx = Math.min(ps.length-1, Math.max(0, Math.floor(ps.length*f)))
      const r = document.createRange(); r.selectNodeContents(ps[idx]); r.collapse(false)
      const s = window.getSelection(); s.removeAllRanges(); s.addRange(r); ed.focus()
    }, frac)
    await sleep(300)
    await page.keyboard.press('Control+p'); await sleep(2300)
    const tabs = page.locator('.byte-tabs-header-title')
    for (let i = 0; i < await tabs.count(); i++) {
      if (((await tabs.nth(i).textContent())||'').trim() === '免费正版图片') { await tabs.nth(i).click(); break }
    }
    await sleep(1300)
    const items = page.locator('.ic-search .list .item')
    const n = await items.count()
    if (!n) continue
    await items.nth(Math.floor(Math.random()*Math.min(n,20))).click(); await sleep(1400)
    const ok = page.locator('.mp-ic-img-drawer button:has-text("确定")').first()
    if (await ok.isVisible().catch(()=>false)) { await ok.click(); await sleep(2300); inserted++ }
  }
  return inserted
}

async function insertLocalImages(page, imgs, paraCount) {
  // 本地图用 CDP 的 drop 路径：打开图片抽屉 → 构造 File/DataTransfer → drop → 确定
  let inserted = 0
  for (let i = 0; i < imgs.length; i++) {
    await page.keyboard.press('Escape'); await sleep(500)
    const frac = imgs.length === 1 ? 0.5 : 0.25 + 0.5 * i / (imgs.length - 1)
    await page.evaluate((f) => {
      const ed=document.querySelector('.ProseMirror'); if(!ed)return
      const ps=[...ed.querySelectorAll('p')].filter(p=>(p.textContent||'').trim())
      const idx=Math.min(ps.length-1,Math.max(0,Math.floor(ps.length*f)))
      const r=document.createRange(); r.selectNodeContents(ps[idx]); r.collapse(false)
      const s=window.getSelection(); s.removeAllRanges(); s.addRange(r); ed.focus()
    }, frac)
    await page.keyboard.press('Control+p'); await sleep(1800)
    const b64 = readFileSync(imgs[i]).toString('base64')
    const dropped = await page.evaluate(async (data) => {
      const bin = atob(data), buf = new Uint8Array(bin.length)
      for (let k=0;k<bin.length;k++) buf[k]=bin.charCodeAt(k)
      const f = new File([buf],'img'+Date.now()+'.png',{type:'image/png'})
      const dt = new DataTransfer(); dt.items.add(f)
      const drag = document.querySelector('.upload-handler-drag')
      if (!drag) return false
      drag.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:dt}))
      return true
    }, b64)
    if (!dropped) continue
    await sleep(5000)
    const ok = page.locator('.byte-drawer-wrapper button:has-text("确定")').first()
    if (await ok.isVisible().catch(()=>false)) { await ok.click(); await sleep(2500); inserted++ }
  }
  return inserted
}

export { publishArticle as publish }

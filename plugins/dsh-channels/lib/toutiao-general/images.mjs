/**
 * toutiao-general/images.mjs —— 配图执行与调度
 * 策略（imageStrategy）决定 mode：
 *   generate → 由 agent 调 doubao_paint / minimax 生图，产出本地路径后传给 publishArticle({images})
 *   search   → 发布时从头条「免费正版图片」库按主题关键词找图（publish.mjs 内实现）
 * 本模块负责：把用户/agent 给的图源归一化、登记去重、校验文件、输出给发布链路。
 */
import { existsSync, statSync } from 'node:fs'
import { imageStrategy } from './content-tools.mjs'

const seen = new Map() // path -> hash/time，防同一张图重复发

export function prepareImages({ field = '综合', title = '', localImages = [], galleryCount = 3 } = {}) {
  const st = imageStrategy({ field, title })
  const imgs = []
  for (const p of (Array.isArray(localImages) ? localImages : [])) {
    if (typeof p !== 'string' || !p.trim()) continue
    if (!existsSync(p)) { imgs.push({ path: p, ok: false, reason: '文件不存在' }); continue }
    const size = statSync(p).size
    if (size < 1024) { imgs.push({ path: p, ok: false, reason: '文件太小' }); continue }
    const key = p.toLowerCase()
    if (seen.has(key)) { imgs.push({ path: p, ok: false, reason: '这张图本次会话已用过，防重复' }); continue }
    seen.set(key, Date.now())
    imgs.push({ path: p, ok: true, size })
  }
  const usable = imgs.filter(x => x.ok).map(x => x.path)
  return {
    ok: true,
    mode: st.mode,
    reason: st.reason,
    policy: st.policy,
    placement: st.placement,
    localUsable: usable,
    localRejected: imgs.filter(x => !x.ok),
    galleryCount: usable.length ? 0 : (st.mode === 'generate' ? 0 : galleryCount),
    note: st.mode === 'generate'
      ? '玄学/星座类：已用自生成图；若没给本地图，本次不插图（避免用真实图冒充玄学图）'
      : '事实类：用头条免费正版图库找图；也可用 agent 已下载好的合法图片路径',
  }
}

/** 提示 agent 怎么生图（不是自己调工具，避免在插件里重复实现生图驱动） */
export function generationPrompt({ subject = '', count = 1 } = {}) {
  return `请用 doubao_paint 生成 ${count} 张配图：${subject}。`
    + '要求：画面干净、无水印、不要出现可辨认文字（除非逐字指定）；'
    + '生成后把返回的无水印原图路径传给我，我会按段落分散插入文章。'
}

export function resetSeen() { seen.clear() }

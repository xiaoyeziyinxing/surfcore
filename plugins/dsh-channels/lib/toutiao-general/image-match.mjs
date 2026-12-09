/**
 * toutiao-general/image-match.mjs —— 图文匹配闸（2026-12-09 修「配图与文章不符」）
 * ============================================================================
 * 根因：toutiao_publish 没传 images 时，publish.mjs 的 insertGalleryImages
 *   在头条「免费正版图片」库里随机取图（随机条目），图库检索词与文章无关，
 *   导致配图和正文完全对不上。传了本地图时也没有任何「图与主题相关」校验，
 *   上一张用过的本地图还可能被下一篇文章复用。
 * 修复口径（主人 2026-12-09 定）：
 *   1. 图库随机取图路径整体下线：不传本地图就不插图，宁缺毋滥；
 *   2. 本地图必须过图文匹配闸——从标题+正文首段提取关键词，与图片文件名比对，
 *      命中才放行，不命中一律弃用；
 *   3. 记住上一篇实际用过的图，下一篇遇到同一路径直接弃用（禁止跨篇复用）。
 * 关键词兜底：调用方可用 imageKeywords 显式给词（文件名里的主题词），
 *   不给就从 title + 正文前 3 段提取（标题词计双倍权重）。
 * 本文件不用 && / || / ??（本包编码约定）。
 * ============================================================================
 */

const STOP = new Set([
  '的话', '一个', '这个', '那个', '什么', '怎么', '可以', '我们', '你们', '他们',
  '自己', '不是', '就是', '还有', '而且', '但是', '因为', '所以', '如果', '现在',
  '今天', '昨天', '明天', '大家', '其实', ' really', '真的', '已经', '这样', '那样',
  '关于', '通过', '进行', '出现', '问题', '内容', '文章', '信息', '时候', '地方',
])

const TOKEN_RE = /[\u4e00-\u9fff]{2,6}|[A-Za-z][A-Za-z0-9_]{1,15}|\d+(?:\.\d+)?%?/g

let LAST_IMAGE = ''

function tokens(text) {
  const s = String(text ? text : '')
  const out = []
  TOKEN_RE.lastIndex = 0
  let m = TOKEN_RE.exec(s)
  while (m) {
    const w = m[0].toLowerCase()
    if (!STOP.has(w)) out.push(w)
    m = TOKEN_RE.exec(s)
  }
  return out
}

/** 从标题 + 正文前 3 段提取关键词；标题出现过的词排前面（权重高）。 */
export function extractKeywords({ title = '', content = '' } = {}) {
  const t = String(title ? title : '')
  const head = String(content ? content : '').split(/\r?\n/).filter(x => x.trim()).slice(0, 3).join(' ')
  const tWords = tokens(t)
  const headWords = tokens(head)
  const seen = new Set()
  const ordered = []
  for (const w of tWords) {
    if (!seen.has(w)) { seen.add(w); ordered.push(w) }
  }
  for (const w of headWords) {
    if (!seen.has(w)) { seen.add(w); ordered.push(w) }
  }
  return ordered.slice(0, 12)
}

/** 关键词兜底：调用方显式给的词优先，空了才自动提取。 */
function resolveKeywords(userKw, title, content) {
  if (Array.isArray(userKw)) {
    const list = []
    for (const w of userKw) {
      const s = String(w ? w : '').trim()
      if (s) list.push(s.toLowerCase())
    }
    if (list.length > 0) return list
  }
  return extractKeywords({ title, content })
}

/**
 * 图文匹配：图片路径（含文件名）必须包含至少一个关键词才算相关。
 * 一个都不命中的图整张弃用——宁可发无图文章，不发错图文章。
 */
export function matchImages({ keywords = [], images = [] } = {}) {
  const kw = Array.isArray(keywords) ? keywords : []
  const list = Array.isArray(images) ? images : []
  const kept = []
  const rejected = []
  for (const p of list) {
    const low = String(p ? p : '').toLowerCase()
    let hit = ''
    for (const w of kw) {
      if (w.length >= 2) {
        if (low.includes(w)) { hit = w; break }
      }
    }
    if (hit) kept.push({ path: String(p), matched: hit })
    else rejected.push({ path: String(p), reason: '文件名不含标题/正文关键词，图文无关，弃用' })
  }
  return { kept: kept.map(x => x.path), matched: kept, rejected }
}

/**
 * 发布前的完整图文闸：关键词提取 + 匹配 + 跨篇复用拦截。
 * lastImage 是上一篇实际用过的图路径；同一路径第二次出现直接弃用。
 */
export function applyImageGate({ title = '', content = '', images = [], imageKeywords = [], lastImage = '' } = {}) {
  const kw = resolveKeywords(imageKeywords, title, content)
  const m = matchImages({ keywords: kw, images })
  const last = String(lastImage ? lastImage : '').toLowerCase()
  const kept = []
  const reused = []
  for (const p of m.kept) {
    if (last) {
      if (String(p).toLowerCase() === last) { reused.push(p); continue }
    }
    kept.push(p)
  }
  return {
    ok: kept.length > 0,
    keywords: kw,
    kept,
    rejected: m.rejected,
    reused,
    note: kept.length > 0 ? '有匹配主题的图，放行' : '没有与主题相关的图，本次不插图（宁缺毋滥）',
  }
}

/** 记住本篇实际用过的第一张图，供下一篇拦截复用。 */
export function markUsedImage(p) {
  const s = String(p ? p : '').trim()
  if (s) LAST_IMAGE = s
}

export function lastUsedImage() {
  return LAST_IMAGE
}

export function resetImageMemory() {
  LAST_IMAGE = ''
}

/**
 * lib/douyin-feed/pick-rules.mjs —— 选片规则纯函数（阶段 B，照抄 dsh-douyin-watch/tools/feed-pick.mjs）
 * ============================================================================
 * 抽出来是为了能喂 mock 推荐流做真值测试。判据一条不改：
 *   · walkAwemes：递归收集 aweme_id + (desc|statistics)，按 aweme_id 去重，先到先得；
 *   · 硬筛：无 desc 丢；时长 0<dur<12000ms 丢；minDescLen && 描述短 && 评论<minComments 丢；
 *   · 打分 inter = digg + comment*2 + collect*3 + share*2；
 *     0.02<=ratio<=0.25 乘 1.25；ageH<=72 乘 1.15；降序取前 limit；
 *   · 分享链接：share_info.share_url || a.share_url || /video/<id>。
 * 本文件不用 && / || / ??（本包编码约定）。
 * ============================================================================
 */

/** 递归收集所有长得像 aweme 的对象（有 aweme_id + desc/statistics） */
export function walkAwemes(obj, bag) {
  if (Array.isArray(obj)) {
    for (const v of obj) walkAwemes(v, bag)
    return
  }
  if (!obj || typeof obj !== 'object') return
  if (obj.aweme_id && (('desc' in obj) || ('statistics' in obj))) {
    bag.set(String(obj.aweme_id), obj)
    return
  }
  for (const v of Object.values(obj)) walkAwemes(v, bag)
}

const stat = (a, k) => {
  const s = a.statistics || {}
  const n = Number(s[k] || 0)
  return Number.isFinite(n) ? Math.trunc(n) : 0
}

/**
 * 从 4 个接口的响应里挑出值得评论的候选。
 * @param {Array<{http:number,text:string,error?:string}>} responses 与 feed-pick 相同的响应数组
 * @param {{limit:number,minDescLen:number,minComments:number,now?:number,base?:string}} o
 * @returns {{rows:Array, dropped:object, meta:Array}}
 */
export function pickCandidates(responses, o) {
  const BASE = (o && o.base) || 'https://www.douyin.com'
  const limit = Math.max(1, Number((o && o.limit) || 10))
  const minDescLen = Math.max(0, Number((o && o.minDescLen) || 0))
  const minComments = Math.max(0, Number((o && o.minComments) || 0))
  const now = Number((o && o.now) || Date.now()) / 1000
  const dropped = { no_desc: 0, too_short_video: 0, short_and_quiet: 0 }
  const bag = new Map()
  const meta = []
  responses.forEach((r, idx) => {
    const label = idx < 3 ? 'feed#' + (idx + 1) : 'hot-search'
    let j = null
    if (r && r.text) {
      try { j = JSON.parse(r.text) } catch (e) { j = null }
    }
    if (!j) {
      const em = (r && r.error) || 'not-json'
      meta.push({ src: label, new: 0, status: null, http: r ? r.http : 0, error: String(em).slice(0, 120) })
      return
    }
    const before = bag.size
    walkAwemes(j, bag)
    meta.push({ src: label, new: bag.size - before, status: j.status_code === undefined ? null : j.status_code })
  })

  const rows = []
  for (const [aid, a] of bag) {
    const desc = String(a.desc || '').trim()
    if (!desc) { dropped.no_desc += 1; continue }
    const dur = Number(a.duration || ((a.video || {}).duration) || 0)
    if (dur && dur < 12000) { dropped.too_short_video += 1; continue }
    const d = stat(a, 'digg_count')
    const cm = stat(a, 'comment_count')
    const col = stat(a, 'collect_count')
    const sh = stat(a, 'share_count')
    if (minDescLen && desc.length < minDescLen && cm < minComments) {
      dropped.short_and_quiet += 1
      continue
    }
    const ct = Number(a.create_time || 0)
    const ageH = ct ? (now - ct) / 3600 : 999
    const inter = d + cm * 2 + col * 3 + sh * 2
    const ratio = d ? cm / d : 0
    let score = inter
    if (ratio >= 0.02 && ratio <= 0.25) score *= 1.25
    if (ageH <= 72) score *= 1.15
    const si = a.share_info || {}
    const official = si.share_url || a.share_url || ''
    rows.push({
      aweme_id: aid,
      desc,
      author: (a.author || {}).nickname || '',
      sec_uid: (a.author || {}).sec_uid || '',
      duration_s: dur ? Math.round((dur / 1000) * 10) / 10 : null,
      digg: d, comment: cm, collect: col, share: sh,
      comment_ratio: Math.round(ratio * 10000) / 10000,
      age_h: Math.round(ageH * 10) / 10,
      score: Math.trunc(score),
      share_url: official || BASE + '/video/' + aid,
      share_desc: String(si.share_link_desc || '').replace('%s', official).trim(),
      web_url: BASE + '/video/' + aid,
    })
  }
  rows.sort((x, y) => y.score - x.score)
  return { rows: rows.slice(0, limit), dropped, meta, total: rows.length }
}

/** 从视频链接或纯 id 解析 aweme id（与阶段 A 的 parseAwemeId 同口径） */
export function awemeIdOf(input) {
  const raw = String(input == null ? '' : input).trim()
  if (/^\d{5,30}$/.test(raw)) return raw
  let m = /\/video\/(\d{5,30})/.exec(raw)
  if (m) return m[1]
  m = /\/note\/(\d{5,30})/.exec(raw)
  if (m) return m[1]
  m = /[?&](?:modal_id|aweme_id)=(\d{5,30})/.exec(raw)
  if (m) return m[1]
  return ''
}

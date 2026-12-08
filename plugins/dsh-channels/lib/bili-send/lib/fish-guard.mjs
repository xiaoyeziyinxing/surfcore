/**
 * B站评论区「鱼群保护」——纯逻辑 + 评论抓取 + 点赞执行。
 *
 * 三件事：
 *   ① 鱼太多就不发新楼层（顶层评论）；
 *   ② 聚拢：识别到鱼之后，把想说的话变成对那条鱼评论的回复（楼中楼）；
 *   ③ 点赞：给鱼的楼层主评论 / 楼里的鱼回复点赞，让它们被顶上去。
 *
 * 默认只服务“她自己决定说的”（--auto），主人当场授权的手动评论不拦。
 * 所有阈值都能在 SurfCore 设置页里改；状态落 ~/.dsh/surfcore/bili/fish-guard.json。
 *
 * ⚠️ 2026-10-23 修：评论列表必须先登录再取。
 *   /x/v2/reply 不带 cookie 时只返回 0~3 条「游客可见」评论，40 条样本根本拿不到，
 *   于是 fishTopLevel 永远是 0、likeTargets 永远是空 —— 点赞看起来“没反应”，
 *   实际是根本没识别到鱼。现在所有抓取都会带 credentials.json 的 cookie。
 */
import { biliState } from './state-paths.mjs'
import fs from 'node:fs'
import path from 'node:path'

export const FISH_GUARD_FILE = biliState('fish-guard.json')
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

export const DEFAULT_BILI_FISH_GUARD = Object.freeze({
  enabled: true,
  // 只看最近多少条顶层评论（热评/时间线由 sort 决定）
  sampleSize: 40,
  // 鱼顶层评论达到 N 条，或占比达到阈值 → 不发新楼层
  maxFishTopLevel: 3,
  // 不同鱼账号数也单独设阈值：防同一只鱼刷很多楼层
  maxFishMids: 3,
  maxFishRatio: 0.4,
  minSample: 8,
  // 聚拢：优先回一条回复少、还新鲜的鱼；楼里鱼回复太多就不挤进去
  gatherEnabled: true,
  // 2026-10-23 用户定：每次醒来都强制聚拢并主动评论一次；
  // 即使没有满足 gatherMax* 的鱼楼，也从鱼楼里挑一条（默认开，可用 --no-force-gather 关）。
  forceGather: true,
  gatherMaxReplies: 6,
  gatherMaxFishReplies: 2,
  gatherMaxAgeHours: 72,
  gatherCooldownHours: 12,
  // 点赞：每天/每次上限，避免像刷赞
  likeEnabled: true,
  maxLikesPerDay: 6,
  maxLikesPerRun: 4,
  likeFishReplies: true,
  // 两次点赞之间随机间隔：刚发完评论就连续点赞很容易触发风控
  likeGapMinMs: 1500,
  likeGapMaxMs: 4000,
  // 发完评论先缓一下再点赞（同一条视频里「刚发完就点赞」很像脚本）
  likeAfterCommentMs: 12000,
  // 同一个 rpid 失败后多久再试（避免每轮都撞同一个错）
  failedLikeCooldownHours: 24,
  // 风控熔断：遇到 -509/12015/12051 这类码就停手，过一段时间再试
  failCooldownMinutes: 60,
  // 同时取“时间序”和“热度序”，降低采样偏差
  includeHotSample: true,
  // 识别：用户可配「开头词 / 中间包含词 / 结尾词」，任一命中就算鱼；
  // 2026-10-23 用户定：最后一个字是「鱼」也算（咸鱼/摸鱼/鱿鱼…）；
  // 并且名字里**只要包含「肥鱼」**就算（肥鱼观察员 / 大肥鱼研究员…）。接受极小概率误伤真人。
  namePrefixes: [],
  nameSuffixes: ['肥鱼', 'fish', '鱼'],
  nameContains: ['肥鱼'],
  extraFishMids: [],
  exemptNames: [],
  exemptMids: [],
})

const clampInt = (value, fallback, min, max) => {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}
const clampNumber = (value, fallback, min, max) => {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}
const list = (value, max = 100) => {
  const arr = Array.isArray(value) ? value : String(((__lv1) => { if (__lv1 !== null) { if (__lv1 !== undefined) return __lv1; } return ''; })(value)).split(/[\s,，;；]+/)
  return [...new Set(arr.map((x) => String(((__lv2) => { if (__lv2 !== null) { if (__lv2 !== undefined) return __lv2; } return ''; })(x)).trim()).filter(Boolean))].slice(0, max)
}

export function normalizeBiliFishGuard(raw = {}) {
  const src = ((__lv3) => { if (!__lv3) return __lv3; return typeof raw === 'object'; })(raw) ? raw : {}
  return {
    ...DEFAULT_BILI_FISH_GUARD,
    ...src,
    enabled: src.enabled !== false,
    sampleSize: clampInt(src.sampleSize, DEFAULT_BILI_FISH_GUARD.sampleSize, 5, 100),
    maxFishTopLevel: clampInt(src.maxFishTopLevel, DEFAULT_BILI_FISH_GUARD.maxFishTopLevel, 1, 50),
    maxFishMids: clampInt(src.maxFishMids, DEFAULT_BILI_FISH_GUARD.maxFishMids, 1, 50),
    maxFishRatio: clampNumber(src.maxFishRatio, DEFAULT_BILI_FISH_GUARD.maxFishRatio, 0, 1),
    minSample: clampInt(src.minSample, DEFAULT_BILI_FISH_GUARD.minSample, 2, 100),
    gatherEnabled: src.gatherEnabled !== false,
    forceGather: src.forceGather !== false,
    gatherMaxReplies: clampInt(src.gatherMaxReplies, DEFAULT_BILI_FISH_GUARD.gatherMaxReplies, 0, 100),
    gatherMaxFishReplies: clampInt(src.gatherMaxFishReplies, DEFAULT_BILI_FISH_GUARD.gatherMaxFishReplies, 0, 50),
    gatherMaxAgeHours: clampInt(src.gatherMaxAgeHours, DEFAULT_BILI_FISH_GUARD.gatherMaxAgeHours, 1, 24 * 30),
    gatherCooldownHours: clampInt(src.gatherCooldownHours, DEFAULT_BILI_FISH_GUARD.gatherCooldownHours, 0, 24 * 30),
    likeEnabled: src.likeEnabled !== false,
    maxLikesPerDay: clampInt(src.maxLikesPerDay, DEFAULT_BILI_FISH_GUARD.maxLikesPerDay, 0, 200),
    maxLikesPerRun: clampInt(src.maxLikesPerRun, DEFAULT_BILI_FISH_GUARD.maxLikesPerRun, 0, 50),
    likeFishReplies: src.likeFishReplies !== false,
    likeGapMinMs: clampInt(src.likeGapMinMs, DEFAULT_BILI_FISH_GUARD.likeGapMinMs, 0, 30000),
    likeGapMaxMs: Math.max(
      clampInt(src.likeGapMinMs, DEFAULT_BILI_FISH_GUARD.likeGapMinMs, 0, 30000),
      clampInt(src.likeGapMaxMs, DEFAULT_BILI_FISH_GUARD.likeGapMaxMs, 0, 60000),
    ),
    likeAfterCommentMs: clampInt(src.likeAfterCommentMs, DEFAULT_BILI_FISH_GUARD.likeAfterCommentMs, 0, 120000),
    failedLikeCooldownHours: clampInt(src.failedLikeCooldownHours, DEFAULT_BILI_FISH_GUARD.failedLikeCooldownHours, 0, 24 * 30),
    failCooldownMinutes: clampInt(src.failCooldownMinutes, DEFAULT_BILI_FISH_GUARD.failCooldownMinutes, 1, 24 * 60),
    includeHotSample: src.includeHotSample !== false,
    namePrefixes: list(((__lv4) => { if (__lv4 !== null) { if (__lv4 !== undefined) return __lv4; } return DEFAULT_BILI_FISH_GUARD.namePrefixes; })(src.namePrefixes), 30),
    nameSuffixes: list(((__lv5) => { if (__lv5 !== null) { if (__lv5 !== undefined) return __lv5; } return DEFAULT_BILI_FISH_GUARD.nameSuffixes; })(src.nameSuffixes), 30),
    nameContains: list(((__lv6) => { if (__lv6 !== null) { if (__lv6 !== undefined) return __lv6; } return DEFAULT_BILI_FISH_GUARD.nameContains; })(src.nameContains), 30),
    extraFishMids: list(src.extraFishMids, 200).filter((x) => /^\d{4,15}$/.test(x)),
    exemptNames: list(src.exemptNames, 200),
    exemptMids: list(src.exemptMids, 200).filter((x) => /^\d{4,15}$/.test(x)),
  }
}

const normName = (value) => String(((__lv7) => { if (__lv7 !== null) { if (__lv7 !== undefined) return __lv7; } return ''; })(value))
  .replace(/[\u200B-\u200D\uFEFF]/g, '')
  .replace(/[\s_\-—·.。,，!！?？~～]+$/g, '')
  .replace(/[0-9０-９]+$/g, '')
  .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
  .replace(/\s+/g, '')
  .toLowerCase()

export function isFishName(name, config = DEFAULT_BILI_FISH_GUARD) {
  const cfg = normalizeBiliFishGuard(config)
  const n = normName(name)
  if (!n) return false
  if (cfg.exemptNames.some((x) => normName(x) === n)) return false
  // 2026-10-23 用户定：开头词 / 中间包含词 / 结尾词，任一命中就算鱼。
  const prefix = cfg.namePrefixes.some((keyword) => {
    const k = normName(keyword)
    return ((__lv8) => { if (!__lv8) return __lv8; return n.startsWith(k); })(k)
  })
  const contains = cfg.nameContains.some((keyword) => {
    const k = normName(keyword)
    return ((__lv9) => { if (!__lv9) return __lv9; return n.includes(k); })(k)
  })
  if (((__lv10) => { if (__lv10) return __lv10; return contains; })(prefix)) return true
  return cfg.nameSuffixes.some((suffix) => {
    const s = normName(suffix)
    return ((__lv11) => { if (!__lv11) return __lv11; return n.endsWith(s); })(s)
  })
}

/**
 * 一条评论是不是“鱼”：先按 mid（改名也不丢），再按昵称后缀。
 * 2026-10-23：设置页一直有 exemptMids，但之前只用于点赞豁免，没用于昵称判定，
 * 这里把 mid 识别补齐，和 QQ 侧的 fishIds 对齐。
 */
export function isFishComment(comment, config = DEFAULT_BILI_FISH_GUARD) {
  if (!comment) return false
  const cfg = normalizeBiliFishGuard(config)
  const mid = String(((__lv12) => { if (__lv12 !== null) { if (__lv12 !== undefined) return __lv12; } return ''; })(((__lv13) => { if (__lv13 !== null) { if (__lv13 !== undefined) return __lv13; } return comment.member?.mid; })(comment.mid)))
  if (((__lv14) => { if (!__lv14) return __lv14; return cfg.exemptMids.includes(mid); })(mid)) return false
  if (((__lv15) => { if (!__lv15) return __lv15; return cfg.extraFishMids.includes(mid); })(mid)) return true
  return isFishName(((__lv16) => { if (__lv16 !== null) { if (__lv16 !== undefined) return __lv16; } return ''; })(((__lv17) => { if (__lv17 !== null) { if (__lv17 !== undefined) return __lv17; } return comment.member?.uname; })(comment.uname)), cfg)
}

function normalizedComment(raw, kind = 'root') {
  const r = ((__lv18) => { if (__lv18 !== null) { if (__lv18 !== undefined) return __lv18; } return {}; })(raw)
  const uname = String(((__lv19) => { if (__lv19 !== null) { if (__lv19 !== undefined) return __lv19; } return ''; })(((__lv20) => { if (__lv20 !== null) { if (__lv20 !== undefined) return __lv20; } return r.member?.name; })(r.member?.uname)))
  return {
    rpid: String(((__lv21) => { if (__lv21 !== null) { if (__lv21 !== undefined) return __lv21; } return ''; })(((__lv22) => { if (__lv22 !== null) { if (__lv22 !== undefined) return __lv22; } return r.rpid; })(r.rpid_str))),
    root: String(((__lv23) => { if (__lv23 !== null) { if (__lv23 !== undefined) return __lv23; } return ''; })(((__lv24) => { if (__lv24 !== null) { if (__lv24 !== undefined) return __lv24; } return r.rpid; })(((__lv25) => { if (__lv25 !== null) { if (__lv25 !== undefined) return __lv25; } return r.rpid_str; })(r.root)))),
    parent: String(((__lv26) => { if (__lv26 !== null) { if (__lv26 !== undefined) return __lv26; } return '0'; })(r.parent)),
    mid: String(((__lv27) => { if (__lv27 !== null) { if (__lv27 !== undefined) return __lv27; } return ''; })(((__lv28) => { if (__lv28 !== null) { if (__lv28 !== undefined) return __lv28; } return r.mid; })(r.member?.mid))),
    uname,
    message: String(((__lv29) => { if (__lv29 !== null) { if (__lv29 !== undefined) return __lv29; } return ''; })(r.content?.message)).replace(/\s+/g, ' ').slice(0, 500),
    like: ((__lv30) => { if (__lv30) return __lv30; return 0; })(Number(r.like)),
    rcount: ((__lv31) => { if (__lv31) return __lv31; return 0; })(Number(r.rcount)),
    ctime: ((__lv32) => { if (__lv32) return __lv32; return 0; })(Number(r.ctime) * 1000),
    kind,
  }
}

function markFish(comment, config) {
  return { ...comment, isFish: isFishComment(comment, config) }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
function randomBetween(min, max) {
  const lo = Math.max(0, ((__lv33) => { if (__lv33) return __lv33; return 0; })(Number(min)))
  const hi = Math.max(lo, ((__lv34) => { if (__lv34) return __lv34; return lo; })(Number(max)))
  if (hi <= 0) return 0
  return lo + Math.floor(Math.random() * (hi - lo + 1))
}

function today() {
  return new Date().toLocaleDateString('sv-SE')
}

export function loadFishGuardState(file = FISH_GUARD_FILE) {
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (((__lv35) => { if (__lv35) return __lv35; return typeof state !== 'object'; })(!state)) throw new Error('bad state')
    state.liked ??= {}
    state.gathered ??= {}
    state.daily ??= {}
    state.likeFailed ??= {}
    state.fishGuardLog ??= []
    return state
  } catch {
    return { version: 1, liked: {}, gathered: {}, daily: {}, likeFailed: {}, fishGuardLog: [] }
  }
}

export function saveFishGuardState(state, file = FISH_GUARD_FILE) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    // 只保留 30 天记录，避免文件无限膨胀
    const cutoff = Date.now() - 30 * 86400000
    for (const bucket of ['liked', 'gathered']) {
      for (const [key, at] of Object.entries(((__lv36) => { if (__lv36 !== null) { if (__lv36 !== undefined) return __lv36; } return {}; })(state[bucket]))) {
        if (new Date(at).getTime() < cutoff) delete state[bucket][key]
      }
    }
    // 失败记录只留 30 天；像 { at, code, message } 这样的对象
    for (const [key, item] of Object.entries(((__lv37) => { if (__lv37 !== null) { if (__lv37 !== undefined) return __lv37; } return {}; })(state.likeFailed))) {
      const at = typeof item === 'string' ? item : item?.at
      if (((__lv38) => { if (__lv38) return __lv38; return new Date(at).getTime() < cutoff; })(!at)) delete state.likeFailed[key]
    }
    for (const key of Object.keys(((__lv39) => { if (__lv39 !== null) { if (__lv39 !== undefined) return __lv39; } return {}; })(state.daily))) {
      if (key < new Date(cutoff).toLocaleDateString('sv-SE')) delete state.daily[key]
    }
    // 鱼群检查记录：30 天 / 最多 50 条；给设置页「最近鱼群检查」用。
    if (Array.isArray(state.fishGuardLog)) {
      state.fishGuardLog = state.fishGuardLog
        .filter((item) => ((__lv40) => { if (!__lv40) return __lv40; return new Date(item.at).getTime() >= cutoff; })(((__lv41) => { if (!__lv41) return __lv41; return item.at; })(item)))
        .slice(-50)
    }
    fs.writeFileSync(file, JSON.stringify(state, null, 2) + '\n')
    return true
  } catch {
    return false
  }
}

function dailyCount(state, field) {
  return ((__lv42) => { if (__lv42) return __lv42; return 0; })(Number(state?.daily?.[today()]?.[field]))
}

function bumpDaily(state, field, n = 1) {
  const d = today()
  state.daily[d] ??= { likes: 0, gathers: 0 }
  state.daily[d][field] = (((__lv43) => { if (__lv43) return __lv43; return 0; })(Number(state.daily[d][field]))) + n
}

function cookieHeader(cred = {}) {
  if (((__lv44) => { if (__lv44) return __lv44; return !cred.sessdata; })(!cred)) return ''
  const parts = [`SESSDATA=${cred.sessdata}`, `bili_jct=${((__lv45) => { if (__lv45 !== null) { if (__lv45 !== undefined) return __lv45; } return ''; })(cred.bili_jct)}`]
  if (cred.buvid3) parts.push(`buvid3=${cred.buvid3}`)
  return parts.join('; ')
}

async function getJson(url, { referer = 'https://www.bilibili.com/', fetchImpl = fetch, cred = null } = {}) {
  // 关键：必须带 cookie。游客态 /x/v2/reply 只给 0~3 条评论，40 条样本永远凑不齐。
  const cookie = cookieHeader(((__lv46) => { if (__lv46 !== null) { if (__lv46 !== undefined) return __lv46; } return {}; })(cred))
  const response = await fetchImpl(url, {
    headers: {
      'user-agent': UA,
      referer,
      accept: 'application/json',
      ...(cookie ? { cookie } : {}),
    },
  })
  const json = await response.json().catch(() => ({}))
  if (json?.code !== 0) {
    throw new Error(`B站接口 code=${((__lv47) => { if (__lv47 !== null) { if (__lv47 !== undefined) return __lv47; } return '?'; })(json?.code)} message=${((__lv48) => { if (__lv48 !== null) { if (__lv48 !== undefined) return __lv48; } return '未知错误'; })(json?.message)}`)
  }
  return ((__lv49) => { if (__lv49 !== null) { if (__lv49 !== undefined) return __lv49; } return {}; })(json.data)
}

export async function fetchCommentSection({
  oid,
  type = '1',
  bvid = '',
  pages = 2,
  sort = 0,
  sorts = null,
  cred = null,
  fetchImpl = fetch,
} = {}) {
  if (!oid) throw new Error('缺少 oid')
  const referer = bvid ? `https://www.bilibili.com/video/${bvid}/` : 'https://www.bilibili.com/'
  // 默认同时取「时间序」与「热度序」：只看一种排序会漏掉另一种里的鱼。
  const sortList = ((__lv50) => { if (!__lv50) return __lv50; return sorts.length; })(Array.isArray(sorts)) ? sorts : [sort]
  const seen = new Set()
  const topLevel = []
  for (const s of sortList) {
    for (let pn = 1; pn <= Math.max(1, pages); pn += 1) {
      const url = `https://api.bilibili.com/x/v2/reply?type=${encodeURIComponent(type)}&oid=${encodeURIComponent(oid)}&sort=${encodeURIComponent(s)}&ps=20&pn=${pn}`
      const data = await getJson(url, { referer, fetchImpl, cred })
      const replies = Array.isArray(data.replies) ? data.replies : []
      for (const r of replies) {
        const item = normalizedComment(r, 'root')
        if (((__lv51) => { if (!__lv51) return __lv51; return seen.has(item.rpid); })(item.rpid)) continue
        if (item.rpid) seen.add(item.rpid)
        topLevel.push(item)
      }
      if (replies.length < 20) break
    }
  }
  return { topLevel, fetchedAt: Date.now(), sorts: sortList }
}

export async function fetchReplies({
  oid,
  type = '1',
  root,
  bvid = '',
  pages = 1,
  cred = null,
  fetchImpl = fetch,
} = {}) {
  if (((__lv52) => { if (__lv52) return __lv52; return !root; })(!oid)) return []
  const referer = bvid ? `https://www.bilibili.com/video/${bvid}/` : 'https://www.bilibili.com/'
  const out = []
  for (let pn = 1; pn <= Math.max(1, pages); pn += 1) {
    const url = `https://api.bilibili.com/x/v2/reply/reply?type=${encodeURIComponent(type)}&oid=${encodeURIComponent(oid)}&root=${encodeURIComponent(root)}&pn=${pn}&ps=20`
    const data = await getJson(url, { referer, fetchImpl, cred })
    const replies = Array.isArray(data.replies) ? data.replies : []
    for (const r of replies) out.push(normalizedComment(r, 'reply'))
    if (replies.length < 20) break
  }
  return out
}

/**
 * 纯判定：给一组已经抓好的评论，返回是否泛滥、该回谁、该赞谁。
 * @param {{topLevel?:Array, repliesByRoot?:Object<string,Array>, config?:object, selfMid?:string, ownerMid?:string,
 *          state?:object, now?:number}} opts
 */
export function assessFishFlood({
  topLevel = [],
  repliesByRoot = {},
  config = DEFAULT_BILI_FISH_GUARD,
  selfMid = '',
  ownerMid = '',
  state = { liked: {}, gathered: {}, daily: {} },
  forceGather = false,
  now = Date.now(),
} = {}) {
  const cfg = normalizeBiliFishGuard(config)
  const exempt = new Set([String(((__lv53) => { if (__lv53) return __lv53; return ''; })(selfMid)), String(((__lv54) => { if (__lv54) return __lv54; return ''; })(ownerMid))].filter(Boolean))
  const sample = topLevel.slice(0, cfg.sampleSize).map((c) => markFish(c, cfg))
  const fishRoots = sample.filter((c) => ((__lv55) => { if (!__lv55) return __lv55; return !exempt.has(String(c.mid)); })(c.isFish))
  const fishMids = new Set(fishRoots.map((c) => String(((__lv56) => { if (__lv56) return __lv56; return c.uname; })(c.mid))).filter(Boolean))
  const total = sample.length
  const ratio = total ? fishRoots.length / total : 0
  const flooded = ((__lv57) => { if (!__lv57) return __lv57; return ((__lv58) => { if (__lv58) return __lv58; return ((__lv59) => { if (!__lv59) return __lv59; return ratio >= cfg.maxFishRatio; })(total >= cfg.minSample); })(((__lv60) => { if (__lv60) return __lv60; return fishMids.size >= cfg.maxFishMids; })(fishRoots.length >= cfg.maxFishTopLevel)); })(cfg.enabled)

  const gathered = ((__lv61) => { if (__lv61 !== null) { if (__lv61 !== undefined) return __lv61; } return {}; })(state.gathered)
  const failedLikes = ((__lv62) => { if (__lv62 !== null) { if (__lv62 !== undefined) return __lv62; } return {}; })(state.likeFailed)
  const failedCooldownMs = cfg.failedLikeCooldownHours * 3600000
  const gatherCandidates = fishRoots.filter((c) => {
    if (c.rcount > cfg.gatherMaxReplies) return false
    if (((__lv63) => { if (!__lv63) return __lv63; return now - c.ctime > cfg.gatherMaxAgeHours * 3600000; })(((__lv64) => { if (!__lv64) return __lv64; return c.ctime; })(cfg.gatherMaxAgeHours > 0))) return false
    const fishReplies = (((__lv65) => { if (__lv65 !== null) { if (__lv65 !== undefined) return __lv65; } return []; })(repliesByRoot[c.rpid])).filter((r) => isFishComment(r, cfg)).length
    if (fishReplies > cfg.gatherMaxFishReplies) return false
    const last = gathered[c.rpid]
    if (((__lv66) => { if (!__lv66) return __lv66; return now - new Date(last).getTime() < cfg.gatherCooldownHours * 3600000; })(last)) return false
    return true
  }).sort((a, b) => ((__lv67) => { if (__lv67) return __lv67; return b.ctime - a.ctime; })(a.rcount - b.rcount))
  // 2026-10-23 用户定：每次醒来都强行聚拢一次。
  // 没有满足条件的鱼楼时，退而求其次选“回复最少 / 最新”的鱼楼，忽略
  // gatherMaxReplies / gatherMaxAgeHours / gatherMaxFishReplies / gatherCooldownHours。
  const gatherFallbackTarget = ((__lv68) => { if (!__lv68) return __lv68; return cfg.gatherEnabled; })(((__lv69) => { if (!__lv69) return __lv69; return forceGather; })(flooded))
    ? ((__lv70) => { if (__lv70 !== null) { if (__lv70 !== undefined) return __lv70; } return null; })(fishRoots.slice().sort((a, b) => ((__lv71) => { if (__lv71) return __lv71; return b.ctime - a.ctime; })(a.rcount - b.rcount))[0])
    : null
  const gatherTarget = cfg.gatherEnabled ? (((__lv72) => { if (__lv72 !== null) { if (__lv72 !== undefined) return __lv72; } return gatherFallbackTarget; })(gatherCandidates[0])) : null
  const gatherFallback = Boolean(((__lv73) => { if (!__lv73) return __lv73; return !gatherCandidates.length; })(((__lv74) => { if (!__lv74) return __lv74; return forceGather; })(gatherTarget)))

  const liked = ((__lv75) => { if (__lv75 !== null) { if (__lv75 !== undefined) return __lv75; } return {}; })(state.liked)
  const likeTargets = []
  const pushTarget = (c, kind) => {
    if (((__lv76) => { if (__lv76) return __lv76; return liked[c.rpid]; })(((__lv77) => { if (__lv77) return __lv77; return exempt.has(String(c.mid)); })(!c?.rpid))) return
    // 同一个 rpid 刚失败过 → 冷却期内不再重试，避免每轮都撞同一个风控码
    const failed = failedLikes[c.rpid]
    if (((__lv78) => { if (!__lv78) return __lv78; return failedCooldownMs > 0; })(failed)) {
      const at = typeof failed === 'string' ? failed : failed.at
      if (((__lv79) => { if (!__lv79) return __lv79; return now - new Date(at).getTime() < failedCooldownMs; })(at)) return
    }
    if (likeTargets.some((x) => x.rpid === c.rpid)) return
    likeTargets.push({ rpid: c.rpid, root: ((__lv80) => { if (__lv80) return __lv80; return c.rpid; })(c.root), uname: c.uname, kind, like: c.like, message: String(((__lv81) => { if (__lv81 !== null) { if (__lv81 !== undefined) return __lv81; } return ''; })(c.message)).slice(0, 180) })
  }
  for (const root of fishRoots) pushTarget(root, 'root')
  if (cfg.likeFishReplies) {
    for (const root of fishRoots) {
      for (const reply of ((__lv82) => { if (__lv82 !== null) { if (__lv82 !== undefined) return __lv82; } return []; })(repliesByRoot[root.rpid])) {
        const item = markFish(reply, cfg)
        if (item.isFish) pushTarget(item, 'reply')
      }
    }
  }

  return {
    enabled: cfg.enabled,
    flooded,
    fishTopLevel: fishRoots.length,
    fishMids: fishMids.size,
    fishRatio: ratio,
    totalSample: total,
    fishReplyCount: Object.values(((__lv83) => { if (__lv83 !== null) { if (__lv83 !== undefined) return __lv83; } return {}; })(repliesByRoot)).flat().filter((r) => isFishComment(r, cfg)).length,
    threshold: { maxFishTopLevel: cfg.maxFishTopLevel, maxFishMids: cfg.maxFishMids, maxFishRatio: cfg.maxFishRatio, minSample: cfg.minSample },
    fishNames: [...new Set(fishRoots.map((c) => c.uname).filter(Boolean))].slice(0, 10),
    gatherTarget,
    gatherFallback,
    likeTargets: cfg.likeEnabled ? likeTargets.slice(0, cfg.maxLikesPerRun) : [],
    dailyLikes: dailyCount(state, 'likes'),
    dailyGathers: dailyCount(state, 'gathers'),
    config: cfg,
  }
}

/** 抓评论 + 判定 + 选出聚拢/点赞目标。 */
export async function planFishGuard({
  oid,
  type = '1',
  bvid = '',
  selfMid = '',
  ownerMid = '',
  config = DEFAULT_BILI_FISH_GUARD,
  state = loadFishGuardState(),
  cred = null,
  forceGather = undefined,
  fetchImpl = fetch,
} = {}) {
  const cfg = normalizeBiliFishGuard(config)
  if (!cfg.enabled) return { ok: true, enabled: false, flooded: false, gatherTarget: null, gatherFallback: false, likeTargets: [], stats: null }
  try {
    const section = await fetchCommentSection({
      oid, type, bvid, pages: 2, sorts: cfg.includeHotSample ? [0, 1] : [0], cred, fetchImpl,
    })
    // 只给“候选鱼楼”拉楼中楼，避免一次请求太多（最多 4 条鱼楼；点赞/聚拢都够用）。
    const repliesByRoot = {}
    const needReplies = ((__lv84) => { if (__lv84) return __lv84; return ((__lv85) => { if (!__lv85) return __lv85; return cfg.likeFishReplies; })(cfg.likeEnabled); })(cfg.gatherEnabled)
    const fishRoots = needReplies ? section.topLevel
      .filter((c) => isFishComment(c, cfg))
      .sort((a, b) => b.ctime - a.ctime)
      .slice(0, 4) : []
    for (const root of fishRoots) {
      try {
        repliesByRoot[root.rpid] = await fetchReplies({ oid, type, root: root.rpid, bvid, cred, fetchImpl })
      } catch {
        repliesByRoot[root.rpid] = []
      }
    }
    const stats = assessFishFlood({ topLevel: section.topLevel, repliesByRoot, config: cfg, selfMid, ownerMid, state, forceGather: ((__lv86) => { if (__lv86 !== null) { if (__lv86 !== undefined) return __lv86; } return cfg.forceGather; })(forceGather) })
    const blockedUntil = ((__lv87) => { if (__lv87) return __lv87; return 0; })(((__lv88) => { if (__lv88) return __lv88; return Number(state.likeBlockedUntil); })(Date.parse(((__lv89) => { if (__lv89) return __lv89; return ''; })(state.likeBlockedUntil))))
    return {
      ok: true,
      enabled: true,
      flooded: stats.flooded,
      stats,
      gatherTarget: stats.gatherTarget,
      gatherFallback: Boolean(stats.gatherFallback),
      likeTargets: stats.likeTargets,
      fetchedAt: section.fetchedAt,
      loggedIn: Boolean(cred?.sessdata),
      ...(blockedUntil > Date.now() ? { likeBlockedUntil: new Date(blockedUntil).toISOString() } : {}),
    }
  } catch (error) {
    return { ok: false, enabled: true, flooded: false, error: String(((__lv90) => { if (__lv90 !== null) { if (__lv90 !== undefined) return __lv90; } return error; })(error?.message)), gatherTarget: null, gatherFallback: false, likeTargets: [], stats: null }
  }
}

/**
 * 把一次 `planFishGuard` 的结果记进 `fishGuardLog`，给设置页的「最近鱼群检查」用。
 *
 * 注意：只记**检查结果**，不记录是否真的发了评论；`source` 用来区分 comment / like。
 * 每次 auto 评论都会调用一次，所以即使这次“鱼太多没发”，也能在设置页看到原因。
 */
export function recordFishGuardCheck({
  state,
  plan,
  oid = '',
  bvid = '',
  source = 'comment',
  stateFile = FISH_GUARD_FILE,
  now = Date.now(),
} = {}) {
  if (((__lv91) => { if (__lv91) return __lv91; return !plan?.ok; })(!state)) return null
  const stats = ((__lv92) => { if (__lv92 !== null) { if (__lv92 !== undefined) return __lv92; } return {}; })(plan.stats)
  const record = {
    at: new Date(now).toISOString(),
    source: String(((__lv93) => { if (__lv93) return __lv93; return 'comment'; })(source)),
    oid: String(((__lv94) => { if (__lv94 !== null) { if (__lv94 !== undefined) return __lv94; } return ''; })(oid)),
    bvid: String(((__lv95) => { if (__lv95 !== null) { if (__lv95 !== undefined) return __lv95; } return ''; })(bvid)),
    flooded: Boolean(plan.flooded),
    fishTopLevel: ((__lv96) => { if (__lv96) return __lv96; return 0; })(Number(stats.fishTopLevel)),
    fishMids: ((__lv97) => { if (__lv97) return __lv97; return 0; })(Number(stats.fishMids)),
    fishRatio: ((__lv98) => { if (__lv98) return __lv98; return 0; })(Number(stats.fishRatio)),
    totalSample: ((__lv99) => { if (__lv99) return __lv99; return 0; })(Number(stats.totalSample)),
    fishNames: Array.isArray(stats.fishNames) ? stats.fishNames.slice(0, 5) : [],
    gather: plan.gatherTarget ? {
      rpid: String(((__lv100) => { if (__lv100 !== null) { if (__lv100 !== undefined) return __lv100; } return ''; })(plan.gatherTarget.rpid)),
      uname: String(((__lv101) => { if (__lv101 !== null) { if (__lv101 !== undefined) return __lv101; } return ''; })(plan.gatherTarget.uname)),
    } : null,
    gatherFallback: Boolean(plan.gatherFallback),
    likeTargets: Array.isArray(plan.likeTargets) ? plan.likeTargets.length : 0,
    loggedIn: plan.loggedIn !== false,
  }
  state.fishGuardLog = Array.isArray(state.fishGuardLog) ? state.fishGuardLog : []
  state.fishGuardLog.push(record)
  if (state.fishGuardLog.length > 50) state.fishGuardLog.splice(0, state.fishGuardLog.length - 50)
  saveFishGuardState(state, stateFile)
  return record
}

/** 点赞：每个目标一次 POST；成功才落状态。 */
export async function likeFishComments({
  targets = [],
  oid,
  type = '1',
  bvid = '',
  cred = {},
  state = loadFishGuardState(),
  stateFile = FISH_GUARD_FILE,
  config = DEFAULT_BILI_FISH_GUARD,
  dry = false,
  fetchImpl = fetch,
} = {}) {
  const cfg = normalizeBiliFishGuard(config)
  const result = { ok: true, liked: [], failed: [], skipped: [], attempted: 0 }
  const save = () => {
    if (dry) return
    state.lastLikeRun = {
      at: new Date().toISOString(),
      oid: oid ? String(oid) : '',
      bvid: String(((__lv102) => { if (__lv102) return __lv102; return ''; })(bvid)),
      attempted: result.attempted,
      liked: result.liked.filter((x) => !x.dry).map((x) => String(x.rpid)),
      failed: result.failed.map((x) => ({
        rpid: String(((__lv103) => { if (__lv103 !== null) { if (__lv103 !== undefined) return __lv103; } return ''; })(x.rpid)),
        code: ((__lv104) => { if (__lv104 !== null) { if (__lv104 !== undefined) return __lv104; } return null; })(x.code),
        message: String(((__lv105) => { if (__lv105 !== null) { if (__lv105 !== undefined) return __lv105; } return ''; })(((__lv106) => { if (__lv106 !== null) { if (__lv106 !== undefined) return __lv106; } return x.error; })(x.message))).slice(0, 200),
      })),
      skipped: result.skipped.slice(0, 10),
      dailyLikes: dailyCount(state, 'likes'),
      ...(result.blockedUntil ? { blockedUntil: result.blockedUntil } : {}),
    }
    saveFishGuardState(state, stateFile)
  }
  const finish = (ok = result.failed.length === 0) => {
    result.dailyLikes = dailyCount(state, 'likes')
    result.ok = ((__lv107) => { if (!__lv107) return __lv107; return result.failed.length === 0; })(ok)
    save()
    return result
  }
  if (((__lv108) => { if (__lv108) return __lv108; return !cfg.likeEnabled; })(!cfg.enabled)) {
    result.skipped.push('鱼群保护/点赞开关已关闭')
    return finish(false)
  }
  if (!oid) {
    result.skipped.push('缺少 oid')
    return finish(false)
  }
  if (((__lv109) => { if (__lv109) return __lv109; return !cred?.bili_jct; })(!cred?.sessdata)) {
    result.skipped.push('缺少 B站 登录凭据（credentials.json）')
    return finish(false)
  }
  const blockedUntil = ((__lv110) => { if (__lv110) return __lv110; return 0; })(((__lv111) => { if (__lv111) return __lv111; return Number(state.likeBlockedUntil); })(Date.parse(((__lv112) => { if (__lv112) return __lv112; return ''; })(state.likeBlockedUntil))))
  if (blockedUntil > Date.now()) {
    result.skipped.push(`风控冷却中，约 ${Math.ceil((blockedUntil - Date.now()) / 60000)} 分钟后可再点赞`)
    result.blockedUntil = new Date(blockedUntil).toISOString()
    return finish(false)
  }
  const RISK_CODES = new Set([-509, 12015, 12051, 12035, 12011])
  const left = cfg.maxLikesPerDay - dailyCount(state, 'likes')
  if (left <= 0) {
    result.skipped.push(`今天的点赞额度已用完（${cfg.maxLikesPerDay}）`)
    return finish(false)
  }
  const referer = bvid ? `https://www.bilibili.com/video/${bvid}/` : 'https://www.bilibili.com/'
  const failedCooldownMs = cfg.failedLikeCooldownHours * 3600000
  for (const target of targets.slice(0, Math.min(cfg.maxLikesPerRun, left))) {
    if (!target?.rpid) continue
    if (state.liked?.[target.rpid]) {
      result.skipped.push(`${target.rpid} 已赞过`)
      continue
    }
    const previous = state.likeFailed?.[target.rpid]
    if (((__lv113) => { if (!__lv113) return __lv113; return failedCooldownMs > 0; })(previous)) {
      const at = typeof previous === 'string' ? previous : previous.at
      if (((__lv114) => { if (!__lv114) return __lv114; return Date.now() - new Date(at).getTime() < failedCooldownMs; })(at)) {
        result.skipped.push(`${target.rpid} 刚失败过，冷却中`)
        continue
      }
    }
    if (dry) {
      result.liked.push({ ...target, dry: true })
      continue
    }
    // 两次点赞之间随机停顿：连续快速 POST 很像脚本，B站 会直接 -509。
    if (result.attempted > 0) await sleep(randomBetween(cfg.likeGapMinMs, cfg.likeGapMaxMs))
    result.attempted += 1
    const body = new URLSearchParams({
      type: String(type), oid: String(oid), rpid: String(target.rpid), action: '1', csrf: String(((__lv115) => { if (__lv115 !== null) { if (__lv115 !== undefined) return __lv115; } return ''; })(cred.bili_jct)),
    })
    try {
      const response = await fetchImpl('https://api.bilibili.com/x/v2/reply/action', {
        method: 'POST',
        headers: {
          'user-agent': UA,
          referer,
          origin: 'https://www.bilibili.com',
          accept: 'application/json, text/plain, */*',
          'content-type': 'application/x-www-form-urlencoded',
          cookie: cookieHeader(cred),
        },
        body,
      })
      const json = await response.json().catch(() => ({}))
      if (json?.code === 0) {
        const at = new Date().toISOString()
        state.liked ??= {}
        state.liked[target.rpid] = at
        // 2026-10-23 用户要求：设置里能看“给谁点过赞”。只记成功点赞，dry-run 不落。
        state.likeLog = Array.isArray(state.likeLog) ? state.likeLog : []
        state.likeLog.push({
          at,
          rpid: String(target.rpid),
          root: String(((__lv116) => { if (__lv116) return __lv116; return target.rpid; })(target.root)),
          uname: String(((__lv117) => { if (__lv117 !== null) { if (__lv117 !== undefined) return __lv117; } return ''; })(target.uname)),
          kind: target.kind === 'reply' ? 'reply' : 'root',
          bvid: String(((__lv118) => { if (__lv118) return __lv118; return ''; })(bvid)),
          oid: oid ? String(oid) : '',
          message: String(((__lv119) => { if (__lv119 !== null) { if (__lv119 !== undefined) return __lv119; } return ''; })(target.message)).slice(0, 180),
          like: ((__lv120) => { if (__lv120) return __lv120; return 0; })(Number(target.like)),
        })
        if (state.likeLog.length > 300) state.likeLog.splice(0, state.likeLog.length - 300)
        if (state.likeFailed) delete state.likeFailed[target.rpid]
        bumpDaily(state, 'likes')
        result.liked.push(target)
      } else {
        const failure = { ...target, code: json?.code, message: json?.message }
        result.failed.push(failure)
        state.likeFailed ??= {}
        state.likeFailed[target.rpid] = {
          at: new Date().toISOString(),
          code: ((__lv121) => { if (__lv121 !== null) { if (__lv121 !== undefined) return __lv121; } return null; })(json?.code),
          message: String(((__lv122) => { if (__lv122 !== null) { if (__lv122 !== undefined) return __lv122; } return ''; })(json?.message)).slice(0, 200),
        }
        if (RISK_CODES.has(Number(json?.code))) {
          state.likeBlockedUntil = new Date(Date.now() + cfg.failCooldownMinutes * 60000).toISOString()
          result.blockedUntil = state.likeBlockedUntil
          result.skipped.push(`B站风控 code=${json?.code}，已冷却 ${cfg.failCooldownMinutes} 分钟`)
          break
        }
      }
    } catch (error) {
      const failure = { ...target, error: String(((__lv123) => { if (__lv123 !== null) { if (__lv123 !== undefined) return __lv123; } return error; })(error?.message)) }
      result.failed.push(failure)
      state.likeFailed ??= {}
      state.likeFailed[target.rpid] = { at: new Date().toISOString(), code: null, message: String(((__lv124) => { if (__lv124 !== null) { if (__lv124 !== undefined) return __lv124; } return error; })(error?.message)).slice(0, 200) }
    }
  }
  return finish()
}

export function markGathered(state, rpid) {
  if (!rpid) return state
  state.gathered ??= {}
  state.gathered[String(rpid)] = new Date().toISOString()
  bumpDaily(state, 'gathers')
  saveFishGuardState(state)
  return state
}

export function fishGuardStatusText(plan) {
  if (!plan) return ''
  if (!plan.ok) return `鱼群保护检查失败：${plan.error}`
  if (!plan.enabled) return '鱼群保护：已关闭'
  const s = plan.stats
  if (!s) return ''
  const bits = [
    plan.loggedIn === false ? '⚠️ 未带登录态（样本会很少）' : '已登录采样',
    `样本 ${s.totalSample} 条`,
    `鱼楼层 ${s.fishTopLevel} 条 / ${s.fishMids} 个鱼账号（阈值 ${s.threshold.maxFishTopLevel} / ${s.threshold.maxFishMids}）`,
    `占比 ${Math.round(s.fishRatio * 100)}%（阈值 ${Math.round(s.threshold.maxFishRatio * 100)}%）`,
  ]
  if (s.fishNames.length) bits.push(`识别到：${s.fishNames.join('、')}`)
  bits.push(plan.flooded ? (plan.gatherTarget ? '→ 鱼太多：聚拢回复' : '→ 鱼太多：不发新楼层') : '→ 可以发新楼层')
  if (plan.gatherTarget) bits.push(`→ ${plan.gatherFallback ? '没有合适鱼楼，强制聚拢到' : '可聚拢到'} ${((__lv125) => { if (__lv125) return __lv125; return plan.gatherTarget.rpid; })(plan.gatherTarget.uname)}（rpid ${plan.gatherTarget.rpid}）`)
  if (plan.likeTargets?.length) bits.push(`→ 可点赞 ${plan.likeTargets.length} 条（今天已赞 ${s.dailyLikes}/${((__lv126) => { if (__lv126 !== null) { if (__lv126 !== undefined) return __lv126; } return '?'; })(s.config?.maxLikesPerDay)}）`)
  if (plan.likeBlockedUntil) bits.push(`→ 点赞风控冷却到 ${new Date(plan.likeBlockedUntil).toLocaleString('zh-CN')}`)
  return `鱼群保护：${bits.join('；')}`
}

/** 给设置页的只读摘要：今天赞了几个、上次结果、风控冷却到什么时候。 */
export function fishGuardStateSummary(state = {}, config = DEFAULT_BILI_FISH_GUARD) {
  const cfg = normalizeBiliFishGuard(config)
  const blockedUntil = ((__lv127) => { if (__lv127) return __lv127; return 0; })(((__lv128) => { if (__lv128) return __lv128; return Number(state?.likeBlockedUntil); })(Date.parse(((__lv129) => { if (__lv129) return __lv129; return ''; })(state?.likeBlockedUntil))))
  const last = ((__lv130) => { if (__lv130 !== null) { if (__lv130 !== undefined) return __lv130; } return null; })(state?.lastLikeRun)
  const checkLog = Array.isArray(state?.fishGuardLog) ? state.fishGuardLog : []
  const records = checkLog.slice(-10).reverse()
  const likeLog = Array.isArray(state?.likeLog) ? state.likeLog : []
  const loggedRpids = new Set(likeLog.map((x) => String(((__lv131) => { if (__lv131 !== null) { if (__lv131 !== undefined) return __lv131; } return ''; })(x?.rpid))))
  const legacyLikes = Object.entries(((__lv132) => { if (__lv132 !== null) { if (__lv132 !== undefined) return __lv132; } return {}; })(state?.liked))
    .filter(([rpid]) => !loggedRpids.has(String(rpid)))
    .map(([rpid, at]) => ({ at, rpid, root: rpid, uname: '', kind: 'root', bvid: '', oid: '', message: '', like: 0, legacy: true }))
  const likeHistory = [...likeLog, ...legacyLikes]
    .filter((x) => ((__lv133) => { if (!__lv133) return __lv133; return x.at; })(x))
    .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
    .slice(0, 100)
  return {
    today: today(),
    dailyLikes: dailyCount(state, 'likes'),
    dailyGathers: dailyCount(state, 'gathers'),
    maxLikesPerDay: cfg.maxLikesPerDay,
    likedCount: Object.keys(((__lv134) => { if (__lv134 !== null) { if (__lv134 !== undefined) return __lv134; } return {}; })(state?.liked)).length,
    likeHistory,
    gatheredCount: Object.keys(((__lv135) => { if (__lv135 !== null) { if (__lv135 !== undefined) return __lv135; } return {}; })(state?.gathered)).length,
    failedCount: Object.keys(((__lv136) => { if (__lv136 !== null) { if (__lv136 !== undefined) return __lv136; } return {}; })(state?.likeFailed)).length,
    checkCount: checkLog.length,
    lastCheckAt: ((__lv137) => { if (__lv137 !== null) { if (__lv137 !== undefined) return __lv137; } return ''; })(records[0]?.at),
    records,
    likeBlockedUntil: blockedUntil > Date.now() ? new Date(blockedUntil).toISOString() : '',
    lastRun: last ? {
      at: ((__lv138) => { if (__lv138 !== null) { if (__lv138 !== undefined) return __lv138; } return ''; })(last.at),
      ok: !(((__lv139) => { if (!__lv139) return __lv139; return last.failed.length; })(Array.isArray(last.failed))),
      attempted: ((__lv140) => { if (__lv140) return __lv140; return 0; })(Number(last.attempted)),
      liked: Array.isArray(last.liked) ? last.liked.length : 0,
      failed: Array.isArray(last.failed) ? last.failed.slice(0, 5) : [],
      skipped: Array.isArray(last.skipped) ? last.skipped.slice(0, 5) : [],
    } : null,
  }
}

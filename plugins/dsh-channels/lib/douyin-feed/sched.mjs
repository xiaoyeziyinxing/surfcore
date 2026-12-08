/**
 * lib/douyin-feed/sched.mjs —— 刷视频时刻表纯函数（阶段 B，照抄 dsh-douyin-watch/lib/sched.mjs）
 * ============================================================================
 * 三件事：localDateKey（本地日期）/ expandWindows（时段展开，含尾段）/ planWindowSlots（段内摊点）。
 * 判据一条不改：UTC+8 本地日期、跨零点、尾段继承本行条数、今晚优先尾段最后、段长÷条数随机取点、
 * burst 压在第一个未过期段开头每 1~2 分钟一条。planWindowSlots 会就地改 segs[i].per。
 * 本文件不用 && / || / ??（本包编码约定）。
 * ============================================================================
 */

/** 本地日期键 'YYYY-MM-DD'（不用 toISOString：那是 UTC） */
export function localDateKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}

const DAY = 24 * 3600 * 1000
const toMin = (s) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || ''))
  return m ? Number(m[1]) * 60 + Number(m[2]) : null
}

/**
 * 把 'HH:MM-HH:MM' 展开成今天的毫秒区间（支持跨零点），带上每段自己看几条。
 * 尾段：同一行按昨天锚一次，只有 now 还落在里面时才加；per 继承本行条数（不强制 0）。
 */
export function expandWindows(wins, pers, now = Date.now()) {
  const base = new Date(now)
  base.setHours(0, 0, 0, 0)
  const dayStart = base.getTime()
  const out = []
  for (let i = 0; i < wins.length; i += 1) {
    const p = String(wins[i]).split('-')
    const a = toMin(p[0])
    const b = toMin(p[1])
    if (a == null || b == null) continue
    const s = dayStart + a * 60000
    let e = dayStart + b * 60000
    if (e <= s) e += DAY
    out.push({ s, e, per: Math.max(0, Number(pers[i]) || 0) })
    const ps = s - DAY
    const pe = e - DAY
    if (now >= ps && now < pe) out.push({ s: ps, e: pe, per: Math.max(0, Number(pers[i]) || 0), tail: true })
  }
  return out.filter((x) => x.e > x.s).sort((a, b) => a.s - b.s)
}

/**
 * 按时间段摊点。会就地改 segs[i].per（没填条数的段按段长分剩余额度）。
 * 两层上限：每段自己填的条数 + perDay 天花板；今晚优先、尾段最后。
 * @returns {{slots:number[], notes:string[]}}
 */
export function planWindowSlots(segs, perDay, now = Date.now(), burst = false, rand = Math.random) {
  const n = Math.max(1, perDay)
  const notes = []
  const hm = (ms) => new Date(ms).toTimeString().slice(0, 5)

  const asked = segs.reduce((a, s) => a + s.per, 0)
  const blanks = segs.filter((s) => !s.per)
  const spare = Math.max(0, n - asked)
  if (blanks.length && spare > 0) {
    const lenAll = blanks.reduce((a, s) => a + (s.e - s.s), 0) || 1
    for (const s of blanks) s.per = Math.max(0, Math.round(spare * ((s.e - s.s) / lenAll)))
  }
  const order = segs.map((_, i) => i).sort((a, b) => ((segs[a].tail ? 1 : 0) - (segs[b].tail ? 1 : 0)) || (a - b))
  const plan = new Array(segs.length).fill(0)
  let acc = 0
  for (const i of order) {
    const take = Math.max(0, Math.min(segs[i].per, n - acc))
    plan[i] = take
    acc += take
  }
  const wantSum = plan.reduce((a, b) => a + b, 0)
  if (!wantSum) return { slots: [], notes }

  const out = []
  if (burst) {
    const idx = segs.findIndex((s, i) => plan[i] > 0 && s.e > now)
    if (idx < 0) return { slots: [], notes }
    let t = Math.max(segs[idx].s, now) + 60000
    for (let i = 0; i < wantSum; i += 1) { out.push(Math.round(t)); t += 60000 + rand() * 60000 }
    return { slots: out, notes }
  }

  for (let i = 0; i < segs.length; i += 1) {
    const cnt = plan[i]
    if (!cnt) continue
    const seg = segs[i]
    const a = Math.max(seg.s, now)
    const left = seg.e - a
    if (left <= 0) continue
    const cap = Math.max(1, Math.floor(left / 60000))
    const k = Math.min(cnt, cap)
    if (k < cnt) notes.push('自动刷：' + hm(seg.s) + '–' + hm(seg.e) + ' 这段只够摊 ' + k + ' 条（填了 ' + cnt + ' 条）')
    const g = left / k
    for (let j = 0; j < k; j += 1) out.push(Math.round(a + j * g + rand() * g))
  }
  return { slots: out, notes }
}

/** 现在是不是落在某个自动刷时段里（照抄 watch index.js inAutoWindow） */
export function inAutoWindow(cfg, now = new Date()) {
  const when = String((cfg && cfg.autoScrollWhen) || 'uptime')
  if (when !== 'window') return true
  const cur = now.getHours() * 60 + now.getMinutes()
  const wins = (cfg && Array.isArray(cfg.autoScrollWindows)) ? cfg.autoScrollWindows : []
  if (!wins.length) return false
  for (const w of wins) {
    const parts = String(w).split('-')
    if (parts.length !== 2) continue
    const a = toMin(parts[0].trim())
    const b = toMin(parts[1].trim())
    if (a == null || b == null) continue
    if (a <= b) { if (cur >= a && cur < b) return true }
    else { if (cur >= a || cur < b) return true }
  }
  return false
}

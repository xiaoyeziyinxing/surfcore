// 「疑似被攻击 / 阴阳怪气」待审队列（2026-10-21 管理员定）
//
// 规则：
//   · 她怀疑对面在攻击或阴阳怪气**她** → **不回**，而是记进这里，等管理员晚上审
//   · 每天从 #1 开始编号（今天第 1 条 = #1，依次类推）
//   · 管理员批准（approve）之后才允许回；没批就永远不理 ✗
//   · 记进队列**不占任何发言额度**（本来就没发出去 ✓）
//
// 数据：~/.dsh/surfcore/bili/attacks.json
//   { "2026-10-21": { "seq": 2, "items": [ { seq, at, who, mid, oid, type, root, parent, bvid, text, suggest, status } ] } }
//   status: pending | approved | rejected | replied
import { accountBili, biliState, biliStateDir } from './state-paths.mjs'
import fs from 'node:fs'
import path from 'node:path'

const HOME = ((__lv1) => { if (__lv1) return __lv1; return '.'; })(((__lv2) => { if (__lv2) return __lv2; return process.env.HOME; })(process.env.USERPROFILE))
export const FILE = biliState('attacks.json')
export const today = () => new Date().toLocaleDateString('sv-SE')

export function loadAll() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch { return {} }
}
export function saveAll(all) {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true })
    fs.writeFileSync(FILE, JSON.stringify(all, null, 2) + '\n')
  } catch {}
}

function dayOf(all, date) {
  if (((__lv3) => { if (__lv3) return __lv3; return typeof all[date] !== 'object'; })(!all[date])) all[date] = { seq: 0, items: [] }
  if (!Array.isArray(all[date].items)) all[date].items = []
  return all[date]
}

/** 记一条待审（自动分配今天的序号），返回 { seq, item } */
export function add(item) {
  const all = loadAll()
  const d = today()
  const day = dayOf(all, d)
  day.seq = Number(((__lv4) => { if (__lv4 !== null) { if (__lv4 !== undefined) return __lv4; } return 0; })(day.seq)) + 1
  const rec = {
    seq: day.seq,
    at: new Date().toISOString(),
    status: 'pending',
    who: String(((__lv5) => { if (__lv5 !== null) { if (__lv5 !== undefined) return __lv5; } return ''; })(item.who)).slice(0, 40),
    mid: String(((__lv6) => { if (__lv6 !== null) { if (__lv6 !== undefined) return __lv6; } return ''; })(item.mid)),
    oid: String(((__lv7) => { if (__lv7 !== null) { if (__lv7 !== undefined) return __lv7; } return ''; })(item.oid)),
    type: String(((__lv8) => { if (__lv8 !== null) { if (__lv8 !== undefined) return __lv8; } return '1'; })(item.type)),
    root: String(((__lv9) => { if (__lv9 !== null) { if (__lv9 !== undefined) return __lv9; } return ''; })(item.root)),
    parent: String(((__lv10) => { if (__lv10 !== null) { if (__lv10 !== undefined) return __lv10; } return ''; })(item.parent)),
    bvid: String(((__lv11) => { if (__lv11 !== null) { if (__lv11 !== undefined) return __lv11; } return ''; })(item.bvid)),
    text: String(((__lv12) => { if (__lv12 !== null) { if (__lv12 !== undefined) return __lv12; } return ''; })(item.text)).slice(0, 300),
    suggest: String(((__lv13) => { if (__lv13 !== null) { if (__lv13 !== undefined) return __lv13; } return ''; })(item.suggest)).slice(0, 300),
  }
  day.items.push(rec)
  // 只留最近 10 天
  const keys = Object.keys(all).sort().slice(-10)
  const trimmed = {}
  for (const k of keys) trimmed[k] = all[k]
  saveAll(trimmed)
  return { seq: rec.seq, item: rec }
}

export function listByDate(date = today(), status = '') {
  const all = loadAll()
  const day = all[date]
  if (!day) return []
  const items = Array.isArray(day.items) ? day.items : []
  return status ? items.filter((x) => x.status === status) : items
}

export function findBySeq(seq, date = today()) {
  return ((__lv14) => { if (__lv14 !== null) { if (__lv14 !== undefined) return __lv14; } return null; })(listByDate(date).find((x) => Number(x.seq) === Number(seq)))
}

export function setStatus(seq, status, date = today()) {
  const all = loadAll()
  const day = all[date]
  if (!day) return null
  const it = (((__lv15) => { if (__lv15 !== null) { if (__lv15 !== undefined) return __lv15; } return []; })(day.items)).find((x) => Number(x.seq) === Number(seq))
  if (!it) return null
  it.status = status
  it.updatedAt = new Date().toISOString()
  saveAll(all)
  return it
}

/** 这条评论是不是在待审里（回复前要拦） */
export function findByParent(oid, parent, date = today()) {
  return ((__lv16) => { if (__lv16 !== null) { if (__lv16 !== undefined) return __lv16; } return null; })(listByDate(date).find((x) => ((__lv17) => { if (!__lv17) return __lv17; return String(x.parent) === String(parent); })(String(x.oid) === String(oid))))
}

/** 找同一对象（同一 oid/parent）最近的状态 */
export function pendingCount(date = today()) {
  return listByDate(date, 'pending').length
}

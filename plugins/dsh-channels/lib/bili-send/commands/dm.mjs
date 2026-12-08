// 私信（专属通道）—— 2026-10-18 主人定：**三条写死在代码里**
//   ① **一天只锁定 1 个收信人**（防刷量；对同一个人发多少条不限 ✓）
//   ② 只发给配置里的 owner.mid（同一个用户，别处发不出去）
//   ④ **带 --share 时占「分享 3 条/天」的额度**（与评论区 @ 共用同一本账 ✓；不带则只是推送，不占额度）
//   ③ 必须互关（relation.attribute === 6），否则拒发
//
// 为什么写死：私信是 B站 风控最凶的接口（判营销/骚扰），而我们要的只是
// "把一条分享私密地送到主人手里"，不是群发工具 ✗ 所以能力越窄越安全 ✓
//
// 用法:
//   node dm.mjs --msg "…" --dry
//   node dm.mjs --msg "…" --go
//   node dm.mjs --status            （看今天额度 + 互关状态）
import { accountBili, biliState, biliStateDir } from '../lib/state-paths.mjs'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { assertOutboundIdentitySafe } from '../lib/outbound-guard.mjs'
import { fileURLToPath } from 'node:url'
import { config } from '../lib/config.mjs'
import { assertInteractEnabled } from '../lib/interact.mjs'
import { gate, record } from '../lib/quota-gate.mjs'

const argv = process.argv.slice(2)
const opt = {}
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i].startsWith('--')) {
    const v = argv[i + 1]
    if (((__lv1) => { if (__lv1) return __lv1; return v.startsWith('--'); })(v === undefined)) opt[argv[i].slice(2)] = true
    else { opt[argv[i].slice(2)] = v; i += 1 }
  }
}
const SHARE = !!opt.share       // ④ 分享型：占「分享 3 条/天」额度（与评论区 @ 共用 ✓）
// 分享型的 target 用正文里的 BV 号（"同一视频 7 天一次"才判得准 ✓）；没有就退回 dm:<mid>
const BV = ((__lv2) => { if (__lv2 !== null) { if (__lv2 !== undefined) return __lv2; } return ""; })((((__lv3) => { if (__lv3 !== null) { if (__lv3 !== undefined) return __lv3; } return []; })(String(((__lv4) => { if (__lv4 !== null) { if (__lv4 !== undefined) return __lv4; } return ""; })(opt.msg)).match(/BV[0-9A-Za-z]{10}/)))[0]);
// ⚠️ SHARE_TARGET 移到 ONLY_TO 定义之后（2026-10-19 修：原先在模块顶层引用 ONLY_TO，触发 TDZ
//    ReferenceError: Cannot access 'ONLY_TO' before initialization → dm.mjs 整个跑不起来，
//    notify 的私信后端也跟着挂 ✗）
const DRY = !!opt.dry
const GO = !!opt.go
if (((__lv5) => { if (!__lv5) return __lv5; return !assertInteractEnabled('B站私信'); })(GO)) process.exit(3)
const STATUS = !!opt.status
const MSG = String(((__lv6) => { if (__lv6 !== null) { if (__lv6 !== undefined) return __lv6; } return ''; })(opt.msg)).trim()
// 2026-10-20（管理员定）：`--to <mid>` = **回复一个给她发过私信的人**（陌生人通道）
//   为什么单独一条路：主人的那条路要互关 + 一天锁定 1 人；陌生人没互关也回得，
//   但只准"回"，不准"主动发" —— 判据是**对方最后一条是找她的**（代码查会话，不靠自觉 ✓）
const TO = String(((__lv7) => { if (__lv7 !== null) { if (__lv7 !== undefined) return __lv7; } return ''; })(opt.to)).trim()

const HOME = ((__lv8) => { if (__lv8) return __lv8; return '.'; })(((__lv9) => { if (__lv9) return __lv9; return process.env.HOME; })(process.env.USERPROFILE))
const CRED = accountBili('credentials.json')
const QUOTA = biliState('dm-quota.json')
const cred = JSON.parse(fs.readFileSync(CRED, 'utf8'))
const cfg = config()
const OWNER = String(((__lv10) => { if (__lv10 !== null) { if (__lv10 !== undefined) return __lv10; } return ''; })(cfg.owner?.mid)).trim()
const OWNER_NAME = String(((__lv11) => { if (__lv11 !== null) { if (__lv11 !== undefined) return __lv11; } return '主人'; })(cfg.owner?.name))

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const H = {
  'user-agent': UA,
  referer: 'https://www.bilibili.com/',
  cookie: `SESSDATA=${cred.sessdata}; bili_jct=${cred.bili_jct}; buvid3=${cred.buvid3}`,
}
const jget = async (u) => (await fetch(u, { headers: H })).json()
// 私信内容可能是 {"content":"…"} 或纯文本（与 dm-await.mjs 同一份实现）
const parsed = (content) => {
  try { const j = JSON.parse(String(content)); return String(((__lv12) => { if (__lv12 !== null) { if (__lv12 !== undefined) return __lv12; } return content; })(((__lv13) => { if (__lv13 !== null) { if (__lv13 !== undefined) return __lv13; } return j.text; })(j.content))) } catch { return String(((__lv14) => { if (__lv14 !== null) { if (__lv14 !== undefined) return __lv14; } return ''; })(content)) }
}
const loadQ = () => { try { return JSON.parse(fs.readFileSync(QUOTA, 'utf8')) } catch { return {} } }
const saveQ = (o) => { fs.mkdirSync(path.dirname(QUOTA), { recursive: true }); fs.writeFileSync(QUOTA, JSON.stringify(o, null, 2) + '\n') }
const today = () => new Date().toLocaleDateString('sv-SE')

// ── 写死的三条 ───────────────────────────────────────────────────────
const ONE_TARGET_PER_DAY = true  // ① 一天只锁定 1 个收信人（条数不限 ✓）
const ONLY_TO = OWNER            // ② 只发给主人
const REQUIRE_MUTUAL = true      // ③ 必须互关
// 分享型的 target：优先正文里的 BV（"同一视频 7 天一次"才判得准 ✓），否则退回 dm:<mid>
const SHARE_TARGET = ((__lv15) => { if (__lv15) return __lv15; return BV ? ("BV:" + BV) : ("dm:" + String(ONLY_TO)); })(String(((__lv16) => { if (__lv16 !== null) { if (__lv16 !== undefined) return __lv16; } return ""; })(opt.target)).trim())

async function me() {
  const nav = await jget('https://api.bilibili.com/x/web-interface/nav')
  if (!nav.data?.isLogin) { console.error('✗ 未登录（cookie 失效 ✗）'); process.exit(3) }
  return { mid: String(nav.data.mid), uname: nav.data.uname }
}

async function relation(toMid) {
  const j = await jget(`https://api.bilibili.com/x/relation?fid=${toMid}`)
  if (j.code !== 0) return { ok: false, attribute: -1, why: `关系接口 code=${j.code}` }
  return { ok: true, attribute: Number(((__lv17) => { if (__lv17 !== null) { if (__lv17 !== undefined) return __lv17; } return -1; })(j.data?.attribute)) }
}

async function send(toMid, text) {
  // 出站身份闸（2026-10-23 用户要求：只准自己互认，不许泄露主人和别人的信息）
  // 公开面一旦把主人/别人的 QQ 号或 B站 mid 贴出去就收不回来；提示词只是概率约束，这里是硬拦。
  try {
    assertOutboundIdentitySafe(text, { surface: 'B站 私信' });
  } catch (error) {
    console.error(`\n✗ ${error.message}`);
    process.exit(9);
  }
  const body = new URLSearchParams()
  body.set('msg[sender_uid]', String((await me()).mid))
  body.set('msg[receiver_id]', String(toMid))
  body.set('msg[receiver_type]', '1')
  body.set('msg[msg_type]', '1')
  body.set('msg[msg_status]', '0')
  body.set('msg[timestamp]', String(Math.floor(Date.now() / 1000)))
  body.set('msg[dev_id]', 'WEB-' + crypto.randomUUID().toUpperCase())
  body.set('msg[content]', JSON.stringify({ content: text }))
  body.set('csrf', String(cred.bili_jct))
  const r = await fetch('https://api.vc.bilibili.com/web_im/v1/web_im/send_msg', {
    method: 'POST',
    headers: { ...H, 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  })
  const j = await r.json().catch(() => ({}))
  return { http: r.status, code: j.code, message: j.message, data: j.data }
}

if (STATUS) {
  const q = loadQ()
  const lockedToday = q.date === today() ? String(((__lv18) => { if (__lv18 !== null) { if (__lv18 !== undefined) return __lv18; } return ''; })(q.mid)) : ''
  const rel = await relation(ONLY_TO)
  const meInfo = await me()
  console.log(`账号: ${meInfo.uname}（mid ${meInfo.mid}）`)
  console.log(`专属对象: ${OWNER_NAME}（mid ${((__lv19) => { if (__lv19) return __lv19; return '未配置'; })(ONLY_TO)}）`)
  console.log(`今天锁定给: ${((__lv20) => { if (__lv20) return __lv20; return '（还没发过）'; })(lockedToday)}${((__lv21) => { if (!__lv21) return __lv21; return lockedToday !== ONLY_TO; })(lockedToday) ? '  ⚠️ 和当前配置不一致 ✗' : ''}`)
  console.log(`今日已发: ${q.date === today() ? Number(((__lv22) => { if (__lv22 !== null) { if (__lv22 !== undefined) return __lv22; } return 0; })(q.count)) : 0} 条（**条数不限** ✓ 只限收信人 ✓）`)
  console.log(`互关状态: attribute=${rel.attribute} ${rel.attribute === 6 ? '（✓ 互关，可以发）' : '（✗ 不是互关，发不出去）'}`)
  process.exit(0)
}

if (!MSG) { console.error('用法: node dm.mjs --msg "…" [--share --target BV…] --dry|--go   |   --to <mid> --msg "…" --dry|--go   |   --status'); process.exit(2) }

// ══════════════════════════════════════════════════════════════════════════
// 陌生人回复通道（--to <mid>）—— 2026-10-20 加
//   三条硬限制（与主人通道不同，同样写死）：
//     ① **只能回，不能主动发**：会话最后一条必须是对方说的（她自己最后说的 = 已经回过 ✗）
//     ② 同一个人 **一天 3 条**（2026-10-20 管理员从"24 小时 1 条"放宽 ✓）
//     ③ 一天最多 **12 条**（陌生人总量 —— 必须 ≥ 每人上限，否则"每人 3 条"永远用不满 ✗）
//   不要求互关（对方先找的她）；正文 ≤200 字（比主人通道更短）
// ══════════════════════════════════════════════════════════════════════════
if (((__lv23) => { if (!__lv23) return __lv23; return TO !== OWNER; })(TO)) {
  // 2026-10-20 管理员改：每人每天 3 条（原来是"24 小时 1 条"）
  //   2026-10-21：总量从 12 再放宽到 **30**（总量必须 ≥ 每人上限，否则"每人 3 条"用不满）
  const STRANGER_DAILY = 30        // 一天所有陌生人加起来
  const PER_PERSON_DAILY = 3       // 同一个人一天最多 3 条
  const MAX_LEN = 200
  if (((__lv24) => { if (__lv24) return __lv24; return Number(TO) < 1000; })(TO === '0')) { console.error('✗ 这个 mid 不像真人（系统/官方号不回复）'); process.exit(2) }
  if (MSG.length > MAX_LEN) { console.error(`✗ 回陌生人的私信太长（${MSG.length} > ${MAX_LEN} 字）—— 一两句就够 ✗`); process.exit(2) }
  const meInfo0 = await me()
  if (String(meInfo0.mid) === TO) { console.error('✗ 不能给自己发私信'); process.exit(2) }

  // ① 对方得先找过她（查会话，不查本地缓存 —— 才不会过期 ✓）
  const j = await jget('https://api.vc.bilibili.com/session_svr/v1/session_svr/get_sessions?session_type=1&group_id=0&count=50&mobi_app=web')
  if (j.code !== 0) { console.error(`✗ 查会话失败：code=${j.code} ${((__lv25) => { if (__lv25 !== null) { if (__lv25 !== undefined) return __lv25; } return ''; })(j.message)}`); process.exit(3) }
  const sess = (((__lv26) => { if (__lv26 !== null) { if (__lv26 !== undefined) return __lv26; } return []; })(j.data?.session_list)).find((s) => String(s.talker_id) === TO)
  if (!sess) { console.error(`✗ 她跟 mid ${TO} 没有会话 —— 陌生人通道只能"回"，不能主动发 ✗`); process.exit(4) }
  const last = ((__lv27) => { if (__lv27 !== null) { if (__lv27 !== undefined) return __lv27; } return {}; })(sess.last_msg)
  const lastTs = Number(((__lv28) => { if (__lv28 !== null) { if (__lv28 !== undefined) return __lv28; } return 0; })(last.timestamp))
  if (String(((__lv29) => { if (__lv29 !== null) { if (__lv29 !== undefined) return __lv29; } return ''; })(last.sender_uid)) !== TO) {
    console.error('✗ 那个会话最后一条不是对方说的（你已经回过 / 或最后是你自己发的）—— 等对方再说话才回 ✓')
    process.exit(4)
  }
  if (Date.now() / 1000 - lastTs > 48 * 3600) { console.error('✗ 对方那条已经超过 48 小时了 —— 现在回像"突然诈尸"，不回 ✓'); process.exit(4) }

  const q0 = loadQ()
  const replied = (((__lv30) => { if (!__lv30) return __lv30; return typeof q0.replied === 'object'; })(q0.replied)) ? q0.replied : {}
  // 每条回复记一个 ISO 时间戳数组（兼容旧数据：以前存的是**单个字符串**）
  const stampList = (v) => Array.isArray(v) ? v.filter(Boolean) : (v ? [String(v)] : [])
  const mine = stampList(replied[TO])
  const mineToday = mine.filter((t) => new Date(t).toLocaleDateString('sv-SE') === today()).length
  if (mineToday >= PER_PERSON_DAILY) {
    console.error(`✗ 今天已经回过这个人 ${mineToday} 条了（上限 ${PER_PERSON_DAILY}）—— 剩下的留到明天 ✗`)
    process.exit(4)
  }
  const total = q0.replyDate === today() ? Number(((__lv31) => { if (__lv31 !== null) { if (__lv31 !== undefined) return __lv31; } return 0; })(q0.replyTotal)) : 0
  if (total >= STRANGER_DAILY) { console.error(`✗ 今天已经回了 ${total} 条陌生私信（上限 ${STRANGER_DAILY}）—— 明天的留到明天 ✗`); process.exit(4) }

  const name = String(((__lv32) => { if (__lv32 !== null) { if (__lv32 !== undefined) return __lv32; } return ''; })(sess.account_info?.name))
  console.log(`[dm·回复] ${meInfo0.uname} → ${((__lv33) => { if (__lv33) return __lv33; return 'mid ' + TO; })(name)}（${TO}）`)
  console.log(`  对方最后一条：${parsed(last.content).slice(0, 60)}`)
  console.log(`  正文 ${MSG.length} 字：${MSG.slice(0, 80)}${MSG.length > 80 ? '…' : ''}`)
  console.log(`  今天第 ${total + 1}/${STRANGER_DAILY} 条陌生私信 · 这个人今天第 ${mineToday + 1}/${PER_PERSON_DAILY} 条 ✓`)

  if (DRY) { console.log('  [dry] 未发送 ✓ 确认后把 --dry 换成 --go'); process.exit(0) }
  if (!GO) { console.error('✗ 必须给 --dry 或 --go'); process.exit(2) }

  const rs = await send(TO, MSG)
  if (rs.code !== 0) { console.error(`  ✗ 发送失败：HTTP ${rs.http} code=${rs.code} ${((__lv34) => { if (__lv34 !== null) { if (__lv34 !== undefined) return __lv34; } return ''; })(rs.message)}`); process.exit(1) }
  replied[TO] = [...mine, new Date().toISOString()].slice(-30)   // 只留最近 30 条，别把文件养大
  saveQ({ ...q0, replied, replyDate: today(), replyTotal: total + 1, at: new Date().toISOString() })
  console.log(`  ✓ 已发送（HTTP ${rs.http}）`)
  // 事后报备（不阻塞：失败不影响已发出的私信）
  try {
    execFileSync(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), 'notify.mjs'),
      `[回复私信] ${((__lv35) => { if (__lv35) return __lv35; return TO; })(name)} 说：${parsed(last.content).slice(0, 60)}\n我回：${MSG.slice(0, 100)}`, '--title', '私信回复报备'],
      { stdio: 'inherit' })
  } catch (e) { console.log(`  [通知] 报备失败（不影响已发出的私信）：${String(e.message).slice(0, 100)}`) }
  process.exit(0)
}

// ── 闸门（写死，不接受参数覆盖）──────────────────────────────────────
if (!OWNER) { console.error('✗ 配置里 owner.mid 为空 —— 私信只发给主人，没配就不发'); process.exit(2) }
if (MSG.length > 300) { console.error(`✗ 私信太长（${MSG.length} > 300 字），退化成刷屏了 ✗`); process.exit(2) }

const meInfo = await me()
if (String(meInfo.mid) === ONLY_TO) { console.error('✗ 不能给自己发私信'); process.exit(2) }

const rel = await relation(ONLY_TO)
if (!rel.ok) { console.error(`✗ ${rel.why}`); process.exit(3) }
if (((__lv36) => { if (!__lv36) return __lv36; return rel.attribute !== 6; })(REQUIRE_MUTUAL)) {
  console.error(`✗ 未互关（attribute=${rel.attribute}）—— 私信通道要求双方互相关注 ✓`)
  console.error(`   解决：用她这个号去关注 ${OWNER_NAME}（mid ${ONLY_TO}），再跑一次 ✓`)
  process.exit(4)
}

const q = loadQ()
const used = q.date === today() ? Number(((__lv37) => { if (__lv37 !== null) { if (__lv37 !== undefined) return __lv37; } return 0; })(q.count)) : 0
// ① 一天只锁定 1 个收信人（条数不限 ✓）：如果今天已经发给过别人 → 拒
if (((__lv38) => { if (!__lv38) return __lv38; return String(q.mid) !== ONLY_TO; })(((__lv39) => { if (!__lv39) return __lv39; return q.mid; })(((__lv40) => { if (!__lv40) return __lv40; return q.date === today(); })(ONE_TARGET_PER_DAY)))) {
  console.error(`✗ 今天已经锁定给 mid ${q.mid} 了 —— 一天只能锁定 1 个收信人（防刷量 ✗）`)
  process.exit(4)
}

console.log(`[dm] ${meInfo.uname} → ${OWNER_NAME}（mid ${ONLY_TO}）`)
console.log(`  正文 ${MSG.length} 字：${MSG.slice(0, 80)}${MSG.length > 80 ? '…' : ''}`)
console.log(`  互关 ✓  ·  今天第 ${used + 1} 条（条数不限 ✓ 锁定给 ${OWNER_NAME} ✓）`)

if (DRY) { console.log('  [dry] 未发送 ✓ 确认后把 --dry 换成 --go'); process.exit(0) }
if (!GO) { console.error('✗ 必须给 --dry 或 --go'); process.exit(2) }

// ④ 分享型先过闸（日上限 / 同一视频 7 天一次 / 评分卡 …由 quota 统一管 ✓）
if (SHARE) {
  const ok = gate({ type: 'dm', target: SHARE_TARGET, auto: true, share: true })
  if (!ok) { console.error('✗ 分享额度不允许（见上面的 [限额闸] 输出）'); process.exit(4) }
}
const r = await send(ONLY_TO, MSG)
if (r.code === 0) {
  // 2026-10-20 修：原先整体覆盖会把陌生人通道的 replied / replyDate / replyTotal 抹掉
  //   （每次发主人私信后，陌生人的「24 小时 1 条」「一天 5 条」就被清零 → 形同虚设 ✗）
  //   改为保留已有字段，只更新主人通道自己的计数 ✓
  saveQ({ ...q, date: today(), count: used + 1, mid: ONLY_TO, at: new Date().toISOString() })
  if (SHARE) record({ type: 'dm', target: SHARE_TARGET, note: MSG.slice(0, 40), auto: true, share: true })
  console.log(`  ✓ 已发送（HTTP ${r.http}）${SHARE ? ' · 已记入分享额度 ✓' : ' · 推送不占额度 ✓'}`)
  process.exit(0)
}
console.error(`  ✗ 发送失败：HTTP ${r.http} code=${r.code} ${((__lv41) => { if (__lv41 !== null) { if (__lv41 !== undefined) return __lv41; } return ''; })(r.message)}`)
process.exit(1)

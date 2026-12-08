// One-shot dynamic (动态) test: post -> list -> remove. Same boundary as the
// comment tool: credentials come from the local drop box, nothing is echoed.
//
//   node bili-dynamic.mjs list
//   node bili-dynamic.mjs post --text "..." --dry | --go
//   node bili-dynamic.mjs rm --id <dyn_id> --dry | --go
import { accountBili, biliState, biliStateDir } from '../lib/state-paths.mjs'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
// 2026-10-21 补：line 99 用到 gate 却没 import，发动态会 ReferenceError
import { gate } from '../lib/quota-gate.mjs'
import { assertInteractEnabled } from '../lib/interact.mjs'
import { assertOutboundIdentitySafe } from '../lib/outbound-guard.mjs'

const argv = process.argv.slice(2)
const mode = argv[0]
const args = new Map()
for (let i = 1; i < argv.length; i += 1) {
  const a = argv[i]
  if (a.startsWith('--')) args.set(a.slice(2), argv[i + 1]?.startsWith('--') ? true : ((__lv1) => { if (__lv1 !== null) { if (__lv1 !== undefined) return __lv1; } return true; })(argv[++i]))
}
const isDry = args.has('dry')
const isGo = args.has('go')
if (((__lv2) => { if (!__lv2) return __lv2; return !assertInteractEnabled('发动态'); })(((__lv3) => { if (!__lv3) return __lv3; return isGo; })(mode === 'post'))) process.exit(3)
const text = args.get('text')
const dynId = args.get('id')

const credPath = accountBili('credentials.json')
if (!fs.existsSync(credPath)) { console.error(`缺少凭据文件: ${credPath}`); process.exit(3) }
const cred = JSON.parse(fs.readFileSync(credPath, 'utf8'))
for (const k of ['sessdata', 'bili_jct', 'buvid3']) {
  if (((__lv4) => { if (__lv4) return __lv4; return String(cred[k]).trim() === ''; })(!cred[k])) { console.error(`凭据文件缺少 ${k}`); process.exit(3) }
}
const cookieHeader = `SESSDATA=${cred.sessdata}; bili_jct=${cred.bili_jct}; buvid3=${cred.buvid3}`
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const REF = 'https://t.bilibili.com/'

const MIXIN_TAB = [46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13,37,48,7,16,24,55,40,61,26,17,0,1,60,51,30,4,22,25,54,21,56,59,6,63,57,62,11,36,20,34,44,52]
const keyOf = (u) => u.slice(u.lastIndexOf('/') + 1, u.lastIndexOf('.'))
async function wbi(params) {
  const d = await (await fetch('https://api.bilibili.com/x/web-interface/nav', {
    headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/', cookie: cookieHeader },
  })).json()
  const img = d?.data?.wbi_img?.img_url, sub = d?.data?.wbi_img?.sub_url
  if (((__lv5) => { if (__lv5) return __lv5; return !sub; })(!img)) return ''
  const mixin = MIXIN_TAB.map((i) => (keyOf(img) + keyOf(sub))[i]).join('').slice(0, 32)
  const wts = Math.round(Date.now() / 1000)
  const clean = (v) => String(v).replace(/[!'()*]/g, '')
  const q = Object.keys({ ...params, wts }).sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(clean(k === 'wts' ? wts : params[k]))}`).join('&')
  return `${q}&w_rid=${crypto.createHash('md5').update(q + mixin).digest('hex')}`
}

async function whoami() {
  const d = await (await fetch('https://api.bilibili.com/x/web-interface/nav', {
    headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/', cookie: cookieHeader },
  })).json()
  if (d.code !== 0) { console.log(`  登录态无效: code=${d.code} ${d.message}`); process.exit(4) }
  console.log(`  账号: ${d.data.uname} (mid ${d.data.mid})  手机绑定=${d.data.mobile_verified ? '是' : '否'}`)
  return d.data.mid
}

async function list(mid) {
  const u = `https://api.vc.bilibili.com/dynamic_svr/v1/dynamic_svr/space_history?host_uid=${mid}&offset_dynamic_id=0&need_top=0`
  const d = await (await fetch(u, { headers: { 'user-agent': UA, referer: REF, cookie: cookieHeader } })).json()
  console.log(`  space_history code=${d.code} ${((__lv6) => { if (__lv6 !== null) { if (__lv6 !== undefined) return __lv6; } return ''; })(d.message)}  卡片数=${(((__lv7) => { if (__lv7 !== null) { if (__lv7 !== undefined) return __lv7; } return []; })(d.data?.cards)).length}`)
  for (const c of (((__lv8) => { if (__lv8 !== null) { if (__lv8 !== undefined) return __lv8; } return []; })(d.data?.cards)).slice(0, 6)) {
    const desc = ((__lv9) => { if (__lv9 !== null) { if (__lv9 !== undefined) return __lv9; } return {}; })(c.desc)
    let body = ''
    try { body = (((__lv10) => { if (__lv10 !== null) { if (__lv10 !== undefined) return __lv10; } return ''; })(((__lv11) => { if (__lv11 !== null) { if (__lv11 !== undefined) return __lv11; } return JSON.parse(c.card).item?.content; })(JSON.parse(c.card).item?.description))).slice(0, 60) } catch {}
    console.log(`    dyn_id=${desc.dynamic_id_str}  ${new Date((((__lv12) => { if (__lv12 !== null) { if (__lv12 !== undefined) return __lv12; } return 0; })(desc.timestamp)) * 1000).toLocaleTimeString('zh-CN')}  ${body}`)
  }
  return (((__lv13) => { if (__lv13 !== null) { if (__lv13 !== undefined) return __lv13; } return []; })(d.data?.cards)).map((c) => String(c.desc?.dynamic_id_str))
}

if (mode === 'list') {
  console.log('=== 当前空间动态 ===')
  const mid = await whoami()
  await list(mid)
  process.exit(0)
}

if (mode === 'post') {
  if (!text) { console.error('post 需要 --text'); process.exit(2) }
  if (((__lv14) => { if (!__lv14) return __lv14; return !isGo; })(!isDry)) { console.error('必须显式 --dry 或 --go'); process.exit(2) }
  console.log('=== 登录态 ===')
  const mid = await whoami()
  const body = JSON.stringify({
    dyn_req: {
      content: { contents: [{ raw_text: text, type: 1, biz_id: '' }] },
      scene: 1,
      meta: { app_meta: { from: 'create.dynamic.web', mobi_app: 'web' } },
    },
  })
  const qs = await wbi({ csrf: String(cred.bili_jct) })
  const url = `https://api.bilibili.com/x/dynamic/feed/create/dyn?${qs}`
  console.log('\n=== 将要发布 ===')
  console.log(`  POST ${url.replace(encodeURIComponent(String(cred.bili_jct)), '***csrf***').slice(0, 120)}…`)
  console.log(`  content-type: application/json    cookie: SESSDATA=***; bili_jct=***; buvid3=***`)
  console.log(`  正文(${text.length} 字): ${text}`)
  console.log(`  报文: ${body}`)
  if (isDry) { console.log('\n[dry] 未发布。'); process.exit(0) }
// P0-5（Kimi 评审 #5）：写通道也要过限额闸；不通过就停手
if (!gate({ type: 'dynamic', target: 'dynamic', auto: process.argv.includes('--auto') })) { console.error('拒绝：限额闸不通过（额度/白名单）'); process.exit(2) }
// 出站身份闸（2026-10-23 用户要求：只准自己互认，不许泄露主人和别人的信息）
// 动态是公开面：一旦把主人/别人的 QQ 号或 B站 mid 贴出去就收不回来；提示词只是概率约束，这里是硬拦。
try {
  assertOutboundIdentitySafe(text, { surface: 'B站 动态' });
} catch (error) {
  console.error(`\n✗ ${error.message}`);
  process.exit(9);
}
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'user-agent': UA, referer: REF, origin: 'https://t.bilibili.com', 'content-type': 'application/json', cookie: cookieHeader },
    body,
  })
  const out = await r.json()
  console.log(`\n[go] HTTP ${r.status}  code=${out.code} message=${((__lv15) => { if (__lv15 !== null) { if (__lv15 !== undefined) return __lv15; } return ''; })(out.message)}`)
  if (out.code === 0) {
    const id = ((__lv16) => { if (__lv16 !== null) { if (__lv16 !== undefined) return __lv16; } return out.data?.dyn_id; })(out.data?.dyn_id_str)
    console.log(`  ✅ 已发布  dyn_id=${id}`)
    console.log(`  https://t.bilibili.com/${id}`)
  } else {
    console.log(`  errmsg: ${((__lv17) => { if (__lv17 !== null) { if (__lv17 !== undefined) return __lv17; } return '-'; })(out.data?.errmsg)}`)
  }
  process.exit(0)
}

if (mode === 'check') {
  if (!dynId) { console.error('check 需要 --id <dyn_id>'); process.exit(2) }
  await whoami()
  const qs = await wbi({ id: String(dynId) })
  const r = await fetch(`https://api.bilibili.com/x/polymer/web-dynamic/v1/detail?${qs}`, {
    headers: { 'user-agent': UA, referer: `${REF}${dynId}`, cookie: cookieHeader },
  })
  const ct = ((__lv18) => { if (__lv18 !== null) { if (__lv18 !== undefined) return __lv18; } return ''; })(r.headers.get('content-type'))
  if (!ct.includes('json')) {
    console.log(`  detail 端点返回 ${((__lv19) => { if (__lv19) return __lv19; return '未知类型'; })(ct)}，无法用它判定（不代表动态不存在）`)
    process.exit(0)
  }
  const d = await r.json()
  console.log(`  detail code=${d.code} ${((__lv20) => { if (__lv20 !== null) { if (__lv20 !== undefined) return __lv20; } return ''; })(((__lv21) => { if (__lv21 !== null) { if (__lv21 !== undefined) return __lv21; } return d.msg; })(d.message))}`)
  if (d.code === 0) {
    const it = ((__lv22) => { if (__lv22 !== null) { if (__lv22 !== undefined) return __lv22; } return {}; })(d.data?.item)
    console.log(`  存在 ✓  id=${it.id_str}  作者=${it.modules?.module_author?.name}  时间=${it.modules?.module_author?.pub_time}`)
    const t = it.modules?.module_dynamic?.desc?.text
    if (t) console.log(`  正文: ${t}`)
  } else {
    console.log('  未取到（删除后应当如此；若刚发完也没取到，多半是端点/权限问题）')
  }
  process.exit(0)
}

if (mode === 'rm') {
  if (!dynId) { console.error('rm 需要 --id <dyn_id>'); process.exit(2) }
  if (((__lv23) => { if (!__lv23) return __lv23; return !isGo; })(!isDry)) { console.error('必须显式 --dry 或 --go'); process.exit(2) }
  console.log('=== 登录态 ===')
  await whoami()
  console.log(`\n=== 将要删除 dyn_id=${dynId} ===`)
  console.log('  POST https://api.vc.bilibili.com/dynamic_svr/v1/dynamic_svr/rm_dynamic  (multipart/form-data)')
  console.log('  fields: dynamic_id / csrf / csrf_token   cookie: SESSDATA=***; bili_jct=***')
  if (isDry) { console.log('\n[dry] 未删除。'); process.exit(0) }
  const fd = new FormData()
  fd.append('dynamic_id', String(dynId))
  fd.append('csrf', String(cred.bili_jct))
  fd.append('csrf_token', String(cred.bili_jct))
  const r = await fetch('https://api.vc.bilibili.com/dynamic_svr/v1/dynamic_svr/rm_dynamic', {
    method: 'POST',
    headers: { 'user-agent': UA, referer: REF, cookie: cookieHeader },
    body: fd,
  })
  const out = await r.json()
  const hints = { 0: '成功', '-101': '账号未登录', 500404: '已经删除过该动态', 500406: '动态不是自己的' }
  console.log(`\n[go] HTTP ${r.status}  code=${out.code} ${((__lv24) => { if (__lv24 !== null) { if (__lv24 !== undefined) return __lv24; } return ''; })(((__lv25) => { if (__lv25 !== null) { if (__lv25 !== undefined) return __lv25; } return out.msg; })(out.message))}`)
  console.log(`  ${((__lv26) => { if (__lv26 !== null) { if (__lv26 !== undefined) return __lv26; } return ''; })(hints[out.code])}`)
  process.exit(0)
}

console.error('用法: list | post --text "..." --dry|--go | rm --id <dyn_id> --dry|--go')
process.exit(2)

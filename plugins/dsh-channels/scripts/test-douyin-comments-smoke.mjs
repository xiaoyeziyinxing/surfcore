/**
 * scripts/test-douyin-comments-smoke.mjs —— 抖音评论模块的隔离冒烟（阶段 A）
 * ============================================================================
 * 完全隔离：临时目录当 home/配置，页面脚本用 node:vm + mock fetch 跑，
 * 不碰真浏览器、不碰真 channels.json、不碰 ~/.dsh。
 *
 * 验证四点：
 *   ① 列表解析    buildListJs 在 mock 的抖音接口响应下解析出 items/replies/tree/mine
 *   ② 出站过滤    网址/手机号/站外引导/禁词/长度/去重 全拦，干净文案放行
 *   ③ 自评论拦截  classifyCommentSelf 单测 + replyComment 对 mine=true / unknown 都拦
 *   ④ 频率限制    perSession=2，第三条被 SESSION_QUOTA 拦；确认发出后才记账
 *
 * 另外验证：默认关（enabled:false 时 list/reply 都报 COMMENTS_DISABLED，不 spawn 任何脚本）。
 *
 * 跑法：node scripts/test-douyin-comments-smoke.mjs
 * 本文件不用 && / || / ??（本包编码约定）。
 * ============================================================================
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { pathToFileURL, fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const imp = (p) => import(pathToFileURL(p).href)

/* ── 0. 隔离环境（必须在 import 本包模块之前设置）────────────────────────── */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dycmt-smoke-'))
const TMP_HOME = path.join(TMP, 'douyin-home')
const TMP_DSH = path.join(TMP, 'dsh-home')
const CHANNELS_FILE = path.join(TMP, 'channels.json')
fs.mkdirSync(TMP_HOME, { recursive: true })
fs.mkdirSync(TMP_DSH, { recursive: true })
fs.mkdirSync(path.join(TMP_HOME, 'chrome-profile'), { recursive: true })
fs.writeFileSync(path.join(TMP_HOME, 'owner.json'), JSON.stringify({ nick: '主人', sec_uid: 'SEC_OWNER' }))
fs.writeFileSync(path.join(TMP_HOME, 'douyin_cookie.txt'), 'ttwid=test|ttwid')
fs.writeFileSync(path.join(TMP_HOME, 'runtime.json'), JSON.stringify({ cdpPort: 0 }))
process.env.DOUYIN_HOME = TMP_HOME
process.env.DSH_HOME = TMP_DSH
process.env.SURFCORE_CHANNELS = CHANNELS_FILE

function writeChannels(obj) {
  fs.writeFileSync(CHANNELS_FILE, JSON.stringify(obj, null, 2))
}

writeChannels({ owner: { qq: '1427162657' }, douyinComments: { enabled: false, perSession: 2 } })

const dycIndex = await imp(path.join(ROOT, 'lib', 'douyin-comments', 'index.js'))
const { listComments, replyComment, resetCommentSession, parseAwemeId, __setSpawnHook } = dycIndex
const { buildListJs, buildReplyJs } = await imp(path.join(ROOT, 'lib', 'douyin-comments', 'page-scripts.mjs'))
const { classifyCommentSelf, selfSkipReason } = await imp(path.join(ROOT, 'lib', 'douyin-comments', 'comment-self.mjs'))
const { checkPublicComment, recordPublicComment, setGuardHome, guardFile } = await imp(
  path.join(ROOT, 'lib', 'douyin-comments', 'outbound-guard.mjs')
)

let PASS = 0
let FAIL = 0
const failures = []
function check(cond, label) {
  if (cond) {
    PASS += 1
    process.stdout.write(`  ✓ ${label}\n`)
  } else {
    FAIL += 1
    failures.push(label)
    process.stdout.write(`  ✗ ${label}\n`)
  }
}

/* ── 1. 默认关：enabled:false 时两个入口都拒，且不 spawn 任何脚本 ───────────── */
process.stdout.write('\n[0] 开关默认关（不影响现状）\n')
let spawned = 0
__setSpawnHook(() => { spawned += 1; return { ok: false, code: 'SHOULD_NOT_SPAWN' } })
const rOffList = await listComments({ awemeId: '7301234567890123456' })
check(rOffList.ok === false, 'listComments 在 enabled:false 时拒绝')
check(rOffList.code === 'COMMENTS_DISABLED', `拒绝码是 COMMENTS_DISABLED（实际 ${rOffList.code}）`)
const rOffReply = await replyComment({ awemeId: '7301234567890123456', text: '你好' })
check(rOffReply.ok === false, 'replyComment 在 enabled:false 时拒绝')
check(spawned === 0, '关着的时候一个脚本都没 spawn')
check(parseAwemeId('https://www.douyin.com/video/7301234567890123456') === '7301234567890123456', '链接解析 /video/<id>')
check(parseAwemeId('https://www.douyin.com/note/7301234567890123456') === '7301234567890123456', '链接解析 /note/<id>')
check(parseAwemeId('x?modal_id=7301234567890123456') === '7301234567890123456', '链接解析 modal_id')
check(parseAwemeId('随便一个字符串') === '', '解析不出来不瞎猜')

writeChannels({ owner: { qq: '1427162657' }, douyinComments: { enabled: true, perSession: 2, maxChars: 60 } })
setGuardHome(TMP_HOME)

/* ── 2. 列表解析：vm + mock fetch 跑 buildListJs ─────────────────────────── */
process.stdout.write('\n[1] 列表解析（mock 浏览器响应）\n')
const MY_UID = '1111111111'
const AUTHOR_UID = '9999999999'
const mockState = { replyCalls: 0 }
const sandbox = {
  JSON, Object, Array, String, Number, Boolean, Math, Date, isFinite, encodeURIComponent, decodeURIComponent,
  Promise, setTimeout, clearTimeout, URLSearchParams,
  localStorage: {
    getItem(k) {
      if (k === 'user_info') return JSON.stringify({ nickname: '鲸鲸不肥', uid: 'SEC_MINE' })
      return null
    },
  },
  fetch: async (url) => {
    const u = String(url)
    const json = (o) => ({ status: 200, text: async () => JSON.stringify(o) })
    if (u.includes('/aweme/detail/')) {
      return json({
        aweme_detail: {
          desc: '这是一条测试视频',
          author: { uid: AUTHOR_UID, nickname: '视频作者', sec_uid: 'SEC_AUTHOR' },
        },
      })
    }
    if (u.includes('/aweme/post/')) {
      return json({ aweme_list: [{ author: { uid: MY_UID, nickname: '鲸鲸不肥', sec_uid: 'SEC_MINE' } }] })
    }
    if (u.includes('/comment/list/reply/')) {
      mockState.replyCalls += 1
      const isC2 = u.includes('comment_id=2225556662')
      return json({
        comments: isC2
          ? [{ cid: '4447778884', reply_id: '2225556662', reply_to_reply_id: '', user: { uid: AUTHOR_UID, nickname: '视频作者', sec_uid: 'SEC_AUTHOR' }, text: '作者回复路人', create_time: 1764000300, digg_count: 1 }]
          : [],
        has_more: 0, cursor: 0, total: isC2 ? 1 : 0,
      })
    }
    if (u.includes('/comment/list/')) {
      return json({
        comments: [
          { cid: '1112223331', user: { uid: MY_UID, nickname: '鲸鲸不肥', sec_uid: 'SEC_MINE' }, text: '我自己发的评论', create_time: 1764000000, digg_count: 3 },
          { cid: '2225556662', user: { uid: '2222222222', nickname: '路人甲', sec_uid: 'SEC_LU' }, text: '路人甲的评论 带个链接 https://x.com', create_time: 1764000100, digg_count: 5, reply_comment: { reply_comment_total: 1 } },
        ],
        has_more: 0, cursor: 0, total: 2,
      })
    }
    return json({ status_code: 5 })
  },
}
vm.createContext(sandbox)
const listRaw = await vm.runInContext(buildListJs({ awemes: ['7301234567890123456'], max: 20, withReplies: true }), sandbox)
const L = JSON.parse(listRaw)
check(L.ok === true, '页面脚本返回 ok')
check(L.my.uid === MY_UID, `本账号数字 uid 从作品接口学到（${L.my.uid}）`)
check(L.author ? L.author.uid === AUTHOR_UID : false, '作者识别对')
check(L.n === 2, `解析出 2 条顶层评论（实际 ${L.n}）`)
check(L.items[0].cid === '1112223331' ? L.items[0].mine === true : false, 'c1（我自己发的）mine=true')
check(L.items[1].cid === '2225556662' ? L.items[1].mine === false : false, 'c2（路人）mine=false')
check(L.items[1].text.indexOf('https://x.com') >= 0, '列表侧文本原样带出（过滤只做出站闸，不在这里）')
check(mockState.replyCalls === 2, `每条顶层评论都探了楼中楼（实际 ${mockState.replyCalls} 次）`)
const r1 = L.replies[0]
check(r1 ? (r1.cid === '4447778884' ? r1.is_video_author === true : false) : false, '楼中楼 r1 解析出来且标记为视频作者')
check(r1 ? r1.parent_nick === '路人甲' : false, `r1 的父节点挂到 c2（parent_nick=${r1 ? r1.parent_nick : '?'}）`)
check(L.tree.length === 3, `树形视图 3 个节点（实际 ${L.tree.length}）`)
check(L.tree[2] ? L.tree[2].to === '路人甲' : false, '树里 r1 挂在路人甲下面')

// dry 请求体：回子评论时 reply_id=根、reply_to_reply_id=子，两个 id 必须分开
const dryRaw = await vm.runInContext(buildReplyJs({
  aweme: '7301234567890123456', reply: '2222222222', replyToReply: 'r1sub', text: '测试', dry: true,
}), sandbox)
const dryBody = String(JSON.parse(dryRaw).dry.body_form)
check(dryBody.includes('reply_id=2222222222'), 'dry 请求体带根评论 reply_id')
check(dryBody.includes('reply_to_reply_id=r1sub'), 'dry 请求体带子评论 reply_to_reply_id')
check(dryBody.includes('aweme_id=7301234567890123456'), 'dry 请求体带 aweme_id')

/* ── 3. 出站过滤 ────────────────────────────────────────────────────────── */
process.stdout.write('\n[2] 出站过滤\n')
check(guardFile().startsWith(TMP_HOME), `台账落在临时 home（${path.basename(TMP_HOME)}）`)
check(checkPublicComment({ text: '看这个 https://example.com', aweme: '1' }).code === 'pattern', '带网址拦')
check(checkPublicComment({ text: '去看 www.foo.cn', aweme: '1' }).code === 'pattern', '带域名拦')
check(checkPublicComment({ text: '打我电话 13812345678', aweme: '1' }).code === 'pattern', '带手机号拦')
check(checkPublicComment({ text: '加我微信详聊', aweme: '1' }).code === 'pattern', '站外引导拦')
check(checkPublicComment({ text: '转账给你', aweme: '1', bannedWords: '转账' }).code === 'banned', '禁用词拦')
check(checkPublicComment({ text: 'a'.repeat(61), aweme: '1' }).code === 'length', '超长拦')
check(checkPublicComment({ text: '', aweme: '1' }).code === 'empty', '空正文拦')
check(checkPublicComment({ text: '说得真好，学到了', aweme: '1' }).ok === true, '干净文案放行')
recordPublicComment({ aweme: '1', text: '说得真好，学到了', cid: 'old1' })
check(checkPublicComment({ text: '说得真好，学到了', aweme: '1' }).code === 'duplicate', '同一句去重拦')

/* ── 4. 自评论判定：单测 + 闸门 ──────────────────────────────────────────── */
process.stdout.write('\n[3] 自评论判定\n')
check(classifyCommentSelf({ mine: true }) === 'self', 'mine=true → self')
check(classifyCommentSelf({ mine: false }) === 'ok', 'mine=false → ok')
check(classifyCommentSelf({ uid: MY_UID, selfUid: MY_UID }) === 'self', 'uid 相等 → self')
check(classifyCommentSelf({ uid: '222', selfUid: MY_UID }) === 'ok', 'uid 不等 → ok')
check(classifyCommentSelf({ nick: '鲸鲸不肥', selfNick: '鲸鲸不肥' }) === 'self', '昵称相等（无 uid）→ self')
check(classifyCommentSelf({ nick: '', selfNick: '' }) === 'unknown', '两边全空 → unknown（宁可跳过）')
check(selfSkipReason('self').length > 0, 'self 有原因文案')
check(selfSkipReason('unknown').length > 0, 'unknown 有原因文案')

const cannedList = {
  ok: true, code: 'PARSED', exitCode: 0,
  json: {
    ok: true, aweme: '7301234567890123456', total: 3, n: 3,
    author: { nick: '视频作者', uid: AUTHOR_UID, sec_uid: 'SEC_AUTHOR' },
    video: { desc: '测试视频' },
    my: { nick: '', sec_uid: '', uid: '' },
    items: [
      { cid: '1112223331', nick: '鲸鲸不肥', uid: MY_UID, mine: true, is_video_author: false, text: '我自己发的评论', time: 1764000000, is_reply: false },
      { cid: '2225556662', nick: '路人甲', uid: '2222222222', mine: null, is_video_author: false, text: '路人甲的评论', time: 1764000100, is_reply: false },
      { cid: '3338889993', nick: '路人乙', uid: '3333333333', mine: null, is_video_author: false, text: '路人乙的评论', time: 1764000200, is_reply: false },
    ],
    replies: [], tree: [],
  },
}
const cannedReplyOk = { ok: true, code: 'PARSED', exitCode: 0, json: { ok: true, http: 200, cid: 'newcid1', reply_to: 'c2' } }

const spawnLog = []
__setSpawnHook((script, args) => {
  spawned += 1
  spawnLog.push({ script: String(script), args })
  if (String(script).endsWith('list.mjs')) return cannedList
  if (String(script).endsWith('reply.mjs')) return cannedReplyOk
  return { ok: false, code: 'UNKNOWN_SCRIPT' }
})
const lastReplyArgs = () => {
  for (let i = spawnLog.length - 1; i >= 0; i -= 1) {
    if (spawnLog[i].script.endsWith('reply.mjs')) return spawnLog[i].args
  }
  return null
}

resetCommentSession()
const rSelf = await replyComment({ awemeId: '7301234567890123456', commentId: '1112223331', text: '你好呀' })
check(rSelf.ok === false, '回自己发的评论被拦')
check(rSelf.code === 'SELF_COMMENT', `拦截码 SELF_COMMENT（实际 ${rSelf.code}）`)

const rUnknown = await replyComment({ awemeId: '7301234567890123456', commentId: '2225556662', text: '说得好' })
check(rUnknown.ok === false, '身份拿不到（mine=null 且 self 全空）也被拦')
check(rUnknown.code === 'SELF_COMMENT', `unknown 也进 SELF_COMMENT 闸（实际 ${rUnknown.code}）`)

/* ── 5. 频率限制：perSession=2 ──────────────────────────────────────────── */
process.stdout.write('\n[4] 回复频率限制（perSession=2）\n')
// 让 self 判定能过：给 cannedList 补上本账号身份（uid 与目标评论不同 → ok）
cannedList.json.my = { nick: '鲸鲸不肥', sec_uid: 'SEC_MINE', uid: MY_UID }
const rOk1 = await replyComment({ awemeId: '7301234567890123456', commentId: '2225556662', text: '说得好，学到了' })
check(rOk1.ok === true, `第 1 条回复放行（实际 ${rOk1.ok ? 'ok' : rOk1.code}）`)
check(rOk1.cid === 'newcid1', '拿到 cid')
check(rOk1.sessionUsed === 1, `会话计数 1（实际 ${rOk1.sessionUsed}）`)
const rOk2 = await replyComment({ awemeId: '7301234567890123456', commentId: '3338889993', text: '同感，抱一个' })
check(rOk2.ok === true, '第 2 条回复放行')
const rQuota = await replyComment({ awemeId: '7301234567890123456', commentId: '3338889993', text: '第三条' })
check(rQuota.ok === false, '第 3 条被会话配额拦')
check(rQuota.code === 'SESSION_QUOTA', `拦截码 SESSION_QUOTA（实际 ${rQuota.code}）`)
const ledgerLines = fs.readFileSync(guardFile(), 'utf8').trim().split(/\r?\n/).filter(Boolean)
check(ledgerLines.length === 3, `确认发出后记账（出站小节 1 条 + 回复 2 条 = 3，实际 ${ledgerLines.length}）`)
check(lastReplyArgs() ? lastReplyArgs().includes('--reply') : false, 'spawn reply.mjs 时带了 --reply')
check(lastReplyArgs() ? lastReplyArgs()[lastReplyArgs().indexOf('--reply') + 1] === '3338889993' : false, '回复目标 id 正确传下去')

/* ── 6. 回子评论时根/子 id 分开传 + dry 不发不记账 ───────────────────────── */
process.stdout.write('\n[5] 子评论定位与 dry\n')
resetCommentSession()
cannedList.json.replies = [{
  cid: '4447778884', nick: '视频作者', uid: AUTHOR_UID, mine: null, is_video_author: true,
  text: '作者回复路人', time: 1764000300, is_reply: true, root_cid: '2225556662', reply_id: '2225556662',
  reply_to_reply_id: '', parent_cid: '2225556662', parent_nick: '路人甲', depth: 1, to_hidden: false,
}]
const rSub = await replyComment({ awemeId: '7301234567890123456', commentId: '4447778884', text: '作者说得对', dry: true })
check(rSub.ok === true, '回子评论 dry 预检通过')
const subArgs = lastReplyArgs()
check(subArgs ? subArgs.includes('--reply-to-reply') : false, '子评论走 --reply-to-reply')
check(subArgs ? subArgs.includes('--dry') : false, 'dry 透传给脚本')
check(subArgs ? subArgs[subArgs.indexOf('--reply') + 1] === '2225556662' : false, 'reply_id 用的是根评论 cid')
check(subArgs ? subArgs[subArgs.indexOf('--reply-to-reply') + 1] === '4447778884' : false, 'reply_to_reply_id 用的是子评论 cid')
check(fs.readFileSync(guardFile(), 'utf8').trim().split(/\r?\n/).filter(Boolean).length === 3, 'dry 不记账')

/* ── 7. 收尾 ────────────────────────────────────────────────────────────── */
__setSpawnHook(null)
process.stdout.write(`\n结果：${PASS} 通过，${FAIL} 失败\n`)
if (FAIL > 0) {
  for (const f of failures) process.stdout.write(`  失败项：${f}\n`)
  process.stdout.write(`临时目录保留供排查：${TMP}\n`)
  process.exitCode = 1
} else {
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* 清不掉就算了 */ }
  process.stdout.write(`临时目录已清理：${TMP}\n`)
}

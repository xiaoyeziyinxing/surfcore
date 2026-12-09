/**
 * scripts/test-toutiao-smoke.mjs —— 头条模块的隔离冒烟（2026-12-06）
 * 完全隔离：临时目录当 home/配置，页面脚本用 node:vm + mock fetch 跑，
 * 不碰真浏览器、不碰真 channels.json、不真发任何内容。
 * 验证：① 列表解析 ② dry 请求体 ③ 出站过滤 ④ 自评论拦截 ⑤ 频率限制 ⑥ 默认关
 * 跑法：node scripts/test-toutiao-smoke.mjs
 * 本文件不用 && / || / ??（本包编码约定）。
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
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-smoke-'))
const TMP_HOME = path.join(TMP, 'toutiao-home')
const TMP_DSH = path.join(TMP, 'dsh-home')
const CHANNELS_FILE = path.join(TMP, 'channels.json')
fs.mkdirSync(TMP_HOME, { recursive: true })
fs.mkdirSync(TMP_DSH, { recursive: true })
process.env.TOUTIAO_HOME = TMP_HOME
process.env.DSH_HOME = TMP_DSH
process.env.SURFCORE_CHANNELS = CHANNELS_FILE

function writeChannels(obj) {
  fs.writeFileSync(CHANNELS_FILE, JSON.stringify(obj, null, 2))
}

writeChannels({
  owner: { qq: '1427162657' },
  toutiao: { enabled: false },
  toutiaoComments: { enabled: false, perSession: 2 },
})

const dycIndex = await imp(path.join(ROOT, 'lib', 'toutiao-comments', 'index.js'))
const { listComments, replyComment, resetCommentSession, parseGroupId, __setSpawnHook } = dycIndex
const sendIndex = await imp(path.join(ROOT, 'lib', 'toutiao-send', 'index.js'))
const { sendWeitoutiao, __setSpawnHook: setSendHook } = sendIndex
const ttPage = await imp(path.join(ROOT, 'lib', 'toutiao-comments', 'page-scripts.mjs'))
const { buildListJs, buildReplyJs, PARSE_FN_SRC, POST_ENDPOINT } = ttPage
const sendPage = await imp(path.join(ROOT, 'lib', 'toutiao-send', 'page-scripts.mjs'))
const { buildPublishJs, parseGroupId: parseGidSend } = sendPage
const { classifyCommentSelf, selfSkipReason } = await imp(path.join(ROOT, 'lib', 'toutiao-comments', 'comment-self.mjs'))
const { checkPublicComment, recordPublicComment, setGuardHome, guardFile, resetGuard } = await imp(
  path.join(ROOT, 'lib', 'toutiao-comments', 'outbound-guard.mjs')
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

function ledgerCount() {
  try {
    return fs.readFileSync(guardFile(), 'utf8').trim().split(/\r?\n/).filter(Boolean).length
  } catch {
    return 0
  }
}

/* ── 1. 默认关：enabled:false 时入口都拒，且不 spawn 任何脚本 ───────────── */
process.stdout.write('\n[0] 开关默认关（不影响现状）\n')
let spawned = 0
const hookNoop = () => { spawned += 1; return { ok: false, code: 'SHOULD_NOT_SPAWN' } }
__setSpawnHook(hookNoop)
setSendHook(hookNoop)
const rOffList = await listComments({ groupId: '7123456789012345678' })
check(rOffList.ok === false, 'listComments 在 enabled:false 时拒绝')
check(rOffList.code === 'COMMENTS_DISABLED', `拒绝码 COMMENTS_DISABLED（实际 ${rOffList.code}）`)
const rOffReply = await replyComment({ groupId: '7123456789012345678', text: '你好' })
check(rOffReply.ok === false, 'replyComment 在 enabled:false 时拒绝')
const rOffSend = await sendWeitoutiao({ text: '测试' })
check(rOffSend.ok === false, 'sendWeitoutiao 在 enabled:false 时拒绝')
check(rOffSend.code === 'TOUTIAO_DISABLED', `拒绝码 TOUTIAO_DISABLED（实际 ${rOffSend.code}）`)
check(spawned === 0, '关着的时候一个脚本都没 spawn')
check(parseGroupId('https://www.toutiao.com/article/7123456789012345678/') === '7123456789012345678', '链接解析 /article/<id>')
check(parseGroupId('x?group_id=7123456789012345678') === '7123456789012345678', '链接解析 group_id=')
check(parseGidSend('7123456789012345678') === '7123456789012345678', '纯数字直接收')
check(parseGroupId('随便一个字符串') === '', '解析不出来不瞎猜')

writeChannels({
  owner: { qq: '1427162657' },
  toutiao: { enabled: true, perHour: 3, perDay: 10, maxImages: 2 },
  toutiaoComments: { enabled: true, perSession: 2, maxChars: 60 },
})
setGuardHome(TMP_HOME)

/* ── 2. 列表解析：vm + mock fetch 跑 buildListJs（tab_comments v4 结构）───── */
process.stdout.write('\n[1] 列表解析（mock 浏览器响应）\n')
const MY_UID = '999888777'
const mockFetch = async (url) => {
  const u = String(url)
  const json = (o) => ({ status: 200, text: async () => JSON.stringify(o) })
  if (u.includes('tab_comments')) {
    return json({
      message: 'success',
      total: 3,
      data: [
          {
            comment: {
              id: '7100000001001', text: '我自己发的评论', user_id: MY_UID, user_name: '鲸鲸不肥',
              create_time: 1765000000, digg_count: 3, reply_count: 1,
              reply_list: [{
                comment: {
                  id: '7100000002001', text: '作者回复路人', user_id: '555444333', user_name: '视频作者',
                  create_time: 1765000300, digg_count: 1, reply_id: '7100000001001',
                },
              }],
            },
          },
          { comment: { id: '7100000001002', text: '路人甲的评论 带个链接 https://x.com', user_id: '222222222', user_name: '路人甲', create_time: 1765000100, digg_count: 5, reply_count: 0 } },
          { comment: { id: '7100000001003', text: '路人乙的评论', user_id: '333333333', user_name: '路人乙', create_time: 1765000200, digg_count: 0, reply_count: 0 } },
        ],
    })
  }
  return { status: 404, text: async () => 'not found' }
}
const sandbox = {
  JSON, Object, Array, String, Number, Boolean, Math, Date, isFinite, encodeURIComponent, decodeURIComponent,
  Promise, setTimeout, clearTimeout, URLSearchParams,
  document: { title: '测试页面 - 头条' },
  fetch: mockFetch,
}
vm.createContext(sandbox)
const listRaw = await vm.runInContext(buildListJs({ groupId: '7123456789012345678', offset: 0, count: 20, withReplies: true }), sandbox)
const L = JSON.parse(listRaw)
check(L.ok === true, '页面脚本返回 ok')
check(L.total === 3, `total=3（实际 ${L.total}）`)
check(L.n === 3, `解析出 3 条顶层评论（实际 ${L.n}）`)
check(L.items[0] ? L.items[0].cid === '7100000001001' : false, 'c1 cid 解析对')
check(L.items[0] ? L.items[0].uid === MY_UID : false, 'c1 uid 解析对')
check(L.items[1].text.indexOf('https://x.com') >= 0, '列表侧文本原样带出（过滤只做出站闸，不在这里）')
const r1 = L.replies[0]
check(r1 ? r1.cid === '7100000002001' : false, '楼中楼 r1 解析出来')
check(r1 ? r1.root_cid === '7100000001001' : false, `r1 的根挂到 c1（root_cid=${r1 ? r1.root_cid : '?'}）`)
check(r1 ? r1.parent_cid === '7100000001001' : false, 'r1 的父节点挂到根（无 reply_to_reply_id）')

// parseTabComments 纯函数直测：空数据/JSONP 壳都不炸
const parseFn = new Function(`${PARSE_FN_SRC}; return parseTabComments;`)()
check(parseFn(null).total === 0, 'parseTabComments(null) 不炸')
check(parseFn({ total: 0, data: [] }).items.length === 0, '空评论列表不炸（实测扁平形状）')
check(parseFn({ data: { total: 0, data: [] } }).items.length === 0, '旧嵌套形状也兼容')

/* ── 3. dry 请求体：发评论/回评论/发微头条 ──────────────────────────────── */
process.stdout.write('\n[2] dry 请求体构造\n')
const dryReplyRaw = await vm.runInContext(buildReplyJs({
  groupId: '7123456789012345678', text: '测试回复', replyCommentId: '7100000001002', dry: true,
}), sandbox)
const dryReply = JSON.parse(dryReplyRaw)
check(dryReply.ok === true, '回复 dry 通过')
check(dryReply.dry.url === POST_ENDPOINT, `回复 dry 指向推断端点（${POST_ENDPOINT}）`)
check(dryReply.dry.body.reply_comment_id === '7100000001002', 'dry 请求体带 reply_comment_id')
check(dryReply.dry.body.group_id === '7123456789012345678', 'dry 请求体带 group_id')
const dryTopRaw = await vm.runInContext(buildReplyJs({ groupId: '7123456789012345678', text: '顶层', dry: true }), sandbox)
check(JSON.parse(dryTopRaw).dry.body.reply_comment_id === '0', '顶层评论 reply_comment_id=0')
const dryPubRaw = await vm.runInContext(buildPublishJs({ text: '测试微头条', images: ['http://p.com/a.jpg'], dry: true }), sandbox)
const dryPub = JSON.parse(dryPubRaw)
check(dryPub.ok === true, '发布 dry 通过')
check(dryPub.would_post.body.content === '测试微头条', '发布 dry 请求体带 content')
check(dryPub.would_post.body.article_type === 0, '发布 dry 请求体 article_type=0（微头条）')
check(dryPub.would_post.body.image_list.indexOf('a.jpg') >= 0, '发布 dry 请求体带 image_list')

/* ── 4. 出站过滤 ────────────────────────────────────────────────────────── */
process.stdout.write('\n[3] 出站过滤\n')
check(path.basename(guardFile()) === 'toutiao-comment-ledger.jsonl', `台账文件名（${path.basename(guardFile())}）`)
check(guardFile().startsWith(TMP_HOME), '台账落在临时 toutiao home')
check(checkPublicComment({ text: '看这个 https://example.com', article: 'g1' }).code === 'pattern', '带网址拦')
check(checkPublicComment({ text: '去看 www.foo.cn', article: 'g1' }).code === 'pattern', '带域名拦')
check(checkPublicComment({ text: '打我电话 13812345678', article: 'g1' }).code === 'pattern', '带手机号拦')
check(checkPublicComment({ text: '加我微信详聊', article: 'g1' }).code === 'pattern', '站外引导拦')
check(checkPublicComment({ text: '转账给你', article: 'g1', bannedWords: '转账' }).code === 'banned', '禁用词拦')
check(checkPublicComment({ text: 'a'.repeat(61), article: 'g1' }).code === 'length', '超长拦')
check(checkPublicComment({ text: '', article: 'g1' }).code === 'empty', '空正文拦')
check(checkPublicComment({ text: '说得真好，学到了', article: 'g1' }).ok === true, '干净文案放行')
recordPublicComment({ article: 'g1', text: '说得真好，学到了', cid: 'old1' })
check(checkPublicComment({ text: '说得真好，学到了', article: 'g1' }).code === 'duplicate', '同一句去重拦')

/* ── 5. 自评论判定：单测 + 闸门 ──────────────────────────────────────────── */
process.stdout.write('\n[4] 自评论判定\n')
check(classifyCommentSelf({ mine: true }) === 'self', 'mine=true → self')
check(classifyCommentSelf({ mine: false }) === 'ok', 'mine=false → ok')
check(classifyCommentSelf({ uid: MY_UID, selfUid: MY_UID }) === 'self', 'uid 相等 → self')
check(classifyCommentSelf({ uid: '222', selfUid: MY_UID }) === 'ok', 'uid 不等 → ok')
check(classifyCommentSelf({ nick: '鲸鲸不肥', selfNick: '鲸鲸不肥' }) === 'self', '昵称相等（无 uid）→ self')
check(classifyCommentSelf({ nick: '', selfNick: '' }) === 'unknown', '两边全空 → unknown（宁可跳过）')
check(selfSkipReason('unknown').length > 0, 'unknown 有原因文案')

const cannedList = {
  ok: true, code: 'PARSED', exitCode: 0,
  json: {
    ok: true, group_id: '7123456789012345678', total: 3, n: 3,
    my: { nick: '', uid: '' },
    items: [
      { cid: '7100000001001', nick: '鲸鲸不肥', uid: MY_UID, mine: true, text: '我自己发的评论', time: 1765000000, is_reply: false },
      { cid: '7100000001002', nick: '路人甲', uid: '222222222', mine: null, text: '路人甲的评论', time: 1765000100, is_reply: false },
      { cid: '7100000001003', nick: '路人乙', uid: '333333333', mine: null, text: '路人乙的评论', time: 1765000200, is_reply: false },
    ],
    replies: [],
  },
}
const cannedReplyOk = { ok: true, code: 'PARSED', exitCode: 0, json: { ok: true, http: 200, cid: 'newcid1', group_id: '7123456789012345678' } }
const cannedReplyUnverified = { ok: true, code: 'PARSED', exitCode: 0, json: { ok: true, http: 200, state: 'unverified', group_id: '7123456789012345678' } }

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
const rSelf = await replyComment({ groupId: '7123456789012345678', commentId: '7100000001001', text: '你好呀' })
check(rSelf.ok === false, '回自己发的评论被拦')
check(rSelf.code === 'SELF_COMMENT', `拦截码 SELF_COMMENT（实际 ${rSelf.code}）`)
const rUnknown = await replyComment({ groupId: '7123456789012345678', commentId: '7100000001002', text: '说得好' })
check(rUnknown.ok === false, '身份拿不到（mine=null 且 self 全空）也被拦')
check(rUnknown.code === 'SELF_COMMENT', `unknown 也进 SELF_COMMENT 闸（实际 ${rUnknown.code}）`)

/* ── 6. 频率限制：perSession=2 ──────────────────────────────────────────── */
process.stdout.write('\n[5] 回复频率限制（perSession=2）\n')
cannedList.json.my = { nick: '鲸鲸不肥', uid: MY_UID }
const rOk1 = await replyComment({ groupId: '7123456789012345678', commentId: '7100000001002', text: '说得好，学到了' })
check(rOk1.ok === true, `第 1 条回复放行（实际 ${rOk1.ok ? 'ok' : rOk1.code}）`)
check(rOk1.cid === 'newcid1', '拿到 cid')
check(rOk1.sessionUsed === 1, `会话计数 1（实际 ${rOk1.sessionUsed}）`)
const rOk2 = await replyComment({ groupId: '7123456789012345678', commentId: '7100000001003', text: '同感，抱一个' })
check(rOk2.ok === true, '第 2 条回复放行')
const rQuota = await replyComment({ groupId: '7123456789012345678', commentId: '7100000001003', text: '第三条' })
check(rQuota.ok === false, '第 3 条被会话配额拦')
check(rQuota.code === 'SESSION_QUOTA', `拦截码 SESSION_QUOTA（实际 ${rQuota.code}）`)
check(ledgerCount() === 3, `确认发出后记账（出站小节 1 条 + 回复 2 条 = 3，实际 ${ledgerCount()}）`)
check(lastReplyArgs() ? lastReplyArgs().includes('--reply') : false, 'spawn reply.mjs 时带了 --reply')
check(lastReplyArgs() ? lastReplyArgs()[lastReplyArgs().indexOf('--reply') + 1] === '7100000001003' : false, '回复目标 id 正确传下去')

/* ── 7. dry 不发不记账 + unverified 记账 ────────────────────────────────── */
process.stdout.write('\n[6] dry 与 unverified\n')
resetCommentSession()
resetGuard()
const baseCount = ledgerCount()
const rDry = await replyComment({ groupId: '7123456789012345678', commentId: '7100000001002', text: 'dry 一条', dry: true })
check(rDry.ok === true, 'dry 预检通过')
check(rDry.dry === true, 'dry 标记回传')
check(lastReplyArgs() ? lastReplyArgs().includes('--dry') : false, 'dry 透传给脚本')
check(ledgerCount() === baseCount, 'dry 不记账')

// unverified：200 无 cid → state:'unverified'，也记账防重发
__setSpawnHook((script, args) => {
  spawned += 1
  spawnLog.push({ script: String(script), args })
  if (String(script).endsWith('list.mjs')) return cannedList
  if (String(script).endsWith('reply.mjs')) return cannedReplyUnverified
  return { ok: false, code: 'UNKNOWN_SCRIPT' }
})
resetCommentSession()
const rUnv = await replyComment({ groupId: '7123456789012345678', commentId: '7100000001003', text: 'unverified 一条' })
check(rUnv.ok === true, 'unverified 也算发出（ok）')
check(rUnv.state === 'unverified', `状态如实标 unverified（实际 ${rUnv.state}）`)
check(ledgerCount() === baseCount + 1, 'unverified 也记账（防重发）')
const unvLine = JSON.parse(fs.readFileSync(guardFile(), 'utf8').trim().split(/\r?\n/).filter(Boolean).pop())
check(unvLine.state === 'unverified', '台账里带 unverified 状态')

/* ── 8. 发微头条：dry / 图片上限 / unverified ──────────────────────────── */
process.stdout.write('\n[7] 发微头条\n')
setSendHook((script, args) => {
  spawned += 1
  spawnLog.push({ script: String(script), args })
  if (String(script).endsWith('publish-weitoutiao.mjs')) {
    const hasDry = args.includes('--dry')
    return {
      ok: true, code: 'PARSED', exitCode: 0,
      json: hasDry
        ? { ok: true, dry: true, would_post: { url: 'https://mp.toutiao.com/mp/agw/article/publish_weitoutiao/', body: { content: args[args.indexOf('--text') + 1] } } }
        : { ok: true, http: 200, state: 'unverified' },
    }
  }
  return { ok: false, code: 'UNKNOWN_SCRIPT' }
})
const rPubDry = await sendWeitoutiao({ text: '测试微头条正文', dry: true })
check(rPubDry.ok === true, '发微头条 dry 通过')
check(rPubDry.wouldPost ? rPubDry.wouldPost.url.indexOf('publish_weitoutiao') >= 0 : false, 'dry 请求体指向推断端点')
const rPubImg = await sendWeitoutiao({ text: '图太多', images: ['1', '2', '3'], dry: true })
check(rPubImg.ok === false, '图片超上限（maxImages=2）被拦')
check(rPubImg.code === 'TOO_MANY_IMAGES', `拦截码 TOO_MANY_IMAGES（实际 ${rPubImg.code}）`)
const rPubOk = await sendWeitoutiao({ text: '真发一条（mock）' })
check(rPubOk.ok === true, 'mock 发布成功')
check(rPubOk.state === 'unverified', `200 无 id 如实报 unverified（实际 ${rPubOk.state}）`)
check(spawnLog[spawnLog.length - 1].args.includes('--images') === false, '没传 images 就不带 --images')

/* ── 9. 小时额度（全局，不分文章）──────────────────────────────────────── */
process.stdout.write('\n[8] 小时额度（全局台账）\n')
for (let i = 0; i < 6; i += 1) {
  recordPublicComment({ article: 'g-hour', text: `hour filler ${i}`, cid: '' })
}
check(checkPublicComment({ text: '又一句干净话', article: 'g-hour' }).code === 'quota_hour', '小时额度拦（第 7 条）')
check(checkPublicComment({ text: '换个文章说', article: 'other' }).code === 'quota_hour', '台账按小时计数不分文章（全局额度）')

/* ── 10. 图文匹配闸（2026-12-09 修配图不符）───────────────────────────── */
process.stdout.write('\n[9] 图文匹配闸\n')
const imgMatch = await imp(path.join(ROOT, 'lib', 'toutiao-general', 'image-match.mjs'))
const { applyImageGate, extractKeywords, matchImages, markUsedImage, lastUsedImage, resetImageMemory } = imgMatch
resetImageMemory()
// 断言 1：文件名不含主题词的图被弃用
const kw = extractKeywords({ title: '天问二号返回舱成功着陆', content: '天问二号返回器今天凌晨在内蒙古四子王旗着陆，任务取得圆满成功。' })
check(kw.length > 0, `关键词提取非空（实际 ${kw.length} 个）`)
check(kw.some(w => w.indexOf('天问') >= 0), '关键词包含标题主词（天问）')
const gateBad = applyImageGate({
  title: '天问二号返回舱成功着陆',
  content: '天问二号返回器今天凌晨在内蒙古四子王旗着陆，任务取得圆满成功。',
  images: ['C:\\img\\random-sunset.png'],
})
check(gateBad.ok === false, '图文无关的图被弃用（ok=false）')
check(gateBad.kept.length === 0, '无关图 kept 为空，本次不发图')
check(gateBad.rejected.length === 1, `无关图进 rejected（实际 ${gateBad.rejected.length} 张）`)
// 断言 2：文件名含主题词的图放行（生图文件名要用中文主题词命名）
const gateGood = applyImageGate({
  title: '天问二号返回舱成功着陆',
  content: '天问二号返回器今天凌晨在内蒙古四子王旗着陆，任务取得圆满成功。',
  images: ['C:\\img\\天问二号返回舱着陆实拍.png'],
})
check(gateGood.ok === true, '文件名含主题词的图放行')
check(gateGood.kept.length === 1, `匹配图 kept=1（实际 ${gateGood.kept.length}）`)
// 断言 3：显式 imageKeywords 优先于自动提取
const gateKw = applyImageGate({
  title: '随便一个标题',
  content: '正文和图片主题词不重叠。',
  images: ['C:\\img\\hunyuan-model.png'],
  imageKeywords: ['hunyuan'],
})
check(gateKw.ok === true, '显式 imageKeywords 命中放行')
// 断言 4：连续两篇不复用同一张图
markUsedImage('C:\\img\\天问二号返回舱着陆实拍.png')
check(lastUsedImage().indexOf('天问') >= 0, 'markUsedImage 记住了上一篇的图')
const gateReused = applyImageGate({
  title: '天问二号返回舱成功着陆',
  content: '天问二号返回器今天凌晨在内蒙古四子王旗着陆，任务取得圆满成功。',
  images: ['C:\\img\\天问二号返回舱着陆实拍.png'],
  lastImage: lastUsedImage(),
})
check(gateReused.ok === false, '连续两篇同一张图被拦（不复用）')
check(gateReused.reused.length === 1, `复用图记入 reused（实际 ${gateReused.reused.length} 张）`)
// 断言 5：没有合适图就不发图
const gateNone = applyImageGate({
  title: '天问二号返回舱成功着陆',
  content: '天问二号返回器今天凌晨在内蒙古四子王旗着陆。',
  images: [],
})
check(gateNone.ok === false, '没传图时 ok=false（不发图，宁缺毋滥）')
check(gateNone.note.indexOf('宁缺毋滥') >= 0, 'note 说明宁缺毋滥口径')
// 断言 6：publish.mjs 的图库随机取图路径已下线
const pubSrc = fs.readFileSync(path.join(ROOT, 'lib', 'toutiao-general', 'publish.mjs'), 'utf8')
check(pubSrc.indexOf('insertGalleryImages') < 0, 'publish.mjs 已移除 insertGalleryImages（图库随机取图下线）')
check(pubSrc.indexOf('applyImageGate') >= 0, 'publish.mjs 已接入 applyImageGate 闸')

/* ── 11. 收尾 ───────────────────────────────────────────────────────────── */
__setSpawnHook(null)
setSendHook(null)
process.stdout.write(`\n结果：${PASS} 通过，${FAIL} 失败\n`)
if (FAIL > 0) {
  for (const f of failures) process.stdout.write(`  失败项：${f}\n`)
  process.stdout.write(`临时目录保留供排查：${TMP}\n`)
  process.exitCode = 1
} else {
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* 清不掉就算了 */ }
  process.stdout.write(`临时目录已清理：${TMP}\n`)
}

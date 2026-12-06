/**
 * scripts/test-douyin-feed-smoke.mjs —— 自动刷链路隔离冒烟（阶段 B）
 * 完全隔离：临时目录当 home/配置，mock 推荐流 + mock 评论响应。
 * 验证：① 选片规则 ② 去重台账 ③ 频率/时刻表/错格 ④ 休息时段 ⑤ 默认关 + 全链路。
 * 本文件不用 && / || / ??（本包编码约定）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const imp = (p) => import(pathToFileURL(p).href)

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dyfeed-smoke-'))
const TMP_HOME = path.join(TMP, 'douyin-home')
const CHANNELS_FILE = path.join(TMP, 'channels.json')
fs.mkdirSync(TMP_HOME, { recursive: true })
process.env.DOUYIN_HOME = TMP_HOME
process.env.DSH_HOME = path.join(TMP, 'dsh-home')
process.env.SURFCORE_CHANNELS = CHANNELS_FILE
const writeChannels = (o) => fs.writeFileSync(CHANNELS_FILE, JSON.stringify(o, null, 2))
writeChannels({ owner: { qq: '1427162657' }, douyinComments: { enabled: false, autoWatch: false } })

const feed = await imp(path.join(ROOT, 'lib', 'douyin-feed', 'index.js'))
const rules = await imp(path.join(ROOT, 'lib', 'douyin-feed', 'pick-rules.mjs'))
const sched = await imp(path.join(ROOT, 'lib', 'douyin-feed', 'sched.mjs'))
const cache = await imp(path.join(ROOT, 'lib', 'douyin-feed', 'cache.mjs'))
const { pickReplyTargets, isPureMention } = await imp(path.join(ROOT, 'lib', 'douyin-feed', 'notice-queue.mjs'))

let PASS = 0
let FAIL = 0
const failures = []
function check(cond, label) {
  if (cond) { PASS += 1; process.stdout.write('  ✓ ' + label + '\n') }
  else { FAIL += 1; failures.push(label); process.stdout.write('  ✗ ' + label + '\n') }
}

/* ── 1. 选片规则 ─────────────────────────────────────────────────────────── */
process.stdout.write('\n[1] 选片规则（mock 推荐流 4 接口响应）\n')
const NOW = Math.floor(Date.now() / 1000)
const aweme = (id, desc, o = {}) => ({
  aweme_id: id, desc,
  duration: o.duration === undefined ? 30000 : o.duration,
  create_time: o.create_time === undefined ? NOW - 3600 : o.create_time,
  author: { nickname: o.nick || '作者' + id },
  statistics: {
    digg_count: o.digg === undefined ? 10000 : o.digg,
    comment_count: o.cm === undefined ? 500 : o.cm,
    collect_count: o.col === undefined ? 200 : o.col,
    share_count: o.sh === undefined ? 100 : o.sh,
  },
})
const feed1 = JSON.stringify({ status_code: 0, data: [
  aweme('7300000000000000001', '高互动好片 评论比例好', { digg: 10000, cm: 1000, col: 500, sh: 200 }),
  aweme('7300000000000000002', '', { digg: 99999 }),
  aweme('7300000000000000003', '太短的视频', { duration: 8000, digg: 99999 }),
  aweme('7300000000000000004', '短', { digg: 100, cm: 100 }),
  aweme('7300000000000000005', '老片', { digg: 5000, cm: 100, create_time: NOW - 200 * 3600 }),
  aweme('7300000000000000007', '另一个片'),
  aweme('7300000000000000007', '另一个片 重复', { digg: 88888 }),
] })
const hot = JSON.stringify({ status_code: 0, data: [aweme('7300000000000000006', '热搜片', { digg: 30000, cm: 1000 })] })
const responses = [
  { http: 200, text: feed1 },
  { http: 200, text: '{"status_code":0,"data":[]}' },
  { http: 200, text: '{"status_code":0,"data":[]}' },
  { http: 200, text: hot },
]
const picked = rules.pickCandidates(responses, { limit: 10, minDescLen: 4, minComments: 3, now: NOW * 1000 })
check(picked.dropped.no_desc === 1, '无 desc 丢 1 条')
check(picked.dropped.too_short_video === 1, '时长<12s 丢 1 条')
check(picked.dropped.short_and_quiet === 0, '短描述但评论多保留（minDescLen&&minComments 闸门）')
check(picked.total === 5, '去重后候选 5 条（实际 ' + picked.total + '）')
check(picked.meta[0].new === 6, 'feed#1 里 7 条同 id 去重成 6（后到覆盖，实际 ' + picked.meta[0].new + '）')
const byId = new Map(picked.rows.map((r) => [r.aweme_id, r]))
const r1 = byId.get('7300000000000000001')
check(r1 !== undefined && r1.desc.indexOf('高互动好片') >= 0, '正常片保留原描述')
// inter=10000+1000*2+500*3+200*2=13900; ratio=0.1 → *1.25；age<=72h → *1.15 → 19981
check(r1.score === 19981, '打分含 ratio1.25 与 72h1.15 倍率（实际 ' + r1.score + '）')
const r5 = byId.get('7300000000000000005')
check(r5.score === Math.trunc((5000 + 100 * 2 + 200 * 3 + 100 * 2) * 1.25), '老片只吃 ratio 倍率（实际 ' + r5.score + '）')
let sortedOk = true
for (let i = 1; i < picked.rows.length; i += 1) { if (picked.rows[i - 1].score < picked.rows[i].score) sortedOk = false }
check(sortedOk === true, '按分数降序排列（第 7 条 digg=88888 分数最高）')
check(rules.pickCandidates(responses, { limit: 2, minDescLen: 4, minComments: 3, now: NOW * 1000 }).rows.length === 2, 'limit 截前 N 条')

/* ── 2. 去重台账 ─────────────────────────────────────────────────────────── */
process.stdout.write('\n[2] 去重台账（feed-seen.jsonl）\n')
feed.__setFeedHome(TMP_HOME)
cache.setFeedHome(TMP_HOME)
const AID = '7300000000000000001'
check(cache.wasPicked(AID, 168, NOW * 1000) === false, '首次未刷过')
cache.markPicked(AID, NOW * 1000)
check(cache.wasPicked(AID, 168, NOW * 1000) === true, '刷过后 7 天内命中去重')
check(cache.wasPicked(AID, 168, NOW * 1000 + 169 * 3600 * 1000) === false, '超过 dedupeHours 后放行')
check(fs.existsSync(path.join(TMP_HOME, 'feed-seen.jsonl')), '去重台账落在临时 home')

/* ── 3. 频率 / 时刻表 ────────────────────────────────────────────────────── */
process.stdout.write('\n[3] 频率限制（日额 + 时刻表 + 错格不补）\n')
const baseCfg = { enabled: true, autoWatch: true, autoScrollPerDay: 3, autoScrollWhen: 'window',
  autoScrollWindows: ['10:00-11:00'], autoScrollWindowPer: [3], autoScrollSpread: 'spread',
  autoScrollTickMinutes: 1, feedDedupeHours: 168, autoScrollMaxAgeHours: 48 }
const base = new Date(NOW * 1000)
base.setHours(10, 5, 0, 0)
const t0 = base.getTime()
const slots = sched.planWindowSlots(sched.expandWindows(baseCfg.autoScrollWindows, baseCfg.autoScrollWindowPer, t0), 3, t0, false, () => 0.5)
check(slots.slots.length === 3, '按时间段排出 3 格（实际 ' + slots.slots.length + '）')
check(slots.slots.every((s) => s >= t0 - 5000 && s <= t0 + 3600 * 1000), '每格都落在时段内')
cache.writePickerState(3, new Date(t0))
check(cache.readPickerState(new Date(t0)).count === 3, '日额计数写入并读回')
const offQuota = await feed.runFeedTick({ cfg: baseCfg, now: t0, mockFetch: () => { throw new Error('不该刷') } })
check(offQuota.code === 'DAY_QUOTA', '日额满时 DAY_QUOTA 拒绝（实际 ' + offQuota.code + '）')
cache.writePickerState(0, new Date(t0))
const schedFile = path.join(TMP_HOME, 'pick-sched.json')
fs.writeFileSync(schedFile, JSON.stringify({ date: sched.localDateKey(new Date(t0)), sig: cache.schedSig(baseCfg),
  slots: [{ at: t0 - 2 * 3600 * 1000, done: false }] }, null, 2))
const due = cache.dueSlot(baseCfg, () => [], t0)
check(due === null, '错过 60 分钟以上的格作废、不补刷')
check(JSON.parse(fs.readFileSync(schedFile, 'utf8')).slots[0].done === true, '作废的格已标 done')

/* ── 4. 休息时段 ─────────────────────────────────────────────────────────── */
process.stdout.write('\n[4] 休息时段 / 自动窗口\n')
check(sched.inAutoWindow({ autoScrollWhen: 'uptime' }, new Date(t0)) === true, '开机就刷：全天放行')
check(sched.inAutoWindow({ autoScrollWhen: 'window', autoScrollWindows: [] }, new Date(t0)) === false, '按时间段但空列表：今天不刷')
check(sched.inAutoWindow(baseCfg, new Date(t0)) === true, 'window 时段内放行')
const outWin = new Date(t0); outWin.setHours(12, 0, 0, 0)
check(sched.inAutoWindow(baseCfg, outWin) === false, 'window 时段外拒绝')
const night = { autoScrollWhen: 'window', autoScrollWindows: ['22:00-02:00'] }
const at23 = new Date(t0); at23.setHours(23, 0, 0, 0)
const at1 = new Date(t0); at1.setHours(1, 0, 0, 0)
check(sched.inAutoWindow(night, at23) === true && sched.inAutoWindow(night, at1) === true, '跨零点时段前后都放行')
const at3 = new Date(t0); at3.setHours(3, 0, 0, 0)
check(sched.inAutoWindow(night, at3) === false, '跨零点时段外拒绝')
fs.rmSync(schedFile, { force: true })

/* ── 5. 默认关 + 全链路 ──────────────────────────────────────────────────── */
process.stdout.write('\n[5] 默认关 + 全链路端到端（mock 推荐流 + mock 评论）\n')
writeChannels({ owner: { qq: '1427162657' }, douyinComments: { enabled: false, autoWatch: false } })
const rOff = await feed.runFeedTick({ now: Date.now(), mockFetch: () => { throw new Error('不该刷') } })
check(rOff.ok === false && rOff.code === 'COMMENTS_DISABLED', '默认 enabled:false 直接跳过')
const rOff2 = await feed.runFeedTick({ cfg: { enabled: true, autoWatch: false }, now: Date.now(), mockFetch: () => { throw new Error('不该刷') } })
check(rOff2.code === 'AUTO_WATCH_DISABLED', 'autoWatch:false 直接跳过')
writeChannels({ owner: { qq: '1427162657' }, douyinComments: { enabled: true, autoWatch: false } })
check(feed.feedStatus().autoWatch === false, 'feedStatus 读到 autoWatch 默认关')

const e2eCfg = { enabled: true, autoWatch: true, autoScrollPerDay: 2, autoScrollWhen: 'uptime',
  autoScrollReplyPerVideo: 2, autoScrollSkipPureMention: true,
  autoScrollSkipNicks: '抖音求真', autoScrollAnalyze: true, feedDedupeHours: 168 }
for (const f of ['pick-sched.json', 'auto-scroll-state.json', 'feed-seen.jsonl']) fs.rmSync(path.join(TMP_HOME, f), { force: true })
// 放一张到点的时刻表（uptime 模式首格在 10~30 分钟后，这里直接 mock 一张已到的格）
const e2eNow = Date.now()
fs.writeFileSync(path.join(TMP_HOME, 'pick-sched.json'), JSON.stringify({
  date: sched.localDateKey(new Date(e2eNow)), sig: cache.schedSig(e2eCfg),
  slots: [{ at: e2eNow - 1000, done: false }],
}, null, 2))
const mockFetch = async (paths) => {
  const ids = ['7300000000000000101', '7300000000000000102', '7300000000000000103']
  const out = []
  for (let i = 0; i < paths.length; i += 1) {
    out.push({ http: 200, text: JSON.stringify({ status_code: 0, data: [aweme(ids[i % ids.length], '值得看的视频 ' + ids[i % ids.length])] }) })
  }
  return out
}
const mockComments = async (awemeId) => ({
  ok: true, aweme: awemeId, n: 3,
  my: { nick: '鲸鲸不肥', uid: '111' },
  items: [
    { cid: '8811111111', nick: '路人甲', uid: '222', text: '这个视频真好看', time: NOW - 100 },
    { cid: '8822222222', nick: '鲸鲸不肥', uid: '111', text: '我自己发的', time: NOW - 90 },
    { cid: '8833333333', nick: '抖音求真', uid: '333', text: '其实不是这样', time: NOW - 80 },
  ],
  replies: [{ cid: '8844444444', nick: '路人乙', uid: '444', text: '同感！', time: NOW - 70, root_cid: '8811111111', parent_nick: '路人甲' }],
})
const mockAnalyze = async () => ({ ok: true, json: { ok: true, transcript: '  这是一段  转写文字  ' } })
const e2e = await feed.runFeedTick({ cfg: e2eCfg, now: e2eNow, mockFetch, mockList: mockComments, mockAnalyze })
check(e2e.ok === true, '全链路跑通（实际 ' + e2e.code + '）')
check(String(e2e.say).trim() === '这是一段 转写文字', '看片转写取 transcript 并压空白（实际 ' + JSON.stringify(e2e.say) + '）')
check(e2e.pickedCount === 2, '刷到 2 条候选（实际 ' + e2e.pickedCount + '）')
const cids = Array.isArray(e2e.targets) ? e2e.targets.map((t) => t.cid) : []
check(cids.indexOf('8811111111') >= 0 && cids.indexOf('8844444444') >= 0, '路人甲/路人乙进候选')
check(cids.indexOf('8822222222') < 0, '自己发的评论被拦')
check(cids.indexOf('8833333333') < 0, '跳过名单里的号被拦')
check(String(e2e.prompt).indexOf('douyin_comment_reply') >= 0, '唤醒提示指向阶段 A 的回复工具')
check(String(e2e.prompt).indexOf('红线') >= 0, '提示带公开评论红线（隐私不外发）')

/* ── 6. notice-queue 纯函数 ──────────────────────────────────────────────── */
process.stdout.write('\n[6] 评论挑选纯函数\n')
check(isPureMention('@鲸鲸不肥') === true, '纯@ 识别')
check(isPureMention('@鲸鲸不肥 你好棒') === false, '带内容不算纯@')
const np = pickReplyTargets([
  { type: 35, comment_id: 'c1', aweme_id: 'a1', nickname: '甲', content: '好看', create_time: NOW },
  { type: 35, comment_id: 'c2', aweme_id: 'a1', nickname: '乙', content: '@我', create_time: NOW },
  { type: 35, comment_id: 'c3', aweme_id: 'a1', nickname: '甲', content: '重复', create_time: NOW },
], { limit: 3, now: NOW * 1000 })
check(np.targets.length === 2, '纯@ 与批内重复被跳（实际 ' + np.targets.length + '）')
check(np.total === 2, 'total 是截断前计数')

/* ── 7. 收尾 ─────────────────────────────────────────────────────────────── */
feed.__setFeedSpawnHook(null)
feed.__setFeedHome('')
process.stdout.write('\n结果：' + PASS + ' 通过，' + FAIL + ' 失败\n')
if (FAIL > 0) {
  for (const f of failures) process.stdout.write('  失败项：' + f + '\n')
  process.stdout.write('临时目录保留供排查：' + TMP + '\n')
  process.exitCode = 1
} else {
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch (e) { /* 清不掉就算了 */ }
  process.stdout.write('临时目录已清理：' + TMP + '\n')
}

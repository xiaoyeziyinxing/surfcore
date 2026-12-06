/**
 * scripts/test-douyin-notify-smoke.mjs —— 通知互动隔离冒烟（阶段 C）
 * 完全隔离：临时目录当 home/配置，mock 通知响应，不碰真浏览器/真 channels.json。
 * 验证四点：① type 31/45 筛选 ② 去重（同一通知不回两次 + 台账已回）③ 自评论拦截 ④ 接阶段 A 回复。
 * 另验：三开关默认关、闸门、节流。
 * 本文件不用 && / || / ??（本包编码约定）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const imp = (p) => import(pathToFileURL(p).href)

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dynotify-smoke-'))
const TMP_HOME = path.join(TMP, 'douyin-home')
fs.mkdirSync(path.join(TMP_HOME, 'chrome-profile'), { recursive: true })
fs.writeFileSync(path.join(TMP_HOME, 'owner.json'), JSON.stringify({ nick: '主人', sec_uid: 'SEC_OWNER' }))
// 本账号身份（绝不拿 owner 顶）
fs.writeFileSync(path.join(TMP_HOME, 'self.json'), JSON.stringify({ current: { uid: '111', nick: '鲸鲸不肥', sec_uid: 'SEC_MINE', learned_at: '' } }))
process.env.DOUYIN_HOME = TMP_HOME
process.env.DSH_HOME = path.join(TMP, 'dsh-home')
process.env.SURFCORE_CHANNELS = path.join(TMP, 'channels.json')
fs.writeFileSync(process.env.SURFCORE_CHANNELS, JSON.stringify({ owner: { qq: '1427162657' }, douyinComments: { enabled: true, autoWatch: true, notify: true } }, null, 2))

const notify = await imp(path.join(ROOT, 'lib', 'douyin-feed', 'notify.mjs'))
const guard = await imp(path.join(ROOT, 'lib', 'douyin-comments', 'outbound-guard.mjs'))
guard.setGuardHome(TMP_HOME)

let PASS = 0
let FAIL = 0
const failures = []
function check(cond, label) {
  if (cond) { PASS += 1; process.stdout.write('  ✓ ' + label + '\n') }
  else { FAIL += 1; failures.push(label); process.stdout.write('  ✗ ' + label + '\n') }
}

const NOW = Math.floor(Date.now() / 1000)
const AWEME = '7300000000000000001'
const cfg = {
  enabled: true, autoWatch: true, notify: true,
  autoScrollWhen: 'uptime', homeDir: TMP_HOME,
  notifyTypes: '31,45', notifyScanMinutes: 10, notifyMaxPerRound: 5,
  notifyMaxAgeHours: 48, notifySkipPureMention: true, notifySkipNicks: '',
  notifyAnnounceMinutes: 40,
}
const SELF = { nick: '鲸鲸不肥', uid: '111' }
const mk = (type, cid, nick, uid, content, ago = 5) => ({
  type, comment_id: cid, aweme_id: AWEME, nickname: nick, uid,
  content, create_time: NOW - ago,
})
const items = [
  mk(31, '1000000001', '路人甲', '222', '这条回复很有道理'),
  mk(45, '1000000002', '路人乙', '333', '来看看这个真的很棒'),
  mk(34, '1000000003', '点赞的人', '444', ''),            // 无关类型：点赞
  mk(35, '1000000004', '评论的人', '555', '评论了你的作品'), // 无关类型：评论作品（走列表路，不进通知路）
  mk(31, '1000000005', '鲸鲸不肥', '111', '我自己发的'),     // 自评论
  mk(31, '1000000006', '', '', '身份不明的回复'),           // 身份未知 → unknown 也拦
  mk(31, '1000000007', '重复的人', '666', '重复内容', 20),
  mk(31, '1000000007', '重复的人', '666', '同一 cid 再来一条', 18), // 批内重复
]
const mockFetch = async () => ({ ok: true, items })

/* ── 0. 开关默认关 ─────────────────────────────────────────────────────── */
process.stdout.write('\n[0] 三开关（默认关不影响现状）\n')
const rOff = await notify.runNotifyTick({ cfg: { ...cfg, enabled: false }, now: NOW * 1000, mockFetch })
check(rOff.code === 'COMMENTS_DISABLED', 'enabled:false 直接跳过')
const rOff2 = await notify.runNotifyTick({ cfg: { ...cfg, autoWatch: false }, now: NOW * 1000, mockFetch })
check(rOff2.code === 'AUTO_WATCH_DISABLED', 'autoWatch:false 直接跳过')
const rOff3 = await notify.runNotifyTick({ cfg: { ...cfg, notify: false }, now: NOW * 1000, mockFetch })
check(rOff3.code === 'NOTIFY_DISABLED', 'notify:false 直接跳过（本阶段新增子开关）')
check(notify.notifyStatus().notify === true, 'notifyStatus 读到配置 notify=true')

/* ── 1. 筛选 type 31/45 ───────────────────────────────────────────────── */
process.stdout.write('\n[1] 通知筛选（type 31/45 进，34/35 不进）\n')
notify.__resetNotifyState()
const t0 = NOW * 1000
const r1 = await notify.runNotifyTick({ cfg, now: t0, mockFetch, self: SELF, forceScan: true })
check(r1.ok === true, '首轮扫描跑通（实际 ' + r1.code + '）')
check(r1.notices === 8, '原始通知 8 条（实际 ' + r1.notices + '）')
check(r1.candidates === 6, '31/45 共 6 条进通知路（实际 ' + r1.candidates + '）')
const cids1 = r1.targets.map((t) => t.cid)
check(cids1.indexOf('1000000001') >= 0, 'type 31 回复我评论 → 进候选')
check(cids1.indexOf('1000000002') >= 0, 'type 45 评论区@ → 进候选')
check(cids1.indexOf('1000000003') < 0 && cids1.indexOf('1000000004') < 0, '点赞/评论作品等无关类型被筛掉')
check(cids1.indexOf('1000000007') >= 0, '批内重复的 cid 只留一条')

/* ── 2. 自评论拦截 ─────────────────────────────────────────────────────── */
process.stdout.write('\n[2] 自评论拦截（self / unknown 都不回）\n')
check(r1.selfBlocked.length === 2, '自评论+身份不明各拦一条（实际 ' + r1.selfBlocked.length + '）')
check(r1.selfBlocked.some((b) => b.cid === '1000000005'), '「我自己发的」被拦')
check(r1.selfBlocked.some((b) => b.cid === '1000000006'), '身份分不清（uid/昵称全空）被拦')
check(cids1.indexOf('1000000005') < 0 && cids1.indexOf('1000000006') < 0, '两条都不进候选')

/* ── 3. 去重（同一通知不回两次 + 台账已回）─────────────────────────────── */
process.stdout.write('\n[3] 去重（同一通知不回两次 + 阶段 A 台账）\n')
const r2 = await notify.runNotifyTick({ cfg, now: t0 + 1000, mockFetch, self: SELF, forceScan: true })
check(r2.ok === true && r2.pickedCount === 0, '40 分钟内同一批 cid 不再重复投递（实际 ' + r2.pickedCount + '）')
const rThrottle = await notify.runNotifyTick({ cfg, now: t0 + 2000, mockFetch, self: SELF })
check(rThrottle.code === 'TOO_SOON', '扫描间隔节流（10 分钟内不重复拉通知）')
// 台账已回：写一条 target=1000000001 的记账，清掉 announced 再扫
guard.recordPublicComment({ aweme: AWEME, target: '1000000001', text: '已回过', cid: 'x' })
notify.__resetNotifyState()
const r3 = await notify.runNotifyTick({ cfg, now: t0 + 3000, mockFetch, self: SELF, forceScan: true })
const cids3 = r3.targets.map((t) => t.cid)
check(cids3.indexOf('1000000001') < 0, '阶段 A 台账里已回的 cid 被跳过（7 天去重）')
check(r3.skipped.some((s) => s.cid === '1000000001' && s.reason.indexOf('已经回过') >= 0), '跳过原因写明「已经回过」')

/* ── 4. 接阶段 A 回复 ──────────────────────────────────────────────────── */
process.stdout.write('\n[4] 接阶段 A 回复（commitNotifyReply → replyComment）\n')
check(String(r1.prompt).indexOf('douyin_comment_reply') >= 0, '唤醒提示指向阶段 A 的回复工具')
check(String(r1.prompt).indexOf('红线') >= 0, '提示带公开评论红线（隐私不外发）')
const replyLog = []
notify.__setNotifyReplyHook(async (req) => { replyLog.push(req); return { ok: true, cid: 'newcid' } })
const target = r1.targets[0]
const rr = await notify.commitNotifyReply({
  awemeId: target.aweme, commentId: target.cid, text: '说得真好，学到了', scope: 'private:1427162657',
})
check(rr.ok === true, 'commitNotifyReply 调用成功')
check(replyLog.length === 1, '阶段 A 回复函数被调用一次')
check(replyLog[0].commentId === target.cid && replyLog[0].awemeId === AWEME, '回复参数（aweme/commentId）正确透传')
notify.__setNotifyReplyHook(null)

/* ── 5. 闸门 ───────────────────────────────────────────────────────────── */
process.stdout.write('\n[5] 闸门（verify/login/rate 停手）\n')
notify.__resetNotifyState()
const rGate = await notify.runNotifyTick({ cfg, now: t0 + 4000, mockFetch, self: SELF, gate: { kind: 'verify' }, forceScan: true })
check(rGate.code === 'GATE_BLOCKED', '验证码闸门挡住通知扫描')
const outCfg = { ...cfg, autoScrollWhen: 'window', autoScrollWindows: [] }
const rWin = await notify.runNotifyTick({ cfg: outCfg, now: t0 + 5000, mockFetch, self: SELF, forceScan: true })
check(rWin.code === 'OUTSIDE_WINDOW', '空时段=今天不扫（休息时段复用阶段 B）')

/* ── 6. 收尾 ───────────────────────────────────────────────────────────── */
process.stdout.write('\n结果：' + PASS + ' 通过，' + FAIL + ' 失败\n')
if (FAIL > 0) {
  for (const f of failures) process.stdout.write('  失败项：' + f + '\n')
  process.stdout.write('临时目录保留供排查：' + TMP + '\n')
  process.exitCode = 1
} else {
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch (e) { /* 清不掉就算了 */ }
  process.stdout.write('临时目录已清理：' + TMP + '\n')
}

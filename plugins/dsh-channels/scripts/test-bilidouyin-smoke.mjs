/**
 * B站调度器 + 抖音行为 冒烟测试（2026-12-03 架构独立化 Phase E）。
 *
 * 覆盖（任务书钉死的断言）：
 *   1. scheduler disabled 时不触发（tick skipped、aiRound 不被调用）；
 *   2. 四时段到点判定（slotDue 纯函数：未到点 / 到点 / 过点不补 / 当日已发跳过）；
 *   3. 频控配额（评论小时配额硬顶 ≤2、配满不发、动态每类每日 ≤1）；
 *   4. api 凭据掩码（credView 不回显 sessdata/bili_jct 任何明文片段）；
 *   5. 抖音插件缺失时 effectiveEnabled 强制 false（available=false）；
 *   6. runAwaken 端到端（fake api + fake AI 回 JSON → 互动 + 发动态 + 记账）；
 *   7. 私信回复间隔守卫（60 秒硬间隔内跳过）；
 *   8. 静态扫描：新增文件非注释行不含 && / || / ??。
 *
 * 运行：node plugins/dsh-channels/scripts/test-bilidouyin-smoke.mjs
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIB = path.join(HERE, '..', 'lib');

let passed = 0;
const failures = [];

function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1;
      console.log(`  ✓ ${name}`);
    })
    .catch((error) => {
      failures.push({ name, error });
      console.log(`  ✗ ${name}\n    → ${String(error ? error.message : error).slice(0, 200)}`);
    });
}

/* env 隔离：channels.json 指向临时文件，state 目录独立。 */
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bilidouyin-smoke-'));
const tmpChannels = path.join(tmpRoot, 'channels.json');
const stateDir = path.join(tmpRoot, 'channels-state');
fs.mkdirSync(stateDir, { recursive: true });
fs.writeFileSync(tmpChannels, JSON.stringify({ owner: { qq: '1427162657' } }, null, 2), 'utf8');
process.env.SURFCORE_CHANNELS = tmpChannels;

const mod = (p) => import(pathToFileURL(path.join(LIB, p)));

/* ── 第 1 组：静态断言 ─────────────────────────────────────────────────── */
console.log('组 1：静态断言（运算符纪律 / 接线）');

const NEW_FILES = [
  'bili/api.js',
  'bili/memory.js',
  'bili/scheduler.js',
  'douyin-behavior.js',
  'behavior-runtime.js',
];

await check('新增文件非注释行无 && / || / ??', async () => {
  for (const rel of NEW_FILES) {
    const text = fs.readFileSync(path.join(LIB, rel), 'utf8');
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith('*') || trimmed.startsWith('//')) continue;
      if (/&&|\|\||\?\?/.test(lines[i])) {
        throw new Error(`${rel}:${i + 1} 含违规运算符：${trimmed.slice(0, 80)}`);
      }
    }
  }
});

await check('client-api.js 已挂 /bili-scheduler 与 /douyin-behavior 路由', async () => {
  const text = fs.readFileSync(path.join(LIB, 'client-api.js'), 'utf8');
  for (const frag of ["/bili-scheduler", "/douyin-behavior", "onBiliScheduler", "onDouyinBehavior", "run-once"]) {
    if (text.indexOf(frag) < 0) throw new Error(`client-api.js 缺少 ${frag}`);
  }
});

await check('client.js 已注册两张卡（B站调度器 / 抖音行为）', async () => {
  const text = fs.readFileSync(path.join(LIB, 'client.js'), 'utf8');
  for (const frag of ["BiliSchedulerCard", "DouyinBehaviorCard", "bili-scheduler", "douyin-behavior", "先在 SurfCore 设置里关掉"]) {
    if (text.indexOf(frag) < 0) throw new Error(`client.js 缺少 ${frag}`);
  }
});

await check('host.js 按开关启动两个运行时', async () => {
  const text = fs.readFileSync(path.join(LIB, 'host.js'), 'utf8');
  for (const frag of ["getBiliScheduler", "getDouyinBehavior", "B站 行为调度器已挂载", "抖音行为已挂载"]) {
    if (text.indexOf(frag) < 0) throw new Error(`host.js 缺少 ${frag}`);
  }
});

/* ── 第 2 组：四时段判定（纯函数） ─────────────────────────────────────── */
console.log('组 2：四时段到点判定');

const { slotDue } = await mod('bili/memory.js');

await check('未到点：false', async () => {
  const at = new Date('2026-12-03T07:59:00').getTime();
  assert.equal(slotDue(at, '08:00', 15), false);
});
await check('到点（槽点整）：true', async () => {
  const at = new Date('2026-12-03T08:00:00').getTime();
  assert.equal(slotDue(at, '08:00', 15), true);
});
await check('到点（grace 窗口内）：true', async () => {
  const at = new Date('2026-12-03T08:14:00').getTime();
  assert.equal(slotDue(at, '08:00', 15), true);
});
await check('过点不补（grace 窗口刚过）：false', async () => {
  const at = new Date('2026-12-03T08:15:01').getTime();
  assert.equal(slotDue(at, '08:00', 15), false);
});
await check('过点很久（09:00 才启动）：false', async () => {
  const at = new Date('2026-12-03T09:00:00').getTime();
  assert.equal(slotDue(at, '08:00', 15), false);
});

/* ── 第 3 组：memory 三本账 ────────────────────────────────────────────── */
console.log('组 3：记忆账本（去重 / 当日已发 / 小时配额 / 私信间隔）');

const { createBiliMemory, localDateKey } = await mod('bili/memory.js');
const memory = createBiliMemory({ stateDir, log: () => {} });
const nowMs = Date.now();

await check('去重：seenRecently 标记前 false、标记后 true', async () => {
  assert.equal(memory.seenRecently('BV1xx411c7mD'), false);
  memory.markSeen('BV1xx411c7mD', { title: '测试' });
  assert.equal(memory.seenRecently('BV1xx411c7mD'), true);
});
await check('当日已发：markSent 后 sentToday true，其它类 false', async () => {
  assert.equal(memory.sentToday('best', nowMs), false);
  memory.markSent('best', { dynId: 'dyn1' }, nowMs);
  assert.equal(memory.sentToday('best', nowMs), true);
  assert.equal(memory.sentToday('game', nowMs), false);
});
await check('评论小时配额：0 → 记 2 条后为 2（硬顶 2）', async () => {
  assert.equal(memory.commentsLastHour(nowMs), 0);
  memory.markComment(nowMs);
  memory.markComment(nowMs);
  assert.equal(memory.commentsLastHour(nowMs), 2);
});
await check('私信间隔守卫：刚回过（60 秒内）dmGapOk false', async () => {
  memory.markDm(nowMs);
  assert.equal(memory.dmGapOk(nowMs + 30000), false);
  assert.equal(memory.dmGapOk(nowMs + 61000), true);
});

/* ── 第 4 组：调度器行为 ───────────────────────────────────────────────── */
console.log('组 4：调度器（disabled 不触发 / runAwaken / 配额）');

const { createBiliScheduler, normalizeSchedulerConfig, parsePlan, DYNAMIC_KINDS } = await mod('bili/scheduler.js');

await check('配置归一：commentQuotaPerHour=5 收敛到硬顶 2', async () => {
  const cfg = normalizeSchedulerConfig({ enabled: true, commentQuotaPerHour: 5, dynamics: { best: '8:00' } });
  assert.equal(cfg.commentQuotaPerHour, 2);
  assert.equal(cfg.dynamics.best, '08:00');
  assert.equal(cfg.dynamics.gaming, '20:00');
});

function fakeApiFactory(calls) {
  return () => ({
    feedPopular: async () => {
      calls.feed = (calls.feed === undefined ? 0 : calls.feed) + 1;
      return { ok: true, items: [{ bvid: 'BV1xx411c7mD', title: '测试视频', up: '测试UP', desc: '' }] };
    },
    like: async () => { calls.like = (calls.like === undefined ? 0 : calls.like) + 1; return { ok: true }; },
    fav: async () => { calls.fav = (calls.fav === undefined ? 0 : calls.fav) + 1; return { ok: true }; },
    comment: async () => { calls.comment = (calls.comment === undefined ? 0 : calls.comment) + 1; return { ok: true }; },
    dynamicPost: async (text) => {
      calls.dynamic = (calls.dynamic === undefined ? 0 : calls.dynamic) + 1;
      calls.lastDynText = String(text);
      return { ok: true, dynId: `dyn${calls.dynamic}` };
    },
    dmSessions: async () => ({ ok: true, sessions: [] }),
    dmSend: async () => ({ ok: true }),
  });
}

await check('disabled 时 tick 直接跳过（aiRound 不被调用）', async () => {
  let aiCalls = 0;
  const sched = createBiliScheduler({
    apiFactory: fakeApiFactory({}),
    aiRound: async () => { aiCalls += 1; return ''; },
    memory: createBiliMemory({ stateDir: path.join(tmpRoot, 'state-disabled'), log: () => {} }),
    getConfig: () => ({ enabled: false }),
    log: () => {},
  });
  const r = await sched.tick();
  assert.equal(r.skipped, true);
  assert.equal(aiCalls, 0);
});

await check('当日已发的类被 dueKinds 跳过', async () => {
  const mem = createBiliMemory({ stateDir: path.join(tmpRoot, 'state-due'), log: () => {} });
  mem.markSent('best', {}, nowMs);
  const hhmm = new Date(nowMs).toTimeString().slice(0, 5);
  const dyn = { best: hhmm, game: hhmm, anime: hhmm, gaming: hhmm };
  const sched = createBiliScheduler({
    apiFactory: fakeApiFactory({}),
    aiRound: async () => '',
    memory: mem,
    getConfig: () => ({ enabled: true, dynamics: dyn, graceMinutes: 60 }),
    log: () => {},
    now: () => nowMs,
  });
  const due = sched.dueKinds(normalizeSchedulerConfig({ enabled: true, dynamics: dyn, graceMinutes: 60 }), nowMs);
  assert.deepEqual(due, ['game', 'anime', 'gaming']);
});

await check('runAwaken 端到端：AI 回 JSON → 点赞/收藏/评论/发动态/记账', async () => {
  const calls = {};
  const mem = createBiliMemory({ stateDir: path.join(tmpRoot, 'state-awaken'), log: () => {} });
  const sched = createBiliScheduler({
    apiFactory: fakeApiFactory(calls),
    aiRound: async () => JSON.stringify({ pick: { bvid: 'BV1xx411c7mD', comment: '真有意思' }, dynamic: '今天的动态文案' }),
    memory: mem,
    getConfig: () => ({ enabled: true, commentQuotaPerHour: 2 }),
    log: () => {},
    now: () => nowMs,
  });
  const r = await sched.runAwaken('best', normalizeSchedulerConfig({ enabled: true, commentQuotaPerHour: 2 }));
  assert.equal(r.ok, true);
  assert.equal(calls.like, 1);
  assert.equal(calls.fav, 1);
  assert.equal(calls.comment, 1);
  assert.equal(calls.dynamic, 1);
  assert.equal(mem.sentToday('best', nowMs), true);
  assert.equal(mem.commentsLastHour(nowMs), 1);
});

await check('评论配额满（已 2 条/小时）：配额闸拦住，不再发第 3 条', async () => {
  const calls = {};
  const mem = createBiliMemory({ stateDir: path.join(tmpRoot, 'state-quota'), log: () => {} });
  mem.markComment(nowMs);
  mem.markComment(nowMs);
  const sched = createBiliScheduler({
    apiFactory: fakeApiFactory(calls),
    aiRound: async () => JSON.stringify({ pick: { bvid: 'BV1xx411c7mD', comment: '还想评论' }, dynamic: '动态照发' }),
    memory: mem,
    getConfig: () => ({ enabled: true, commentQuotaPerHour: 2 }),
    log: () => {},
    now: () => nowMs,
  });
  const r = await sched.runAwaken('game', normalizeSchedulerConfig({ enabled: true }));
  assert.equal(r.ok, true);
  assert.equal(calls.comment === undefined ? 0 : calls.comment, 0);
  assert.equal(calls.dynamic, 1);
});

await check('动态每类每日 ≤1：markSent 后下一 tick 只发其余到点类（不再发 anime）', async () => {
  const calls = {};
  const mem = createBiliMemory({ stateDir: path.join(tmpRoot, 'state-once'), log: () => {} });
  mem.markSent('anime', {}, nowMs);
  const hhmm = new Date(nowMs).toTimeString().slice(0, 5);
  const cfg = normalizeSchedulerConfig({ enabled: true, dynamics: { best: hhmm, game: hhmm, anime: hhmm, gaming: hhmm }, graceMinutes: 60 });
  const sched = createBiliScheduler({
    apiFactory: fakeApiFactory(calls),
    aiRound: async () => JSON.stringify({ pick: { bvid: '' }, dynamic: '新时段文案' }),
    memory: mem,
    getConfig: () => cfg,
    log: () => {},
    now: () => nowMs,
  });
  await sched.tick();
  assert.equal(calls.dynamic, 1);
  assert.equal(mem.sentToday('anime', nowMs), true);
  assert.equal(mem.sentToday('best', nowMs), true);
});

await check('空选兜底：bvid 与 dynamic 均空 → 兜底动态确实发出且记账', async () => {
  const calls = {};
  const mem = createBiliMemory({ stateDir: path.join(tmpRoot, 'state-empty'), log: () => {} });
  const sched = createBiliScheduler({
    apiFactory: fakeApiFactory(calls),
    aiRound: async () => JSON.stringify({ pick: { bvid: '', comment: '' }, dynamic: '' }),
    memory: mem,
    getConfig: () => ({ enabled: true }),
    log: () => {},
    now: () => nowMs,
  });
  const r = await sched.runAwaken('anime', normalizeSchedulerConfig({ enabled: true }));
  assert.equal(r.ok, true);
  assert.equal(calls.dynamic, 1);
  assert.equal(calls.lastDynText.length > 0, true);
  assert.equal(mem.sentToday('anime', nowMs), true);
});

await check('空选退避：连续 3 次空选后第 4 轮放弃，不再调用 AI', async () => {
  const calls = {};
  const mem = createBiliMemory({ stateDir: path.join(tmpRoot, 'state-giveup'), log: () => {} });
  let aiCalls = 0;
  const logs = [];
  const sched = createBiliScheduler({
    apiFactory: fakeApiFactory(calls),
    aiRound: async () => { aiCalls += 1; return JSON.stringify({ pick: { bvid: '', comment: '' }, dynamic: '' }); },
    memory: mem,
    getConfig: () => ({ enabled: true }),
    log: (msg) => { logs.push(msg); },
    now: () => nowMs,
  });
  const cfg = normalizeSchedulerConfig({ enabled: true });
  for (let i = 0; i < 3; i += 1) await sched.runAwaken('game', cfg);
  assert.equal(aiCalls, 3);
  const r = await sched.runAwaken('game', cfg);
  assert.equal(aiCalls, 3);
  assert.equal(r.why, 'empty-pick-give-up');
  assert.equal(logs.some((m) => m.includes('主动空选')), true);
});

await check('解析失败与主动空选日志可区分', async () => {
  const lines = [];
  const mem = createBiliMemory({ stateDir: path.join(tmpRoot, 'state-logdist'), log: () => {} });
  const sched = createBiliScheduler({
    apiFactory: fakeApiFactory({}),
    aiRound: async () => '这不是 JSON',
    memory: mem,
    getConfig: () => ({ enabled: true }),
    log: (msg) => { lines.push(msg); },
    now: () => nowMs,
  });
  await sched.runAwaken('gaming', normalizeSchedulerConfig({ enabled: true }));
  assert.equal(lines.some((m) => m.includes('没有可解析的 JSON')), true);
  assert.equal(lines.some((m) => m.includes('主动空选')), false);
});

await check('parsePlan：从带解释的回复里抠 JSON；纯文本回 null', async () => {
  const plan = parsePlan('好的，我来选：{"pick":{"bvid":"BV1xx411c7mD"},"dynamic":"文案"} 以上。');
  assert.equal(plan.pick.bvid, 'BV1xx411c7mD');
  assert.equal(parsePlan('我没有 JSON'), null);
});

await check('私信回复间隔守卫：60 秒内 gap-guard 拦截（不发）', async () => {
  const calls = {};
  const mem = createBiliMemory({ stateDir: path.join(tmpRoot, 'state-dm'), log: () => {} });
  mem.markDm(nowMs);
  const api = fakeApiFactory(calls)();
  // talkerId 用 >=1000 的真人段：mid<1000 现在会被官方号护栏先拦走（那是组 4.5 的职责）
  api.dmSessions = async () => ({ ok: true, sessions: [{ talkerId: '123000', name: '路人', unread: 1, lastFromMe: false, lastTs: 0, lastText: '你好' }] });
  const sched = createBiliScheduler({
    apiFactory: () => api,
    aiRound: async () => '回复内容',
    memory: mem,
    getConfig: () => ({ enabled: true }),
    log: () => {},
    now: () => nowMs,
  });
  const r = await sched.pollDm(normalizeSchedulerConfig({ enabled: true }));
  assert.equal(r.ok, false);
  assert.equal(r.why, 'gap-guard');
  assert.equal(calls.dmSend === undefined ? 0 : calls.dmSend, 0);
});

/* ── 第 4.5 组：官方/系统号私信护栏（2026-12-06 社区中心反复触发修复） ──── */
console.log('组 4.5：官方/系统号私信护栏（社区中心等不进回复链路）');

function dmPollHarness(sessions, logFn) {
  const calls = { dmSend: 0, aiPrompts: [] };
  const mem = createBiliMemory({ stateDir: path.join(tmpRoot, 'state-dm-official-' + (dmHarnessSeq += 1)), log: () => {} });
  const api = fakeApiFactory(calls)();
  api.dmSessions = async () => ({ ok: true, sessions });
  api.dmSend = async (toMid) => { calls.dmSend += 1; calls.lastDmTo = String(toMid); return { ok: true }; };
  const sched = createBiliScheduler({
    apiFactory: () => api,
    aiRound: async (prompt) => { calls.aiPrompts.push(prompt); return '自然回一句'; },
    memory: mem,
    getConfig: () => ({ enabled: true }),
    log: logFn,
    now: () => nowMs,
  });
  return { sched, calls };
}

let dmHarnessSeq = 0;

await check('社区中心（mid=42 <1000）：跳过，不进提示词、不发 dmSend，记一行日志', async () => {
  const logs = [];
  const h = dmPollHarness([{ talkerId: '42', name: '社区中心', unread: 1, lastFromMe: false, lastTs: 0, lastText: '你的账号在新设备登录成功' }], (m) => logs.push(m));
  const r = await h.sched.pollDm(normalizeSchedulerConfig({ enabled: true }));
  assert.equal(r.ok, true);
  assert.equal(r.why, 'no-unread');
  assert.equal(h.calls.aiPrompts.length, 0);
  assert.equal(h.calls.dmSend === undefined ? 0 : h.calls.dmSend, 0);
  const skipLogs = logs.filter((m) => m.indexOf('跳过官方/系统号私信') >= 0);
  assert.equal(skipLogs.length, 1);
  assert.equal(skipLogs[0].indexOf('社区中心') >= 0, true);
  assert.equal(skipLogs[0].indexOf('mid=42') >= 0, true);
});

await check('官方号名字在名单内（mid 很大也拦）：跳过', async () => {
  const logs = [];
  const h = dmPollHarness([{ talkerId: '88888888', name: '社区中心', unread: 1, lastFromMe: false, lastTs: 0, lastText: '安全提醒' }], (m) => logs.push(m));
  const r = await h.sched.pollDm(normalizeSchedulerConfig({ enabled: true }));
  assert.equal(r.why, 'no-unread');
  assert.equal(h.calls.aiPrompts.length, 0);
  assert.equal(skipLogCount(logs), 1);
});

function skipLogCount(logs) {
  return logs.filter((m) => m.indexOf('跳过官方/系统号私信') >= 0).length;
}

await check('同一官方号多次出现（两个 tick）：只记一次日志', async () => {
  const logs = [];
  const h = dmPollHarness([{ talkerId: '42', name: '社区中心', unread: 1, lastFromMe: false, lastTs: 0, lastText: '安全提醒' }], (m) => logs.push(m));
  await h.sched.pollDm(normalizeSchedulerConfig({ enabled: true }));
  await h.sched.pollDm(normalizeSchedulerConfig({ enabled: true }));
  assert.equal(skipLogCount(logs), 1);
  assert.equal(h.calls.aiPrompts.length, 0);
  assert.equal(h.calls.dmSend === undefined ? 0 : h.calls.dmSend, 0);
});

await check('真人私信（mid >= 1000、非系统名）照常回复（回归）', async () => {
  const logs = [];
  const h = dmPollHarness([{ talkerId: '12345678', name: '朋友', unread: 1, lastFromMe: false, lastTs: 0, lastText: '在吗' }], (m) => logs.push(m));
  const r = await h.sched.pollDm(normalizeSchedulerConfig({ enabled: true }));
  assert.equal(r.ok, true);
  assert.equal(r.talkerId, '12345678');
  assert.equal(h.calls.aiPrompts.length, 1);
  assert.equal(h.calls.aiPrompts[0].indexOf('【B站私信·回复】') >= 0, true);
  assert.equal(h.calls.aiPrompts[0].indexOf('社区中心') >= 0, false);
  assert.equal(h.calls.dmSend === undefined ? 0 : h.calls.dmSend, 1);
  assert.equal(skipLogCount(logs), 0);
});

await check('官方号 + 真人同会话列表：跳过官方、只回真人', async () => {
  const logs = [];
  const h = dmPollHarness([
    { talkerId: '42', name: '社区中心', unread: 1, lastFromMe: false, lastTs: 0, lastText: '安全提醒' },
    { talkerId: '7654321', name: '真人', unread: 1, lastFromMe: false, lastTs: 0, lastText: '你好呀' },
  ], (m) => logs.push(m));
  const r = await h.sched.pollDm(normalizeSchedulerConfig({ enabled: true }));
  assert.equal(r.ok, true);
  assert.equal(r.talkerId, '7654321');
  assert.equal(h.calls.aiPrompts.length, 1);
  assert.equal(h.calls.aiPrompts[0].indexOf('真人') >= 0, true);
  assert.equal(h.calls.dmSend === undefined ? 0 : h.calls.dmSend, 1);
  assert.equal(skipLogCount(logs), 1);
});

/* ── 第 5 组：api 凭据掩码 ─────────────────────────────────────────────── */
console.log('组 5：凭据掩码');

const { credView } = await mod('bili/api.js');

await check('credView 只回掩码信息，不含 sessdata/bili_jct 任何明文', async () => {
  const credFile = path.join(tmpRoot, 'credentials.json');
  const fake = { sessdata: 'AbCdEfGh1234567890IjKlMnOp', bili_jct: 'secretjct123456', buvid3: 'buvid-test-0001', mid: '114514', name: '测试号' };
  fs.writeFileSync(credFile, JSON.stringify(fake), 'utf8');
  const view = credView(credFile);
  const json = JSON.stringify(view);
  assert.equal(view.present, true);
  if (json.indexOf(fake.sessdata) >= 0) throw new Error('sessdata 明文泄漏进返回值');
  if (json.indexOf(fake.bili_jct) >= 0) throw new Error('bili_jct 明文泄漏进返回值');
  if (json.indexOf(fake.buvid3) >= 0) throw new Error('buvid3 明文泄漏进返回值');
});

await check('凭据缺失时 credView 返回 present=false（不抛）', async () => {
  const view = credView(path.join(tmpRoot, 'not-exist.json'));
  assert.equal(view.present, false);
});

/* ── 第 6 组：抖音行为 ─────────────────────────────────────────────────── */
console.log('组 6：抖音行为（插件探测强制 disabled / 跟随记忆）');

const { createDouyinBehavior, probeDouyinPlugin } = await mod('douyin-behavior.js');

await check('插件缺失：enabled=true 也强制 effectiveEnabled=false', async () => {
  const missing = path.join(tmpRoot, 'no-such-plugin');
  const behavior = createDouyinBehavior({
    aiRound: async () => '摘要',
    memoryWrite: async () => ({ ok: true }),
    getConfig: () => ({ enabled: true }),
    pluginPath: missing,
    log: () => {},
  });
  const st = behavior.status();
  assert.equal(st.enabled, true);
  assert.equal(st.available, false);
  assert.equal(st.effectiveEnabled, false);
  const r = await behavior.tick();
  assert.equal(r.skipped, true);
  assert.equal(r.reason, 'plugin-missing');
});

await check('插件存在（临时目录造 package.json）：effectiveEnabled=true，tick 写一条记忆', async () => {
  const fakePlugin = path.join(tmpRoot, 'fake-douyin-watch');
  fs.mkdirSync(fakePlugin, { recursive: true });
  fs.writeFileSync(path.join(fakePlugin, 'package.json'), JSON.stringify({ name: 'dsh-douyin-watch', version: '0.0.0-test' }), 'utf8');
  assert.equal(probeDouyinPlugin(fakePlugin).available, true);
  let wrote = null;
  let aiCalls = 0;
  const behavior = createDouyinBehavior({
    aiRound: async () => { aiCalls += 1; return '今天刷了些 AI 短片，划走了几个带货号'; },
    memoryWrite: async (entry) => { wrote = entry; return { ok: true }; },
    getConfig: () => ({ enabled: true, intervalMinutes: 60 }),
    pluginPath: fakePlugin,
    log: () => {},
  });
  const st = behavior.status();
  assert.equal(st.effectiveEnabled, true);
  const r = await behavior.tick();
  assert.equal(r.ok, true);
  assert.equal(aiCalls, 1);
  assert.equal(wrote.text.indexOf('AI 短片') >= 0, true);
});

await check('开关关闭：tick 直接跳过（不调 AI）', async () => {
  const fakePlugin = path.join(tmpRoot, 'fake-douyin-watch');
  let aiCalls = 0;
  const behavior = createDouyinBehavior({
    aiRound: async () => { aiCalls += 1; return 'x'; },
    memoryWrite: async () => ({ ok: true }),
    getConfig: () => ({ enabled: false }),
    pluginPath: fakePlugin,
    log: () => {},
  });
  const r = await behavior.tick();
  assert.equal(r.skipped, true);
  assert.equal(aiCalls, 0);
});

/* ── 汇总 ─────────────────────────────────────────────────────────────── */
console.log('');
if (failures.length > 0) {
  console.log(`FAIL：${failures.length} 项失败 / ${passed} 项通过`);
  process.exit(1);
}
console.log(`ALL PASS：${passed}/${passed} 项`);
try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* 临时目录清理失败不影响结论 */ }
process.exit(0);

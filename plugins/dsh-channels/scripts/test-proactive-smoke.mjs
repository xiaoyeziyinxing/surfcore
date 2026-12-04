/**
 * 主动开口（自动聊天）冒烟 —— 纯内存 / 注入依赖，不碰真实凭据、不碰网络、不碰 DSH。
 *
 * 覆盖（对应需求 9 条）：
 *   1. 未启用 → 不触发
 *   2. 未到 idleHours → 不触发
 *   3. 到了 idleHours 但 cooldown 内 → 不触发
 *   4. 安静时段内 → 不触发（含跨午夜 23:30–08:30）
 *   5. 达到 maxPerDay → 不触发
 *   6. 全部满足 → 触发一次，调用发送，更新 lastProactiveAt 与计数
 *   7. 跨天计数重置
 *   8. 回复为空 → 不发送、不增计数
 *   9. stop() 后 tick 不再触发（用定时器替身验证：清掉后不再调用 runProactiveTick）
 *
 * 另外钉住：配置缺失/非法兜底、key 解析、内部 prompt 标注、静态接线断言。
 *
 * 用法：node scripts/test-proactive-smoke.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
const RESULTS = [];
let failures = 0;

function check(name, ok, detail) {
  RESULTS.push({ name, ok: ok === true, detail: detail ? String(detail) : '' });
  process.stdout.write(`${ok === true ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}\n`);
  if (ok !== true) failures += 1;
}

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

function stripComments(code) {
  let out = code.replace(/\/\*[\s\S]*?\*\//g, '');
  out = out.split('\n').map((line) => {
    const idx = line.indexOf('//');
    if (idx < 0) return line;
    return line.slice(0, idx);
  }).join('\n');
  return out;
}

function findLogicalOps(code) {
  const hits = [];
  const lines = code.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.includes('&&')) hits.push(`&& @第 ${i + 1} 行`);
    if (line.includes('||')) hits.push(`|| @第 ${i + 1} 行`);
    if (line.includes('??')) hits.push(`?? @第 ${i + 1} 行`);
  }
  return hits;
}

const modUrl = (rel) => pathToFileURL(path.join(PLUGIN_ROOT, rel)).href;
const {
  proactiveDefaults,
  normalizeProactive,
  parseHHMM,
  inQuietHours,
  localDayKey,
  dayCountOf,
  lastActivityOf,
  decideProactive,
  buildProactivePrompt,
  splitConversationKey,
  createProactiveController,
  PROACTIVE_TICK_MS,
} = await import(modUrl('lib/qq-proactive.js'));

/* ── 固定时钟（全部用本地时间构造，避免时区漂移） ─────────────────────────── */

const HOUR = 3600e3;

/** 造一个本地时刻：2026-12-04 HH:MM:00。 */
function at(hour, minute) {
  return new Date(2026, 11, 4, hour, minute === undefined ? 0 : minute, 0, 0).getTime();
}

/** 造一个「前一天」的本地时刻。 */
function atPrevDay(hour, minute) {
  return new Date(2026, 11, 3, hour, minute === undefined ? 0 : minute, 0, 0).getTime();
}

/* ── 1. 配置默认值 / 归一 ─────────────────────────────────────────────────── */

const d = proactiveDefaults();
check('默认：enabled 为 false（默认关）', d.enabled === false, `enabled=${d.enabled}`);
check('默认：idleHours = 4', d.idleHours === 4, `idleHours=${d.idleHours}`);
check('默认：cooldownHours = 6', d.cooldownHours === 6, `cooldownHours=${d.cooldownHours}`);
check('默认：quietStart = 23:30 / quietEnd = 08:30', d.quietStart === '23:30' && d.quietEnd === '08:30', `${d.quietStart}–${d.quietEnd}`);
check('默认：maxPerDay = 3', d.maxPerDay === 3, `maxPerDay=${d.maxPerDay}`);

const nMissing = normalizeProactive(undefined);
check('归一：undefined → 全默认（读不到不崩）', nMissing.enabled === false && nMissing.idleHours === 4, JSON.stringify(nMissing));
const nNull = normalizeProactive(null);
check('归一：null → 全默认', nNull.idleHours === 4, JSON.stringify(nNull));
const nBad = normalizeProactive({ enabled: 'yes', idleHours: -3, cooldownHours: 'abc', quietStart: '25:99', quietEnd: 'x', maxPerDay: -1 });
check('归一：非法字段全部回落默认', nBad.enabled === false && nBad.idleHours === 4 && nBad.cooldownHours === 6 && nBad.quietStart === '23:30' && nBad.maxPerDay === 3, JSON.stringify(nBad));
const nOk = normalizeProactive({ enabled: true, idleHours: 2, cooldownHours: 1.5, quietStart: '8:00', quietEnd: '09:15', maxPerDay: 5 });
check('归一：合法字段原样保留', nOk.enabled === true && nOk.idleHours === 2 && nOk.cooldownHours === 1.5 && nOk.maxPerDay === 5, JSON.stringify(nOk));
check('归一：HH:MM 接受 8:00 这种写法', nOk.quietStart === '8:00', `quietStart=${nOk.quietStart}`);
const nZero = normalizeProactive({ maxPerDay: 0 });
check('归一：maxPerDay=0 保留（表示不限）', nZero.maxPerDay === 0, `maxPerDay=${nZero.maxPerDay}`);

/* ── 2. HH:MM 解析 ────────────────────────────────────────────────────────── */

check('HH:MM：23:30 → 1410', parseHHMM('23:30') === 1410, `got=${parseHHMM('23:30')}`);
check('HH:MM：08:30 → 510', parseHHMM('08:30') === 510, `got=${parseHHMM('08:30')}`);
check('HH:MM：8:30 也接受 → 510', parseHHMM('8:30') === 510, `got=${parseHHMM('8:30')}`);
check('HH:MM：00:00 → 0', parseHHMM('00:00') === 0, `got=${parseHHMM('00:00')}`);
check('HH:MM：24:00 非法 → -1', parseHHMM('24:00') === -1, `got=${parseHHMM('24:00')}`);
check('HH:MM：23:60 非法 → -1', parseHHMM('23:60') === -1, `got=${parseHHMM('23:60')}`);
check('HH:MM：空串非法 → -1', parseHHMM('') === -1, `got=${parseHHMM('')}`);

/* ── 3. 安静时段（含跨午夜）───────────────────────────────────────────────── */

check('安静：23:45 在 23:30–08:30 内（跨午夜晚段）', inQuietHours(at(23, 45), '23:30', '08:30') === true, '23:45');
check('安静：00:10 在 23:30–08:30 内（跨午夜早段）', inQuietHours(at(0, 10), '23:30', '08:30') === true, '00:10');
check('安静：08:29 仍在安静时段内', inQuietHours(at(8, 29), '23:30', '08:30') === true, '08:29');
check('安静：08:30 刚好结束（不在内）', inQuietHours(at(8, 30), '23:30', '08:30') === false, '08:30');
check('安静：23:29 还没开始（不在内）', inQuietHours(at(23, 29), '23:30', '08:30') === false, '23:29');
check('安静：12:00 白天不在内', inQuietHours(at(12, 0), '23:30', '08:30') === false, '12:00');
check('安静：同段时间（13:00–13:00）= 不设静音', inQuietHours(at(13, 0), '13:00', '13:00') === false, 'start===end');
check('安静：非跨午夜（13:00–14:00）13:30 在内', inQuietHours(at(13, 30), '13:00', '14:00') === true, '13:30');
check('安静：非跨午夜（13:00–14:00）14:30 不在内', inQuietHours(at(14, 30), '13:00', '14:00') === false, '14:30');
check('安静：非法 start → 不静音（宁可发也不静默）', inQuietHours(at(12, 0), 'bad', '08:30') === false, 'bad start');

/* ── 4. 每日计数 / 跨天重置 ───────────────────────────────────────────────── */

const today = localDayKey(at(10, 0));
const yesterday = localDayKey(atPrevDay(10, 0));
check('日期键：同一天两次构造相等', localDayKey(at(0, 1)) === localDayKey(at(23, 59)), `${localDayKey(at(0, 1))}`);
check('日期键：昨天 ≠ 今天', yesterday !== today, `${yesterday} vs ${today}`);

const cntToday = dayCountOf({ proactiveDay: today, proactiveCount: 2 }, at(10, 0));
check('计数：当天记了 2 次 → 2', cntToday === 2, `got=${cntToday}`);
const cntStale = dayCountOf({ proactiveDay: yesterday, proactiveCount: 5 }, at(10, 0));
check('计数：跨天重置 → 0（昨天 5 次不算今天）', cntStale === 0, `got=${cntStale}`);
const cntEmpty = dayCountOf({}, at(10, 0));
check('计数：没有字段 → 0', cntEmpty === 0, `got=${cntEmpty}`);

/* ── 5. lastActivity 取三者最大 ───────────────────────────────────────────── */

const lastMix = lastActivityOf({ lastIncomingAt: 100, lastReplyAt: 300, lastProactiveAt: 200 });
check('last：取 lastIncoming/lastReply/lastProactive 的最大值', lastMix === 300, `got=${lastMix}`);
const lastPro = lastActivityOf({ lastIncomingAt: 100, lastReplyAt: 200, lastProactiveAt: 900 });
check('last：主动开口时间更晚时取它', lastPro === 900, `got=${lastPro}`);
const lastNone = lastActivityOf({});
check('last：全空 → 0', lastNone === 0, `got=${lastNone}`);

/* ── 6. decideProactive 九条条件 ──────────────────────────────────────────── */

const now = at(12, 0);
const baseCfg = { enabled: true, idleHours: 4, cooldownHours: 6, quietStart: '23:30', quietEnd: '08:30', maxPerDay: 3 };

/** 造一个「5 小时前聊过、没主动开口过、今天 0 次」的会话。 */
function conv5h(extra) {
  const base = { lastIncomingAt: now - 5 * HOUR, lastReplyAt: now - 5 * HOUR };
  if (extra === undefined) return base;
  return { ...base, ...extra };
}

// 1. 未启用
const v1 = decideProactive({ key: 'private:1', conv: conv5h(), config: { ...baseCfg, enabled: false }, now });
check('条件1：未启用 → 不触发', v1.trigger === false && v1.reason === 'disabled', `reason=${v1.reason}`);

// 2. 未到 idleHours
const v2 = decideProactive({ key: 'private:1', conv: conv5h({ lastIncomingAt: now - 2 * HOUR, lastReplyAt: now - 2 * HOUR }), config: baseCfg, now });
check('条件2：只静了 2 小时（<4）→ 不触发', v2.trigger === false && v2.reason === 'not-idle', `reason=${v2.reason}`);

// 3. 到了 idleHours 但冷却内
// 注意：last 取三者最大值，所以「刚主动开过口」本身也会让 idleMs 变小。
// 要让 cooldown 独立生效，必须 cooldownHours > idleHours（这里 idle=1h / cooldown=6h）。
const cooldownCfg = { ...baseCfg, idleHours: 1, cooldownHours: 6 };
const v3 = decideProactive({ key: 'private:1', conv: conv5h({ lastProactiveAt: now - 2 * HOUR }), config: cooldownCfg, now });
check('条件3：2 小时前刚开过口（空闲 1h 已满足，冷却 6h 未到）→ 不触发', v3.trigger === false && v3.reason === 'cooldown', `reason=${v3.reason}`);
// 冷却用「失败尝试」也算（避免空跑每 5 分钟重试）
const v3b = decideProactive({ key: 'private:1', conv: conv5h({ lastProactiveAttemptAt: now - 1 * HOUR }), config: cooldownCfg, now });
check('条件3b：上次尝试（含失败）1 小时前 → 仍在冷却内不触发', v3b.trigger === false && v3b.reason === 'cooldown', `reason=${v3b.reason}`);
// 冷却过了就能触发
const v3c = decideProactive({ key: 'private:1', conv: conv5h({ lastProactiveAt: now - 7 * HOUR }), config: cooldownCfg, now });
check('条件3c：7 小时前开过口（冷却 6h 已过）→ 可触发', v3c.trigger === true, `reason=${v3c.reason}`);

// 4. 安静时段内（跨午夜）
const quietCfg = { ...baseCfg, quietStart: '23:30', quietEnd: '08:30' };
const v4a = decideProactive({ key: 'private:1', conv: { lastIncomingAt: at(16, 0), lastReplyAt: at(16, 0) }, config: quietCfg, now: at(23, 45) });
check('条件4a：23:45 在安静时段 → 不触发', v4a.trigger === false && v4a.reason === 'quiet-hours', `reason=${v4a.reason}`);
const v4b = decideProactive({ key: 'private:1', conv: { lastIncomingAt: atPrevDay(16, 0), lastReplyAt: atPrevDay(16, 0) }, config: quietCfg, now: at(2, 0) });
check('条件4b：凌晨 02:00（跨午夜早段）→ 不触发', v4b.trigger === false && v4b.reason === 'quiet-hours', `reason=${v4b.reason}`);
const v4c = decideProactive({ key: 'private:1', conv: { lastIncomingAt: at(0, 0), lastReplyAt: at(0, 0) }, config: quietCfg, now: at(8, 30) });
check('条件4c：08:30 安静时段刚结束 → 可触发', v4c.trigger === true, `reason=${v4c.reason}`);

// 5. 达到 maxPerDay
const v5 = decideProactive({ key: 'private:1', conv: conv5h({ proactiveDay: today, proactiveCount: 3 }), config: baseCfg, now });
check('条件5：今天已开口 3 次（上限 3）→ 不触发', v5.trigger === false && v5.reason === 'daily-cap', `reason=${v5.reason}`);
const v5b = decideProactive({ key: 'private:1', conv: conv5h({ proactiveDay: today, proactiveCount: 2 }), config: baseCfg, now });
check('条件5b：今天 2 次（未到 3）→ 可触发', v5b.trigger === true, `reason=${v5b.reason}`);

// 6. 全部满足
const v6 = decideProactive({ key: 'private:1', conv: conv5h(), config: baseCfg, now });
check('条件6：全部满足 → 触发', v6.trigger === true && v6.reason === 'due', `reason=${v6.reason}`);

// 进行中 / 无历史
const vBusy = decideProactive({ key: 'private:1', conv: conv5h(), config: baseCfg, now, inFlight: true });
check('条件：会话有进行中轮次 → 不触发（force 也不插队）', vBusy.trigger === false && vBusy.reason === 'in-flight', `reason=${vBusy.reason}`);
const vBusyForce = decideProactive({ key: 'private:1', conv: conv5h(), config: baseCfg, now, inFlight: true, force: true });
check('条件：force 也不能插队进行中的会话', vBusyForce.trigger === false && vBusyForce.reason === 'in-flight', `reason=${vBusyForce.reason}`);
const vNoHist = decideProactive({ key: 'private:1', conv: {}, config: baseCfg, now });
check('条件：没有任何历史 → 不触发（不给陌生会话发第一条）', vNoHist.trigger === false && vNoHist.reason === 'no-history', `reason=${vNoHist.reason}`);
const vForce = decideProactive({ key: 'private:1', conv: {}, config: { ...baseCfg, enabled: false }, now, force: true });
check('条件：force 忽略 enabled / 时间 / 冷却 / 静音 / 上限', vForce.trigger === true && vForce.reason === 'forced', `reason=${vForce.reason}`);

/* ── 7. 内部 prompt 标注（不是主人发言）───────────────────────────────────── */

const p1 = buildProactivePrompt({ idleHours: 6, memoryContext: '' });
check('prompt：写明「这是你自己想主动找他，不是他发的消息」', p1.includes('不是他发的消息'), '含关键标注');
check('prompt：写明「系统提示」', p1.includes('系统提示'), '含系统提示');
check('prompt：带上沉默小时数', p1.includes('6 小时'), '含 6 小时');
check('prompt：没有记忆时不留「参考记忆：」空段', p1.indexOf('参考记忆') < 0, '无空记忆段');
const p2 = buildProactivePrompt({ idleHours: 12, memoryContext: '相关记忆：他昨天在背单词' });
check('prompt：有记忆时带「参考记忆：」', p2.includes('参考记忆：') && p2.includes('背单词'), '含记忆召回');
check('prompt：要求别提提示本身', p2.includes('别提这条提示本身'), '含约束');

/* ── 8. key 解析 ─────────────────────────────────────────────────────────── */

const k1 = splitConversationKey('private:1427162657');
check('key：private 解析', k1.kind === 'private' && k1.targetId === '1427162657', JSON.stringify(k1));
const k2 = splitConversationKey('group:20002');
check('key：group 解析', k2.kind === 'group' && k2.targetId === '20002', JSON.stringify(k2));
const k3 = splitConversationKey('weird:1');
check('key：未知类型 → 空 kind', k3.kind === '', JSON.stringify(k3));
const k4 = splitConversationKey('private:');
check('key：目标为空 → 空 kind', k4.kind === '', JSON.stringify(k4));
const k5 = splitConversationKey('');
check('key：空串 → 空 kind', k5.kind === '', JSON.stringify(k5));

/* ── 9. 控制器：全部满足 → 触发一次、发送、更新计数 ───────────────────────── */

/** 造一个内存态存储 + 注入依赖的控制器。 */
function makeHarness(opts) {
  const o = opts === undefined ? {} : opts;
  const store = { config: o.config, conversations: o.conversations };
  const sent = [];
  const generated = [];
  const logs = [];
  const patches = [];
  const inFlightKeys = new Set(o.inFlight === undefined ? [] : o.inFlight);
  const controller = createProactiveController({
    readConfig: () => store.config,
    readConversations: () => store.conversations,
    remember: (key, patch) => {
      patches.push({ key, patch });
      const cur = store.conversations[key] === undefined ? {} : store.conversations[key];
      store.conversations[key] = { ...cur, ...patch };
    },
    inFlight: (key) => inFlightKeys.has(key),
    generate: async (ctx) => {
      generated.push(ctx);
      if (typeof o.generate === 'function') return o.generate(ctx);
      return '哼，谁等你了…不过你倒是说句话啊。';
    },
    send: async (ctx) => {
      sent.push(ctx);
      if (typeof o.send === 'function') return o.send(ctx);
      return true;
    },
    log: (m) => logs.push(String(m)),
    nowFn: () => (Number.isFinite(Number(o.now)) ? Number(o.now) : now),
  });
  return { controller, store, sent, generated, logs, patches };
}

const convOk = { 'private:10001': { lastIncomingAt: now - 5 * HOUR, lastReplyAt: now - 5 * HOUR, lastText: '在背单词' } };
const h6 = makeHarness({ config: baseCfg, conversations: convOk });
const r6 = await h6.controller.tick();
check('触发：全部满足 → 检查 1 个会话', r6.checked === 1, `checked=${r6.checked}`);
check('触发：sent = 1', r6.sent === 1, `sent=${r6.sent}`);
check('触发：真的调用了发送（1 次）', h6.sent.length === 1, `send calls=${h6.sent.length}`);
check('触发：发送目标是 private:10001', h6.sent.length === 1 && h6.sent[0].kind === 'private' && h6.sent[0].targetId === '10001', JSON.stringify(h6.sent[0] === undefined ? null : { kind: h6.sent[0].kind, targetId: h6.sent[0].targetId }));
check('触发：生成时拿到了最近话题（喂给记忆召回）', h6.generated.length === 1 && h6.generated[0].conv.lastText === '在背单词', 'lastText 已透传');
const stored = h6.store.conversations['private:10001'];
check('触发：lastProactiveAt 已写入', Number(stored.lastProactiveAt) === now, `lastProactiveAt=${stored.lastProactiveAt}`);
check('触发：proactiveDay = 今天', String(stored.proactiveDay) === today, `proactiveDay=${stored.proactiveDay}`);
check('触发：proactiveCount = 1', Number(stored.proactiveCount) === 1, `proactiveCount=${stored.proactiveCount}`);
check('触发：原有字段没被写丢（lastIncomingAt 保留）', Number(stored.lastIncomingAt) === now - 5 * HOUR, `lastIncomingAt=${stored.lastIncomingAt}`);
check('触发：报告里带内容预览（已截断）', r6.triggered.length === 1 && r6.triggered[0].preview !== '', r6.triggered.length === 1 ? r6.triggered[0].preview : '');
check('触发：预览不超过 80 字', r6.triggered.length === 1 && r6.triggered[0].preview.length <= 80, r6.triggered.length === 1 ? String(r6.triggered[0].preview.length) : '');

// 第二轮立刻再跑：冷却挡住（不会连发）
const r6b = await h6.controller.tick();
check('触发后立刻再跑一轮 → 冷却挡住（不再发）', r6b.sent === 0, `sent=${r6b.sent}`);

/* ── 10. 未启用时控制器也不动 ─────────────────────────────────────────────── */

const h1 = makeHarness({ config: { ...baseCfg, enabled: false }, conversations: convOk });
const r1 = await h1.controller.tick();
check('控制器：未启用 → 不触发、不发', r1.sent === 0 && h1.sent.length === 0, `sent=${r1.sent}`);
check('控制器：未启用时报告 skipped 原因是 disabled', r1.skipped.length === 1 && r1.skipped[0].reason === 'disabled', JSON.stringify(r1.skipped));

/* ── 11. 回复为空 → 不发送、不增计数 ─────────────────────────────────────── */

const convEmpty = { 'private:10001': { lastIncomingAt: now - 5 * HOUR, lastReplyAt: now - 5 * HOUR } };
const h8 = makeHarness({ config: baseCfg, conversations: convEmpty, generate: () => '' });
const r8 = await h8.controller.tick();
check('空回复：不发送', h8.sent.length === 0, `send calls=${h8.sent.length}`);
check('空回复：sent = 0', r8.sent === 0, `sent=${r8.sent}`);
check('空回复：报告原因 empty-reply', r8.triggered.length === 1 && r8.triggered[0].reason === 'empty-reply', JSON.stringify(r8.triggered));
const afterEmpty = h8.store.conversations['private:10001'];
check('空回复：不写 lastProactiveAt（不算开过口）', afterEmpty.lastProactiveAt === undefined, `lastProactiveAt=${afterEmpty.lastProactiveAt}`);
check('空回复：不增当日计数', afterEmpty.proactiveCount === undefined, `proactiveCount=${afterEmpty.proactiveCount}`);
check('空回复：记了一次尝试时间（避免每 5 分钟重试轰炸）', Number(afterEmpty.lastProactiveAttemptAt) === now, `lastProactiveAttemptAt=${afterEmpty.lastProactiveAttemptAt}`);

// 生成抛错也要静默降级
const h8b = makeHarness({ config: baseCfg, conversations: { 'private:10001': { lastIncomingAt: now - 5 * HOUR, lastReplyAt: now - 5 * HOUR } }, generate: () => { throw new Error('DSH 挂了'); } });
const r8b = await h8b.controller.tick();
check('生成抛错：不崩、不发送', r8b.sent === 0 && h8b.sent.length === 0, `sent=${r8b.sent}`);
check('生成抛错：日志里留一行（含原因，不含凭据）', h8b.logs.some((m) => m.includes('生成失败')), '日志有生成失败');

// 发送失败：不计当日额度
const h8c = makeHarness({ config: baseCfg, conversations: { 'private:10001': { lastIncomingAt: now - 5 * HOUR, lastReplyAt: now - 5 * HOUR } }, send: () => false });
const r8c = await h8c.controller.tick();
const afterSendFail = h8c.store.conversations['private:10001'];
check('发送失败：报告 send-failed', r8c.triggered.length === 1 && r8c.triggered[0].reason === 'send-failed', JSON.stringify(r8c.triggered));
check('发送失败：不增当日计数', afterSendFail.proactiveCount === undefined, `proactiveCount=${afterSendFail.proactiveCount}`);
check('发送失败：不写 lastProactiveAt', afterSendFail.lastProactiveAt === undefined, `lastProactiveAt=${afterSendFail.lastProactiveAt}`);

/* ── 12. 跨天计数重置（控制器层）─────────────────────────────────────────── */

// 昨天已经开口 3 次（到上限），今天应该能重新触发。
const convStale = { 'private:10001': { lastIncomingAt: now - 5 * HOUR, lastReplyAt: now - 5 * HOUR, proactiveDay: yesterday, proactiveCount: 3, lastProactiveAt: now - 7 * HOUR } };
const h7 = makeHarness({ config: baseCfg, conversations: convStale });
const r7 = await h7.controller.tick();
check('跨天：昨天用满 3 次，今天仍能触发', r7.sent === 1, `sent=${r7.sent}`);
const afterDay = h7.store.conversations['private:10001'];
check('跨天：计数从 1 重新开始（不是 4）', Number(afterDay.proactiveCount) === 1, `proactiveCount=${afterDay.proactiveCount}`);
check('跨天：proactiveDay 更新为今天', String(afterDay.proactiveDay) === today, `proactiveDay=${afterDay.proactiveDay}`);

/* ── 13. 每日上限（控制器层）─────────────────────────────────────────────── */

const convCap = { 'private:10001': { lastIncomingAt: now - 5 * HOUR, lastReplyAt: now - 5 * HOUR, proactiveDay: today, proactiveCount: 3, lastProactiveAt: now - 20 * HOUR } };
const h5 = makeHarness({ config: baseCfg, conversations: convCap });
const r5 = await h5.controller.tick();
check('上限：今天已 3 次 → 不发', r5.sent === 0 && h5.sent.length === 0, `sent=${r5.sent}`);
check('上限：报告 daily-cap', r5.skipped.length === 1 && r5.skipped[0].reason === 'daily-cap', JSON.stringify(r5.skipped));

/* ── 14. 多会话：只对到期的那个开口 ──────────────────────────────────────── */

const multi = {
  'private:10001': { lastIncomingAt: now - 5 * HOUR, lastReplyAt: now - 5 * HOUR },
  'private:10002': { lastIncomingAt: now - 1 * HOUR, lastReplyAt: now - 1 * HOUR },
  'group:20002': { lastIncomingAt: now - 9 * HOUR, lastReplyAt: now - 9 * HOUR },
};
const hMulti = makeHarness({ config: baseCfg, conversations: multi });
const rMulti = await hMulti.controller.tick();
check('多会话：只对到期的两个开口（10001 + group）', rMulti.sent === 2, `sent=${rMulti.sent}`);
const sentKeys = hMulti.sent.map((s) => `${s.kind}:${s.targetId}`).sort().join(',');
check('多会话：发给了正确的 key', sentKeys === 'group:20002,private:10001', sentKeys);
check('多会话：未到期的那个被标 not-idle', rMulti.skipped.some((s) => s.key === 'private:10002' && s.reason === 'not-idle'), JSON.stringify(rMulti.skipped));

/* ── 15. 进行中的会话不插队（控制器层）───────────────────────────────────── */

const hBusy = makeHarness({ config: baseCfg, conversations: { 'private:10001': { lastIncomingAt: now - 5 * HOUR, lastReplyAt: now - 5 * HOUR } }, inFlight: ['private:10001'] });
const rBusy = await hBusy.controller.tick();
check('进行中：不发、标 in-flight', rBusy.sent === 0 && rBusy.skipped.some((s) => s.reason === 'in-flight'), JSON.stringify(rBusy.skipped));

/* ── 16. 坏 key 跳过（不崩）─────────────────────────────────────────────── */

const hBadKey = makeHarness({ config: baseCfg, conversations: { 'garbage-key': { lastIncomingAt: now - 5 * HOUR, lastReplyAt: now - 5 * HOUR } } });
const rBadKey = await hBadKey.controller.tick();
check('坏 key：不崩，标 bad-key', rBadKey.sent === 0 && rBadKey.skipped.some((s) => s.reason === 'bad-key'), JSON.stringify(rBadKey.skipped));

/* ── 17. 读配置/读会话抛错也不崩 ─────────────────────────────────────────── */

const controllerBroken = createProactiveController({
  readConfig: () => { throw new Error('channels.json 坏了'); },
  readConversations: () => { throw new Error('channels.json 坏了'); },
  log: () => {},
});
const rBroken = await controllerBroken.tick();
check('坏配置：tick 不抛错，返回空报告', rBroken.ok === true && rBroken.sent === 0, JSON.stringify({ ok: rBroken.ok, sent: rBroken.sent }));
check('坏配置：回落到默认配置（enabled=false）', rBroken.enabled === false, `enabled=${rBroken.enabled}`);

/* ── 18. force（手动 trigger-now）───────────────────────────────────────── */

const hForce = makeHarness({ config: { ...baseCfg, enabled: false }, conversations: { 'private:10001': { lastIncomingAt: now - 1 * 60e3, lastReplyAt: now - 1 * 60e3, proactiveDay: today, proactiveCount: 99 } } });
const rForce = await hForce.controller.tick({ force: true });
check('force：忽略 enabled/时间/冷却/上限 → 发一次', rForce.sent === 1, `sent=${rForce.sent}`);
check('force：报告 forced:true', rForce.forced === true, `forced=${rForce.forced}`);

/* ── 19. status() 视图 ──────────────────────────────────────────────────── */

// 用新的 harness（上一个已经发过一轮，会因冷却而不发，容易误判）。
const hStatus = makeHarness({ config: baseCfg, conversations: { 'private:10001': { lastIncomingAt: now - 5 * HOUR, lastReplyAt: now - 5 * HOUR } } });
const rStatus = await hStatus.controller.tick();
const st = hStatus.controller.status();
check('status：带 config（含 idleHours）', st.ok === true && st.config.idleHours === 4, JSON.stringify(st.config));
check('status：带 lastRunAt / lastSent', rStatus.sent === 1 && st.lastRunAt === now && st.lastSent === 1, `sent=${rStatus.sent} lastRunAt=${st.lastRunAt} lastSent=${st.lastSent}`);

/* ── 20. 静态断言：接线齐全 + 无违规运算符 + 定时器可清 ───────────────────── */

const proactiveSrc = read(path.join(PLUGIN_ROOT, 'lib', 'qq-proactive.js'));
const proactiveOps = findLogicalOps(stripComments(proactiveSrc));
check('qq-proactive.js：无 && / || / ?? 残留（注释除外）', proactiveOps.length === 0, proactiveOps.slice(0, 5).join('；'));
check('qq-proactive.js：定时间隔 5 分钟', PROACTIVE_TICK_MS === 5 * 60 * 1000, `PROACTIVE_TICK_MS=${PROACTIVE_TICK_MS}`);

const bridgeSrc = read(path.join(PLUGIN_ROOT, 'lib', 'qq-bridge.js'));
const bridgeOps = findLogicalOps(stripComments(bridgeSrc));
check('qq-bridge.js：仍无 && / || / ?? 残留（注释除外）', bridgeOps.length === 0, bridgeOps.slice(0, 5).join('；'));
check('qq-bridge.js：引入了主动开口模块', bridgeSrc.includes("from './qq-proactive.js'"), '有 import');
check('qq-bridge.js：start() 挂 proactive 定时器', bridgeSrc.includes('proactiveTimerRef.timer = setInterval'), 'setInterval 已挂');
check('qq-bridge.js：stop() 清 proactive 定时器', bridgeSrc.includes('clearInterval(proactiveTimerRef.timer)'), 'clearInterval 已清');
check('qq-bridge.js：暴露 triggerProactiveNow', bridgeSrc.includes('triggerProactiveNow'), '手动触发入口');
check('qq-bridge.js：composePrompt 仍是纯原话（没被改）', bridgeSrc.includes('function composePrompt(key, text) {\n    return String(text === undefined ? \'\' : text);'), '纯原话行为未变');
check('qq-bridge.js：summarizeRecords 仍按 max seq 取最新', bridgeSrc.includes('seq > bestSeq'), 'max-seq 逻辑未变');

const apiSrc = read(path.join(PLUGIN_ROOT, 'lib', 'client-api.js'));
// client-api.js 本来就有 && / || / ??（历史代码），只断言「本次新增的行」里没有。
const apiBefore = read(path.join(PLUGIN_ROOT, 'lib', 'client-api.js.bak-proactive'));
function countOps(code) {
  const clean = stripComments(code);
  let n = 0;
  for (const op of ['&&', '||', '??']) {
    n += clean.split(op).length - 1;
  }
  return n;
}
check('client-api.js：新增代码没有引入 && / || / ??（与备份同比）', countOps(apiSrc) === countOps(apiBefore), `now=${countOps(apiSrc)} bak=${countOps(apiBefore)}`);
check('client-api.js：/qq-proactive 路由已注册', apiSrc.includes("if (pathname === '/qq-proactive')"), '总路由有 /qq-proactive');
check('client-api.js：支持 status / trigger-now', apiSrc.includes("action === 'status'") && apiSrc.includes("action === 'trigger-now'"), '两个动作');
check('client-api.js：GET /qq-bridge 回 proactive 配置', apiSrc.includes('proactive: readProactiveConfig()'), '设置页能读到配置');
check('client-api.js：POST /qq-bridge set 能写 proactive', apiSrc.includes('patch.proactive = normalizeProactive'), '保存链路');

const clientSrc = read(path.join(PLUGIN_ROOT, 'lib', 'client.js'));
check('client.js：ProactiveCard 组件存在', clientSrc.includes('function ProactiveCard()'), 'lib/client.js');
check('client.js：卡片已挂载到 QQ 页签', clientSrc.indexOf('h(ProactiveCard)') >= 0, '真的能点到');
check('client.js：卡片走本插件端点', clientSrc.includes('"/dsh-channels/api/qq-proactive"'), '端点正确');
check('client.js：有「主动开口」中文文案', clientSrc.includes('主动开口'), '中文文案');
check('client.js：沿用 cqw-* 类', clientSrc.includes('"cqw-card"') && clientSrc.includes('"cqw-input"'), 'cqw-* 类');

/* ── 收尾 ─────────────────────────────────────────────────────────────────── */

const total = RESULTS.length;
const passed = total - failures;
process.stdout.write(`\nproactive smoke: ${passed}/${total} pass, ${failures} fail\n`);
process.exit(failures === 0 ? 0 : 1);

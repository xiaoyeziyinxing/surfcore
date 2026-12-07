/**
 * 聊天中的记忆联想找话题 —— 冒烟（纯内存 / 注入依赖，不碰真实凭据、网络、DSH）。
 *
 * 覆盖（对应需求 8 条）：
 *   1. chatRecallEnabled=false → 不联想
 *   2. 概率 0 → 不联想；概率 1 → 必联想（注入确定性随机）
 *   3. 未达 chatRecallMinTurns → 不联想
 *   4. 召回为空 → 不联想、不调用 prompt（generate 不被调用）
 *   5. 回复为「-」/ 空 → 不发送、不计数
 *   6. 正常回复 → 发送一次、更新 lastChatRecallAt
 *   7. 联想过程中抛错 → 主回复不受影响（静态断言 dispatchTurn 用 try/catch + void 调用）
 *   8. 配置缺失/非法 → 用默认值不崩
 *
 * 第二版补（2026-12-04，次数硬上限）：
 *   9. 达到 chatRecallMaxPerDay → 概率 1 也不触发（reason=max-per-day）
 *   10. 达到 chatRecallMaxPerSession → 不触发（reason=max-per-session）
 *   11. 距主人消息超过 30 分钟 → 段计数重置可再触发；跨天 → 日计数重置
 *   12. 配置缺失 → 默认 2 / 5 生效；0 表示不限（不因上限拦截）
 *
 * 另外钉住：内部 prompt 的「不是主人发言」标注、composePrompt 仍是纯原话、
 * 联想不写进 composePrompt、qq-bridge 静态接线断言。
 *
 * 用法：node scripts/test-chat-recall-smoke.mjs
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
  decideChatRecall,
  shouldSendChatRecall,
  buildChatRecallPrompt,
  createChatRecallController,
  CHAT_RECALL_SKIP,
  CHAT_RECALL_SESSION_GAP_MS,
  chatRecallDayCountOf,
  chatRecallSessionCountOf,
  localDayKey,
} = await import(modUrl('lib/qq-proactive.js'));

/* ── 固定时钟 ─────────────────────────────────────────────────────────────── */

const NOW = new Date(2026, 11, 4, 10, 0, 0, 0).getTime();
const KEY = 'private:1427162657';

/** 造一个「纯内存」的控制器：所有依赖都是可观测的假件。 */
function makeHarness(overrides = {}) {
  const o = overrides;
  const state = {
    config: o.config === undefined ? { chatRecallEnabled: true, chatRecallChance: 1, chatRecallMinTurns: 0 } : o.config,
    conv: o.conv === undefined ? { turnCount: 5, lastText: '今天背单词背到第 300 个' } : o.conv,
    recalled: o.recalled === undefined ? '记忆关联：他今天在背单词，背到第 300 个。' : o.recalled,
    reply: o.reply === undefined ? '对了，你上次说那本单词书是哪一版来着' : o.reply,
    rand: o.rand === undefined ? 0 : o.rand,
    inFlight: o.inFlight === true,
    recallThrows: o.recallThrows === true,
    generateThrows: o.generateThrows === true,
    sendThrows: o.sendThrows === true,
    sendOk: o.sendOk === undefined ? true : o.sendOk,
    rememberThrows: o.rememberThrows === true,
  };
  const calls = { recall: 0, generate: 0, send: 0, remember: [], log: [] };
  const writes = {};
  const controller = createChatRecallController({
    readConfig: () => state.config,
    readConversations: () => ({ [KEY]: state.conv }),
    remember: (key, patch) => {
      calls.remember.push({ key, patch });
      if (state.rememberThrows) throw new Error('写盘失败（模拟）');
      const base = writes[key] === undefined ? { ...state.conv } : writes[key];
      const next = { ...base };
      for (const k of Object.keys(patch)) next[k] = patch[k];
      writes[key] = next;
    },
    inFlight: () => state.inFlight,
    recall: async () => {
      calls.recall += 1;
      if (state.recallThrows) throw new Error('记忆模块炸了（模拟）');
      return state.recalled;
    },
    generate: async ({ lastText, memoryContext }) => {
      calls.generate += 1;
      if (state.generateThrows) throw new Error('DSH 超时（模拟）');
      calls.lastSeed = lastText;
      calls.lastMemory = memoryContext;
      return state.reply;
    },
    send: async ({ text }) => {
      calls.send += 1;
      calls.sentText = text;
      if (state.sendThrows) throw new Error('OneBot 发不出去（模拟）');
      return state.sendOk;
    },
    rand: () => state.rand,
    nowFn: () => NOW,
    log: (msg) => { calls.log.push(String(msg)); },
  });
  return { controller, state, calls, writes };
}

/* ── 1. 配置默认值与归一 ─────────────────────────────────────────────────── */

const d = proactiveDefaults();
check('默认：chatRecallEnabled 为 false（默认关）', d.chatRecallEnabled === false, `chatRecallEnabled=${d.chatRecallEnabled}`);
check('默认：chatRecallChance = 0.2', d.chatRecallChance === 0.2, `chatRecallChance=${d.chatRecallChance}`);
check('默认：chatRecallMinTurns = 3', d.chatRecallMinTurns === 3, `chatRecallMinTurns=${d.chatRecallMinTurns}`);
check('默认：chatRecallMaxPerDay = 2（每天最多联想 2 次）', d.chatRecallMaxPerDay === 2, `chatRecallMaxPerDay=${d.chatRecallMaxPerDay}`);
check('默认：chatRecallMaxPerSession = 5（每段对话最多联想 5 次）', d.chatRecallMaxPerSession === 5, `chatRecallMaxPerSession=${d.chatRecallMaxPerSession}`);
check('默认：主动开口老字段没被动（enabled/idleHours/cooldownHours 仍在）',
  d.enabled === false && d.idleHours === 4 && d.cooldownHours === 6, `${d.enabled}/${d.idleHours}/${d.cooldownHours}`);

const nMissing = normalizeProactive(undefined);
check('归一：undefined → chatRecall 全默认（读不到不崩）',
  nMissing.chatRecallEnabled === false && nMissing.chatRecallChance === 0.2 && nMissing.chatRecallMinTurns === 3,
  JSON.stringify({ e: nMissing.chatRecallEnabled, c: nMissing.chatRecallChance, m: nMissing.chatRecallMinTurns }));
const nBad = normalizeProactive({ chatRecallEnabled: 'yes', chatRecallChance: 'abc', chatRecallMinTurns: -5 });
check('归一：非法值回落默认（不崩）',
  nBad.chatRecallEnabled === false && nBad.chatRecallChance === 0.2 && nBad.chatRecallMinTurns === 3,
  JSON.stringify({ e: nBad.chatRecallEnabled, c: nBad.chatRecallChance, m: nBad.chatRecallMinTurns }));
const nOk = normalizeProactive({ chatRecallEnabled: true, chatRecallChance: 0.35, chatRecallMinTurns: 5 });
check('归一：合法值原样保留',
  nOk.chatRecallEnabled === true && nOk.chatRecallChance === 0.35 && nOk.chatRecallMinTurns === 5,
  JSON.stringify({ e: nOk.chatRecallEnabled, c: nOk.chatRecallChance, m: nOk.chatRecallMinTurns }));
const nClamp = normalizeProactive({ chatRecallChance: 9 });
check('归一：概率 > 1 夹到 1', nClamp.chatRecallChance === 1, `chance=${nClamp.chatRecallChance}`);
const nZero = normalizeProactive({ chatRecallChance: 0, chatRecallMinTurns: 0 });
check('归一：概率 0 / 间隔 0 都保留（0 是有意义的取值）',
  nZero.chatRecallChance === 0 && nZero.chatRecallMinTurns === 0,
  `${nZero.chatRecallChance}/${nZero.chatRecallMinTurns}`);
const nCapMissing = normalizeProactive({});
check('归一：次数上限缺失 → 默认 2 / 5',
  nCapMissing.chatRecallMaxPerDay === 2 && nCapMissing.chatRecallMaxPerSession === 5,
  `${nCapMissing.chatRecallMaxPerDay}/${nCapMissing.chatRecallMaxPerSession}`);
const nCapBad = normalizeProactive({ chatRecallMaxPerDay: -1, chatRecallMaxPerSession: 'abc' });
check('归一：次数上限非法（负数 / 字符串）→ 回落默认 2 / 5',
  nCapBad.chatRecallMaxPerDay === 2 && nCapBad.chatRecallMaxPerSession === 5,
  `${nCapBad.chatRecallMaxPerDay}/${nCapBad.chatRecallMaxPerSession}`);
const nCapZero = normalizeProactive({ chatRecallMaxPerDay: 0, chatRecallMaxPerSession: 0 });
check('归一：次数上限 0 保留（0 = 不限）',
  nCapZero.chatRecallMaxPerDay === 0 && nCapZero.chatRecallMaxPerSession === 0,
  `${nCapZero.chatRecallMaxPerDay}/${nCapZero.chatRecallMaxPerSession}`);
const nCapOk = normalizeProactive({ chatRecallMaxPerDay: 7, chatRecallMaxPerSession: 1.9 });
check('归一：合法值保留并取整（1.9 → 1）',
  nCapOk.chatRecallMaxPerDay === 7 && nCapOk.chatRecallMaxPerSession === 1,
  `${nCapOk.chatRecallMaxPerDay}/${nCapOk.chatRecallMaxPerSession}`);

/* ── 2. 判定：开关 / 概率 / 间隔轮数 / 进行中 ─────────────────────────────── */

const baseCfg = { chatRecallEnabled: true, chatRecallChance: 0.2, chatRecallMinTurns: 3 };

const vDisabled = decideChatRecall({ conv: { turnCount: 9 }, config: { ...baseCfg, chatRecallEnabled: false }, rand: 0 });
check('判定：chatRecallEnabled=false → 不联想', vDisabled.trigger === false && vDisabled.reason === 'disabled', vDisabled.reason);

const vZero = decideChatRecall({ conv: { turnCount: 9 }, config: { ...baseCfg, chatRecallChance: 0 }, rand: 0 });
check('判定：概率 0 → 不联想（rand 再小也不发）', vZero.trigger === false && vZero.reason === 'chance-zero', vZero.reason);

const vFull = decideChatRecall({ conv: { turnCount: 9 }, config: { ...baseCfg, chatRecallChance: 1 }, rand: 0.999 });
check('判定：概率 1 → 必联想（rand 0.999 也命中）', vFull.trigger === true && vFull.reason === 'hit', vFull.reason);

const vMiss = decideChatRecall({ conv: { turnCount: 9 }, config: baseCfg, rand: 0.5 });
check('判定：概率 0.2 且 rand=0.5 → 未命中', vMiss.trigger === false && vMiss.reason === 'miss', vMiss.reason);

const vHit = decideChatRecall({ conv: { turnCount: 9 }, config: baseCfg, rand: 0.1 });
check('判定：概率 0.2 且 rand=0.1 → 命中', vHit.trigger === true, vHit.reason);

const vGap = decideChatRecall({ conv: { turnCount: 5, lastChatRecallTurn: 4 }, config: baseCfg, rand: 0 });
check('判定：距上次联想只隔 1 轮（minTurns=3）→ 不联想', vGap.trigger === false && vGap.reason === 'min-turns', `${vGap.reason}/gap=${vGap.turnGap}`);

const vGapOk = decideChatRecall({ conv: { turnCount: 8, lastChatRecallTurn: 4 }, config: baseCfg, rand: 0 });
check('判定：距上次联想隔 4 轮（>=3）→ 可以联想', vGapOk.trigger === true, `gap=${vGapOk.turnGap}`);

const vFirst = decideChatRecall({ conv: { turnCount: 1 }, config: baseCfg, rand: 0 });
check('判定：从没联想过的会话不受 minTurns 限制（否则永远发不出第一条）', vFirst.trigger === true, vFirst.reason);

const vBusy = decideChatRecall({ conv: { turnCount: 9 }, config: baseCfg, rand: 0, inFlight: true });
check('判定：该会话还在轮次中 → 不联想（force 也挡）', vBusy.trigger === false && vBusy.reason === 'in-flight', vBusy.reason);

const vForce = decideChatRecall({ conv: { turnCount: 1, lastChatRecallTurn: 1 }, config: { ...baseCfg, chatRecallEnabled: false, chatRecallChance: 0 }, rand: 0.99, force: true });
check('判定：force（手动 recall-now）忽略开关/概率/间隔', vForce.trigger === true && vForce.reason === 'forced', vForce.reason);

/* ── 2.5 次数硬上限（2026-12-04 第二版）：先查上限，再看概率 ─────────────── */

const capCfg = { chatRecallEnabled: true, chatRecallChance: 1, chatRecallMinTurns: 0 };
const TODAY = localDayKey(NOW);
const recentIn = NOW - 60 * 1000;

const vDayCap = decideChatRecall({
  conv: { turnCount: 9, chatRecallDay: TODAY, chatRecallDayCount: 2, lastIncomingAt: recentIn },
  config: capCfg, rand: 0, now: NOW,
});
check('判定：达到每日上限（2）→ 概率 1 也不触发', vDayCap.trigger === false && vDayCap.reason === 'max-per-day', `${vDayCap.reason}/day=${vDayCap.dayCount}`);

const vSessCap = decideChatRecall({
  conv: { turnCount: 9, chatRecallSessionCount: 5, lastIncomingAt: recentIn },
  config: capCfg, rand: 0, now: NOW,
});
check('判定：达到每段上限（5）→ 不触发', vSessCap.trigger === false && vSessCap.reason === 'max-per-session', `${vSessCap.reason}/sess=${vSessCap.sessionCount}`);

const vOrderMiss = decideChatRecall({
  conv: { turnCount: 9, chatRecallDay: TODAY, chatRecallDayCount: 2, lastIncomingAt: recentIn },
  config: { ...capCfg, chatRecallChance: 0.2 }, rand: 0, now: NOW,
});
check('判定：上限先于概率（到达上限报 max-per-day，不是 miss）', vOrderMiss.reason === 'max-per-day', vOrderMiss.reason);

const vOrderZero = decideChatRecall({
  conv: { turnCount: 9, chatRecallDay: TODAY, chatRecallDayCount: 2, lastIncomingAt: recentIn },
  config: { ...capCfg, chatRecallChance: 0 }, rand: 0, now: NOW,
});
check('判定：上限先于概率 0（报 max-per-day，不是 chance-zero）', vOrderZero.reason === 'max-per-day', vOrderZero.reason);

const vSessReset = decideChatRecall({
  conv: { turnCount: 9, chatRecallSessionCount: 5, lastIncomingAt: NOW - (CHAT_RECALL_SESSION_GAP_MS + 60 * 1000) },
  config: capCfg, rand: 0, now: NOW,
});
check('判定：距主人消息超过 30 分钟 → 新一段，段计数归零可再联想', vSessReset.trigger === true && vSessReset.sessionCount === 0, `${vSessReset.reason}/sess=${vSessReset.sessionCount}`);

const vSessBorder = decideChatRecall({
  conv: { turnCount: 9, chatRecallSessionCount: 5, lastIncomingAt: NOW - CHAT_RECALL_SESSION_GAP_MS },
  config: capCfg, rand: 0, now: NOW,
});
check('判定：正好 30 分钟（不算「超过」）→ 仍是同一段', vSessBorder.trigger === false && vSessBorder.reason === 'max-per-session', `${vSessBorder.reason}/sess=${vSessBorder.sessionCount}`);

const vDayReset = decideChatRecall({
  conv: { turnCount: 9, chatRecallDay: '2026-12-03', chatRecallDayCount: 99, lastIncomingAt: recentIn },
  config: capCfg, rand: 0, now: NOW,
});
check('判定：跨天 → 日计数归零可再联想', vDayReset.trigger === true && vDayReset.dayCount === 0, `${vDayReset.reason}/day=${vDayReset.dayCount}`);

const vNoCapDay = decideChatRecall({
  conv: { turnCount: 9, chatRecallDay: TODAY, chatRecallDayCount: 999, lastIncomingAt: recentIn },
  config: { ...capCfg, chatRecallMaxPerDay: 0 }, rand: 0, now: NOW,
});
check('判定：chatRecallMaxPerDay=0 → 不限（999 次也不拦）', vNoCapDay.trigger === true, vNoCapDay.reason);

const vNoCapSess = decideChatRecall({
  conv: { turnCount: 9, chatRecallSessionCount: 999, lastIncomingAt: recentIn },
  config: { ...capCfg, chatRecallMaxPerSession: 0 }, rand: 0, now: NOW,
});
check('判定：chatRecallMaxPerSession=0 → 不限', vNoCapSess.trigger === true, vNoCapSess.reason);

const vDefCap = decideChatRecall({
  conv: { turnCount: 9, chatRecallDay: TODAY, chatRecallDayCount: 2, lastIncomingAt: recentIn },
  config: { chatRecallEnabled: true, chatRecallChance: 1 }, rand: 0, now: NOW,
});
check('判定：配置缺失 → 默认每天 2 次生效（第 3 次拦下）', vDefCap.trigger === false && vDefCap.reason === 'max-per-day', vDefCap.reason);

const vDefSess = decideChatRecall({
  conv: { turnCount: 9, chatRecallSessionCount: 5, lastIncomingAt: recentIn },
  config: { chatRecallEnabled: true, chatRecallChance: 1 }, rand: 0, now: NOW,
});
check('判定：配置缺失 → 默认每段 5 次生效（第 6 次拦下）', vDefSess.trigger === false && vDefSess.reason === 'max-per-session', vDefSess.reason);

const vCapForce = decideChatRecall({
  conv: { turnCount: 9, chatRecallDay: TODAY, chatRecallDayCount: 2, chatRecallSessionCount: 5, lastIncomingAt: recentIn },
  config: capCfg, rand: 0.99, now: NOW, force: true,
});
check('判定：force（手动 recall-now）忽略两道上限（人为动作，成功后计数照加）', vCapForce.trigger === true && vCapForce.reason === 'forced', vCapForce.reason);

const capHelperConv = { chatRecallDay: TODAY, chatRecallDayCount: 4, chatRecallSessionCount: 3, lastIncomingAt: recentIn };
check('计数：chatRecallDayCountOf 读当日计数', chatRecallDayCountOf(capHelperConv, NOW) === 4, String(chatRecallDayCountOf(capHelperConv, NOW)));
check('计数：chatRecallSessionCountOf 读段计数', chatRecallSessionCountOf(capHelperConv, NOW) === 3, String(chatRecallSessionCountOf(capHelperConv, NOW)));
check('计数：lastIncomingAt 缺失 → 段计数保留（不误重置）',
  chatRecallSessionCountOf({ chatRecallSessionCount: 3 }, NOW) === 3, String(chatRecallSessionCountOf({ chatRecallSessionCount: 3 }, NOW)));
check('计数：负数计数按 0 处理', chatRecallDayCountOf({ chatRecallDay: TODAY, chatRecallDayCount: -2 }, NOW) === 0, 'neg → 0');

/* ── 3. 该不该发：空 / 「-」/ 拒绝口径 ─────────────────────────────────────── */

check('发送判定：空串 → 不发', shouldSendChatRecall('') === false, 'empty');
check('发送判定：只有空白 → 不发', shouldSendChatRecall('   \n  ') === false, 'blank');
check(`发送判定：跳过标记「${CHAT_RECALL_SKIP}」→ 不发`, shouldSendChatRecall('-') === false, 'dash');
check('发送判定：「—」也算跳过', shouldSendChatRecall('—') === false, 'emdash');
check('发送判定：「跳过」→ 不发', shouldSendChatRecall('跳过') === false, 'skip');
check('发送判定：模型把提示说出来了 → 不发', shouldSendChatRecall('（系统提示：这段是给你自己看的）') === false, 'echo');
check('发送判定：「不想说」→ 不发', shouldSendChatRecall('算了，不想说') === false, 'refuse');
check('发送判定：英文占位 none → 不发', shouldSendChatRecall('none') === false, 'none');
check('发送判定：正常一句 → 要发', shouldSendChatRecall('你上次说那本单词书是哪一版来着') === true, 'normal');
check('发送判定：带句号的正常一句 → 要发', shouldSendChatRecall('记得早点睡。') === true, 'normal2');

/* ── 4. 内部 prompt 标注 ─────────────────────────────────────────────────── */

const p = buildChatRecallPrompt({ lastText: '今天背单词背到第 300 个', memoryContext: '记忆关联：他在背单词。' });
check('prompt：明确写「不是主人说的话」', p.includes('不是主人说的话'), p.slice(0, 40));
check('prompt：带上刚才聊的内容', p.includes('今天背单词背到第 300 个'), 'seed 已带');
check('prompt：带上相关记忆', p.includes('记忆关联：他在背单词。'), 'memory 已带');
check('prompt：给了跳过方式（-）', p.includes(`「${CHAT_RECALL_SKIP}」`), 'skip marker');
check('prompt：保留「自己去 V2 记忆库查」引导句', p.includes('V2 记忆库'), '按需取，不被动塞满');
check('prompt：长度 ≤200 字', p.length <= 200, `长度=${p.length}`);
check('prompt：长原话会截断（不整段塞回去）', buildChatRecallPrompt({ lastText: '字'.repeat(400), memoryContext: 'm' }).length < 400, '已截断');
const longRecall = '相关记忆：' + '他昨天背单词背到第 300 个。'.repeat(80);
const pLong = buildChatRecallPrompt({ lastText: '嗯', memoryContext: longRecall });
check('prompt：长记忆被截到 ≤200 字（不整段塞 V2 原文）', [pLong.length <= 320, pLong.includes('…')].every(Boolean), `长度=${pLong.length}，原记忆=${longRecall.length}`);

/* ── 5. 端到端（注入依赖）────────────────────────────────────────────────── */

// 5.1 开关关 → 完全不碰记忆
{
  const h = makeHarness({ config: { chatRecallEnabled: false, chatRecallChance: 1, chatRecallMinTurns: 0 } });
  const r = await h.controller.attemptOne({ key: KEY, kind: 'private', targetId: '1427162657', lastText: '你好' });
  check('端到端：开关关 → 不联想、不调记忆、不调 prompt',
    r.sent === false && h.calls.recall === 0 && h.calls.generate === 0 && r.reason === 'disabled', r.reason);
}

// 5.2 概率 0 → 不联想
{
  const h = makeHarness({ config: { chatRecallEnabled: true, chatRecallChance: 0, chatRecallMinTurns: 0 } });
  const r = await h.controller.attemptOne({ key: KEY, kind: 'private', targetId: '1427162657', lastText: '你好' });
  check('端到端：概率 0 → 不联想（不调记忆/不调 prompt）',
    r.sent === false && h.calls.recall === 0 && h.calls.generate === 0 && r.reason === 'chance-zero', r.reason);
}

// 5.3 概率 1 → 必联想
{
  const h = makeHarness({ config: { chatRecallEnabled: true, chatRecallChance: 1, chatRecallMinTurns: 0 } });
  const r = await h.controller.attemptOne({ key: KEY, kind: 'private', targetId: '1427162657', lastText: '今天背单词背到第 300 个' });
  check('端到端：概率 1 → 必联想并发出一次',
    r.sent === true && h.calls.send === 1 && h.calls.generate === 1 && r.reason === 'sent', `${r.reason}/send=${h.calls.send}`);
  check('端到端：发出去的就是生成的正文（没有加壳）',
    h.calls.sentText === '对了，你上次说那本单词书是哪一版来着', String(h.calls.sentText).slice(0, 30));
  check('端到端：generate 拿到的是主人原话做种子', h.calls.lastSeed === '今天背单词背到第 300 个', String(h.calls.lastSeed).slice(0, 20));
  check('端到端：generate 拿到的是召回片段', String(h.calls.lastMemory).includes('背单词'), String(h.calls.lastMemory).slice(0, 20));
}

// 5.4 未达 minTurns → 不联想
{
  const h = makeHarness({
    config: { chatRecallEnabled: true, chatRecallChance: 1, chatRecallMinTurns: 3 },
    conv: { turnCount: 4, lastChatRecallTurn: 3, lastText: '嗯' },
  });
  const r = await h.controller.attemptOne({ key: KEY, kind: 'private', targetId: '1427162657', lastText: '嗯' });
  check('端到端：未达最少间隔轮数 → 不联想（不调记忆）',
    r.sent === false && h.calls.recall === 0 && r.reason === 'min-turns', r.reason);
}

// 5.5 召回为空 → 不联想、不调 prompt
{
  const h = makeHarness({ recalled: '' });
  const r = await h.controller.attemptOne({ key: KEY, kind: 'private', targetId: '1427162657', lastText: '随便聊' });
  check('端到端：召回为空 → 不联想、不调用 prompt（不硬编话题）',
    r.sent === false && h.calls.generate === 0 && h.calls.send === 0 && r.reason === 'no-memory', r.reason);
}

// 5.6 回复为「-」→ 不发送、不计数
{
  const h = makeHarness({ reply: '-' });
  const r = await h.controller.attemptOne({ key: KEY, kind: 'private', targetId: '1427162657', lastText: '今天好累' });
  check('端到端：回复「-」→ 不发送、不计数',
    r.sent === false && h.calls.send === 0 && h.calls.remember.length === 0 && r.reason === 'declined', r.reason);
}

// 5.7 回复为空 → 不发送、不计数
{
  const h = makeHarness({ reply: '' });
  const r = await h.controller.attemptOne({ key: KEY, kind: 'private', targetId: '1427162657', lastText: '今天好累' });
  check('端到端：回复为空 → 不发送、不计数',
    r.sent === false && h.calls.send === 0 && h.calls.remember.length === 0 && r.reason === 'empty-reply', r.reason);
}

// 5.8 正常 → 发送一次 + 更新 lastChatRecallAt / 轮次
{
  const h = makeHarness({ conv: { turnCount: 7, lastText: '今天背单词背到第 300 个', lastIncomingAt: 111, lastReplyAt: 222 } });
  const r = await h.controller.attemptOne({ key: KEY, kind: 'private', targetId: '1427162657', lastText: '今天背单词背到第 300 个' });
  const patch = h.calls.remember.length > 0 ? h.calls.remember[0].patch : {};
  check('端到端：正常 → 发送一次', r.sent === true && h.calls.send === 1, `${r.reason}/send=${h.calls.send}`);
  check('端到端：更新 lastChatRecallAt', patch.lastChatRecallAt === NOW, `lastChatRecallAt=${patch.lastChatRecallAt}`);
  check('端到端：记录联想时的轮次', patch.lastChatRecallTurn === 7, `lastChatRecallTurn=${patch.lastChatRecallTurn}`);
  check('端到端：累计联想次数', patch.chatRecallCount === 1, `chatRecallCount=${patch.chatRecallCount}`);
  check('端到端：不覆盖已有字段（lastIncomingAt / lastReplyAt / lastText 不在 patch 里）',
    patch.lastIncomingAt === undefined && patch.lastReplyAt === undefined && patch.lastText === undefined,
    Object.keys(patch).join(','));
  check('端到端：preview 截断到 80 字以内', String(r.preview).length <= 80, `len=${String(r.preview).length}`);
}

// 5.9 记忆召回抛错 → 跳过（不崩、不发）
{
  const h = makeHarness({ recallThrows: true });
  const r = await h.controller.attemptOne({ key: KEY, kind: 'private', targetId: '1427162657', lastText: '在吗' });
  check('端到端：记忆召回抛错 → 跳过、不发送、不抛出',
    r.sent === false && h.calls.send === 0 && r.reason === 'recall-failed', r.reason);
}

// 5.10 生成抛错（DSH 超时）→ 跳过
{
  const h = makeHarness({ generateThrows: true });
  const r = await h.controller.attemptOne({ key: KEY, kind: 'private', targetId: '1427162657', lastText: '在吗' });
  check('端到端：生成抛错 → 跳过、不发送、不计数',
    r.sent === false && h.calls.send === 0 && h.calls.remember.length === 0 && r.reason === 'generate-failed', r.reason);
}

// 5.11 发送抛错 → 跳过
{
  const h = makeHarness({ sendThrows: true });
  const r = await h.controller.attemptOne({ key: KEY, kind: 'private', targetId: '1427162657', lastText: '在吗' });
  check('端到端：发送抛错 → 不计数、不抛出',
    r.sent === false && r.reason === 'send-failed' && h.calls.remember.length === 0, r.reason);
}

// 5.12 记账抛错 → 消息已发出，仍然报 sent
{
  const h = makeHarness({ rememberThrows: true });
  const r = await h.controller.attemptOne({ key: KEY, kind: 'private', targetId: '1427162657', lastText: '在吗' });
  check('端到端：记账写盘失败 → 消息仍算发出（不误报）', r.sent === true, `${r.reason}`);
}

// 5.13 recall-now（force）忽略概率
{
  const h = makeHarness({ config: { chatRecallEnabled: false, chatRecallChance: 0, chatRecallMinTurns: 99 }, conv: { turnCount: 1 } });
  const r = await h.controller.recallNow({ key: KEY, kind: 'private', targetId: '1427162657', lastText: '在吗' });
  check('recall-now：force 忽略开关与概率，真的发出去', r.sent === true && h.calls.send === 1, `${r.reason}`);
  const st = h.controller.status();
  check('recall-now：状态里能看到上次结果', st.lastSent === 1 && st.lastReason === 'sent', `${st.lastSent}/${st.lastReason}`);
}

// 5.14 进行中的会话 recall-now 也不插队
{
  const h = makeHarness({ inFlight: true });
  const r = await h.controller.recallNow({ key: KEY, kind: 'private', targetId: '1427162657', lastText: '在吗' });
  check('recall-now：会话在忙 → 不插队', r.sent === false && r.reason === 'in-flight', r.reason);
}

// 5.15 noteTurn 只加轮次、不动其它字段
{
  const h = makeHarness({ conv: { turnCount: 4, lastText: 'x' } });
  const turns = h.controller.noteTurn(KEY);
  const patch = h.calls.remember.length > 0 ? h.calls.remember[0].patch : {};
  check('noteTurn：轮次 +1', turns === 5, `turns=${turns}`);
  check('noteTurn：只写 turnCount（不覆盖 lastText）',
    Object.keys(patch).length === 1 && patch.turnCount === 5, Object.keys(patch).join(','));
}

// 5.16 配置缺失的控制器（全默认）不崩
{
  const controller = createChatRecallController({ nowFn: () => NOW, log: () => {} });
  const r = await controller.attemptOne({ key: KEY, kind: 'private', targetId: '1', lastText: 'x' });
  check('空依赖：配置缺失 + 没有依赖 → 不崩、不发送', r.sent === false, r.reason);
  const s = controller.status();
  check('空依赖：status 给默认配置', s.ok === true && s.config.chatRecallEnabled === false, `enabled=${s.config.chatRecallEnabled}`);
}

/* ── 5.17+ 次数硬上限的端到端（2026-12-04 第二版）────────────────────────── */

// 5.17 达到每日上限 → 概率 1 也不联想
{
  const h = makeHarness({
    config: { chatRecallEnabled: true, chatRecallChance: 1, chatRecallMinTurns: 0, chatRecallMaxPerDay: 2 },
    conv: { turnCount: 9, chatRecallDay: TODAY, chatRecallDayCount: 2, lastIncomingAt: NOW - 60 * 1000, lastText: 'x' },
  });
  const r = await h.controller.attemptOne({ key: KEY, kind: 'private', targetId: '1427162657', lastText: 'x' });
  check('端到端：达到每日上限 → 概率 1 也不联想（不调记忆/不调 prompt）',
    r.sent === false && r.reason === 'max-per-day' && h.calls.recall === 0 && h.calls.generate === 0, r.reason);
}

// 5.18 达到每段上限 → 不联想
{
  const h = makeHarness({
    config: { chatRecallEnabled: true, chatRecallChance: 1, chatRecallMinTurns: 0, chatRecallMaxPerSession: 5 },
    conv: { turnCount: 9, chatRecallSessionCount: 5, lastIncomingAt: NOW - 60 * 1000, lastText: 'x' },
  });
  const r = await h.controller.attemptOne({ key: KEY, kind: 'private', targetId: '1427162657', lastText: 'x' });
  check('端到端：达到每段上限 → 不联想', r.sent === false && r.reason === 'max-per-session' && h.calls.send === 0, r.reason);
}

// 5.19 空闲超过 30 分钟 → 段计数重置，可再次联想
{
  const h = makeHarness({
    config: { chatRecallEnabled: true, chatRecallChance: 1, chatRecallMinTurns: 0, chatRecallMaxPerSession: 5 },
    conv: { turnCount: 9, chatRecallSessionCount: 5, lastIncomingAt: NOW - (CHAT_RECALL_SESSION_GAP_MS + 60 * 1000), lastText: 'x' },
  });
  const r = await h.controller.attemptOne({ key: KEY, kind: 'private', targetId: '1427162657', lastText: 'x' });
  const patch = h.calls.remember.length > 0 ? h.calls.remember[0].patch : {};
  check('端到端：超 30 分钟没说话 → 新一段，段计数归零后重新从 1 计',
    r.sent === true && patch.chatRecallSessionCount === 1, `${r.reason}/sess=${patch.chatRecallSessionCount}`);
}

// 5.20 跨天 → 日计数重置
{
  const h = makeHarness({
    config: { chatRecallEnabled: true, chatRecallChance: 1, chatRecallMinTurns: 0, chatRecallMaxPerDay: 2 },
    conv: { turnCount: 9, chatRecallDay: '2026-12-03', chatRecallDayCount: 2, lastIncomingAt: NOW - 60 * 1000, lastText: 'x' },
  });
  const r = await h.controller.attemptOne({ key: KEY, kind: 'private', targetId: '1427162657', lastText: 'x' });
  const patch = h.calls.remember.length > 0 ? h.calls.remember[0].patch : {};
  check('端到端：跨天 → 日计数重置并写下今天的 day key',
    r.sent === true && patch.chatRecallDay === TODAY && patch.chatRecallDayCount === 1,
    `${r.reason}/day=${patch.chatRecallDay}#${patch.chatRecallDayCount}`);
}

// 5.21 配置缺失 → 默认 2 / 5 生效
{
  const h = makeHarness({
    config: { chatRecallEnabled: true, chatRecallChance: 1, chatRecallMinTurns: 0 },
    conv: { turnCount: 9, chatRecallDay: TODAY, chatRecallDayCount: 2, lastIncomingAt: NOW - 60 * 1000, lastText: 'x' },
  });
  const r = await h.controller.attemptOne({ key: KEY, kind: 'private', targetId: '1427162657', lastText: 'x' });
  check('端到端：配置缺失 → 默认每天 2 次生效（第 3 次不联想）',
    r.sent === false && r.reason === 'max-per-day', r.reason);
}
{
  const h = makeHarness({
    config: { chatRecallEnabled: true, chatRecallChance: 1, chatRecallMinTurns: 0 },
    conv: { turnCount: 9, chatRecallDay: TODAY, chatRecallDayCount: 1, chatRecallSessionCount: 4, lastIncomingAt: NOW - 60 * 1000, lastText: 'x' },
  });
  const r = await h.controller.attemptOne({ key: KEY, kind: 'private', targetId: '1427162657', lastText: 'x' });
  const patch = h.calls.remember.length > 0 ? h.calls.remember[0].patch : {};
  check('端到端：配置缺失 → 未达默认上限仍可联想，成功后 day=2 / sess=5',
    r.sent === true && patch.chatRecallDayCount === 2 && patch.chatRecallSessionCount === 5,
    `${r.reason}/day=${patch.chatRecallDayCount}/sess=${patch.chatRecallSessionCount}`);
}

// 5.22 0 = 不限
{
  const h = makeHarness({
    config: { chatRecallEnabled: true, chatRecallChance: 1, chatRecallMinTurns: 0, chatRecallMaxPerDay: 0, chatRecallMaxPerSession: 0 },
    conv: { turnCount: 9, chatRecallDay: TODAY, chatRecallDayCount: 99, chatRecallSessionCount: 99, lastIncomingAt: NOW - 60 * 1000, lastText: 'x' },
  });
  const r = await h.controller.attemptOne({ key: KEY, kind: 'private', targetId: '1427162657', lastText: 'x' });
  check('端到端：两道上限都填 0 → 不限（99 次也照发）', r.sent === true, r.reason);
}

// 5.23 手动 recall-now 达到上限仍可发，但计数照加
{
  const h = makeHarness({
    config: { chatRecallEnabled: false, chatRecallChance: 0, chatRecallMinTurns: 0, chatRecallMaxPerDay: 2, chatRecallMaxPerSession: 5 },
    conv: { turnCount: 1, chatRecallDay: TODAY, chatRecallDayCount: 2, chatRecallSessionCount: 5, lastIncomingAt: NOW - 60 * 1000 },
  });
  const r = await h.controller.recallNow({ key: KEY, kind: 'private', targetId: '1427162657', lastText: '在吗' });
  const patch = h.calls.remember.length > 0 ? h.calls.remember[0].patch : {};
  check('recall-now：达到两道上限 → 手动仍可发（人为动作）', r.sent === true && h.calls.send === 1, r.reason);
  check('recall-now：手动成功后计数照加（day=3 / sess=6）',
    patch.chatRecallDayCount === 3 && patch.chatRecallSessionCount === 6,
    `day=${patch.chatRecallDayCount}/sess=${patch.chatRecallSessionCount}`);
}

/* ── 6. 静态接线断言（qq-bridge / client-api / client）────────────────────── */

const bridgeSrc = read(path.join(PLUGIN_ROOT, 'lib', 'qq-bridge.js'));
const bridgeOps = findLogicalOps(stripComments(bridgeSrc));
check('qq-bridge.js：仍无 && / || / ?? 残留（注释除外）', bridgeOps.length === 0, bridgeOps.slice(0, 5).join('；'));
check('qq-bridge.js：引入了联想控制器', bridgeSrc.includes('createChatRecallController'), '有 import/调用');
check('qq-bridge.js：引入了联想内部 prompt 构造', bridgeSrc.includes('buildChatRecallPrompt'), '有 import/调用');
check('qq-bridge.js：composePrompt 原话经 textToLine 收口 + 时间行 + 锚定走关键层 + 筛选行（不含记忆/上下文）',
  ['function composePrompt(key, text) {', 'return buildPrompt(textToLine(text), { nowLine: buildNowLine(nowState), anchorLine: ANCHOR_REF_LINE, personaLine: DISPATCH_MARKER_INSTRUCTION });'].every((needle) => bridgeSrc.includes(needle)), '原话归一 + 时间行 + 关键层锚定 + 筛选行');
check('qq-bridge.js：summarizeRecords 仍按 max seq 取最新', bridgeSrc.includes('seq > bestSeq'), 'max-seq 逻辑未变');
check('qq-bridge.js：联想在主回复之后才触发（sendReply → recallSeed）',
  bridgeSrc.includes('if (sent === true) recallSeed = incoming;'), '顺序正确');
check('qq-bridge.js：联想不 await（不拖慢主回复）',
  bridgeSrc.includes('void runChatRecall('), '异步触发');
check('qq-bridge.js：联想失败被 try/catch 兜住',
  bridgeSrc.includes('联想失败（不影响主回复）'), '有兜底日志');
check('qq-bridge.js：暴露 triggerChatRecallNow', bridgeSrc.includes('triggerChatRecallNow'), '手动入口');
check('qq-bridge.js：暴露 chatRecallStatus', bridgeSrc.includes('chatRecallStatus'), '状态视图');
check('qq-bridge.js：composePrompt 函数体里没有任何记忆/上下文（只回原话+时间行）', (() => {
  const start = bridgeSrc.indexOf('function composePrompt(');
  if (start < 0) return false;
  const body = bridgeSrc.slice(start, start + 500);
  // 函数自己的收尾是换行 + 两空格 + }（不能用首个 }——锚定对象字面量里也有 }）。
  const end = body.indexOf('\n  }');
  const fn = end < 0 ? body : body.slice(0, end + 4);
  if (/memory|memoryContext|context/i.test(fn)) return false;
  return fn.includes('return buildPrompt(textToLine(text), { nowLine: buildNowLine(nowState), anchorLine: ANCHOR_REF_LINE, personaLine: DISPATCH_MARKER_INSTRUCTION });');
})(), '原话归一 + 时间行 + 关键层锚定，无记忆');

const proactiveSrc = read(path.join(PLUGIN_ROOT, 'lib', 'qq-proactive.js'));
const proactiveOps = findLogicalOps(stripComments(proactiveSrc));
check('qq-proactive.js：仍无 && / || / ?? 残留（注释除外）', proactiveOps.length === 0, proactiveOps.slice(0, 5).join('；'));
check('qq-proactive.js：主动开口的 decideProactive 仍在（没被改）', proactiveSrc.includes('export function decideProactive'), 'idle 触发链路保留');
check('qq-proactive.js：主动开口的 buildProactivePrompt 仍在', proactiveSrc.includes('export function buildProactivePrompt'), '保留');
check('qq-proactive.js：两道上限的判定在概率判定之前（decideChatRecall 里 max-per-day 在 miss 之前）', (() => {
  const start = proactiveSrc.indexOf('export function decideChatRecall');
  const end = proactiveSrc.indexOf('export function buildChatRecallPrompt');
  const body = (start >= 0 && end > start) ? proactiveSrc.slice(start, end) : '';
  return body.includes("'max-per-day'") && body.includes("'max-per-session'") && body.indexOf("'max-per-day'") < body.indexOf("'miss'");
})(), '顺序正确');
check('qq-proactive.js：联想成功后两道计数各 +1 并写 day key',
  proactiveSrc.includes('chatRecallDayCount: chatRecallDayCountOf(conv, at) + 1') && proactiveSrc.includes('chatRecallSessionCount: chatRecallSessionCountOf(conv, at) + 1') && proactiveSrc.includes('chatRecallDay: localDayKey(at)'), '记账正确');

const apiSrc = read(path.join(PLUGIN_ROOT, 'lib', 'client-api.js'));
check('client-api.js：/qq-proactive 支持 recall-now', apiSrc.includes("action === 'recall-now'"), '手动测试入口');
check('client-api.js：recall-now 需要会话 key', apiSrc.includes('QQ_CHAT_RECALL_KEY_MISSING'), '缺 key 有结构化错误');
check('client-api.js：GET /qq-bridge 仍回 proactive 配置', apiSrc.includes('proactive: readProactiveConfig()'), '设置页能读到');

const clientSrc = read(path.join(PLUGIN_ROOT, 'lib', 'client.js'));
check('client.js：有「聊天中联想找话题」开关文案', clientSrc.includes('聊天中联想找话题'), 'UI 已加');
check('client.js：概率按百分比输入（/100 映射到 0~1）', clientSrc.includes('Number(pro.chatRecallChance) / 100'), '映射正确');
check('client.js：有最少间隔轮数输入', clientSrc.includes('最少间隔轮数'), 'UI 已加');
check('client.js：有联想手动测试按钮', clientSrc.includes('立即联想一次'), 'UI 已加');
check('client.js：recall-now 会带上 key', clientSrc.includes('action: "recall-now", key'), '请求正确');
check('client.js：沿用 cqw-* 类（没有引入新样式体系）', clientSrc.includes('cqw-input cqw-wide'), 'cqw-* 沿用');
check('client.js：有「每天最多几次 / 每段对话最多几次」两个数字输入（聊天中联想）',
  clientSrc.includes('chatRecallMaxPerDay: e.target.value') && clientSrc.includes('chatRecallMaxPerSession: e.target.value') && clientSrc.includes('每段对话最多几次'), 'UI 已加');
check('client.js：保存时把两道上限映射成数字', clientSrc.includes('chatRecallMaxPerDay: Number(pro.chatRecallMaxPerDay)'), '映射正确');
check('client.js：读取时次数上限缺省 2 / 5', clientSrc.includes('String(p.chatRecallMaxPerDay === undefined ? 2 : p.chatRecallMaxPerDay)'), '缺省正确');

/* ── 汇总 ─────────────────────────────────────────────────────────────────── */

const passed = RESULTS.filter((r) => r.ok === true).length;
process.stdout.write(`\n${passed}/${RESULTS.length} 通过`);
if (failures > 0) {
  process.stdout.write(`，${failures} 失败\n`);
  process.exitCode = 1;
} else {
  process.stdout.write('\n');
}

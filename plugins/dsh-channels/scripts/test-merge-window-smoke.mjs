#!/usr/bin/env node
/**
 * 多条消息合并窗口冒烟（plugins/dsh-channels/scripts/test-merge-window-smoke.mjs）。
 *
 * 2026-12-04 修复「主人连发多条、桥接每条都单独回」：滚动窗口（距最后一条静默满
 * mergeWindowMs 才 flush）+ 硬上限（从第一条起算超过 mergeMaxWaitMs 强制 flush），
 * 配置可写进 channels.json qqBridge.mergeWindowMs / mergeMaxWaitMs。
 *
 * 覆盖（纯内存 + 可控时钟注入，不连 SnowLuma、不连 DSH、不碰真实 channels.json）：
 *   1. 默认常量与配置归一：缺失/非数字回落 6000/20000
 *   2. 单条消息 → 等满窗口后 flush 一次，prompt 等于原文
 *   3. 3 条在窗口内连续到达 → 只 flush 一次，prompt 按序换行拼接
 *   4. 两条间隔超过窗口 → 分两次 flush（各自独立）
 *   5. 滚动窗口：每 4 秒来一条（窗口 6 秒）→ 持续续窗不 flush，停止后满 6 秒才 flush
 *   6. 硬上限：每 4 秒一直发 → 20 秒到点强制 flush 一次
 *   7. 配置非法（0 / 负数 / 超大 / 非数字）→ 夹进合法范围不崩，上限不小于窗口
 *   8. flush 后 pending 清空（不会重复 flush）
 *   9. 配置落 channels.json → readBridgeConfig / runtime.status / 动态 limits 全部生效
 *  10. 静态断言：无 && / || / ?? 残留、桥接线齐全、composePrompt 仍是纯原话透传、
 *      设置页文案与端点字段齐全
 *
 * 用法：node plugins/dsh-channels/scripts/test-merge-window-smoke.mjs
 * 退出码：0 = 全过；1 = 有失败。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import fs from 'node:fs';
import os from 'node:os';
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

/* ── 环境隔离：所有 env 必须在任何动态 import 之前定型 ─────────────────────── */

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mergewindow-smoke-'));
const DSH_HOME_TMP = path.join(TMP, 'dsh-home');
fs.mkdirSync(path.join(DSH_HOME_TMP, 'surfcore'), { recursive: true });

const CHANNELS_FILE_TMP = path.join(DSH_HOME_TMP, 'surfcore', 'channels.json');
const SURF_CONFIG_TMP = path.join(TMP, 'surfcore-config.json');
const EMOTION_FILE_TMP = path.join(DSH_HOME_TMP, 'surfcore', 'channels-emotion.json');

process.env.DSH_HOME = DSH_HOME_TMP;
process.env.SURFCORE_CHANNELS = CHANNELS_FILE_TMP;
process.env.SURFCORE_CONFIG_PATH = SURF_CONFIG_TMP;
process.env.SURFCORE_CHANNELS_EMOTION_FILE = EMOTION_FILE_TMP;
process.env.DSH_WEB_URL = '';

/** 初始 channels.json：桥关闭、带一组合法合并窗口配置（第 9 节用）。 */
fs.writeFileSync(CHANNELS_FILE_TMP, `${JSON.stringify({
  version: 1,
  owner: { qq: '10001' },
  memoryV2Enabled: false,
  qqBridge: {
    enabled: false,
    wsUrl: 'ws://127.0.0.1:3001',
    accessToken: '',
    httpUrl: 'http://127.0.0.1:3000',
    owner: '10001',
    whitelist: ['private:10001'],
    mergeWindowMs: 8000,
    mergeMaxWaitMs: 30000,
  },
}, null, 2)}\n`, 'utf8');

fs.writeFileSync(SURF_CONFIG_TMP, `${JSON.stringify({ snowluma: { accessToken: '' } }, null, 2)}\n`, 'utf8');

/* ── 动态 import（env 已定型）────────────────────────────────────────────── */

const modUrl = (rel) => pathToFileURL(path.join(PLUGIN_ROOT, rel)).href;
const {
  createMergeQueue,
  normalizeMergeConfig,
  readBridgeConfig,
  createQqBridgeRuntime,
  MERGE_WINDOW_MS,
  MERGE_MAX_WAIT_MS,
  MERGE_WINDOW_MIN_MS,
  MERGE_WINDOW_MAX_MS,
  MERGE_MAX_WAIT_MIN_MS,
  MERGE_MAX_WAIT_MAX_MS,
} = await import(modUrl('lib/qq-bridge.js'));

/* ── 可控时钟 ─────────────────────────────────────────────────────────────── */

let T = 0;
const now = () => T;
const advance = (ms) => { T += ms; };

/** 造一个把 flush 结果收集进数组的队列（窗口/上限显式传，测纯逻辑）。 */
function makeQueue(windowMs, maxWaitMs, collected) {
  return createMergeQueue({
    windowMs,
    maxWaitMs,
    now,
    onFlush: (entry) => collected.push({ key: entry.key, text: entry.text, firstAt: entry.firstAt, lastAt: entry.lastAt }),
  });
}

/* ── 1. 常量与配置归一（缺失/非数字回落默认）─────────────────────────────── */

check('常量：MERGE_WINDOW_MS 默认 6000', MERGE_WINDOW_MS === 6000, `实际 ${MERGE_WINDOW_MS}`);
check('常量：MERGE_MAX_WAIT_MS 默认 20000', MERGE_MAX_WAIT_MS === 20000, `实际 ${MERGE_MAX_WAIT_MS}`);
check('常量：窗口范围 1000~30000', MERGE_WINDOW_MIN_MS === 1000 ? MERGE_WINDOW_MAX_MS === 30000 : false, `${MERGE_WINDOW_MIN_MS}~${MERGE_WINDOW_MAX_MS}`);
check('常量：上限范围 3000~120000', MERGE_MAX_WAIT_MIN_MS === 3000 ? MERGE_MAX_WAIT_MAX_MS === 120000 : false, `${MERGE_MAX_WAIT_MIN_MS}~${MERGE_MAX_WAIT_MAX_MS}`);
const d1 = normalizeMergeConfig({});
check('归一：空对象回落默认 6000/20000', d1.mergeWindowMs === 6000 ? d1.mergeMaxWaitMs === 20000 : false, JSON.stringify(d1));
const d2 = normalizeMergeConfig(undefined);
check('归一：undefined 回落默认 6000/20000', d2.mergeWindowMs === 6000 ? d2.mergeMaxWaitMs === 20000 : false, JSON.stringify(d2));
const d3 = normalizeMergeConfig('not-an-object');
check('归一：非对象回落默认不崩', d3.mergeWindowMs === 6000 ? d3.mergeMaxWaitMs === 20000 : false, JSON.stringify(d3));

/* ── 2. 单条消息：等满窗口后 flush 一次，prompt 等于原文 ─────────────────── */

T = 0;
{
  const flushed = [];
  const q = makeQueue(6000, 20000, flushed);
  q.push({ key: 'private:10001', kind: 'private', targetId: '10001', text: '在吗', atMe: undefined, botId: '' });
  q.tick();
  check('单条：入队后立即 tick 不 flush（静默不满窗口）', flushed.length === 0, `flush 数 ${flushed.length}`);
  advance(5999);
  q.tick();
  check('单条：5999ms 仍不 flush', flushed.length === 0, `flush 数 ${flushed.length}`);
  advance(1);
  q.tick();
  const ok1 = flushed.length === 1;
  check('单条：满 6000ms flush 一次', ok1, `flush 数 ${flushed.length}`);
  if (ok1 === true) {
    check('单条：prompt 等于原文（纯原话透传）', flushed[0].text === '在吗', JSON.stringify(flushed[0].text));
    check('单条：flush 后队列清空', q.size() === 0, `size ${q.size()}`);
    check('单条：key 保持不变', flushed[0].key === 'private:10001', flushed[0].key);
  }
}

/* ── 8a. flush 后再 tick 不重复 flush（清空语义）─────────────────────────── */

T = 0;
{
  const flushed = [];
  const q = makeQueue(6000, 20000, flushed);
  q.push({ key: 'private:10001', kind: 'private', targetId: '10001', text: 'hi', atMe: undefined, botId: '' });
  advance(6000);
  q.tick();
  const before = flushed.length;
  advance(6000);
  q.tick();
  check('清空：flush 后再 tick 不重复 flush', flushed.length === before ? q.size() === 0 : false, `flush ${before}→${flushed.length}，size ${q.size()}`);
  check('清空：has(key) 变 false', q.has('private:10001') === false, `has=${q.has('private:10001')}`);
}

/* ── 3. 3 条在窗口内连续到达 → 只 flush 一次，按序换行拼接 ───────────────── */

T = 0;
{
  const flushed = [];
  const q = makeQueue(6000, 20000, flushed);
  q.push({ key: 'private:10001', kind: 'private', targetId: '10001', text: '今天', atMe: undefined, botId: '' });
  advance(1000);
  q.push({ key: 'private:10001', kind: 'private', targetId: '10001', text: '天气', atMe: undefined, botId: '' });
  advance(1000);
  q.push({ key: 'private:10001', kind: 'private', targetId: '10001', text: '怎么样', atMe: undefined, botId: '' });
  advance(2000);
  q.tick();
  const noEarly = flushed.length === 0;
  check('三条：窗口内到达时不提前 flush', noEarly, `flush 数 ${flushed.length}`);
  advance(6000);
  q.tick();
  const ok3 = flushed.length === 1;
  check('三条：静默满窗口只 flush 一次', ok3, `flush 数 ${flushed.length}`);
  if (ok3 === true) {
    check('三条：prompt 三条原话换行拼接', flushed[0].text === '今天\n天气\n怎么样', JSON.stringify(flushed[0].text));
    check('三条：顺序正确', flushed[0].text.split('\n')[0] === '今天' ? flushed[0].text.split('\n')[2] === '怎么样' : false, flushed[0].text.split('\n').join(' / '));
    check('三条：flush 后队列清空', q.size() === 0, `size ${q.size()}`);
  }
}

/* ── 4. 两条间隔超过窗口 → 分两次 flush ──────────────────────────────────── */

T = 0;
{
  const flushed = [];
  const q = makeQueue(6000, 20000, flushed);
  q.push({ key: 'private:10001', kind: 'private', targetId: '10001', text: '第一条', atMe: undefined, botId: '' });
  advance(6000);
  q.tick();
  advance(1000);
  q.push({ key: 'private:10001', kind: 'private', targetId: '10001', text: '第二条', atMe: undefined, botId: '' });
  advance(6000);
  q.tick();
  const ok4 = flushed.length === 2;
  check('间隔超窗口：分两次 flush', ok4, `flush 数 ${flushed.length}`);
  if (ok4 === true) {
    check('间隔超窗口：各自独立成轮', flushed[0].text === '第一条' ? flushed[1].text === '第二条' : false, flushed.map((f) => f.text).join(' | '));
  }
}

/* ── 5. 滚动窗口：每 4 秒一条（窗口 6 秒）→ 持续续窗，停止后满 6 秒才 flush ─ */

T = 0;
{
  const flushed = [];
  const q = makeQueue(6000, 20000, flushed);
  const words = ['m1', 'm2', 'm3', 'm4'];
  let rolled = true;
  for (const w of words) {
    q.push({ key: 'private:10001', kind: 'private', targetId: '10001', text: w, atMe: undefined, botId: '' });
    q.tick();
    if (flushed.length !== 0) rolled = false;
    advance(4000);
  }
  // 最后一条 m4 在 T=12000 入队；此刻 T=16000。
  q.tick();
  if (flushed.length !== 0) rolled = false;
  advance(1999);
  q.tick();
  if (flushed.length !== 0) rolled = false;
  advance(1);
  q.tick();
  const ok5 = flushed.length === 1;
  check('滚动：连发期间持续续窗不 flush', rolled === true ? ok5 === true : false, `flush 数 ${flushed.length}`);
  if (ok5 === true) {
    check('滚动：四条原话按序拼接', flushed[0].text === 'm1\nm2\nm3\nm4', JSON.stringify(flushed[0].text));
    check('滚动：最后一条后满 6 秒才回（18 秒处）', T === 18000, `T=${T}`);
  }
}

/* ── 6. 硬上限：一直发个不停 → 20 秒强制 flush 一次 ──────────────────────── */

T = 0;
{
  const flushed = [];
  const q = makeQueue(6000, 20000, flushed);
  for (let i = 1; i <= 5; i += 1) {
    q.push({ key: 'private:10001', kind: 'private', targetId: '10001', text: `p${i}`, atMe: undefined, botId: '' });
    q.tick();
    advance(4000);
  }
  // 五条发完在 T=20000；静默最长只有 4 秒，窗口永远等不满。
  T = 19999;
  q.tick();
  const notYet = flushed.length === 0;
  check('硬上限：19999ms 仍未 flush（窗口判不满）', notYet, `flush 数 ${flushed.length}`);
  advance(1);
  q.tick();
  const ok6 = flushed.length === 1;
  check('硬上限：20000ms 强制 flush 一次', ok6, `flush 数 ${flushed.length}`);
  if (ok6 === true) {
    check('硬上限：五条原话全部带出', flushed[0].text === 'p1\np2\np3\np4\np5', JSON.stringify(flushed[0].text));
    check('硬上限：firstAt 保留首条时间', flushed[0].firstAt === 0, `firstAt=${flushed[0].firstAt}`);
  }
}

/* ── 7. 配置非法：夹进合法范围，不崩 ─────────────────────────────────────── */

{
  const c1 = normalizeMergeConfig({ mergeWindowMs: 0 });
  check('夹界：窗口 0 → 1000', c1.mergeWindowMs === 1000, JSON.stringify(c1));
  const c2 = normalizeMergeConfig({ mergeWindowMs: -50 });
  check('夹界：窗口 -50 → 1000', c2.mergeWindowMs === 1000, JSON.stringify(c2));
  const c3 = normalizeMergeConfig({ mergeWindowMs: 999999 });
  check('夹界：窗口超大 → 30000', c3.mergeWindowMs === 30000, JSON.stringify(c3));
  const c4 = normalizeMergeConfig({ mergeMaxWaitMs: 0 });
  check('夹界：上限 0 → 夹到 3000 后抬到窗口 6000', c4.mergeWindowMs === 6000 ? c4.mergeMaxWaitMs === 6000 : false, JSON.stringify(c4));
  const c5 = normalizeMergeConfig({ mergeMaxWaitMs: 500000 });
  check('夹界：上限超大 → 120000', c5.mergeMaxWaitMs === 120000, JSON.stringify(c5));
  const c6 = normalizeMergeConfig({ mergeWindowMs: 30000, mergeMaxWaitMs: 5000 });
  check('夹界：上限小于窗口 → 抬到 30000', c6.mergeWindowMs === 30000 ? c6.mergeMaxWaitMs === 30000 : false, JSON.stringify(c6));
  const c7 = normalizeMergeConfig({ mergeWindowMs: 'abc' });
  check('夹界：窗口非数字 → 默认 6000', c7.mergeWindowMs === 6000, JSON.stringify(c7));
  const c8 = normalizeMergeConfig({ mergeWindowMs: 1500.7 });
  check('夹界：小数取整为毫秒整数', c8.mergeWindowMs === 1501, JSON.stringify(c8));
  const c9 = normalizeMergeConfig({ mergeWindowMs: 5000, mergeMaxWaitMs: 'abc' });
  check('夹界：上限非数字 → 默认 20000', c9.mergeWindowMs === 5000 ? c9.mergeMaxWaitMs === 20000 : false, JSON.stringify(c9));
}

/* ── 9. 配置落 channels.json → readBridgeConfig / status / 动态 limits ───── */

{
  const cfg = readBridgeConfig();
  check('配置：channels.json 的 8000/30000 生效', cfg.mergeWindowMs === 8000 ? cfg.mergeMaxWaitMs === 30000 : false, JSON.stringify({ window: cfg.mergeWindowMs, max: cfg.mergeMaxWaitMs }));
  const logs = [];
  const runtime = createQqBridgeRuntime({ log: (m) => logs.push(String(m)) });
  const st = runtime.status();
  check('状态：status() 透出 mergeWindowMs', st.mergeWindowMs === 8000, `实际 ${st.mergeWindowMs}`);
  check('状态：status() 透出 mergeMaxWaitMs', st.mergeMaxWaitMs === 30000, `实际 ${st.mergeMaxWaitMs}`);
  check('状态：status() 透出 pendingCount', st.pendingCount === 0, `实际 ${st.pendingCount}`);
  // 运行时接线：handleIncoming 两条同 key 消息进同一个合并窗口。
  const mkEvent = (text) => ({
    post_type: 'message',
    message_type: 'private',
    self_id: '99999',
    user_id: '10001',
    message: [{ type: 'text', data: { text } }],
  });
  const accepted = runtime.handleIncoming(mkEvent('你好'));
  runtime.handleIncoming(mkEvent('在忙吗'));
  const st2 = runtime.status();
  check('接线：handleIncoming 收进合并窗口', accepted === true ? st2.pendingCount === 1 : false, `accepted=${accepted}，pendingCount=${st2.pendingCount}`);
  check('接线：merged 计数只算首条', st2.merged === 1, `merged=${st2.merged}`);
}

{
  // 动态 limits：运行时传的闭包现读配置；改值后下一轮 tick 按新窗口判定（保存即生效）。
  let liveWindow = 3000;
  let liveMax = 10000;
  const flushed = [];
  const q = createMergeQueue({
    limits: () => ({ windowMs: liveWindow, maxWaitMs: liveMax }),
    now,
    onFlush: (entry) => flushed.push(entry.text),
  });
  T = 0;
  q.push({ key: 'private:10001', kind: 'private', targetId: '10001', text: '动态', atMe: undefined, botId: '' });
  advance(3000);
  q.tick();
  const at3k = flushed.length === 1;
  check('动态 limits：按闭包里的 3000ms 判定', at3k, `flush 数 ${flushed.length}`);
  liveWindow = 9000;
  liveMax = 50000;
  advance(1000);
  q.push({ key: 'private:10002', kind: 'private', targetId: '10002', text: '动态2', atMe: undefined, botId: '' });
  advance(3000);
  q.tick();
  const heldBack = flushed.length === 1;
  advance(6000);
  q.tick();
  const ok9 = flushed.length === 2;
  check('动态 limits：改大窗口后按新值判定（保存即生效）', heldBack === true ? ok9 === true : false, `flush 数 ${flushed.length}`);
}

/* ── 10. 静态断言 ────────────────────────────────────────────────────────── */

{
  const bridge = read(path.join(PLUGIN_ROOT, 'lib', 'qq-bridge.js'));
  const bridgeCode = stripComments(bridge);
  const ops = findLogicalOps(bridgeCode);
  check('静态：qq-bridge.js 无 && / || / ?? 残留', ops.length === 0, ops.slice(0, 4).join('；'));
  check('静态：桥运行时接线 createMergeQueue', bridge.includes('createMergeQueue({'), '缺 createMergeQueue 接线');
  check('静态：handleIncoming 走 mergeQueue.push', bridge.includes('mergeQueue.push('), '缺 push 接线');
  check('静态：tick 走 mergeQueue.tick', bridge.includes('mergeQueue.tick()'), '缺 tick 接线');
  check('静态：inFlight 走 mergeQueue.has', bridge.includes('mergeQueue.has(key)'), '缺 has 接线');
  check('静态：composePrompt 原话经 textToLine 收口 + 时间行 + 锚定走关键层 + 派发口径短引用', bridge.includes('return buildPrompt(textToLine(text), { nowLine: buildNowLine(nowState), anchorLine: ANCHOR_REF_LINE, personaLine });') && bridge.includes('const personaLine = dispatchRuleAvailable === false ? DISPATCH_FALLBACK_LINE : DISPATCH_REF_LINE;'), 'composePrompt 语义被改动');
  const client = read(path.join(PLUGIN_ROOT, 'lib', 'client.js'));
  check('静态：设置页有合并等待输入框', client.includes('多条消息合并等待（秒）'), '缺文案');
  check('静态：设置页有最长等待输入框', client.includes('最长等待（秒）'), '缺文案');
  check('静态：设置页保存时换算毫秒', client.includes('mergeWindowMs') ? client.includes('mergeMaxWaitMs') : false, '缺字段');
  const api = read(path.join(PLUGIN_ROOT, 'lib', 'client-api.js'));
  check('静态：端点校验 mergeWindowMs', api.includes("code: 'QQ_BRIDGE_MERGE'"), '缺校验');
  check('静态：GET 回显合并窗口配置', api.includes('mergeWindowMs: cfg.mergeWindowMs'), '缺回显');
  // 无新增逻辑运算符的口径：client.js / client-api.js 存量代码本就含 && / ||（历史约定只约束
  // qq-bridge.js），这里只钉「本次新增的合并窗口相关行」不带任何 && / || / ??。
  const newLinesBad = (code, markers) => {
    const bad = [];
    for (const line of code.split('\n')) {
      let hit = false;
      for (const m of markers) {
        if (line.includes(m) === true) hit = true;
      }
      if (hit === false) continue;
      if (line.includes('&&') === true) bad.push(line.trim().slice(0, 60));
      if (line.includes('||') === true) bad.push(line.trim().slice(0, 60));
      if (line.includes('??') === true) bad.push(line.trim().slice(0, 60));
    }
    return bad;
  };
  const clientBad = newLinesBad(client, ['mergeWindowSec', 'mergeMaxWaitSec', 'mergeWindowMs', 'mergeMaxWaitMs']);
  check('静态：client.js 合并窗口新增行无 && / || / ??', clientBad.length === 0, clientBad.slice(0, 3).join('；'));
  const apiBad = newLinesBad(api, ['mergeWindowMs', 'mergeMaxWaitMs', 'QQ_BRIDGE_MERGE', 'touchesMerge', 'mergeKeys']);
  check('静态：client-api.js 合并窗口新增行无 && / || / ??', apiBad.length === 0, apiBad.slice(0, 3).join('；'));
}

/* ── 汇总 ────────────────────────────────────────────────────────────────── */

const passed = RESULTS.length - failures;
process.stdout.write(`\n合并窗口冒烟：${passed}/${RESULTS.length} 通过\n`);
if (failures > 0) process.exit(1);

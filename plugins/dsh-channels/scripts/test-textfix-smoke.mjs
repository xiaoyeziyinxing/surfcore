#!/usr/bin/env node
/**
 * text 归一 + duplicate prefix route 修复冒烟（plugins/dsh-channels/scripts/test-textfix-smoke.mjs）。
 *
 * 2026-12-05 紧急修：QQ 桥每轮「text.indexOf is not a function」。
 * 崩因：内核对投进会话的文本做 interpolate（text.indexOf），非字符串（Promise/数组/对象）
 * 一到字符串处理层就整轮崩。本次防线：
 *   1. qq-bridge.js 新增 textToLine：数组 join('\n')、undefined/null 空串、其余 String()；
 *      composePrompt / 合并队列 push 两处 / enqueueInbox 收口。
 *   2. host.js：client API register 抛 duplicate prefix route 时幂等跳过，
 *      QQ 桥 / 派发 / 调度器 / 自启巡检照常启动（不再被连累）。
 *
 * 覆盖（纯内存 + 静态断言，不连 SnowLuma、不连 DSH、不碰真实 channels.json）：
 *   1. 合并队列 push 数组 text → flush 后按行拼（旧版会变逗号拼接）
 *   2. 合并队列 字符串续窗再 push 数组 → 三段按行拼
 *   3. 合并队列 push undefined / 对象 text → 不崩，给空串/字符串化
 *   4. 空数组 → 空串（flush 后 entry.text 为 ''）
 *   5. 静态：composePrompt / enqueueInbox / merge push 全部收口到 textToLine
 *   6. 静态：host.js duplicate 分支存在（indexOf('duplicate') 幂等跳过）
 *   7. 静态：两个文件无 && / || / ?? 残留
 *
 * 用法：node plugins/dsh-channels/scripts/test-textfix-smoke.mjs
 * 退出码：0 = 全过；1 = 有失败。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
const LIB = path.join(PLUGIN_ROOT, 'lib');
let failures = 0;

function check(name, ok, detail) {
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
  const patterns = [
    { op: '&&', re: /&&/g },
    { op: '||', re: /\|\|/g },
    { op: '??', re: /\?\?/g },
  ];
  for (const p of patterns) {
    const m = stripComments(code).match(p.re);
    if (m) hits.push(`${p.op} x${m.length}`);
  }
  return hits;
}

/* ── 1~4：createMergeQueue 对非字符串 text 的行为 ─────────────────────────── */

const bridgeUrl = pathToFileURL(path.join(LIB, 'qq-bridge.js')).href;
const bridge = await import(bridgeUrl);
const { createMergeQueue } = bridge;

function makeQueue() {
  const flushed = [];
  const q = createMergeQueue({
    limits: () => ({ windowMs: 6000, maxWaitMs: 20000 }),
    now: () => Date.now(),
    onFlush: (entry) => flushed.push(entry),
  });
  return { q, flushed };
}

{
  const { q, flushed } = makeQueue();
  q.push({ key: 'p1', kind: 'private', targetId: '42', text: ['你好', '帮我看看日志'] });
  q.flushKey('p1');
  const entry = flushed.length === 1 ? flushed[0] : null;
  check('合并 flush 数组 text 按行拼', entry !== null && entry.text === '你好\n帮我看看日志', `text=${JSON.stringify(entry === null ? null : entry.text)}`);
}

{
  const { q, flushed } = makeQueue();
  q.push({ key: 'p2', kind: 'private', targetId: '42', text: 'first' });
  q.push({ key: 'p2', kind: 'private', targetId: '42', text: ['x', 'y'] });
  q.flushKey('p2');
  const entry = flushed.length === 1 ? flushed[0] : null;
  check('字符串续窗再接数组 → 三段按行拼', entry !== null && entry.text === 'first\nx\ny', `text=${JSON.stringify(entry === null ? null : entry.text)}`);
}

{
  const { q, flushed } = makeQueue();
  q.push({ key: 'p3', kind: 'private', targetId: '42', text: undefined });
  q.push({ key: 'p3', kind: 'private', targetId: '42', text: { weird: true } });
  q.flushKey('p3');
  const entry = flushed.length === 1 ? flushed[0] : null;
  const ok = entry !== null && typeof entry.text === 'string';
  check('undefined 与对象 text 不崩且产出字符串', ok, `text=${JSON.stringify(entry === null ? null : entry.text).slice(0, 60)}`);
}

{
  const { q, flushed } = makeQueue();
  q.push({ key: 'p4', kind: 'private', targetId: '42', text: [] });
  q.flushKey('p4');
  const entry = flushed.length === 1 ? flushed[0] : null;
  check('空数组 → 空串', entry !== null && entry.text === '', `text=${JSON.stringify(entry === null ? null : entry.text)}`);
}

/* ── 5：静态断言——四个收口点全部走 textToLine ───────────────────────────── */

const bridgeCode = read(path.join(LIB, 'qq-bridge.js'));
check('qq-bridge 定义 textToLine 助手', /function textToLine\(value\)/.test(bridgeCode));
check('composePrompt 收口 textToLine（数组按行拼、undefined 空串）', /function composePrompt\(key, text\) \{[\s\S]*?buildPrompt\(textToLine\(text\)/.test(bridgeCode));
check('合并队列 push 两处收口 textToLine', (bridgeCode.match(/textToLine\(item\.text\)/g) === null ? 0 : bridgeCode.match(/textToLine\(item\.text\)/g).length) >= 2);
check('enqueueInbox 收口 textToLine', /textToLine\(entry\.text\)\.trim\(\)/.test(bridgeCode));

/* ── 6：静态断言——host.js duplicate 幂等分支 ────────────────────────────── */

const hostCode = read(path.join(LIB, 'host.js'));
check('host.js register 包内层 try 且 duplicate 幂等跳过', /regMsg\.indexOf\('duplicate'\) >= 0/.test(hostCode) === true && /跳过重复注册/.test(hostCode) === true);
check('host.js 非 duplicate 错误仍外抛（保留原语义）', /throw regError;/.test(hostCode));

/* ── 7：无 && / || / ?? 残留（含本次新增代码） ───────────────────────────── */

const bridgeOps = findLogicalOps(bridgeCode);
const hostOps = findLogicalOps(hostCode);
check('qq-bridge.js 无 && / || / ??（注释外）', bridgeOps.length === 0, bridgeOps.join(' '));
check('host.js 无 && / || / ??（注释外）', hostOps.length === 0, hostOps.join(' '));

process.stdout.write(`\n结果：${failures === 0 ? '全过' : `${failures} 项失败`}\n`);
process.exit(failures === 0 ? 0 : 1);

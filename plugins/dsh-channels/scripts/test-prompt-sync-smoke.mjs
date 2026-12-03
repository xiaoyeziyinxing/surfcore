#!/usr/bin/env node
/**
 * 提示词顺序 + 绑定写回冒烟（test-prompt-sync-smoke.mjs）。
 *
 * 背景（2026-12-03）：修两个 bug——
 *   ① src/bridge.js 的 writeChannelBinding / writeGlobalBinding 误用了未定义的
 *      configFile（正确名字是同作用域的 dispatchConfigFile），派发写回绑定一直报
 *      「绑定写回配置失败：configFile is not defined」，绑定永远写不回 config.json。
 *   ② withSlangContext 把【现在】时间戳拼在主人原话**前面**，DSH 会话标题（取首轮
 *      开头）变成时间戳，主人在 GUI 里看不到自己的原话。改成：原话最前 +
 *      「――― 以下为系统上下文（非主人发言）―――」分隔标记包住时间/黑话上下文。
 *
 * 覆盖（纯本地断言，不需要跑着的 DSH、不碰任何配置）：
 *   1. withSlangContext 功能断言：从 bridge.js 抽出真实函数体跑一遍——
 *      原话在最前、标记在其后、【现在】与黑话表都在标记之后、上下文内容不丢
 *   2. writeChannelBinding / writeGlobalBinding 不再引用 configFile（用 dispatchConfigFile）
 *   3. 全文件扫描：每处 configFile 引用向前回溯必须先遇到声明，
 *      跨过函数定义仍未声明即视为裸引用（0 处 = 修复成立）
 *   4. 投递点接线不变：withAlignmentContext(key, withSlangContext(promptText, key)) 共 4 处
 *
 * 用法：node scripts/test-prompt-sync-smoke.mjs
 * 退出码：0 = 全过；1 = 有失败。
 *
 * ## 编码约定
 * 本文件新增代码不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元；
 * 从 bridge.js 原样抽出的函数体只作为数据被求值，其历史写法不参与本约定。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(PLUGIN_ROOT, '..', '..');
const BRIDGE = path.join(REPO_ROOT, 'src', 'bridge.js');
const MARKER = '――― 以下为系统上下文（非主人发言）―――';

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: ok === true, detail: detail ? String(detail) : '' });
  process.stdout.write(`${ok === true ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}\n`);
}

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

function region(text, begin, end) {
  const i = text.indexOf(begin);
  if (i < 0) return '';
  const j = text.indexOf(end, i + begin.length);
  if (j < 0) return '';
  return text.slice(i, j + end.length);
}

function countOf(text, needle) {
  let n = 0;
  let idx = text.indexOf(needle);
  while (idx >= 0) {
    n += 1;
    idx = text.indexOf(needle, idx + needle.length);
  }
  return n;
}

/** 该行是否真的引用了名为 configFile 的变量（dispatchConfigFile 等长名不算）。 */
function refsBareConfigFile(line) {
  const stripped = line.replace(/[\w$]*configFile[\w$]*/g, (m) => (m === 'configFile' ? m : ''));
  return stripped.includes('configFile');
}

const engineBridge = read(BRIDGE);

// ── 1. withSlangContext 功能断言 ─────────────────────────────────────────
{
  const extracted = region(engineBridge, 'function clockPhrase(d) {', 'function withAlignmentContext');
  const cut = extracted.lastIndexOf('function withAlignmentContext');
  const slangSource = cut >= 0 ? extracted.slice(0, cut) : extracted;
  const extractOk = slangSource.includes('function withSlangContext') ? slangSource.includes('function buildNowLine') : false;
  check('从 bridge.js 抽出真实函数体（clockPhrase…withSlangContext）', extractOk, 'src/bridge.js');
  if (extractOk) {
    const promptText = '帮我盯一下沪深300的成交额';
    const stubSlang = { enabled: true };
    const stubSocial = { conversations: { get: () => null } };
    const fakeBlock = '〔黑话表测试条目〕';
    const runWithSlangContext = new Function(
      'cfg',
      'socialV2',
      'slangEntries',
      'buildSlangContext',
      'promptText',
      'key',
      slangSource + '\nreturn withSlangContext(promptText, key);'
    );
    const out = runWithSlangContext(stubSlang, stubSocial, [], () => fakeBlock, promptText, 'private:1427162657');
    const outIsText = typeof out === 'string';
    check('输出是字符串', outIsText, `类型 ${typeof out}`);
    check('原话在最前（startsWith 原话）', outIsText ? out.startsWith(promptText) : false, 'DSH 标题会取到原话');
    const markerIdx = outIsText ? out.indexOf(MARKER) : -1;
    check('分隔标记存在且在原话之后', outIsText ? (markerIdx >= 0 ? markerIdx >= promptText.length : false) : false, MARKER);
    const nowIdx = outIsText ? out.indexOf('【现在】') : -1;
    check('【现在】时间戳仍在（功能未丢）', nowIdx >= 0, `@${nowIdx}`);
    check('【现在】时间戳在标记之后', nowIdx >= 0 ? nowIdx > markerIdx : false, '时间上下文保留');
    check('黑话表块在标记之后', outIsText ? (out.includes(fakeBlock) ? out.indexOf(fakeBlock) > markerIdx : false) : false, '黑话注入保留');
    check('上下文内部顺序保持原样（时间在前、黑话在后）', nowIdx >= 0 ? out.indexOf(fakeBlock) > nowIdx : false, '行为最小变化');
    check('时间硬约束提示仍在', outIsText ? out.includes('时间以这里为准') : false, 'buildNowLine 尾行');
    check('不再以【现在】开头（回归护栏）', outIsText ? out.startsWith('【现在】') === false : false, '旧 bug 不复发');
  }
}

// ── 2. 两个写回函数不再引用 configFile ───────────────────────────────────
{
  const wcb = region(engineBridge, 'function writeChannelBinding(channel, patch) {', 'cfg.socialV2.channelBindings = normalizeChannelBindings(bindings);');
  const wgb = region(engineBridge, 'function writeGlobalBinding(patch, part) {', 'cfg.socialV2.globalBinding = {');
  check('writeChannelBinding 函数块可定位', wcb !== '', 'src/bridge.js');
  check('writeGlobalBinding 函数块可定位', wgb !== '', 'src/bridge.js');
  const wcbBare = wcb.split('dispatchConfigFile').join('').includes('configFile');
  const wgbBare = wgb.split('dispatchConfigFile').join('').includes('configFile');
  check('writeChannelBinding 无 configFile 裸引用', wcbBare === false, '已改用 dispatchConfigFile');
  check('writeChannelBinding 落盘目标为 dispatchConfigFile', wcb.includes('atomicWriteJson(dispatchConfigFile, file)'), '修复点 1');
  check('writeGlobalBinding 无 configFile 裸引用', wgbBare === false, '已改用 dispatchConfigFile');
  check('writeGlobalBinding 落盘目标为 dispatchConfigFile', wgb.includes('atomicWriteJson(dispatchConfigFile, file)'), '修复点 2');
}

// ── 3. 全文件裸引用扫描 ──────────────────────────────────────────────────
{
  const lines = engineBridge.split('\n');
  const fnHead = /^\s*(async )?function [\w$]+\s*\(/;
  const hits = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!refsBareConfigFile(line)) continue;
    if (/const configFile\s*=/.test(line)) continue;
    let declared = false;
    for (let j = i - 1; j >= 0; j -= 1) {
      const prev = lines[j];
      if (/const configFile\s*=/.test(prev)) {
        declared = true;
        break;
      }
      if (fnHead.test(prev)) break;
    }
    if (!declared) hits.push(`第 ${i + 1} 行 ${line.trim().slice(0, 60)}`);
  }
  check('bridge.js 全文件无 configFile 裸引用', hits.length === 0, hits.length === 0 ? '逐处回溯验证 0 处' : hits.join('；'));
}

// ── 4. 投递点接线不变 ────────────────────────────────────────────────────
{
  const callCount = countOf(engineBridge, 'withSlangContext(promptText, key)');
  check('四处投递点都经 withSlangContext（行为一致）', callCount === 4, `命中 ${callCount} 处`);
  check('私聊不再被包一层（对齐层仅群聊注入）', engineBridge.includes("if (!String(key ?? '').startsWith('group:')) return promptText;"), 'withAlignmentContext 私聊直通');
}

const failed = results.filter((row) => !row.ok);
process.stdout.write(`\n${results.length - failed.length}/${results.length} 通过\n`);
if (failed.length > 0) {
  process.stdout.write(`失败 ${failed.length} 项：\n`);
  for (const row of failed) process.stdout.write(`  - ${row.name}${row.detail ? `（${row.detail}）` : ''}\n`);
  process.exit(1);
}
process.exit(0);

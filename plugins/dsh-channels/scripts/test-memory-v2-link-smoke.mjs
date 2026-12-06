#!/usr/bin/env node
/**
 * memory-v2 关联冒烟（test-memory-v2-link-smoke.mjs，2026-12-03）。
 *
 * 2026-12-03 架构独立化 Phase A：被测对象从 surfcore src/memory-v2-bridge.js
 * 改为 dsh-channels lib/memory-v2-link.js（借鉴重写后的自包含实现）。
 *
 * 纯本地断言：不跑 DSH、不碰真实记忆库、不写任何配置。用临时假模块替代
 * dsh-memory-v2/v2.mjs，验证 lib/memory-v2-link.js 的关键契约：
 *   1. 默认 disabled，channels.json 顶层 memoryV2Enabled === true 才开启；
 *   2. disabled 时 buildContext / rememberChat / ensurePersonaKeys 全部降级为空；
 *   3. enabled 时 buildContext 用 recall 的 candidates + 当前心情组成块；
 *   4. keyUsed 时只回键名提示（明文不出）；
 *   5. ensurePersonaKeys 跳过凭据样式内容，且 keyGet 判重不重复写；
 *   6. recall 抛错 / import 失败时降级返回空串，不抛到主链路。
 *
 * 用法：node plugins/dsh-channels/scripts/test-memory-v2-link-smoke.mjs
 * 退出码：0 = 全过；1 = 有失败。
 *
 * ## 编码约定
 * 本文件新增代码不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');
const LINK_FILE = path.join(REPO_ROOT, 'plugins', 'dsh-channels', 'lib', 'memory-v2-link.js');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: ok === true, detail: detail ? String(detail) : '' });
  process.stdout.write(`${ok === true ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}\n`);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memv2-link-smoke-'));
const fakeModule = path.join(tmpDir, 'fake-v2.mjs');
const stateFile = path.join(tmpDir, 'state.json');
const writtenKeysFile = path.join(tmpDir, 'keys.json');
fs.writeFileSync(stateFile, JSON.stringify({ recallShouldThrow: false, keyPutCalls: [] }), 'utf8');
if (!fs.existsSync(writtenKeysFile)) fs.writeFileSync(writtenKeysFile, '[]', 'utf8');

let mode = 'normal';
fs.writeFileSync(fakeModule, `import fs from 'node:fs';
const STATE = ${JSON.stringify(stateFile)};
const KEYS = ${JSON.stringify(writtenKeysFile)};
function read(){ try { return JSON.parse(fs.readFileSync(STATE,'utf8')) } catch { return {} } }
export function extractKeywords(text){ const s = String(text === undefined ? '' : text); return s.split(/[\\s，。！？]+/).filter(Boolean).slice(0,12) }
export function createV2Memory(){
  return {
    recall(query, opts){
      const s = read();
      globalThis.__MEMV2_LAST_OPTS__ = opts;
      if (s.recallShouldThrow === true) throw new Error('fake recall exploded');
      if (globalThis.__MEMV2_MODE__ === 'key-only') {
        return { candidates: [], keyUsed: true, memory: { text: '（关键层有匹配项：键名「persona:zixuan」，请用 v2_key_get 取值；明文不随召回返回）' } };
      }
      const many = [];
      for (let i = 0; i < 12; i += 1) {
        many.push({ text: '第' + i + '条关于小叶子的聊天记忆：喜欢短句和语音，关注仙人球。', domain: 'emotional', tier: i % 2 === 0 ? 'shallow' : 'surface' });
      }
      return {
        candidates: many,
        keyUsed: false,
        currentMood: opts.currentMood,
        seenOpts: opts,
      };
    },
    write(a){ return { ok: true, written: a } },
    writeMood(a){ return { ok: true, moodWritten: a } },
    keyGet(key){ const all = JSON.parse(fs.readFileSync(KEYS,'utf8')); return all.includes(key) ? { text: key + ': 已存在' } : null },
    keyPut(key, value){ const all = JSON.parse(fs.readFileSync(KEYS,'utf8')); if (!all.includes(key)) all.push(key); fs.writeFileSync(KEYS, JSON.stringify(all), 'utf8'); return { ok: true } },
  };
}
`, 'utf8');

// dsh-channels 自己的情绪状态（Phase A）：用 env 指到临时文件，先写好再 import
// （EMOTION_FILE 在模块加载时定型）。
process.env.SURFCORE_CHANNELS_EMOTION_FILE = path.join(tmpDir, 'emotion.json');
fs.writeFileSync(process.env.SURFCORE_CHANNELS_EMOTION_FILE, JSON.stringify({ current: { mood: '傲娇', intensity: 0.7, source: 'manual', text: '哼', updatedAt: Date.now() }, history: [] }), 'utf8');
const { createMemoryV2Link } = await import(pathToFileURL(LINK_FILE).href);

const modulePath = fakeModule;
const dataDir = path.join(tmpDir, 'memory-v2');
function makeConfig(enabled) {
  return { memoryV2Enabled: enabled, memoryV2: { v2ModulePath: modulePath, v2DataDir: dataDir } };
}

// ── 1. 开关：默认关闭 ────────────────────────────────────────────────────
const disabled = createMemoryV2Link({ config: {}, log: () => {} });
check('默认 enabled=false', disabled.enabled === false, '未配置 memoryV2Enabled');
check('显式 enabled=true 才开启', createMemoryV2Link({ config: makeConfig(true) }).enabled === true, 'channels.json 顶层 memoryV2Enabled');

// ── 2. disabled 时所有方法降级为空 ───────────────────────────────────────
const offCtx = await disabled.buildContext({ text: '小叶子今天怎么样', key: 'private:1', sessionId: 's1' });
check('disabled → buildContext 返回空串', offCtx === '', JSON.stringify(offCtx));
const offRemember = await disabled.rememberChat({ text: '哼，才不是担心你', sessionId: 's1' });
check('disabled → rememberChat 返回 false', offRemember === false, JSON.stringify(offRemember));
const offKeys = await disabled.ensurePersonaKeys({ personaText: '主人是重要的人', characterId: 'zixuan' });
check('disabled → ensurePersonaKeys 不写任何 key', offKeys.written === 0, JSON.stringify(offKeys));

// ── 3. enabled → 召回块格式 ──────────────────────────────────────────────
const link = createMemoryV2Link({ config: makeConfig(true), log: () => {} });
const ctx = await link.buildContext({ text: '小叶子养仙人球的事', key: 'private:1', sessionId: 's1' });
check('enabled → buildContext 返回字符串', typeof ctx === 'string' ? ctx.length > 0 : false, `长度 ${ctx.length}`);
check('召回块带非主人发言标记', ctx.includes('――― 记忆关联（自动召回，非主人发言）―――'), '上下文头');
check('召回块带当前心情（傲娇/0.7）', ctx.includes('当前心情：傲娇（0.7）'), '来自本插件 emotion-state');
check('召回块含候选记忆（放宽到 140 字）', ctx.includes('- 第0条关于小叶子的聊天记忆'), 'candidate.text');
check('候选标注 domain/tier', ctx.includes('（emotional/shallow）'), 'domain/tier');
const seenOpts = globalThis.__MEMV2_LAST_OPTS__ ? globalThis.__MEMV2_LAST_OPTS__ : {};
check('recall 入参 topN 放宽到 10', seenOpts.topN === 10, `topN=${seenOpts.topN}`);
check('recall 入参 perTier 放宽到 3', seenOpts.perTier === 3, `perTier=${seenOpts.perTier}`);
const memLines = ctx.split('\n').filter((x) => x.startsWith('- '));
check('多条候选时 buildContext 输出条数 > 3', memLines.length > 3, `条数=${memLines.length}`);
check('输出条数不超过 topN=10', memLines.length <= 10, `条数=${memLines.length}`);
check('总字数在预算内（≤1500）', ctx.length <= 1500, `长度=${ctx.length}`);
check('每条候选 ≤140 字 + 标注', memLines.every((x) => x.length <= 140 + 30), `最长=${Math.max.apply(null, memLines.map((x) => x.length))}`);
if (ctx.length > 0) process.stdout.write('  召回块预览：\n' + ctx.split('\n').map((x) => '    ' + x).join('\n') + '\n');

// ── 4. keyUsed 只回键名 ──────────────────────────────────────────────────
globalThis.__MEMV2_MODE__ = 'key-only';
const keyCtx = await link.buildContext({ text: '人格是什么', key: 'private:1', sessionId: 's1' });
check('keyUsed → 只回键名提示', keyCtx.includes('v2_key_get') ? keyCtx.includes('persona:zixuan') : false, '明文不返回');
globalThis.__MEMV2_MODE__ = 'normal';

// ── 5. ensurePersonaKeys：稳定文本写入 / 凭据跳过 / 判重 ──────────────────
fs.writeFileSync(writtenKeysFile, '[]', 'utf8');
const persona = [
  '名字：紫轩',
  '说话风格：日常短句，带点小别扭',
  '关系定位：和小叶子是相处很久的伴侣',
  '硬性红线：对外不说主人的个人信息和经历',
  'api_key: sk-abcdefghijklmnopqrstuvwxyz123456 这是凭据必须跳过',
  '配置文件在 C:\\Users\\18109\\.dsh\\config.json 这是路径必须跳过',
].join('\n');
const keyResult = await link.ensurePersonaKeys({ personaText: persona, characterId: 'zixuan' });
check('人格稳定文本写入关键层', keyResult.written >= 4, `写入 ${keyResult.written} 条`);
check('凭据样式内容被跳过', keyResult.skipped >= 2, `跳过 ${keyResult.skipped} 条`);
const stored = JSON.parse(fs.readFileSync(writtenKeysFile, 'utf8'));
check('凭据/路径未进入 key 列表', stored.every((k) => (k.indexOf('api_key') < 0 ? (k.indexOf('config.json') < 0) : false)), `共 ${stored.length} 个 key`);
const again = await link.ensurePersonaKeys({ personaText: persona, characterId: 'zixuan' });
check('keyGet 判重：重跑不再写', again.written === 0, `重跑写入 ${again.written} 条`);

// ── 6. recall 抛错 / 模块不存在 → 降级空串 ────────────────────────────────
const s = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
s.recallShouldThrow = true;
fs.writeFileSync(stateFile, JSON.stringify(s), 'utf8');
const failCtx = await link.buildContext({ text: '随便问一句', key: 'private:1', sessionId: 's2' });
check('recall 抛错 → buildContext 降级空串', failCtx === '', JSON.stringify(failCtx));
s.recallShouldThrow = false;
fs.writeFileSync(stateFile, JSON.stringify(s), 'utf8');

const missing = createMemoryV2Link({
  config: { memoryV2Enabled: true, memoryV2: { v2ModulePath: path.join(tmpDir, 'nope.mjs'), v2DataDir: dataDir } },
  log: () => {},
});
const missingCtx = await missing.buildContext({ text: '随便问一句', key: 'private:1', sessionId: 's3' });
check('模块 import 失败 → buildContext 降级空串', missingCtx === '', JSON.stringify(missingCtx));
const missingRemember = await missing.rememberChat({ text: '测试一下', sessionId: 's3' });
check('模块 import 失败 → rememberChat 返回 false', missingRemember === false, JSON.stringify(missingRemember));

fs.rmSync(tmpDir, { recursive: true, force: true });

const failed = results.filter((row) => !row.ok);
process.stdout.write(`\n${results.length - failed.length}/${results.length} 通过\n`);
if (failed.length > 0) {
  process.stdout.write(`失败 ${failed.length} 项：\n`);
  for (const row of failed) process.stdout.write(`  - ${row.name}${row.detail ? `（${row.detail}）` : ''}\n`);
  process.exit(1);
}
process.exit(0);

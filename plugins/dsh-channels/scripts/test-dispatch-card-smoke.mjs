#!/usr/bin/env node
/**
 * 「任务派发」卡片搬家冒烟脚本（scripts/test-dispatch-card-smoke.mjs）。
 *
 * 背景（2026-12-03）：「任务派发」设置卡片从 surfcore 设置页搬到 Channels 页
 * （本插件 dsh-channels）。引擎仍在 surfcore——QQ 消息是 surfcore 的 bridge 收的，
 * 派发钩子必须挂在那边；两个插件由同一个 DSH web server 提供、同源，
 * 所以 Channels 前端直接 fetch /dsh-surfcore/api/dispatch，不产生跨包 import。
 *
 * 覆盖（纯静态断言，不需要跑着的 DSH、不碰任何配置）：
 *   1. DispatchCard 组件存在
 *   2. 三个页签各挂一次（qq / bili / douyin）
 *   3. fetch 路径是 /dsh-surfcore/api/dispatch，不是 /dsh-channels/api
 *   4. 新增/改动代码里没有 && / || / ?? 残留
 *   5. surfcore 侧已无 DispatchCard（搬干净了）
 *   6. surfcore 的 /dispatch 端点：GET 读绑定 + set-binding / reset-binding 都在
 *   7. 绑定只回显四个已知字段（不回显 token / cookie）
 *   8. 引擎（src/task-dispatch.js + src/bridge.js）没被搬走
 *
 * 用法：node scripts/test-dispatch-card-smoke.mjs
 * 退出码：0 = 全过；1 = 有失败。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(PLUGIN_ROOT, '..', '..');
const CHANNELS_CLIENT = path.join(PLUGIN_ROOT, 'lib', 'client.js');
const SURFCORE_INDEX = path.join(PLUGIN_ROOT, '..', 'surfcore', 'lib', 'index.js');
const SURFCORE_CLIENT = path.join(PLUGIN_ROOT, '..', 'surfcore', 'lib', 'client.js');
const ENGINE_BRIDGE = path.join(REPO_ROOT, 'src', 'bridge.js');
const ENGINE_DISPATCH = path.join(REPO_ROOT, 'src', 'task-dispatch.js');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: ok === true, detail: detail ? String(detail) : '' });
  process.stdout.write(`${ok === true ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}\n`);
}

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

/** 取两个标记之间的代码块；标记缺失返回空串。 */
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

/** 去掉注释再扫逻辑与/或：注释里提一句「不用 &&」不算残留。 */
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

const channelsClient = read(CHANNELS_CLIENT);
const surfcoreIndex = read(SURFCORE_INDEX);
const surfcoreClient = read(SURFCORE_CLIENT);
const cardRegion = region(channelsClient, '// dispatch-card:begin', '// dispatch-card:end');
const handlerRegion = region(surfcoreIndex, '// dispatch-handler:begin', '// dispatch-handler:end');

// ── 1. 组件存在 ──────────────────────────────────────────────────────────
check('DispatchCard 组件存在', channelsClient.includes('function DispatchCard({ channel })'), 'lib/client.js');
check('卡片代码块标记完整', cardRegion !== '', 'dispatch-card:begin / :end');

// ── 2. 三处挂载点 ────────────────────────────────────────────────────────
for (const channel of ['qq', 'bili', 'douyin']) {
  const needle = `h(DispatchCard, { channel: "${channel}" })`;
  const hits = countOf(channelsClient, needle);
  check(`${channel} 页签挂载 DispatchCard`, hits === 1, `命中 ${hits} 次`);
}

// ── 3. fetch 路径 ────────────────────────────────────────────────────────
const cardCode = stripComments(cardRegion);
check('fetch 指向 surfcore 接口', cardCode.includes('"/dsh-surfcore/api/dispatch"'), '/dsh-surfcore/api/dispatch');
check('fetch 用的是常量而不是拼路径', cardCode.includes('fetch(DISPATCH_API'), 'fetch(DISPATCH_API, init)');
check('卡片代码没有 /dsh-channels/api 前缀', !cardCode.includes('/dsh-channels/api'), '代码里未出现');
check('dsh-channels 仍零跨包依赖', !/from\s+['"][^'"]*surfcore/.test(channelsClient), '未 import surfcore');

// ── 4. 逻辑与/或残留 ─────────────────────────────────────────────────────
const cardHits = findLogicalOps(stripComments(cardRegion));
check('新增卡片代码无 && / || / ??', cardHits.length === 0, cardHits.length === 0 ? '0 处' : cardHits.join('、'));
const handlerHits = findLogicalOps(stripComments(handlerRegion));
check('新增接口代码无 && / || / ??', handlerHits.length === 0, handlerHits.length === 0 ? '0 处' : handlerHits.join('、'));

// ── 5. surfcore 侧已清理 ────────────────────────────────────────────────
check('surfcore 侧已移除 DispatchCard', !surfcoreClient.includes('DispatchCard'), 'plugins/surfcore/lib/client.js');

// ── 6. 接口动作齐全 ──────────────────────────────────────────────────────
check('dispatch 端点支持 GET 读绑定', handlerRegion.includes("req.method === 'GET'"), 'GET');
check('dispatch 端点支持 set-binding', handlerRegion.includes("'set-binding'"), 'set-binding');
check('dispatch 端点保留 reset-binding', handlerRegion.includes("'reset-binding'"), 'reset-binding');
const patchHasPath = handlerRegion.includes('patchObj.workspacePath');
const patchHasEnabled = handlerRegion.includes('patchObj.dispatchEnabled');
const patchOk = patchHasPath ? patchHasEnabled : false;
check('set-binding 只认 workspacePath / dispatchEnabled', patchOk === true, '两个字段');

// ── 7. 不回显凭据 ────────────────────────────────────────────────────────
const normRegion = region(handlerRegion, 'function normalizeChannelBindings', 'return out;');
const wantFields = ['workspacePath', 'workspaceId', 'sessionId', 'dispatchEnabled'];
const missingFields = wantFields.filter((field) => !normRegion.includes(field));
check('绑定字段齐全', missingFields.length === 0, missingFields.length === 0 ? wantFields.join(' / ') : `缺 ${missingFields.join('、')}`);
const secretWords = ['token', 'cookie', 'secret', 'password', 'sessdata'];
const secretHits = secretWords.filter((word) => normRegion.toLowerCase().includes(word));
check('GET 绑定不回显凭据', secretHits.length === 0, secretHits.length === 0 ? '无 token/cookie 字段' : secretHits.join('、'));

// ── 8. 引擎没被搬走 ─────────────────────────────────────────────────────
const engineBridge = read(ENGINE_BRIDGE);
const engineDispatch = read(ENGINE_DISPATCH);
const bridgeIntact = engineBridge.includes('maybeDispatch') ? engineBridge.includes('channelBindings') : false;
const dispatchIntact = engineDispatch.includes('dispatchEnabled') ? engineDispatch.includes('readBinding') : false;
check('派发引擎仍在 src/bridge.js', bridgeIntact === true, 'src/bridge.js');
check('派发引擎仍在 src/task-dispatch.js', dispatchIntact === true, 'src/task-dispatch.js');

const failed = results.filter((row) => !row.ok);
process.stdout.write(`\n${results.length - failed.length}/${results.length} 通过\n`);
if (failed.length > 0) {
  process.stdout.write(`失败 ${failed.length} 项：\n`);
  for (const row of failed) process.stdout.write(`  - ${row.name}${row.detail ? `（${row.detail}）` : ''}\n`);
  process.exit(1);
}
process.exit(0);

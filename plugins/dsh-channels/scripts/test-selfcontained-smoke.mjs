#!/usr/bin/env node
/**
 * 架构独立化冒烟（test-selfcontained-smoke.mjs，2026-12-03 Phase A+B）。
 *
 * 钉住 Phase A+B 的五类契约，全部纯本地（临时 channels.json / 临时情绪文件 /
 * 假 v2 模块，不跑 DSH、不碰真实记忆库）：
 *   1. memory-v2-link.js：disabled 时 buildContext / rememberChat 全部降级为空；
 *   2. 端点结构：起真 createChannelsApiHandler 的 HTTP 回环，验证
 *      GET/POST /memory-v2、POST /memory-v2/context、POST /memory-v2/remember、
 *      GET/POST /emotion 的返回形状与开关落 channels.json（memoryV2Enabled）；
 *   3. 前端卡片：client.js 的 EMOTION_API / MEMORY_V2_API fetch /dsh-channels/api，
 *      不再 fetch /dsh-surfcore/api（派发接口 /dispatch 属 Phase C，保留不算失败）；
 *   4. bridge.js：无 createMemoryV2Bridge / memory-v2-bridge import，有
 *      callChannelsApi 三处回调，src/memory-v2-bridge.js 文件已删，
 *      src/emotion-state.js 保留（语音用轻量副本）；
 *   5. 零跨包依赖：dsh-channels 两个新模块不 import surfcore 任何路径；
 *      情绪触发词/映射表与 surfcore 版逐项一致（双副本等价锚点）。
 *
 * 用法：node plugins/dsh-channels/scripts/test-selfcontained-smoke.mjs
 * 退出码：0 = 全过；1 = 有失败。
 *
 * ## 编码约定
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');
const LINK_FILE = path.join(REPO_ROOT, 'plugins', 'dsh-channels', 'lib', 'memory-v2-link.js');
const EMO_FILE = path.join(REPO_ROOT, 'plugins', 'dsh-channels', 'lib', 'emotion-state.js');
const CLIENT_FILE = path.join(REPO_ROOT, 'plugins', 'dsh-channels', 'lib', 'client.js');
const CLIENT_API_FILE = path.join(REPO_ROOT, 'plugins', 'dsh-channels', 'lib', 'client-api.js');
const BRIDGE_FILE = path.join(REPO_ROOT, 'src', 'bridge.js');
const OLD_BRIDGE_FILE = path.join(REPO_ROOT, 'src', 'memory-v2-bridge.js');
const SURF_EMO_FILE = path.join(REPO_ROOT, 'src', 'emotion-state.js');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: ok === true, detail: detail ? String(detail) : '' });
  process.stdout.write(`${ok === true ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}\n`);
}

/* ── 准备：临时目录 + 假 v2 模块 + 临时配置/情绪文件 ─────────────────────── */
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'selfcontained-smoke-'));
const fakeModule = path.join(tmpDir, 'fake-v2.mjs');
const keysFile = path.join(tmpDir, 'keys.json');
const emoFile = path.join(tmpDir, 'channels-emotion.json');
const channelsFile = path.join(tmpDir, 'channels.json');
fs.writeFileSync(keysFile, '[]', 'utf8');
fs.writeFileSync(fakeModule, `import fs from 'node:fs';
const KEYS = ${JSON.stringify(keysFile)};
export function extractKeywords(text){ const s = String(text === undefined ? '' : text); return s.split(/[\\s，。！？]+/).filter(Boolean).slice(0,12) }
export function createV2Memory(){
  return {
    recall(){ return { candidates: [ { text: '小叶子喜欢短句和语音', domain: 'emotional', tier: 'surface' } ], keyUsed: false } },
    write(){ return { ok: true } },
    writeMood(){ return { ok: true } },
    keyGet(key){ const all = JSON.parse(fs.readFileSync(KEYS,'utf8')); return all.includes(key) ? { text: key } : null },
    keyPut(key){ const all = JSON.parse(fs.readFileSync(KEYS,'utf8')); if (!all.includes(key)) all.push(key); fs.writeFileSync(KEYS, JSON.stringify(all), 'utf8'); return { ok: true } },
  };
}
`, 'utf8');

// env 先定，再 import（EMOTION_FILE 在模块加载时定型）。
process.env.SURFCORE_CHANNELS_EMOTION_FILE = emoFile;
fs.writeFileSync(emoFile, JSON.stringify({ current: null, history: [] }), 'utf8');
process.env.SURFCORE_CHANNELS = channelsFile;
fs.writeFileSync(channelsFile, JSON.stringify({
  owner: { qq: '1427162657' },
  memoryV2Enabled: false,
  memoryV2: { v2ModulePath: fakeModule, v2DataDir: path.join(tmpDir, 'memory-v2') },
}, null, 2), 'utf8');

/* ── 1. memory-v2-link disabled 降级 ────────────────────────────────────── */
const { createMemoryV2Link } = await import(pathToFileURL(LINK_FILE).href);
const off = createMemoryV2Link({ config: {}, log: () => {} });
const offCtx = await off.buildContext({ text: '小叶子今天怎么样', sessionId: 's1' });
check('link disabled → buildContext 空串', offCtx === '', JSON.stringify(offCtx));
const offRemember = await off.rememberChat({ text: '测试', sessionId: 's1' });
check('link disabled → rememberChat false', offRemember === false, JSON.stringify(offRemember));
check('link disabled → enabled=false', off.enabled === false, '');

/* ── 2. 端点结构（真 handler + HTTP 回环）────────────────────────────────── */
const { createChannelsApiHandler } = await import('../lib/client-api.js');
const { isLoopbackReq, sameOrigin } = await import('../lib/http-guard-lite.js');
const server = http.createServer(createChannelsApiHandler({ isLoopback: isLoopbackReq, sameOrigin }));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

async function call(method, p, body) {
  const headers = { accept: 'application/json' };
  if (method !== 'GET') headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${p}`, {
    method,
    headers,
    body: method === 'GET' ? undefined : JSON.stringify(body ? body : {}),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = null; }
  return { status: res.status, data };
}

// GET /memory-v2（disabled）→ { ok, enabled:false, module, moduleFound, v2Stats:null, note }
const g1 = await call('GET', '/memory-v2');
check('GET /memory-v2 200', g1.status === 200, `HTTP ${g1.status}`);
check('GET /memory-v2 ok:true + enabled:false', g1.data ? (g1.data.ok === true ? (g1.data.enabled === false ? true : false) : false) : false, JSON.stringify(g1.data ? { ok: g1.data.ok, enabled: g1.data.enabled } : null));
check('GET /memory-v2 带 module/moduleFound/v2Stats', g1.data ? (typeof g1.data.module === 'string' ? (typeof g1.data.moduleFound === 'boolean' ? ('v2Stats' in g1.data) : false) : false) : false, '响应结构齐全');
check('module 已脱敏（无明文家目录）', g1.data ? String(g1.data.module).indexOf('C:') < 0 : false, String(g1.data ? g1.data.module : ''));

// POST /memory-v2/context（disabled）→ { ok, context:'', enabled:false, reason:'disabled' }
const c0 = await call('POST', '/memory-v2/context', { text: '小叶子养仙人球', key: 'private:1', sessionId: 's1' });
check('POST /memory-v2/context（关）context 空串', c0.data ? (c0.data.ok === true ? (c0.data.context === '' ? (c0.data.reason === 'disabled') : false) : false) : false, JSON.stringify(c0.data));
const r0 = await call('POST', '/memory-v2/remember', { text: '哼，才不是担心你', mood: '傲娇', intensity: 0.7, sessionId: 's1' });
check('POST /memory-v2/remember（关）saved:false', r0.data ? (r0.data.ok === true ? (r0.data.saved === false ? (r0.data.reason === 'disabled') : false) : false) : false, JSON.stringify(r0.data));

// 开开关 → enabled 时 context 有内容、remember 落 saved:true（走假模块）
const p1 = await call('POST', '/memory-v2', { action: 'set', enabled: true });
check('POST /memory-v2 set ok:true + enabled:true', p1.data ? (p1.data.ok === true ? (p1.data.enabled === true) : false) : false, JSON.stringify(p1.data ? { ok: p1.data.ok, enabled: p1.data.enabled } : null));
const diskCfg = JSON.parse(fs.readFileSync(channelsFile, 'utf8'));
check('开关写进 channels.json（memoryV2Enabled）', diskCfg.memoryV2Enabled === true, 'Phase A 落点');
const c1 = await call('POST', '/memory-v2/context', { text: '小叶子喜欢什么样的回复', key: 'private:1', sessionId: 's1' });
check('POST /memory-v2/context（开）ok:true', c1.data ? c1.data.ok === true : false, JSON.stringify(c1.data));
check('context 是字符串且含召回块头', c1.data ? (typeof c1.data.context === 'string' ? c1.data.context.includes('记忆关联') : false) : false, 'buildContext 产物');
const r1 = await call('POST', '/memory-v2/remember', { text: '小叶子说今天好累', mood: '疲惫', intensity: 0.6, sessionId: 's1' });
check('POST /memory-v2/remember（开）saved:true', r1.data ? (r1.data.ok === true ? (r1.data.saved === true) : false) : false, JSON.stringify(r1.data));
const g2 = await call('GET', '/memory-v2');
check('GET /memory-v2（开）enabled:true', g2.data ? g2.data.enabled === true : false, JSON.stringify(g2.data ? g2.data.enabled : null));

// POST /memory-v2 参数校验（失败路径可见）
const pBad = await call('POST', '/memory-v2', { action: 'set' });
check('POST /memory-v2 缺 enabled → 400 + code + hint', pBad.status === 400 ? (pBad.data ? (Boolean(pBad.data.code) ? Boolean(pBad.data.hint) : false) : false) : false, JSON.stringify(pBad.data ? pBad.data.code : null));

// /emotion 语义沿用旧 surfcore 版：GET 结构、POST set、POST clear、坏 action 400
const e0 = await call('GET', '/emotion');
check('GET /emotion 200 + current:null', e0.data ? (e0.data.ok === true ? (e0.data.current === null ? (Array.isArray(e0.data.knownMoods) ? ('styleId' in e0.data) : false) : false) : false) : false, '结构 { current, history, knownMoods, styleId }');
const e1 = await call('POST', '/emotion', { action: 'set', mood: '开心', intensity: 0.8, text: '手动设置（冒烟）' });
check('POST /emotion set ok:true', e1.data ? (e1.data.ok === true ? (e1.data.current ? (e1.data.current.mood === '开心' ? (e1.data.current.source === 'manual') : false) : false) : false) : false, JSON.stringify(e1.data ? e1.data.current : null));
const e2 = await call('GET', '/emotion');
check('GET /emotion 回读 current + styleId', e2.data ? (e2.data.current ? (e2.data.current.mood === '开心' ? (e2.data.styleId === 'excited') : false) : false) : false, `styleId=${e2.data ? e2.data.styleId : ''}`);
const e3 = await call('POST', '/emotion', { action: 'set', mood: '疲惫', source: 'auto-turn' });
check('POST /emotion 接受 source:auto-turn（桥接推送语义）', e3.data ? (e3.data.current ? e3.data.current.source === 'auto-turn' : false) : false, JSON.stringify(e3.data ? e3.data.current : null));
const e4 = await call('POST', '/emotion', { action: 'clear' });
check('POST /emotion clear ok:true', e4.data ? (e4.data.ok === true ? e4.data.action === 'clear' : false) : false, JSON.stringify(e4.data ? e4.data.action : null));
const e5 = await call('POST', '/emotion', { action: 'nope' });
check('POST /emotion 坏 action → 400 + code + hint', e5.status === 400 ? (e5.data ? (Boolean(e5.data.code) ? Boolean(e5.data.hint) : false) : false) : false, JSON.stringify(e5.data ? e5.data.code : null));
const e6 = await call('POST', '/emotion', { action: 'set' });
check('POST /emotion 空 mood → 400 + code（EMOTION_BAD_INPUT）', e6.status === 400 ? (e6.data ? e6.data.code === 'EMOTION_BAD_INPUT' : false) : false, JSON.stringify(e6.data ? e6.data.code : null));
const cBad = await call('POST', '/memory-v2/context', { text: '   ' });
check('POST /memory-v2/context 空文本 → context 空串', cBad.data ? (cBad.data.ok === true ? (cBad.data.context === '' ? cBad.data.reason === 'empty-text' : false) : false) : false, JSON.stringify(cBad.data ? cBad.data.reason : null));
server.close();

/* ── 3. 前端卡片 fetch 目标 ─────────────────────────────────────────────── */
const clientSrc = fs.readFileSync(CLIENT_FILE, 'utf8');
check('EMOTION_API 指向 /dsh-channels/api/emotion', clientSrc.includes('const EMOTION_API = "/dsh-channels/api/emotion"'), 'Phase A 改点');
check('MEMORY_V2_API 指向 /dsh-channels/api/memory-v2', clientSrc.includes('const MEMORY_V2_API = "/dsh-channels/api/memory-v2"'), 'Phase A 改点');
check('client.js 不再 fetch /dsh-surfcore/api/emotion', clientSrc.indexOf('/dsh-surfcore/api/emotion') < 0, '旧端点已删');
check('client.js 不再 fetch /dsh-surfcore/api/memory-v2', clientSrc.indexOf('/dsh-surfcore/api/memory-v2') < 0, '旧端点已删');
check('DISPATCH_API 指向 /dsh-channels/api/dispatch（Phase C）', clientSrc.includes('const DISPATCH_API = "/dsh-channels/api/dispatch"'), '派发卡也归本插件');
check('client.js 不再 fetch /dsh-surfcore/api/dispatch', clientSrc.indexOf('/dsh-surfcore/api/dispatch') < 0, '旧端点已删');

/* ── 4. bridge.js：无 import、走 HTTP 回调 ──────────────────────────────── */
const bridgeSrc = fs.readFileSync(BRIDGE_FILE, 'utf8');
check('bridge.js 无 createMemoryV2Bridge', bridgeSrc.indexOf('createMemoryV2Bridge') < 0, 'import 已删');
check('bridge.js 无 memory-v2-bridge 引用', bridgeSrc.indexOf('memory-v2-bridge') < 0, '模块引用清干净');
check('bridge.js 有 callChannelsApi /memory-v2/context 回调', bridgeSrc.includes("callChannelsApi('/memory-v2/context'"), 'buildContext 注入点');
check('bridge.js 有 callChannelsApi /memory-v2/remember 回调', bridgeSrc.includes("callChannelsApi('/memory-v2/remember'"), 'rememberChat 写入点');
check('bridge.js 有 /emotion auto-turn 推送', bridgeSrc.includes("callChannelsApi('/emotion'"), '情绪以 dsh-channels 为准');
check('bridge.js 保留语音用 recordEmotion/currentEmotion（轻量副本）', bridgeSrc.includes("from './emotion-state.js'"), '语音链路高频本地读');
check('src/memory-v2-bridge.js 已删除', fs.existsSync(OLD_BRIDGE_FILE) === false, '被 dsh-channels 版取代');
check('src/emotion-state.js 保留（语音用）', fs.existsSync(SURF_EMO_FILE) === true, '分工：surfcore 情绪副本只服务语音');

/* ── 4b. Phase C：派发引擎已搬走，桥接只剩回调与回报 ─────────────────────── */
check('bridge.js 无 createTaskDispatcher', bridgeSrc.indexOf('createTaskDispatcher') < 0, '引擎主权已移交 dsh-channels');
check('bridge.js 无 task-dispatch import', bridgeSrc.indexOf("from './task-dispatch.js'") < 0, 'src/task-dispatch.js 已隔离删除');
check('src/task-dispatch.js 已删除', fs.existsSync(path.join(REPO_ROOT, 'src', 'task-dispatch.js')) === false, 'dsh-channels 版取代');
check('bridge.js maybeDispatch 走 try-dispatch 回调', bridgeSrc.includes("callChannelsApi('/dispatch', { action: 'try-dispatch'"), 'Phase C 判定链在 dsh-channels');
check('bridge.js 有绑定开关缓存刷新', bridgeSrc.includes('refreshBindingsCache') ? bridgeSrc.includes('bindingsCache.flags') : false, '60 秒从 GET /dispatch 拉');
check('bridge.js readChatBinding 缓存优先', bridgeSrc.includes('const cached = bindingsCache.chat;'), 'chat 段数据源随迁');
check('bridge.js 有 /api/dispatch-report 回报端点', bridgeSrc.includes("'/api/dispatch-report'"), 'QQ 私信只由桥接发');
check('dsh-channels 新增 lib/task-dispatch.js + lib/dispatch-service.js', fs.existsSync(path.join(REPO_ROOT, 'plugins', 'dsh-channels', 'lib', 'task-dispatch.js')) === true ? (fs.existsSync(path.join(REPO_ROOT, 'plugins', 'dsh-channels', 'lib', 'dispatch-service.js')) === true) : false, 'Phase C 新文件');

/* ── 5. 零跨包依赖 + 双副本等价 ─────────────────────────────────────────── */
const linkSrc = fs.readFileSync(LINK_FILE, 'utf8');
const emoSrc = fs.readFileSync(EMO_FILE, 'utf8');
const CROSS_RE = /from\s+['"][^'"]*surfcore[\w/.-]*['"]/;
check('memory-v2-link.js 不 import surfcore', CROSS_RE.test(linkSrc) === false, '只 fetch，不跨包');
check('emotion-state.js 不 import surfcore', CROSS_RE.test(emoSrc) === false, '本包自包含');
check('client-api.js 两个新模块 import 就位', fs.readFileSync(CLIENT_API_FILE, 'utf8').includes("from './memory-v2-link.js'") ? (fs.readFileSync(CLIENT_API_FILE, 'utf8').includes("from './emotion-state.js'") ? true : false) : false, '端点接线');

const surfEmo = await import(pathToFileURL(SURF_EMO_FILE).href);
const chanEmo = await import(pathToFileURL(EMO_FILE).href);
const EMOTION_CASES = [
  ['今天好耶，笑死我了', '开心'],
  ['哼，谁要理你', '傲娇'],
  ['烦死了，讨厌这样', '生气'],
  ['好累啊，困死了', '疲惫'],
  ['算了，随缘吧', '无奈'],
  ['谢谢你，好暖', '感动'],
  ['呜呜呜，太委屈了', '委屈'],
  ['这是一句普通的话。', '平静'],
];
let autoSame = true;
let autoDiff = '';
for (const [text, expected] of EMOTION_CASES) {
  const a = surfEmo.autoEmotionFromText(text);
  const b = chanEmo.autoEmotionFromText(text);
  if (a.mood !== expected ? true : (b.mood !== expected ? true : (a.intensity !== b.intensity))) {
    autoSame = false;
    autoDiff = `「${text}」surf=${a.mood}/${a.intensity} channels=${b.mood}/${b.intensity}`;
    break;
  }
}
check('autoEmotionFromText 双副本逐项一致', autoSame === true, autoDiff);
const MOOD_CASES = ['开心', '满足', '平静', '生气', '无奈', '疲惫', '难过', '委屈', '感动', '想他', '傲娇', '别扭', '害羞', '撒娇', '粘人', '紧张', '哽咽', '敷衍', '慵懒', '神秘', '冷静'];
let mapSame = true;
let mapDiff = '';
for (const mood of MOOD_CASES) {
  const a = surfEmo.moodToStyleId(mood);
  const b = chanEmo.moodToStyleId(mood);
  if (a !== b) {
    mapSame = false;
    mapDiff = `${mood}: surf=${a} channels=${b}`;
    break;
  }
}
check('moodToStyleId 双副本映射一致（语音风格对齐）', mapSame === true, mapDiff);

fs.rmSync(tmpDir, { recursive: true, force: true });

const failed = results.filter((row) => !row.ok);
process.stdout.write(`\n${results.length - failed.length}/${results.length} 通过\n`);
if (failed.length > 0) {
  process.stdout.write(`失败 ${failed.length} 项：\n`);
  for (const row of failed) process.stdout.write(`  - ${row.name}${row.detail ? `（${row.detail}）` : ''}\n`);
  process.exit(1);
}
process.exit(0);

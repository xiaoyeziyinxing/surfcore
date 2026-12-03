#!/usr/bin/env node
/**
 * 任务派发引擎冒烟（dsh-channels/scripts/test-dispatch-engine-smoke.mjs，2026-12-03 Phase C）。
 *
 * 原件是 surfcore 的 plugins/surfcore/scripts/test-dispatch-smoke.mjs（引擎搬迁后
 * 已隔离到 _backups/phase-c/）；这里跑 dsh-channels 自己的引擎（lib/task-dispatch.js），
 * 断言逐条等价，另加一段 /dispatch 端点（client-api.js）的结构断言：
 *   · mock api（不连 DSH）：session/state / session/wait / session/create /
 *     workspace/* / session/prompt 全部内存假实现；
 *   · dispatch → 立即返回 → poll 观察 running → idle 收尾 → onReport；
 *   · 任务表落盘 + 重启恢复；
 *   · 失败路径 code/hint 非空；
 *   · 全局绑定（chat/work 分离）优先级 + chat 段互不干扰 + 旧格式迁移；
 *   · HTTP 回环打 /dispatch：try-dispatch（开关关 → dispatched:false）、
 *     set-binding（落 channels.json bindings）、GET（bindings/global/tasks/workspaces）。
 *
 * 用法：node plugins/dsh-channels/scripts/test-dispatch-engine-smoke.mjs
 * 退出码：0 = 全过；1 = 有失败。
 *
 * ## 编码约定
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createTaskDispatcher, isLongTask } from '../lib/task-dispatch.js';
import { isLoopbackReq, sameOrigin } from '../lib/http-guard-lite.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-engine-test-'));
const channelsFile = path.join(tmp, 'channels.json');
// env 先定，再动态 import client-api（store.js 的 CHANNELS_FILE 在模块加载时定型，
// 静态 import 会拿真实 ~/.dsh/surfcore/channels.json——测试绝不能碰它）。
process.env.SURFCORE_CHANNELS = channelsFile;
process.env.SURFCORE_CHANNELS_EMOTION_FILE = path.join(tmp, 'emotion.json');
process.env.SURFCORE_CONFIG_PATH = path.join(tmp, 'surfcore-config.json');
fs.writeFileSync(channelsFile, JSON.stringify({ owner: { qq: '1427162657' } }, null, 2), 'utf8');
fs.writeFileSync(path.join(tmp, 'surfcore-config.json'), JSON.stringify({
  socialV2: {
    channelBindings: { qq: { workspacePath: 'C:/from-surfcore-qq', dispatchEnabled: true }, bili: {}, douyin: {} },
    globalBinding: { enabled: false, chat: {}, work: {} },
  },
}, null, 2), 'utf8');
const { createChannelsApiHandler } = await import('../lib/client-api.js');

let configStore = { qq: {}, bili: {}, douyin: {} };
let reports = [];

// mock api：session/state 只对存在的会话成功；session/wait 返回 idle + 摘要
const alive = new Map(); // sessionId -> { running }
let createdSessions = 0;
const api = {
  callUnary: async (method, payload) => {
    const sessionId = payload.sessionId;
    const state = alive.get(sessionId);
    if (!state) throw new Error('session/state failed: session/not-found: no such session');
    return { result: { ok: true, value: { cursor: 1, active: state.running, running: state.running, queue: [], pendingInput: [] } } };
  },
  workspace: {
    create: async () => ({ result: { ok: true, value: { created: true, workspace: { workspaceId: `ws-${++createdSessions}` } } } }),
    rename: async () => ({ result: { ok: true, value: {} } }),
  },
  sessions: {
    create: async () => {
      const sid = `s-${++createdSessions}`;
      alive.set(sid, { running: false });
      return { result: { ok: true, value: { sessionId: sid } } };
    },
    prompt: async ({ sessionId }) => {
      const state = alive.get(sessionId);
      if (!state) return { result: { ok: false, error: { code: 'session/not-found', message: 'gone' } } };
      state.running = true;   // 保持 running，由测试显式 finishTask() 收尾
      return { result: { ok: true, value: {} } };
    },
  },
  events: { follow: () => {} },
};

const finishTask = (sessionId) => { const s = alive.get(sessionId); if (s) s.running = false; };

const unwrap = (response, label) => {
  if (response.result.ok) return response.result.value;
  const { code, message } = response.result.error;
  throw new Error(`${label} failed: ${code}: ${message}`);
};

const dispatcher = createTaskDispatcher({
  api,
  log: () => {},
  unwrap,
  stateDir: tmp,
  readCfg: () => ({ socialV2: { channelBindings: configStore } }),
  writeCfg: (channel, patch) => { configStore[channel] = { ...configStore[channel], ...patch }; },
  onReport: async (r) => { reports.push(r); },
});

// 1) isLongTask 判定
const t1 = isLongTask('今天天气怎么样');
const t2 = isLongTask('帮我整理一下这几天看过的所有视频，挑出三个值得分享的，写成短评发到群里');
const t3 = isLongTask('');
if (t1 !== false) throw new Error('isLongTask 短句不应命中');
if (t2 !== true) throw new Error('isLongTask 任务句应命中');
if (t3 !== false) throw new Error('isLongTask 空文本不应命中');
console.log('PASS isLongTask');

// 2) dispatch 立即返回 + 自动建会话 + 回写配置
const r = await dispatcher.dispatch({ channel: 'qq', task: t2 });
if (!r.ok || !r.taskId) throw new Error('dispatch 应返回 ok+taskId');
await new Promise((res) => setTimeout(res, 120));
const binding = dispatcher.readBinding('qq');
if (binding.sessionId === '') throw new Error('绑定会话应已创建并回写');
if (binding.workspaceId === '') throw new Error('绑定工作区应已创建并回写');
if (binding.dispatchEnabled !== false) throw new Error('默认开关应保持 false（由配置决定）');
console.log(`PASS dispatch 立即返回，session=${binding.sessionId} workspace=${binding.workspaceId}`);

// 3) poll：先观察到 running，再收尾 → idle → done → onReport
const qqSession = configStore.qq.sessionId;
await new Promise((res) => setTimeout(res, 60));
await dispatcher.poll(); // 第一次：应观察到 running（不结束）
finishTask(qqSession);
await new Promise((res) => setTimeout(res, 60));
const checked = await dispatcher.poll();
if (reports.length !== 1) throw new Error(`应回报 1 次，实际 ${reports.length}（checked=${checked}）`);
const rep = reports[0];
if (rep.ok !== true || rep.channel !== 'qq') throw new Error('回报内容不对');
console.log('PASS poll 完成判定 + onReport');

// 4) 持久化：重启后能恢复
const r2 = await dispatcher.dispatch({ channel: 'bili', task: '研究一下最近一周的 AI 动态，写一份摘要' });
await new Promise((res) => setTimeout(res, 120));
const file = JSON.parse(fs.readFileSync(path.join(tmp, 'dispatch-tasks.json'), 'utf8'));
if (!file.tasks.some((x) => x.taskId === r2.taskId && x.status === 'running')) throw new Error('任务表应记录 running 任务');
console.log('PASS 任务表落盘');

// 5) 失败路径：空任务
const bad = await dispatcher.dispatch({ channel: 'qq', task: '   ' });
if (bad.ok !== false || !bad.code || !bad.error || !bad.hint) throw new Error('空任务应返回结构化失败（ok/code/error/hint）');
console.log('PASS 失败路径 code/hint 非空');

// 6) 全局绑定（chat/work 分离）：派发只读 work 段，chat 段互不干扰
let globalStore = { enabled: false, chat: { workspacePath: '', workspaceId: '', sessionId: '' }, work: { workspacePath: '', workspaceId: '', sessionId: '' } };
let channelStore = { qq: {}, bili: {}, douyin: {} };
let reports2 = [];
const globalDispatcher = createTaskDispatcher({
  api,
  log: () => {},
  unwrap,
  stateDir: tmp,
  readCfg: () => ({ socialV2: { channelBindings: channelStore, globalBinding: globalStore } }),
  writeCfg: (target, patch) => {
    if (target === 'global') {
      // 模拟 dispatch-service 的 writeCfg：target='global' 的 patch 并进 work 段。
      const work = (globalStore.work && typeof globalStore.work === 'object') ? globalStore.work : {};
      globalStore = { ...globalStore, work: { ...work, ...patch } };
      return;
    }
    channelStore[target] = { ...channelStore[target], ...patch };
  },
  onReport: async (r) => { reports2.push(r); },
});
// 6a. 全局没开 → 通道绑定也不开 → 不派发
if (globalDispatcher.readBinding('qq').dispatchEnabled !== false) throw new Error('全局关闭且通道未开时不应派发');
// 6b. 全局开 + work 段有工作区 → 所有通道（包括没配通道绑定的）视为可派发
globalStore = { ...globalStore, enabled: true, work: { ...globalStore.work, workspaceId: 'C:/tmp/global-ws' } };
for (const ch of ['qq', 'bili', 'douyin']) {
  const b = globalDispatcher.readBinding(ch);
  if (b.dispatchEnabled !== true) throw new Error(`全局生效时 ${ch} 应视为可派发`);
  if (b.isGlobal !== true) throw new Error(`全局生效时 ${ch} 应标记 isGlobal`);
  if (b.workspaceId !== 'C:/tmp/global-ws') throw new Error(`全局生效时 ${ch} 应读到 work 段的 workspaceId`);
}
if (globalDispatcher.readGlobalBinding().enabled !== true) throw new Error('readGlobalBinding 应读到 enabled');
console.log('PASS 全局绑定优先级：所有通道共用 work 段');

// 6b2. chat 段与派发互不影响：enabled + chat 有工作区 + work 空 → 不派发；work 有值 → 派发用 work
const chatOnlyStore = {
  enabled: true,
  chat: { workspacePath: 'C:/tmp/chat-ws', workspaceId: 'C:/tmp/chat-ws', sessionId: 'chat-s-1' },
  work: { workspacePath: '', workspaceId: '', sessionId: '' },
};
const chatOnlyDispatcher = createTaskDispatcher({
  api,
  log: () => {},
  unwrap,
  stateDir: tmp,
  readCfg: () => ({ socialV2: { channelBindings: { qq: {}, bili: {}, douyin: {} }, globalBinding: chatOnlyStore } }),
  writeCfg: () => {},
  onReport: async () => {},
});
const chatOnlyBinding = chatOnlyDispatcher.readBinding('qq');
if (chatOnlyBinding.dispatchEnabled !== false) throw new Error('只有 chat 段有绑定时不应触发派发（globalActive 应为 false）');
if (chatOnlyDispatcher.globalActive() !== false) throw new Error('globalActive 不应看 chat 段');
console.log('PASS chat 段不影响派发判定');

// 6b3. 旧格式迁移（读侧兼容）：顶层 workspacePath/sessionId 当 work 段读
const legacyStore = { workspacePath: 'C:/old-ws', workspaceId: 'C:/old-ws', sessionId: '', enabled: true };
const legacyDispatcher = createTaskDispatcher({
  api,
  log: () => {},
  unwrap,
  stateDir: tmp,
  readCfg: () => ({ socialV2: { channelBindings: { qq: {}, bili: {}, douyin: {} }, globalBinding: legacyStore } }),
  writeCfg: () => {},
  onReport: async () => {},
});
const legacyBinding = legacyDispatcher.readBinding('qq');
if (legacyBinding.workspacePath !== 'C:/old-ws') throw new Error('旧格式顶层 workspacePath 应迁读为 work 段');
if (legacyBinding.dispatchEnabled !== true) throw new Error('旧格式 enabled 应生效');
console.log('PASS 旧格式 globalBinding 迁读为 work 段');

// 6c. 全局派发实际走 work 段建会话，回写落在 work 段（chat 段不动）
const chatBefore = JSON.stringify(globalStore.chat);
const gr = await globalDispatcher.dispatch({ channel: 'bili', task: t2 });
await new Promise((res) => setTimeout(res, 120));
if (globalStore.work.sessionId === '') throw new Error('全局派发应把会话回写到 globalBinding.work.sessionId');
if (globalStore.chat.sessionId !== JSON.parse(chatBefore).sessionId) throw new Error('派发回写不许碰 chat 段');
if (channelStore.bili.sessionId !== undefined) throw new Error('全局生效时不应写通道绑定');
console.log(`PASS 全局派发回写 work 段，session=${globalStore.work.sessionId}（chat 段原样）`);

// 6d. 全局重置：清 work 段 workspaceId/sessionId、保留 enabled 与 chat 段
globalStore = { ...globalStore, chat: { ...globalStore.chat, sessionId: 'chat-keep-me' } };
const resetGlobal = globalDispatcher.resetBinding('bili', 'global');
if (resetGlobal.ok !== true) throw new Error('reset-binding global 应成功');
if (globalStore.work.workspaceId !== '' ? true : false) throw new Error('全局重置应清 work.workspaceId');
if (globalStore.work.sessionId !== '') throw new Error('全局重置应清 work.sessionId');
if (globalStore.enabled !== true) throw new Error('全局重置应保留 enabled');
if (globalStore.chat.sessionId !== 'chat-keep-me') throw new Error('全局重置不应清 chat 段');
console.log('PASS 全局重置清 work 段 id、保留 enabled 与 chat 段');

console.log('ALL PASS（引擎段）');

/* ── 7. /dispatch 端点结构（HTTP 回环，真 handler）────────────────────────── */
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

// 一次性迁移：channels.json 无 bindings + surfcore config 有旧绑定 → 迁进来
const g1 = await call('GET', '/dispatch');
checkShape(g1, 'GET /dispatch');
function checkShape(r, name) {
  if (r.status !== 200) throw new Error(`${name} 应 200，实际 ${r.status}`);
  if (!r.data || r.data.ok !== true) throw new Error(`${name} 应 ok:true`);
}

const migrated = JSON.parse(fs.readFileSync(channelsFile, 'utf8'));
if (!migrated.bindings) throw new Error('首次 GET /dispatch 应触发绑定迁移（写 bindings 段）');
if (migrated.bindings.qq.dispatchEnabled !== true) throw new Error('迁移应保留 qq.dispatchEnabled=true');
if (migrated.bindings.qq.workspacePath !== 'C:/from-surfcore-qq') throw new Error('迁移应保留旧 workspacePath');
if (typeof migrated.dispatchReportSecret !== 'string' || migrated.dispatchReportSecret.length < 16) throw new Error('迁移应生成 dispatchReportSecret');
const surfCfg = JSON.parse(fs.readFileSync(path.join(tmp, 'surfcore-config.json'), 'utf8'));
if (surfCfg.dispatchReportSecret !== migrated.dispatchReportSecret) throw new Error('共享密钥应写到 surfcore config.json 两侧一致');
console.log('PASS 一次性迁移：channelBindings → bindings（含 dispatchEnabled/workspacePath）');
console.log('PASS 共享密钥 dispatchReportSecret 两侧一致');

// GET 结构：bindings / global / tasks / workspaces / sessions
const g2 = await call('GET', '/dispatch');
const g2d = g2.data;
if (!g2d.bindings || !g2d.bindings.qq || !g2d.bindings.bili || !g2d.bindings.douyin) throw new Error('GET /dispatch 应返回三通道 bindings');
if (!g2d.global || typeof g2d.global.enabled !== 'boolean' || typeof g2d.global.chat !== 'object' || typeof g2d.global.work !== 'object') throw new Error('GET /dispatch 应返回归一 global { enabled, chat, work }');
if (!g2d.tasks || !Array.isArray(g2d.tasks.running)) throw new Error('GET /dispatch 应返回 tasks.running');
if (!Array.isArray(g2d.workspaces) || !Array.isArray(g2d.sessions)) throw new Error('GET /dispatch 应返回 workspaces / sessions 清单');
console.log('PASS GET /dispatch 结构齐全（bindings/global/tasks/workspaces/sessions）');

// try-dispatch：开关关（qq 迁移时开了，但 bili 没开）→ dispatched:false + reason
const td1 = await call('POST', '/dispatch', { action: 'try-dispatch', channel: 'bili', text: '帮我写一个很长的任务说明，凑够触发长任务判定的字数，写一个部署脚本' });
if (td1.data.ok !== true || td1.data.dispatched !== false || td1.data.reason !== 'disabled') throw new Error(`开关关时 try-dispatch 应 dispatched:false/disabled，实际 ${JSON.stringify(td1.data)}`);
console.log('PASS try-dispatch 开关关 → dispatched:false + reason:disabled');

// try-dispatch：短文本（qq 开了但闲聊）→ dispatched:false + reason:short-task
const td2 = await call('POST', '/dispatch', { action: 'qq' === 'qq' ? 'try-dispatch' : '', channel: 'qq', text: '嗯' });
if (td2.data.ok !== true || td2.data.dispatched !== false || td2.data.reason !== 'short-task') throw new Error(`短文本 try-dispatch 应 dispatched:false/short-task，实际 ${JSON.stringify(td2.data)}`);
console.log('PASS try-dispatch 短文本 → dispatched:false + reason:short-task');

// set-binding（通道）：写开关 + 校验落盘
const sb = await call('POST', '/dispatch', { action: 'set-binding', channel: 'bili', patch: { dispatchEnabled: true, workspacePath: 'C:/tmp/bili-ws' } });
if (sb.data.ok !== true || sb.data.binding.dispatchEnabled !== true) throw new Error(`set-binding 应成功并回显绑定，实际 ${JSON.stringify(sb.data)}`);
const disk = JSON.parse(fs.readFileSync(channelsFile, 'utf8'));
if (disk.bindings.bili.dispatchEnabled !== true) throw new Error('set-binding 应写进 channels.json bindings');
console.log('PASS set-binding（通道）落 channels.json bindings');

// reset-binding（global）：清 work 段 id、保留 enabled 与 chat 段
const rb = await call('POST', '/dispatch', { action: 'reset-binding', scope: 'global', part: 'work' });
if (rb.data.ok !== true || rb.data.binding.work.workspaceId !== '') throw new Error('reset-binding(global, work) 应清 work.workspaceId');
console.log('PASS reset-binding（global + part=work）');

// 参数校验（失败路径可见）
const bad1 = await call('POST', '/dispatch', { action: 'set-binding', channel: 'bili', patch: {} });
if (bad1.status !== 400 || !bad1.data.code || !bad1.data.hint) throw new Error('空 patch 应 400 + code + hint');
const bad2 = await call('POST', '/dispatch', { action: 'nope', channel: 'qq' });
if (bad2.status !== 400 || bad2.data.code !== 'DISPATCH_ACTION') throw new Error('坏 action 应 400 + DISPATCH_ACTION');
const bad3 = await call('POST', '/dispatch', { action: 'try-dispatch', channel: 'weixin', text: 'x' });
if (bad3.status !== 400 || bad3.data.code !== 'DISPATCH_CHANNEL') throw new Error('未知通道应 400 + DISPATCH_CHANNEL');
console.log('POST 参数校验（空 patch / 坏 action / 未知通道）全部 400 + code + hint');

server.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log('ALL PASS');
process.exit(0);

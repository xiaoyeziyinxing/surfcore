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

// 1.1) 派发判定收紧（2026-12-05）：长 ≠ 任务，抱怨 / 疑问 / 陈述一律不派
const { judgeDispatch } = await import('../lib/task-dispatch.js');
const complaintLong = '紫轩QQ这边回丢会话，你刚刚在干活的时候，我发了条消息，我看到dsh上有回复，但是QQ这边只收到了你做任务的回应，没有我刚刚发出去的消息的回应';
const c1 = judgeDispatch(complaintLong);
if (c1.dispatch !== false) throw new Error(`抱怨类长消息不应派发，实际 ${JSON.stringify(c1)}`);
if (c1.reason === '') throw new Error('不派发也要有理由');
const c2 = judgeDispatch('帮我修下备份工具的 bug，跑完把结果贴给我');
if (c2.dispatch !== true) throw new Error(`明确工作指令应派发，实际 ${JSON.stringify(c2)}`);
const c3 = judgeDispatch('这个备份怎么弄？');
if (c3.dispatch !== false) throw new Error(`疑问句不应派发，实际 ${JSON.stringify(c3)}`);
const c4 = judgeDispatch('我今天上午一直在弄那个迁移的事，弄了好久，累死了');
if (c4.dispatch !== false) throw new Error(`纯陈述长文本不应派发，实际 ${JSON.stringify(c4)}`);
const c5 = judgeDispatch('帮我修下备份');
if (c5.dispatch !== true) throw new Error(`短指令应派发（长度不是条件），实际 ${JSON.stringify(c5)}`);
const c6 = judgeDispatch('收到不到你的回复，QQ 回丢会话，你干活时我发的消息没被回应');
if (c6.dispatch !== false) throw new Error(`反馈类不应派发，实际 ${JSON.stringify(c6)}`);
console.log('PASS 派发判定：抱怨/疑问/陈述不派，明确指令才派（长短无关）');

// 1.2) 铁律收紧（2026-12-06）：工作对象 + 动作意图 → 宁可多派；问候情绪仍走聊天
const w1 = judgeDispatch('帮我写一篇头条文章');
if (w1.dispatch !== true) throw new Error(`头条写作应派发，实际 ${JSON.stringify(w1)}`);
const w2 = judgeDispatch('头条登录好了吗');
if (w2.dispatch !== true) throw new Error(`工作进度问询应派发，实际 ${JSON.stringify(w2)}`);
const w3 = judgeDispatch('今天好累啊');
if (w3.dispatch !== false) throw new Error(`情绪闲聊不应派发，实际 ${JSON.stringify(w3)}`);
const w4 = judgeDispatch('为什么星图不亮');
if (w4.dispatch !== false) throw new Error(`为什么类疑问不应派发（走聊天），实际 ${JSON.stringify(w4)}`);
const w5 = judgeDispatch('写篇头条文章再发出去');
if (w5.dispatch !== true) throw new Error(`工作对象+动作应派发（宁可多派），实际 ${JSON.stringify(w5)}`);
const w6 = judgeDispatch('晚安，帮我导出上个月的账单');
if (w6.dispatch !== true) throw new Error(`帮我+动词应压过情绪词，实际 ${JSON.stringify(w6)}`);
console.log('PASS 派发判定 2026-12-06：工作类一律派发（宁可多派），问候情绪为什么类仍聊天');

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

/* ── 8. 长任务派发触发点（B站/抖音 → 通道绑定会话）──────────────────────── */
console.log('组 8：长任务派发触发点（behavior-runtime 闸门）');

const { dispatchGate, buildAiRound, __resetDispatchDedup } = await import('../lib/behavior-runtime.js');
const { DISPATCHED_MARKER, isDispatchedMarker } = await import('../lib/dispatch-marker.js');

// 8-0. 生产接线：B站 pollDm 传 inbound 第三参 + 认派发标记；抖音 /douyin-behavior inbound 端点就位
{
  const br = fs.readFileSync(path.join(HERE, '..', 'lib', 'behavior-runtime.js'), 'utf8');
  const sch = fs.readFileSync(path.join(HERE, '..', 'lib', 'bili', 'scheduler.js'), 'utf8');
  const dy = fs.readFileSync(path.join(HERE, '..', 'lib', 'douyin-behavior.js'), 'utf8');
  const api = fs.readFileSync(path.join(HERE, '..', 'lib', 'client-api.js'), 'utf8');
  if (br.indexOf("dispatchGate(channel, inboundText") < 0) throw new Error('behavior-runtime 未接派发闸门');
  if (br.indexOf("return DISPATCHED_MARKER") < 0) throw new Error('buildAiRound 未回派发标记');
  if (sch.indexOf("'dm:reply', inbound") < 0) throw new Error('B站 pollDm 未传 inbound 第三参');
  if (dy.indexOf('handleInbound') < 0) throw new Error('抖音 behavior 未暴露 handleInbound');
  if (api.indexOf("action === 'inbound'") < 0) throw new Error('/douyin-behavior 未接 inbound 动作');
}
console.log('PASS 生产接线：behavior-runtime 闸门 + B站 dm + 抖音 inbound 端点');

const longTask = '帮我整理一下这几天看过的所有视频，挑出三个值得分享的，写成短评发到群里';
const shortTask = '嗯';
const silence = () => {};

function fakeSvc(resultFor) {
  const calls = [];
  return {
    calls,
    tryDispatch: async (channel, text) => {
      calls.push({ channel, text });
      return resultFor(channel, text);
    },
  };
}

// 8a. B站长任务 → tryDispatch('bili')，命中派发
__resetDispatchDedup();
{
  const svc = fakeSvc(() => ({ dispatched: true, taskId: 'dt-bili-1' }));
  const g = await dispatchGate('bili', longTask, silence, () => svc);
  if (g.dispatched !== true) throw new Error('B站长任务应派发');
  if (g.taskId !== 'dt-bili-1') throw new Error('taskId 应回传');
  if (svc.calls.length !== 1) throw new Error('tryDispatch 应只调一次');
  if (svc.calls[0].channel !== 'bili') throw new Error('channel 必须是 bili');
  if (svc.calls[0].text !== longTask) throw new Error('text 应为 inbound 正文');
}
console.log('PASS B站长任务 → tryDispatch(bili) + 命中派发');

// 8b. 抖音长任务 → tryDispatch('douyin')
__resetDispatchDedup();
{
  const svc = fakeSvc(() => ({ dispatched: true, taskId: 'dt-dy-1' }));
  const g = await dispatchGate('douyin', longTask, silence, () => svc);
  if (g.dispatched !== true) throw new Error('抖音长任务应派发');
  if (svc.calls[0].channel !== 'douyin') throw new Error('channel 必须是 douyin');
}
console.log('PASS 抖音长任务 → tryDispatch(douyin)');

// 8c. 短任务 → 不派发，走本体
__resetDispatchDedup();
{
  const svc = fakeSvc(() => ({ dispatched: true, taskId: 'x' }));
  const g = await dispatchGate('bili', shortTask, silence, () => svc);
  if (g.dispatched !== false) throw new Error('短任务不应派发');
  if (g.reason !== 'short-task') throw new Error('短任务 reason=short-task');
  if (svc.calls.length !== 0) throw new Error('短任务不应调 tryDispatch');
}
console.log('PASS 短任务 → 不派发，走本体');

// 8d. dispatchEnabled=false（tryDispatch 回 disabled）→ 降级本体
__resetDispatchDedup();
{
  const svc = fakeSvc(() => ({ dispatched: false, reason: 'disabled' }));
  const g = await dispatchGate('bili', longTask, silence, () => svc);
  if (g.dispatched !== false) throw new Error('开关关应降级');
  if (g.reason !== 'disabled') throw new Error('reason 应透传 disabled');
}
console.log('PASS dispatchEnabled=false → 降级本体');

// 8e. 派发异常 → 降级本体（失败可见：reason=dispatch-error）
__resetDispatchDedup();
{
  const svc = { tryDispatch: async () => { throw new Error('boom'); } };
  const g = await dispatchGate('bili', longTask, silence, () => svc);
  if (g.dispatched !== false) throw new Error('派发异常应降级');
  if (g.reason !== 'dispatch-error') throw new Error('reason=dispatch-error');
}
console.log('PASS 派发失败 → 降级本体');

// 8f. 同一消息两次 → tryDispatch 只调一次（去重）
__resetDispatchDedup();
{
  const svc = fakeSvc(() => ({ dispatched: true, taskId: 'dt-dedup' }));
  const g1 = await dispatchGate('bili', longTask, silence, () => svc);
  const g2 = await dispatchGate('bili', longTask, silence, () => svc);
  if (g1.dispatched !== true) throw new Error('首次应派发');
  if (g2.dispatched !== true) throw new Error('重复也应视为已派发');
  if (g2.reason !== 'duplicate') throw new Error('第二次 reason=duplicate');
  if (svc.calls.length !== 1) throw new Error(`去重后 tryDispatch 应只调 1 次，实际 ${svc.calls.length}`);
}
console.log('PASS 同一消息两次 → 只派发一次');

// 8g. 跨通道同文 → 各自派发（指纹含 channel，不串味）
__resetDispatchDedup();
{
  const svc = fakeSvc(() => ({ dispatched: true, taskId: 'dt-x' }));
  await dispatchGate('bili', longTask, silence, () => svc);
  await dispatchGate('douyin', longTask, silence, () => svc);
  if (svc.calls.length !== 2) throw new Error('跨通道同文应各自派发');
}
console.log('PASS 跨通道同文不串味');

// 8h. buildAiRound 命中派发 → 返回标记，不进 DSH 本体会话
__resetDispatchDedup();
{
  const svc = fakeSvc(() => ({ dispatched: true, taskId: 'dt-round' }));
  const aiRound = buildAiRound('bili', silence, () => svc);
  const out = await aiRound('【提示词】', 'dm:reply', longTask);
  if (out !== DISPATCHED_MARKER) throw new Error('buildAiRound 命中派发应返回标记');
  if (isDispatchedMarker(out) !== true) throw new Error('标记应被识别');
}
console.log('PASS buildAiRound 命中 → 返回派发标记（不进本体会话）');

// 8i. 无 inbound（定时提示词 awaken/follow）→ 不派发（回归：行为不变）
__resetDispatchDedup();
{
  const svc = fakeSvc(() => ({ dispatched: true, taskId: 'x' }));
  const g = await dispatchGate('douyin', '', silence, () => svc);
  if (g.dispatched !== false) throw new Error('空 inbound 不应派发');
  if (svc.calls.length !== 0) throw new Error('定时提示词不应触发 tryDispatch');
}
console.log('PASS 无 inbound（定时提示词）→ 不派发，回归不变');

// 8j. B站私信 aiRound 返回派发标记 → 本轮不 dmSend
{
  const { createBiliScheduler } = await import('../lib/bili/scheduler.js');
  const { createBiliMemory } = await import('../lib/bili/memory.js');
  let dmSendCalls = 0;
  const sched = createBiliScheduler({
    apiFactory: () => ({
      feedPopular: async () => ({ ok: true, items: [] }),
      dmSessions: async () => ({ ok: true, sessions: [{ talkerId: 't1', name: '路人', unread: 1, lastFromMe: false, lastText: longTask }] }),
      dmSend: async () => { dmSendCalls += 1; return { ok: true }; },
    }),
    aiRound: async () => DISPATCHED_MARKER,
    memory: createBiliMemory({ stateDir: tmp, log: () => {} }),
    getConfig: () => ({ enabled: true, dmPollMinutes: 10 }),
    log: () => {},
  });
  const r = await sched.pollDm({ enabled: true });
  if (r.why !== 'dispatched') throw new Error('pollDm 应 why=dispatched');
  if (dmSendCalls !== 0) throw new Error('命中派发不应 dmSend');
}
console.log('PASS B站私信命中派发 → 不 dmSend（避免重复回答）');

// 8k. 抖音 handleInbound 命中派发 → 不写记忆
{
  const { createDouyinBehavior } = await import('../lib/douyin-behavior.js');
  let wrote = 0;
  const behavior = createDouyinBehavior({
    aiRound: async () => DISPATCHED_MARKER,
    memoryWrite: async () => { wrote += 1; return { ok: true }; },
    getConfig: () => ({ enabled: true }),
    log: () => {},
  });
  const r = await behavior.handleInbound(longTask);
  if (r.why !== 'dispatched') throw new Error('handleInbound 应 why=dispatched');
  if (wrote !== 0) throw new Error('命中派发不应写记忆');
}
console.log('PASS 抖音 inbound 命中派发 → 不写记忆（避免重复回答）');

// 8l. 抖音 handleInbound 短任务 → 本体回复写记忆（兜底不变）
{
  const { createDouyinBehavior } = await import('../lib/douyin-behavior.js');
  let wrote = null;
  const behavior = createDouyinBehavior({
    aiRound: async () => '好的呀，收到啦',
    memoryWrite: async (e) => { wrote = e; return { ok: true }; },
    getConfig: () => ({ enabled: true }),
    log: () => {},
  });
  const r = await behavior.handleInbound(shortTask);
  if (r.why !== 'replied') throw new Error('短任务应走本体');
  if (wrote === null) throw new Error('短任务应写记忆');
}
console.log('PASS 抖音 inbound 短任务 → 本体回复写记忆');

console.log('ALL PASS（派发触发点段）');

server.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log('ALL PASS');
process.exit(0);

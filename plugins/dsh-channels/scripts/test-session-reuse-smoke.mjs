#!/usr/bin/env node
/**
 * 会话复用冒烟（plugins/dsh-channels/scripts/test-session-reuse-smoke.mjs，2026-12-04）。
 *
 * 背景（主人要求）：绑定了工作区仍把会话建到错误目录；派发每次都新建会话，
 * 471+ 会话越堆越多。本脚本钉死「复用优先 + 尊重绑定 cwd + 防雪崩锁」三条：
 *   1. 绑定 workspacePath、无 sessionId → 复用该 cwd 下最近活跃会话，不 create；
 *   2. 绑定 sessionId 且存在 → 直接用，不 create；
 *   3. 绑定 sessionId 失效 → 按 cwd 找最近会话复用，而不是直接 create；
 *   4. 该 cwd 下没有任何会话 → create 且 cwd = 绑定路径；
 *   5. 配置「每次新建」（sessionReuse=always-new）→ 跳过复用直接 create；
 *   6. 并发 ensureSession 同一 workspacePath → 只 create 一次（在途去重锁）；
 *      60s 防雪崩窗口内（候选在跑不可复用时）也不重复 create；
 *   7. 路径归一：C:\紫轩 与 C:/紫轩/ 视为同一目录（qq-bridge pickSession 侧）；
 *      busy（running=true）的候选不复用；
 *   8. normalizeBindings 的 sessionReuse 归一（缺省 reuse / 显式 always-new 保留）。
 *
 * mock api（不连 DSH）：session/list / session/state / session/create /
 * workspace/* 全部内存假实现；绝不碰真实 channels.json（env 先行 + 动态 import）。
 *
 * 用法：node plugins/dsh-channels/scripts/test-session-reuse-smoke.mjs
 * 退出码：0 = 全过；1 = 有失败。
 *
 * ## 编码约定
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTaskDispatcher } from '../lib/task-dispatch.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'session-reuse-test-'));
const channelsFile = path.join(tmp, 'channels.json');
// env 先定，再动态 import 会读盘的模块（store.js 的 CHANNELS_FILE 在模块加载时定型，
// 静态 import 会拿真实 ~/.dsh/surfcore/channels.json——测试绝不能碰它）。
process.env.SURFCORE_CHANNELS = channelsFile;
process.env.SURFCORE_CHANNELS_EMOTION_FILE = path.join(tmp, 'emotion.json');
process.env.SURFCORE_CONFIG_PATH = path.join(tmp, 'surfcore-config.json');
fs.writeFileSync(channelsFile, JSON.stringify({ owner: { qq: '1427162657' } }, null, 2), 'utf8');
fs.writeFileSync(path.join(tmp, 'surfcore-config.json'), JSON.stringify({}, null, 2), 'utf8');

const RESULTS = [];
let failures = 0;
function check(name, ok, detail) {
  RESULTS.push({ name, ok: ok === true, detail: detail ? String(detail) : '' });
  process.stdout.write(`${ok === true ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}\n`);
  if (ok !== true) failures += 1;
}

/** 路径宽松比较键（与 task-dispatch 的 pathKeyOf 同口径）。 */
function pathKeyOf(value) {
  return String(value === undefined ? '' : value).trim().toLowerCase().replace(/\\/g, '/').replace(/\/+$/, '');
}

/** 设清单 + 把每项同步注册进 alive（session/state 的存在性以 alive 为准）。 */
function setItems(list) {
  items = list;
  for (const item of list) {
    if (item.sessionId === undefined) continue;
    alive.set(item.sessionId, { running: item.running === true });
  }
}

/* ── mock api ─────────────────────────────────────────────────────────────── */
let items = [];               // session/list 返回的清单（测试直接操纵）
const createPayloads = [];    // session/create 收到的 payload（cwd 断言用）
let createdSessions = 0;
const alive = new Map();      // sessionId -> { running }

const api = {
  callUnary: async (method, payload) => {
    if (method === 'session/list') {
      return { result: { ok: true, value: { items } } };
    }
    if (method === 'session/state') {
      const state = alive.get(payload.sessionId);
      if (!state) throw new Error('session/state failed: session/not-found: no such session');
      return { result: { ok: true, value: { cursor: 1, running: state.running, queue: [], pendingInput: [] } } };
    }
    throw new Error(`${method} failed: method/not-supported`);
  },
  workspace: {
    create: async () => ({ result: { ok: true, value: { created: true, workspace: { workspaceId: `ws-${++createdSessions}` } } } }),
    rename: async () => ({ result: { ok: true, value: {} } }),
  },
  sessions: {
    create: async (payload) => {
      createdSessions += 1;
      createPayloads.push(payload);
      const sid = `s-new-${createdSessions}`;
      alive.set(sid, { running: false });
      items.push({ sessionId: sid, cwd: String(payload.cwd === undefined ? '' : payload.cwd), updatedAt: Date.now(), running: false });
      return { result: { ok: true, value: { sessionId: sid } } };
    },
    prompt: async ({ sessionId }) => {
      const state = alive.get(sessionId);
      if (!state) return { result: { ok: false, error: { code: 'session/not-found', message: 'gone' } } };
      state.running = true;
      return { result: { ok: true, value: {} } };
    },
  },
  events: { follow: () => {} },
};

const unwrap = (response, label) => {
  if (response.result.ok) return response.result.value;
  const { code, message } = response.result.error;
  throw new Error(`${label} failed: ${code}: ${message}`);
};

/* ── 被测引擎：readCfg/writeCfg 指向可变的内存 cfg ─────────────────────────── */
let cfg = {
  socialV2: {
    channelBindings: { qq: {}, bili: {}, douyin: {} },
    globalBinding: { enabled: false, chat: {}, work: {} },
  },
};
const dispatcher = createTaskDispatcher({
  api,
  log: () => {},
  unwrap,
  stateDir: tmp,
  readCfg: () => cfg,
  writeCfg: (target, patch) => {
    if (target === 'global') {
      const work = (cfg.socialV2.globalBinding.work && typeof cfg.socialV2.globalBinding.work === 'object') ? cfg.socialV2.globalBinding.work : {};
      cfg.socialV2.globalBinding = { ...cfg.socialV2.globalBinding, work: { ...work, ...patch } };
      return;
    }
    cfg.socialV2.channelBindings[target] = { ...cfg.socialV2.channelBindings[target], ...patch };
  },
  onReport: async () => {},
});

/* ── 0. normalizeBindings 的 sessionReuse 归一（dispatch-service 侧）───────── */
const { normalizeBindings } = await import('../lib/dispatch-service.js');
const normEmpty = normalizeBindings({});
const normEmptyOk = (normEmpty.qq.sessionReuse === 'reuse') ? (normEmpty.global.work.sessionReuse === 'reuse') : false;
check('8a. normalizeBindings 缺省 sessionReuse=reuse', normEmptyOk, `qq=${normEmpty.qq.sessionReuse} work=${normEmpty.global.work.sessionReuse}`);
const normNew = normalizeBindings({ qq: { sessionReuse: 'always-new' }, global: { chat: { sessionReuse: 'always-new' }, work: {} } });
const normNewOk = (normNew.qq.sessionReuse === 'always-new')
  ? ((normNew.global.chat.sessionReuse === 'always-new') ? (normNew.global.work.sessionReuse === 'reuse') : false)
  : false;
check('8b. normalizeBindings 保留显式 always-new，空段回 reuse', normNewOk, `qq=${normNew.qq.sessionReuse} chat=${normNew.global.chat.sessionReuse} work=${normNew.global.work.sessionReuse}`);

/* ── 1. 绑定 workspacePath、无 sessionId → 复用最近活跃，不 create ────────── */
cfg.socialV2.channelBindings.qq = { workspacePath: 'C:/ws-a', dispatchEnabled: true };
setItems([
  { sessionId: 's-old', cwd: 'C:/ws-a', updatedAt: 100, running: false },
  { sessionId: 's-new', cwd: 'C:/ws-a', updatedAt: 200, running: false },
  { sessionId: 's-else', cwd: 'C:/elsewhere', updatedAt: 900, running: false },
  { sessionId: 's-busy', cwd: 'C:/ws-a', updatedAt: 300, running: true },
]);
createdSessions = 0;
createPayloads.length = 0;
const sid1 = await dispatcher.ensureSession('qq');
check('1a. 复用该 cwd 下最近活跃（非 busy）会话', sid1 === 's-new', `got ${sid1}`);
check('1b. 复用路径不触发 create', createdSessions === 0, `created=${createdSessions}`);
check('1c. busy（running=true）的候选被跳过', sid1 !== 's-busy');
check('1d. 回写绑定 sessionId', cfg.socialV2.channelBindings.qq.sessionId === 's-new');

/* ── 2. 绑定 sessionId 存在 → 直接用 ──────────────────────────────────────── */
cfg.socialV2.channelBindings.qq = { workspacePath: 'C:/ws-a', sessionId: 's-old', dispatchEnabled: true };
createdSessions = 0;
createPayloads.length = 0;
const sid2 = await dispatcher.ensureSession('qq');
check('2a. 绑定会话存在 → 直接用', sid2 === 's-old', `got ${sid2}`);
check('2b. 不 create', createdSessions === 0, `created=${createdSessions}`);

/* ── 3. 绑定 sessionId 失效 → 按 cwd 找最近会话复用 ───────────────────────── */
cfg.socialV2.channelBindings.qq = { workspacePath: 'C:/ws-a', sessionId: 's-dead', dispatchEnabled: true };
createdSessions = 0;
createPayloads.length = 0;
const sid3 = await dispatcher.ensureSession('qq');
const sid3Ok = (sid3 === 's-new') ? (createdSessions === 0) : false;
check('3a. 绑定会话失效 → 复用 cwd 最近会话而不是 create', sid3Ok, `got ${sid3} created=${createdSessions}`);

/* ── 3b. 绑定 sessionId 存在但 cwd 不符 → 按失效处理 → 复用 cwd 会话 ──────── */
cfg.socialV2.channelBindings.qq = { workspacePath: 'C:/ws-a', sessionId: 's-else', dispatchEnabled: true };
createdSessions = 0;
createPayloads.length = 0;
const sid3b = await dispatcher.ensureSession('qq');
const sid3bOk = (sid3b === 's-new') ? (createdSessions === 0) : false;
check('3b. 绑定会话 cwd 与绑定目录不符 → 复用 cwd 会话', sid3bOk, `got ${sid3b} created=${createdSessions}`);

/* ── 4. 该 cwd 下没有任何会话 → create 且 cwd = 绑定路径 ─────────────────── */
cfg.socialV2.channelBindings.qq = { workspacePath: 'C:/ws-c', dispatchEnabled: true };
setItems([{ sessionId: 's-else', cwd: 'C:/elsewhere', updatedAt: 900, running: false }]);
createdSessions = 0;
createPayloads.length = 0;
const sid4 = await dispatcher.ensureSession('qq');
check('4a. 无可复用会话 → create', createdSessions === 1, `created=${createdSessions}`);
const cwd4Ok = (createPayloads.length === 1) ? (pathKeyOf(createPayloads[0].cwd) === pathKeyOf('C:/ws-c')) : false;
check('4b. create 的 cwd = 绑定路径', cwd4Ok, `cwd=${createPayloads.length === 1 ? createPayloads[0].cwd : '（无 payload）'}`);
check('4c. 新会话回写绑定', cfg.socialV2.channelBindings.qq.sessionId === sid4);

/* ── 5. 配置「每次新建」→ 跳过复用直接 create ─────────────────────────────── */
cfg.socialV2.channelBindings.qq = { workspacePath: 'C:/ws-a', sessionReuse: 'always-new', dispatchEnabled: true };
setItems([
  { sessionId: 's-old', cwd: 'C:/ws-a', updatedAt: 100, running: false },
  { sessionId: 's-new', cwd: 'C:/ws-a', updatedAt: 200, running: false },
]);
createdSessions = 0;
createPayloads.length = 0;
await dispatcher.ensureSession('qq');
check('5a. always-new → 跳过复用直接 create', createdSessions === 1, `created=${createdSessions}`);
const cwd5Ok = (createPayloads.length === 1) ? (pathKeyOf(createPayloads[0].cwd) === pathKeyOf('C:/ws-a')) : false;
check('5b. 新建的 cwd 仍是绑定路径', cwd5Ok, `cwd=${createPayloads.length === 1 ? createPayloads[0].cwd : '（无 payload）'}`);

/* ── 6. 并发 ensureSession 同一 workspacePath → 只 create 一次 ────────────── */
cfg.socialV2.channelBindings.qq = { workspacePath: 'C:/ws-b', dispatchEnabled: true };
setItems([]); // 空清单：没有任何可复用会话
createdSessions = 0;
createPayloads.length = 0;
const concurrent = await Promise.all([
  dispatcher.ensureSession('qq'),
  dispatcher.ensureSession('qq'),
  dispatcher.ensureSession('qq'),
]);
check('6a. 并发去重锁：三个并发只 create 一次', createdSessions === 1, `created=${createdSessions}`);
const sameAll = (concurrent[0] === concurrent[1]) ? (concurrent[1] === concurrent[2]) : false;
check('6b. 三个并发拿到同一个新会话', sameAll, concurrent.join(','));

/* ── 6c. 60s 防雪崩窗口：候选在跑（running=true 不可复用）时复用刚建的 ─────── */
const lastCreated = concurrent[0];
const lastState = alive.get(lastCreated);
if (lastState) lastState.running = true; // 清单里唯一 cwd 匹配的会话在跑 → pickReusable 挑不到
for (const item of items) {
  if (item.sessionId === lastCreated) item.running = true;
}
const before = createdSessions;
const sid6c = await dispatcher.ensureSession('qq');
const sid6cOk = (sid6c === lastCreated) ? (createdSessions === before) : false;
check('6c. 防雪崩窗口内复用刚建会话（不重复 create）', sid6cOk, `got ${sid6c} created=${createdSessions - before}`);

/* ── 7. 路径归一 + 最近活跃（qq-bridge pickSession 侧）────────────────────── */
const { pickSession } = await import('../lib/qq-bridge.js');
const bridgeItems = [
  { sessionId: 'b-old', cwd: 'C:\\紫轩', updatedAt: 100, running: false },
  { sessionId: 'b-new', cwd: 'C:/紫轩/', updatedAt: 500, running: false },
];
const hit7 = pickSession(bridgeItems, { chatWorkspacePath: 'C:\\紫轩' });
check('7a. C:\\紫轩 与 C:/紫轩/ 归一为同一目录', hit7 !== null, hit7 === null ? 'null' : `cwd=${hit7.cwd}`);
const hit7b = pickSession(bridgeItems, { chatWorkspacePath: 'C:/紫轩/' });
check('7b. 反向比较（目标带尾斜杠/正斜杠）也命中', hit7b !== null, hit7b === null ? 'null' : hit7b.sessionId);
check('7c. cwd 匹配取最近活跃（updatedAt 最大）', hit7b.sessionId === 'b-new', `got ${hit7b.sessionId}`);
const hit7d = pickSession(bridgeItems, { sessionId: 'b-old', chatWorkspacePath: 'C:/紫轩/' });
check('7d. 显式 sessionId 仍最优先（L690-695 逻辑保留）', hit7d.sessionId === 'b-old', `got ${hit7d.sessionId}`);
const hit7e = pickSession(bridgeItems, { chatWorkspacePath: 'C:/no-such' });
check('7e. cwd 不匹配 → null（上层走 create）', hit7e === null);

/* ── 汇总 ─────────────────────────────────────────────────────────────────── */
const passed = RESULTS.filter((r) => r.ok === true).length;
process.stdout.write(`\n${passed}/${RESULTS.length} 通过\n`);
fs.rmSync(tmp, { recursive: true, force: true });
if (failures > 0) process.exit(1);
process.exit(0);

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
 *   8. normalizeBindings 的 sessionReuse 归一（缺省 reuse / 显式 always-new 保留）；
 *   9~14. 视频绑定扩展（2026-12-04）：多平台同时绑定（bili/douyin 各用各的工作区、
 *      create 的 cwd 强制传绑定路径）、未绑定通道回落 global.work（复用回写也跟随
 *      生效绑定写到 global.work）、同通道连续派发复用同一会话、通道绑定会话失效按
 *      cwd 最近活跃复用、通道自有绑定优先于全局（readBinding 的 isGlobal 标记）。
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

/* ── 9. 多平台同时绑定：bili 与 douyin 各用各的工作区（2026-12-04 视频绑定扩展） */
cfg.socialV2.channelBindings.qq = {};
cfg.socialV2.channelBindings.bili = { workspacePath: 'C:/ws-bili', dispatchEnabled: true };
cfg.socialV2.channelBindings.douyin = { workspacePath: 'C:/ws-douyin', dispatchEnabled: true };
cfg.socialV2.globalBinding = { enabled: false, chat: {}, work: {} };
setItems([
  { sessionId: 's-bili-1', cwd: 'C:/ws-bili', updatedAt: 100, running: false },
  { sessionId: 's-douyin-1', cwd: 'C:/ws-douyin', updatedAt: 100, running: false },
]);
createdSessions = 0;
createPayloads.length = 0;
const sid9b = await dispatcher.ensureSession('bili');
const sid9d = await dispatcher.ensureSession('douyin');
check('9a. bili 复用自己工作区的会话', sid9b === 's-bili-1', `got ${sid9b}`);
check('9b. douyin 复用自己工作区的会话', sid9d === 's-douyin-1', `got ${sid9d}`);
check('9c. 两个通道互不串目录（不 create）', createdSessions === 0, `created=${createdSessions}`);
const nineBiliOwn = cfg.socialV2.channelBindings.bili.sessionId === 's-bili-1';
const nineDouyinOwn = cfg.socialV2.channelBindings.douyin.sessionId === 's-douyin-1';
check('9d. 复用结果各自回写进各自通道绑定', (nineBiliOwn === true) ? nineDouyinOwn : false, `bili=${cfg.socialV2.channelBindings.bili.sessionId} douyin=${cfg.socialV2.channelBindings.douyin.sessionId}`);

/* ── 10. 多平台同时新建：两个通道 create 的 cwd 各自强制传绑定路径 ─────────── */
cfg.socialV2.channelBindings.bili = { workspacePath: 'C:/ws-bili2', dispatchEnabled: true };
cfg.socialV2.channelBindings.douyin = { workspacePath: 'C:/ws-douyin2', dispatchEnabled: true };
setItems([]);
createdSessions = 0;
createPayloads.length = 0;
await dispatcher.ensureSession('bili');
await dispatcher.ensureSession('douyin');
const cwds10 = createPayloads.map((p) => pathKeyOf(String(p.cwd === undefined ? '' : p.cwd)));
const hasBili2 = cwds10.indexOf(pathKeyOf('C:/ws-bili2')) >= 0;
const hasDouyin2 = cwds10.indexOf(pathKeyOf('C:/ws-douyin2')) >= 0;
check('10. 两通道同时新建：cwd 各自落到自己的绑定目录', (cwds10.length === 2) ? ((hasBili2 === true) ? hasDouyin2 : false) : false, `cwds=${cwds10.join(' | ')}`);

/* ── 11. 全局兜底：douyin 未绑定 → 回落 global.work；已绑定通道不受影响 ─────── */
cfg.socialV2.channelBindings.bili = { workspacePath: 'C:/ws-bili', dispatchEnabled: true };
cfg.socialV2.channelBindings.douyin = {};
cfg.socialV2.globalBinding = { enabled: true, chat: {}, work: { workspacePath: 'C:/ws-global', sessionId: 's-global-1' } };
setItems([
  { sessionId: 's-global-1', cwd: 'C:/ws-global', updatedAt: 50, running: false },
  { sessionId: 's-bili-1', cwd: 'C:/ws-bili', updatedAt: 100, running: false },
]);
createdSessions = 0;
createPayloads.length = 0;
const sid11 = await dispatcher.ensureSession('douyin');
check('11a. 未绑定通道回落 global.work 的绑定会话', sid11 === 's-global-1', `got ${sid11}`);
const sid11b = await dispatcher.ensureSession('bili');
check('11b. 已绑定通道不受全局兜底影响（仍是自己的会话）', sid11b === 's-bili-1', `got ${sid11b}`);
const dyWritten = cfg.socialV2.channelBindings.douyin.sessionId;
const dyClean = (dyWritten === undefined) ? true : (dyWritten === '');
const elevenC = (cfg.socialV2.globalBinding.work.sessionId === 's-global-1') ? dyClean : false;
check('11c. 复用回写跟随生效绑定（写 global.work，不写未绑定通道）', elevenC, `work=${cfg.socialV2.globalBinding.work.sessionId} douyin=${dyWritten === undefined ? '（空）' : dyWritten}`);

/* ── 12. 同一通道连续两次派发 → 复用同一会话 ──────────────────────────────── */
cfg.socialV2.channelBindings.douyin = { workspacePath: 'C:/ws-douyin', dispatchEnabled: true };
cfg.socialV2.channelBindings.bili = {};
cfg.socialV2.globalBinding = { enabled: false, chat: {}, work: {} };
setItems([
  { sessionId: 's-dy-a', cwd: 'C:/ws-douyin', updatedAt: 100, running: false },
]);
createdSessions = 0;
createPayloads.length = 0;
const first12 = await dispatcher.ensureSession('douyin');
const second12 = await dispatcher.ensureSession('douyin');
const twelveOk = (first12 === 's-dy-a') ? ((second12 === first12) ? (createdSessions === 0) : false) : false;
check('12. 同通道连续两次派发复用同一会话（不新建）', twelveOk, `1st=${first12} 2nd=${second12} created=${createdSessions}`);

/* ── 13. 通道绑定会话失效 → 按 cwd 找最近活跃复用（B站通道）────────────────── */
cfg.socialV2.channelBindings.bili = { workspacePath: 'C:/ws-bili', sessionId: 's-dead-bili', dispatchEnabled: true };
setItems([
  { sessionId: 's-bili-old', cwd: 'C:/ws-bili', updatedAt: 100, running: false },
  { sessionId: 's-bili-new', cwd: 'C:/ws-bili', updatedAt: 900, running: false },
  { sessionId: 's-busy-bili', cwd: 'C:/ws-bili', updatedAt: 950, running: true },
]);
createdSessions = 0;
createPayloads.length = 0;
const sid13 = await dispatcher.ensureSession('bili');
const thirteenOk = (sid13 === 's-bili-new') ? (createdSessions === 0) : false;
check('13. B站绑定会话失效 → 复用该 cwd 最近活跃会话（busy 跳过）', thirteenOk, `got ${sid13} created=${createdSessions}`);

/* ── 14. 优先级：通道自有绑定存在时全局不覆盖（readBinding 直读）────────────── */
cfg.socialV2.channelBindings.bili = { workspacePath: 'C:/ws-bili', dispatchEnabled: true };
cfg.socialV2.channelBindings.douyin = {};
cfg.socialV2.globalBinding = { enabled: true, chat: {}, work: { workspacePath: 'C:/ws-global' } };
const rb14 = dispatcher.readBinding('bili');
const rb14PathOk = pathKeyOf(rb14.workspacePath) === pathKeyOf('C:/ws-bili');
const fourteenOk = (rb14PathOk === true) ? (rb14.isGlobal === false) : false;
check('14. 通道自有绑定优先于全局（isGlobal=false）', fourteenOk, `path=${rb14.workspacePath} isGlobal=${rb14.isGlobal}`);
const rb14b = dispatcher.readBinding('douyin');
const rb14bPathOk = pathKeyOf(rb14b.workspacePath) === pathKeyOf('C:/ws-global');
const fourteenBOk = (rb14bPathOk === true) ? (rb14b.isGlobal === true) : false;
check('14b. 未绑定通道回落全局（isGlobal=true）', fourteenBOk, `path=${rb14b.workspacePath} isGlobal=${rb14b.isGlobal}`);

/* ── 汇总 ─────────────────────────────────────────────────────────────────── */
const passed = RESULTS.filter((r) => r.ok === true).length;
process.stdout.write(`\n${passed}/${RESULTS.length} 通过\n`);
fs.rmSync(tmp, { recursive: true, force: true });
if (failures > 0) process.exit(1);
process.exit(0);

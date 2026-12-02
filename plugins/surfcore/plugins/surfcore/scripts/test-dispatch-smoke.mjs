// task-dispatch 冒烟测试：不连 DSH，全部 mock。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTaskDispatcher, isLongTask } from '../../../src/task-dispatch.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-test-'));
let configStore = { qq: {}, bili: {}, douyin: {} };
let reports = [];

// mock api：session/state 只对存在的会话成功；session/wait 返回 idle + 摘要
const alive = new Map(); // sessionId -> { running, done }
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

console.log('ALL PASS');
fs.rmSync(tmp, { recursive: true, force: true });

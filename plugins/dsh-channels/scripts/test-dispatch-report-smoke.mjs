#!/usr/bin/env node
/**
 * 派发完成回报根治冒烟（2026-12-04）：绕开 surfcore 坏端点，dsh-channels 自己发 QQ。
 *
 * 覆盖：
 *   1. surfcore 端点 405 → 降级用自己发 QQ，回报成功
 *   2. surfcore 成功（ok:true）→ 不再自己发（去重，不重复打扰）
 *   3. 同一 taskId 只回报一次（内存 Set + 任务表 reported 标记）
 *   4. summary 长文本 → 简化成 ≤40 字短句（复用 simplifyForQQ）
 *   5. 空 summary → 兜底「弄好了，细节在 DSH 里」
 *   6. 重启恢复：任务表里有已完成未回报任务 → 启动时 flushUnreported 补发
 *   7. dispatchReportTarget 从 channels.json owner.qq / qqBridge.owner 取目标
 *
 * 全程内存 mock：不碰真实端口、不读真实凭据、不发真 QQ。
 * 编码约定：不使用 && / || / ??，一律 if 分支或三元。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDispatchReporter, dispatchReportTarget } from '../lib/dispatch-service.js';
import { createTaskDispatcher } from '../lib/task-dispatch.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
let pass = 0;
let fail = 0;
function check(name, cond) {
  if (cond === true) {
    pass += 1;
    console.log(`PASS ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name}`);
  }
}

/* ── 1. reporter：405 → 降级自发 QQ ─────────────────────────────────────── */
{
  const sent = [];
  const cfg = { owner: { qq: '1427162657' }, dispatchReportSecret: 's' };
  const fetchImpl = async () => ({ ok: false, status: 405, body: { cancel: async () => {} } });
  const simplifyFactory = async () => (raw) => [raw.slice(0, 40)];
  const bridgeFactory = async () => () => ({
    sendReply: async (kind, target, text) => {
      sent.push({ kind, target, text });
      return true;
    },
  });
  const reporter = createDispatchReporter({
    readCfg: () => cfg,
    discover: async () => 'http://127.0.0.1:1',
    fetchImpl,
    simplifyFactory,
    bridgeFactory,
    log: () => {},
  });
  const r = await reporter({ taskId: 't1', channel: 'qq', ok: true, summary: '任务做完了' });
  check('405 降级：回报 ok', r.ok === true);
  check('405 降级：via=qq-bridge', r.via === 'qq-bridge');
  check('405 降级：发给主人 QQ', sent.length === 1 && sent[0].target === '1427162657');
  check('405 降级：私聊 kind=private', sent[0].kind === 'private');
}

/* ── 2. reporter：surfcore 成功 → 不再自发 ──────────────────────────────── */
{
  let sentCount = 0;
  const cfg = { owner: { qq: '1427162657' } };
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });
  const bridgeFactory = async () => () => ({
    sendReply: async () => { sentCount += 1; return true; },
  });
  const reporter = createDispatchReporter({
    readCfg: () => cfg,
    discover: async () => 'http://127.0.0.1:1',
    fetchImpl,
    bridgeFactory,
    log: () => {},
  });
  const r = await reporter({ taskId: 't2', channel: 'bili', ok: true, summary: '好了' });
  check('surfcore 成功：回报 ok', r.ok === true);
  check('surfcore 成功：via=surfcore', r.via === 'surfcore');
  check('surfcore 成功：不自发（去重）', sentCount === 0);
}

/* ── 3. reporter：长 summary 简化 + 空兜底 ──────────────────────────────── */
{
  // 用真实 simplifyForQQ 函数（静态 import 自 qq-bridge）验证 ≤40 字
  const mod = await import('../lib/qq-bridge.js');
  const simplify = mod.simplifyForQQ;
  const longText = '```js\nconst x = 1;\n```\n第一步做了很多事情，写了很长的代码，跑了测试，全部通过了。' +
    '第二步又做了很多事情，改了好几个文件，也全部通过了。最后结论：都弄好了，没有问题，你可以放心。';
  const chunks = simplify(longText);
  let allShort = true;
  let hasMarkdown = false;
  for (const c of chunks) {
    if (c.length > 40) allShort = false;
    if (c.includes('```') || c.includes('**')) hasMarkdown = true;
  }
  check('简化：1~3 条', chunks.length >= 1 && chunks.length <= 3);
  check('简化：每条 ≤40 字', allShort);
  check('简化：无 Markdown 碎片', hasMarkdown === false);

  // reporter 空 summary 兜底句
  const sent = [];
  const cfg = { owner: { qq: '1427162657' } };
  const reporter = createDispatchReporter({
    readCfg: () => cfg,
    discover: async () => '',
    fetchImpl: async () => ({ ok: false, status: 405, body: { cancel: async () => {} } }),
    simplifyFactory: async () => simplify,
    bridgeFactory: async () => () => ({
      sendReply: async (kind, target, text) => { sent.push(text); return true; },
    }),
    log: () => {},
  });
  // discover 返回空 → postSurfcore 失败 → 走自发；空 summary 用兜底句
  await reporter({ taskId: 't3', channel: 'qq', ok: true, summary: '' });
  check('空 summary：兜底句', sent.length === 1 && sent[0] === '弄好了，细节在 DSH 里');
}

/* ── 4. engine：同一 taskId 只回报一次 + reported 标记落盘 ──────────────── */
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-report-test-'));
  const alive = new Map();
  const api = {
    callUnary: async (method, payload) => {
      const state = alive.get(payload.sessionId);
      return { result: { ok: true, value: { running: state ? state.running : false, cursor: 1 } } };
    },
    workspace: { create: async () => ({ result: { ok: true, value: { workspace: {} } } }), rename: async () => ({ result: { ok: true, value: {} } }) },
    sessions: {
      create: async () => { const sid = `s-${Math.random()}`; alive.set(sid, { running: false }); return { result: { ok: true, value: { sessionId: sid } } }; },
      prompt: async ({ sessionId }) => { alive.set(sessionId, { running: true }); return { result: { ok: true, value: {} } }; },
    },
    events: { follow: () => {} },
  };
  const unwrap = (res) => res.result.value;
  const reports = [];
  const d = createTaskDispatcher({
    api, log: () => {}, unwrap, stateDir: tmp,
    readCfg: () => ({ socialV2: { channelBindings: { qq: { workspacePath: tmp, dispatchEnabled: true } } } }),
    writeCfg: () => {},
    onReport: async (r) => { reports.push(r); return { ok: true }; },
  });
  const r = await d.dispatch({ channel: 'qq', task: '帮我做一个很长的任务，整理一堆东西并写好报告' });
  await new Promise((res) => setTimeout(res, 150));
  await d.poll();
  const sess = d.list().running[0];
  if (sess) alive.set(sess.sessionId, { running: false });
  await new Promise((res) => setTimeout(res, 50));
  await d.poll();
  check('去重：完成回报 1 次', reports.length === 1);
  // 任务表 reported 标记
  const disk = JSON.parse(fs.readFileSync(path.join(tmp, 'dispatch-tasks.json'), 'utf8'));
  const settled = disk.recent.find((x) => x.taskId === r.taskId);
  check('reported 标记落盘', settled && settled.reported === true);
  // 再 flush 一次不重复
  const extra = await d.flushUnreported();
  check('去重：flush 不再重发', extra === 0 && reports.length === 1);
  fs.rmSync(tmp, { recursive: true, force: true });
}

/* ── 5. 重启恢复：已完成未回报任务 → flushUnreported 补发 ──────────────── */
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-restart-test-'));
  const taskId = 'dt-done-unreported';
  fs.writeFileSync(path.join(tmp, 'dispatch-tasks.json'), JSON.stringify({
    version: 1,
    updatedAt: Date.now(),
    tasks: [],
    recent: [{
      taskId, channel: 'qq', ok: true, reason: 'idle', summary: '重启前就做完了',
      startedAt: Date.now() - 10000, finishedAt: Date.now() - 5000, reported: false,
    }],
  }, null, 2), 'utf8');
  const reports = [];
  const api = { callUnary: async () => ({ result: { ok: true, value: {} } }), workspace: { create: async () => ({ result: { ok: true, value: {} } }), rename: async () => ({ result: { ok: true, value: {} } }) }, sessions: { create: async () => ({ result: { ok: true, value: {} } }), prompt: async () => ({ result: { ok: true, value: {} } }) }, events: { follow: () => {} } };
  const d = createTaskDispatcher({
    api, log: () => {}, unwrap: (res) => res.result.value, stateDir: tmp,
    readCfg: () => ({ socialV2: { channelBindings: {} } }), writeCfg: () => {},
    onReport: async (r) => { reports.push(r); return { ok: true }; },
  });
  const sent = await d.flushUnreported();
  check('重启补发：补发 1 条', sent === 1);
  check('重启补发：内容是历史任务', reports.length === 1 && reports[0].taskId === taskId);
  const disk = JSON.parse(fs.readFileSync(path.join(tmp, 'dispatch-tasks.json'), 'utf8'));
  check('重启补发：标记 reported', disk.recent[0].reported === true);
  fs.rmSync(tmp, { recursive: true, force: true });
}

/* ── 6. dispatchReportTarget ────────────────────────────────────────────── */
check('目标：owner.qq 优先', dispatchReportTarget({ owner: { qq: '111' }, qqBridge: { owner: '222' } }) === '111');
check('目标：回落 qqBridge.owner', dispatchReportTarget({ owner: {}, qqBridge: { owner: '222' } }) === '222');
check('目标：都没有给空', dispatchReportTarget({}) === '');

console.log(`\n${fail === 0 ? 'ALL PASS' : 'SOME FAILED'} (${pass}/${pass + fail})`);
process.exit(fail === 0 ? 0 : 1);

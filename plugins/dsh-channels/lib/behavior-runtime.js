/**
 * 行为运行时组装层（2026-12-03 架构独立化 Phase E）。
 *
 * 职责：把「DSH 会话 AI 回合 + channels.json 配置 + channels-state 账本 + B站 API」
 * 组装成 lib/bili/scheduler.js 与 lib/douyin-behavior.js 需要的运行时单例，
 * 供 host.js 启动、client-api.js 端点读写共用（与 qq-bridge 的 getQqBridge 同模式）。
 *
 * AI 回合（与 qq-bridge runtime 同一套 DSH 调用序列，精简版）：
 *   discoverDshBaseUrl → createDshClient → bindings.<channel> 会话
 *   （session/list + pickSession，缺则 session/create）→ session/prompt(mode:queue)
 *   → session/wait 轮询（预算 4 分钟）→ assistant 文本。
 *
 * 编码约定：本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 *
 * 长任务派发触发点（2026-12-04）：B站/抖音的 inbound 文本经本文件 buildAiRound 进入
 * DSH 会话。判定为长任务且该通道 dispatchEnabled 时，先转派发引擎（走通道绑定的工作区/
 * 会话），本轮不再走本体短回复；派发失败或未开启则原样降级回本体。同一内容指纹只派发一次。
 */
import path from 'node:path';
import { createDshClient, discoverDshBaseUrl, getDispatchService, unwrap, DISPATCH_STATE_DIR } from './dispatch-service.js';
import { readChannels, STATE_DIR } from './store.js';
import { createMemoryV2Link } from './memory-v2-link.js';
import { pickSession } from './qq-bridge.js';
import { isLongTask, judgeDispatch } from './task-dispatch.js';
import { DISPATCHED_MARKER } from './dispatch-marker.js';
import * as biliApi from './bili/api.js';
import { createBiliMemory } from './bili/memory.js';
import { createBiliScheduler } from './bili/scheduler.js';
import { createDouyinBehavior } from './douyin-behavior.js';

const ROUND_BUDGET_MS = 4 * 60 * 1000;
const ROUND_STEP_MS = 2500;
const ROUND_SETTLE_MS = 12000;

function isPlainObject(v) {
  if (!v) return false;
  if (typeof v !== 'object') return false;
  if (Array.isArray(v)) return false;
  return true;
}

function defaultLog(msg) {
  try { console.log(`[dsh-channels] ${msg}`); } catch { /* 日志失败不影响主链路 */ }
}

function shortError(error) {
  const t = error ? String(error.message ? error.message : error) : String(error);
  return t.slice(0, 160);
}

/** 单进程共享的 DSH 客户端（端口漂移即重建）。 */
let dshClient = null;
let dshBase = '';

async function ensureDsh(note) {
  const base = await discoverDshBaseUrl();
  if (!base) throw new Error('未发现正在运行的 DSH（回环探测为空）');
  if (dshClient === null) {
    dshClient = createDshClient({ baseUrl: base });
    dshBase = base;
    return dshClient;
  }
  if (dshBase !== base) {
    dshClient = createDshClient({ baseUrl: base });
    dshBase = base;
  }
  return dshClient;
}

/** 拿（或建）channel 对应的绑定会话；返回 sessionId。 */
async function bindingSessionId(channel, note) {
  const api = await ensureDsh(note);
  let known = '';
  let chatPath = '';
  try {
    const svc = await getDispatchService(note);
    if (svc) {
      const bindings = svc.bindingsView();
      const hasChannel = isPlainObject(bindings) ? isPlainObject(bindings[channel]) : false;
      const one = hasChannel ? bindings[channel] : {};
      known = String(one.sessionId === undefined ? '' : one.sessionId).trim();
      chatPath = String(one.workspacePath === undefined ? '' : one.workspacePath).trim();
      // 2026-12-06 绑定兜底：通道自己没绑工作区时回落 global.work 的绑定，
      // 都没有才落 state 兜底目录——行为线不再开在野目录里。
      if (chatPath === '') {
        const g = isPlainObject(bindings) ? bindings.global : null;
        const work = isPlainObject(g) ? g.work : null;
        const workPath = isPlainObject(work) ? String(work.workspacePath === undefined ? '' : work.workspacePath).trim() : '';
        if (workPath !== '') {
          chatPath = workPath;
          if (known === '') {
            known = String(work.sessionId === undefined ? '' : work.sessionId).trim();
          }
          note(`[behavior] ${channel} 未绑工作区，回落 global.work：${chatPath}`);
        }
      }
    }
  } catch (error) {
    note(`[behavior] bindings 读取失败（${channel}），按无绑定处理：${shortError(error)}`);
  }
  try {
    const response = await api.callUnary('session/list', {});
    const items = isPlainObject(unwrap(response, 'session/list')) ? unwrap(response, 'session/list') : {};
    const list = Array.isArray(items.items) ? items.items : [];
    const hit = pickSession(list, { sessionId: known, chatWorkspacePath: chatPath });
    if (hit) {
      const hasSid = isPlainObject(hit) ? Boolean(hit.sessionId) : false;
      const sid = hasSid ? String(hit.sessionId) : '';
      if (sid !== '') return sid;
    }
  } catch (error) {
    note(`[behavior] session/list 失败（${channel}），改走新建：${shortError(error)}`);
  }
  const params = {};
  params.cwd = chatPath !== '' ? chatPath : path.join(STATE_DIR, 'channels-state', `behavior-${channel}`);
  const created = await api.callUnary('session/create', params);
  const value = unwrap(created, 'session/create');
  const hasSid = isPlainObject(value) ? Boolean(value.sessionId) : false;
  const sid = hasSid ? String(value.sessionId) : '';
  if (sid === '') throw new Error('session/create 没有返回 sessionId');
  note(`[behavior] ${channel} 会话已创建：…${sid.slice(-8)}`);
  return sid;
}

/** 从 session/wait 输出里取 assistant 文本（与 qq-bridge summarizeRecords 同口径）。 */
function summarizeWait(value) {
  let records = [];
  if (isPlainObject(value)) {
    if (isPlainObject(value.output)) {
      if (Array.isArray(value.output.records)) records = value.output.records;
    }
  }
  const texts = [];
  for (const record of records) {
    if (!isPlainObject(record)) continue;
    const event = isPlainObject(record.event) ? record.event : null;
    if (!event) continue;
    if (event.type !== 'assistant/message') continue;
    const data = isPlainObject(event.data) ? event.data : {};
    const message = isPlainObject(data.message) ? data.message : null;
    const content = message === null ? [] : (Array.isArray(message.content) ? message.content : []);
    for (const block of content) {
      if (!isPlainObject(block)) continue;
      if (block.type !== 'text') continue;
      if (typeof block.text === 'string') texts.push(block.text);
    }
  }
  return texts.join('\n').trim();
}

/** 投 prompt 并轮询回复（精简预算 4 分钟）。 */
async function promptAndPoll(sessionId, prompt, note) {
  const api = await ensureDsh(note);
  const sentAt = Date.now();
  const response = await api.callUnary('session/prompt', { sessionId, mode: 'queue', content: [{ type: 'text', text: prompt }] });
  const value = unwrap(response, 'session/prompt');
  const accepted = isPlainObject(value) ? value.accepted === true : true;
  if (accepted === false) throw new Error('session/prompt 被拒绝（会话可能刚发过请求）');
  let observedRunning = false;
  let lastRunning = false;
  const deadline = Date.now() + ROUND_BUDGET_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, ROUND_STEP_MS));
    let waitValue = null;
    try {
      const wr = await api.callUnary('session/wait', { sessionId, timeoutMs: 1000, maxMessages: 8 });
      waitValue = unwrap(wr, 'session/wait');
    } catch (error) {
      const msg = shortError(error);
      if (/unknown|not.?found|unsupported|404/i.test(msg)) {
        const sr = await api.callUnary('session/state', { sessionId });
        const sv = unwrap(sr, 'session/state');
        lastRunning = isPlainObject(sv) ? sv.running === true : false;
        waitValue = { reason: lastRunning ? 'timeout' : 'idle', output: { records: [] } };
      } else {
        throw error;
      }
    }
    const st = isPlainObject(waitValue) ? waitValue : {};
    const runningNow = isPlainObject(st.state) ? st.state.running === true : (st.running === true);
    lastRunning = runningNow;
    if (runningNow) {
      observedRunning = true;
      continue;
    }
    if (observedRunning !== true) {
      if (Date.now() - sentAt < ROUND_SETTLE_MS) continue;
    }
    const summary = summarizeWait(waitValue);
    if (summary === '') continue;
    return summary;
  }
  throw new Error(lastRunning ? 'AI 回合轮询超时（仍在运行）' : 'AI 回合轮询超时（无输出）');
}

/* ── 长任务派发闸门（2026-12-04）──────────────────────────────────────────── */

const DEDUP_TTL_MS = 10 * 60 * 1000;
const DEDUP_MAX = 200;
/** channel|归一化正文 → 派发时间戳。behavior 重入时靠它挡住第二次开任务。 */
const dispatchedFingerprints = new Map();

function normalizeInbound(text) {
  return String(text === undefined ? '' : text).trim().replace(/\s+/g, ' ');
}

/** 内容指纹含 channel：B站与抖音同一句话互不串味。 */
function dispatchFingerprint(channel, text) {
  return String(channel) + '|' + normalizeInbound(text);
}

/** 不派发理由的一句话（写日志用）：命中词拼在后面，一眼看出为什么没派。 */
function judgeWhy(text) {
  const verdict = judgeDispatch(text);
  if (verdict.hit === '') return verdict.reason;
  return `${verdict.reason}，命中 ${verdict.hit}`;
}

function pruneDedup(nowMs) {
  for (const [key, at] of dispatchedFingerprints) {
    if (nowMs - at > DEDUP_TTL_MS) dispatchedFingerprints.delete(key);
  }
  while (dispatchedFingerprints.size > DEDUP_MAX) {
    const oldest = dispatchedFingerprints.keys().next().value;
    dispatchedFingerprints.delete(oldest);
  }
}

function isRecentDispatch(fingerprint, nowMs) {
  const at = dispatchedFingerprints.get(fingerprint);
  if (typeof at !== 'number') return false;
  return nowMs - at <= DEDUP_TTL_MS;
}

function markDispatched(fingerprint, nowMs) {
  pruneDedup(nowMs);
  dispatchedFingerprints.set(fingerprint, nowMs);
}

/** 仅供测试：清空派发去重表。 */
export function __resetDispatchDedup() {
  dispatchedFingerprints.clear();
}

/**
 * 派发闸门：inboundText 是真正的 inbound 用户文本（B站私信 lastText / 抖音 im 正文）。
 * 定时提示词（awaken / follow）不传 inboundText，因此完全不受本闸门影响。
 * 返回 { dispatched:true, taskId } 表示已派发，调用方必须跳过本体短回复；
 * 其余情况返回 { dispatched:false, reason }，调用方照旧走本体。
 *
 * @param {'bili'|'douyin'} channel
 * @param {string} inboundText
 * @param {(msg:string)=>void} note
 * @param {() => Promise<object>} getSvc 仅测试注入；缺省取 getDispatchService
 */
export async function dispatchGate(channel, inboundText, note, getSvc) {
  const body = normalizeInbound(inboundText);
  if (body === '') return { dispatched: false, reason: 'empty' };
  const fingerprint = dispatchFingerprint(channel, body);
  const nowMs = Date.now();
  if (isRecentDispatch(fingerprint, nowMs)) {
    note(`[behavior] ${channel} 内容指纹近期已派发，跳过重复开任务`);
    return { dispatched: true, reason: 'duplicate', taskId: '' };
  }
  if (!isLongTask(body)) {
    // 2026-12-05：不派发也要留一行理由，下次能直接看出为什么没派。
    note(`[behavior] ${channel} 不派发（${judgeWhy(body)}），走本体回复`);
    return { dispatched: false, reason: 'short-task' };
  }
  let svc = null;
  try {
    const loadSvc = typeof getSvc === 'function' ? getSvc : (() => getDispatchService(note));
    svc = await loadSvc();
  } catch (error) {
    note(`[behavior] ${channel} 派发服务不可用，降级本体：${shortError(error)}`);
    return { dispatched: false, reason: 'service-error' };
  }
  if (!svc) {
    note(`[behavior] ${channel} 派发服务为空，降级本体`);
    return { dispatched: false, reason: 'service-unavailable' };
  }
  let attempt = null;
  try {
    attempt = await svc.tryDispatch(channel, body);
  } catch (error) {
    note(`[behavior] ${channel} tryDispatch 异常，降级本体：${shortError(error)}`);
    return { dispatched: false, reason: 'dispatch-error' };
  }
  if (!attempt) {
    note(`[behavior] ${channel} tryDispatch 无返回，降级本体`);
    return { dispatched: false, reason: 'dispatch-empty' };
  }
  if (attempt.dispatched !== true) {
    const why = typeof attempt.reason === 'string' ? attempt.reason : 'rejected';
    note(`[behavior] ${channel} 未派发（${why}），走本体回复`);
    return { dispatched: false, reason: why };
  }
  const taskId = typeof attempt.taskId === 'string' ? attempt.taskId : '';
  markDispatched(fingerprint, nowMs);
  note(`[behavior] ${channel} 长任务已派发（${taskId}），本轮跳过本体短回复`);
  return { dispatched: true, taskId, reason: '' };
}

/** 通用 aiRound：投递到 channel 的绑定会话。
 *  第三参数 inboundText 为 inbound 用户原文；给了才走派发闸门。
 *  第三参数 getSvc 仅供测试注入派发服务（第四参）。 */
export function buildAiRound(channel, log, getSvc) {
  const note = typeof log === 'function' ? log : defaultLog;
  return async function aiRound(prompt, kind, inboundText) {
    const gate = await dispatchGate(channel, inboundText, note, getSvc);
    if (gate.dispatched === true) return DISPATCHED_MARKER;
    const sessionId = await bindingSessionId(channel, note);
    note(`[behavior] AI 回合投递（${channel}/${kind}）：…${sessionId.slice(-8)}`);
    return promptAndPoll(sessionId, prompt, note);
  };
}

/* ── B站 调度器单例 ─────────────────────────────────────────────────────────── */

let biliSchedulerSingleton = null;

/** channels.json 里 B站 凭据文件路径（client-api 端点展示「凭据在不在」用，不回显路径）。 */
export function biliCredFile() {
  try {
    const cfg = readChannels();
    const hasBili = isPlainObject(cfg.channels) ? isPlainObject(cfg.channels.bili) : false;
    const bili = hasBili ? cfg.channels.bili : {};
    return String(bili.credFile === undefined ? '' : bili.credFile).trim();
  } catch {
    return '';
  }
}

/** apiFactory：把 credFile 绑进 api.js 的每个方法（调用方不再传凭据路径）。 */
export function buildBiliApiFactory(credFile) {
  const file = String(credFile ? credFile : '');
  return {
    nav: () => biliApi.nav(file),
    feedPopular: (opts) => biliApi.feedPopular(file, opts),
    like: (bvid) => biliApi.like(file, bvid),
    fav: (bvid, folderId) => biliApi.fav(file, bvid, folderId),
    comment: (bvid, message) => biliApi.comment(file, bvid, message),
    dynamicPost: (text) => biliApi.dynamicPost(file, text),
    dmSessions: () => biliApi.dmSessions(file),
    dmSend: (toMid, text) => biliApi.dmSend(file, toMid, text),
    credView: () => biliApi.credView(file),
  };
}

export function getBiliScheduler(log) {
  const note = typeof log === 'function' ? log : defaultLog;
  if (biliSchedulerSingleton) return biliSchedulerSingleton;
  const memory = createBiliMemory({ stateDir: DISPATCH_STATE_DIR, log: note });
  biliSchedulerSingleton = createBiliScheduler({
    apiFactory: () => buildBiliApiFactory(biliCredFile()),
    aiRound: buildAiRound('bili', note),
    memory,
    getConfig: () => {
      try {
        const cfg = readChannels();
        return isPlainObject(cfg.biliScheduler) ? cfg.biliScheduler : {};
      } catch {
        return {};
      }
    },
    log: note,
  });
  return biliSchedulerSingleton;
}

/* ── 抖音行为单例 ───────────────────────────────────────────────────────────── */

let douyinBehaviorSingleton = null;

export function getDouyinBehavior(log) {
  const note = typeof log === 'function' ? log : defaultLog;
  if (douyinBehaviorSingleton) return douyinBehaviorSingleton;
  const memoryLink = createMemoryV2Link({ config: readChannels(), log: note });
  douyinBehaviorSingleton = createDouyinBehavior({
    aiRound: buildAiRound('douyin', note),
    // 记忆落点：memory-v2（经 memory-v2-link 的 rememberChat，source 走通道默认；
    // 正文自带「抖音跟随」语境，可在 v2 检索时辨认）。
    memoryWrite: async (entry) => {
      if (memoryLink.enabled !== true) return { ok: false, why: 'memory-v2-disabled' };
      const text = entry ? String(entry.text ? entry.text : '') : '';
      const mood = entry ? String(entry.mood ? entry.mood : '') : '';
      const ok = await memoryLink.rememberChat({ text, mood });
      return { ok: ok === true };
    },
    getConfig: () => {
      try {
        const cfg = readChannels();
        return isPlainObject(cfg.douyinBehavior) ? cfg.douyinBehavior : {};
      } catch {
        return {};
      }
    },
    log: note,
  });
  return douyinBehaviorSingleton;
}

/** 测试钩子（重置单例；仅测试用）。 */
export function __resetBehaviorRuntimes() {
  biliSchedulerSingleton = null;
  douyinBehaviorSingleton = null;
  dshClient = null;
  dshBase = '';
}

export default { buildAiRound, getBiliScheduler, getDouyinBehavior, buildBiliApiFactory };

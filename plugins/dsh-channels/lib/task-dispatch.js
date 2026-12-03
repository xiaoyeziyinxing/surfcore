/**
 * 通道任务派发引擎（dsh-channels 版，2026-12-03 架构独立化 Phase C：借鉴重写自
 * surfcore src/task-dispatch.js，逻辑等价、代码归属本插件）。
 *
 * 目的：把「长任务」从当前对话里摘出来，丢到该通道绑定的工作区会话里独立跑，
 * 主链路立刻返回、继续聊天；跑完再由 poll() 发现并回报。
 *
 * 链路（Phase C 之后）：
 *   surfcore 桥接（消息壳）--HTTP try-dispatch--> client-api.js 的 /dispatch
 *   --> dispatch-service.js（本插件进程内）--> 本引擎 --> DSH 宿主 API（session/*）。
 *   任务完成时 onReport 回调 surfcore 的 /dispatch-report，由 surfcore 发 QQ 私信。
 *
 * 设计约束（都是踩过的坑）：
 *   · 副作用全部注入（api / log / unwrap / stateDir / readCfg / writeCfg / onReport），
 *     本文件不 import 桥接的任何东西，也不 import surfcore，可以被单测直接跑。
 *   · 任务落盘（dispatch-tasks.json，位于注入的 stateDir，即
 *     ~/.dsh/surfcore/channels-state/）：宿主重启后仍能继续监控，不会把在跑的任务弄丢。
 *   · 只认 session/wait 的 reason：idle 才算完成；input-required 说明它在等人，
 *     不能当完成（否则会把「卡住」报成「做完了」）。
 *   · 不写 && / || / ??：本仓库的 no-ops 工具会把它们改写成 __lvXX 包装，破坏语义。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/** 派发任务可能用到的通道。顺序即设置页顺序。 */
export const DISPATCH_CHANNELS = ['qq', 'bili', 'douyin'];

const CHANNEL_LABELS = { qq: 'QQ', bili: 'B站', douyin: '抖音' };

/** 派发出去后多久还没被会话接住，就算启动失败。 */
const START_TIMEOUT_MS = 90 * 1000;

/** 送出后至少等这么久，才允许判定完成：避免 prompt 刚入队、回合还没起来时误判 idle。 */
const SETTLE_MS = 20 * 1000;

/** 已完成任务在内存里保留的条数上限（只用于诊断，不参与轮询）。 */
const DONE_KEEP = 50;

/** 判定「长任务」的关键词。宁可少派，也不要让一句闲聊把对话抢走。 */
const LONG_TASK_KEYWORDS = [
  '帮我', '做一下', '写一个', '整理', '研究', '查一下',
  '实现', '修复', '部署', '批量',
];

/** 正文长度达到这个值（去掉空白后）就当长任务。 */
const LONG_TASK_MIN_CHARS = 40;

function channelLabel(channel) {
  const label = CHANNEL_LABELS[channel];
  if (typeof label === 'string') return label;
  return String(channel);
}

function str(value) {
  if (value === undefined) return '';
  if (value === null) return '';
  return String(value);
}

/**
 * 这个字符串像不像「路径」而不是 DSH 的工作区 id。
 *
 * 背景（2026-12-03）：设置页让主人直接挑工作区，而 DSH **没有**「按路径列工作区」的
 * 接口（workspace/list 不存在），所以约定 **workspaceId = 工作区路径字符串**。
 * 引擎据此分辨两种绑定：
 *   · workspaceId 是路径 → 主人挑的工作区 → 用 session/create 的 cwd 建会话
 *   · workspaceId 是 DSH 真正的 id → 引擎自己建的工作区 → 照旧用 workspaceId 建会话
 */
function looksLikePath(value) {
  const text = str(value).trim();
  if (text === '') return false;
  if (text.includes('/')) return true;
  if (text.includes('\\')) return true;
  if (/^[A-Za-z]:/.test(text)) return true;
  return false;
}

function shortError(error) {
  const message = str(error?.message ?? error);
  if (message.length <= 200) return message;
  return `${message.slice(0, 200)}…`;
}

/**
 * 文本是否算「长任务」：长度够 或 命中任务类关键词。
 * 纯函数，方便单测；surfcore 桥接经 try-dispatch 端点间接用它。
 */
export function isLongTask(text) {
  const body = str(text).trim();
  if (body === '') return false;
  const dense = body.replace(/\s+/g, '');
  if (dense.length >= LONG_TASK_MIN_CHARS) return true;
  for (const keyword of LONG_TASK_KEYWORDS) {
    if (body.includes(keyword)) return true;
  }
  return false;
}

function newTaskId() {
  const stamp = Date.now().toString(36);
  const rand = crypto.randomBytes(4).toString('hex');
  return `dt-${stamp}-${rand}`;
}

function summarizeRecords(records) {
  const texts = [];
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    const event = record.event;
    if (!event || typeof event !== 'object') continue;
    if (event.type !== 'assistant/message') continue;
    const content = event.data?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type !== 'text') continue;
      if (typeof block.text !== 'string') continue;
      texts.push(block.text);
    }
  }
  return texts.join('\n').trim();
}

/**
 * @param {object} options
 * @param {object} options.api            DSH 客户端（要有 callUnary / sessions / workspace / events）
 * @param {Function} options.log          日志函数
 * @param {Function} options.unwrap       DSH 响应信封的 unwrap
 * @param {string} options.stateDir       状态目录（任务表落这里；本插件用 channels-state/）
 * @param {Function} options.readCfg      返回当前 cfg（socialV2 视图，由 dispatch-service 适配）
 * @param {Function} options.writeCfg     写入通道绑定：writeCfg(target, patch)（target='global' 或通道名）
 * @param {Function} options.onReport     完成回报：onReport({ taskId, channel, ok, summary })
 */
export function createTaskDispatcher({ api, log, unwrap, stateDir, readCfg, writeCfg, onReport }) {
  const tasksFile = path.join(stateDir, 'dispatch-tasks.json');
  const tasks = new Map();
  const finished = [];
  let polling = false;

  function note(message) {
    try { log(`[派发] ${message}`); } catch { /* 日志失败不影响派发 */ }
  }

  // ── 任务表落盘 ────────────────────────────────────────────────────────────
  function saveTasks() {
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      const payload = {
        version: 1,
        updatedAt: Date.now(),
        tasks: Array.from(tasks.values()),
        recent: finished.slice(-DONE_KEEP),
      };
      const tmp = `${tasksFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, tasksFile);
    } catch (error) {
      note(`任务表写入失败：${shortError(error)}`);
    }
  }

  function loadTasks() {
    try {
      const text = fs.readFileSync(tasksFile, 'utf8');
      const parsed = JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text);
      const list = Array.isArray(parsed?.tasks) ? parsed.tasks : [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const taskId = str(item.taskId);
        if (taskId === '') continue;
        if (str(item.status) !== 'running') continue;
        tasks.set(taskId, {
          taskId,
          channel: str(item.channel),
          sessionId: str(item.sessionId),
          status: 'running',
          startedAt: Number(item.startedAt) || Date.now(),
          sentAt: Number(item.sentAt) || 0,
          observedRunning: item.observedRunning === true,
          task: str(item.task),
          meta: (item.meta && typeof item.meta === 'object') ? item.meta : {},
        });
      }
      const recent = Array.isArray(parsed?.recent) ? parsed.recent : [];
      for (const one of recent) finished.push(one);
      if (tasks.size > 0) note(`从任务表恢复 ${tasks.size} 个未完成任务`);
    } catch (error) {
      if (error?.code !== 'ENOENT') note(`任务表读取失败（按空表继续）：${shortError(error)}`);
    }
  }

  // ── 配置 ──────────────────────────────────────────────────────────────────
  /**
   * 全局绑定（2026-12-03 拆分 chat/work）：socialV2.globalBinding =
   * { enabled, chat:{…}, work:{…} }。派发只关心 work 段（聊天会话归属在 chat 段，
   * 由 surfcore 桥接侧处理，与派发无关）。开关字段名是 enabled。
   * 兼容旧格式：顶层直接是 workspacePath/sessionId（旧的全局绑定本来就是派发用的）
   * → 当 work 段读。数据真实落点是 channels.json 顶层 bindings（dispatch-service
   * 的 readCfg/writeCfg 负责把 bindings 段适配成这里的 socialV2 视图）。
   */
  function readGlobalBinding() {
    const empty = { workspacePath: '', workspaceId: '', sessionId: '', enabled: false, agentPreset: '', isGlobal: true };
    let cfg = null;
    try { cfg = readCfg(); } catch { return empty; }
    if (!cfg || typeof cfg !== 'object') return empty;
    const social = cfg.socialV2;
    if (!social || typeof social !== 'object') return empty;
    const raw = social.globalBinding;
    if (!raw || typeof raw !== 'object') return empty;
    // 新格式读 work 段；没有 work 段（旧格式/裸对象）→ 顶层就是派发字段。
    let work = raw.work;
    if (!work || typeof work !== 'object' || Array.isArray(work)) work = raw;
    return {
      workspacePath: str(work.workspacePath),
      workspaceId: str(work.workspaceId),
      sessionId: str(work.sessionId),
      enabled: raw.enabled === true,
      agentPreset: str(work.agentPreset),
      isGlobal: true,
    };
  }

  /**
   * 全局派发是否生效：enabled 且 work 段至少指定了会话或工作区之一。
   * 生效时所有通道共用这一份绑定（优先级高于通道绑定）。
   * chat 段（对话工作区）不参与这个判定——聊天会话归属与派发互不影响。
   */
  function globalActive() {
    const g = readGlobalBinding();
    if (g.enabled !== true) return false;
    if (g.sessionId !== '') return true;
    if (g.workspaceId !== '') return true;
    if (g.workspacePath !== '') return true;
    return false;
  }

  /**
   * 读某通道生效的绑定：
   *   1. 全局绑定生效（enabled 且有会话/工作区）→ 用全局绑定，dispatchEnabled 恒为 true；
   *   2. 否则用该通道自己的绑定（向后兼容）。
   * isGlobal 标记告诉 persistBinding 回写时写到哪一份。
   */
  function readBinding(channel) {
    if (globalActive()) {
      const g = readGlobalBinding();
      return {
        workspacePath: g.workspacePath,
        workspaceId: g.workspaceId,
        sessionId: g.sessionId,
        dispatchEnabled: true,
        agentPreset: g.agentPreset,
        isGlobal: true,
      };
    }
    const empty = { workspacePath: '', workspaceId: '', sessionId: '', dispatchEnabled: false, agentPreset: '', isGlobal: false };
    let cfg = null;
    try { cfg = readCfg(); } catch { return empty; }
    if (!cfg || typeof cfg !== 'object') return empty;
    const social = cfg.socialV2;
    if (!social || typeof social !== 'object') return empty;
    const all = social.channelBindings;
    if (!all || typeof all !== 'object') return empty;
    const raw = all[channel];
    if (!raw || typeof raw !== 'object') return empty;
    return {
      workspacePath: str(raw.workspacePath),
      workspaceId: str(raw.workspaceId),
      sessionId: str(raw.sessionId),
      dispatchEnabled: raw.dispatchEnabled === true,
      agentPreset: str(raw.agentPreset),
      isGlobal: false,
    };
  }

  /** 回写绑定：全局生效时写回全局绑定的 work 段（dispatch-service 侧 writeCfg
   *  只把 target='global' 的 patch 并进 work 段，chat 段原样保留），否则写回该通道自己的绑定。
   *  writeCfg 由 dispatch-service 注入，target 是 'global' 或通道名。 */
  function persistBinding(channel, patch) {
    try {
      const target = globalActive() ? 'global' : channel;
      writeCfg(target, patch);
    } catch (error) {
      note(`${channelLabel(channel)} 绑定写回配置失败：${shortError(error)}`);
    }
  }

  // ── 会话 ──────────────────────────────────────────────────────────────────
  /** 会话还在不在。只有明确的 not-found 才算失效；网络/鉴权错误照常抛出。 */
  async function sessionAlive(sessionId) {
    const response = await api.callUnary('session/state', { sessionId });
    unwrap(response, 'session/state');
    return true;
  }

  async function createWorkspace(channel, workspacePath) {
    const created = unwrap(await api.workspace.create({ path: workspacePath }), 'workspace/create');
    const workspaceId = str(created?.workspace?.workspaceId);
    if (workspaceId === '') throw new Error('workspace/create 没有返回 workspaceId');
    if (created?.created === true) {
      try {
        await api.workspace.rename({ workspaceId, title: `${channelLabel(channel)} 派发` });
      } catch (error) {
        note(`工作区改名失败（不影响派发）：${shortError(error)}`);
      }
    }
    return workspaceId;
  }

  /**
   * 复用已存 sessionId；失效（session/not-found）就重建：
   * 工作区（有 id 直接用，没有就建 + 改名）→ 建会话 → 跟事件 → 回写配置。
   *
   * 2026-12-03 对齐设置页的「可选工作区 / 会话」：
   *   · 绑定里已有 sessionId 且会话还在 → 直接复用（主人指定的那个会话）。
   *   · 绑定里已有 sessionId 但会话没了（session/not-found）→ 按下面重建并回写。
   *   · 绑定里没有 sessionId：
   *       - 主人挑过工作区（workspaceId 就是路径）→ 用 session/create 的 cwd
   *         在那个目录里新建会话。DSH 的 session/create 接受「workspaceId 或 cwd
   *         二选一」，所以不需要先注册一个 DSH 工作区。
   *       - 什么都没挑 → 沿用旧路：建 DSH 工作区（channels-state/dispatch/<通道>）再建会话。
   */
  async function ensureSession(channel) {
    const binding = readBinding(channel);
    if (binding.sessionId !== '') {
      let alive = false;
      try {
        alive = await sessionAlive(binding.sessionId);
      } catch (error) {
        const message = shortError(error);
        if (!/not.?found|session\/not-found|unknown session|no such session/i.test(message)) throw error;
        alive = false;
      }
      if (alive) {
        api.events.follow(binding.sessionId);
        return binding.sessionId;
      }
      note(`${channelLabel(channel)} 的会话 ${binding.sessionId} 在 DSH 侧已不存在，重建`);
    }

    const defaultPath = path.join(stateDir, 'dispatch', channel);
    const chosenPath = binding.workspacePath.trim() !== '';
    let workspacePath = chosenPath ? path.resolve(binding.workspacePath) : defaultPath;
    // 只给了工作区标识（路径）、没给 workspacePath 时，用它当目录。
    if (!chosenPath && looksLikePath(binding.workspaceId)) {
      workspacePath = path.resolve(binding.workspaceId);
    }
    // 目录必须先在：workspace/create 对不存在的目录直接报 workspace/invalid-path（ENOENT）。
    fs.mkdirSync(workspacePath, { recursive: true });

    const preset = binding.agentPreset.trim();

    // 主人挑过工作区 → 直接按目录建会话，不动 DSH 的工作区注册表。
    const pickedByOwner = looksLikePath(binding.workspaceId)
      || (binding.workspaceId === '' && chosenPath && path.resolve(binding.workspacePath) !== path.resolve(defaultPath));
    if (pickedByOwner) {
      const params = { cwd: workspacePath };
      if (preset !== '') params.agentPreset = preset;
      const value = unwrap(await api.sessions.create(params), 'session/create');
      const sid = str(value?.sessionId);
      if (sid === '') throw new Error('session/create 没有返回 sessionId');
      api.events.follow(sid);
      // workspaceId 保持主人挑的那个（路径）不动，只回写会话与目录。
      persistBinding(channel, { sessionId: sid, workspacePath });
      note(`${channelLabel(channel)} 派发会话已创建：${sid}（工作区目录 ${workspacePath}）`);
      return sid;
    }

    let workspaceId = binding.workspaceId;
    let sessionId = '';
    const attempt = async (useExisting) => {
      let wsId = '';
      if (useExisting && workspaceId !== '') {
        wsId = workspaceId;
      } else {
        wsId = await createWorkspace(channel, workspacePath);
      }
      const params = { workspaceId: wsId };
      if (preset !== '') params.agentPreset = preset;
      const value = unwrap(await api.sessions.create(params), 'session/create');
      const sid = str(value?.sessionId);
      if (sid === '') throw new Error('session/create 没有返回 sessionId');
      return { wsId, sid };
    };

    let result = null;
    try {
      result = await attempt(workspaceId !== '');
    } catch (error) {
      // 存下来的 workspaceId 可能指向已被删掉的工作区：退一步用新建工作区再试一次。
      if (workspaceId === '') throw error;
      note(`工作区 ${workspaceId} 不可用（${shortError(error)}），改用新建工作区重试`);
      result = await attempt(false);
    }

    workspaceId = result.wsId;
    sessionId = result.sid;
    api.events.follow(sessionId);
    persistBinding(channel, { workspaceId, sessionId, workspacePath });
    note(`${channelLabel(channel)} 派发会话已创建：${sessionId}（工作区 ${workspaceId}）`);
    return sessionId;
  }

  // ── 完成判定 ──────────────────────────────────────────────────────────────
  async function readWaitValue(sessionId) {
    try {
      // timeoutMs 必须是**正数**：宿主对 0 会回 gateway/bad-request
      //「timeoutMs must be a positive supported timer delay」，这里给 1 秒，
      //既能等到会话自己跑完，也不会把 60 秒一轮的轮询卡住。
      const response = await api.callUnary('session/wait', { sessionId, timeoutMs: 1000, maxMessages: 8 });
      return unwrap(response, 'session/wait');
    } catch (error) {
      const message = shortError(error);
      // 老宿主没有 session/wait：回落到 session/state（只有 running 布尔，拿不到摘要）。
      if (!/unknown|not.?found|unsupported|invalid server-response|404/i.test(message)) throw error;
      const response = await api.callUnary('session/state', { sessionId });
      const state = unwrap(response, 'session/state');
      const running = state?.running === true;
      return {
        reason: running ? 'timeout' : 'idle',
        state,
        output: { records: [], truncated: false },
      };
    }
  }

  function stateOf(value) {
    const direct = value?.state;
    if (direct && typeof direct === 'object') return direct;
    // 老宿主回落路径把 state 塞在顶层：value 自身就是 SessionState。
    if (value && typeof value === 'object' && typeof value.running === 'boolean') return value;
    return {};
  }

  async function finish(record, ok, summary, reason) {
    tasks.delete(record.taskId);
    const settled = {
      taskId: record.taskId,
      channel: record.channel,
      ok,
      reason,
      summary: str(summary).slice(0, 2000),
      startedAt: record.startedAt,
      finishedAt: Date.now(),
    };
    finished.push(settled);
    while (finished.length > DONE_KEEP) finished.shift();
    saveTasks();
    note(`任务 ${record.taskId} 结束（${ok ? '成功' : '失败'} / ${reason}）`);
    if (typeof onReport === 'function') {
      try {
        await onReport({
          taskId: record.taskId,
          channel: record.channel,
          ok,
          summary: settled.summary,
        });
      } catch (error) {
        note(`回报失败（${record.taskId}）：${shortError(error)}`);
      }
    }
  }

  async function inspectTask(record, now) {
    if (record.sentAt === 0) {
      if (now - record.startedAt > START_TIMEOUT_MS) {
        await finish(record, false, '派发启动超时：绑定会话一直没有接住这条任务', 'start-timeout');
      }
      return;
    }
    let value = null;
    try {
      value = await readWaitValue(record.sessionId);
    } catch (error) {
      const message = shortError(error);
      if (/not.?found|session\/not-found|unknown session|no such session/i.test(message)) {
        await finish(record, false, '派发会话已消失（可能被归档或删除），无法取得执行结果', 'session-gone');
        return;
      }
      throw error;
    }
    const state = stateOf(value);
    if (state.running === true) {
      if (record.observedRunning !== true) {
        record.observedRunning = true;
        saveTasks();
      }
      return;
    }
    // 从没见它跑起来过：给一个静默窗口，别把「还没轮到」误判成「做完了」。
    if (record.observedRunning !== true && now - record.sentAt < SETTLE_MS) return;
    const reason = str(value?.reason);
    if (reason === 'input-required') {
      await finish(record, false, '任务停下来在等人确认（提问或审批），本次派发不再继续监控', 'input-required');
      return;
    }
    const summary = summarizeRecords(value?.output?.records ?? []);
    await finish(record, true, summary, 'idle');
  }

  /** 被 dispatch-service 的 60 秒定时器调用。 */
  async function poll() {
    if (polling) return 0;
    polling = true;
    let checked = 0;
    try {
      const now = Date.now();
      for (const record of Array.from(tasks.values())) {
        if (record.status !== 'running') continue;
        checked += 1;
        try {
          await inspectTask(record, now);
        } catch (error) {
          note(`检查任务 ${record.taskId} 失败：${shortError(error)}`);
        }
      }
    } finally {
      polling = false;
    }
    return checked;
  }

  // ── 派发 ──────────────────────────────────────────────────────────────────
  function buildPrompt(record, text) {
    return [
      `【派发任务 ${record.taskId}】来源通道：${channelLabel(record.channel)}`,
      '请在当前工作区里独立完成下面这件事。不要反问、不要等确认，按你自己的判断做完。',
      '',
      text,
      '',
      '完成后用一段简短的话总结：做了什么、结果如何、有没有留下没做完的部分（不超过 300 字）。',
      '这段总结会原样回报给发起人。',
    ].join('\n');
  }

  async function startTask(record, text) {
    let sessionId = '';
    try {
      sessionId = await ensureSession(record.channel);
    } catch (error) {
      await finish(record, false, `无法建立派发会话：${shortError(error)}`, 'session-failed');
      return;
    }
    record.sessionId = sessionId;
    saveTasks();
    try {
      const accepted = await api.sessions.prompt({
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: buildPrompt(record, text) }],
      });
      if (!accepted.result.ok) {
        const code = str(accepted.result.error?.code);
        const message = str(accepted.result.error?.message);
        await finish(record, false, `任务没有被接受：${code}: ${message}`, 'rejected');
        return;
      }
      record.sentAt = Date.now();
      saveTasks();
      note(`${channelLabel(record.channel)} 任务 ${record.taskId} 已送出（会话 ${sessionId}）`);
    } catch (error) {
      await finish(record, false, `发送失败：${shortError(error)}`, 'send-failed');
    }
  }

  /**
   * 派发一条任务：登记 → 落盘 → 后台送出 → 立刻返回。
   * 调用方拿到 { ok, taskId } 就可以跳过正常回合，不用等执行。
   */
  async function dispatch({ channel, task, meta }) {
    const text = str(task).trim();
    if (text === '') return { ok: false, code: 'dispatch.empty', error: '任务内容为空', hint: '把要做的事写成一句话再派发' };
    if (!DISPATCH_CHANNELS.includes(channel)) {
      return { ok: false, code: 'dispatch.channel', error: `不支持的通道：${channel}`, hint: `可用通道：${DISPATCH_CHANNELS.join(' / ')}` };
    }
    const taskId = newTaskId();
    const record = {
      taskId,
      channel,
      sessionId: '',
      status: 'running',
      startedAt: Date.now(),
      sentAt: 0,
      observedRunning: false,
      task: text.slice(0, 400),
      meta: (meta && typeof meta === 'object') ? meta : {},
    };
    tasks.set(taskId, record);
    saveTasks();
    void startTask(record, text).catch((error) => {
      note(`任务 ${taskId} 启动异常：${shortError(error)}`);
    });
    return { ok: true, taskId };
  }

  /** 诊断用：当前在跑 + 最近结束。 */
  function list() {
    return {
      running: Array.from(tasks.values()),
      recent: finished.slice(-20),
    };
  }

  /** 重置绑定：清空 sessionId / workspaceId（不动 workspacePath 和开关）。
   *  scope='global' 时清的是全局绑定的 work 段（保留 enabled 与 chat 段）；
   *  缺省清该通道绑定。 */
  function resetBinding(channel, scope) {
    const patch = { workspaceId: '', sessionId: '' };
    const target = scope === 'global' ? 'global' : channel;
    try {
      writeCfg(target, patch);
    } catch (error) {
      note(`${channelLabel(channel)} 绑定写回配置失败：${shortError(error)}`);
    }
    return { ok: true };
  }

  loadTasks();

  return { ensureSession, dispatch, poll, list, resetBinding, readBinding, readGlobalBinding, isLongTask, globalActive };
}

export default createTaskDispatcher;

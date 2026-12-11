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
 *   任务完成时 onReport 回报（优先由 dsh-channels 自己发 QQ；surfcore 中转保留兜底）。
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

/* ── 派发判定词表 ─────────────────────────────────────────────────────────────
 * 2026-12-05 收紧：长度不再是条件（长 ≠ 任务，抱怨长消息不再被误派）。
 * 2026-12-06 19:13 主人铁律再收紧方向反过来：宁可多派 ——
 *   「qq对话的会话还是在对话的会话中处理工作（头条），不要在对话的会话中工作，
 *    要让对话的会话把工作安排到绑定的工作会话中去…」
 * 事故：主人说「帮我写一篇头条文章」，聊天本体直接开工，违反铁律。
 * 结论：对话会话只当调度台。凡是「工作对象 + 动作意图」（含进度问询）都派给
 * 工作会话；问候、情绪交流、闲聊、为什么/怎么类疑问、抱怨反馈仍走本体聊天。
 * 拿不准偏向派：派错了工作会话也会把这句话接住，不会把对话吞掉。 */

/** 疑问 / 征询词：出现即当提问处理，走聊天。 */
const QUESTION_WORDS = [
  '怎么', '为什么', '为啥', '是不是', '能不能', '可不可以', '有没有',
  '多少', '什么', '哪', '吗', '呢',
];

/** 陈述句标记：主语是「我 + 已经发生的事」，那是反馈/叙述，不是指令。 */
const STATEMENT_WORDS = [
  '我刚才', '我刚刚', '我昨天', '我上次', '我之前', '我今早', '我早上',
  '我今天', '我这会', '我发现', '我看到', '我感觉', '我觉得', '我记得',
  '我以为', '我发了', '我刚发', '已经发过',
];

/** 抱怨 / 故障反馈词：症状描述，不是要做的事。 */
const COMPLAINT_WORDS = [
  '丢', '没了', '收不到', '没收到', '没有回应', '没回应', '不对', '有问题',
  '怎么回事', '石沉大海', '被吞', '漏了', '没反应', '不理我', '挂了', '坏了', '失败',
];

/** 「帮我/替我/给我」后面必须跟这些动词之一，才算指令（光有「帮我」不算）。 */
const ASK_HEADS = ['帮我', '帮忙', '替我', '给我'];

const ASK_VERBS = [
  '做', '改', '修', '写', '弄', '搞', '整理', '查', '找', '删', '加', '建',
  '生成', '装', '跑', '部署', '优化', '清理', '迁移', '接入', '实现', '排查',
  '看', '统计', '汇总', '分析', '导出', '重写', '补', '换', '测',
];

/** 不带「帮我」也成立的强指令词（动词 + 对象感）。只收命令式，不收「迁移/优化」这类
 *  既能当名词又能当动词的词——它们会让「我今天在弄迁移」这种陈述被误判成任务。 */
const ACTION_WORDS = [
  '修复', '实现', '部署', '重构', '排查并修', '写一个', '写个', '做个',
  '改一下', '改下', '加一个', '加个', '重写', '生成一个', '整理成',
];

/** 工作对象词（2026-12-06 铁律新增）：出现任一词说明这话在谈一件工作，
 *  配上动作意图（动作动词或进度问询）就交给工作会话，本体不当工作台。 */
const WORK_OBJECT_WORDS = [
  '头条', '文章', '写稿', '稿子', '发文', '发布', '星图', '插件', '脚本', '部署',
  '登录', '统计', '报表', '数据', '备份', '爬虫', '接口', '视频', '图文', '封面',
  '标题', '运营', '账号', '素材', '模板', '表格', '文档', '客户端', '工具',
];

/** 工作动作动词（配工作对象用）：工作对象 + 任一动词 → 有动作意图 → 派。 */
const WORK_VERBS = [
  '写', '改', '修', '做', '弄', '搞', '发', '删', '加', '建', '查', '找', '看',
  '装', '跑', '测', '补', '换', '整理', '清理', '优化', '导出', '生成', '重写',
  '部署', '迁移', '接入', '排查', '统计', '汇总', '分析', '上传', '同步', '登录',
  '排版', '校对', '剪辑', '搬运',
];

/** 工作进度问询（配工作对象用）：问的是活干到哪了，只有工作会话知道 → 派。
 *  例：「头条登录好了吗」——本体答不了，交给工作会话查完回报结果。 */
const WORK_STATUS_WORDS = [
  '好了吗', '好了没', '好了么', '完成了吗', '完成了没', '做完了吗', '做完了没',
  '做好了吗', '做好了没', '弄好了吗', '弄好了没', '搞定了吗', '搞定了没',
  '登上吗', '登上了吗', '登录好了', '发布了吗', '发布了没', '发出去了吗',
  '有结果吗', '有结果没', '结果出来了吗', '结果出了没', '生效了吗', '上线了吗',
  '跑完了吗', '到账了吗',
];

/** 问候 / 情绪 / 寒暄词（2026-12-06 铁律新增）：出现就是聊天，压过工作对象
 *  ——主人说「情绪交流不走工作会话」。「帮我+动词」优先级更高（见判定顺序）。 */
const CHAT_ONLY_WORDS = [
  '你好', '哈喽', '在吗', '早呀', '早安', '晚安', '早上好', '晚上好', '吃了吗',
  '睡了吗', '睡觉', '想你', '爱你', '抱抱', '么么', '好累', '太累', '累死',
  '好困', '困死', '开心', '高兴', '难过', '伤心', '生气', '气死', '委屈',
  '无聊', '哈哈', '嘿嘿', '嘻嘻', '心疼', '辛苦',
];

/** 正文长度上限：超过当「粘贴的材料」，不派。 */
const JUDGE_MAX_CHARS = 2000;

/** 「帮我+动词」命中时返回命中的短语；没命中返回空串。 */
function hitAskVerb(dense) {
  for (const head of ASK_HEADS) {
    let from = dense.indexOf(head);
    while (from >= 0) {
      const tail = dense.slice(from + head.length, from + head.length + 2);
      for (const verb of ASK_VERBS) {
        if (tail.startsWith(verb)) return head + verb;
      }
      from = dense.indexOf(head, from + 1);
    }
  }
  return '';
}

/** 词表里第一个出现的词；都没有返回空串。 */
function firstHit(dense, words) {
  for (const word of words) {
    if (dense.includes(word)) return word;
  }
  return '';
}

/** 会话复用策略（2026-12-04）：绑定里 sessionReuse === 'always-new' 才每次派发都新建；
 *  其余值（含缺省 / 旧配置）一律「优先复用最近会话」。 */
const REUSE_ALWAYS_NEW = 'always-new';

/** 防雪崩窗口（2026-12-04）：同一工作区目录在这个时间内刚建过的会话直接复用，
 *  不再开第二个——一次任务串行派发连环触发时最多只建一个新会话。 */
const CREATE_DEDUP_MS = 60 * 1000;

/** 只收普通对象；数组 / null / 其它类型一律 false。 */
function isPlainBinding(value) {
  if (value === null) return false;
  if (typeof value !== 'object') return false;
  if (Array.isArray(value)) return false;
  return true;
}

/** 路径宽松比较键：trim + 小写 + 反斜杠转正斜杠 + 去尾斜杠（Windows 两种斜杠混用）。 */
function pathKeyOf(value) {
  return str(value).trim().toLowerCase().replace(/\\/g, '/').replace(/\/+$/, '');
}

/** session/list 单项的 cwd（item.cwd 优先，回落 projections.values.workingDirectory）。 */
function cwdOfItem(item) {
  if (!isPlainBinding(item)) return '';
  const direct = str(item.cwd).trim();
  if (direct !== '') return direct;
  if (!isPlainBinding(item.projections)) return '';
  if (!isPlainBinding(item.projections.values)) return '';
  return str(item.projections.values.workingDirectory).trim();
}

/** session/list 单项的最近活跃时间（updatedAt；读不到按 0）。 */
function updatedAtOfItem(item) {
  if (!isPlainBinding(item)) return 0;
  const num = Number(item.updatedAt);
  if (Number.isFinite(num)) return num;
  return 0;
}

/**
 * 在 session/list 清单里挑「cwd 等于目标目录」的最近活跃且不在跑的会话。
 * 2026-12-04 主人明确要求：派发优先复用绑定工作区下的旧会话，别一直新建；
 * busy（running===true）的不复用——往在跑的会话里塞 prompt 会排队堆栈。
 */
function pickReusableItem(items, workspacePath) {
  const list = Array.isArray(items) ? items : [];
  const targetKey = pathKeyOf(workspacePath);
  if (targetKey === '') return null;
  let best = null;
  let bestAt = -1;
  for (const item of list) {
    if (!isPlainBinding(item)) continue;
    if (item.running === true) continue;
    if (pathKeyOf(cwdOfItem(item)) !== targetKey) continue;
    const at = updatedAtOfItem(item);
    if (at > bestAt) {
      best = item;
      bestAt = at;
    }
  }
  return best;
}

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
 * 派发判定（2026-12-06 主人铁律：工作类一律派发，宁可多派）。
 *
 * 返回 { dispatch, reason, hit }：
 *   · dispatch —— 工作类（会动手的活 / 活的进度问询）为 true；
 *   · reason   —— 中文理由（写日志用，一眼看出为什么派/没派）；
 *   · hit      —— 命中的词（没有就给空串）。
 *
 * 判定顺序（先硬指令，再排除，再按对象+意图确认）：
 *   1. 空文本 / 超长粘贴 → 不派；
 *   2. 「帮我 + 动词」（帮我写/帮我修…）→ 派，最硬的指令信号，压过情绪词；
 *   3. 问候 / 情绪 / 寒暄（你好/好累/晚安…）→ 不派，走本体聊天；
 *   4. 工作对象 + 进度问询（头条 + 好了吗）→ 派，进度只有工作会话知道；
 *   5. 纯陈述（我今天/我刚刚/我发现…）→ 不派，那是叙述；
 *   6. 疑问句（问号结尾或 怎么/为什么/是不是/吗…）→ 不派，那是提问，走本体聊天；
 *   7. 工作对象 + 动作动词（头条 + 写）→ 派（宁可多派，没有「帮我」也算活）；
 *   8. 强动作词（修复/实现/部署/重构…）→ 派；
 *   9. 抱怨 / 故障反馈（丢/没了/收不到…）→ 不派，那是反馈；
 *  10. 其余一律不派。
 *
 * 长度不是条件；拿不准偏向派（2026-12-06：派错了工作会话也会接住这句话）。
 * 纯函数，方便单测；QQ 桥接、B站/抖音闸门与 try-dispatch 端点都直接用它。
 */
export function judgeDispatch(text) {
  const body = str(text).trim();
  if (body === '') return { dispatch: false, reason: '空文本', hit: '' };
  const dense = body.replace(/\s+/g, '');
  if (dense.length > JUDGE_MAX_CHARS) {
    return { dispatch: false, reason: '超长（当粘贴材料，不派）', hit: '' };
  }
  // 1) 「帮我 + 动词」最硬，先认它：带它的话再带情绪词也是派活（帮我修下备份，我累死了）。
  const ask = hitAskVerb(dense);
  if (ask !== '') return { dispatch: true, reason: '明确指令（请托 + 动词）', hit: ask };
  // 2) 问候 / 情绪 / 寒暄 → 聊天（2026-12-06 铁律：情绪交流不走工作会话）。
  const chat = firstHit(dense, CHAT_ONLY_WORDS);
  if (chat !== '') {
    return { dispatch: false, reason: '问候/情绪交流，走本体聊天', hit: chat };
  }
  // 3) 工作对象 + 进度问询 → 派（问的是活干到哪了，本体答不了）。
  const objectWord = firstHit(dense, WORK_OBJECT_WORDS);
  if (objectWord !== '') {
    const status = firstHit(dense, WORK_STATUS_WORDS);
    if (status !== '') {
      return { dispatch: true, reason: '工作进度问询（交给工作会话回报）', hit: status };
    }
  }
  // 4) 纯陈述（我今天/我刚刚/我发现…）→ 那是叙述，不是指令。
  const statement = firstHit(dense, STATEMENT_WORDS);
  if (statement !== '') {
    return { dispatch: false, reason: '纯陈述（过去发生的事）', hit: statement };
  }
  // 5) 疑问句 → 提问走本体聊天（为什么星图不亮 / 这个备份怎么弄？）。
  if (dense.endsWith('？')) return { dispatch: false, reason: '疑问句（问号结尾）', hit: '？' };
  if (dense.endsWith('?')) return { dispatch: false, reason: '疑问句（问号结尾）', hit: '?' };
  const question = firstHit(dense, QUESTION_WORDS);
  if (question !== '') {
    return { dispatch: false, reason: '疑问/征询词', hit: question };
  }
  // 6) 工作对象 + 动作动词 → 派（2026-12-06 宁可多派：写篇头条/修下脚本没有帮我也算活）。
  if (objectWord !== '') {
    const verb = firstHit(dense, WORK_VERBS);
    if (verb !== '') {
      return { dispatch: true, reason: '工作对象 + 动作意图', hit: objectWord };
    }
  }
  // 7) 强动作词（修复/实现/部署/重构…）→ 派。
  const action = firstHit(dense, ACTION_WORDS);
  if (action !== '') return { dispatch: true, reason: '明确指令（强动作词）', hit: action };
  // 8) 抱怨 / 故障反馈 → 反馈不是任务。
  const complaint = firstHit(dense, COMPLAINT_WORDS);
  if (complaint !== '') {
    return { dispatch: false, reason: '抱怨/故障反馈', hit: complaint };
  }
  return { dispatch: false, reason: '没有明确动作指令', hit: '' };
}

/**
 * 兼容旧调用：文本是否算「该派发的任务」。
 * 语义已由 judgeDispatch 决定（不再是「够长就算」），这里只是布尔壳。
 */
export function isLongTask(text) {
  return judgeDispatch(text).dispatch === true;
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

/** session/list 清单里按 sessionId 找单项；找不到给 null。 */
function findItemById(items, sessionId) {
  const list = Array.isArray(items) ? items : [];
  const wanted = str(sessionId).trim();
  if (wanted === '') return null;
  for (const item of list) {
    if (!isPlainBinding(item)) continue;
    const sid = str(item.sessionId).trim();
    if (sid === wanted) return item;
  }
  return null;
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
  /** 内存去重：同一 taskId 只回报一次（与任务表 reported 标记双保险）。 */
  const reportedIds = new Set();
  let polling = false;
  let flushingUnreported = false;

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
      for (const one of recent) {
        if (isPlainBinding(one) === false) continue;
        finished.push(one);
        if (one.reported === true) reportedIds.add(str(one.taskId));
      }
      if (tasks.size > 0) note(`从任务表恢复 ${tasks.size} 个未完成任务`);
      const pendingCount = recent.filter((one) => {
        if (isPlainBinding(one) === false) return false;
        return one.reported !== true;
      }).length;
      if (pendingCount > 0) note(`从任务表发现 ${pendingCount} 个已完成未回报任务，稍后补发`);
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
      // 会话复用策略（2026-12-04）：'always-new' = 每次新建；其余（含缺省）= 优先复用最近会话。
      sessionReuse: str(work.sessionReuse),
      enabled: raw.enabled === true,
      agentPreset: str(work.agentPreset),
      isGlobal: true,
    };
  }

  /**
   * 全局派发是否生效：enabled 且 work 段至少指定了会话或工作区之一。
   * 2026-12-04 视频绑定扩展后，全局降级为兜底：只有通道没配自己的绑定
   * （工作区/会话都空）才回落到它——多平台可以同时各绑各的（B站绑 A、
   * 抖音绑 B，互不覆盖）。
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

  /** 读通道「自己的」绑定（socialV2.channelBindings[渠道]，数据主权在
   *  channels.json 顶层 bindings 的对应通道段）。没有有效段、或三项关键字段
   *  （workspacePath / workspaceId / sessionId）全空 → 返回 null，表示该通道
   *  没有单独绑定，上层回落全局兜底。 */
  function channelOwnBinding(channel) {
    let cfg = null;
    try { cfg = readCfg(); } catch { return null; }
    if (!cfg) return null;
    if (typeof cfg !== 'object') return null;
    const social = cfg.socialV2;
    if (!social) return null;
    if (typeof social !== 'object') return null;
    const all = social.channelBindings;
    if (!all) return null;
    if (typeof all !== 'object') return null;
    const raw = all[channel];
    if (!raw) return null;
    if (typeof raw !== 'object') return null;
    const workspacePath = str(raw.workspacePath);
    const workspaceId = str(raw.workspaceId);
    const sessionId = str(raw.sessionId);
    const hasOwn = workspacePath !== '' ? true : (workspaceId !== '' ? true : (sessionId !== ''));
    if (hasOwn !== true) return null;
    return {
      workspacePath,
      workspaceId,
      sessionId,
      sessionReuse: str(raw.sessionReuse),
      dispatchEnabled: raw.dispatchEnabled === true,
      agentPreset: str(raw.agentPreset),
      isGlobal: false,
    };
  }

  /**
   * 读某通道生效的绑定（2026-12-04 视频绑定扩展：通道优先，全局兜底）：
   *   1. 通道自己配了绑定（工作区/会话任一非空）→ 用它（isGlobal=false）；
   *      QQ / B站 / 抖音 各存各的，同时绑定互不干扰；
   *   2. 否则全局绑定生效（enabled 且有会话/工作区）→ 用全局 work 段，
   *      dispatchEnabled 恒为 true（isGlobal=true）；
   *   3. 都没有 → 空绑定。
   * isGlobal 标记告诉 persistBinding 回写时写到哪一份。
   */
  function readBinding(channel) {
    const own = channelOwnBinding(channel);
    if (own !== null) return own;
    if (globalActive()) {
      const g = readGlobalBinding();
      return {
        workspacePath: g.workspacePath,
        workspaceId: g.workspaceId,
        sessionId: g.sessionId,
        sessionReuse: g.sessionReuse,
        dispatchEnabled: true,
        agentPreset: g.agentPreset,
        isGlobal: true,
      };
    }
    return { workspacePath: '', workspaceId: '', sessionId: '', sessionReuse: '', dispatchEnabled: false, agentPreset: '', isGlobal: false };
  }

  /** 回写绑定（2026-12-04 视频绑定扩展：目标跟随生效绑定）：通道自己配了绑定
   *  （或全局也没配）→ 写回该通道自己的绑定；回落全局时写回全局绑定的 work 段
   *  （dispatch-service 侧 writeCfg 只把 target='global' 的 patch 并进 work 段，
   *  chat 段原样保留）。writeCfg 由 dispatch-service 注入，target 是 'global' 或通道名。 */
  function persistBinding(channel, patch) {
    try {
      const own = channelOwnBinding(channel);
      const target = (own === null ? (globalActive() ? 'global' : channel) : channel);
      writeCfg(target, patch);
    } catch (error) {
      note(`${channelLabel(channel)} 绑定写回配置失败：${shortError(error)}`);
    }
  }

  // ── 会话 ──────────────────────────────────────────────────────────────────
  /** 会话还在不在。只有明确的 not-found 才算失效；网络/鉴权错误照常抛出。 */
  async function sessionAlive(sessionId) {
    // 2026-12-11 修：session/state 对死会话也可能回成功，必须再查 session/list 确认它真在。
    const response = await api.callUnary('session/state', { sessionId });
    unwrap(response, 'session/state');
    const items = await listSessionItems();
    return findItemById(items, sessionId) !== null;
  }

  // ── 会话复用（2026-12-04）──────────────────────────────────────────────────
  // 防雪崩锁：normPath → 在途创建的 Promise；窗口：normPath → { sid, at }。
  const pendingCreates = new Map();
  const recentCreates = new Map();

  /** session/list 清单（复用判定用）。失败抛给调用方按空清单兜底。 */
  async function listSessionItems() {
    const response = await api.callUnary('session/list', {});
    const value = unwrap(response, 'session/list');
    const items = Array.isArray(value?.items) ? value.items : [];
    return items;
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
   * 取一个可用的派发会话（2026-12-04 复用优先重构）：
   *   0. session/list 拉一次清单（读不到就按空清单兜底，退回旧行为）。
   *   1. 绑定里已有 sessionId：清单里能找到且 cwd 与绑定目录不符 → 按失效处理；
   *      否则照旧用 session/state 校验存在性，还在 → 直接复用。
   *   2. 复用优先（sessionReuse !== 'always-new'）：在清单里按 cwd（宽松比较）
   *      挑最近活跃且不在跑的会话 → 直接复用，不新建。
   *   3. 防雪崩：同目录在途创建共用一个 Promise；60 秒内刚建过的直接复用。
   *   4. 都没有才新建：主人挑过工作区（workspaceId 是路径）→ session/create 传
   *      cwd=绑定目录；什么都没挑 → 建 DSH 工作区再建会话。
   */
  async function ensureSession(channel) {
    const binding = readBinding(channel);
    const defaultPath = path.join(stateDir, 'dispatch', channel);
    const chosenPath = binding.workspacePath.trim() !== '';
    let workspacePath = chosenPath ? path.resolve(binding.workspacePath) : defaultPath;
    // 只给了工作区标识（路径）、没给 workspacePath 时，用它当目录。
    if (!chosenPath && looksLikePath(binding.workspaceId)) {
      workspacePath = path.resolve(binding.workspaceId);
    }

    // 0) 清单先行：绑定会话 cwd 校验与复用挑选都靠它；失败按空清单兜底。
    let items = [];
    try {
      items = await listSessionItems();
    } catch {
      items = [];
    }

    // 1) 绑定里已有 sessionId：存在且目录相符才复用。
    if (binding.sessionId !== '') {
      const listed = findItemById(items, binding.sessionId);
      let cwdMismatch = false;
      if (listed !== null) {
        const listedCwd = cwdOfItem(listed);
        if (listedCwd !== '') {
          if (pathKeyOf(listedCwd) !== pathKeyOf(workspacePath)) {
            cwdMismatch = true;
            note(`${channelLabel(channel)} 的绑定会话 ${binding.sessionId} 已不在 ${workspacePath}（现 cwd ${listedCwd}），按失效处理`);
          }
        }
      }
      if (cwdMismatch === false) {
        let alive = false;
        try {
          alive = await sessionAlive(binding.sessionId);
        } catch (error) {
          const message = shortError(error);
          if (!/not.?found|session\/not-found|unknown session|no such session|unknown agent preset|agent preset/i.test(message)) throw error;
          alive = false;
        }
        if (alive) {
          api.events.follow(binding.sessionId);
          return binding.sessionId;
        }
        note(`${channelLabel(channel)} 的会话 ${binding.sessionId} 在 DSH 侧已不存在，重建`);
      }
    }

    const preset = binding.agentPreset.trim();
    // 主人挑过工作区 → 直接按目录建会话，不动 DSH 的工作区注册表。
    const pickedByOwner = looksLikePath(binding.workspaceId)
      || (binding.workspaceId === '' && chosenPath && path.resolve(binding.workspacePath) !== path.resolve(defaultPath));
    const reuseAllowed = binding.sessionReuse !== REUSE_ALWAYS_NEW;
    const dedupKey = pathKeyOf(workspacePath);

    // 2) 复用优先：cwd 相符、最近活跃、不在跑的会话直接用，不新建。
    if (reuseAllowed === true) {
      const hit = pickReusableItem(items, workspacePath);
      if (hit !== null) {
        const sid = str(hit.sessionId).trim();
        if (sid !== '') {
          api.events.follow(sid);
          persistBinding(channel, { sessionId: sid, workspacePath });
          note(`${channelLabel(channel)} 复用派发会话 ${sid}（工作区目录 ${workspacePath}，未新建）`);
          return sid;
        }
      }
      // 3a) 防雪崩（在途锁）：同目录已有一次创建在跑，等它落地共用结果。
      const pending = pendingCreates.get(dedupKey);
      if (pending !== undefined) {
        const joined = await pending;
        api.events.follow(joined.sid);
        persistBinding(channel, { sessionId: joined.sid, workspacePath });
        note(`${channelLabel(channel)} 并发派发共用刚建的会话 ${joined.sid}（工作区目录 ${workspacePath}）`);
        return joined.sid;
      }
      // 3b) 防雪崩（时间窗）：60 秒内刚建过的直接复用，串行派发不再连环开新会话。
      const recent = recentCreates.get(dedupKey);
      if (recent !== undefined) {
        if (Date.now() - recent.at < CREATE_DEDUP_MS) {
          api.events.follow(recent.sid);
          persistBinding(channel, { sessionId: recent.sid, workspacePath });
          note(`${channelLabel(channel)} 复用刚建的会话 ${recent.sid}（${Math.round(CREATE_DEDUP_MS / 1000)}s 防雪崩窗口内）`);
          return recent.sid;
        }
        recentCreates.delete(dedupKey);
      }
    }

    // 目录必须先在：workspace/create 对不存在的目录直接报 workspace/invalid-path（ENOENT）。
    fs.mkdirSync(workspacePath, { recursive: true });

    // 4) 真正新建（同一目录的并发创建在锁内只发生一次）。
    const job = (async () => {
      if (pickedByOwner) {
        const params = { cwd: workspacePath };
        if (preset !== '') params.agentPreset = preset;
        const value = unwrap(await api.sessions.create(params), 'session/create');
        const sid = str(value?.sessionId);
        if (sid === '') throw new Error('session/create 没有返回 sessionId');
        return { wsId: '', sid };
      }
      let workspaceId = binding.workspaceId;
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
      try {
        return await attempt(workspaceId !== '');
      } catch (error) {
        // 存下来的 workspaceId 可能指向已被删掉的工作区：退一步用新建工作区再试一次。
        if (workspaceId === '') throw error;
        note(`工作区 ${workspaceId} 不可用（${shortError(error)}），改用新建工作区重试`);
        return attempt(false);
      }
    })();
    if (reuseAllowed === true) pendingCreates.set(dedupKey, job);
    let made = null;
    try {
      made = await job;
    } finally {
      if (reuseAllowed === true) pendingCreates.delete(dedupKey);
    }
    recentCreates.set(dedupKey, { sid: made.sid, at: Date.now() });
    api.events.follow(made.sid);
    const patch = { sessionId: made.sid, workspacePath };
    if (made.wsId !== '') patch.workspaceId = made.wsId;
    persistBinding(channel, patch);
    note(`${channelLabel(channel)} 派发会话已创建：${made.sid}（工作区目录 ${workspacePath}）`);
    return made.sid;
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

  /** 回报一条已落盘的任务（内存 Set 去重 + 任务表 reported 标记）。
   *  onReport 统一返回 { ok }：ok=true 才写 reported，失败留待下次 flush/重启补发。 */
  async function deliverReport(item) {
    const taskId = str(item.taskId);
    if (taskId === '') return false;
    if (reportedIds.has(taskId)) return false;
    if (typeof onReport !== 'function') return false;
    let delivered = false;
    try {
      const result = await onReport({
        taskId,
        channel: str(item.channel),
        ok: item.ok === true,
        // 2026-12-08 终态必报：onReport 只在 finish 落盘后被调，这里天然就是终态。
        // 显式带上 terminal 信号，回报器不再靠文本特征猜终态。
        terminal: true,
        summary: str(item.summary),
      });
      delivered = isPlainBinding(result) ? result.ok === true : true;
    } catch (error) {
      note(`回报失败（${taskId}）：${shortError(error)}`);
    }
    if (delivered === true) {
      reportedIds.add(taskId);
      item.reported = true;
      saveTasks();
      note(`任务 ${taskId} 回报成功（标记 reported）`);
    }
    return delivered;
  }

  /** 启动时补发：扫任务表 recent 里已完成但 reported!==true 的任务。
   *  只在插件初始化后由 dispatch-service 调一次（或 poll 首次触发），不阻塞启动。 */
  async function flushUnreported() {
    if (flushingUnreported) return 0;
    flushingUnreported = true;
    let sent = 0;
    try {
      for (const item of finished) {
        if (!isPlainBinding(item)) continue;
        if (item.reported === true) continue;
        const done = await deliverReport(item);
        if (done === true) sent += 1;
      }
    } finally {
      flushingUnreported = false;
    }
    if (sent > 0) note(`补发完成：${sent} 条历史未回报任务已发 QQ`);
    return sent;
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
      reported: false,
    };
    finished.push(settled);
    while (finished.length > DONE_KEEP) finished.shift();
    saveTasks();
    note(`任务 ${record.taskId} 结束（${ok ? '成功' : '失败'} / ${reason}）`);
    await deliverReport(settled);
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
      // superagent 工作纪律（2026-12-08 集成）：范围收敛 + 结构化求助
      '只做这件事范围内的工作：明确要求之外的功能、设计选择、额外重构一律不碰；发现旁边的问题只在回报里提一句，不顺手改。',
      '如果真遇到需要人拍板才能继续的设计决定，在回报开头单独写「需要你定：」加一句具体问题；不要把问题埋在过程里等对方猜。',
      '',
      text,
      '',
      '完成后必须写回报，会发到发起人 QQ；只要「一句话结论 + 一句遗留（如有）」，总共不超过 60 字。',
      '结论一句话说清成了还是没成（如「修好了，语音能用了」「没成，卡在等确认」），有遗留就补一句，没有就写「没有遗留」。',
      '禁止列文件名、路径、测试条数、步骤清单这类工作过程细节——发起人只要简短情况说明，完整细节留在本会话里即可。禁止写「细节在 DSH 里」。',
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

  return { ensureSession, dispatch, poll, list, resetBinding, readBinding, readGlobalBinding, isLongTask, judgeDispatch, globalActive, flushUnreported };
}

export default createTaskDispatcher;

/**
 * soul-tools.js —— 四个 soul 工具（2026-12-05，阶段 A：只落代码、不启用）。
 *
 * 工具名与 schema 与 dsh-agent-soul 完全兼容（soul_memory / soul_note / soul_diary /
 * soul_goal），这样关掉 agent-soul 之后模型那边的调用习惯一个字都不用改。
 * 变的是**内部**：全部写/读 dsh-memory-v2，不再碰 ~/.dsh/agents/。
 *
 * ## 为什么 memory 的 recall 直接走 v2 的 recall
 *
 * 架构拍板是「检索统一走 v2」。soul_memory 的 recall 不该再自己造一套打分，
 * 否则同一个问题在 v2_recall 和 soul_memory 里给出两套答案。这里只做三件事：
 * 调 v2 recall、把候选压成工具输出、把「被想起」这件事的刷新交给 v2 自己。
 *
 * ## forget / pin 怎么办（v2 删不掉条目）
 *
 *   · forget → 写一条 `soul:memory-forget:<id>` 墓碑，list/recall 时按 id 过滤掉；
 *     原文仍留在 jsonl 里（append-only 的代价），但从此不会被取出来。
 *   · pin    → 写一条 `soul:memory-pin:<id>` 的 long 副本，正文前加「【固定】」，
 *     靠 long 层不参与淡出 + importance 拉满来达到「不再变模糊」。
 *     诚实地说：这不是原地改 importance，是「多存一条不会淡的」。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import {
  agoText,
  asText,
  currentMoodInfo,
  getV2,
  isPlainObject,
  listSoulEntries,
  numOr,
  summaryOf,
  writeMemory,
} from './soul-paths.js';
import * as notes from './soul-notes.js';
import * as diary from './soul-diary.js';
import * as goals from './soul-goal.js';

const TEXT = (text) => [{ type: 'text', text }];

/** 工具输出的公共渲染：value 形状固定为 { ok, message, items, text? }。 */
function failText(value, failWord) {
  if (!value) return `${failWord}：未知原因`;
  if (value.ok !== false) return '';
  const why = value.message ? value.message : '未知原因';
  return `${failWord}：${why}`;
}

function messageOf(value) {
  if (!value) return '';
  if (!value.message) return '';
  return String(value.message);
}

function itemsOf(value) {
  if (!value) return [];
  if (!Array.isArray(value.items)) return [];
  return value.items;
}

/** 带 [id] 前缀的清单（memory / goal）。 */
function renderIdList(value) {
  const fail = failText(value, '没成功');
  if (fail !== '') return TEXT(fail);
  const items = itemsOf(value);
  if (items.length === 0) return TEXT(messageOf(value) ? messageOf(value) : '好了。');
  const lines = items.map((item) => `[${item.id}] ${item.text}`);
  return TEXT(`${messageOf(value)}\n${lines.join('\n')}`.trim());
}

/** 「- 」清单（diary）。failWord 是失败时那句话的开头。 */
function renderBulletList(value, failWord) {
  const fail = failText(value, failWord);
  if (fail !== '') return TEXT(fail);
  const items = itemsOf(value);
  if (items.length === 0) return TEXT(messageOf(value) ? messageOf(value) : '好了。');
  const lines = items.map((item) => `- ${item.text}`);
  return TEXT(`${messageOf(value)}\n${lines.join('\n')}`.trim());
}

/** 可能带整段 text 的（note read）：有 text 就拼在 message 后面。 */
function renderNote(value) {
  const fail = failText(value, '没成功');
  if (fail !== '') return TEXT(fail);
  if (value) {
    if (typeof value.text === 'string') {
      if (value.text !== '') return TEXT(`${messageOf(value)}\n\n${value.text}`.trim());
    }
  }
  return renderBulletList(value, '没成功');
}

/** goal kind → 中文标签（未知一律「想试试」）。 */
function goalLabelOf(kind) {
  const label = goals.GOAL_KINDS[kind];
  if (label) return label;
  return '想试试';
}


/**
 * 凭据样式过滤：与 lib/memory-v2-link.js 的 SENSITIVE_RE 同一套口径。
 * soul 工具写的是**明文层**，所以这一道必须有。
 */
const SENSITIVE_RE = /(?:[A-Za-z0-9+/]{24,}={0,2})|(?:sk-[A-Za-z0-9_-]{16,})|(?:ghp_[A-Za-z0-9]{20,})|(?:[A-Za-z]:[\\/][^\s]{3,})|(?:\/Users\/[^\s]+)|(?:~\/\.dsh)|(?:密码|口令|api[_-]?key|token|secret|凭据|cookie)\s*[:：]/i;

function errText(error) {
  if (!error) return String(error);
  if (error.message) return String(error.message);
  return String(error);
}

/** 工具上下文里的会话 id / cwd（拿不到就是空串，不猜）。 */
function sessionIdOf(context) {
  if (!context) return '';
  const agent = context.agent;
  if (!agent) return '';
  const session = agent.session;
  if (!session) return '';
  const header = session.header;
  if (!header) return '';
  const id = header.id;
  if (typeof id !== 'string') return '';
  return id.trim();
}

/** 从工具 ctx 里拿「当前 soul 配置」（每次调用现读，设置页改了立刻生效）。 */
function cfgOf(ctx) {
  if (ctx) {
    if (typeof ctx.__soulConfig !== 'function') return {};
    const got = ctx.__soulConfig();
    if (isPlainObject(got)) return got;
  }
  return {};
}

/** soul 工具的公共 opts（v2 落点 + 日志）。 */
function optsOf(ctx, context) {
  const cfg = cfgOf(ctx);
  return {
    soul: cfg,
    memoryV2: cfg.memoryV2,
    log: typeof ctx.__soulLog === 'function' ? ctx.__soulLog : undefined,
    sessionId: sessionIdOf(context),
  };
}

/* ── soul_memory ─────────────────────────────────────────────────────────── */

const MEMORY_ACTIONS = ['write', 'recall', 'forget', 'pin', 'list'];
const SCOPE_ENUM = ['auto', 'global', 'project'];

async function memoryWrite(args, ctx, context) {
  const text = asText(args.text).trim();
  if (text === '') return { ok: false, message: 'text 不能为空' };
  if (SENSITIVE_RE.test(text)) {
    return { ok: false, message: '这条里像是有凭据/密钥样式的内容，不写进明文记忆层（关键信息请用 v2_key_put）' };
  }
  const opts = optsOf(ctx, context);
  const scope = SCOPE_ENUM.includes(args.scope) ? args.scope : 'auto';
  // scope=project 在 v2 里没有对应概念（v2 按 domain/tier 分层，不按工作区分卡）。
  // 保留参数只为兼容老调用，落点统一 emotional/short：一条会淡出但不会被压缩掉的近记忆。
  const written = await writeMemory({
    ...opts,
    text,
    domain: 'emotional',
    tier: 'short',
    source: `soul:memory:${Date.now()}`,
    importance: scope === 'project' ? 0.55 : 0.6,
    sessionId: opts.sessionId,
  });
  if (written.ok !== true) return { ok: false, message: written.error };
  const mood = isPlainObject(written.mood) ? `（当时心情：${written.mood.mood}）` : '';
  return { ok: true, message: `记住了${mood}：${text.slice(0, 40)}` };
}

async function memoryRecall(args, ctx, context) {
  const query = asText(args.query).trim();
  if (query === '') return { ok: false, message: 'query 不能为空' };
  const opts = optsOf(ctx, context);
  const instance = await getV2(opts);
  if (!instance) return { ok: false, message: 'memory-v2 不可用（模块加载失败），先检查 v2 是否装在默认位置' };
  const mood = currentMoodInfo();
  let result = null;
  try {
    result = instance.recall(query, {
      currentMood: mood.mood,
      perTier: 2,
      topN: 6,
    });
  } catch (error) {
    return { ok: false, message: `召回失败：${errText(error)}` };
  }
  let candidates = [];
  if (result) {
    if (Array.isArray(result.candidates)) candidates = result.candidates;
  }
  const forgotten = await forgottenIds(opts);
  const items = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const one = candidates[i];
    const id = asText(one.id);
    if (id === '') continue;
    if (forgotten.has(id)) continue;
    const low = one.lowConfidence === true ? '·低置信' : '';
    items.push({
      id,
      text: `${asText(one.text).slice(0, 160)}（${asText(one.domain)}/${asText(one.tier)}${low}）`,
    });
  }
  if (items.length === 0) {
    if (result) {
      if (result.keyUsed === true) {
      const keyText = result.memory ? asText(result.memory.text) : '';
        return { ok: true, message: `关于「${query}」只有关键层命中：${keyText}（明文请用 v2_key_get）` };
      }
    }
    return { ok: true, message: `关于「${query}」没想起什么。` };
  }
  return { ok: true, message: `关于「${query}」想起 ${items.length} 条：`, items };
}

/** 被忘掉的 id 集合（recall / list 都要按它过滤）。 */
async function forgottenIds(opts) {
  const list = await listSoulEntries('memory-forget', opts);
  const set = new Set();
  for (let i = 0; i < list.length; i += 1) {
    if (list[i].soulKey !== '') set.add(list[i].soulKey);
  }
  return set;
}

async function memoryForget(args, ctx, context) {
  const id = asText(args.id).trim();
  if (id === '') return { ok: false, message: 'id 不能为空（先 recall 或 list 拿到 id）' };
  const opts = optsOf(ctx, context);
  const written = await writeMemory({
    ...opts,
    text: `【忘掉】id=${id}`,
    domain: 'emotional',
    tier: 'short',
    source: `soul:memory-forget:${id}`,
    importance: 0.1,
  });
  if (written.ok !== true) return { ok: false, message: `归档失败，这条记忆仍会出现在召回里：${written.error}` };
  return { ok: true, message: `忘掉了 id=${id}（原文仍在 jsonl 里，但不会再被取出来）。` };
}

async function memoryPin(args, ctx, context) {
  const id = asText(args.id).trim();
  if (id === '') return { ok: false, message: 'id 不能为空' };
  const opts = optsOf(ctx, context);
  const instance = await getV2(opts);
  if (!instance) return { ok: false, message: 'memory-v2 不可用' };
  // 先把这条正文找回来（扫非 key 层；v2 没有按 id 查的接口）
  let found = null;
  const layers = [['emotional', 'shallow'], ['emotional', 'surface'], ['emotional', 'deep'],
    ['emotional', 'short'], ['emotional', 'long'], ['work', 'shallow'], ['work', 'surface'],
    ['work', 'deep'], ['work', 'short'], ['work', 'long']];
  for (let i = 0; i < layers.length; i += 1) {
    let items = [];
    try {
      items = instance.list(layers[i][0], layers[i][1], 5000);
    } catch {
      items = [];
    }
    if (!Array.isArray(items)) continue;
    for (let j = 0; j < items.length; j += 1) {
      if (asText(items[j].id) === id) { found = items[j]; break; }
    }
    if (found) break;
  }
  if (!found) return { ok: false, message: `没找到 id=${id} 的记忆` };
  const written = await writeMemory({
    ...opts,
    text: `【固定】${asText(found.text)}`,
    domain: asText(found.domain) === 'work' ? 'work' : 'emotional',
    tier: 'long',
    source: `soul:memory-pin:${id}`,
    importance: 0.95,
  });
  if (written.ok !== true) return { ok: false, message: `固定失败：${written.error}` };
  return { ok: true, message: '固定好了：另存了一条不会淡出的长期记忆。' };
}

async function memoryList(args, ctx, context) {
  const opts = optsOf(ctx, context);
  const instance = await getV2(opts);
  if (!instance) return { ok: false, message: 'memory-v2 不可用' };
  const forgotten = await forgottenIds(opts);
  const rows = [];
  const layers = [['emotional', 'shallow'], ['work', 'shallow'], ['emotional', 'short'], ['work', 'short']];
  for (let i = 0; i < layers.length; i += 1) {
    let items = [];
    try {
      items = instance.list(layers[i][0], layers[i][1], 200);
    } catch {
      items = [];
    }
    if (!Array.isArray(items)) continue;
    for (let j = 0; j < items.length; j += 1) {
      const one = items[j];
      const id = asText(one.id);
      if (id === '') continue;
      if (forgotten.has(id)) continue;
      rows.push({ id, text: asText(one.text), createdAt: numOr(one.createdAt, 0), domain: layers[i][0], tier: layers[i][1] });
    }
  }
  rows.sort((a, b) => b.createdAt - a.createdAt);
  const picked = rows.slice(0, 20);
  if (picked.length === 0) return { ok: true, message: '还没记下什么。' };
  return {
    ok: true,
    message: '最近记下的：',
    items: picked.map((one) => ({
      id: one.id,
      text: `${one.text.slice(0, 80)}（${one.domain}/${one.tier}·${agoText(one.createdAt)}）`,
    })),
  };
}

/* ── soul_note ───────────────────────────────────────────────────────────── */

async function noteRun(args, ctx, context) {
  const opts = optsOf(ctx, context);
  const action = asText(args.action).trim();
  const title = asText(args.title).trim();
  if (action === 'list') {
    const list = await notes.listNotes(opts);
    if (list.length === 0) {
      return { ok: true, message: '你的笔记本还是空的。想写点什么的话，action=write 加一个标题就能建。' };
    }
    return {
      ok: true,
      message: `你的笔记本里有 ${list.length} 篇：`,
      items: list.map((one) => ({
        text: `${one.slug}（${one.chars} 字，${agoText(one.createdAt)}写的）${one.summary === '' ? '' : `　${one.summary}`}`,
      })),
    };
  }
  if (action === 'read') {
    const got = await notes.readNote(title, opts);
    if (got.ok !== true) return { ok: false, message: got.reason };
    return { ok: true, message: `「${got.note.slug}」（${got.note.chars} 字）：`, text: got.note.text };
  }
  if (action === 'write') {
    const r = await notes.writeNote({
      title,
      content: args.content,
      overwrite: args.overwrite === true,
      sessionId: opts.sessionId,
    }, opts);
    if (r.ok !== true) return { ok: false, message: r.reason };
    return {
      ok: true,
      message: r.created ? `新建了《${r.slug}》（${r.chars} 字）。` : `重写了《${r.slug}》（${r.chars} 字）。`,
    };
  }
  if (action === 'append') {
    const r = await notes.appendNote({ title, content: args.content, sessionId: opts.sessionId }, opts);
    if (r.ok !== true) return { ok: false, message: r.reason };
    return { ok: true, message: `《${r.slug}》续写好了（现在 ${r.chars} 字）。` };
  }
  if (action === 'rename') {
    const r = await notes.renameNote(title, asText(args.newTitle).trim(), opts);
    if (r.ok !== true) return { ok: false, message: r.reason };
    return { ok: true, message: r.renamed ? `改名好了：《${title}》→《${r.slug}》。` : '标题没变。' };
  }
  if (action === 'delete') {
    const r = await notes.deleteNote(title, opts);
    if (r.ok !== true) return { ok: false, message: r.reason };
    return { ok: true, message: `《${r.slug}》删掉了（原文还在 v2 里，只是不再出现）。` };
  }
  return { ok: false, message: `不认识的 action：${action}` };
}

/* ── soul_diary ──────────────────────────────────────────────────────────── */

async function diaryRun(args, ctx, context) {
  const opts = optsOf(ctx, context);
  const action = asText(args.action).trim();
  if (action === 'look') {
    const rows = await diary.lookRecent(opts);
    return {
      ok: true,
      message: '最近 7 天：',
      items: rows.map((one) => ({
        text: one.count === 0 ? `${one.date}：还没写` : `${one.date}：${one.count} 条　${one.head}`,
      })),
    };
  }
  if (action === 'write') {
    const kind = asText(args.kind).trim();
    if (kind !== '') {
      if (kind !== 'excerpt') return { ok: false, message: 'kind 只能填 excerpt' };
    }
    const r = await diary.writeExcerpt({
      date: args.date,
      content: args.content,
      overwrite: args.overwrite === true,
      sessionId: opts.sessionId,
    }, opts);
    if (r.ok !== true) return { ok: false, message: r.reason };
    return {
      ok: true,
      message: r.existed
        ? `${r.date} 的摘录已整篇重写（${r.chars} 字）。`
        : `${r.date} 的摘录写好了（${r.chars} 字）。`,
    };
  }
  return { ok: false, message: `不认识的 action：${action}` };
}

/* ── soul_goal ───────────────────────────────────────────────────────────── */

async function goalRun(args, ctx, context) {
  const opts = optsOf(ctx, context);
  const action = asText(args.action).trim();
  if (action === 'add') {
    const r = await goals.addGoal({
      text: args.text,
      kind: args.kind,
      weight: 60,
      sessionId: opts.sessionId,
    }, opts);
    if (r.ok !== true) return { ok: false, message: r.reason };
    return { ok: true, message: `记下了，你会惦记着：${r.goal.text}` };
  }
  if (action === 'done') {
    const r = await goals.closeGoal(args.id, opts);
    if (r.ok !== true) return { ok: false, message: r.reason };
    return { ok: true, message: '这件事放下了。' };
  }
  if (action === 'list') {
    const open = await goals.openGoals(opts, 20);
    if (open.length === 0) return { ok: true, message: '现在心里没有特别惦记的事。' };
    return {
      ok: true,
      message: `还惦记着 ${open.length} 件：`,
      items: open.map((goal) => ({
        id: goal.id,
        text: `${goal.text}（${goalLabelOf(goal.kind)}·权重 ${goal.weight}）`,
      })),
    };
  }
  return { ok: false, message: `不认识的 action：${action}` };
}

/* ── 注册 ────────────────────────────────────────────────────────────────── */

/**
 * 把四个 soul 工具挂到 ctx.tools。
 *
 * @param {object} ctx cordis 上下文（需要 ctx.tools.register）
 * @param {{ getSoulConfig: () => object, log?: (msg: string) => void }} options
 * @returns {{ ok: boolean, registered: string[], errors: string[] }}
 */
export function registerSoulTools(ctx, options) {
  const o = isPlainObject(options) ? options : {};
  const log = typeof o.log === 'function' ? o.log : () => {};
  const registered = [];
  const errors = [];
  const tools = ctx ? ctx.tools : null;
  if (!tools) return { ok: false, registered, errors: ['ctx.tools 不可用'] };
  if (typeof tools.register !== 'function') return { ok: false, registered, errors: ['ctx.tools.register 不可用'] };

  // 让工具实现每次调用都能读到最新配置（不用重启插件）
  if (typeof o.getSoulConfig === 'function') {
    try { ctx.__soulConfig = o.getSoulConfig; } catch { /* 只读 ctx 时忽略 */ }
  }
  if (typeof o.log === 'function') {
    try { ctx.__soulLog = o.log; } catch { /* 同上 */ }
  }

  const reg = (spec) => {
    try {
      const dispose = tools.register(spec);
      registered.push(spec.name);
      if (typeof dispose === 'function') {
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => dispose, `dsh-channels: ${spec.name} tool`);
        }
      }
      return true;
    } catch (error) {
      errors.push(`${spec.name}: ${errText(error)}`);
      return false;
    }
  };

  reg({
    name: 'soul_memory',
    description:
      '你自己的长期记忆：记下值得记住的事、回想以前记过的事、忘掉不该留的。'
      + '主人说了偏好/目标/约定，或某件事值得以后还记得时用 write；'
      + '要回忆「之前说过什么」时用 recall。记忆会随时间变模糊，所以别等，值得留的当场记。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: MEMORY_ACTIONS,
          description: 'write 记一条；recall 按关键词回想；forget 忘掉一条；pin 固定为永不遗忘；list 看最近记了什么',
        },
        text: {
          type: 'string',
          description: 'write 时的正文。写「谁说了什么、什么时候、为什么重要」，一句话说完，不要写成流水账',
        },
        query: { type: 'string', description: 'recall 时的关键词，两三个词就够' },
        id: { type: 'string', description: 'forget / pin 时的记忆 id（recall 或 list 会返回）' },
        scope: {
          type: 'string',
          enum: SCOPE_ENUM,
          description: 'auto（默认）先判归属：这条只在这个工作区成立就记项目卡，否则记全局卡；global / project 是手动指定',
        },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          message: { type: 'string' },
          items: { type: 'array', items: { type: 'object' } },
        },
      },
      render: (_args, value) => renderIdList(value),
    },
    async execute(args, context) {
      const a = isPlainObject(args) ? args : {};
      const action = asText(a.action).trim();
      if (action === 'write') return memoryWrite(a, ctx, context);
      if (action === 'recall') return memoryRecall(a, ctx, context);
      if (action === 'forget') return memoryForget(a, ctx, context);
      if (action === 'pin') return memoryPin(a, ctx, context);
      if (action === 'list') return memoryList(a, ctx, context);
      return { ok: false, message: `不认识的 action：${action}` };
    },
  });

  reg({
    name: 'soul_note',
    description:
      '你自己的笔记本：可以自己建文档、写想记住的东西、回头翻看和修改。'
      + '这是你自己写的，没人要求你写，也不会随时间淡忘。'
      + '跟 soul_memory 的区别：一句话说得完的零碎事实用 soul_memory；'
      + '要分段落、要成一个主题（观察、想法、想问的事、整理过的理解）就写笔记。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'read', 'write', 'append', 'rename', 'delete'],
          description: 'list 看有哪些篇；read 读全文；write 新建或整篇覆盖；append 在后面续写；rename 改标题；delete 删掉',
        },
        title: { type: 'string', description: '笔记标题，也是它的名字。中文即可，别加斜杠和 ..' },
        content: { type: 'string', description: 'write / append 的正文，md 格式，可以分段' },
        newTitle: { type: 'string', description: 'rename 时的新标题' },
        overwrite: { type: 'boolean', description: 'write 时若同名已存在，是否整篇替换。默认 false（会报错提醒你改用 append）' },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          message: { type: 'string' },
          items: { type: 'array', items: { type: 'object' } },
          text: { type: 'string' },
        },
      },
      render: (_args, value) => renderNote(value),
    },
    async execute(args, context) {
      return noteRun(isPlainObject(args) ? args : {}, ctx, context);
    },
  });

  reg({
    name: 'soul_diary',
    description:
      '写这一天的摘录（一行一条的事实：对什么、做了什么）。'
      + '平时不用你操心 —— 插件会在该写的时候把话题投给你；收到之后用这个工具把正文写进去。'
      + '首行的日期插件会补，直接写条目就行（每条以「- 」开头，不写时间、不写感受）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['write', 'look'],
          description: 'write 写一篇；look 看最近几天写了没有',
        },
        kind: {
          type: 'string',
          enum: ['excerpt'],
          description: 'write 时填 excerpt（摘录）',
        },
        date: { type: 'string', description: '哪一天，YYYY-MM-DD。不填就是昨天' },
        content: { type: 'string', description: 'write 时的正文，一行一条。首行日期不用写，插件会补' },
        overwrite: {
          type: 'boolean',
          description: '那一天已经有摘录时，是否整篇替换。默认 false（会报错提醒你确认）',
        },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          message: { type: 'string' },
          items: { type: 'array', items: { type: 'object' } },
        },
      },
      render: (_args, value) => renderBulletList(value, '没写成'),
    },
    async execute(args, context) {
      return diaryRun(isPlainObject(args) ? args : {}, ctx, context);
    },
  });

  const kindList = Object.keys(goals.GOAL_KINDS).map((key) => `${key}=${goals.GOAL_KINDS[key]}`).join('，');
  reg({
    name: 'soul_goal',
    description:
      '你自己心里惦记的事（不是主人派的任务）。想到「这个我想弄明白」「这个答应过要做」时 add；'
      + '做完了或决定不做了用 done 关掉。这些会在之后的对话里提醒你，所以别把普通待办都塞进来。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['add', 'done', 'list'],
          description: 'add 记一件惦记的事；done 关掉；list 看还惦记着什么',
        },
        text: { type: 'string', description: 'add 时的内容。一句话，写清「想做什么」而不是「刚才聊了什么」' },
        kind: { type: 'string', enum: Object.keys(goals.GOAL_KINDS), description: `可选；${kindList}。默认 curious` },
        id: { type: 'string', description: 'done 时的目标 id（list 会返回）' },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          message: { type: 'string' },
          items: { type: 'array', items: { type: 'object' } },
        },
      },
      render: (_args, value) => renderIdList(value),
    },
    async execute(args, context) {
      return goalRun(isPlainObject(args) ? args : {}, ctx, context);
    },
  });

  log(`soul 工具注册完成：${registered.join(' / ')}${errors.length === 0 ? '' : `；失败：${errors.join('；')}`}`);
  return { ok: errors.length === 0, registered, errors };
}

export { summaryOf };
export default { registerSoulTools };

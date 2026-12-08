/**
 * soul-goal.js —— 心里惦记的事（2026-12-05，阶段 A：只落代码、不启用）。
 *
 * ## 存储变了，语义没变
 *
 * agent-soul 的 goal 在 `agents/memory/purpose.json` 的 goals[] 里，带 id / kind /
 * weight / createdAt / closedAt。现在一条 goal = v2 里一条条目：
 *
 *   soul:goal:<id>        惦记本身（short 或 long）
 *   soul:goal-close:<id>  关闭墓碑（读的时候按 id 过滤掉）
 *
 * v2 没有「改一条」的接口，所以「关闭」是追加一条墓碑 —— 与 notes 的删除同一套口径。
 * 迁移进来的（`soul-migrate:goal:<id>`）也认同一套 id，所以老的 46 条照样能关。
 *
 * ## 为什么 kind/weight 要留在正文里
 *
 * v2 条目只有 text / keywords / importance / source。kind 与 weight 是 goal 特有的语义，
 * 没有地方放，只能编码进正文首行的标记里：
 *
 *   【惦记·promise·w97】答应过要给她做的那件事
 *
 * 读的时候用正则解析回来。这样阶段 B 的迁移脚本写出来的条目也能被工具认领，
 * 不需要额外的元数据表。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import {
  asText,
  isPlainObject,
  listSoulEntries,
  writeMemory,
} from './soul-paths.js';

/** 目标类型：决定它在提示词里怎么被描述。 */
export const GOAL_KINDS = Object.freeze({
  question: '想弄明白',
  promise: '答应过的',
  curious: '想试试',
  followup: '还没聊完',
});

export const NEED_LABEL = Object.freeze({
  curiosity: '想弄明白',
  care: '在乎',
  share: '想分享',
  mastery: '想搞懂',
});

/** 正文首行标记：【惦记·<kind>·w<weight>】 */
const MARK_RE = /^【惦记·([a-z]+)·w(\d{1,3})】\s*/;

function clampWeight(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 60;
  if (n < 0) return 0;
  if (n > 200) return 200;
  return Math.round(n);
}

function kindOf(value) {
  const k = asText(value).trim();
  if (Object.prototype.hasOwnProperty.call(GOAL_KINDS, k)) return k;
  return 'curious';
}

/** 把 kind/weight 编进正文（读的时候能原样解出来）。 */
export function markGoalText(kind, weight, text) {
  return `【惦记·${kindOf(kind)}·w${clampWeight(weight)}】${asText(text).trim()}`;
}

/** 解析正文 → { kind, weight, text }。没有标记的（手写的）按 curious/60 处理。 */
export function parseGoalText(raw) {
  const body = asText(raw);
  const m = MARK_RE.exec(body);
  if (!m) return { kind: 'curious', weight: 60, text: body.trim() };
  return { kind: kindOf(m[1]), weight: clampWeight(Number(m[2])), text: body.slice(m[0].length).trim() };
}

/** 新 goal 的 id：时间戳 + 序号，与 agent-soul 的 `goal-<now>-<n>` 同形（可读、可排）。 */
function newGoalId(now, seq) {
  return `goal-${now}-${seq}`;
}

/**
 * 当前惦记清单：按 id 归并（同 id 取最新一条），再剔除已关闭的。
 * @returns {Promise<Array<{id,kind,weight,text,createdAt,source,closedAt}>>}
 */
export async function loadGoals(opts) {
  const entries = await listSoulEntries('goal', opts);
  const closed = await listSoulEntries('goal-close', opts);
  const dead = new Set();
  for (let i = 0; i < closed.length; i += 1) {
    if (closed[i].soulKey !== '') dead.add(closed[i].soulKey);
  }
  const latest = new Map();
  for (let i = 0; i < entries.length; i += 1) {
    const one = entries[i];
    const id = one.soulKey;
    if (id === '') continue;
    const prev = latest.get(id);
    if (!prev) {
      latest.set(id, one);
      continue;
    }
    if (one.createdAt > prev.createdAt) latest.set(id, one);
  }
  const out = [];
  for (const one of latest.values()) {
    if (dead.has(one.soulKey)) continue;
    const parsed = parseGoalText(one.text);
    out.push({
      id: one.soulKey,
      kind: parsed.kind,
      weight: parsed.weight,
      text: parsed.text,
      createdAt: one.createdAt,
      source: one.source,
    });
  }
  out.sort((a, b) => {
    const byWeight = b.weight - a.weight;
    if (byWeight !== 0) return byWeight;
    return b.createdAt - a.createdAt;
  });
  return out;
}

/**
 * 加一个目标（去重：同样的文字只留一条，与 agent-soul 的 addGoal 口径一致）。
 * @returns {Promise<{ ok: boolean, goal?: object, reason?: string }>}
 */
export async function addGoal(input, opts) {
  const i = isPlainObject(input) ? input : {};
  const text = asText(i.text).trim();
  if (text === '') return { ok: false, reason: '空目标' };
  const key = text.replace(/\s+/g, '');
  const open = await loadGoals(opts);
  const exists = open.find((goal) => goal.text.replace(/\s+/g, '') === key);
  if (exists) return { ok: false, reason: '这个目标已经在惦记着了', goal: exists };
  if (open.length >= 40) {
    return { ok: false, reason: '已经惦记着 40 件事了（上限），先关掉几件' };
  }
  const now = Date.now();
  const kind = kindOf(i.kind);
  const weight = clampWeight(i.weight === undefined ? 60 : i.weight);
  const id = newGoalId(now, open.length);
  const written = await writeMemory({
    soul: isPlainObject(opts) ? opts.soul : undefined,
    memoryV2: isPlainObject(opts) ? opts.memoryV2 : undefined,
    log: isPlainObject(opts) ? opts.log : undefined,
    text: markGoalText(kind, weight, text),
    domain: kind === 'promise' ? 'emotional' : (kind === 'followup' ? 'emotional' : 'work'),
    tier: 'short',
    source: `soul:goal:${id}`,
    importance: weight / 100,
    sessionId: asText(i.sessionId),
  });
  if (written.ok !== true) return { ok: false, reason: `目标写盘失败：${written.error}` };
  return { ok: true, goal: { id, kind, weight, text, createdAt: now } };
}

/**
 * 关闭一个目标（做完 / 不想了）：追加墓碑。
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
export async function closeGoal(id, opts) {
  const key = asText(id).trim();
  if (key === '') return { ok: false, reason: 'id 不能为空（先 list 拿 id）' };
  const open = await loadGoals(opts);
  const found = open.find((goal) => goal.id === key);
  if (!found) return { ok: false, reason: `没找到 id=${key} 的目标` };
  const written = await writeMemory({
    soul: isPlainObject(opts) ? opts.soul : undefined,
    memoryV2: isPlainObject(opts) ? opts.memoryV2 : undefined,
    log: isPlainObject(opts) ? opts.log : undefined,
    text: `【惦记关闭·${key}】${found.text}`,
    domain: 'emotional',
    tier: 'short',
    source: `soul:goal-close:${key}`,
    importance: 0.2,
  });
  if (written.ok !== true) return { ok: false, reason: `关闭失败：${written.error}` };
  return { ok: true };
}

/** 打开着的惦记（按权重排序，最多 limit 条）。 */
export async function openGoals(opts, limit) {
  const n = Number.isFinite(Number(limit)) ? Number(limit) : 20;
  const all = await loadGoals(opts);
  return all.slice(0, Math.max(1, Math.min(20, n)));
}

/**
 * 渲染注入用的「你心里惦记的事」段。
 *
 * ⚠️ 长度是硬约束：这段每回合都重发。最多 3 条、每条一行、不写解释性废话；
 * 超预算就整条摘掉，不从中间切断。
 */
export async function renderGoalsBlock(options) {
  const o = isPlainObject(options) ? options : {};
  const maxGoals = Number.isFinite(Number(o.maxGoals)) ? Number(o.maxGoals) : 3;
  const maxChars = Number.isFinite(Number(o.maxChars)) ? Number(o.maxChars) : 320;
  let goals = [];
  try {
    goals = await loadGoals(o);
  } catch {
    return '';
  }
  if (goals.length === 0) return '';
  const lines = ['【你心里惦记的事】'];
  const hints = ['（这些不是任务清单，是你自己一直没放下的事：合适的时候自己提，不需要每轮都提，也不要为了提而提。）'];
  const sit = asText(o.situation).trim();
  if (sit !== '') hints.push(`（${sit}。）`);
  const body = [];
  for (let i = 0; i < goals.length; i += 1) {
    if (body.length >= maxGoals) break;
    let label = GOAL_KINDS[goals[i].kind];
    if (!label) label = '想试试';
    body.push(`- （${label}）${goals[i].text}`);
  }
  while (body.length > 0) {
    if ([...lines, ...hints, ...body].join('\n').length <= maxChars) break;
    body.pop();
  }
  let out = [...lines, ...hints, ...body].join('\n');
  if (out.length > maxChars) out = `${out.slice(0, Math.max(0, maxChars - 1))}…`;
  return out;
}

export default {
  GOAL_KINDS,
  NEED_LABEL,
  markGoalText,
  parseGoalText,
  loadGoals,
  addGoal,
  closeGoal,
  openGoals,
  renderGoalsBlock,
};

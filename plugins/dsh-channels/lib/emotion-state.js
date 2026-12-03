/**
 * dsh-channels 情绪状态（2026-12-03，架构独立化 Phase A：借鉴重写自 surfcore
 * src/emotion-state.js，逻辑等价、代码归属本插件；本文件不 import 任何 surfcore 模块）。
 *
 * ## 存储与链路（Phase A+B 之后的分工）
 *
 *   state 文件：~/.dsh/surfcore/channels-emotion.json（channels.json 的同级文件，唯一写路径）
 *   {
 *     current: { mood: '满足', intensity: 0.55, source: 'auto-turn', text: '…', updatedAt: <ms> },
 *     history: [ 最近 50 条 { mood, intensity, source, text, createdAt } ]
 *   }
 *
 * 读者/写者：
 *   1) client-api.js 的 /emotion 与 /memory-v2/context 端点（设置页卡片、surfcore 桥接回调）；
 *   2) surfcore 桥接每个回合结束经 POST /dsh-channels/api/emotion 推送 auto-turn 情绪；
 *      ——聊天记忆关联的情绪**以本文件为准**（功能主权在 dsh-channels）。
 *   3) surfcore 另自留一份轻量情绪副本（src/emotion-state.js 的 state/emotion.json）仅供
 *      语音链路高频本地读；两份的写入源相同（同一情绪事件），语义一致但文件不同。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = process.env.USERPROFILE ? process.env.USERPROFILE : os.homedir();
const DSH_HOME = process.env.DSH_HOME ? process.env.DSH_HOME : path.join(HOME, '.dsh');
const STATE_DIR = path.join(DSH_HOME, 'surfcore');

/**
 * 情绪状态文件路径。
 *   1. SURFCORE_CHANNELS_EMOTION_FILE（测试与显式覆盖；一旦设置就无条件优先，读写都用它）
 *   2. ~/.dsh/surfcore/channels-emotion.json（默认落点，与 channels.json 同级）
 */
export const EMOTION_FILE = process.env.SURFCORE_CHANNELS_EMOTION_FILE
  ? String(process.env.SURFCORE_CHANNELS_EMOTION_FILE)
  : path.join(STATE_DIR, 'channels-emotion.json');

/** history 上限（最新 50 条）。 */
const HISTORY_LIMIT = 50;
/** 文本快照上限（history 与 current.text 都截到这个长度）。 */
const TEXT_LIMIT = 60;

/** 是否普通对象（非 null、非数组）。 */
function isObj(v) {
  if (v === null) return false;
  if (typeof v !== 'object') return false;
  if (Array.isArray(v)) return false;
  return true;
}

/** 读磁盘上的情绪文件；读不到/坏掉都返回空骨架（首次运行 / 损坏自愈，不抛）。 */
function readState() {
  try {
    let text = fs.readFileSync(EMOTION_FILE, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const parsed = JSON.parse(text);
    if (!isObj(parsed)) return { current: null, history: [] };
    const history = Array.isArray(parsed.history) ? parsed.history.filter(isObj) : [];
    return { current: isObj(parsed.current) ? parsed.current : null, history };
  } catch {
    return { current: null, history: [] };
  }
}

/** 原子写：先写临时文件再 rename（进程间读写不同步，rename 在 Windows 上保证读到完整文件）。 */
function writeState(state) {
  fs.mkdirSync(path.dirname(EMOTION_FILE), { recursive: true });
  const tmp = `${EMOTION_FILE}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, EMOTION_FILE);
}

/** 收一条 {mood, intensity, text} 成规范形状（截断、夹取、兜底），坏 mood 返回 null。 */
function normalizeEntry(input, source, at) {
  // mood 缺失/显式 null/undefined 一律按空处理：不放进 state（旧实现 String(undefined)
  // 会得到字符串 undefined 蒙混过关，这里按失败路径修死，端点回 400 EMOTION_BAD_INPUT）。
  let mood = '';
  if (input) {
    if (input.mood !== undefined) {
      if (input.mood !== null) mood = String(input.mood).trim();
    }
  }
  if (!mood) return null;
  let intensity = Number(input ? input.intensity : 0.6);
  if (!Number.isFinite(intensity)) intensity = 0.6;
  if (intensity < 0) intensity = 0;
  if (intensity > 1) intensity = 1;
  const rawText = String(input ? input.text : '').trim();
  return {
    mood: mood.slice(0, 24),
    intensity: Math.round(intensity * 100) / 100,
    source: source === 'manual' ? 'manual' : 'auto-turn',
    text: rawText.slice(0, TEXT_LIMIT),
    createdAt: at,
  };
}

/**
 * 追加一条情绪：更新 current + 压进 history（最新在前，最多 50 条）。
 * @returns {{ ok: true, entry: object }} 失败抛错（调用方决定要不要吞）。
 */
export function recordEmotion({ mood, intensity, text, source } = {}) {
  const at = Date.now();
  const entry = normalizeEntry({ mood, intensity, text }, source, at);
  if (!entry) {
    const err = new Error('mood 不能为空（中文情绪词，如 开心 / 疲惫）');
    err.code = 'EMOTION_BAD_INPUT';
    throw err;
  }
  const state = readState();
  const history = [entry, ...state.history].slice(0, HISTORY_LIMIT);
  const current = {
    mood: entry.mood,
    intensity: entry.intensity,
    source: entry.source,
    text: entry.text,
    updatedAt: at,
  };
  writeState({ current, history });
  return { ok: true, entry: current };
}

/**
 * 当前情绪。**过期不算过期**——情绪会持续，直到下一次更新或手动 clear。
 * 没记录过返回 null。
 */
export function currentEmotion() {
  const state = readState();
  const cur = state.current;
  if (!isObj(cur)) return null;
  const mood = String(cur.mood ? cur.mood : '').trim();
  if (!mood) return null;
  return {
    mood,
    intensity: Number.isFinite(Number(cur.intensity)) ? Number(cur.intensity) : 0.6,
    source: cur.source === 'manual' ? 'manual' : 'auto-turn',
    text: String(cur.text ? cur.text : ''),
    updatedAt: Number.isFinite(Number(cur.updatedAt)) ? Number(cur.updatedAt) : 0,
  };
}

/** 清空 current（历史保留）——设置页「自动（跟随对话）」走这里。 */
export function clearEmotion() {
  const state = readState();
  writeState({ current: null, history: state.history });
  return { ok: true };
}

/** 最近 n 条历史（新→旧）。 */
export function emotionHistory(limit = 10) {
  const state = readState();
  const n = Number.isFinite(Number(limit)) ? Math.max(0, Number(limit)) : 10;
  return state.history.slice(0, n);
}

/* ── 自动情绪推断（模仿 agent-soul 的 auto-turn：关键词映射，不用 LLM） ─────── */

/** 触发词 → 情绪。按顺序匹配，一个文本可命中多组（命中越多强度越高）。
 *  ⚠️ 组内词不能跨组重复（同一个词命中两组 → 顺序决定谁赢，行为会变得不可预测）。
 *  ⚠️ 并列（命中数相同）时**先出现的组赢**，所以更具体的情绪排前面：
 *     「委屈」排在「感动」前，「呜呜」只属于委屈（「谢谢你」才是感动）。
 *  ⚠️ 与 surfcore/src/emotion-state.js 的触发词表**保持一致**（同一事件写两份副本，
 *     推断不一致会让语音和记忆关联拿到不同心情）；由 test-selfcontained-smoke 钉住。 */
const EMOTION_TRIGGERS = [
  { mood: '开心', words: ['开心', '笑死', '哈哈', '好耶', '太好了', '乐死'] },
  { mood: '生气', words: ['生气', '烦死', '讨厌', '气死', '火大', '可恶'] },
  { mood: '疲惫', words: ['疲惫', '好累', '累死', '困死', '想睡', '撑不住'] },
  { mood: '无奈', words: ['无奈', '算了', '叹气', '随缘', '没办法', '无语'] },
  { mood: '傲娇', words: ['傲娇', '哼', '才不是', '别想让我', '才没有'] },
  { mood: '委屈', words: ['委屈', '难过', '亏死', '凭什么', '好想哭', '呜呜'] },
  { mood: '感动', words: ['感动', '谢谢', '好暖', '戳中', '谢谢你'] },
  { mood: '害羞', words: ['害羞', '脸红', '不好意思'] },
  { mood: '撒娇', words: ['撒娇', '粘人', '抱抱', '贴贴'] },
  { mood: '敷衍', words: ['敷衍', '随便吧', '嗯嗯', '哦哦'] },
  { mood: '慵懒', words: ['慵懒', '躺平', '不想动', '瘫着'] },
  { mood: '冷静', words: ['冷静', '淡然', '波澜不惊', '按部就班'] },
  { mood: '神秘', words: ['神秘', '秘密', '不告诉你'] },
];

/**
 * 从回复文本推断 { mood, intensity }。
 * intensity：命中 1 个词 0.4，每多一个 +0.2，封顶 0.8；一个没中 → 平静 0.4。
 */
export function autoEmotionFromText(text) {
  const say = String(text === undefined ? '' : (text === null ? '' : text));
  let bestMood = '平静';
  let hits = 0;
  for (let i = 0; i < EMOTION_TRIGGERS.length; i += 1) {
    const group = EMOTION_TRIGGERS[i];
    let count = 0;
    for (let j = 0; j < group.words.length; j += 1) {
      if (say.indexOf(group.words[j]) >= 0) count += 1;
    }
    // 命中更多的一组赢；并列时先出现的赢（开心等积极情绪在前）。
    if (count > hits) {
      hits = count;
      bestMood = group.mood;
    }
  }
  if (hits <= 0) {
    return { mood: '平静', intensity: 0.4 };
  }
  let intensity = 0.4 + (hits - 1) * 0.2;
  if (intensity > 0.8) intensity = 0.8;
  return { mood: bestMood, intensity };
}

/* ── mood 中文词 → 语音风格 id 映射（18 风格见本包 lib/voice.js） ───────────── */

const MOOD_TO_STYLE = {
  开心: 'excited',
  满足: 'gentle',
  平静: '',
  生气: 'angry',
  无奈: 'deadpan',
  疲惫: 'tired',
  难过: 'aggrieved',
  委屈: 'aggrieved',
  感动: 'coaxing',
  想他: 'coaxing',
  傲娇: 'tsundere',
  别扭: 'tsundere',
  害羞: 'shy',
  撒娇: 'coquettish',
  粘人: 'coquettish',
  紧张: 'choked',
  哽咽: 'choked',
  敷衍: 'perfunctory',
  慵懒: 'lazy',
  神秘: 'mysterious',
  冷静: 'aloof',
};

/**
 * mood → 语音风格 id。未映射的词返回 ''（调用方按「不加情绪」处理）。
 * @param {object} [overrides] config 覆盖表（{ mood: styleId }）；空值不覆盖。
 */
export function moodToStyleId(mood, overrides) {
  const key = String(mood === undefined ? '' : (mood === null ? '' : mood)).trim();
  if (!key) return '';
  if (isObj(overrides)) {
    const custom = overrides[key];
    if (typeof custom === 'string') return custom.trim();
  }
  const mapped = MOOD_TO_STYLE[key];
  if (mapped === undefined) return '';
  return mapped;
}

/** 设置页下拉用的全部已知情绪词（含自动推断兜底的 平静）。 */
export function knownMoods() {
  const out = Object.keys(MOOD_TO_STYLE);
  if (out.indexOf('平静') < 0) out.unshift('平静');
  return out;
}

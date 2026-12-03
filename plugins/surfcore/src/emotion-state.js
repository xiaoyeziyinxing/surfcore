/**
 * surfcore 情绪状态（2026-12-03，模仿 dsh-agent-soul 的 mood.jsonl 思路，不改它）。
 *
 * ## 存储与链路
 *
 *   state/emotion.json（surfcore 自己的 state 目录）
 *   {
 *     current: { mood: '满足', intensity: 0.55, source: 'auto-turn', text: '…', updatedAt: <ms> },
 *     history: [ 最近 50 条 { mood, intensity, source, text, createdAt } ]
 *   }
 *
 * 读者有两个：
 *   1) src/bridge.js —— 回合结束自动记录（autoEmotionFromText → recordEmotion）；
 *      QQ 语音合成时读 currentEmotion → moodToStyleId 注入情绪指令。
 *   2) plugins/surfcore/lib/index.js —— /dsh-surfcore/api/emotion 端点（GET 读，
 *      POST set/clear）与 plugins/dsh-channels 设置页「当前情绪」卡。
 *
 * 两个读者在不同进程（桥接是子进程、插件在宿主进程里），所以**每次读都重读文件**，
 * 不做内存缓存——写少读少（情绪几小时才变一次），磁盘读不是热点。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元（仓库铁律）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 仓库根（<surfcore>/src/emotion-state.js → 上一层）。 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

/**
 * 情绪状态文件路径。候选顺序与 plugins/dsh-channels/lib/voice.js 的读取口径一致：
 *   1. SURFCORE_EMOTION_FILE（测试与显式覆盖；**一旦设置就无条件优先**，读写都用它）
 *   2. <仓库根>/state/emotion.json（桥接进程的真实状态目录）
 *   3. <DSH_HOME>/surfcore/state/emotion.json（插件装在别处时的兜底）
 * 写入时用「第一个已存在的候选」（都没有就用第 2 条：桥接的 state 目录）；
 * 读取时逐个试，读到就用——这样「插件与桥接装在不同位置」也能对上同一份数据。
 */
function emotionFileCandidates() {
  const out = [];
  if (process.env.SURFCORE_EMOTION_FILE) out.push(String(process.env.SURFCORE_EMOTION_FILE));
  out.push(path.join(ROOT, 'state', 'emotion.json'));
  const home = process.env.USERPROFILE ? process.env.USERPROFILE : os.homedir();
  const dsh = process.env.DSH_HOME ? process.env.DSH_HOME : path.join(home, '.dsh');
  out.push(path.join(dsh, 'surfcore', 'state', 'emotion.json'));
  return out;
}

/** env 覆盖时无条件用它；否则取第一个已存在的候选；都没有 → 仓库 state 目录。 */
function resolveEmotionFile() {
  const list = emotionFileCandidates();
  if (process.env.SURFCORE_EMOTION_FILE) return list[0];
  for (let i = 0; i < list.length; i += 1) {
    try {
      if (fs.existsSync(list[i])) return list[i];
    } catch { /* 探不到就试下一个 */ }
  }
  return list.length > 1 ? list[1] : list[0];
}

/** 情绪状态文件路径（导出给插件端点显示用）。 */
export function emotionStateFile() {
  return resolveEmotionFile();
}

/** 内部读写都走它（读时逐个候选试，见 readState）。 */
const EMOTION_FILE = resolveEmotionFile();
export { EMOTION_FILE };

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

/** 读磁盘上的情绪文件；读不到/坏掉都返回空骨架（首次运行 / 损坏自愈，不抛）。
 *  逐候选试（写入方与读取方装在不同位置时也能对上同一份数据）。
 *  env 覆盖时**只读那一份**（测试隔离用，不回退到默认路径）。 */
function readState() {
  const list = emotionFileCandidates();
  const only = process.env.SURFCORE_EMOTION_FILE ? 1 : list.length;
  for (let i = 0; i < only; i += 1) {
    try {
      let text = fs.readFileSync(list[i], 'utf8');
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
      const parsed = JSON.parse(text);
      if (!isObj(parsed)) continue;
      const history = Array.isArray(parsed.history) ? parsed.history.filter(isObj) : [];
      return { current: isObj(parsed.current) ? parsed.current : null, history };
    } catch {
      /* 试下一个候选 */
    }
  }
  return { current: null, history: [] };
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
  const mood = String(input ? input.mood : '').trim();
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
 *     「委屈」排在「感动」前，「呜呜」只属于委屈（「谢谢你」才是感动）。 */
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

/* ── mood 中文词 → 语音风格 id 映射（18 风格见 plugins/dsh-channels/lib/voice.js） ── */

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

/**
 * 语音通道适配器（第二步新增）：synthesize（TTS）+ send（QQ 语音条）。
 *
 * ## 为什么照 qq.js 的模式另写一份而不是 import
 *
 * 发送链路（OneBot record 段）与桥接 src/bridge.js 的 sendVoiceV2 同构：
 *   本地 wav → record 段 { type:'record', data:{ file } } → SnowLuma 自动 SILK 转码 → QQ 语音条。
 * SnowLuma 网关侧事实（v1.14.9 源码确认）：record 的 file 接受本地路径 / file:// / http(s):// / base64://，
 * 非 SILK 音频由网关的 native ffmpeg addon 自动转码，所以这里不做预转码。
 *
 * TTS 协议（与 src/voice-tts.js / voxd shim 对齐，不凭空造接口）：
 *   POST {baseUrl}/v1/speak/file
 *   body: { text, format:'wav', sr:24000, cache:true, character?, voice? }
 *   → 200 wav 字节（头 X-Duration-Ms / X-Cached）；非 200 → 结构化报错。
 *
 * ## 安全边界
 *
 * 1. 合成只写「语音输出目录」里的内容寻址缓存文件；语音发送只允许发这个目录里的文件
 *    （不允许把本机任意文件当语音外发 —— 与桥接 voicePathInsideLibrary 同一条防线）。
 * 2. 发送目标必须过主人闸门（index.js 的 assertOwnerScope 已经做了一层；
 *    这里对「私聊非主人」再做一层，两层不是冗余：上层防会话触发，下层防目标写错）。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/* ── 情绪状态文件（2026-12-03）────────────────────────────────────────────
 *
 * 唯一写路径在 surfcore 侧（src/emotion-state.js，桥接回合结束写、插件端点写）；
 * dsh-channels 是独立包（零跨包 import），所以这里**只读**同一份文件。
 *
 * 候选路径（与 src/emotion-state.js 的默认口径一致）：
 *   1. SURFCORE_EMOTION_FILE（测试与覆盖用）
 *   2. <仓库根>/state/emotion.json（dsh-channels/lib → ../../../ = 仓库根）
 *   3. <DSH_HOME>/surfcore/state/emotion.json（插件装在别处时的兜底）
 *
 * 读不到 / 坏文件一律返回 null（没有情绪 = 原样念），绝不让它挡语音。
 */
function emotionStateCandidates() {
  const out = [];
  if (process.env.SURFCORE_EMOTION_FILE) out.push(String(process.env.SURFCORE_EMOTION_FILE));
  out.push(path.resolve(HERE, '..', '..', '..', 'state', 'emotion.json'));
  const home = process.env.USERPROFILE ? process.env.USERPROFILE : os.homedir();
  const dsh = process.env.DSH_HOME ? process.env.DSH_HOME : path.join(home, '.dsh');
  out.push(path.join(dsh, 'surfcore', 'state', 'emotion.json'));
  return out;
}

/** 情绪状态文件实际路径（env 覆盖优先；否则第一个已存在的；都没有 → 仓库 state 目录）。 */
export function emotionStateFile() {
  const list = emotionStateCandidates();
  if (process.env.SURFCORE_EMOTION_FILE) return list[0];
  for (let i = 0; i < list.length; i += 1) {
    try {
      if (fs.existsSync(list[i])) return list[i];
    } catch { /* 探不到就试下一个 */ }
  }
  return list.length > 1 ? list[1] : list[0];
}

/** 读当前情绪（只读）。没有记录 / 读不到 / 坏文件 → null。
 *  env 覆盖时只读那一份（测试隔离用，不回退到默认路径）。 */
export function currentEmotion() {
  const list = emotionStateCandidates();
  const only = process.env.SURFCORE_EMOTION_FILE ? 1 : list.length;
  for (let i = 0; i < only; i += 1) {
    const one = readEmotionFile(list[i]);
    if (one) return one;
  }
  return null;
}

/** 读单个候选文件的内容；读不到/坏 → null。 */
function readEmotionFile(file) {
  if (!file) return null;
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object') return null;
    const cur = parsed.current;
    if (!cur || typeof cur !== 'object') return null;
    const mood = String(cur.mood ? cur.mood : '').trim();
    if (!mood) return null;
    let intensity = Number(cur.intensity);
    if (!Number.isFinite(intensity)) intensity = 0.6;
    return {
      mood,
      intensity,
      source: cur.source === 'manual' ? 'manual' : 'auto-turn',
      text: String(cur.text ? cur.text : ''),
      updatedAt: Number(cur.updatedAt) > 0 ? Number(cur.updatedAt) : 0,
    };
  } catch {
    return null;
  }
}

/** 与 src/voice-tts.js 相同的默认地址（配置里可以覆盖）。 */
export const DEFAULT_TTS_URL = 'http://127.0.0.1:8765';

/** 音色包目录缺省值（voice_add 写 .breeze 的地方；voice.voicesDir 可覆盖）。 */
export function defaultVoicesDir() {
  const home = process.env.USERPROFILE ? process.env.USERPROFILE : process.env.HOME;
  return path.join(home, 'AppData', 'Local', 'breeze-tts2', 'voices');
}

/** 18 种内置情绪风格（id/name/emoji/guidance/instructions 逐字对齐 DSH voice_styles 工具返回）。 */
export const VOICE_STYLES = [
  { id: 'tsundere', name: '傲娇', emoji: '😤', guidance: 1.45, instructions: '句子短，语速正常，句与句之间停顿短，说得干脆' },
  { id: 'aloof', name: '高冷', emoji: '🧊', guidance: 1.4, instructions: '冷淡克制，情绪和音量都压下去，句子之间留出空白，懒得解释' },
  { id: 'coquettish', name: '撒娇', emoji: '🥺', guidance: 1.4, instructions: '语速放慢，句子之间停顿稍长，像在等对方回应' },
  { id: 'gentle', name: '温柔', emoji: '🌙', guidance: 1.2, instructions: '轻声细语，语速放慢，句尾软下来，很有耐心' },
  { id: 'genki', name: '元气', emoji: '⚡', guidance: 1.3, instructions: '语速稍快，句子之间几乎不停顿，一口气说完' },
  { id: 'lazy', name: '慵懒', emoji: '🛋️', guidance: 1.35, instructions: '懒散拖音，字咬得含糊，像刚睡醒还没回过神' },
  { id: 'tired', name: '疲惫', emoji: '😮‍💨', guidance: 1.35, instructions: '语速很慢，句子之间停顿长一点，像没什么力气' },
  { id: 'choked', name: '哽咽', emoji: '💧', guidance: 1.5, instructions: '忍着哭，气息不稳，句子中间会断一下再勉强接上' },
  { id: 'perfunctory', name: '敷衍', emoji: '😐', guidance: 1.4, instructions: '只给最短的回应，语气平，明显没多大兴趣' },
  { id: 'angry', name: '生气', emoji: '🔥', guidance: 1.5, instructions: '压着火，字咬得重，比平时快半拍但不喊出来' },
  { id: 'shy', name: '害羞', emoji: '😳', guidance: 1.45, instructions: '声音越来越小，有点断续，像不好意思把话说完' },
  { id: 'whisper', name: '耳语', emoji: '🤫', guidance: 1.5, instructions: '音量稍低，语速慢，句子之间停顿明显' },
  { id: 'broadcast', name: '正经播报', emoji: '🎙️', guidance: 1.15, instructions: '播音腔，吐字清晰，节奏平稳，不带个人情绪' },
  { id: 'aggrieved', name: '委屈', emoji: '🥲', guidance: 1.45, instructions: '语速放慢，句子之间停顿明显，一句一句慢慢说' },
  { id: 'mysterious', name: '神秘低语', emoji: '🌫️', guidance: 1.5, instructions: '语速很慢，每句结尾稍微收住，句间停顿清楚' },
  { id: 'excited', name: '兴奋', emoji: '✨', guidance: 1.35, instructions: '语速快，句子之间几乎不停顿，连着说完' },
  { id: 'coaxing', name: '哄人', emoji: '🫧', guidance: 1.25, instructions: '放软放慢，一句一句哄，话里带着笑意' },
  { id: 'deadpan', name: '面瘫', emoji: '🫥', guidance: 1.35, instructions: '完全平的语气，几乎没有起伏，像在念一张清单' },
];

/** 按 id 查情绪风格；查不到返回 null（不抛）。 */
export function findStyle(styleId) {
  const id = String(styleId === undefined ? '' : styleId).trim();
  if (!id) return null;
  for (let i = 0; i < VOICE_STYLES.length; i += 1) {
    if (VOICE_STYLES[i].id === id) return VOICE_STYLES[i];
  }
  return null;
}

/**
 * mood 中文词 → 语音风格 id 映射表（2026-12-03 情绪状态功能）。
 *
 * 与 src/emotion-state.js 的 MOOD_TO_STYLE 同一份口径——dsh-channels 是独立包
 * （零跨包 import），所以这里自持一份；test-emotion-smoke.mjs 断言两边一致，
 * 改任何一边都要先改 smoke。
 */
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

/** mood → 风格 id；未映射返回 ''（原样念）。overrides 允许 config 覆盖（{ mood: styleId }）。 */
export function moodToStyleId(mood, overrides) {
  const key = String(mood === undefined ? '' : (mood === null ? '' : mood)).trim();
  if (!key) return '';
  if (overrides) {
    if (typeof overrides === 'object') {
      if (!Array.isArray(overrides)) {
        const custom = overrides[key];
        if (typeof custom === 'string') return custom.trim();
      }
    }
  }
  const mapped = MOOD_TO_STYLE[key];
  if (mapped === undefined) return '';
  return mapped;
}

/** 设置页「当前情绪」下拉的全部候选（含 自动推断兜底 的 平静）。 */
export function knownMoods() {
  const out = Object.keys(MOOD_TO_STYLE);
  if (out.indexOf('平静') < 0) out.unshift('平静');
  return out;
}

/** mood → 「风格名：instructions」说明文本（设置页显示）；没映射到风格返回 ''。 */
export function moodStyleNoteOf(mood) {
  const styleId = moodToStyleId(mood);
  if (!styleId) return '';
  const st = findStyle(styleId);
  if (!st) return '';
  if (st.instructions) return `${st.name}：${st.instructions}`;
  return st.name;
}

/**
 * 由 voice 段配置算出本次合成该用的情绪指令文本。
 * 优先级：styleInstructions 自定义文本 > styleId 对应的内置 instructions > ''（不加情绪）。
 */
export function resolveInstructions(voiceCfg) {
  if (!voiceCfg) return '';
  const custom = String(voiceCfg.styleInstructions === undefined ? '' : voiceCfg.styleInstructions).trim();
  if (custom) return custom;
  const st = findStyle(voiceCfg.styleId);
  if (st) return st.instructions;
  return '';
}

/**
 * 情绪状态 → 语音指令（2026-12-03，surfcore 情绪状态功能）。
 *
 * 优先级（与需求一致）：
 *   1. styleInstructions（用户自定义描述，非空即用）
 *   2. styleId（用户固定风格，findStyle 命中即用）
 *   3. 当前情绪自动映射（读 surfcore 的 state/emotion.json，
 *      经 moodToStyleId 查到风格后取其 instructions，并追加「（当前心情：mood）」）
 *   4. 都没有 → ''（原样念）
 *
 * emotionFollow=false 时第 3 层完全不参与（config 开关，默认 true）。
 *
 * 为什么放这里而不是 surfcore 侧：dsh-channels 是独立包（零跨包 import），
 * 它自己读 ~/.dsh/surfcore/state/emotion.json——与 src/emotion-state.js 读的是同一份文件，
 * 映射表在两处各有一份（moodToStyleId），口径由 test-emotion-smoke.mjs 钉住两边一致。
 *
 * @param {object} voiceCfg channels.json 的 voice 段
 * @param {object|null} emotion currentEmotion() 的返回（null = 没记录过）
 * @param {string|null} [overrideStyleId] moodToStyleId(emotion.mood) 的结果（调用方已查好就传进来）
 */
export function resolveInstructionsWithEmotion(voiceCfg, emotion, overrideStyleId) {
  if (!voiceCfg) return '';
  // 2026-12-10 音色锁：Breeze 的 --instruction 是「重新演绎」，带了就会盖掉参考音色。
  // 实测同句同音色：无指令 4.00s，带任意指令 3.36~4.96s 且音色明显变。
  // timbreLock 默认 true → 一律不传指令，音色绝对稳；要情绪演绎就在设置里关掉它。
  if (voiceCfg.timbreLock !== false) return '';
  const custom = String(voiceCfg.styleInstructions === undefined ? '' : voiceCfg.styleInstructions).trim();
  if (custom) return custom;
  const fixed = findStyle(voiceCfg.styleId);
  if (fixed) return fixed.instructions;
  // 第 3 层：情绪自动注入。开关关闭 / 没情绪 / 映射不到风格，都退回原样念。
  if (voiceCfg.emotionFollow === false) return '';
  if (!emotion) return '';
  const mood = String(emotion.mood ? emotion.mood : '').trim();
  if (!mood) return '';
  const styleId = String(overrideStyleId === undefined ? '' : (overrideStyleId === null ? '' : overrideStyleId)).trim();
  const st = findStyle(styleId);
  if (!st) return '';
  return `${st.instructions}（当前心情：${mood}）`;
}
/** 语音输出目录缺省值：dsh-channels 自己的缓存目录，不与 surfcore 的 audio/ 混用。 */
export function defaultOutDir() {
  const home = process.env.USERPROFILE ? process.env.USERPROFILE : process.env.HOME;
  const dsh = process.env.DSH_HOME ? process.env.DSH_HOME : path.join(home, '.dsh');
  return path.join(dsh, 'surfcore', 'voice-tts');
}

function errText(error) {
  if (!error) return String(error);
  if (error.message) return String(error.message);
  return String(error);
}

/** 内容寻址文件名：同一句话重复发不重复合成（FNV-1a 双字，同步可算、不引额外依赖）。
 *  情绪指令必须进 hash：同一句话不同情绪是不同音频，不能复用缓存。 */
function synthKey(text, character, instructions) {
  const payload = JSON.stringify([text, character ? String(character) : '', instructions ? String(instructions) : '']);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < payload.length; i += 1) {
    const c = payload.charCodeAt(i);
    h1 = ((h1 ^ c) * 0x01000193) >>> 0;
    h2 = ((h2 + c) * 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16)}${h2.toString(16)}`;
}

/** 从 wav 头算时长（毫秒）。坏文件返回 0，不抛（与 src/voice-tts.js 相同实现）。 */
export function wavDurationMs(buf) {
  if (!Buffer.isBuffer(buf)) return 0;
  if (buf.length < 44) return 0;
  if (buf.toString('ascii', 0, 4) !== 'RIFF') return 0;
  if (buf.toString('ascii', 8, 12) !== 'WAVE') return 0;
  let off = 12;
  let byteRate = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      if (off + 20 <= buf.length) byteRate = buf.readUInt32LE(off + 16);
    }
    if (id === 'data') {
      if (!byteRate) return 0;
      if (!size) return 0;
      return Math.round((size / byteRate) * 1000);
    }
    off += 8 + size + (size % 2);
  }
  return 0;
}

/**
 * 列出音色包目录里的所有 .breeze 音色（只读目录，绝不动音色文件本身）。
 * voiceCfg.voicesDir 可覆盖目录；同名 .json 元数据能读出 seconds/description 就带上，读不到给空串。
 * 目录不存在 / 为空 → 空数组，不报错（前端降级显示当前音色）。
 */
export function listVoices(voiceCfg) {
  const dir = String(voiceCfg ? (voiceCfg.voicesDir ? voiceCfg.voicesDir : '') : '') ? String(voiceCfg.voicesDir) : defaultVoicesDir();
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.breeze'));
  } catch {
    return { ok: true, dir, voices: [] };
  }
  names.sort();
  const voices = [];
  for (let i = 0; i < names.length; i += 1) {
    const name = names[i].slice(0, -'.breeze'.length);
    let seconds = 0;
    let description = '';
    const metaFile = path.join(dir, `${name}.json`);
    try {
      let metaText = fs.readFileSync(metaFile, 'utf8');
      if (metaText.charCodeAt(0) === 0xfeff) metaText = metaText.slice(1);
      const meta = JSON.parse(metaText);
      if (meta) {
        if (Number(meta.seconds) > 0) seconds = Number(meta.seconds);
        if (meta.description) description = String(meta.description);
      }
    } catch {
      /* 没有元数据 / 读不出来：保持空值，不算失败 */
    }
    voices.push({ name, seconds, description });
  }
  return { ok: true, dir, voices };
}

/**
 * 合成一段文字 → 本地 wav。
 * @param {object} voiceCfg channels.json 的 voice 段（readVoice 归一化后的）
 * @returns {Promise<{ok:true, path:string, durationMs:number, cached:boolean, url:string, error:string}>}
 */
export async function synthesize(voiceCfg, { text, character, instructions, fetchImpl } = {}) {
  const say = String(text === undefined ? '' : text).trim();
  if (!say) {
    return { ok: false, code: 'EMPTY_TEXT', error: '要合成的内容是空的', hint: '给 text 一个非空字符串' };
  }
  const maxChars = Number(voiceCfg.maxChars) > 0 ? Number(voiceCfg.maxChars) : 120;
  if (say.length > maxChars) {
    return { ok: false, code: 'TOO_LONG', error: `要说的话最多 ${maxChars} 字（收到 ${say.length}）`, hint: `缩短文本，或调大 voice.maxChars` };
  }
  if (voiceCfg.enabled === false) {
    return { ok: false, code: 'VOICE_DISABLED', error: '语音通道在 channels.json 里被关掉了（voice.enabled=false）', hint: '设置页「语音」tab 打开开关' };
  }
  const route = voiceCfg.route === 'cloud' ? 'cloud' : 'local';
  let baseUrl = route === 'cloud' ? String(voiceCfg.cloudUrl ? voiceCfg.cloudUrl : '') : String(voiceCfg.localUrl ? voiceCfg.localUrl : DEFAULT_TTS_URL);
  if (!baseUrl) {
    baseUrl = DEFAULT_TTS_URL;
  }
  baseUrl = baseUrl.replace(/\/+$/, '');
  const ch = character ? String(character) : String(voiceCfg.character ? voiceCfg.character : '');
  const outDir = String(voiceCfg.outDir ? voiceCfg.outDir : '') ? String(voiceCfg.outDir) : defaultOutDir();
  const timeoutMs = Number(voiceCfg.timeoutMs) > 0 ? Number(voiceCfg.timeoutMs) : 60000;
  // 情绪指令：入参显式给了就用入参；否则按配置（styleInstructions > styleId）解析；空 = 不加情绪。
  let emo = instructions ? String(instructions) : '';
  if (!emo) {
    emo = resolveInstructions(voiceCfg);
  }

  // 内容寻址缓存：命中就不再打 TTS 服务（情绪进 hash，不同情绪不同文件）。
  const key = synthKey(say, ch, emo);
  const file = path.join(outDir, `${key}.wav`);
  try {
    fs.mkdirSync(outDir, { recursive: true });
  } catch (error) {
    return { ok: false, code: 'OUT_DIR_FAILED', error: `语音输出目录建不出来：${errText(error)}`, hint: `检查 ${outDir} 的写权限` };
  }
  try {
    const st = fs.statSync(file);
    if (st.size > 44) {
      return { ok: true, path: file, durationMs: wavDurationMs(fs.readFileSync(file)), cached: true, url: baseUrl, error: '' };
    }
  } catch {
    /* 没命中就走网络 */
  }

  const body = { text: say, format: 'wav', sr: 24000, cache: true };
  if (ch) body.character = ch;
  // 情绪指令（voxd shim 只认 body.instructions；styleId 为空时保持原行为不发）。
  if (emo) body.instructions = emo;

  let res;
  // fetchImpl 可注入（qq-voice 冒烟用；不传 = 全局 fetch，行为与旧版一致）。
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch;
  try {
    // ⚠️ 中文编码：先转 UTF-8 字节再交 fetch（与 qq.js 同一条铁律）。
    const bytes = Buffer.from(JSON.stringify(body), 'utf8');
    res = await doFetch(`${baseUrl}/v1/speak/file`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: bytes,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    let isAbort = false;
    if (error) {
      if (error.name === 'TimeoutError') isAbort = true;
      if (error.name === 'AbortError') isAbort = true;
    }
    return {
      ok: false,
      code: isAbort ? 'TTS_TIMEOUT' : 'TTS_UNREACHABLE',
      error: isAbort ? `合成超时（>${Math.round(timeoutMs / 1000)}s）` : `TTS 服务连不上：${errText(error)}`,
      hint: isAbort ? '加长 voice.timeoutMs 或换 cloud 路' : `确认 ${route} TTS 服务（${baseUrl}）在运行`,
    };
  }
  if (!res.ok) {
    let detail = '';
    try {
      const j = await res.json();
      if (j) detail = String(j.detail ? j.detail : (j.error ? j.error : ''));
    } catch {
      /* 非 JSON 响应体 */
    }
    return {
      ok: false,
      code: 'TTS_HTTP_ERROR',
      error: `TTS 服务返回 HTTP ${res.status}${detail ? `：${detail.slice(0, 200)}` : ''}`,
      hint: route === 'local' ? '确认本地 TTS（8765）已启动；或切 cloud 路' : '确认 cloud TTS（8767）已启动',
    };
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length <= 44) {
    return { ok: false, code: 'TTS_EMPTY_AUDIO', error: 'TTS 返回了空音频', hint: '检查 TTS 服务日志；换一句话再试' };
  }
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, file);
  } catch (error) {
    return { ok: false, code: 'WRITE_FAILED', error: `音频落盘失败：${errText(error)}`, hint: `检查 ${outDir} 的写权限` };
  }
  const header = Number(res.headers.get('x-duration-ms'));
  const durationMs = header > 0 ? header : wavDurationMs(buf);
  return { ok: true, path: file, durationMs, cached: res.headers.get('x-cached') === '1', url: baseUrl, error: '' };
}

/**
 * 把一个本地音频文件作为 record 段经 OneBot 发成 QQ 语音条。
 * qqCfg 形如 channels.channels.qq（httpUrl / accessToken）；target 与 qq.js 的 send 相同。
 */
export async function sendAudioAsVoice(qqCfg, { target, file } = {}) {
  const t = String(target === undefined ? '' : target).trim();
  if (!t) {
    return { ok: false, code: 'BAD_TARGET', error: 'target 不能为空', hint: '私聊用 QQ 号或 private:<QQ号>，群聊用 group:<群号>' };
  }
  let kind = 'private';
  let id = t;
  if (t.startsWith('group:')) {
    kind = 'group';
    id = t.slice('group:'.length);
  } else if (t.startsWith('private:')) {
    kind = 'private';
    id = t.slice('private:'.length);
  }
  if (!/^\d+$/.test(id)) {
    return { ok: false, code: 'BAD_TARGET', error: `target 里的号码不合法：${id}`, hint: '只接受数字 QQ 号 / 群号' };
  }
  const abs = path.resolve(String(file ? file : ''));
  try {
    const st = fs.statSync(abs);
    if (!st.isFile()) throw new Error('not a file');
  } catch {
    return { ok: false, code: 'AUDIO_NOT_FOUND', error: `音频文件不存在：${abs}`, hint: '先跑一次合成，或检查 voice.outDir' };
  }
  const base = String(qqCfg.httpUrl ? qqCfg.httpUrl : 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
  const params = kind === 'private'
    ? { user_id: Number(id), message: [{ type: 'record', data: { file: abs } }] }
    : { group_id: Number(id), message: [{ type: 'record', data: { file: abs } }] };
  const headers = { 'content-type': 'application/json' };
  if (qqCfg.accessToken) headers.authorization = `Bearer ${qqCfg.accessToken}`;
  let res;
  try {
    // ⚠️ 中文/路径编码：Buffer 原样发，不经过本地代码页。
    const bytes = Buffer.from(JSON.stringify(params), 'utf8');
    res = await fetch(`${base}/${action}`, {
      method: 'POST',
      headers,
      body: bytes,
      signal: AbortSignal.timeout(60000),
    });
  } catch (error) {
    const isAbort = error ? error.name === 'AbortError' : false;
    return {
      ok: false,
      code: isAbort ? 'TIMEOUT' : 'NETWORK',
      error: isAbort ? 'OneBot 发送语音超时（60s）' : `连不上 OneBot：${errText(error)}`,
      hint: '确认 SnowLuma 开着、QQ 已登录、端口 3000 在监听',
    };
  }
  let body = {};
  try {
    body = await res.json();
  } catch {
    body = {};
  }
  if (res.status === 401) {
    return { ok: false, code: 'TOKEN_REJECTED', error: `OneBot 拒绝令牌（HTTP ${res.status}）`, hint: 'channels.json 的 qq.accessToken 和 SnowLuma 里的不一致；跑一次 setup' };
  }
  if (!res.ok) {
    return { ok: false, code: 'HTTP_ERROR', error: `OneBot ${action} 返回 HTTP ${res.status}`, hint: '确认 SnowLuma 正在运行、OneBot HTTP 已启用' };
  }
  if (body.status !== 'ok') {
    return {
      ok: false,
      code: 'ONEBOT_REJECTED',
      error: `OneBot 拒绝语音发送：${body.wording ? body.wording : body.retcode}`,
      hint: '确认 QQ 已登录、目标在好友/群列表里；音频非 SILK 时网关会先转码，重试一次',
    };
  }
  const data = body.data ? body.data : {};
  return {
    ok: true,
    code: 'SENT',
    messageId: data.message_id !== undefined ? data.message_id : null,
    detail: `语音条已发送（message_id ${data.message_id !== undefined ? data.message_id : '?'}）`,
    error: '',
  };
}

/**
 * 语音通道总入口：合成 → 发送（一段话变成一条 QQ 语音）。
 * 返回结构与 send() 同形状（ok/code/error/hint），中间步骤失败会带 step 字段。
 */
export async function sendVoice(cfg, { text, target, character, ownerQQ } = {}) {
  const synth = await synthesize(cfg.voice, { text, character });
  if (!synth.ok) {
    return { ok: false, channel: 'voice', step: 'synthesize', code: synth.code, error: synth.error, hint: synth.hint };
  }
  // 主人闸门（发送侧）：语音与文本同一套规则 —— 私聊默认只发主人。
  const t = String(target === undefined ? '' : target).trim();
  const owner = String(ownerQQ ? ownerQQ : '');
  const digits = t.startsWith('private:') ? t.slice('private:'.length) : t;
  if (t) {
    if (!t.startsWith('group:')) {
      const allowOther = false;
      if (owner) {
        if (!allowOther) {
          if (digits !== owner) {
            return {
              ok: false,
              channel: 'voice',
              step: 'gate',
              code: 'NOT_OWNER',
              error: `QQ 语音只允许发给主人（${owner}），拒绝发给 ${digits}`,
              hint: '要发给别人请在 QQ 通道里显式 allowOther（语音通道不开放）',
            };
          }
        }
      }
    }
  }
  const sent = await sendAudioAsVoice(cfg.channels.qq, { target: t ? t : (owner ? String(owner) : ''), file: synth.path });
  if (!sent.ok) {
    return { ok: false, channel: 'voice', step: 'send', code: sent.code, error: sent.error, hint: sent.hint };
  }
  return {
    ok: true,
    channel: 'voice',
    code: 'SENT',
    detail: `${synth.cached ? '命中缓存' : '新合成'}（${Math.round(synth.durationMs / 100) / 10}s）→ ${sent.detail}`,
    path: synth.path,
    messageId: sent.messageId,
    hint: '',
  };
}

/** 语音通道状态（doctor 扩展用）：TTS 探活 + 输出目录可写。 */
export async function status(voiceCfg) {
  const route = voiceCfg.route === 'cloud' ? 'cloud' : 'local';
  let baseUrl = route === 'cloud' ? String(voiceCfg.cloudUrl ? voiceCfg.cloudUrl : '') : String(voiceCfg.localUrl ? voiceCfg.localUrl : DEFAULT_TTS_URL);
  if (!baseUrl) baseUrl = DEFAULT_TTS_URL;
  baseUrl = baseUrl.replace(/\/+$/, '');
  if (voiceCfg.enabled === false) {
    return { channel: 'voice', ready: false, code: 'VOICE_DISABLED', detail: '语音通道已关闭（voice.enabled=false）', fix: '设置页「语音」tab 打开开关' };
  }
  let probe;
  try {
    probe = await fetch(`${baseUrl}/v1/health`, { signal: AbortSignal.timeout(1500) });
  } catch {
    // /v1/health 不一定存在：退化为对 baseUrl 根路径的连通性探测。
    try {
      await fetch(baseUrl, { method: 'GET', signal: AbortSignal.timeout(1500) });
      probe = null;
    } catch (error) {
      return { channel: 'voice', ready: false, code: 'TTS_UNREACHABLE', detail: `${route} TTS（${baseUrl}）连不上：${errText(error)}`, fix: `启动 TTS 服务（${route === 'local' ? 8765 : 8767} 端口）或改 voice.localUrl/cloudUrl` };
    }
  }
  const outDir = String(voiceCfg.outDir ? voiceCfg.outDir : '') ? String(voiceCfg.outDir) : defaultOutDir();
  let dirOk = true;
  try {
    fs.mkdirSync(outDir, { recursive: true });
  } catch {
    dirOk = false;
  }
  if (!dirOk) {
    return { channel: 'voice', ready: false, code: 'OUT_DIR_FAILED', detail: `语音输出目录建不出来：${outDir}`, fix: '检查目录写权限，或改 voice.outDir' };
  }
  return { channel: 'voice', ready: true, code: 'OK', detail: `${route} TTS（${baseUrl}）可达，输出目录可写`, fix: '' };
}

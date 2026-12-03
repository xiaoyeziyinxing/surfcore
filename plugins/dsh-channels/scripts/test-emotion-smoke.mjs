/**
 * 情绪状态功能冒烟测试（2026-12-03）。
 *
 * 覆盖：
 *   1. autoEmotionFromText 的关键词映射（至少 6 个用例）
 *   2. moodToStyleId 覆盖 18 种语音风格里的至少 12 个，且与 dsh-channels 的映射表一致
 *   3. recordEmotion / currentEmotion / clearEmotion 的读写 roundtrip（临时文件，不碰真实状态）
 *   4. 语音优先级逻辑：styleInstructions > styleId > 情绪映射 > 无情绪
 *
 * 跑法：node plugins/dsh-channels/scripts/test-emotion-smoke.mjs
 *
 * 编码约定：不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');

/** Windows 上绝对路径 import 必须转 file:// URL，否则 ESM loader 报 ERR_UNSUPPORTED_ESM_URL_SCHEME。 */
function moduleUrl(absPath) {
  return pathToFileURL(absPath).href;
}

let passed = 0;
let failed = 0;

function check(name, ok, detail) {
  if (ok) {
    passed += 1;
    process.stdout.write(`  ✓ ${name}\n`);
    return;
  }
  failed += 1;
  process.stdout.write(`  ✗ ${name}${detail ? ` —— ${detail}` : ''}\n`);
}

function section(title) {
  process.stdout.write(`\n${title}\n`);
}

// ── 1. autoEmotionFromText ───────────────────────────────────────────────
section('1. autoEmotionFromText 关键词映射');

const emoMod = await import(moduleUrl(path.join(REPO, 'src', 'emotion-state.js')));
const autoEmotionFromText = emoMod.autoEmotionFromText;

const AUTO_CASES = [
  ['今天好耶，笑死我了', '开心'],
  ['哼，谁要理你', '傲娇'],
  ['烦死了，讨厌这样', '生气'],
  ['好累啊，困死了', '疲惫'],
  ['算了，随缘吧', '无奈'],
  ['谢谢你，好暖', '感动'],
  ['呜呜呜，太委屈了', '委屈'],
  ['嘻嘻，不好意思', '害羞'],
];

for (const [text, expected] of AUTO_CASES) {
  const got = autoEmotionFromText(text);
  check(`「${text}」→ ${expected}`, got.mood === expected, `实际 ${got.mood}`);
}

// 兜底：一个触发词都没命中 → 平静
const calm = autoEmotionFromText('这是一句普通的话。');
check('无触发词 → 平静', calm.mood === '平静', `实际 ${calm.mood}`);

// intensity 区间：0.4 ~ 0.8
const one = autoEmotionFromText('哈哈');
const many = autoEmotionFromText('哈哈笑死太好耶乐死');
check('单个触发词 intensity ≈ 0.4', one.intensity === 0.4, `实际 ${one.intensity}`);
check('多个触发词 intensity > 0.4', many.intensity > 0.4, `实际 ${many.intensity}`);
check('intensity 不超过 0.8', many.intensity <= 0.8, `实际 ${many.intensity}`);
check('平静兜底 intensity = 0.4', calm.intensity === 0.4, `实际 ${calm.intensity}`);

// ── 2. moodToStyleId ─────────────────────────────────────────────────────
section('2. moodToStyleId 映射');

const voiceMod = await import(moduleUrl(path.join(REPO, 'plugins', 'dsh-channels', 'lib', 'voice.js')));
const moodToStyleId = emoMod.moodToStyleId;
const channelMoodToStyleId = voiceMod.moodToStyleId;

const MOOD_CASES = [
  ['开心', 'excited'],
  ['满足', 'gentle'],
  ['平静', ''],
  ['生气', 'angry'],
  ['无奈', 'deadpan'],
  ['疲惫', 'tired'],
  ['难过', 'aggrieved'],
  ['委屈', 'aggrieved'],
  ['感动', 'coaxing'],
  ['傲娇', 'tsundere'],
  ['害羞', 'shy'],
  ['撒娇', 'coquettish'],
  ['敷衍', 'perfunctory'],
  ['慵懒', 'lazy'],
  ['神秘', 'mysterious'],
  ['冷静', 'aloof'],
];

for (const [mood, expected] of MOOD_CASES) {
  const got = moodToStyleId(mood);
  check(`${mood} → ${expected === '' ? '（空）' : expected}`, got === expected, `实际 ${got === '' ? '（空）' : got}`);
}

// 未知情绪 → 空（原样念）
check('未知情绪 → 空', moodToStyleId('喵喵喵') === '', '实际不为空');
check('空 mood → 空', moodToStyleId('') === '', '实际不为空');

// config 覆盖
check('config 覆盖生效', moodToStyleId('开心', { 开心: 'lazy' }) === 'lazy', '覆盖没生效');
check('config 覆盖不污染全局', moodToStyleId('开心') === 'excited', '全局被污染');

// 两份映射表必须一致（src/emotion-state.js 与 plugins/dsh-channels/lib/voice.js）
let sameMap = true;
let mismatch = '';
for (const [mood] of MOOD_CASES) {
  const a = moodToStyleId(mood);
  const b = channelMoodToStyleId(mood);
  if (a !== b) {
    sameMap = false;
    mismatch = `${mood}: src=${a} vs channels=${b}`;
    break;
  }
}
check('两份映射表一致', sameMap, mismatch);

// 覆盖的 18 风格数量 ≥ 12
const styleIds = new Set();
for (const [mood] of MOOD_CASES) {
  const id = moodToStyleId(mood);
  if (id) styleIds.add(id);
}
check(`覆盖语音风格 ≥ 12 种（实际 ${styleIds.size}）`, styleIds.size >= 12, `只覆盖 ${styleIds.size} 种`);

// 映射到的 id 必须真实存在于 18 种风格里
let allReal = true;
for (const id of styleIds) {
  if (!voiceMod.findStyle(id)) {
    allReal = false;
    break;
  }
}
check('映射到的风格 id 都在 18 种内置风格里', allReal);
check(`内置风格共 18 种（实际 ${voiceMod.VOICE_STYLES.length}）`, voiceMod.VOICE_STYLES.length === 18);

// ── 3. recordEmotion / currentEmotion roundtrip ──────────────────────────
section('3. 情绪状态读写 roundtrip');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emotion-smoke-'));
const tmpFile = path.join(tmpDir, 'emotion.json');
process.env.SURFCORE_EMOTION_FILE = tmpFile;

// 重新 import 一次，让 EMOTION_FILE 走环境变量（同一模块缓存里直接改 export 不可靠）。
const emo2 = await import(`${moduleUrl(path.join(REPO, 'src', 'emotion-state.js'))}?t=${Date.now()}`);

const before = emo2.currentEmotion();
check('初始没有情绪（返回 null）', before === null, `实际 ${JSON.stringify(before)}`);

emo2.recordEmotion({ mood: '开心', intensity: 0.6, text: '测试文本', source: 'auto-turn' });
let cur = emo2.currentEmotion();
check('记录后能读回', cur !== null, '读回 null');
check('mood 一致', cur.mood === '开心', `实际 ${cur.mood}`);
check('intensity 一致', cur.intensity === 0.6, `实际 ${cur.intensity}`);
check('source 一致', cur.source === 'auto-turn', `实际 ${cur.source}`);
check('text 一致', cur.text === '测试文本', `实际 ${cur.text}`);
check('updatedAt 有值', cur.updatedAt > 0, `实际 ${cur.updatedAt}`);

// 文件确实落盘了（原子写：临时文件已 rename，目录里只剩目标文件）
check('state 文件已落盘', fs.existsSync(tmpFile));
const raw = JSON.parse(fs.readFileSync(tmpFile, 'utf8'));
check('落盘结构含 current', raw.current !== undefined);
check('落盘结构含 history', Array.isArray(raw.history));
check('history 里有 1 条', raw.history.length === 1, `实际 ${raw.history.length}`);

// 再记一条，history 变 2，current 变成新的
emo2.recordEmotion({ mood: '疲惫', intensity: 0.5, text: '第二条', source: 'manual' });
cur = emo2.currentEmotion();
check('再记一条后 current 更新', cur.mood === '疲惫', `实际 ${cur.mood}`);
check('manual 来源正确', cur.source === 'manual', `实际 ${cur.source}`);
check('history 变 2 条', emo2.emotionHistory(10).length === 2, `实际 ${emo2.emotionHistory(10).length}`);

// history 上限 50
for (let i = 0; i < 60; i += 1) {
  emo2.recordEmotion({ mood: '平静', intensity: 0.4, text: `第${i}条`, source: 'auto-turn' });
}
check('history 上限 50 条', emo2.emotionHistory(100).length === 50, `实际 ${emo2.emotionHistory(100).length}`);

// 坏输入抛错（带 code）
let threw = null;
try {
  emo2.recordEmotion({ mood: '' });
} catch (error) {
  threw = error;
}
check('空 mood 抛错且带 code', threw !== null && threw.code === 'EMOTION_BAD_INPUT', threw ? String(threw.code) : '没抛错');

// clear 清空 current，历史保留
const histBeforeClear = emo2.emotionHistory(10).length;
emo2.clearEmotion();
check('clear 后 current 为 null', emo2.currentEmotion() === null);
check('clear 后历史保留', emo2.emotionHistory(10).length === histBeforeClear);

// ── 4. 语音优先级 ────────────────────────────────────────────────────────
section('4. 语音情绪优先级');

const resolve = voiceMod.resolveInstructionsWithEmotion;
const emotion = { mood: '开心', intensity: 0.6 };

// 第 1 层：styleInstructions（用户自定义）优先
const withCustom = resolve({ styleId: 'lazy', styleInstructions: '自定义念法', emotionFollow: true }, emotion, 'excited');
check('styleInstructions > styleId > 情绪', withCustom === '自定义念法', `实际 ${withCustom}`);

// 第 2 层：styleId（用户固定风格）优先于情绪
const withFixed = resolve({ styleId: 'lazy', styleInstructions: '', emotionFollow: true }, emotion, 'excited');
check('styleId > 情绪', withFixed === voiceMod.findStyle('lazy').instructions, `实际 ${withFixed}`);

// 第 3 层：情绪自动映射
const withEmotion = resolve({ styleId: '', styleInstructions: '', emotionFollow: true }, emotion, 'excited');
check('情绪映射生效', withEmotion.indexOf(voiceMod.findStyle('excited').instructions) === 0, `实际 ${withEmotion}`);
check('情绪映射带当前心情标记', withEmotion.indexOf('开心') >= 0, `实际 ${withEmotion}`);

// 第 4 层：没有情绪 → 空（原样念）
const noEmotion = resolve({ styleId: '', styleInstructions: '', emotionFollow: true }, null, '');
check('无情绪 → 原样念', noEmotion === '', `实际 ${noEmotion}`);

// 开关关闭 → 不注入情绪
const off = resolve({ styleId: '', styleInstructions: '', emotionFollow: false }, emotion, 'excited');
check('emotionFollow=false → 不注入', off === '', `实际 ${off}`);

// 情绪映射不到风格（如平静）→ 原样念
const plain = resolve({ styleId: '', styleInstructions: '', emotionFollow: true }, { mood: '平静' }, '');
check('平静（无映射）→ 原样念', plain === '', `实际 ${plain}`);

// 旧接口 resolveInstructions 行为不变（向后兼容）
check('resolveInstructions 仍按 styleId 取', voiceMod.resolveInstructions({ styleId: 'lazy' }) === voiceMod.findStyle('lazy').instructions);
check('resolveInstructions 空配置 → 空', voiceMod.resolveInstructions({}) === '');

// ── 汇总 ─────────────────────────────────────────────────────────────────
try {
  fs.rmSync(tmpDir, { recursive: true, force: true });
} catch { /* 清理失败不影响结论 */ }

process.stdout.write(`\n结果：${passed} 通过 / ${failed} 失败\n`);
if (failed > 0) process.exit(1);

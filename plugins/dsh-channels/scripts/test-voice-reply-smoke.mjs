#!/usr/bin/env node
/**
 * 语音优先回复冒烟脚本（plugins/dsh-channels/scripts/test-voice-reply-smoke.mjs）。
 *
 * 覆盖（全部离线：fetchImpl 注入 TTS 与 OneBot 两个假端点，不碰真实 8765 / 3000 / channels.json）：
 *   1. 开关关 → 纯文字（现状行为：零 TTS 调用、零语音段）
 *   2. 开关开 + TTS 成功 + 显式 keepText=true → 先语音后文字（顺序钉死；旧对照行为，保留）；语音段 file 是真实存在的 wav 路径
 *   2b. keepText=false → 只发语音一条，文字不再发
 *   2c. keepText 键缺省（json 里没写）→ 默认 false，语音成功只发语音（2026-12-04 互斥反转）
 *   3. 文本超长（> min(voiceReplyMaxChars, voice.maxChars)）→ 纯文字（门禁先拦，不算失败）
 *   4. TTS 失败 → 降级纯文字，streak +1
 *   4b. 连续 3 次 TTS 失败 → 本轮停用语音（streak 锁：第 4 次不再调 TTS，文字照发）
 *   5. TTS 成功但 OneBot 拒收语音 → 降级纯文字，streak +1；成功一条后 streak 清零
 *   6. 配置缺失/非法 → 默认关、默认 80、默认 keepText=false（互斥），不崩
 *   6b. effectiveVoiceMaxChars：min(voiceReplyMaxChars, voice.maxChars)
 *   7. voiceTest（voice-test 端点的运行时入口）：TTS 通 → ok+文件存在；TTS 断 → ok:false + code
 *   8. qq-voice.js：synthesize 路径/null 口径 + 结构化 code + 无 && / || / ?? 残留
 *   9. 静态接线：qq-bridge 出口唯一（sendProactive / sendChatRecall 都走 sendReply）、
 *      client-api 有 voice-test 与 voiceReply 三字段、client.js 设置页三控件 + 测试按钮
 *
 * 用法：node plugins/dsh-channels/scripts/test-voice-reply-smoke.mjs
 * 退出码：0 = 全过；1 = 有失败。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
const RESULTS = [];
let failures = 0;

function check(name, ok, detail) {
  RESULTS.push({ name, ok: ok === true, detail: detail ? String(detail) : '' });
  process.stdout.write(`${ok === true ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}\n`);
  if (ok !== true) failures += 1;
}

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

function stripComments(code) {
  let out = code.replace(/\/\*[\s\S]*?\*\//g, '');
  out = out.split('\n').map((line) => {
    const idx = line.indexOf('//');
    if (idx < 0) return line;
    return line.slice(0, idx);
  }).join('\n');
  return out;
}

function findLogicalOps(code) {
  const hits = [];
  const lines = code.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.includes('&&')) hits.push(`&& @第 ${i + 1} 行`);
    if (line.includes('||')) hits.push(`|| @第 ${i + 1} 行`);
    if (line.includes('??')) hits.push(`?? @第 ${i + 1} 行`);
  }
  return hits;
}

/* ── 环境隔离：所有 env 必须在任何动态 import 之前定型 ─────────────────────── */

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-reply-smoke-'));
const DSH_HOME_TMP = path.join(TMP, 'dsh-home');
const OUT_DIR_TMP = path.join(DSH_HOME_TMP, 'surfcore', 'voice-tts');
const OUT_DIR_TMP2 = path.join(DSH_HOME_TMP, 'surfcore', 'voice-tts-b');
fs.mkdirSync(path.join(DSH_HOME_TMP, 'surfcore'), { recursive: true });
const CHANNELS_FILE_TMP = path.join(DSH_HOME_TMP, 'surfcore', 'channels.json');

process.env.DSH_HOME = DSH_HOME_TMP;
process.env.SURFCORE_CHANNELS = CHANNELS_FILE_TMP;
process.env.DSH_WEB_URL = '';

/** 基础 fixtures：voice 段对齐线上真实形状（enabled/local/route/character/maxChars/timeoutMs）。 */
function baseConfig(over) {
  const o = over ? over : {};
  return {
    version: 1,
    owner: { qq: '10001' },
    memoryV2Enabled: false,
    voice: {
      enabled: o.voiceEnabled === false ? false : true,
      localUrl: 'http://127.0.0.1:8765',
      cloudUrl: '',
      route: 'local',
      timeoutMs: 60000,
      maxChars: 120,
      character: 'liuying',
      outDir: o.outDir === undefined ? OUT_DIR_TMP : o.outDir,
      styleId: '',
      styleInstructions: '',
      emotionFollow: false,
      voicesDir: '',
    },
    qqBridge: o.qqBridge === null ? undefined : {
      enabled: false,
      wsUrl: 'ws://127.0.0.1:3001',
      accessToken: '',
      httpUrl: 'http://127.0.0.1:3000',
      owner: '10001',
      whitelist: [],
      voiceReplyEnabled: o.voiceReplyEnabled === true,
      voiceReplyMaxChars: o.voiceReplyMaxChars === undefined ? 80 : o.voiceReplyMaxChars,
      // keepText 不给就整个键不写进 json（JSON.stringify 丢 undefined）→ 真正测「缺省」路径。
      voiceReplyKeepText: o.voiceReplyKeepText,
      // voicePadMs 不给就整个键不写进 json → 真正测「缺省回落 1000」路径。
      voicePadMs: o.voicePadMs,
    },
  };
}

function writeConfig(obj) {
  fs.writeFileSync(CHANNELS_FILE_TMP, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
}

/* ── 动态 import（env 已定型）────────────────────────────────────────────── */

const modUrl = (rel) => pathToFileURL(path.join(PLUGIN_ROOT, rel)).href;
const { createQqBridgeRuntime, readBridgeConfig, effectiveVoiceMaxChars, splitVoiceChunks, voiceSimilarity, normalizeVoicePadMs, padAudioWithSilence, VOICE_CHUNK_MAX_PARTS, VOICE_FAIL_STREAK_LIMIT, VOICE_SEND_TIMEOUT_MS, VOICE_PAD_MS_DEFAULT, VOICE_PAD_MS_MAX, VOICE_DUPE_SIMILARITY, VOICE_DUPE_WINDOW_MS } = await import(modUrl('lib/qq-bridge.js'));
const qqVoice = await import(modUrl('lib/qq-voice.js'));

/* ── 假端点：TTS（/v1/speak/file）与 OneBot（send_*_msg）──────────────────── */

/** 最小合法 wav（64 字节：44 头 + 20 数据），长度 > 44 过得了 synthesize 的空音频检查。 */
function tinyWav() {
  const buf = Buffer.alloc(64);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(56, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(24000, 24);
  buf.writeUInt32LE(48000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(20, 40);
  return buf;
}

/** 独立 ArrayBuffer（Buffer 底层可能是共享池，直接 .buffer 会错位）。 */
function tinyWavArrayBuffer() {
  const b = tinyWav();
  const ab = new ArrayBuffer(b.length);
  new Uint8Array(ab).set(b);
  return ab;
}

function fakeHeaders(extra) {
  const map = new Map(extra ? Object.entries(extra) : []);
  return { get: (k) => (map.has(String(k).toLowerCase()) ? map.get(String(k).toLowerCase()) : null) };
}

/**
 * 构造一个注入用 fetchImpl。
 * opts.ttsFail        → /v1/speak/file 返回 503
 * opts.rejectVoice    → record 段的 send_*_msg 返回 ok envelope（retcode 100）
 * opts.textBreak      → 文本段的 send_*_msg 也失败（默认文本段成功）
 * calls               → 出站调用记录数组（{ kind: 'tts'|'voice'|'text', ... }）
 */
function makeFetchImpl(calls, opts) {
  const o = opts ? opts : {};
  return async (url, init) => {
    const u = String(url);
    let bodyObj = null;
    try {
      bodyObj = JSON.parse(String(init === undefined ? '' : init.body));
    } catch {
      bodyObj = null;
    }
    if (u.includes('/v1/speak/file')) {
      calls.push({ kind: 'tts', text: bodyObj ? String(bodyObj.text) : '', character: bodyObj ? String(bodyObj.character === undefined ? '' : bodyObj.character) : '' });
      if (o.ttsFail === true) {
        return { ok: false, status: 503, headers: fakeHeaders(), json: async () => ({ detail: 'voxd down' }), arrayBuffer: async () => new ArrayBuffer(0) };
      }
      return { ok: true, status: 200, headers: fakeHeaders({ 'x-duration-ms': '1200', 'x-cached': '0' }), json: async () => ({}), arrayBuffer: async () => tinyWavArrayBuffer() };
    }
    if (u.includes('/send_private_msg') || u.includes('/send_group_msg')) {
      const segs = bodyObj && Array.isArray(bodyObj.message) ? bodyObj.message : [];
      const seg = segs.length > 0 ? segs[0] : null;
      const kindSeg = seg ? String(seg.type) : '?';
      const entry = { kind: kindSeg, action: u.includes('/send_private_msg') ? 'private' : 'group' };
      if (seg && seg.data) {
        if (typeof seg.data.file === 'string') entry.file = seg.data.file;
        if (typeof seg.data.text === 'string') entry.text = seg.data.text;
      }
      calls.push(entry);
      if (kindSeg === 'record' && o.rejectVoice === true) {
        return { ok: true, status: 200, headers: fakeHeaders(), json: async () => ({ status: 'failed', retcode: 100, wording: 'record unsupported' }), arrayBuffer: async () => new ArrayBuffer(0) };
      }
      if (kindSeg === 'text' && o.textBreak === true) {
        return { ok: false, status: 500, headers: fakeHeaders(), json: async () => ({ status: 'failed', retcode: 500 }), arrayBuffer: async () => new ArrayBuffer(0) };
      }
      return { ok: true, status: 200, headers: fakeHeaders(), json: async () => ({ status: 'ok', retcode: 0, data: { message_id: calls.length } }), arrayBuffer: async () => new ArrayBuffer(0) };
    }
    calls.push({ kind: 'other', url: u });
    return { ok: false, status: 404, headers: fakeHeaders(), json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
  };
}

function callsOf(list, kind) {
  return list.filter((c) => c.kind === kind);
}

/** 多条件与（替代 &&，本文件不新增逻辑与/或运算符）。 */
function allTrue(...bits) {
  for (const bit of bits) {
    if (bit !== true) return false;
  }
  return true;
}

/* ── 0. 配置默认值与归一 ──────────────────────────────────────────────────── */

writeConfig(baseConfig({}));
const cfgDefaults = readBridgeConfig();
check('配置：缺字段默认关（voiceReplyEnabled=false）', cfgDefaults.voiceReplyEnabled === false, `enabled=${cfgDefaults.voiceReplyEnabled}`);
check('配置：缺字段默认 80（voiceReplyMaxChars）', cfgDefaults.voiceReplyMaxChars === 80, `maxChars=${cfgDefaults.voiceReplyMaxChars}`);
check('配置：缺字段默认 keepText=false（互斥：有语音不发文字）', cfgDefaults.voiceReplyKeepText === false, `keepText=${cfgDefaults.voiceReplyKeepText}`);

writeConfig(baseConfig({ voiceReplyMaxChars: 'abc' }));
check('配置：非法字数回落 80', readBridgeConfig().voiceReplyMaxChars === 80, `maxChars=${readBridgeConfig().voiceReplyMaxChars}`);
writeConfig(baseConfig({ voiceReplyMaxChars: 5000 }));
check('配置：超界字数（5000 > 600）回落 80', readBridgeConfig().voiceReplyMaxChars === 80, `maxChars=${readBridgeConfig().voiceReplyMaxChars}`);
writeConfig(baseConfig({ voiceReplyMaxChars: 30 }));
check('配置：合法字数（30）原样收下', readBridgeConfig().voiceReplyMaxChars === 30, `maxChars=${readBridgeConfig().voiceReplyMaxChars}`);
check('配置：VOICE_SEND_TIMEOUT_MS = 20000（比文本 15s 稍宽，给 SILK 转码留余量）', VOICE_SEND_TIMEOUT_MS === 20000, String(VOICE_SEND_TIMEOUT_MS));
check('配置：VOICE_FAIL_STREAK_LIMIT = 3', VOICE_FAIL_STREAK_LIMIT === 3, String(VOICE_FAIL_STREAK_LIMIT));

check('门禁：min(80, voice.maxChars=120) = 80', effectiveVoiceMaxChars({ voiceReplyMaxChars: 80 }, { maxChars: 120 }) === 80, '80');
check('门禁：voice.maxChars=60 比 80 严 → 60', effectiveVoiceMaxChars({ voiceReplyMaxChars: 80 }, { maxChars: 60 }) === 60, '60');
check('门禁：cfg 非法（1 < 10）回落 80', effectiveVoiceMaxChars({ voiceReplyMaxChars: 1 }, { maxChars: 120 }) === 80, '80');
check('门禁：voiceCfg 缺 maxChars → 只用 bridge 值', effectiveVoiceMaxChars({ voiceReplyMaxChars: 80 }, {}) === 80, '80');

/* ── 1. 开关关 → 纯文字（现状行为）───────────────────────────────────────── */

writeConfig(baseConfig({ voiceReplyEnabled: false }));
const callsA = [];
const rtA = createQqBridgeRuntime({ log: () => {}, fetchImpl: makeFetchImpl(callsA) });
const r1 = await rtA.sendReply('private', '10001', '你好呀，今天忙不忙？');
check('开关关：sendReply 仍返回 true（文字发成功）', r1 === true, String(r1));
check('开关关：零 TTS 调用', callsOf(callsA, 'tts').length === 0, `tts=${callsOf(callsA, 'tts').length}`);
check('开关关：零语音段', callsOf(callsA, 'record').length === 0, `record=${callsOf(callsA, 'record').length}`);
check('开关关：文字 1 条照发', callsOf(callsA, 'text').length === 1, `text=${callsOf(callsA, 'text').length}`);
check('开关关：streak 保持 0', rtA.voiceStatus().failStreak === 0, JSON.stringify(rtA.voiceStatus()));

/* ── 2. 开关开 + TTS 成功 + 显式 keepText=true → 先语音后文字（旧对照行为，保留）──────── */

writeConfig(baseConfig({ voiceReplyEnabled: true, voiceReplyKeepText: true }));
const callsB = [];
const rtB = createQqBridgeRuntime({ log: () => {}, fetchImpl: makeFetchImpl(callsB) });
const r2 = await rtB.sendReply('private', '10001', '在的，刚看到消息啦。');
const orderB = callsB.map((c) => c.kind);
check('开关开+TTS 成功+keepText：sendReply true', r2 === true, String(r2));
check('开关开+TTS 成功+keepText：顺序是 语音→文字', orderB.join(',') === 'tts,record,text', orderB.join(','));
check('开关开+TTS 成功+keepText：TTS 请求带 character=liuying', callsOf(callsB, 'tts')[0].character === 'liuying', callsOf(callsB, 'tts')[0].character);
const voiceFile = callsOf(callsB, 'record')[0].file;
check('开关开+TTS 成功+keepText：语音段带本地 wav 路径（加静音后临时文件已按设计清理）', allTrue(typeof voiceFile === 'string', voiceFile.toLowerCase().endsWith('.wav')), voiceFile);
check('开关开+TTS 成功+keepText：文字版内容完整', callsOf(callsB, 'text')[0].text === '在的，刚看到消息啦。', callsOf(callsB, 'text')[0].text);
check('开关开+TTS 成功：streak 清零', rtB.voiceStatus().failStreak === 0, String(rtB.voiceStatus().failStreak));

/* ── 2b. keepText=false → 只发语音 ────────────────────────────────────────── */

writeConfig(baseConfig({ voiceReplyEnabled: true, voiceReplyKeepText: false }));
const callsB2 = [];
const rtB2 = createQqBridgeRuntime({ log: () => {}, fetchImpl: makeFetchImpl(callsB2) });
await rtB2.sendReply('private', '10001', '只发语音的场合。');
check('keepText=false：只有 语音 一段（tts→record，无文字）', callsB2.map((c) => c.kind).join(',') === 'tts,record', callsB2.map((c) => c.kind).join(','));

/* ── 2c. keepText 键缺省（json 里没写）→ 默认 false，语音成功只发语音（互斥反转）───────── */

writeConfig(baseConfig({ voiceReplyEnabled: true }));
const callsB3 = [];
const rtB3 = createQqBridgeRuntime({ log: () => {}, fetchImpl: makeFetchImpl(callsB3) });
await rtB3.sendReply('private', '10001', '默认就不带文字啦。');
check('缺 keepText 键：默认反转 → 只有 语音 一段（tts→record，无文字）', callsB3.map((c) => c.kind).join(',') === 'tts,record', callsB3.map((c) => c.kind).join(','));
check('缺 keepText 键：voiceStatus 回显 keepText=false', rtB3.voiceStatus().keepText === false, JSON.stringify(rtB3.voiceStatus()));

/* ── 3. 文本超长 → 按上限切 2~3 段语音（2026-12-05 新行为：不再整段丢弃）────── */

writeConfig(baseConfig({ voiceReplyEnabled: true, voiceReplyKeepText: true, voiceReplyMaxChars: 80 }));
const callsC = [];
const rtC = createQqBridgeRuntime({ log: () => {}, fetchImpl: makeFetchImpl(callsC) });
// 16 字/句 × 6 = 96 字：> 80（生效上限），按上限切成 2 段语音（80 + 16）。
const longText = '今天的事情挺多的，我慢慢跟你说。'.repeat(6);
check('超长文本构造：>80 字', longText.length > 80, `${longText.length} 字`);
const r3 = await rtC.sendReply('private', '10001', longText);
check('超长：sendReply true', r3 === true, String(r3));
check('超长：TTS 调用 2 次（按上限切段，不是按 40 字碎切）', callsOf(callsC, 'tts').length === 2, `tts=${callsOf(callsC, 'tts').length}`);
check('超长：语音段 2 条', callsOf(callsC, 'record').length === 2, `record=${callsOf(callsC, 'record').length}`);
check('超长：每段 <= 生效上限 80', callsOf(callsC, 'tts').every((c) => c.text.length <= 80), callsOf(callsC, 'tts').map((c) => c.text.length).join(','));
check('超长：keepText=true → 文字整段 1 条（不逐条刷）', allTrue(callsOf(callsC, 'text').length === 1, callsOf(callsC, 'text')[0].text === longText), `text=${callsOf(callsC, 'text').length}`);
check('超长：streak 保持 0', rtC.voiceStatus().failStreak === 0, String(rtC.voiceStatus().failStreak));

/* ── 3b. 语音合并（2026-12-05 核心回归）：3 句短回复只发 1 条语音 ─────────────── */

check('splitVoiceChunks：短回复（3 句合计 <80）→ 1 段', splitVoiceChunks('搬完了。一起验吧。辛苦啦。', 80).length === 1, JSON.stringify(splitVoiceChunks('搬完了。一起验吧。辛苦啦。', 80)));
check('splitVoiceChunks：超长（>80）→ 2~3 段', splitVoiceChunks('今天的事挺多的，我慢慢说给你听，一件一件来。'.repeat(6), 80).length >= 2, `段数=${splitVoiceChunks('今天的事挺多的，我慢慢说给你听，一件一件来。'.repeat(6), 80).length}`);
check('splitVoiceChunks：空文本 → 空数组', splitVoiceChunks('', 80).length === 0, 'empty');
check('splitVoiceChunks：每段不超上限', splitVoiceChunks('甲乙丙丁戊己庚辛，壬癸子丑寅卯辰巳。'.repeat(8), 80).every((p) => p.length <= 80), 'cap');
check('splitVoiceChunks：切完不丢字（拼接还原）', splitVoiceChunks('今天的事挺多的，我慢慢说给你听，一件一件来。'.repeat(6), 80).join('') === '今天的事挺多的，我慢慢说给你听，一件一件来。'.repeat(6), 'no-loss');
check('VOICE_CHUNK_MAX_PARTS = 3', VOICE_CHUNK_MAX_PARTS === 3, String(VOICE_CHUNK_MAX_PARTS));

// 3 句短回复（合计 <80 字），keepText=false → 只 1 条语音，不是 3 条。
writeConfig(baseConfig({ voiceReplyEnabled: true, voiceReplyKeepText: false }));
const callsShort = [];
const rtShort = createQqBridgeRuntime({ log: () => {}, fetchImpl: makeFetchImpl(callsShort) });
const threeSentences = '搬完了。一起验吧。辛苦啦。';
await rtShort.sendReply('private', '10001', threeSentences);
check('3 句短回复：只调 1 次 TTS（不是 3 次）', callsOf(callsShort, 'tts').length === 1, `tts=${callsOf(callsShort, 'tts').length}`);
check('3 句短回复：只发 1 条语音', callsOf(callsShort, 'record').length === 1, `record=${callsOf(callsShort, 'record').length}`);
check('3 句短回复：语音念的是整段（含 3 句）', allTrue(callsOf(callsShort, 'tts')[0].text.includes('搬完了'), callsOf(callsShort, 'tts')[0].text.includes('一起验吧'), callsOf(callsShort, 'tts')[0].text.includes('辛苦啦')), callsOf(callsShort, 'tts')[0].text);
check('3 句短回复：keepText=false → 零文字', callsOf(callsShort, 'text').length === 0, `text=${callsOf(callsShort, 'text').length}`);
check('3 句短回复：句间保留中文标点自然停顿（不念成一坨、无奇怪符号）', allTrue(callsOf(callsShort, 'tts')[0].text.includes('。'), callsOf(callsShort, 'tts')[0].text.includes('，') === false, callsOf(callsShort, 'tts')[0].text.includes('#') === false), callsOf(callsShort, 'tts')[0].text);

// keepText=true → 语音 1 条 + 文字 1 条（整段一条，不逐条刷 3 条）。
writeConfig(baseConfig({ voiceReplyEnabled: true, voiceReplyKeepText: true }));
const callsKeep = [];
const rtKeep = createQqBridgeRuntime({ log: () => {}, fetchImpl: makeFetchImpl(callsKeep) });
await rtKeep.sendReply('private', '10001', threeSentences);
check('keepText=true：语音 1 条', callsOf(callsKeep, 'record').length === 1, `record=${callsOf(callsKeep, 'record').length}`);
check('keepText=true：文字 1 条（不逐条刷）', callsOf(callsKeep, 'text').length === 1, `text=${callsOf(callsKeep, 'text').length}`);
check('keepText=true：文字内容 = 整段', callsOf(callsKeep, 'text')[0].text === threeSentences, callsOf(callsKeep, 'text')[0].text);

// 长回复（>120 字但 <= 3 段 ×80）→ 2~3 段语音，每段接近上限。
writeConfig(baseConfig({ voiceReplyEnabled: true, voiceReplyKeepText: false, voiceReplyMaxChars: 80 }));
const callsLong = [];
const rtLong = createQqBridgeRuntime({ log: () => {}, fetchImpl: makeFetchImpl(callsLong) });
const longEnough = '搬家的箱子今天全归位了，书房那摞书也理清楚了。厨房的锅碗重新摆过，抽屉里的线材分了类。阳台上两盆花浇了水，窗台擦干净透亮。旧纸箱折好塞进储物间，工具箱归到墙角。你回来慢慢看，哪里不顺手再跟我讲，我照着调。';
await rtLong.sendReply('private', '10001', longEnough);
const longTts = callsOf(callsLong, 'tts');
check('长回复：语音 2~3 条', allTrue(longTts.length >= 2, longTts.length <= 3), `tts=${longTts.length}`);
check('长回复：每段 <=80 字', longTts.every((c) => c.text.length <= 80), longTts.map((c) => c.text.length).join(','));
check('长回复：首段接近上限（>60 字，不是按 40 碎切）', longTts[0].text.length > 60, `首段=${longTts[0].text.length}`);
check('长回复：语音拼接覆盖整段（不丢字）', longTts.map((c) => c.text).join('').length >= longEnough.length - 3, `拼=${longTts.map((c) => c.text).join('').length} 原=${longEnough.length}`);

// 拍板收尾语音仍独立一条：要点文字 + 收尾语音，不被合并。
writeConfig(baseConfig({ voiceReplyEnabled: true, voiceReplyKeepText: false }));
const callsDecision = [];
const rtDecision = createQqBridgeRuntime({ log: () => {}, fetchImpl: makeFetchImpl(callsDecision) });
const decision = { hit: true, points: ['一、备份要做。', '二、人格要写。'], tail: '你拍板，我再往下走。' };
const decisionOut = await rtDecision.sendDecisionReplyOnce('private', '10001', decision);
check('拍板收尾：语音独立 1 条', callsOf(callsDecision, 'record').length === 1, `record=${callsOf(callsDecision, 'record').length}`);
check('拍板收尾：语音内容是收尾句', callsOf(callsDecision, 'tts')[0].text === decision.tail, callsOf(callsDecision, 'tts')[0].text);
check('拍板收尾：要点走文字 2 条', callsOf(callsDecision, 'text').length === 2, `text=${callsOf(callsDecision, 'text').length}`);
check('拍板收尾：voiceSent=true', decisionOut.voiceSent === true, JSON.stringify(decisionOut));

/* ── 4. TTS 失败 → 降级纯文字 + streak；连续 3 次 → 锁（keepText 缺省也照降级）────────── */

writeConfig(baseConfig({ voiceReplyEnabled: true }));
const callsD = [];
const rtD = createQqBridgeRuntime({ log: () => {}, fetchImpl: makeFetchImpl(callsD, { ttsFail: true }) });
await rtD.sendReply('private', '10001', '这句合成会失败一。');
check('TTS 失败：仍降级发出文字 1 条', callsOf(callsD, 'text').length === 1, `text=${callsOf(callsD, 'text').length}`);
check('TTS 失败：streak=1', rtD.voiceStatus().failStreak === 1, String(rtD.voiceStatus().failStreak));
check('TTS 失败：未锁（<3）', rtD.voiceStatus().locked === false, String(rtD.voiceStatus().locked));
await rtD.sendReply('private', '10001', '这句合成会失败二。');
await rtD.sendReply('private', '10001', '这句合成会失败三。');
check('连续 3 次 TTS 失败：streak=3 且锁定', rtD.voiceStatus().failStreak === 3 && rtD.voiceStatus().locked === true, JSON.stringify(rtD.voiceStatus()));
const ttsBefore = callsOf(callsD, 'tts').length;
check('连续 3 次：TTS 只被调了 3 次（不再重试）', ttsBefore === 3, `tts=${ttsBefore}`);
const textBefore = callsOf(callsD, 'text').length;
await rtD.sendReply('private', '10001', '锁住之后这句只发文字。');
check('锁后：不再调 TTS', callsOf(callsD, 'tts').length === ttsBefore, `tts=${callsOf(callsD, 'tts').length}`);
check('锁后：文字照发（主链路不受影响）', callsOf(callsD, 'text').length === textBefore + 1, `text=${callsOf(callsD, 'text').length}`);
check('锁后：状态带停用说明（失败可见）', rtD.voiceStatus().note.includes('自动停用'), rtD.voiceStatus().note);

/* ── 5. OneBot 拒收语音 → 降级 + streak；成功一条清零 ─────────────────────── */

writeConfig(baseConfig({ voiceReplyEnabled: true }));
const callsE = [];
const rtE = createQqBridgeRuntime({ log: () => {}, fetchImpl: makeFetchImpl(callsE, { rejectVoice: true }) });
await rtE.sendReply('private', '10001', '网关不支持语音的时候。');
check('OneBot 拒收：TTS 调过 1 次', callsOf(callsE, 'tts').length === 1, `tts=${callsOf(callsE, 'tts').length}`);
check('OneBot 拒收：降级发出文字', callsOf(callsE, 'text').length === 1, `text=${callsOf(callsE, 'text').length}`);
check('OneBot 拒收：streak=1', rtE.voiceStatus().failStreak === 1, String(rtE.voiceStatus().failStreak));

writeConfig(baseConfig({ voiceReplyEnabled: true }));
const callsF = [];
const rtF = createQqBridgeRuntime({ log: () => {}, fetchImpl: makeFetchImpl(callsF, { rejectVoice: true }) });
await rtF.sendReply('private', '10001', '拒收一。');
await rtF.sendReply('private', '10001', '拒收二。');
await rtF.sendReply('private', '10001', '拒收三。');
check('OneBot 连续拒收 3 次：锁定', rtF.voiceStatus().failStreak === 3 && rtF.voiceStatus().locked === true, JSON.stringify(rtF.voiceStatus()));

/* ── 6. 配置缺失（无 qqBridge / voice 段）→ 默认关，不崩 ───────────────────── */

writeConfig({ version: 1, owner: { qq: '10001' }, memoryV2Enabled: false });
const cfgMissing = readBridgeConfig();
check('配置缺失：默认关', cfgMissing.voiceReplyEnabled === false, `enabled=${cfgMissing.voiceReplyEnabled}`);
check('配置缺失：默认 80', cfgMissing.voiceReplyMaxChars === 80, `maxChars=${cfgMissing.voiceReplyMaxChars}`);
const callsG = [];
const rtG = createQqBridgeRuntime({ log: () => {}, fetchImpl: makeFetchImpl(callsG) });
let threwG = false;
let rG = null;
try {
  rG = await rtG.sendReply('private', '10001', '没有配置也不崩。');
} catch {
  threwG = true;
}
check('配置缺失：sendReply 不抛错', threwG === false, threwG ? 'threw' : 'ok');
check('配置缺失：文字照发（TTS 未被调用）', rG === true && callsOf(callsG, 'tts').length === 0 && callsOf(callsG, 'text').length === 1, `r=${rG} tts=${callsOf(callsG, 'tts').length} text=${callsOf(callsG, 'text').length}`);
check('配置缺失：voiceStatus 可读（streak 0 / 未锁）', rtG.voiceStatus().failStreak === 0 && rtG.voiceStatus().locked === false, JSON.stringify(rtG.voiceStatus()));

/* ── 7. voiceTest（voice-test 端点的运行时入口）───────────────────────────── */

writeConfig(baseConfig({ voiceReplyEnabled: true }));
const callsH = [];
const rtH = createQqBridgeRuntime({ log: () => {}, fetchImpl: makeFetchImpl(callsH) });
const vt1 = await rtH.voiceTest();
check('voiceTest：TTS 通 → ok=true 且文件存在', vt1.ok === true && vt1.exists === true && vt1.path.toLowerCase().endsWith('.wav'), JSON.stringify({ ok: vt1.ok, exists: vt1.exists, path: vt1.path.slice(-12) }));
check('voiceTest：不真发 QQ 消息（无 record/text 段）', callsOf(callsH, 'record').length === 0 && callsOf(callsH, 'text').length === 0, `record=${callsOf(callsH, 'record').length} text=${callsOf(callsH, 'text').length}`);
check('voiceTest：不写 streak（手动测试不罚会话）', rtH.voiceStatus().failStreak === 0, String(rtH.voiceStatus().failStreak));

// ⚠️ 用独立 outDir：上一段 voiceTest 已把同一句话写进内容寻址缓存，不换目录会命中缓存、测不到失败分支。
writeConfig(baseConfig({ voiceReplyEnabled: true, outDir: OUT_DIR_TMP2 }));
const callsI = [];
const rtI = createQqBridgeRuntime({ log: () => {}, fetchImpl: makeFetchImpl(callsI, { ttsFail: true }) });
const vt2 = await rtI.voiceTest();
check('voiceTest：TTS 断 → ok=false 且 code=TTS_HTTP_ERROR', vt2.ok === false && vt2.code === 'TTS_HTTP_ERROR' && vt2.error !== '' && vt2.hint !== '', JSON.stringify({ ok: vt2.ok, code: vt2.code }));
check('voiceTest：TTS 断 → exists=false', vt2.exists === false, String(vt2.exists));

writeConfig({ version: 1, owner: { qq: '10001' }, voice: { enabled: false } });
const rtJ = createQqBridgeRuntime({ log: () => {}, fetchImpl: makeFetchImpl([]) });
const vt3 = await rtJ.voiceTest();
check('voiceTest：voice 段关 → ok=false code=VOICE_DISABLED', vt3.ok === false && vt3.code === 'VOICE_DISABLED', JSON.stringify({ ok: vt3.ok, code: vt3.code }));

/* ── 8. qq-voice.js：synthesize 路径/null 口径 + 运算符红线 ───────────────── */

writeConfig(baseConfig({}));
const synthOk = await qqVoice.synthesize({ text: '薄适配入口测试。', fetchImpl: makeFetchImpl([]) });
check('qq-voice.synthesize：成功返回 wav 绝对路径', typeof synthOk === 'string' && synthOk.toLowerCase().endsWith('.wav'), String(synthOk).slice(-20));
const synthNull = await qqVoice.synthesize({ text: '这句必然失败。', fetchImpl: makeFetchImpl([], { ttsFail: true }) });
check('qq-voice.synthesize：失败返回 null（任务口径）', synthNull === null, String(synthNull));
const detailFail = await qqVoice.synthesizeDetail({ text: '   ', fetchImpl: makeFetchImpl([]) });
check('qq-voice.synthesizeDetail：空文本 → code=EMPTY_TEXT', detailFail.ok === false && detailFail.code === 'EMPTY_TEXT', JSON.stringify({ code: detailFail.code }));
const detailCfg = await qqVoice.synthesizeDetail({ text: '随便一句。', voiceCfg: { enabled: false }, fetchImpl: makeFetchImpl([]) });
check('qq-voice.synthesizeDetail：voice 段关 → code=VOICE_DISABLED（不崩）', detailCfg.ok === false && detailCfg.code === 'VOICE_DISABLED', JSON.stringify({ code: detailCfg.code }));
const qqVoiceOps = findLogicalOps(stripComments(read(path.join(PLUGIN_ROOT, 'lib', 'qq-voice.js'))));
check('qq-voice.js：无 && / || / ?? 残留（注释除外）', qqVoiceOps.length === 0, qqVoiceOps.slice(0, 5).join('；'));

/* ── 9. 静态接线断言 ──────────────────────────────────────────────────────── */

const qqBridgeSrc = read(path.join(PLUGIN_ROOT, 'lib', 'qq-bridge.js'));
const bridgeOps = findLogicalOps(stripComments(qqBridgeSrc));
check('qq-bridge.js：无 && / || / ?? 残留（注释除外）', bridgeOps.length === 0, bridgeOps.slice(0, 5).join('；'));
check('qq-bridge.js：keepText 默认 false（互斥口径）', qqBridgeSrc.includes('voiceReplyKeepText: false') === true, 'bridgeConfigDefaults');
check('qq-bridge.js：keepText 判定 === true（缺省不跟文字）', qqBridgeSrc.includes('out.keepText = cfg.voiceReplyKeepText === true') === true, 'trySendVoiceReply');
check('qq-bridge.js：三条出站路径统一走 sendReply 出口', qqBridgeSrc.includes('const ok = await sendReply(kind, targetId, text);') === true && qqBridgeSrc.includes('sendChatRecall'), 'sendProactive / sendChatRecall 都调 sendReply');
check('qq-bridge.js：语音优先门禁在 sendVoiceFirstReply 层（整段一条，不按 chunks 碎切）', allTrue(qqBridgeSrc.includes('async function sendVoiceFirstReply(') === true, qqBridgeSrc.includes('const voiceParts = splitVoiceChunks(body, limit);') === true), 'sendReply → sendVoiceFirstReply → splitVoiceChunks');
check('qq-bridge.js：voiceFetchImpl 注入覆盖 TTS 与 OneBot', qqBridgeSrc.split('voiceFetchImpl === null ? fetch : voiceFetchImpl').length >= 3, 'synthesize / onebotSend / onebotSendVoice 三处');
check('qq-bridge.js：status 暴露 voiceReply（失败可见）', qqBridgeSrc.includes('voiceReply: {') === true && qqBridgeSrc.includes('failStreak'), 'status() 带 streak');

const clientApiSrc = read(path.join(PLUGIN_ROOT, 'lib', 'client-api.js'));
check('client-api.js：/qq-proactive 注册了 voice-test', clientApiSrc.includes("if (action === 'voice-test')") === true, 'voice-test 动作');
check('client-api.js：voice-test 不落 streak 的提示在（手动测试不罚会话）', clientApiSrc.includes('不写 streak') === true, '注释与实现一致');
check('client-api.js：set 动作可写三个语音字段', clientApiSrc.includes('voiceReplyEnabled') && clientApiSrc.includes('voiceReplyMaxChars') && clientApiSrc.includes('voiceReplyKeepText'), '三字段');
check('client-api.js：非法布尔会被 400 拒掉', clientApiSrc.includes("code: 'QQ_BRIDGE_VOICE_REPLY'") === true, '结构化报错');

const clientSrc = read(path.join(PLUGIN_ROOT, 'lib', 'client.js'));
check('client.js：设置页有「语音优先回复」开关', clientSrc.includes('label: "语音优先回复"') === true, 'ProactiveCard');
check('client.js：设置页有「超过多少字仍发文字」输入', clientSrc.includes('超过多少字仍发文字') === true, '数字输入');
check('client.js：设置页有「同时发文字版」开关', clientSrc.includes('同时发文字版') === true, 'keepText');
check('client.js：keepText 开关文案带默认关（互斥口径）', clientSrc.includes('语音成功时同时发文字版（默认关）') === true, 'label');
check('client.js：设置页有 TTS 通路测试按钮', clientSrc.includes('测一次 TTS 通路') === true, 'voice-test 按钮');
check('client.js：保存走现有 config 保存逻辑（action:set）', clientSrc.includes('action: "set"') === true, 'saveVoiceReply 复用 /qq-bridge set');
check('client.js：UI 无英文双引号文案（中文文案用「」）', clientSrc.includes('“语音优先回复”') === false && clientSrc.includes('“测一次') === false, '中文引号口径');

const voiceSrc = read(path.join(PLUGIN_ROOT, 'lib', 'voice.js'));
check('voice.js：synthesize 支持 fetchImpl 注入（向后兼容）', voiceSrc.includes('typeof fetchImpl === \'function\' ? fetchImpl : fetch') === true, '默认仍走全局 fetch');

/* ── 10. 语音首尾静音留白（2026-12-05）───────────────────────────────────── */

// 配置归一：缺失/非法/越界 → 1000；0 → 关闭；合法值原样。
writeConfig(baseConfig({}));
check('voicePad：缺字段默认 1000ms', readBridgeConfig().voicePadMs === 1000, `pad=${readBridgeConfig().voicePadMs}`);
writeConfig(baseConfig({ voicePadMs: 0 }));
check('voicePad：配置 0 → 不加静音（保留关闭能力）', readBridgeConfig().voicePadMs === 0, `pad=${readBridgeConfig().voicePadMs}`);
writeConfig(baseConfig({ voicePadMs: 'abc' }));
check('voicePad：非法字符串 → 回落 1000', readBridgeConfig().voicePadMs === 1000, `pad=${readBridgeConfig().voicePadMs}`);
writeConfig(baseConfig({ voicePadMs: -50 }));
check('voicePad：负数 → 回落 1000', readBridgeConfig().voicePadMs === 1000, `pad=${readBridgeConfig().voicePadMs}`);
writeConfig(baseConfig({ voicePadMs: 9999 }));
check('voicePad：超过 3000 → 回落 1000', readBridgeConfig().voicePadMs === 1000, `pad=${readBridgeConfig().voicePadMs}`);
writeConfig(baseConfig({ voicePadMs: 1500 }));
check('voicePad：合法 1500 原样收下', readBridgeConfig().voicePadMs === 1500, `pad=${readBridgeConfig().voicePadMs}`);
check('voicePad：纯函数 normalizeVoicePadMs 边界', allTrue(normalizeVoicePadMs(undefined) === 1000, normalizeVoicePadMs(null) === 1000, normalizeVoicePadMs(0) === 0, normalizeVoicePadMs(3000) === 3000, normalizeVoicePadMs(3001) === 1000, normalizeVoicePadMs(true) === 1000, normalizeVoicePadMs('') === 1000, normalizeVoicePadMs('500') === 500), 'normalize');
check('voicePad：默认/上限常量 1000/3000', allTrue(VOICE_PAD_MS_DEFAULT === 1000, VOICE_PAD_MS_MAX === 3000), `${VOICE_PAD_MS_DEFAULT}/${VOICE_PAD_MS_MAX}`);

// 纯函数：padAudioWithSilence 用注入的 runImpl 模拟 ffmpeg，不依赖真实二进制。
const padSrc = path.join(OUT_DIR_TMP, 'pad-src.wav');
fs.mkdirSync(OUT_DIR_TMP, { recursive: true });
fs.writeFileSync(padSrc, tinyWav());
let fakeRunArgs = null;
const fakeRunOk = (bin, args) => {
  fakeRunArgs = { bin, args };
  const out = args[args.length - 1];
  fs.writeFileSync(out, Buffer.concat([tinyWav(), Buffer.alloc(2400)]));
  return { status: 0, stderr: '' };
};
const padOk = padAudioWithSilence(padSrc, 1000, { runImpl: fakeRunOk });
check('voicePad 纯函数：默认 1000ms → 生成新文件且 padded=true', allTrue(padOk.ok === true, padOk.padded === true, fs.existsSync(padOk.path)), JSON.stringify({ ok: padOk.ok, padded: padOk.padded }));
check('voicePad 纯函数：ffmpeg 参数含 adelay=1000 与 apad=pad_dur=1', allTrue(fakeRunArgs.args.some((a) => String(a) === 'adelay=1000,apad=pad_dur=1'), fakeRunArgs.args.some((a) => String(a) === 'pcm_s16le')), fakeRunArgs.args.filter((a) => String(a).includes('adelay')).join(','));
check('voicePad 纯函数：输出无水印后缀 .voicepad-*.wav', allTrue(padOk.path.includes('.voicepad-'), padOk.path.endsWith('.wav')), path.basename(padOk.path));
fs.unlinkSync(padOk.path);

const padOff = padAudioWithSilence(padSrc, 0, { runImpl: fakeRunOk });
check('voicePad 纯函数：pad=0 → 返回原路径、不调 ffmpeg', allTrue(padOff.ok === true, padOff.padded === false, padOff.path === padSrc), padOff.path);

let calledFail = false;
const padFail = padAudioWithSilence(padSrc, 1000, { runImpl: () => { calledFail = true; return { status: 1, stderr: 'boom' }; } });
check('voicePad 纯函数：ffmpeg 失败 → ok=false、code=FFMPEG_FAILED', allTrue(calledFail === true, padFail.ok === false, padFail.code === 'FFMPEG_FAILED'), padFail.code);

// 端到端（注入 ffmpeg mock）：默认 1000 → 发的是 padded 临时文件，发完被清理。
writeConfig(baseConfig({ voiceReplyEnabled: true, voiceReplyKeepText: false }));
const callsPad = [];
// 通过真实 PATH 上的 ffmpeg 跑端到端：makeFetchImpl 记下的 file 即发送侧最终选中的音频路径。
const rtPad = createQqBridgeRuntime({ log: () => {}, fetchImpl: makeFetchImpl(callsPad) });
const e2eOut = await rtPad.sendReply('private', '10001', '首尾留白端到端测试。');
const e2eRecord = callsOf(callsPad, 'record')[0];
check('voicePad 端到端：默认配置下语音仍成功发出', allTrue(e2eOut === true, callsOf(callsPad, 'record').length === 1), `sent=${e2eOut} record=${callsOf(callsPad, 'record').length}`);
check('voicePad 端到端：发出的是 .voicepad- 临时文件（已加静音）', allTrue(typeof e2eRecord.file === 'string', e2eRecord.file.includes('.voicepad-'), fs.existsSync(e2eRecord.file) === false), path.basename(e2eRecord.file));
const e2eDir = path.dirname(e2eRecord.file);
check('voicePad 端到端：临时文件发完即清理（目录无残留 .voicepad-）', fs.readdirSync(e2eDir).filter((f) => f.includes('.voicepad-')).length === 0, 'no-residue');

// 配置 0 → 直接发 TTS 原文件（无 .voicepad- 后缀）。
writeConfig(baseConfig({ voiceReplyEnabled: true, voiceReplyKeepText: false, voicePadMs: 0 }));
const callsNoPad = [];
const rtNoPad = createQqBridgeRuntime({ log: () => {}, fetchImpl: makeFetchImpl(callsNoPad) });
await rtNoPad.sendReply('private', '10001', '不加静音这句。');
const noPadFile = callsOf(callsNoPad, 'record')[0].file;
check('voicePad 端到端：配置 0 → 发原 wav（无 .voicepad- 后缀）', allTrue(typeof noPadFile === 'string', noPadFile.includes('.voicepad-') === false), path.basename(noPadFile));

// padding 失败 → 用原音频发送、不崩、有日志（注入假的 ffmpeg 路径让 spawnSync 失败）。
writeConfig(baseConfig({ voiceReplyEnabled: true, voiceReplyKeepText: false, voicePadMs: 1000 }));
const callsPadFail = [];
const logsPadFail = [];
const rtPadFail = createQqBridgeRuntime({ log: (s) => logsPadFail.push(String(s)), fetchImpl: makeFetchImpl(callsPadFail), ffmpegBinImpl: 'definitely-not-a-real-ffmpeg-binary-12345' });
let padFailThrew = false;
let padFailOut = null;
try {
  padFailOut = await rtPadFail.sendReply('private', '10001', '加静音失败也要发。');
} catch {
  padFailThrew = true;
}
check('voicePad 降级：padding 失败不抛错', padFailThrew === false, padFailThrew ? 'threw' : 'ok');
check('voicePad 降级：仍发出语音一条', allTrue(padFailOut === true, callsOf(callsPadFail, 'record').length === 1), `record=${callsOf(callsPadFail, 'record').length}`);
check('voicePad 降级：发的是原 wav（无 .voicepad- 后缀）', callsOf(callsPadFail, 'record')[0].file.includes('.voicepad-') === false, path.basename(callsOf(callsPadFail, 'record')[0].file));
check('voicePad 降级：记了失败日志（失败可见）', logsPadFail.some((s) => s.includes('加静音失败')), logsPadFail.filter((s) => s.includes('留白')).slice(0, 2).join(' | '));

// status 暴露 voicePadMs（排障可见）。
check('voicePad：voiceStatus 回显 voicePadMs', rtPad.voiceStatus().voicePadMs === 1000, JSON.stringify(rtPad.voiceStatus()));

/* ── 10. 防重复语音（2026-12-06 修「两条一样的语音」）───────────────────────
 *   ① voiceSimilarity 单元：相同=1、几乎无交集≈0、相似改写 > 0.7（供 tick 内容闸用）；
 *   ② 切段回归：分段层不做相似度去重（切完不丢字契约不变）；
 *   ③ 发送层防重发闸：同一 text 连调两次 sendReply → 只发一条语音、第二次不调 TTS、有跳过日志；
 *   ④ 回归：不同 text 正常再发，不受闸影响。
 */

check('防重复：VOICE_DUPE_SIMILARITY = 0.7', VOICE_DUPE_SIMILARITY === 0.7, String(VOICE_DUPE_SIMILARITY));
check('防重复：VOICE_DUPE_WINDOW_MS = 60000（窗口内同段文本只发一次）', VOICE_DUPE_WINDOW_MS === 60000, String(VOICE_DUPE_WINDOW_MS));
check('相似度：完全相同 → 1', voiceSimilarity('看完了，那个视频讲的就是备份。', '看完了，那个视频讲的就是备份。') === 1, '1');
check('相似度：几乎无交集 → 接近 0', voiceSimilarity('今天天气真的很好。', '账单已经付清了呀。') < 0.2, String(voiceSimilarity('今天天气真的很好。', '账单已经付清了呀。')));
check('相似度：相似改写（换两三个字）> 0.7', voiceSimilarity('看完了，视频演示的是备份流程，讲得挺清楚。', '看完了，视频演示的是备份流程，讲得挺明白。') > 0.7, String(voiceSimilarity('看完了，视频演示的是备份流程，讲得挺清楚。', '看完了，视频演示的是备份流程，讲得挺明白。')));

// 切段层不做相似度去重：重复句是同一段话的连续片段，集合相似度会误杀尾巴、丢字。
// 「两条一样的语音」的真因在补发层（同 tick 双 pending 各发一次），由发送层闸口修。
const segA = '甲乙丙丁戊己庚辛壬癸，子丑寅卯辰巳午未申酉，一二三四五六七八九十。';
const segNear = '甲乙丙丁戊己庚辛壬癸，子丑寅卯辰巳午未申酉，一二三四五六七八九百。';
check('切段回归：复读文本照常切段（不丢字）', splitVoiceChunks(segA + segA, 40).length === 2, JSON.stringify(splitVoiceChunks(segA + segA, 40)));
check('切段回归：复读文本切完拼接还原', splitVoiceChunks(segA + segA, 40).join('') === segA + segA, JSON.stringify(splitVoiceChunks(segA + segA, 40)));
check('切段回归：相似文本照常切段（不误杀尾巴）', splitVoiceChunks(segA + segNear, 40).length === 2, JSON.stringify(splitVoiceChunks(segA + segNear, 40)));
const segDiff = '今天天气真的很好呀，我们出门去公园散步晒太阳，顺便买了杯咖啡。';
const diffParts = splitVoiceChunks(segA + segDiff, 40);
check('切段回归：内容不同 → 两段都保留', diffParts.length === 2, JSON.stringify(diffParts));
check('切段回归：去重不丢不同内容（拼接还原）', diffParts.join('') === segA + segDiff, diffParts.join('｜'));
check('切段回归：短回复（<=上限）不走去重（单段原样）', splitVoiceChunks('搬完了。一起验吧。辛苦啦。', 80).join('') === '搬完了。一起验吧。辛苦啦。', 'no-touch');

// 发送层防重发闸：同一 text 连调两次 sendReply → 只有第一条真发语音。
writeConfig(baseConfig({ voiceReplyEnabled: true, voiceReplyKeepText: false }));
const callsDupe = [];
const logsDupe = [];
const rtDupe = createQqBridgeRuntime({ log: (s) => logsDupe.push(String(s)), fetchImpl: makeFetchImpl(callsDupe) });
const dupeText = '看完了，那个视频演示的就是备份流程，讲得挺清楚的。';
const dupeFirst = await rtDupe.sendReply('private', '10001', dupeText);
const dupeRecordAfterFirst = callsOf(callsDupe, 'record').length;
const dupeSecond = await rtDupe.sendReply('private', '10001', dupeText);
check('防重发：第一次发送成功', dupeFirst === true, String(dupeFirst));
check('防重发：第一次发出 1 条语音', dupeRecordAfterFirst === 1, `record=${dupeRecordAfterFirst}`);
check('防重发：第二次调用返回 true（视为已送达，不报错）', dupeSecond === true, String(dupeSecond));
check('防重发：同一 text 两次 sendReply 只发一条语音', callsOf(callsDupe, 'record').length === 1, `record=${callsOf(callsDupe, 'record').length}`);
check('防重发：第二次不调 TTS（不白花钱）', callsOf(callsDupe, 'tts').length === 1, `tts=${callsOf(callsDupe, 'tts').length}`);
check('防重发：第二次不发文字', callsOf(callsDupe, 'text').length === 0, `text=${callsOf(callsDupe, 'text').length}`);
check('防重发：跳过时日志可见（含 跳过不重发）', logsDupe.some((s) => s.includes('跳过不重发')) === true, logsDupe.filter((s) => s.includes('跳过')).join('｜').slice(0, 120));
check('防重发：每次语音发送都有留痕日志（第 i/j 段 + 长度）', logsDupe.some((s) => s.includes('语音已发')) === true, logsDupe.filter((s) => s.includes('语音已发')).join('｜').slice(0, 120));
const dupeThird = await rtDupe.sendReply('private', '10001', '这句是新的内容，跟上一句完全不一样，正常发。');
check('防重发回归：不同 text 正常再发一条语音', allTrue(dupeThird === true, callsOf(callsDupe, 'record').length === 2), `record=${callsOf(callsDupe, 'record').length}`);
check('防重发回归：新内容也调了一次 TTS', callsOf(callsDupe, 'tts').length === 2, `tts=${callsOf(callsDupe, 'tts').length}`);
rtDupe.stop();

/* ── 收尾 ─────────────────────────────────────────────────────────────────── */

for (const rt of [rtA, rtB, rtB2, rtB3, rtC, rtD, rtE, rtF, rtG, rtH, rtI, rtJ, rtPad, rtNoPad, rtPadFail]) {
  rt.stop();
}
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 临时目录清不掉不影响结论 */ }

const total = RESULTS.length;
const passed = total - failures;
process.stdout.write(`\nvoice-reply smoke: ${passed}/${total} pass, ${failures} fail\n`);
process.exit(failures === 0 ? 0 : 1);

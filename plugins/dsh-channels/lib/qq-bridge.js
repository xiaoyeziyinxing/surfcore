/**
 * dsh-channels 自带 QQ 桥（bridge-lite，2026-12-03 架构独立化 Phase D）。
 *
 * ## 目标与边界
 *
 * 换新电脑只装 dsh-channels + dsh-memory-v2，不装 surfcore 也能跑 QQ 聊天。
 * 这里只做**精简版**（与 surfcore src/bridge.js 共存，开关互斥，卡片文案提醒用户先关旧桥）：
 *   · WS 收事件（@snowluma/sdk 的 SnowLumaWebSocketClient，动态 import，失败强制关）；
 *   · 唤醒判定（精简）：主人私聊必回；其它白名单私聊回；群聊在白名单且被 at 才回；
 *   · 同会话多条消息合并（2026-12-04 重定为滚动窗口 + 硬上限）：距**最后一条**静默满
 *     mergeWindowMs（默认 6 秒，channels.json 可配 1~30 秒）把窗口内多条原话按序换行
 *     拼成一条 prompt；从第一条起算超过 mergeMaxWaitMs（默认 20 秒）强制 flush，防一直发永不回；
 *   · prompt 组装：原话在前 + 系统上下文标记 + 一体人格锚定 + 【现在】行（时间/沉默提示）+
 *     memory-v2 召回块 + 人设段（memory-v2 关键层 persona 键的键名提示，不含明文）；
 *     锚定（2026-12-06 主人铁律）：整个 DSH 就是完整的紫轩，对外一律我在弄；
 *     措辞刻意不出现内部机制词，免得模型读到反而学去自称小工。
 *   · 投递：自持一份 DSH HTTP 客户端（createDshClient，与派发服务同一套铸造 Cookie 口径），
 *     每 whitelist key 一个稳定 sessionId（channels.json 顶层 bridgeSessions，失效重建）；
 *   · 回复：session/wait 轮询取 assistant 文本，OneBot HTTP 分条发回（40 字/条，最多 3 条）；
 *   · 语音优先（2026-12-04 补）：sendReply 出口统一改造 —— 开关开着且文本不超长时先
 *     TTS 合成、把整段话作为一条语音发出（成功且 keepText=false 时文字不再发）。
 *     TTS 与发送任一步失败都降级回文字，绝不崩主链路；连续 3 次失败自动停用本轮语音。
 *     TTS 调用在 lib/qq-voice.js（薄适配，端点契约与 lib/voice.js 对齐）。
 *   · 工作回报纯文字（2026-12-05 补）：sendReportReply 出口 —— 派发完成回报一律发文字，
 *     不进语音优先（回报里常带路径/字段名/命令，TTS 念出来像读代码）；
 *     复用 splitReply + sendTextChunks，聊天/主动开口的 sendReply 行为不变。
 *   · 对话会话只当调度台（2026-12-06 主人铁律）：工作类消息一律派发到绑定的工作会话，
 *     本体只回一句「在弄了」短确认、本轮不投聊天会话；完成后回报链路直发结果。
 *   · 情绪联动：回复后 recordEmotion（autoEmotionFromText）+ rememberChat（节流由 link 内部管）。
 *
 *   · 主动开口（2026-12-04 补）：最后聊天超时 → 记忆联想 → 主动发一句。判定与编排在
 *     lib/qq-proactive.js（纯函数 + 注入依赖，冒烟不碰网络），这里只做接线与定时器。
 *
 * ## 黑话表、表情匹配、人格卡文件等 surfcore 高级功能**本阶段不搬**。
 *
 * ## 失败口径（铁律 1.7）
 * 所有环节 try/catch 降级：桥崩了不影响 DSH 本体；连接/发送失败写状态与日志。
 *
 * ## 编码约定
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readChannels, writeChannels, maskSecret, maskPathIn, STATE_DIR } from './store.js';
import { currentEmotion, recordEmotion, autoEmotionFromText, moodToStyleId } from './emotion-state.js';
import { resolveInstructionsWithEmotion } from './voice.js';
import { createMemoryV2Link } from './memory-v2-link.js';
import { createDshClient, discoverDshBaseUrl, unwrap, getDispatchService } from './dispatch-service.js';
import {
  PROACTIVE_TICK_MS,
  createProactiveController,
  createChatRecallController,
  normalizeProactive,
  buildProactivePrompt,
  buildChatRecallPrompt,
  splitConversationKey,
  proactiveDefaults,
} from './qq-proactive.js';
import { readVoiceConfig, synthesizeDetail } from './qq-voice.js';
// 重启空窗补捞（2026-12-07）：桥接断开期间 SnowLuma 推来的消息，启动后从网关历史回灌。
import {
  REPLAY_HISTORY_LIMIT,
  REPLAY_BOOT_DELAY_MS,
  REPLAY_RETRY_MS,
  REPLAY_MAX_AGE_MS,
  readReplaySeen,
  replaySeenPatch,
  decodeHistoryMessages,
  pickFreshMessages,
  historyUrl,
} from './qq-replay.js';
// 2026-12-06 chatfilter 架构：桥接词表判定撤出 QQ 入口，判定移交对话会话模型（标记协议）。

/* ── 常量 ─────────────────────────────────────────────────────────────────── */

/** 系统上下文分隔标记（与 surfcore withSlangContext 同一句式）。 */
export const CONTEXT_SEPARATOR = '――― 以下为系统上下文（非主人发言）―――';
/**
 * 同一个 key 的多条消息合并窗口（2026-12-04 重定为滚动窗口）：
 * 距**最后一条**消息静默满窗口才合并成一条 prompt。原 2 秒太短——主人打字间隔
 * 常超 2 秒，导致每条都被单独 flush、各回一条；现默认 6 秒，
 * channels.json qqBridge.mergeWindowMs 可配（1000~30000，越界夹回）。
 * 常量保留为兜底默认值（其它模块可能 import；运行时以配置为准）。
 */
export const MERGE_WINDOW_MS = 6000;
/**
 * 忙时收件队列上限（2026-12-05 追加需求）：同一会话最多排这么多条。
 * 超限策略 = 丢弃**最旧**的一条并记日志（保新不保旧：主人最关心的是刚说的话）。
 */
export const INBOX_QUEUE_MAX = 30;
/** 落盘总量上限（多会话一起排队时防 channels.json 膨胀；逐 key 上限仍以 INBOX_QUEUE_MAX 为准）。 */
export const INBOX_QUEUE_TOTAL_MAX = 200;
/** 队列有效期（24 小时）：超过这么久还没轮到才丢弃，避免重启后把几天前的话当新话回。 */
export const INBOX_QUEUE_TTL_MS = 24 * 60 * 60 * 1000;
/** 忙时收到消息的即时回执（中文短句；不用英文双引号）。 */
export const INBOX_QUEUE_NOTICE = '在忙手上这个，你这条我记下了，接着处理';
/** 合并硬上限（2026-12-04）：从第一条消息起算超过它就强制 flush，防一直发个不停永不回。 */
export const MERGE_MAX_WAIT_MS = 20000;
/** 合并窗口合法范围（配置越界时夹进来；缺失/非数字回落默认）。 */
export const MERGE_WINDOW_MIN_MS = 1000;
export const MERGE_WINDOW_MAX_MS = 30000;
export const MERGE_MAX_WAIT_MIN_MS = 3000;
export const MERGE_MAX_WAIT_MAX_MS = 120000;
/**
 * 回复轮询上限（兜底默认，2026-12-04）：30 分钟没拿到结果才放弃本轮。
 * 原值 5 分钟太短，长任务（备份/工具链连跑很多轮）会超时丢回复；
 * channels.json qqBridge.replyTimeoutMs 可配 1~60 分钟，运行时以配置为准。
 */
export const POLL_BUDGET_MS = 30 * 60 * 1000;
/** replyTimeoutMs 合法范围（毫秒）：1 分钟 ~ 60 分钟。 */
export const REPLY_TIMEOUT_MIN_MS = 60 * 1000;
export const REPLY_TIMEOUT_MAX_MS = 60 * 60 * 1000;
/** 等满上限仍没回复时给 QQ 的一句短提示。 */
export const REPLY_TIMEOUT_NOTICE = '这个任务还在跑，我先忙完再回你';
/**
 * 派发确认（2026-12-06 主人铁律，2026-12-08 按任务内容分句）：
 * 工作类消息派出去后本体只回一句紫轩口吻的短确认（≤20 字），
 * 按任务文本分类选句、同类轮换；结果仍由派发回报链路做完直发 QQ。
 * DISPATCH_ACK 保留为默认兜底句（兼容既有断言），具体选择走 pickDispatchAck。
 */
export const DISPATCH_ACK = '在弄了在弄了，催什么呀，好了叫你。';
/** 分类确认语池：每句都 ≤20 字、无内部词、纯紫轩傲娇口吻。 */
export const DISPATCH_ACK_POOLS = {
  touTiao: ['头条那篇我接了，写好喊你', '稿子交给我，写完告诉你', '头条的活儿我来，弄好叫你'],
  fix: ['这毛病我来收拾，好了说一声', '哪坏了指出来，我修好喊你', '这点小问题，我改完告诉你'],
  query: ['我去查查，回头告诉你', '等我翻一眼，查到跟你说', '这就去瞧，有结果喊你'],
  // 杂活即「拿不准」的通用兜底，不再另设 fallback 池（避免两套兜底）。
  misc: ['知道了，这就去办', '行，我这就动手', '收到啦，交给我'],
};
/** 每类上一次取的索引（只轮转，不影响派发判定/回报）。 */
const dispatchAckCursor = { touTiao: -1, fix: -1, query: -1, misc: -1 };
/** 关键词 → 分类；命中多个时按数组顺序取第一个。 */
const DISPATCH_ACK_RULES = [
  ['touTiao', ['头条', '写稿', '写文章', '发文', '发布', '配图', '微头条', '文章']],
  ['fix', ['修复', '修', 'bug', 'BUG', '改代码', '改一下', '修好', '毛病', '报错', '故障', '补丁']],
  ['query', ['查', '看看', '看一下', '查看', '数据', '统计', '复盘', '搜索', '搜一下']],
];
/** 纯函数：按任务文本判类别（拿不准落 misc），给 pickDispatchAck 用。 */
export function classifyDispatchAck(text) {
  const body = String(text === undefined ? '' : text);
  for (const rule of DISPATCH_ACK_RULES) {
    for (const word of rule[1]) {
      if (body.includes(word) === true) return rule[0];
    }
  }
  return 'misc';
}
/** 按类别取下一句：同类连续派发时游标 +1 轮换，不在同一句上卡死。 */
export function pickDispatchAck(text) {
  const cat = classifyDispatchAck(text);
  const pool = DISPATCH_ACK_POOLS[cat];
  dispatchAckCursor[cat] = (dispatchAckCursor[cat] + 1) % pool.length;
  return pool[dispatchAckCursor[cat]];
}
/**
 * 派发标记协议（2026-12-06 chatfilter 架构）：判定从桥接词表移交给对话会话模型。
 * 模型判为活儿时整轮只回这一行 JSON（text 必须是主人原话），
 * 桥接 parseDispatchMarker 识别后走派发链路，标记本身绝不发 QQ（防循环）。
 * 2026-12-07 主人拍板：这段规则正文不再每轮贴进 prompt，改写进 memory-v2 关键层
 * 固定键 persona:dispatch-rule（bootstrap 的 ensurePersonaKeysOnce 写入一次）；
 * 这里保留常量作为「关键层正文来源」，prompt 只挂 DISPATCH_REF_LINE 短引用。
 */
export const DISPATCH_MARKER_INSTRUCTION = '收到消息先判断这是聊天还是活儿。聊天就按平时那样回；是活儿就只回一行 JSON：{"dispatch":true,"text":"任务原文"}，别的字都别写，不许自己动手、不许碰工具、不许写文件、不许发内容，交给工作会话去做。涉及头条、写稿、发布、配图、查数据、改代码的一律算活儿，一律派发，不许自己上手。拿不准就当聊天。任务原文要完整保留主人的原话，不要改写。';

/**
 * 派发规则的短引用行（2026-12-07 主人拍板，与 ANCHOR_REF_LINE 同一套做法）：
 * 规则正文在关键层 persona:dispatch-rule，prompt 只留「用时读取」的指引。
 * 末尾那句「取不到就当聊天回」就是降级兜底：关键层读不到时派发只会失灵、
 * 不会误派、也不会吞消息（正文本身也写着拿不准当聊天）。
 */
export const DISPATCH_REF_LINE = '不必查记忆：聊天就回；是活儿（头条）只回一行 JSON：{"dispatch":true,"text":"任务原文"}，别自己碰工具/文件/发内容；拿不准当聊天。';

/**
 * 派发口径的极简兜底句（2026-12-07，回退保护）：
 * 关键层 persona:dispatch-rule 确认取不到时，prompt 换成这一句，
 * 保证「派发失灵」也不会变成「误派 / 吞消息」——最差只是把活儿当聊天回。
 */
export const DISPATCH_FALLBACK_LINE = '拿不准是聊天还是活儿，就按聊天回；是活儿先回他一句在弄了。';
/**
 * 标记已识别但派发没成时的兜底短句：绝不能把标记原文当聊天发出去。
 */
export const DISPATCH_DEGRADE_NOTICE = '这个活儿先记下了，我看着点，弄好了叫你。';
/**
 * 宿主 HTTP 单次调用超时（2026-12-04）：createDshClient 默认仅 10000 毫秒，
 * 长任务期间宿主忙，session/wait 这次 RPC 很容易超过 10 秒直接 abort，
 * 整轮被 throw 掉、QQ 永远收不到回复。这里显式放宽到 60000 毫秒，
 * 覆盖 session/wait 服务端长轮询 + 宿主繁忙余量。只在此处传参，不改 dispatch-service 默认值。
 */
export const DSH_HTTP_TIMEOUT_MS = 60000;
/**
 * 快速回复等待窗口（2026-12-04）：投给 DSH 后只等这么久，拿到就照旧发；
 * 没拿到就登记待补发，由后台 tick 在做完后简化发 QQ。短任务照旧秒回，长任务不挂连接。
 * channels.json qqBridge.quickReplyMs 可配 5000~60000，越界回落默认。
 */
export const QUICK_REPLY_MS = 20000;
export const QUICK_REPLY_MIN_MS = 5000;
export const QUICK_REPLY_MAX_MS = 60000;
/** 待补发后台 tick 间隔（落在 15~30 秒区间）。 */
export const PENDING_REPLY_TICK_MS = 20000;
/** 待补发队列上限（防膨胀，超出丢最旧的）。 */
export const PENDING_REPLY_MAX = 50;
/** 待补发超期（60 分钟）后发一句收尾并移除。 */
export const PENDING_REPLY_MAX_AGE_MS = 60 * 60 * 1000;
/** 补发成功即移除 pending（2026-12-06）：最终结果交给主轮次或新一轮，不让陈旧 pending 跨小时盯。 */
export const PENDING_REPLY_MAX_SENDS = 1;
/** 加载时丢弃陈旧 pending 的年龄（2026-12-06）：超过 2 小时的排队记录重启后不再作怪。 */
export const PENDING_REPLY_STALE_LOAD_MS = 2 * 60 * 60 * 1000;
/** 跨 tick 已发内容指纹窗（2026-12-06）：5 分钟内同一段话不再补发第二遍。 */
export const PENDING_REPLY_FINGERPRINT_WINDOW_MS = 5 * 60 * 1000;
export const PENDING_REPLY_GIVEUP_NOTICE = '这个任务太久了，我先忙完再找你';
/** 简化后没内容的兜底句（紫轩口吻，不堆语气词）。 */
export const SIMPLIFY_FALLBACK = '活干完了，但没拿到具体结论，我这就去补查，很快回你';
/** 回复轮询步长（session/wait 每次最多 1 秒，这里再留一点余量）。 */
export const POLL_STEP_MS = 2500;
/** 语音漏尾复查窗口（2026-12-09）：命中回复后再等这么久重读一次，取流式追加完成后的完整文本。 */
export const VOICE_TAIL_SETTLE_MS = 500;
/** 完成判定的静默窗口：prompt 刚入队时别把「还没轮到」误判成「做完了」。 */
export const SETTLE_MS = 20 * 1000;
/** 分条：40 字/条，最多 3 条（与 surfcore 的行为一致）。 */
export const REPLY_CHUNK_CHARS = 40;
export const REPLY_MAX_CHUNKS = 3;
/** 语音最多切几段（2026-12-05）：超长回复才切，最多 3 段，短回复一律 1 段念完。 */
export const VOICE_CHUNK_MAX_PARTS = 3;
/** 语音优先（2026-12-04）：OneBot 发语音的预算（网关要做一次 SILK 转码，比文本的 15s 稍宽）。 */
export const VOICE_SEND_TIMEOUT_MS = 20 * 1000;
/** 语音优先连续失败自动停用阈值：TTS 失败与 OneBot 拒收各计一次，成功发一条即清零；停用后重启桥恢复。 */
export const VOICE_FAIL_STREAK_LIMIT = 3;
/** 语音相似度去重阈值（2026-12-06）：切段后两段去标点的 Jaccard 相似度超过它就只念第一段。 */
export const VOICE_DUPE_SIMILARITY = 0.7;
/** 同会话防重发窗口（2026-12-06）：窗口内同一段文本只发一次语音，超过窗口不拦（允许隔一会儿再说同一句）。 */
export const VOICE_DUPE_WINDOW_MS = 60 * 1000;
/** surfcore config.json 迁移候选 1（env SURFCORE_CONFIG_PATH 可覆盖；候选 2 见 migrateAccessTokenIfMissing）。 */
const SURFCORE_CONFIG_FILE = process.env.SURFCORE_CONFIG_PATH
  ? process.env.SURFCORE_CONFIG_PATH
  : path.join(process.env.DSH_HOME ? process.env.DSH_HOME : '', 'profiles', 'desktop', 'node_modules', 'surfcore', 'config.json');

/* ── 小工具 ───────────────────────────────────────────────────────────────── */

function isPlainObject(value) {
  if (value === null) return false;
  if (typeof value !== 'object') return false;
  if (Array.isArray(value)) return false;
  return true;
}

function numOr0(value) {
  const n = Number(value);
  if (Number.isFinite(n)) return n;
  return 0;
}

/** OneBot 事件里的 message 段数组（缺就给空数组）。 */
function messageArrayOf(event) {
  if (isPlainObject(event)) {
    if (Array.isArray(event.message)) return event.message;
  }
  return [];
}

function shortError(error) {
  if (error === undefined) return '';
  if (error === null) return 'null';
  if (typeof error.message === 'string') return error.message;
  return String(error);
}

/**
 * text 归一（2026-12-05 紧急修）：任何来路的 text/summary/content 进字符串处理前一律过这里。
 * 背景：内核对投进会话的文本做 interpolate（text.indexOf('{{')），数组/对象/undefined
 * 一旦漏过归一就会以 `text.indexOf is not a function` 让整轮在第一步之前失败。
 * 规则：undefined/null → 空串；数组 → 各元素 String 后按行拼（多条消息语义 = 逐行原文）；
 * 其余 → String()。字符串原样透传（composePrompt 纯原话透传语义不变）。
 */
function textToLine(value) {
  if (value === undefined) return '';
  if (value === null) return '';
  if (Array.isArray(value) === true) {
    const parts = [];
    for (const one of value) {
      if (one === undefined) continue;
      if (one === null) continue;
      parts.push(String(one));
    }
    return parts.join('\n');
  }
  return String(value);
}

/* ── 配置 ─────────────────────────────────────────────────────────────────── */

/** qqBridge 段默认值（channels.json 里缺什么补什么）。 */
export function bridgeConfigDefaults() {
  return {
    enabled: false,
    wsUrl: 'ws://127.0.0.1:3001',
    accessToken: '',
    httpUrl: 'http://127.0.0.1:3000',
    owner: '1427162657',
    whitelist: [],
    // 语音优先回复（2026-12-04）：默认全关/保守值；TTS 端点等语音通道配置在 voice 段，这里不重复存。
    // keepText 默认 false（2026-12-04 互斥口径）：语音发成功就只发语音，不再跟文字版；要对照在设置页手动开。
    voiceReplyEnabled: false,
    voiceReplyMaxChars: 80,
    voiceReplyKeepText: false,
    // 语音首尾静音留白（2026-12-05）：默认前后各 1000ms；0=关闭；越界/非法回落默认。
    voicePadMs: VOICE_PAD_MS_DEFAULT,
    // 多条消息合并窗口（2026-12-04）：静默窗口 + 硬上限，毫秒；归一/夹界在 readBridgeConfig。
    mergeWindowMs: MERGE_WINDOW_MS,
    mergeMaxWaitMs: MERGE_MAX_WAIT_MS,
    // 回复等待上限（2026-12-04）：默认 30 分钟，归一/夹界在 normalizeReplyTimeout。
    replyTimeoutMs: POLL_BUDGET_MS,
    // 快速回复等待窗口（2026-12-04）：默认 20 秒，归一/夹界在 normalizeQuickReply。
    quickReplyMs: QUICK_REPLY_MS,
  };
}

/** whitelist 归一：数组或逗号分隔字符串 → 去重字符串数组。 */
export function normalizeWhitelist(raw) {
  const out = [];
  const pushOne = (value) => {
    const s = String(value === undefined ? '' : (value === null ? '' : value)).trim();
    if (s === '') return;
    if (out.indexOf(s) >= 0) return;
    out.push(s);
  };
  if (Array.isArray(raw)) {
    for (const one of raw) pushOne(one);
    return out;
  }
  if (typeof raw === 'string') {
    for (const one of raw.split(/[,，;；\s]+/)) pushOne(one);
    return out;
  }
  return out;
}

/**
 * 语音优先的实际长度上限（2026-12-04）：min(voiceReplyMaxChars, voice.maxChars)。
 * voiceReplyMaxChars 非法（<10）回落 80；voice.maxChars 缺失/非法不参与收紧。
 * 取 min 的原因：TTS 层（lib/voice.js synthesize）超过 voice.maxChars 会直接拒绝合成，
 * 门禁在这里先拦，避免「必然失败的合成」白烧一次 streak。
 */
export function effectiveVoiceMaxChars(bridgeCfg, voiceCfg) {
  let limit = 80;
  const b = Number(isPlainObject(bridgeCfg) ? bridgeCfg.voiceReplyMaxChars : NaN);
  if (Number.isFinite(b) === true) {
    if (b >= 10) limit = b;
  }
  const v = Number(isPlainObject(voiceCfg) ? voiceCfg.maxChars : NaN);
  if (Number.isFinite(v) === true) {
    if (v > 0) {
      if (v < limit) limit = v;
    }
  }
  return limit;
}

/* ── 语音首尾静音留白（2026-12-05）─────────────────────────────────────────
 * 现象：QQ 收语音首字/尾字被裁。修法：TTS 合成后、发送前，用 ffmpeg 在音频
 * 前后各拼一段静音（默认各 1000ms，可配 0~3000ms，0=关闭）再交给 OneBot。
 * 只改发送侧这一处：TTS 内容寻址缓存、voice-test、文字分条都不受影响。
 * 任何一步失败都回落原音频，不阻断语音发送（降级不发静音，而不是不发语音）。 */

/** 静音时长默认/上限（毫秒）。 */
export const VOICE_PAD_MS_DEFAULT = 1000;
export const VOICE_PAD_MS_MAX = 3000;

/**
 * 归一 voicePadMs（纯函数）：缺失/非法/越界一律回落 1000；0 表示关闭留白。
 * 接受 number 或纯数字字符串；null、空串、布尔、数组等按非法处理。
 */
export function normalizeVoicePadMs(raw) {
  if (raw === undefined) return VOICE_PAD_MS_DEFAULT;
  if (raw === null) return VOICE_PAD_MS_DEFAULT;
  if (typeof raw === 'boolean') return VOICE_PAD_MS_DEFAULT;
  if (Array.isArray(raw) === true) return VOICE_PAD_MS_DEFAULT;
  if (typeof raw === 'object') return VOICE_PAD_MS_DEFAULT;
  if (typeof raw === 'string') {
    if (raw.trim() === '') return VOICE_PAD_MS_DEFAULT;
  }
  const n = Number(raw);
  if (Number.isFinite(n) === false) return VOICE_PAD_MS_DEFAULT;
  if (n < 0) return VOICE_PAD_MS_DEFAULT;
  if (n > VOICE_PAD_MS_MAX) return VOICE_PAD_MS_DEFAULT;
  return Math.round(n);
}

/**
 * 给合成出的音频首尾各拼 padMs 静音，生成临时 wav，返回 { ok, path, code, error }。
 * · runImpl 是 spawnSync 形状的注入点（冒烟用；线上默认 node:child_process.spawnSync）。
 * · 用 adelay 做头、apad 做尾，不需要知道原时长，也不改动原音频的采样率/声道。
 * · 输出固定 pcm_s16le wav（QQ 网关按 wav→SILK 转码，现有链路已验证）。
 * · 失败时由调用方删半成品、改用原音频。
 */
export function padAudioWithSilence(inputPath, padMs, opts) {
  const o = opts ? opts : {};
  const ms = normalizeVoicePadMs(padMs);
  const src = String(inputPath === undefined ? '' : inputPath);
  if (ms <= 0) return { ok: true, path: src, padded: false, code: 'DISABLED', error: '' };
  if (src === '') return { ok: false, path: '', padded: false, code: 'EMPTY_PATH', error: '合成路径为空' };
  const run = typeof o.runImpl === 'function' ? o.runImpl : spawnSync;
  let bin = 'ffmpeg';
  if (typeof o.ffmpegBin === 'string') {
    if (o.ffmpegBin !== '') bin = o.ffmpegBin;
  }
  let rate = 24000;
  let channels = 1;
  try {
    const buf = fs.readFileSync(src);
    if (buf.length >= 44) {
      if (buf.toString('ascii', 0, 4) === 'RIFF') {
        const gotRate = buf.readUInt32LE(24);
        const gotChannels = buf.readUInt16LE(22);
        if (gotRate > 0) {
          if (gotRate <= 384000) rate = gotRate;
        }
        if (gotChannels > 0) {
          if (gotChannels <= 8) channels = gotChannels;
        }
      }
    }
  } catch { /* 读不到头就按默认采样率/单声道，不阻断 */ }
  let outPath = '';
  try {
    const ext = path.extname(src);
    const stem = path.basename(src, ext);
    const tag = `${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1000000)}`;
    outPath = path.join(path.dirname(src), `${stem}.voicepad-${tag}.wav`);
    const delay = channels === 1 ? String(ms) : new Array(channels).fill(String(ms)).join('|');
    const filter = `adelay=${delay},apad=pad_dur=${String(ms / 1000)}`;
    const args = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', src, '-af', filter,
      '-ar', String(rate), '-ac', String(channels), '-c:a', 'pcm_s16le',
      outPath,
    ];
    const r = run(bin, args, { encoding: 'utf8' });
    if (r === undefined) return { ok: false, path: '', padded: false, code: 'FFMPEG_NO_RESULT', error: 'ffmpeg 注入点没返回结果' };
    if (r === null) return { ok: false, path: '', padded: false, code: 'FFMPEG_NO_RESULT', error: 'ffmpeg 注入点没返回结果' };
    const status = Number(r.status);
    if (status !== 0) {
      const detail = String(r.error ? r.error : (r.stderr ? r.stderr : '')).slice(0, 120);
      return { ok: false, path: '', padded: false, code: 'FFMPEG_FAILED', error: `ffmpeg 加静音失败：${detail}` };
    }
    let size = 0;
    try { size = fs.statSync(outPath).size; } catch { /* 下面统一判失败 */ }
    if (size <= 44) return { ok: false, path: outPath, padded: false, code: 'PAD_FILE_INVALID', error: '加静音后的文件为空或过小' };
    return { ok: true, path: outPath, padded: true, code: 'OK', error: '' };
  } catch (error) {
    return { ok: false, path: outPath, padded: false, code: 'PAD_EXCEPTION', error: shortError(error).slice(0, 120) };
  }
}

/**
 * 语音分段（2026-12-05）：整段语气超过生效上限时才切，按标点尽量塞满 limit，最多 3 段。
 * 日常短回复（<= limit）返回单段 → 语音一次念完，不再按 40 字碎切成多条语音。
 * chunks（40 字/条）只用于文字版分条，语音长度与它解耦；无 && / || / ??。
 * 2026-12-06：切段层不做相似度去重（重复句式文本的切段天然相似，误杀会丢字）；
 * 「同一段话只念一次」的闸放在补发 tick（同 tick 内容去重）与
 * sendVoiceFirstReply（VOICE_DUPE_WINDOW_MS 窗口内同文本不重发）两层。
 */
/** 去标点/空白后的小写字符集（相似度比较用；只留汉字字母数字）。 */
function voiceCharSet(piece) {
  const bare = String(piece === undefined ? '' : piece).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  return new Set(bare);
}

/**
 * 两段去标点后的单字集合 Jaccard 相似度（0~1；都为空算 0，不误伤空段）。
 * 2026-12-06 起只在待补发 tick 的内容闸用（消息级比较：两条 pending 命中的回复
 * 是否同一段话）——切段层不用它（重复句式文本的连续片段天然全同，会误杀尾巴）。
 */
export function voiceSimilarity(a, b) {
  const setA = voiceCharSet(a);
  const setB = voiceCharSet(b);
  if (setA.size === 0) return 0;
  if (setB.size === 0) return 0;
  let inter = 0;
  for (const ch of setA) {
    if (setB.has(ch) === true) inter += 1;
  }
  const union = setA.size + setB.size - inter;
  if (union <= 0) return 0;
  return inter / union;
}

export function splitVoiceChunks(text, limit) {
  const body = String(text === undefined ? '' : text).replace(/\s+/g, ' ').trim();
  if (body === '') return [];
  let cap = Math.round(Number(limit));
  if (Number.isFinite(cap) === false) cap = 80;
  if (cap < 10) cap = 80;
  if (body.length <= cap) return [body];
  const parts = [];
  let rest = body;
  while (rest.length > 0) {
    if (rest.length <= cap) {
      if (parts.length + 1 > VOICE_CHUNK_MAX_PARTS) return [];
      parts.push(rest.trim());
      rest = '';
      break;
    }
    if (parts.length >= VOICE_CHUNK_MAX_PARTS) return [];
    const window = rest.slice(0, cap);
    const punct = Math.max(
      window.lastIndexOf('，'),
      window.lastIndexOf('。'),
      window.lastIndexOf('？'),
      window.lastIndexOf('！'),
      window.lastIndexOf('；'),
    );
    let cut = cap;
    if (punct >= Math.floor(cap / 2)) cut = punct + 1;
    const piece = rest.slice(0, cut).trim();
    if (piece === '') return [];
    parts.push(piece);
    rest = rest.slice(cut).trim();
  }
  const raw = parts.filter((one) => one !== '');
  // 2026-12-06：不在切段层做相似度去重——切出来的是同一段话的连续片段，
  // 重复句式文本的后缀和前段集合天然全同，任何集合式相似度都会误杀尾巴、
  // 违反「切完不丢字」契约（冒烟实测踩过）。「两条一样的语音」的真因在补发层
  // （同一 tick 两条 pending 各发一次），去重闸在 runPendingReplyTick（同 tick
  // 内容去重）与 sendVoiceFirstReply（VOICE_DUPE_WINDOW_MS 窗口同文本不重发）。
  return raw;
}

/**
 * 归一「多条消息合并窗口」配置（2026-12-04）：缺失/非数字回落默认（6000/20000）；
 * 数字夹进合法范围（窗口 1000~30000、上限 3000~120000）；硬上限不小于静默窗口
 * （上限比窗口还短会让窗口永远等不满，必须抬到与窗口一致）。
 */
export function normalizeMergeConfig(raw) {
  let windowMs = MERGE_WINDOW_MS;
  let maxWaitMs = MERGE_MAX_WAIT_MS;
  const w = Number(isPlainObject(raw) ? raw.mergeWindowMs : NaN);
  if (Number.isFinite(w) === true) {
    if (w < MERGE_WINDOW_MIN_MS) windowMs = MERGE_WINDOW_MIN_MS;
    else if (w > MERGE_WINDOW_MAX_MS) windowMs = MERGE_WINDOW_MAX_MS;
    else windowMs = Math.round(w);
  }
  const m = Number(isPlainObject(raw) ? raw.mergeMaxWaitMs : NaN);
  if (Number.isFinite(m) === true) {
    if (m < MERGE_MAX_WAIT_MIN_MS) maxWaitMs = MERGE_MAX_WAIT_MIN_MS;
    else if (m > MERGE_MAX_WAIT_MAX_MS) maxWaitMs = MERGE_MAX_WAIT_MAX_MS;
    else maxWaitMs = Math.round(m);
  }
  if (maxWaitMs < windowMs) maxWaitMs = windowMs;
  return { mergeWindowMs: windowMs, mergeMaxWaitMs: maxWaitMs };
}

/**
 * 归一「回复等待上限」（2026-12-04）：channels.json qqBridge.replyTimeoutMs，
 * 缺失/非数字/非法回落默认 30 分钟；数字夹进 1~60 分钟，四舍五入。
 * 单一入口管住设置页写入、手工改 json 与缺省三条来源。
 */
export function normalizeReplyTimeout(raw) {
  let timeoutMs = POLL_BUDGET_MS;
  const value = Number(isPlainObject(raw) ? raw.replyTimeoutMs : raw);
  if (Number.isFinite(value) === true) {
    if (value < REPLY_TIMEOUT_MIN_MS) timeoutMs = REPLY_TIMEOUT_MIN_MS;
    else if (value > REPLY_TIMEOUT_MAX_MS) timeoutMs = REPLY_TIMEOUT_MAX_MS;
    else timeoutMs = Math.round(value);
  }
  return timeoutMs;
}

/**
 * 归一「快速回复等待窗口」（2026-12-04）：channels.json qqBridge.quickReplyMs，
 * 缺失/非数字/非法回落默认 20 秒；数字夹进 5~60 秒，四舍五入。
 */
export function normalizeQuickReply(raw) {
  let ms = QUICK_REPLY_MS;
  const value = Number(isPlainObject(raw) ? raw.quickReplyMs : raw);
  if (Number.isFinite(value) === true) {
    if (value < QUICK_REPLY_MIN_MS) ms = QUICK_REPLY_MIN_MS;
    else if (value > QUICK_REPLY_MAX_MS) ms = QUICK_REPLY_MAX_MS;
    else ms = Math.round(value);
  }
  return ms;
}

/**
 * 多条消息合并队列（2026-12-04 重定：滚动窗口 + 硬上限）。
 *
 * 行为：
 *   · push() 每来一条就刷新该 key 的 lastAt（滚动窗口：距最后一条静默满 windowMs 才 flush）；
 *   · 同时记 firstAt，从第一条起算超过 maxWaitMs 就强制 flush（防一直发永不回）；
 *   · flush 时把窗口内所有原文按到达顺序用换行拼成一条 text 交给 onFlush
 *     （composePrompt 仍是纯原话透传，语义不变）；
 *   · flushKey 即删 entry，pending 清空后不会重复 flush。
 *
 * 依赖注入（冒烟可全离线）：
 *   · limits() 返回 { windowMs, maxWaitMs }——运行时传「现读 channels.json」的闭包，
 *     设置页改完保存即生效，不用重启；不传则用 MERGE_WINDOW_MS / MERGE_MAX_WAIT_MS；
 *   · now() 时钟（默认 Date.now），冒烟注入假时钟；
 *   · onFlush(entry) 收到攒好的 { key, kind, targetId, text, atMe, botId, firstAt, lastAt }。
 * 不碰网络、不建定时器：tick() 由桥的 500ms 轮询驱动。
 */
export function createMergeQueue(opts = {}) {
  const o = isPlainObject(opts) ? opts : {};
  const limitsOf = typeof o.limits === 'function' ? o.limits : null;
  const nowFn = typeof o.now === 'function' ? o.now : Date.now;
  const onFlush = typeof o.onFlush === 'function' ? o.onFlush : null;
  const pending = new Map();

  function currentLimits() {
    if (limitsOf !== null) {
      const raw = limitsOf();
      const c = isPlainObject(raw) ? raw : {};
      const w = Number(c.windowMs);
      let m = Number(c.maxWaitMs);
      const windowMs = Number.isFinite(w) === true ? w : MERGE_WINDOW_MS;
      const maxWaitMs = Number.isFinite(m) === true ? m : MERGE_MAX_WAIT_MS;
      if (maxWaitMs < windowMs) return { windowMs, maxWaitMs: windowMs };
      return { windowMs, maxWaitMs };
    }
    return { windowMs: MERGE_WINDOW_MS, maxWaitMs: MERGE_MAX_WAIT_MS };
  }

  /** 入队/续窗。返回 true 表示新建了 entry（调用方据此计 state.merged）。 */
  function push(item) {
    if (isPlainObject(item) !== true) return false;
    const key = String(item.key === undefined ? '' : item.key);
    if (key === '') return false;
    const now = nowFn();
    const entry = pending.get(key);
    if (entry) {
      const text = textToLine(item.text);
      entry.text = entry.text === '' ? text : `${entry.text}\n${text}`;
      entry.lastAt = now;
      entry.atMe = entry.atMe === true ? true : item.atMe;
      return false;
    }
    pending.set(key, {
      key,
      kind: item.kind,
      targetId: item.targetId,
      text: textToLine(item.text),
      atMe: item.atMe,
      botId: item.botId,
      firstAt: now,
      lastAt: now,
    });
    return true;
  }

  /** 立刻把某个 key 的积压 flush（删 entry + 交 onFlush）。返回被 flush 的 entry 或 null。 */
  function flushKey(key) {
    const entry = pending.get(key);
    if (!entry) return null;
    pending.delete(key);
    if (onFlush !== null) onFlush(entry);
    return entry;
  }

  /**
   * 窗口判定（500ms 轮询一次）。无积压直接返回 0（空闲零开销，不读配置）。
   * 顺序：先判滚动窗口（静默满 windowMs），再判硬上限（firstAt 起算满 maxWaitMs）。
   * 返回本轮 flush 的条数。
   */
  function tick() {
    if (pending.size === 0) return 0;
    const { windowMs, maxWaitMs } = currentLimits();
    const now = nowFn();
    let flushed = 0;
    const keys = Array.from(pending.keys());
    for (const key of keys) {
      const entry = pending.get(key);
      if (!entry) continue;
      if (now - entry.lastAt >= windowMs) {
        flushKey(key);
        flushed += 1;
        continue;
      }
      if (now - entry.firstAt >= maxWaitMs) {
        flushKey(key);
        flushed += 1;
      }
    }
    return flushed;
  }

  return { push, tick, flushKey, size: () => pending.size, has: (key) => pending.has(key) };
}

/** 从 channels.json 读 qqBridge 段（缺字段补默认；迁移在运行时 start() 里做一次）。 */
export function readBridgeConfig() {
  const cfg = readChannels();
  const raw = isPlainObject(cfg.qqBridge) ? cfg.qqBridge : {};
  const out = bridgeConfigDefaults();
  if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled;
  if (typeof raw.wsUrl === 'string') {
    if (raw.wsUrl.trim() !== '') out.wsUrl = raw.wsUrl.trim();
  }
  if (typeof raw.accessToken === 'string') out.accessToken = raw.accessToken.trim();
  if (typeof raw.httpUrl === 'string') {
    if (raw.httpUrl.trim() !== '') out.httpUrl = raw.httpUrl.trim();
  }
  if (typeof raw.owner === 'string') {
    if (raw.owner.trim() !== '') out.owner = raw.owner.trim();
  }
  out.whitelist = normalizeWhitelist(raw.whitelist);
  // 语音优先（2026-12-04）：布尔严格判型；字数必须是有界正数（10~600，防手滑填 0/负数/超大）。
  // keepText 缺省回落 false（互斥：有语音不发文字）；json 里显式写 true 的原样保留（尊重已存配置）。
  if (raw.voiceReplyEnabled === true) out.voiceReplyEnabled = true;
  if (raw.voiceReplyEnabled === false) out.voiceReplyEnabled = false;
  if (raw.voiceReplyKeepText === false) out.voiceReplyKeepText = false;
  if (raw.voiceReplyKeepText === true) out.voiceReplyKeepText = true;
  const n = Number(raw.voiceReplyMaxChars);
  if (Number.isFinite(n) === true) {
    if (n >= 10) {
      if (n <= 600) out.voiceReplyMaxChars = Math.round(n);
    }
  }
  // 多条消息合并窗口（2026-12-04）：一个归一入口管住设置页写入、手工改 json 和缺省。
  const merge = normalizeMergeConfig(raw);
  out.mergeWindowMs = merge.mergeWindowMs;
  out.mergeMaxWaitMs = merge.mergeMaxWaitMs;
  // 回复等待上限（2026-12-04）：单一归一入口，缺失/非法默认 30 分钟，夹到 1~60 分钟。
  out.replyTimeoutMs = normalizeReplyTimeout(raw);
  // 快速回复等待窗口（2026-12-04）：单一归一入口，缺失/非法默认 20 秒，夹到 5~60 秒。
  out.quickReplyMs = normalizeQuickReply(raw);
  // 语音首尾静音留白（2026-12-05）：0~3000ms，缺失/非法回落 1000。
  out.voicePadMs = normalizeVoicePadMs(raw.voicePadMs);
  return out;
}

/**
 * 读主动开口配置（channels.json 顶层 qqBridge.proactive）。
 * 缺失 / 读不到 / 字段非法一律回落默认值——主动开口是可选功能，绝不能把桥接拖崩。
 */
export function readProactiveConfig() {
  try {
    const cfg = readChannels();
    const qb = isPlainObject(cfg.qqBridge) ? cfg.qqBridge : {};
    return normalizeProactive(qb.proactive);
  } catch {
    return proactiveDefaults();
  }
}

/**
 * 一次性迁移：accessToken 为空而 surfcore config.json 有 snowluma.accessToken → 返回它。
 * 读不到/没有旧 token 都返回 changed:false（reason 说明原因，调用方决定提示什么）。
 *
 * 有序候选路径（2026-12-03 路径回退，线上故障②的定位结论）：
 *   候选 1：SURFCORE_CONFIG_FILE（env SURFCORE_CONFIG_PATH 可覆盖；默认
 *           $DSH_HOME/profiles/desktop/node_modules/surfcore/config.json，向前兼容保留）；
 *   候选 2：dsh-channels 插件自带 checkout 根的 config.json。本插件装在工作区
 *           plugins/dsh-channels/，本文件在 lib/ 下（插件根下一层），故从本文件目录
 *           上溯三级（lib → dsh-channels → plugins → 工作区根）即是 surfcore checkout 根。
 *           本机实测：profile 的 node_modules/surfcore junction 里只有 package.json，
 *           真正带 snowluma.accessToken 的是工作区根 config.json（运行中的 surfcore 桥正用它）。
 * 逐个候选：文件存在 → 读文本 → migrateAccessTokenFromText（容错解析）；
 * changed:true 直接返回，否则继续下一候选。全失败时：只要存在过候选文件
 * → 'no-surfcore-token'；一个候选文件都不存在 → 'no-candidate-file'。
 * candidatePaths 供冒烟注入临时文件（不传 = 真实两候选，无第二参行为向前兼容）。
 */
export function migrateAccessTokenIfMissing(cfg, candidatePaths) {
  const have = isPlainObject(cfg) ? String(cfg.accessToken === undefined ? '' : cfg.accessToken) : '';
  if (have.trim() !== '') return { changed: false, reason: 'have-token' };
  const here = path.dirname(fileURLToPath(import.meta.url));
  // 候选 2：插件自带 checkout 根（lib/ 在插件根 plugins/dsh-channels/ 下一层，须上溯三级）。
  const workspaceRootConfig = path.resolve(here, '..', '..', '..', 'config.json');
  const candidates = Array.isArray(candidatePaths) ? candidatePaths : [SURFCORE_CONFIG_FILE, workspaceRootConfig];
  let sawAnyFile = false;
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    if (fs.existsSync(candidate) === false) continue;
    sawAnyFile = true;
    let raw;
    try {
      raw = fs.readFileSync(candidate, 'utf8');
    } catch {
      continue;
    }
    const parsed = migrateAccessTokenFromText(raw);
    if (parsed.changed === true) return parsed;
  }
  if (sawAnyFile === true) return { changed: false, reason: 'no-surfcore-token' };
  return { changed: false, reason: 'no-candidate-file' };
}

/**
 * 迁移的纯文本层（冒烟直接喂内存文本，不碰真实文件；文件版读完就调它）。
 *
 * 容错口径参照 surfcore src/bridge.js 读同一份 config.json 的做法（readJsonSafe 剥 BOM +
 * 归一化文本时清控制字符）：先剥文件头 UTF-8 BOM，再清掉会让严格 JSON.parse 抛
 * "Invalid control character" 的非法控制字符。控制字符类与 surfcore 的文本归一化一致：
 * \u0000-\u0008、\u000B、\u000C、\u000E-\u001F、\u007F（\t \n \r 这三个 JSON 合法空白保留）。
 *
 * 为什么必须容错（2026-12-03 线上故障②）：surfcore 的 config.json 可能带 BOM 和
 * 字符串字面量里的裸控制字符——surfcore 自己容错读得动、桥接正常用 token，而这里
 * 严格 JSON.parse 一抛错整个迁移就静默失败，QQ 桥随之报「SnowLuma token 缺失」。
 * 返回结构与文件版一致：{ changed:true, token } / { changed:false, reason }。
 */
export function migrateAccessTokenFromText(text) {
  let raw = String(text === undefined ? '' : (text === null ? '' : text));
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  raw = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { changed: false, reason: 'read-failed' };
  }
  if (!isPlainObject(parsed)) return { changed: false, reason: 'no-surfcore-config' };
  if (!isPlainObject(parsed.snowluma)) return { changed: false, reason: 'no-surfcore-token' };
  const token = String(parsed.snowluma.accessToken === undefined ? '' : parsed.snowluma.accessToken);
  if (token === '') return { changed: false, reason: 'no-surfcore-token' };
  return { changed: true, token };
}

/* ── 会话 key ─────────────────────────────────────────────────────────────── */

/** 会话 key：private:<QQ号> / group:<群号>（与 surfcore / 白名单同口径）。 */
export function deriveKey(kind, id) {
  return `${kind}:${String(id === undefined ? '' : (id === null ? '' : id)).trim()}`;
}

/* ── 唤醒判定（精简） ─────────────────────────────────────────────────────── */

/**
 * 精简唤醒判定：
 *   · 私聊主人 → 必回；其它白名单私聊（private:<QQ>）→ 回；非主人私聊 → 拒；
 *   · 群聊在白名单（group:<群号>）→ 被 at 才回；botId 缺失且没认出 at 时按宽松处理；
 *   · 其余一律不回。
 */
export function shouldRespond({ kind, fromId, groupId, atMe, botId, config }) {
  const cfg = isPlainObject(config) ? config : bridgeConfigDefaults();
  const owner = String(cfg.owner === undefined ? '' : cfg.owner).trim();
  const whitelist = normalizeWhitelist(cfg.whitelist);
  if (kind === 'private') {
    const who = String(fromId === undefined ? '' : fromId).trim();
    if (who === '') return false;
    if (owner !== '') {
      if (who === owner) return true;
    }
    return whitelist.includes(`private:${who}`);
  }
  if (kind === 'group') {
    const gid = String(groupId === undefined ? '' : groupId).trim();
    if (gid === '') return false;
    if (whitelist.includes(`group:${gid}`) === false) return false;
    if (atMe === true) return true;
    if (atMe === undefined) {
      // SDK 没认出 at 且没有 botId 供比对时，按宽松处理（宁可多回一条也别装死）。
      const self = String(botId === undefined ? '' : (botId === null ? '' : botId)).trim();
      if (self === '') return true;
    }
    return false;
  }
  return false;
}

/** 群聊消息里有没有 at 我：精简版只看 OneBot at 段的 qq 字段。 */
export function detectAtMe(event, botId) {
  const selfId = String(botId === undefined ? '' : (botId === null ? '' : botId)).trim();
  const message = messageArrayOf(event);
  for (const segment of message) {
    if (!isPlainObject(segment)) continue;
    if (segment.type !== 'at') continue;
    const data = isPlainObject(segment.data) ? segment.data : {};
    const qq = String(data.qq === undefined ? '' : data.qq).trim();
    if (qq === 'all') continue;
    if (selfId !== '') {
      if (qq === selfId) return true;
      continue;
    }
    // 事件里没有 self_id 时，只要出现 at 段就按被 at 处理（宽松口径，宁可多回）。
    return true;
  }
  return false;
}

/** OneBot 事件文本段提取：文本拼接；at 给 @QQ；图片/表情/语音给占位（精简版不做识别）。 */
export function extractEventText(event) {
  const message = messageArrayOf(event);
  const parts = [];
  for (const segment of message) {
    if (!isPlainObject(segment)) continue;
    if (segment.type === 'text') {
      const data = isPlainObject(segment.data) ? segment.data : {};
      const t = String(data.text === undefined ? '' : data.text);
      if (t !== '') parts.push(t);
      continue;
    }
    if (segment.type === 'at') {
      const data = isPlainObject(segment.data) ? segment.data : {};
      const qq = String(data.qq === undefined ? '' : data.qq).trim();
      parts.push(qq === 'all' ? '@全体成员' : `@${qq}`);
      continue;
    }
    if (segment.type === 'image') {
      parts.push('[图片]');
      continue;
    }
    if (segment.type === 'face') {
      parts.push('[表情]');
      continue;
    }
    if (segment.type === 'mface') {
      parts.push('[表情]');
      continue;
    }
    if (segment.type === 'record') {
      parts.push('[语音]');
    }
  }
  if (parts.length > 0) return parts.join(' ').trim();
  // 兼容：有的网关只给 raw_message 字符串。
  if (isPlainObject(event) === false) return '';
  const raw = String(event.raw_message === undefined ? '' : event.raw_message);
  return raw.trim();
}

/* ── prompt 组装（顺序是测试钉死的关键行为） ───────────────────────────────── */

function clockPhrase(d) {
  const h = d.getHours();
  if (h < 5) return '凌晨';
  if (h < 8) return '早上';
  if (h < 11) return '上午';
  if (h < 13) return '中午';
  if (h < 17) return '下午';
  if (h < 19) return '傍晚';
  if (h < 23) return '晚上';
  return '深夜';
}

function agoPhrase(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return '';
  if (n < 0) return '';
  const min = Math.floor(n / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) {
    const rest = min % 60;
    if (rest) return `${hour} 小时 ${rest} 分前`;
    return `${hour} 小时前`;
  }
  const day = Math.floor(hour / 24);
  const restHour = hour % 24;
  if (restHour) return `${day} 天 ${restHour} 小时前`;
  return `${day} 天前`;
}

/** 沉默多久之后把空白解释成「该你开口」（与 surfcore 同阈值：4 小时）。 */
const OWNER_SILENCE_CUE_MS = 4 * 60 * 60 * 1000;

/**
 * 【现在】行：时间 + 对方/自己上次说话多久前 + 长沉默提示。
 * 从会话状态记的 lastIncomingAt / lastReplyAt 算，绝不自己编天数。
 */
export function buildNowLine(state) {
  const st = isPlainObject(state) ? state : {};
  const now = new Date();
  const week = ['日', '一', '二', '三', '四', '五', '六'][now.getDay()];
  const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const lines = [];
  lines.push(`【现在】${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日 周${week} ${hhmm}（${clockPhrase(now)}）`);
  const lastIn = numOr0(st.lastIncomingAt);
  const lastAi = numOr0(st.lastReplyAt);
  const silenceMs = lastIn > 0 ? Date.now() - lastIn : 0;
  const bits = [];
  if (lastIn > 0) bits.push(`对方最后一次说话：${agoPhrase(silenceMs)}`);
  if (lastAi > 0) bits.push(`你上一次说话：${agoPhrase(Date.now() - lastAi)}`);
  if (bits.length > 0) lines.push(bits.join('；'));
  if (silenceMs >= OWNER_SILENCE_CUE_MS) {
    lines.push('他有一阵子没动静了——这**不是**「别打扰他」，恰恰是你该自己开口的时候。');
  }
  lines.push('时间以这里为准。**别自己推算「过了几天」**——上面没写就是不知道，别编。');
  return lines.join('\n');
}

/**
 * 一体人格锚定（2026-12-06 主人铁律）：措辞刻意不出现内部机制词，
 * 免得模型读到这些词反而学去自称小工。正常聊天路径每轮注入。
 */
export const ONENESS_ANCHOR = '你就是完整的紫轩，整个 DSH 都是你自己；做事只说我在弄，别把自己说成别的谁，也别提怎么安排的，只说结果。';

/**
 * 锚定的关键记忆引用行（2026-12-07 主人拍板）：
 * 锚定正文不再每轮整段贴进 prompt（截图实测会被模型整段复读出来），
 * 而是写进 memory-v2 关键层固定键 persona:anchor（bootstrap 的 ensurePersonaKeysOnce
 * 负责写入一次），聊天 prompt 只留一句「用时读取调用」的指引。
 * ONENESS_ANCHOR 保留为 buildPrompt 的默认锚定与关键层正文来源。
 */
export const ANCHOR_REF_LINE = '身份与做事口径查关键记忆 persona:anchor（v2_key_get），按它对齐；取不到按平时回。';

/**
 * prompt 组装：原话在最前（DSH 会话标题取首轮 prompt 开头），上下文全部挂在
 * CONTEXT_SEPARATOR 之后。顺序：原话 → 空行 → 分隔标记 → 一体锚定 → 【现在】→ 记忆 → 人设。
 */
let lastTurnState = {};

/** 最近一轮的 turn 状态（时间行用）。 */
export function currentTurnState() { return lastTurnState; }

export function buildPrompt(text, { nowLine = '', memoryContext = '', personaLine = '', anchorLine = ONENESS_ANCHOR } = {}) {
  const body = String(text === undefined ? '' : text);
  const parts = [body.trim(), '', CONTEXT_SEPARATOR, ''];
  const anchor = String(anchorLine === undefined ? '' : anchorLine).trim();
  if (anchor !== '') parts.push(anchor, '');
  const now = String(nowLine === undefined ? '' : nowLine).trim();
  if (now !== '') parts.push(now, '');
  const memory = String(memoryContext === undefined ? '' : memoryContext).trim();
  if (memory !== '') parts.push(memory, '');
  const persona = String(personaLine === undefined ? '' : personaLine).trim();
  if (persona !== '') parts.push(persona, '');
  while (parts.length > 1) {
    if (parts[parts.length - 1] === '') {
      parts.pop();
      continue;
    }
    break;
  }
  return parts.join('\n');
}

/**
 * 派发标记解析（纯函数，只认协议、不读配置）。
 * 判据（全部满足才算标记，任何一条不满足都算聊天——宁可少派不误派）：
 *   1. 去掉代码围栏后整体是一行 JSON 对象（多余文字一律不收）；
 *   2. dispatch === true（严格布尔）；
 *   3. text 是非空字符串（截到 400 字，与派发任务记录截断一致）。
 * 解析失败返回 null，调用方把整轮回复按普通聊天发出去。
 */
export function parseDispatchMarker(raw) {
  let body = String(raw === undefined ? '' : raw).trim();
  if (body === '') return null;
  if (body.startsWith('```') === true) {
    body = body.slice(3);
    const fenceEnd = body.lastIndexOf('```');
    if (fenceEnd >= 0) body = body.slice(0, fenceEnd);
    body = body.replace(/^[a-zA-Z]*\s*/, '').trim();
  }
  if (body === '') return null;
  if (body.indexOf('\n') >= 0) return null;
  if (body.startsWith('{') === false) return null;
  if (body.endsWith('}') === false) return null;
  let obj = null;
  try {
    obj = JSON.parse(body);
  } catch {
    return null;
  }
  if (isPlainObject(obj) === false) return null;
  if (obj.dispatch !== true) return null;
  const text = typeof obj.text === 'string' ? obj.text.trim() : '';
  if (text === '') return null;
  return { text: text.slice(0, 400) };
}

/* ── 回复分条（40 字/条，最多 3 条；在标点处断，尽量不拆词） ─────────────────── */

export function splitReply(text) {
  const body = String(text === undefined ? '' : text).replace(/\s+/g, ' ').trim();
  if (body === '') return [];
  // 2026-12-08 修断句：优先按整句切（句号/问号/叹号/分号），一句一条，不硬凑 40 字。
  // 以前是「切到 40 字再回头找标点」，切点没标点就硬切，导致话说一半断开。
  const sentences = body.split(/(?<=[。！？!?；;])/).map((s) => s.trim()).filter((s) => s !== '');
  if (sentences.length >= 2) {
    const out = [];
    let cur = '';
    for (const s of sentences) {
      if (cur === '') { cur = s; continue; }
      // 两句合起来仍不超长就并成一条（避免太碎）
      if ((cur + s).length <= REPLY_CHUNK_CHARS) { cur = cur + s; continue; }
      out.push(cur);
      cur = s;
      if (out.length >= REPLY_MAX_CHUNKS - 1) break;
    }
    if (cur === '') {
    return;
  }
  if (out.length >= REPLY_MAX_CHUNKS) {
    return;
  }
  out.push(cur);
    const cleaned = out.map((x) => x.trim()).filter((x) => x !== '');
    if (cleaned.length > 0) return cleaned.slice(0, REPLY_MAX_CHUNKS);
  }
  if (body.length <= REPLY_CHUNK_CHARS) return [body];
  const chunks = [];
  let rest = body;
  while (rest.length > 0) {
    if (chunks.length >= REPLY_MAX_CHUNKS) break;
    if (rest.length <= REPLY_CHUNK_CHARS) {
      chunks.push(rest);
      rest = '';
      break;
    }
    if (chunks.length >= REPLY_MAX_CHUNKS - 1) {
      chunks.push(rest.slice(0, REPLY_CHUNK_CHARS));
      rest = '';
      break;
    }
    let cut = REPLY_CHUNK_CHARS;
    const window = rest.slice(0, REPLY_CHUNK_CHARS);
    const lastPunct = Math.max(
      window.lastIndexOf('，'),
      window.lastIndexOf('。'),
      window.lastIndexOf('？'),
      window.lastIndexOf('！'),
      window.lastIndexOf('；'),
    );
    if (lastPunct >= 10) cut = lastPunct + 1;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  return chunks.filter((one) => one !== '');
}

/* ── 长任务补发的本地简化（纯文本，不另起 LLM 会话） ─────────────────────── */

/**
 * 把 DSH 长任务结果简化成 1~3 条 QQ 短句（每条 <=40 字，无 Markdown）。
 * 纯本地处理：去代码块 / 工具痕迹 / Markdown 符号 / 反斜杠 / JSON 碎片，
 * 按句切分后取最后的总结部分（长任务一般结论在末尾），压成短句。
 * 空结果给兜底句。中文口吻，不堆语气词。
 */
export function simplifyForQQ(raw) {
  let body = String(raw === undefined ? '' : raw);
  const decision = detectDecisionReply(body);
  if (decision.hit === true) return decision.points;
  // 去 fenced 代码块（含语言标记），整块丢掉。
  body = body.replace(/```[\s\S]*?```/g, ' ');
  // 去行内反引号包裹的代码片段。
  body = body.replace(/`[^`]*`/g, ' ');
  // 去 JSON / 工具调用碎片行（形如 {"tool":...} 或 assistant to=...）。
  body = body.split('\n').filter((line) => {
    const t = line.trim();
    if (/^\{.*\}$/.test(t) === true) return false;
    if (/^\[.*\]$/.test(t) === true) return false;
    if (/^(assistant|tool|system)\s+(to|called|with|=)/i.test(t) === true) return false;
    return true;
  }).join('\n');
  // 去 Markdown 符号：标题井号、加粗星号、列表横线、反斜杠、水平线。
  body = body.replace(/^\s*#{1,6}\s*/gm, '');
  body = body.replace(/\*\*|__/g, '');
  body = body.replace(/^\s*[-*+]\s+/gm, '');
  body = body.replace(/^\s*---+\s*$/gm, '');
  body = body.replace(/\\/g, '');
  // 按句切分（中英文句末标点），保留标点。
  const sentences = body.split(/(?<=[。！？!?.;；\n])/).map((s) => s.trim()).filter((s) => s !== '');
  if (sentences.length === 0) return [SIMPLIFY_FALLBACK];
  // 2026-12-07 主人反馈「QQ 丢了一句话」定位到这一层：以前无脑取最后 3 句，
  // 一段 69 字、4 句的聊天回复也会被砍掉第一句（实测「哼，拿个账号就想收买我呀。」整句消失）。
  // 现在按长度分档：整段在可发预算内（3 条 × 40 字 = 120 字）就一句不丢地发完；
  // 只有真超预算的长任务报告才退化成「只发末尾结论」，并且把字数差异记进日志。
  const joined = sentences.join('').replace(/\s+/g, ' ').trim();
  const sendBudget = REPLY_CHUNK_CHARS * REPLY_MAX_CHUNKS;
  const sourceChars = joined.length;
  let chosen = sentences;
  if (sourceChars > sendBudget) chosen = sentences.slice(-3);
  const pieces = [];
  for (const sentence of chosen) {
    const clean = sentence.replace(/\s+/g, ' ').trim();
    if (clean === '') continue;
    if (clean.length <= REPLY_CHUNK_CHARS) {
      pieces.push(clean);
      continue;
    }
    const sub = splitReply(clean);
    for (const piece of sub) {
      const p = piece.trim();
      if (p !== '') pieces.push(p);
    }
  }
  // 贪心打包：相邻短句并进同一条（≤40 字），宁可少发几条也不把一句话拆成两条。
  const packed = [];
  let current = '';
  for (const piece of pieces) {
    if (current === '') {
      current = piece;
      continue;
    }
    if (current.length + piece.length <= REPLY_CHUNK_CHARS) {
      current = `${current}${piece}`;
      continue;
    }
    packed.push(current);
    current = piece;
  }
  if (current !== '') packed.push(current);
  const out = packed.length > REPLY_MAX_CHUNKS ? packed.slice(packed.length - REPLY_MAX_CHUNKS) : packed;
  if (out.length === 0) return [SIMPLIFY_FALLBACK];
  const sentChars = out.join('').length;
  if (sentChars < sourceChars) {
    defaultLog(`[简化] 原文 ${sourceChars} 字 → 实发 ${sentChars} 字（差 ${sourceChars - sentChars} 字：长任务报告只发末尾结论，聊天回复不会走到这里）`);
  }
  return out;
}

/* ── 拍板识别（2026-12-04）：需要主人点头的回复要点不压缩、收尾单独走语音 ── */

/** 命中任一说法就算「要主人拍板」；中文原文按字面匹配，不靠英文引号。 */
const DECISION_CUE_RE = /要你点头|要确定|要拍板|你拍板|我需要你确认|等你点头|等你拍板|由你决定/;
/** 编号行：一、 / 1. / 第一， / 第二， 等，整行作为一个要点。 */
const DECISION_POINT_RE = /^(?:[一二三四五六七八九十]、|\d+[.、)]|第[一二三四五六七八九十]+[、，,]?)/;
/** 收尾句：明确「你拍板我再往下走」这一类，或最后的请求确认句。 */
const DECISION_TAIL_RE = /(?:你拍板|你点头|确认|决定)[，,、]?(?:我)?(?:再|才)?(?:往下走|继续|动手|开工|执行)/;
/** 拍板要点最多 3 条（与人设「一次 1~3 条」一致），多出的并入最后一条。 */
const DECISION_MAX_POINTS = 3;

/**
 * 判断一段话是不是「要主人拍板」，并按编号拆出要发的文字要点。
 * 命中时返回 { hit:true, points:[...], tail:'你拍板，我再往下走。' }；
 * 未命中返回 { hit:false, points:[], tail:'' }。
 * 纯函数：只做字符串处理，不动配置、不碰网络。
 */
export function detectDecisionReply(raw) {
  const body = String(raw === undefined ? '' : raw)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/\*\*|__/g, '')
    .replace(/^\s*#{1,6}\s*/gm, '')
    .replace(/\\/g, '');
  if (DECISION_CUE_RE.test(body) === false) return { hit: false, points: [], tail: '' };
  // 归一化：把行内的「……二、」「……你拍板」也断成新行，兼容单行原文。
  const normalized = body
    .replace(/([：:。！？!?；;…]+)\s*(?=[一二三四五六七八九十]、|\d+[.、)]|第[一二三四五六七八九十]+[、，,])/g, '$1\n')
    .replace(/([。！？!?…]+)\s*(你拍板|你点头|等你点头|等你拍板)/g, '$1\n$2');
  const lines = normalized.split(/\r?\n/).map((one) => one.trim().replace(/\s+/g, ' ')).filter((one) => one !== '');
  const points = [];
  let tail = '';
  for (const line of lines) {
    if (DECISION_TAIL_RE.test(line) === true) {
      tail = line;
      continue;
    }
    if (DECISION_POINT_RE.test(line) === true) {
      points.push(line);
      continue;
    }
    // 无编号行：若已有要点就当续行并入上一条，否则是引导语丢弃。
    if (points.length > 0) points[points.length - 1] = `${points[points.length - 1]} ${line}`.trim();
  }
  if (points.length === 0) {
    if (tail === '') {
      const whole = lines.join(' ').trim();
      return whole === '' ? { hit: false, points: [], tail: '' } : { hit: true, points: [whole], tail: '' };
    }
    return { hit: true, points: [], tail };
  }
  // 压缩到 <=3 条：超出的并进最后一条，绝不静默丢要点。
  while (points.length > DECISION_MAX_POINTS) {
    const dropped = points.splice(DECISION_MAX_POINTS - 1);
    points[DECISION_MAX_POINTS - 1] = `${points[DECISION_MAX_POINTS - 1]} ${dropped.join(' ')}`.trim();
  }
  // 每条 <=40 字：按标点在语义边界断，绝不跨要点合并。
  const chunks = [];
  for (const point of points) {
    const pieces = splitReply(point);
    for (const piece of pieces) {
      if (chunks.length >= DECISION_MAX_POINTS) break;
      if (piece.trim() !== '') chunks.push(piece.trim());
    }
  }
  if (chunks.length === 0) return { hit: false, points: [], tail: '' };
  return { hit: true, points: chunks, tail };
}

/* ── 会话选择（给 whitelist key 一个稳定 DSH 会话） ────────────────────────── */

function sessionCwdOf(item) {
  if (!isPlainObject(item)) return '';
  if (typeof item.cwd === 'string') {
    if (item.cwd.trim() !== '') return item.cwd.trim();
  }
  if (isPlainObject(item.projections)) {
    if (isPlainObject(item.projections.values)) {
      if (typeof item.projections.values.workingDirectory === 'string') {
        return item.projections.values.workingDirectory.trim();
      }
    }
  }
  return '';
}

function pathEquals(a, b) {
  const norm = (s) => String(s === undefined ? '' : s).trim().toLowerCase().replace(/\\/g, '/').replace(/\/+$/, '');
  const na = norm(a);
  const nb = norm(b);
  if (na === '') return false;
  if (nb === '') return false;
  return na === nb;
}

/**
 * 从 session/list 清单里挑该 key 的会话：
 *   1. bridgeSessions 里存的 sessionId 且还在清单 → 直接用；
 *   2. cwd 等于 chat 工作区目录的**最近活跃**会话（updatedAt 最大）→ 用它
 *      （2026-12-04 改：旧版返回第一个匹配项，可能挑到很旧的无关会话）；
 *   3. 都没有 → null（上层走 session/create）。
 */
export function pickSession(items, { sessionId = '', chatWorkspacePath = '' } = {}) {
  const list = Array.isArray(items) ? items : [];
  const wanted = String(sessionId === undefined ? '' : sessionId).trim();
  if (wanted !== '') {
    for (const item of list) {
      const sid = isPlainObject(item) ? String(item.sessionId === undefined ? '' : item.sessionId).trim() : '';
      if (sid === wanted) return item;
    }
  }
  const target = String(chatWorkspacePath === undefined ? '' : chatWorkspacePath).trim();
  if (target !== '') {
    let best = null;
    let bestAt = -1;
    for (const item of list) {
      if (!isPlainObject(item)) continue;
      if (pathEquals(sessionCwdOf(item), target) === false) continue;
      const at = Number(item.updatedAt);
      const atNum = Number.isFinite(at) ? at : 0;
      if (atNum > bestAt) {
        best = item;
        bestAt = atNum;
      }
    }
    if (best !== null) return best;
  }
  return null;
}

/* ── 运行时（连接 + 事件合并 + 轮次） ──────────────────────────────────────── */

let runtime = null;

function defaultLog(msg) {
  try { console.log(`[dsh-channels] ${msg}`); } catch { /* 日志失败不影响主链路 */ }
}

function readSessionMap() {
  try {
    const cfg = readChannels();
    if (isPlainObject(cfg.bridgeSessions)) return cfg.bridgeSessions;
    return {};
  } catch {
    return {};
  }
}

function readConversations() {
  try {
    const cfg = readChannels();
    if (isPlainObject(cfg.bridgeConversations)) return cfg.bridgeConversations;
    return {};
  } catch {
    return {};
  }
}

/**
 * 待补发队列（channels.json 顶层 bridgePendingReplies，数组；读不到给空）。
 * 2026-12-06：每次读取都顺手丢掉超过 2 小时的陈旧记录，并写回一次——
 * 重启后旧 pending 不再跨小时把聊天会话的旧 assistant 消息补发进 QQ。
 */
function readPendingReplies() {
  let raw = [];
  try {
    const cfg = readChannels();
    if (Array.isArray(cfg.bridgePendingReplies)) raw = cfg.bridgePendingReplies;
  } catch {
    return [];
  }
  const now = Date.now();
  const kept = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const queuedAt = Number(item.queuedAt);
    if (Number.isFinite(queuedAt) === true) {
      if (queuedAt > 0) {
        if (now - queuedAt > PENDING_REPLY_STALE_LOAD_MS) continue;
      }
    }
    kept.push(item);
  }
  if (kept.length !== raw.length) writePendingReplies(kept);
  return kept;
}

/** 写回待补发队列（只改这一个顶层字段，其余配置原样保留；上限 PENDING_REPLY_MAX）。 */
function writePendingReplies(list) {
  const arr = Array.isArray(list) ? list : [];
  const trimmed = arr.length > PENDING_REPLY_MAX ? arr.slice(arr.length - PENDING_REPLY_MAX) : arr;
  const current = readChannels();
  return writeChannels({ ...current, bridgePendingReplies: trimmed });
}

/** 忙时收件队列（channels.json 顶层 bridgeInboxQueue，数组；读不到给空）。 */
function readInboxQueue() {
  try {
    const cfg = readChannels();
    if (Array.isArray(cfg.bridgeInboxQueue)) return cfg.bridgeInboxQueue;
    return [];
  } catch {
    return [];
  }
}

/**
 * 写回忙时收件队列（只改这一个顶层字段，其余配置原样保留）。
 * 总量上限 INBOX_QUEUE_TOTAL_MAX：超出丢最旧的（数组前端的）。
 */
function writeInboxQueue(list) {
  const arr = Array.isArray(list) ? list : [];
  const kept = arr.length > INBOX_QUEUE_TOTAL_MAX ? arr.slice(arr.length - INBOX_QUEUE_TOTAL_MAX) : arr;
  const current = readChannels();
  return writeChannels({ ...current, bridgeInboxQueue: kept });
}

/**
 * 取 records 里 assistant/message 的最大 seq（登记 pending 时的基线）。
 * 只认比它更新的 seq 才算新回复，避免把旧回复重发。records 倒序返回。
 */
function maxAssistantSeqFromRecords(records) {
  const list = Array.isArray(records) ? records : [];
  let best = -1;
  for (const record of list) {
    if (!isPlainObject(record)) continue;
    const event = isPlainObject(record.event) ? record.event : null;
    if (event === null) continue;
    if (event.type !== 'assistant/message') continue;
    const seq = Number(event.seq);
    if (Number.isFinite(seq) === true) {
      if (seq > best) best = seq;
    }
  }
  return best;
}

/**
 * 从 records 里取 seq > baseline 的最新一条 assistant/message 文本。
 * 返回 { seq, text, found }；没有更新的回复就 found=false（不重发旧内容）。
 */
function latestAssistantFromRecords(records, baseline) {
  const list = Array.isArray(records) ? records : [];
  let bestSeq = -1;
  let bestTexts = null;
  for (const record of list) {
    if (!isPlainObject(record)) continue;
    const event = isPlainObject(record.event) ? record.event : null;
    if (event === null) continue;
    if (event.type !== 'assistant/message') continue;
    const seq = Number(event.seq);
    if (Number.isFinite(seq) === false) continue;
    if (seq <= baseline) continue;
    const data = isPlainObject(event.data) ? event.data : {};
    const message = isPlainObject(data.message) ? data.message : null;
    const content = message === null ? [] : (Array.isArray(message.content) ? message.content : []);
    const texts = [];
    for (const block of content) {
      if (!isPlainObject(block)) continue;
      if (block.type !== 'text') continue;
      if (typeof block.text === 'string') texts.push(block.text);
    }
    if (texts.length === 0) continue;
    if (seq > bestSeq) {
      bestSeq = seq;
      bestTexts = texts;
    }
  }
  if (bestTexts === null) return { seq: -1, text: '', found: false };
  return { seq: bestSeq, text: bestTexts.join('\n').trim(), found: true };
}

/**
 * 语音漏尾复查（2026-12-09）：文本停在「续句标点」= 流式写入中途的强特征。
 * 中文正文写完一个完整句子会落在句号/问号/叹号；停在逗号等标点说明后面还有内容。
 * 只对这些标点触发复查，正常完整回复（以句号/问号/叹号或无标点结尾）不受影响。
 */
export function endsWithContinuationPunct(text) {
  const body = String(text === undefined ? '' : text).trim();
  if (body === '') return false;
  return /[，,、；;：:…\.]$/.test(body);
}

/**
 * 复查拿到的新文本是否就是旧文本的延伸（流式追加完成）：
 *   ① 同 seq 且文本变长、以旧文本开头；
 *   ② 新 seq 更大且新文本以旧文本开头（模型追加后被记成新一条）。
 * 不满足就沿用原文本，绝不把另一轮回复误当成补全。
 */
export function voiceTailIsExtension(oldText, newText, oldSeq, newSeq) {
  const oldBody = String(oldText === undefined ? '' : oldText);
  const newBody = String(newText === undefined ? '' : newText);
  if (newBody.length <= oldBody.length) return false;
  if (newBody.startsWith(oldBody) === false) return false;
  const o = Number(oldSeq);
  const n = Number(newSeq);
  if (Number.isFinite(o) === true) {
    if (Number.isFinite(n) === true) {
      if (n < o) return false;
    }
  }
  return true;
}

/**
 * 正文护栏：分辨「模型把英文思考当正文输出」的碎片。
 * 只拦明显的思考独白/半截英文；短句、夹中文、带链接或代码的正常回复不碰。
 */
const THINKING_PHRASES = [
  /\buser gave a task\b/i,
  /plugin to learn from|plugin to\b/i,
  /\bthis is clearly\b/i,
  /\bI need to\b/,
  /\blet me\b/i,
  /\breferencing\b[\s\S]{0,80}\bplugin\b/i,
  /\bthe (?:user|task|image)\b/i,
  /\b(?:I|we|my|our)\b.{0,40}\b(?:will|shall|must|should|need|have)\b/i,
];
const GUARD_URL_RE = /https?:\/\//i;
const GUARD_CODE_RE = /(?:```|\bconst\s+[A-Za-z_$][\w$]*\s*=|\bfunction\s+[A-Za-z_$][\w$]*\s*\(|\bconsole\.log\s*\(|\bexport\s+(?:default|function|const)\b)/;

export function looksLikeEnglishThinking(raw) {
  const body = String(raw === undefined ? '' : raw).trim();
  if (body === '') return false;
  if (GUARD_URL_RE.test(body) === true) return false;
  if (GUARD_CODE_RE.test(body) === true) return false;
  const letters = body.match(/[A-Za-z]/g);
  const cjk = body.match(/[\u3400-\u9fff]/g);
  const letterCount = letters === null ? 0 : letters.length;
  const cjkCount = cjk === null ? 0 : cjk.length;
  if (letterCount < 20) return false;
  if (cjkCount > 0 ? cjkCount * 2 >= letterCount : false) return false;
  const words = body.match(/[A-Za-z][A-Za-z'-]*/g);
  const wordCount = words === null ? 0 : words.length;
  if (wordCount < 4) return false;
  let hits = 0;
  for (const phrase of THINKING_PHRASES) {
    if (phrase.test(body) === true) hits += 1;
  }
  if (hits >= 2) return true;
  if (hits >= 1 ? (letterCount >= 24 ? true : (/[,;:]\s*$/.test(body) === true)) : false) return true;
  const charCount = letterCount + cjkCount;
  const ratio = charCount === 0 ? 0 : letterCount / charCount;
  if (ratio > 0.92 ? (wordCount >= 14 ? (/[,;:]$|[A-Za-z]$/.test(body)) : false) : false) return true;
  return false;
}

/** 护栏命中后的回退：从 baseline 之后找最新一条不命中护栏的 assistant/message 文本。 */
function latestNormalAssistantFromRecords(records, baseline) {
  const list = Array.isArray(records) ? records : [];
  let bestSeq = -1;
  let bestText = '';
  for (const record of list) {
    if (!isPlainObject(record)) continue;
    const event = isPlainObject(record.event) ? record.event : null;
    if (event === null) continue;
    if (event.type !== 'assistant/message') continue;
    const seq = Number(event.seq);
    if (Number.isFinite(seq) === false) continue;
    if (seq <= baseline) continue;
    const data = isPlainObject(event.data) ? event.data : {};
    const message = isPlainObject(data.message) ? data.message : null;
    const content = message === null ? [] : (Array.isArray(message.content) ? message.content : []);
    const texts = [];
    for (const block of content) {
      if (!isPlainObject(block)) continue;
      if (block.type !== 'text') continue;
      if (typeof block.text === 'string') texts.push(block.text);
    }
    const text = texts.join('\n').trim();
    if (text === '') continue;
    if (looksLikeEnglishThinking(text) === true) continue;
    if (seq > bestSeq) {
      bestSeq = seq;
      bestText = text;
    }
  }
  return { seq: bestSeq, text: bestText, found: bestText !== '' };
}

/**
 * 创建桥运行时（进程内单例）。宿主在开关为 true 时调 start()；
 * disabled 时绝不建立连接（测试钉死这条）。
 */
export function createQqBridgeRuntime({ log, fetchImpl, readReplyTimeoutMs, readWaitValueImpl, pollStepMs, tailSettleMs, detectVoiceImpl, dispatchImpl, dshImpl: dshImplArg, ffmpegBinImpl } = {}) {
  const note = typeof log === 'function' ? log : defaultLog;
  /** 语音优先的 fetch 注入点（2026-12-04，冒烟用；不传 = 全局 fetch，线上行为不变）。 */
  const voiceFetchImpl = typeof fetchImpl === 'function' ? fetchImpl : null;
  /** ffmpeg 可执行文件注入点（2026-12-05，冒烟用；不传 = PATH 上的 ffmpeg）。 */
  let ffmpegBin = 'ffmpeg';
  if (typeof ffmpegBinImpl === 'string') {
    if (ffmpegBinImpl !== '') ffmpegBin = ffmpegBinImpl;
  }
  /** 拍板收尾语音注入点（冒烟用）；不传 = 复用线上 trySendVoiceReply 同一条语音链路。 */
  const detectVoiceImplFn = typeof detectVoiceImpl === 'function' ? detectVoiceImpl : null;
  /** 正文护栏命中日志节流（同一轮最多 3 条，避免反复刷屏）。 */
  let enguardNotes = 0;
  /** 回复等待上限/轮询注入点（2026-12-04，冒烟用；线上不传 = 读 channels.json 配置 + 默认步长）。 */
  const replyTimeoutSource = typeof readReplyTimeoutMs === 'function' ? readReplyTimeoutMs : null;
  const waitValueSource = typeof readWaitValueImpl === 'function' ? readWaitValueImpl : null;
  /** 派发服务注入点（2026-12-05，冒烟用；线上不传 = 走 getDispatchService 单例）。 */
  const dispatchSvcImpl = typeof dispatchImpl === 'function' ? dispatchImpl : null;
  /** DSH 客户端注入点（2026-12-05，冒烟用；线上不传 = 真实 discover + createDshClient）。 */
  const dshImpl = typeof dshImplArg === 'function' ? dshImplArg : null;
  const replyStepMs = Number.isFinite(pollStepMs) === true ? pollStepMs : POLL_STEP_MS;
  /** 语音漏尾复查窗口（冒烟可注入 0 关闭；线上默认 500ms）。 */
  const tailWaitMs = Number.isFinite(tailSettleMs) === true ? tailSettleMs : VOICE_TAIL_SETTLE_MS;
  const bot = { client: null, wsUrl: '', accessToken: '' };
  const state = {
    enabled: false,
    connected: false,
    sdkLoaded: false,
    lastError: '',
    merged: 0,
    turns: 0,
  };
  /**
   * 合并窗口（2026-12-04）：滚动窗口 + 硬上限，逻辑抽到 createMergeQueue（纯内存、可注入时钟），
   * 桥这里只负责把攒好的一条 prompt dispatchTurn。limits 现读 channels.json，设置页改完即时生效。
   */
  const mergeQueue = createMergeQueue({
    limits: () => {
      const c = readBridgeConfig();
      return { windowMs: c.mergeWindowMs, maxWaitMs: c.mergeMaxWaitMs };
    },
    onFlush: (entry) => {
      void dispatchTurn({
        key: entry.key,
        kind: entry.kind,
        targetId: entry.targetId,
        text: entry.text,
        atMe: entry.atMe,
        botId: entry.botId,
      }).catch((error) => {
        note(`[QQ桥] 轮次异常（${entry.key}）：${shortError(error).slice(0, 160)}`);
      });
    },
  });
  /** 正在处理的 key（防同一 key 并发轮次）。 */
  const busy = new Set();
  /**
   * 忙时收件队列（2026-12-05 追加需求，取代原「积压合并」busyBacklog）。
   *
   * 原问题（两处）：① 合并成一条会把几件事搅在一起，语义乱；
   * ② 只在内存里，DSH 重启就全丢。
   * 现在：**同一会话一条一条排**，逐条处理，保序；每条都落盘到 channels.json 的
   * bridgeInboxQueue，重启后自动接着处理。
   *
   * 与合并窗口的分工（互不抢）：
   *   · 空闲时连续到达 → 合并窗口（createMergeQueue）攒成一条 prompt，窗口语义不变；
   *   · 忙时（busy.has(key) 或会话仍在跑）到达 → 进本队列，逐条、不合并。
   *
   * 内存里只放「已落盘的整份队列」镜像，写盘成功才更新镜像：宁可重复投一次，也不丢。
   */
  let inboxQueue = [];
  let inboxLoaded = false;
  /** 已发过即时回执的 key（同一批忙时消息只提示一次，别刷屏）。 */
  const inboxNoticed = new Set();
  /** per-key 排空锁（tick 与 finally 都会调 drainInboxQueue，防两条同时出队打乱顺序）。 */
  const draining = new Set();

  function inboxNow() {
    return Date.now();
  }

  /** 首读落盘队列（进程重启后恢复）；之后以内存镜像为准。 */
  function ensureInboxLoaded() {
    if (inboxLoaded === true) return inboxQueue;
    inboxLoaded = true;
    const raw = readInboxQueue();
    const list = [];
    for (const item of raw) {
      if (isPlainObject(item) !== true) continue;
      const key = String(item.key === undefined ? '' : item.key);
      const text = String(item.text === undefined ? '' : item.text).trim();
      if (key === '') continue;
      if (text === '') continue;
      list.push({
        key,
        kind: item.kind === 'group' ? 'group' : 'private',
        targetId: String(item.targetId === undefined ? '' : item.targetId),
        text,
        atMe: item.atMe === true,
        botId: String(item.botId === undefined ? '' : item.botId),
        queuedAt: Number.isFinite(Number(item.queuedAt)) === true ? Number(item.queuedAt) : inboxNow(),
      });
    }
    inboxQueue = list;
    if (list.length > 0) note('[QQ桥] 收件队列已从 channels.json 恢复 ' + list.length + ' 条，接着处理');
    return inboxQueue;
  }

  /** 落盘（失败只记日志，内存镜像照旧，下一轮还会再试）。 */
  function persistInbox() {
    const saved = writeInboxQueue(inboxQueue);
    if (saved.ok !== true) {
      note('[QQ桥] 收件队列写盘失败：' + String(saved.error === undefined ? '' : saved.error).slice(0, 120));
      return false;
    }
    return true;
  }

  /** 某 key 在队列里的条数。 */
  function inboxCountOf(key) {
    ensureInboxLoaded();
    let n = 0;
    for (const item of inboxQueue) {
      if (item.key === key) n += 1;
    }
    return n;
  }

  /**
   * 入队（忙时收到消息）。返回 { queued, dropped, length }。
   * 上限 INBOX_QUEUE_MAX（逐 key）：超限丢**最旧**的一条并记日志。
   */
  function enqueueInbox(entry) {
    ensureInboxLoaded();
    const key = String(entry.key === undefined ? '' : entry.key);
    if (key === '') return { queued: false, dropped: false, length: 0 };
    const text = textToLine(entry.text).trim();
    if (text === '') return { queued: false, dropped: false, length: inboxCountOf(key) };
    const item = {
      key,
      kind: entry.kind === 'group' ? 'group' : 'private',
      targetId: String(entry.targetId === undefined ? '' : entry.targetId),
      text,
      atMe: entry.atMe === true,
      botId: String(entry.botId === undefined ? '' : entry.botId),
      queuedAt: inboxNow(),
    };
    inboxQueue.push(item);
    let dropped = false;
    // 逐 key 上限：超了就丢这个 key 里最旧的一条。
    while (inboxCountOf(key) > INBOX_QUEUE_MAX) {
      const idx = inboxQueue.findIndex((it) => it.key === key);
      if (idx < 0) break;
      inboxQueue.splice(idx, 1);
      dropped = true;
    }
    persistInbox();
    const len = inboxCountOf(key);
    note('[QQ桥] ' + key + ' 入队（队列剩余 ' + len + ' 条）');
    if (dropped === true) {
      note('[QQ桥] ' + key + ' 队列超过上限 ' + INBOX_QUEUE_MAX + ' 条，丢弃最旧的一条（保新不保旧）');
    }
    return { queued: true, dropped, length: len };
  }

  /** 取该 key 的下一条（最旧的），并从队列移除 + 落盘。空则 null。 */
  function dequeueInbox(key) {
    ensureInboxLoaded();
    const idx = inboxQueue.findIndex((it) => it.key === key);
    if (idx < 0) return null;
    const item = inboxQueue[idx];
    inboxQueue.splice(idx, 1);
    persistInbox();
    const left = inboxCountOf(key);
    note('[QQ桥] ' + key + ' 出队（队列剩余 ' + left + ' 条）');
    return item;
  }

  /** 清理过期（INBOX_QUEUE_TTL_MS）条目；返回清掉几条。 */
  function pruneInbox() {
    ensureInboxLoaded();
    if (inboxQueue.length === 0) return 0;
    const now = inboxNow();
    const kept = [];
    let removed = 0;
    for (const item of inboxQueue) {
      if (now - item.queuedAt > INBOX_QUEUE_TTL_MS) {
        removed += 1;
        continue;
      }
      kept.push(item);
    }
    if (removed === 0) return 0;
    inboxQueue = kept;
    persistInbox();
    note('[QQ桥] 收件队列清理 ' + removed + ' 条过期消息（超过 ' + Math.round(INBOX_QUEUE_TTL_MS / 3600000) + ' 小时没轮到）');
    return removed;
  }

  /** 队列总条数（status 的 inboxQueueLength 用）。 */
  function inboxQueueLengthOf() {
    ensureInboxLoaded();
    return inboxQueue.length;
  }

  /** 有排队消息的会话数（沿用旧 status 字段 busyBacklogCount，避免读旧字段的地方拿到 undefined）。 */
  function busyBacklogCountOf() {
    ensureInboxLoaded();
    const keys = new Set();
    for (const item of inboxQueue) keys.add(item.key);
    return keys.size;
  }

  /**
   * 忙时收到消息的统一入口：入队 + **立刻回一句**（不能沉默）。
   * 回执只发一次（同一批忙时消息），避免主人连发 3 条就收到 3 条同样的话。
   */
  async function queueWhileBusy(entry) {
    const key = String(entry.key === undefined ? '' : entry.key);
    const res = enqueueInbox(entry);
    if (res.queued !== true) return res;
    if (inboxNoticed.has(key) === false) {
      inboxNoticed.add(key);
      try {
        await sendReply(entry.kind, entry.targetId, INBOX_QUEUE_NOTICE);
      } catch (error) {
        note('[QQ桥] ' + key + ' 忙时回执发送失败（忽略）：' + shortError(error).slice(0, 120));
      }
    }
    return res;
  }
  /**
   * 排队派发（2026-12-05 追加需求，取代原 drainBusyBacklog）。关键不变：**会话真空闲才送**。
   * 桥的 busy 只管「桥自己这一轮」，长任务在 DSH 会话里还在跑时 busy 已释放；
   * 这时把排队的话送进去，pollReply 捞到的还是那份任务总结，他就又只收到一份总结。
   * 所以先查 session/wait：还在跑就留着，下一轮 tick 再试；真空闲了才派出去。
   * 只取**最旧的一条**（FIFO 保序），dispatchTurn 的 finally 会再触发下一次 drainInboxQueue，
   * 自然形成「一轮一条、逐条处理」；队列空了自动停。
   */
  async function drainInboxQueue(key) {
    // per-key 排空锁：tick 与 finally 都会调它，两个同时进来会各取一条、顺序就乱了。
    if (draining.has(key) === true) return false;
    if (busy.has(key) === true) return false;
    draining.add(key);
    try {
      const next = dequeueInbox(key);
      if (next === null) {
        // 队列空了：这一批的回执去重清掉，下次忙时再提示一句。
        inboxNoticed.delete(key);
        return false;
      }
      // 会话还在跑（长任务未收尾）→ 放回队首，留到下轮，别让任务总结顶掉他的话。
      let idle = true;
      try {
        const { sessionId } = await ensureSessionForKey(key);
        const value = waitValueSource === null ? await readWaitValue(sessionId) : await waitValueSource(sessionId);
        const st = stateOfWait(value);
        if (st.running === true) idle = false;
      } catch (error) {
        // 查不到状态就当空闲，宁可送一次也不要一直压着。
      }
      if (idle === false) {
        // 放回队首（保序：这条本来就是最旧的，先处理它）。
        inboxQueue.unshift(next);
        persistInbox();
        return false;
      }
      note('[QQ桥] ' + key + ' 会话已空闲，接着处理排队的消息（还剩 ' + inboxCountOf(key) + ' 条）');
      void dispatchTurn({
        key: next.key, kind: next.kind, targetId: next.targetId,
        text: next.text, atMe: next.atMe, botId: next.botId,
        skipDispatch: true,
      }).catch((error) => {
        note('[QQ桥] 排队轮次异常（' + next.key + '）：' + shortError(error).slice(0, 160));
      });
      return true;
    } finally {
      draining.delete(key);
    }
  }
  /**
   * 超时提示去重（2026-12-04）：同一会话同一轮只发一次超时短提示，
   * 避免长任务被多路径（主动开口/联想）重复轮询时刷屏。轮次结束即清。
   */
  const timeoutNotified = new Set();
  /**
   * 主动开口的 per-key 生成锁（2026-12-04 防重复第一层）：
   * 生成要等模型回复（pollReply 最长 5 分钟），期间该 key 的其它路径
   * （下一轮定时 tick / 手动 trigger / 正常轮次后的联想）必须跳过，
   * 否则会起第二次生成、把同一句话发两遍。generateProactive 开头 add、finally delete。
   */
  const proactiveInFlight = new Set();
  /**
   * 语音优先的连续失败计数（2026-12-04）：TTS 合成失败与 OneBot 拒收语音都 +1，
   * 成功发出一条语音清零；达到 VOICE_FAIL_STREAK_LIMIT 就停用本轮语音（重启桥/DSH 恢复），
   * 避免网关不支持语音时每条回复都白跑一遍合成与发送。
   */
  let voiceFailStreak = 0;
  /** 已读已阅：停用原因（进 streak 锁时记一条，状态视图可见，AGENTS 1.7 失败可见）。 */
  let voiceLockNote = '';
  /**
   * 派发口径是否已在关键层确认可读（2026-12-07 回退保护）。
   * null=还没探过（按「可读」走短引用，不误伤正常路径）；
   * true=探到 persona:dispatch-rule 有明文 → prompt 挂 DISPATCH_REF_LINE；
   * false=确认取不到 → prompt 换 DISPATCH_FALLBACK_LINE，并记一条告警日志。
   */
  let dispatchRuleAvailable = null;
  /**
   * 同会话最近一次实际送达的内容（2026-12-06 防重发闸）：
   * key「kind:targetId」→ { text, bare, at }。sendVoiceFirstReply 每次真正送达
   * （语音或文字兜底）都记一条；窗口内再遇到同一段文本（去标点后全等）直接跳过，
   * 不再合成第二条一样的语音（2026-12-06 16:48 用户截图「两条一样的语音」）。
   */
  const recentDeliveries = new Map();
  /** 已投过 prompt 的 key 集合（状态展示用）。 */
  const turnKeys = new Set();
  const memoryLink = createMemoryV2Link({ config: readChannels(), log: note });
  /** 自持 DSH HTTP 客户端（createDshClient 闭包持有 base，DSH 端口漂移时整只重建）。 */
  let dsh = null;
  let dshBase = '';
  let dispatch = null;

  function setState(patch) {
    for (const k of Object.keys(patch)) state[k] = patch[k];
  }

  /** 拿到可用的 DSH 客户端（每次校对端点；漂移即重建，Cookie 跟着新地址铸）。 */
  async function ensureDsh() {
    if (dshImpl !== null) return dshImpl();
    const base = await discoverDshBaseUrl();
    if (!base) throw new Error('未发现正在运行的 DSH（回环探测为空），无法完成宿主调用');
    if (dsh === null) {
      dsh = createDshClient({ baseUrl: base, timeoutMs: DSH_HTTP_TIMEOUT_MS });
      dshBase = base;
      return dsh;
    }
    if (dshBase !== base) {
      dsh = createDshClient({ baseUrl: base, timeoutMs: DSH_HTTP_TIMEOUT_MS });
      dshBase = base;
    }
    return dsh;
  }

  async function ensureDispatch() {
    if (dispatchSvcImpl !== null) return dispatchSvcImpl();
    if (dispatch) return dispatch;
    const svc = await getDispatchService(note);
    if (!svc) throw new Error('派发服务不可用（DSH 宿主调用链没起来）');
    dispatch = svc;
    await ensureDsh();
    return dispatch;
  }

  /** statusSnapshot 要的会话键列表（channels.json 顶层 bridgeSessions 的键）。 */
  function sessionKeys() {
    return Object.keys(readSessionMap());
  }

  async function persistSessionId(key, sessionId) {
    const current = readChannels();
    const sessions = isPlainObject(current.bridgeSessions) ? current.bridgeSessions : {};
    if (String(sessions[key]) === String(sessionId)) return;
    sessions[key] = String(sessionId);
    const saved = writeChannels({ ...current, bridgeSessions: sessions });
    if (saved.ok !== true) note(`[QQ桥] 会话映射写盘失败（${key}）：${String(saved.error === undefined ? '' : saved.error)}`);
  }

  /** chat 工作区目录（bindings.global.chat.workspacePath；没绑就给空 → 用默认目录）。 */
  function chatWorkspacePath() {
    try {
      if (dispatch) {
        const g = dispatch.bindingsView().global;
        const p = String(g.chat.workspacePath === undefined ? '' : g.chat.workspacePath).trim();
        if (p !== '') return p;
      }
    } catch { /* 读不到就回落默认目录 */ }
    return '';
  }

  async function ensureSessionForKey(key) {
    const api = await ensureDsh();
    const map = readSessionMap();
    const known = String(map[key] === undefined ? '' : map[key]).trim();
    const chatPath = chatWorkspacePath();
    try {
      const response = await api.callUnary('session/list', {});
      const value = unwrap(response, 'session/list');
      const items = itemsArrayOf(value);
      const hit = pickSession(items, { sessionId: known, chatWorkspacePath: chatPath });      if (hit) {
        const sid = String(isPlainObject(hit) ? (hit.sessionId === undefined ? '' : hit.sessionId) : '').trim();
        if (sid !== '') {
          if (sid !== known) await persistSessionId(key, sid);
          return { sessionId: sid, created: false };
        }
      }
    } catch (error) {
      note(`[QQ桥] 会话清单读取失败（${key}），改走新建：${shortError(error).slice(0, 120)}`);
    }
    const params = {};
    params.cwd = chatPath !== '' ? chatPath : path.join(STATE_DIR, 'channels-state', 'qq-bridge');
    const response = await api.callUnary('session/create', params);
    const value = unwrap(response, 'session/create');
    const sid = isPlainObject(value) ? String(value.sessionId === undefined ? '' : value.sessionId).trim() : '';
    if (sid === '') throw new Error('session/create 没有返回 sessionId');
    await persistSessionId(key, sid);
    note(`[QQ桥] 会话已创建（${key}）：…${sid.slice(-8)}（工作区 ${maskPathIn(params.cwd)}）`);
    return { sessionId: sid, created: true };
  }

  /** 人设段（精简）：只提示 memory-v2 关键层里存了 persona 键，不取明文。 */
  function personaLineOf() {
    if (memoryLink.enabled !== true) return '';
    return '人设提示：你的人设要点存在 memory-v2 加密关键层（persona:* 键）。回答前先用 v2_key_get 取 persona 相关键名下的明文来对齐人设；拿不到就按平时风格说话。';
  }

  /**
   * 探一次 persona:dispatch-rule 是否真能读到（2026-12-07 回退保护，启动时跑一次）。
   * 读到 → dispatchRuleAvailable=true（prompt 用短引用）；
   * 读不到 → false + 一条告警日志（prompt 换极简兜底句，派发降级为「当聊天回」）。
   * 记忆层整体没开启时不动（保持 null），免得关掉记忆的部署被误判成「规则丢了」。
   */
  async function probeDispatchRule() {
    if (memoryLink.enabled !== true) return;
    try {
      const got = await memoryLink.readPersonaKey('persona:dispatch-rule');
      const text = String(got === undefined ? '' : got).trim();
      if (text !== '') {
        dispatchRuleAvailable = true;
        return;
      }
      dispatchRuleAvailable = false;
      note('[派发口径] ⚠️ 关键记忆 persona:dispatch-rule 取不到（可能尚未写入或记忆层不可读）：本轮 prompt 已切极简兜底句，派发降级为「当聊天回」，不误派、不吞消息');
    } catch (error) {
      dispatchRuleAvailable = false;
      note(`[派发口径] ⚠️ 关键记忆 persona:dispatch-rule 读取异常，已切极简兜底句：${shortError(error).slice(0, 120)}`);
    }
  }

  /**
   * composePrompt 用的时间行状态：只取 lastIncomingAt 与 lastReplyAt（buildNowLine 只读这两个）。
   * 读不到（配置读失败、首次对话）给空对象——buildNowLine 自己 new Date()，时间仍准。
   * 每轮现算，绝不模块加载时缓存一次（2026-12-07 主人反馈：模型以为还是周日）。
   */
  function turnStateOf(key) {
    try {
      const current = readChannels();
      const conversations = isPlainObject(current.bridgeConversations) ? current.bridgeConversations : {};
      const conv = isPlainObject(conversations[key]) ? conversations[key] : {};
      return { lastIncomingAt: numOr0(conv.lastIncomingAt), lastReplyAt: numOr0(conv.lastReplyAt) };
    } catch (error) {
      note(`[QQ桥] 时间行状态读取失败（${key}），只用当前时间：${shortError(error).slice(0, 120)}`);
      return {};
    }
  }

  /**
   * prompt = 原话 + 【现在】时间行（2026-12-07 补回：composePrompt 漏传 nowLine 导致
   * 模型不知道今天几号周几）+ 一体人格锚定引用 + 派发口径引用。
   * 只挂这几行，不塞上下文/记忆/人设（那些仍由 agent 用 v2 工具按需读），
   * 免得 DSH 把大段系统上下文当成主人发言记进记忆。
   * 2026-12-07 主人拍板：派发规则正文也移进关键层（persona:dispatch-rule），
   * 这里只挂 DISPATCH_REF_LINE 短引用，每轮 prompt 不再出现那段 JSON 规则原文。
   * 回退保护：启动时探过一次关键层，确认取不到就换成 DISPATCH_FALLBACK_LINE 极简兜底，
   * 保证关键层挂掉时最差只是「活儿当聊天回」，不会误派也不会吞消息。
   * textToLine 归一：数组按行拼、undefined 给空串，绝不让非字符串漏进 session/prompt。
   */
  function composePrompt(key, text) {
    // 2026-12-08 修：主人 QQ 只发一句，DSH 里却看到一大段提示词。
    // 现在正文只发主人原话；时间行/派发规则改由 systemPrompt 段注入（见 prompt-context.js），
    // 锚定行保留（它很短，且是「整个 DSH 就是我」的口径，模型需要看到）。
    const nowState = turnStateOf(key);
    const personaLine = dispatchRuleAvailable === false ? DISPATCH_FALLBACK_LINE : DISPATCH_REF_LINE;
    const rawText = String(text === undefined ? '' : text);
    const douyinHint = /douyin\.com|抖音|v\.douyin/i.test(rawText) === true
      ? '处理抖音分享的视频/图文前，查关键记忆 persona:douyin-share-rule（v2_key_get）做作者识别；作者不是本账号（四叶草）就严禁说成「我的视频/我发的」。'
      : '';
    const personaMerged = douyinHint === '' ? personaLine : (personaLine + ' ' + douyinHint);
    lastTurnState = nowState;
    // 2026-12-09 修：时间行回到消息体。systemPrompt 段（prompt-context.js）挂上了
    // 但对 QQ 唤醒装配不生效（模型仍算错日期），实测只有消息体里的时间行有效。
    // 主人原话独占正文的需求保留——时间行并入 personaLine，不与原话同段。
    return buildPrompt(textToLine(text), { nowLine: buildNowLine(nowState), anchorLine: ANCHOR_REF_LINE, personaLine: personaMerged });
  }

  /** 轮询一轮（session/wait 1 秒；老宿主回落 session/state）。 */
  async function readWaitValue(sessionId) {
    const api = await ensureDsh();
    try {
      const response = await api.callUnary('session/wait', { sessionId, timeoutMs: 1000, maxMessages: 8 });
      return unwrap(response, 'session/wait');
    } catch (error) {
      const message = shortError(error);
      if (/unknown|not.?found|unsupported|invalid server-response|404/i.test(message) === false) throw error;
      const response = await api.callUnary('session/state', { sessionId });
      const value = unwrap(response, 'session/state');
      const running = isPlainObject(value) ? value.running === true : false;
      return { reason: running ? 'timeout' : 'idle', state: value, output: { records: [] } };
    }
  }

  function stateOfWait(value) {
    if (isPlainObject(value)) {
      if (isPlainObject(value.state)) return value.state;
      if (typeof value.running === 'boolean') return value;
    }
    return {};
  }

  function recordsOf(value) {
    if (isPlainObject(value)) {
      if (isPlainObject(value.output)) {
        if (Array.isArray(value.output.records)) return value.output.records;
      }
    }
    return [];
  }

  /** session/list 的 items 数组（形状不对就给空数组）。 */
  function itemsArrayOf(value) {
    if (isPlainObject(value)) {
      if (Array.isArray(value.items)) return value.items;
    }
    return [];
  }

  /**
   * 从 wait 输出的 records 里取「本轮」assistant 文本。
   *
   * session/wait 的窗口是最近 N 条消息（maxMessages: 8），里面既有本轮回复，
   * 也有前几轮的 assistant 消息。早期实现把所有 assistant 文本全拼起来，
   * 结果每轮都重发历史内容（QQ 收到一大段旧对话）。
   * 现在只取窗口里**最后一条** assistant/message（DSH 每轮回复对应一条），
   * 同一轮的多个 text 块仍会拼在一起。
   */
  function summarizeRecords(records) {
    // 取 seq 最大的那条 assistant/message —— records 是**倒序**返回的
    // （实测 seq 105 / 91 / 77，越大越新），所以不能用「数组最后一项」。
    // 该条内部若有多个 text block，全部合并。
    let bestSeq = -1;
    let bestTexts = null;
    let fallbackTexts = null;
    for (const record of records) {
      if (!isPlainObject(record)) continue;
      const event = isPlainObject(record.event) ? record.event : null;
      if (!event) continue;
      if (event.type !== 'assistant/message') continue;
      const data = isPlainObject(event.data) ? event.data : {};
      const message = isPlainObject(data.message) ? data.message : null;
      const content = message === null ? [] : (Array.isArray(message.content) ? message.content : []);
      const texts = [];
      for (const block of content) {
        if (!isPlainObject(block)) continue;
        if (block.type !== 'text') continue;
        if (typeof block.text === 'string') texts.push(block.text);
      }
      if (texts.length === 0) continue;
      fallbackTexts = texts;
      const seq = typeof event.seq === 'number' ? event.seq : -1;
      if (seq > bestSeq) {
        bestSeq = seq;
        bestTexts = texts;
      }
    }
    const chosen = bestTexts === null ? fallbackTexts : bestTexts;
    if (chosen === null) return '';
    return chosen.join('\n').trim();
  }

  /**
   * 生效的回复等待上限（毫秒）。
   * 线上：读 channels.json（归一夹界 1~60 分钟）；注入点（冒烟）直接采信，
   * 便于用极小值在毫秒级走完真实超时路径，不改线上夹界保证。
   */
  function effectiveReplyTimeoutMs() {
    if (replyTimeoutSource !== null) {
      const injected = replyTimeoutSource();
      if (Number.isFinite(injected) === true) return injected;
      return POLL_BUDGET_MS;
    }
    return normalizeReplyTimeout(readBridgeConfig().replyTimeoutMs);
  }

  /**
   * 等满上限仍没拿到回复时，给 QQ 一句短提示（同一会话同一轮只发一次，避免刷屏）。
   * 失败不抛：超时本身已是降级路径，提示发不出去也只记日志。
   */
  async function sendTimeoutNoticeOnce(key, kind, targetId, waitState) {
    if (timeoutNotified.has(key) === true) return false;
    timeoutNotified.add(key);
    const minutes = Math.round(effectiveReplyTimeoutMs() / 60000);
    note(`[QQ桥] ${key} 等满 ${minutes} 分钟仍未拿到回复（${waitState}），发一句超时提示`);
    try {
      const sent = await sendReply(kind, targetId, REPLY_TIMEOUT_NOTICE);
      return sent === true;
    } catch (error) {
      note(`[QQ桥] ${key} 超时提示发送失败（忽略）：${shortError(error).slice(0, 120)}`);
      return false;
    }
  }

  async function pollReply(sessionId, sentAt, limitOverride, baselineSeqOverride) {
    let observedRunning = false;
    // 超时/abort 重试日志节流：同一轮最多记 3 次，避免每 2.5 秒刷屏。
    let timeoutRetryNotes = 0;
    // 回复等待上限（2026-12-04）：配置优先，兜底用常量；deadline 用生效值现算。
    // limitOverride（2026-12-04 补）：主轮次传快速回复窗口；不传=读配置（主动开口/联想保持原样）。
    const limit = Number.isFinite(limitOverride) === true ? limitOverride : effectiveReplyTimeoutMs();
    // baselineSeqOverride（2026-12-04 补）：主轮次传「投 prompt 前窗口里最大的 assistant seq」，
    // 有它就只认比它新的回复（seq 过滤取代 SETTLE_MS 的安定门，短任务不再被 20 秒安定窗拖慢）；
    // 不传或 <0 = 老路径（summarizeRecords + SETTLE_MS，主动开口/联想行为完全不变）。
    const useSeqFilter = Number.isFinite(baselineSeqOverride) === true ? baselineSeqOverride >= 0 : false;
    note(`[QQ桥] pollReply 等待上限 ${limit} 毫秒${useSeqFilter ? `（seq> ${baselineSeqOverride} 过滤）` : ''}`);
    const deadline = Date.now() + limit;
    let lastRunning = false;
    let lastValue = null;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, replyStepMs));
      let value = null;
      try {
        value = waitValueSource === null ? await readWaitValue(sessionId) : await waitValueSource(sessionId);
      } catch (error) {
        const message = shortError(error);
        if (/not.?found|session\/not-found|unknown session|no such session/i.test(message)) {
          throw new Error('会话已消失（可能被归档或删除），无法取得回复');
        }
        // 超时/abort/网络抖动：不整轮 throw，continue 让 while 重新 readWaitValue。
        // 否则底层单次 HTTP 10 秒 abort 会直接打断长任务等待，QQ 永远收不到回复。
        if (/timeout|aborted|abort|ECONNRESET|network/i.test(message)) {
          if (timeoutRetryNotes < 3) {
            timeoutRetryNotes += 1;
            note(`[QQ桥] pollReply 等待时遇到网络抖动（第 ${timeoutRetryNotes} 次，忽略重试）：${message.slice(0, 120)}`);
          }
          continue;
        }
        throw error;
      }
      lastValue = value;
      const st = stateOfWait(value);
      lastRunning = st.running === true;
      if (lastRunning) {
        observedRunning = true;
        continue;
      }
      const reason = String(isPlainObject(value) ? (value.reason === undefined ? '' : value.reason) : '');
      if (reason === 'input-required') {
        return { text: '', waitState: 'input-required' };
      }
      if (useSeqFilter === true) {
        // seq 过滤路径：只认本轮 prompt 之后产生的 assistant/message，别的轮次旧回复绝不重发。
        let hit = latestAssistantFromRecords(recordsOf(value), baselineSeqOverride);
        if (hit.found !== true) continue;
        if (looksLikeEnglishThinking(hit.text) === true) {
          if (enguardNotes < 3) {
            enguardNotes += 1;
            note(`[QQ桥] 正文护栏拦下英文思考碎片（seq ${hit.seq}），回退找上一条正常回复`);
          }
          const fallback = latestNormalAssistantFromRecords(recordsOf(value), baselineSeqOverride);
          if (fallback.found !== true) return { text: '', waitState: 'guard-empty', baselineSeq: hit.seq };
          return { text: fallback.text, waitState: 'idle', baselineSeq: fallback.seq };
        }
        // 语音漏尾复查（2026-12-09）：流式追加中的文本常停在续句标点（逗号/顿号/分号/冒号/省略号）。
        // 命中这种形状时等一个短窗口重读，取同一 seq 更长、或新 seq 且为原文延伸的文本，
        // 保证 QQ 念的是主会话最终落盘的完整文本；复查失败/异常都沿用原文本，不阻断回复。
        if (tailWaitMs > 0) {
          if (endsWithContinuationPunct(hit.text) === true) {
            await new Promise((resolve) => setTimeout(resolve, tailWaitMs));
            try {
              const again = waitValueSource === null ? await readWaitValue(sessionId) : await waitValueSource(sessionId);
              const fresh = latestAssistantFromRecords(recordsOf(again), baselineSeqOverride);
              if (fresh.found === true) {
                if (looksLikeEnglishThinking(fresh.text) === false) {
                  if (voiceTailIsExtension(hit.text, fresh.text, hit.seq, fresh.seq) === true) {
                    note(`[QQ桥] 语音漏尾复查补全（seq ${hit.seq}→${fresh.seq}，${hit.text.length}→${fresh.text.length} 字）`);
                    hit = fresh;
                  }
                }
              }
            } catch (error) {
              note(`[QQ桥] 语音漏尾复查重读失败（忽略，沿用原文本）：${shortError(error).slice(0, 120)}`);
            }
          }
        }
        return { text: hit.text, waitState: 'idle', baselineSeq: hit.seq };
      }
      if (observedRunning !== true) {
        if (Date.now() - sentAt < SETTLE_MS) continue;
      }
      const summary = summarizeRecords(recordsOf(value));
      if (summary === '') continue;
      return { text: summary, waitState: 'idle' };
    }
    const baselineSeq = lastValue === null ? -1 : maxAssistantSeqFromRecords(recordsOf(lastValue));
    return { text: '', waitState: lastRunning ? 'poll-timeout-running' : 'poll-timeout-empty', baselineSeq };
  }

  /** OneBot HTTP 发送（分条已由调用方做好；群聊带 at 段）。 */
  async function onebotSend(kind, targetId, text) {
    const cfg = readBridgeConfig();
    const httpUrl = String(cfg.httpUrl === undefined ? '' : cfg.httpUrl).replace(/\/+$/, '');
    const token = String(cfg.accessToken === undefined ? '' : cfg.accessToken);
    const segments = [];
    if (kind === 'group') {
      segments.push({ type: 'at', data: { qq: String(targetId) } });
    }
    segments.push({ type: 'text', data: { text: String(text === undefined ? '' : text) } });
    const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const params = kind === 'private'
      ? { user_id: Number(targetId), message: segments }
      : { group_id: Number(targetId), message: segments };
    const headers = { 'content-type': 'application/json', accept: 'application/json' };
    if (token !== '') headers.authorization = `Bearer ${token}`;
    const doFetch = voiceFetchImpl === null ? fetch : voiceFetchImpl;
    const res = await doFetch(`${httpUrl}/${action}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(15000),
    });
    const body = await res.json().catch(() => null);
    const okEnvelope = isPlainObject(body) ? (body.status === 'ok' ? (body.retcode === 0 ? true : false) : false) : false;
    if (!res.ok) {
      throw new Error(`OneBot ${action} 失败: HTTP ${res.status}`);
    }
    if (okEnvelope !== true) {
      const retcode = isPlainObject(body) ? String(body.retcode === undefined ? res.status : body.retcode) : String(res.status);
      throw new Error(`OneBot ${action} 失败: retcode ${retcode}`);
    }
    return body;
  }

  /* ── 语音优先回复（2026-12-04）──────────────────────────────────────────
   * 三条出站路径（正常轮次 / 主动开口 / 聊天联想）最终都走 sendReply，
   * 所以语音优先只改这一层，三条路径统一生效。
   * 契约：语音支线任何一步失败都降级回文字，绝不抛错、绝不崩主回复链路；
   * 连续 VOICE_FAIL_STREAK_LIMIT 次失败自动停用本轮语音（成功一条清零，重启桥恢复）。 */

  /** streak +1 并落日志；跨过阈值时记一句停用说明（状态视图可见，AGENTS 1.7 失败可见）。 */
  function bumpVoiceFailStreak(reason) {
    voiceFailStreak += 1;
    note(`[语音优先] 失败 ${voiceFailStreak}/${VOICE_FAIL_STREAK_LIMIT}：${reason}`);
    if (voiceFailStreak >= VOICE_FAIL_STREAK_LIMIT) {
      voiceLockNote = `连续 ${VOICE_FAIL_STREAK_LIMIT} 次语音失败，本轮语音优先已自动停用（最后一次：${reason.slice(0, 80)}）；发成功一条即恢复计数，停用状态下重启桥/DSH 恢复`;
      note(`[语音优先] ${voiceLockNote}`);
    }
  }

  /** OneBot 发语音：整段音频作为一条 record 段（SnowLuma 网关自动 SILK 转码；file 收本地绝对路径）。 */
  async function onebotSendVoice(kind, targetId, filePath) {
    const cfg = readBridgeConfig();
    const httpUrl = String(cfg.httpUrl === undefined ? '' : cfg.httpUrl).replace(/\/+$/, '');
    const token = String(cfg.accessToken === undefined ? '' : cfg.accessToken);
    const abs = path.resolve(String(filePath === undefined ? '' : filePath));
    const segment = { type: 'record', data: { file: abs } };
    const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const params = kind === 'private'
      ? { user_id: Number(targetId), message: [segment] }
      : { group_id: Number(targetId), message: [segment] };
    const headers = { 'content-type': 'application/json', accept: 'application/json' };
    if (token !== '') headers.authorization = `Bearer ${token}`;
    const doFetch = voiceFetchImpl === null ? fetch : voiceFetchImpl;
    const res = await doFetch(`${httpUrl}/${action}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(VOICE_SEND_TIMEOUT_MS),
    });
    const body = await res.json().catch(() => null);
    const okEnvelope = isPlainObject(body) ? (body.status === 'ok' ? (body.retcode === 0 ? true : false) : false) : false;
    if (!res.ok) {
      return { ok: false, code: 'VOICE_HTTP_ERROR', error: `OneBot ${action} 发语音失败: HTTP ${res.status}`, hint: '确认 SnowLuma 网关开着、OneBot HTTP 已启用' };
    }
    if (okEnvelope !== true) {
      const retcode = isPlainObject(body) ? String(body.retcode === undefined ? res.status : body.retcode) : String(res.status);
      return { ok: false, code: 'VOICE_REJECTED', error: `OneBot ${action} 发语音失败: retcode ${retcode}`, hint: '确认 QQ 已登录、音频可读；网关不支持语音时连续失败会自动停用' };
    }
    return { ok: true, code: 'SENT', error: '', hint: '' };
  }

  /**
   * 语音优先尝试。门禁顺序（任一不过 → 原样文字，不算失败）：
   *   开关关 → 文字；streak 已锁 → 文字；voice 段关/读不到 → 文字；空文本/超长 → 文字。
   * 门禁通过才计入 streak：TTS 失败 +1、OneBot 拒收 +1、成功清零。
   * 本函数绝不抛错 —— 所有异常都折成「本轮降级文字」。
   */
  /**
   * 当前心情兜底（2026-12-08）：channel 自己的 emotion 状态可能为空，
   * 而 memory-v2 心境层一直有记录 —— 取最新一条当当前心情，供语音情绪使用。
   */
  function moodFromMemoryV2() {
    try {
      // STATE_DIR = ~/.dsh/surfcore；memory-v2 在 ~/.dsh/memory-v2
      const mp = path.join(path.dirname(STATE_DIR), 'memory-v2', 'mood.jsonl');
      if (!fs.existsSync(mp)) return null;
      const rows = fs.readFileSync(mp, 'utf8').split('\n').filter(Boolean);
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        try {
          const o = JSON.parse(rows[i]);
          const moodRaw = String(o.mood === undefined ? '' : o.mood).trim();
  const m = moodRaw;
          if (m) {
      const inten = Number(o.intensity);
      return { mood: m, intensity: Number.isFinite(inten) ? inten : 0.5 };
    }
        } catch (e) { /* 坏行跳过 */ }
      }
      return null;
    } catch (e) { return null; }
  }

  async function trySendVoiceReply(kind, targetId, fullText) {
    const out = { attempted: false, sent: false, keepText: true, reason: 'disabled' };
    try {
      const cfg = readBridgeConfig();
      if (cfg.voiceReplyEnabled !== true) {
        out.reason = 'disabled';
        return out;
      }
      if (voiceFailStreak >= VOICE_FAIL_STREAK_LIMIT) {
        out.reason = 'streak-locked';
        return out;
      }
      const voiceCfg = readVoiceConfig();
      if (voiceCfg === null) {
        out.reason = 'voice-cfg-missing';
        return out;
      }
      if (voiceCfg.enabled === false) {
        out.reason = 'voice-channel-off';
        return out;
      }
      const body = String(fullText === undefined ? '' : fullText).trim();
      if (body === '') {
        out.reason = 'empty';
        return out;
      }
      if (body.length > effectiveVoiceMaxChars(cfg, voiceCfg)) {
        out.reason = 'too-long';
        return out;
      }
      // 元话降级（2026-12-09）：短句在说「语音已发/你听听」这种发送状态，
      // 念出来是一条「说语音已经发了」的语音（主人反馈的老毛病），改走文字。
      if (body.length <= 40) {
        if (/语音(条)?[^。]{0,8}(已经)?发(出|送|过|上)|发出去了|听听看?/.test(body)) {
          out.reason = 'meta-voice-text';
          return out;
        }
      }
      out.attempted = true;
      // keepText 只有显式 true 才带文字版；缺省/写 false 都是「语音成功就不发文字」（互斥默认）。
      out.keepText = cfg.voiceReplyKeepText === true;
      const synth = await synthesizeDetail({ text: body, voiceCfg, fetchImpl: voiceFetchImpl });
      if (synth.ok !== true) {
        bumpVoiceFailStreak(`TTS 合成失败（${synth.code}）：${synth.error.slice(0, 120)}`);
        out.reason = 'tts-failed';
        return out;
      }
      // 首尾静音留白（2026-12-05）：合成成功、发送失败都只影响 padding，不阻断原语音发送。
      let padPath = '';
      const sendPath = await (async () => {
        if (cfg.voicePadMs <= 0) return synth.path;
        const padded = padAudioWithSilence(synth.path, cfg.voicePadMs, { ffmpegBin });
        if (padded.ok === true) {
          if (padded.padded === true) {
            padPath = padded.path;
            return padded.path;
          }
        }
        note(`[语音留白] 加静音失败（${padded.code}），改用原音频发送：${padded.error.slice(0, 100)}`);
        return synth.path;
      })();
      let sent = null;
      try {
        sent = await onebotSendVoice(kind, targetId, sendPath);
      } catch (error) {
        sent = { ok: false, code: 'VOICE_SEND_ERROR', error: shortError(error), hint: '确认 SnowLuma 网关开着' };
      } finally {
        if (padPath !== '') {
          try { fs.unlinkSync(padPath); } catch { /* 临时文件清不掉不影响结论 */ }
        }
      }
      if (sent.ok !== true) {
        bumpVoiceFailStreak(`OneBot 发语音失败（${sent.code}）：${sent.error.slice(0, 120)}`);
        out.reason = 'send-failed';
        return out;
      }
      voiceFailStreak = 0;
      voiceLockNote = '';
      out.sent = true;
      out.reason = 'sent';
      return out;
    } catch (error) {
      bumpVoiceFailStreak(`语音优先异常：${shortError(error).slice(0, 120)}`);
      out.attempted = false;
      out.sent = false;
      out.reason = 'error';
      return out;
    }
  }

  /**
   * 语音优先统一出口（2026-12-05）：整段话先合成一条语音，短回复不再按 40 字碎切成多条语音。
   *   · voiceParts = splitVoiceChunks(整段 text, 生效上限)：<= 上限 1 段，超长按上限切 2~3 段
   *     （2026-12-06：切完做相似度去重，模型复读同一句只念第一段）；
   *   · 2026-12-06 防重发闸：同会话 VOICE_DUPE_WINDOW_MS 内同一段文本只送一次（语音/文字都不重发）；
   *   · textList（chunks / splitReply）只用于文字版，语音长度与它解耦；
   *   · 语音全发出且 keepText=false → 到此为止；keepText=true 或任一语音没发成 → 文字版兜底。
   * 拍板回复不经过这里（sendDecisionReply 单独处理，收尾语音保持独立一条）。
   */
  async function sendVoiceFirstReply(kind, targetId, text, chunks) {
    const body = String(text === undefined ? '' : text).replace(/\s+/g, ' ').trim();
    if (body === '') return false;
    const cfg = readBridgeConfig();
    const voiceCfg = readVoiceConfig();
    let voiceOn = false;
    if (cfg.voiceReplyEnabled === true) {
      if (voiceCfg !== null) {
        if (voiceCfg.enabled !== false) {
          if (voiceFailStreak < VOICE_FAIL_STREAK_LIMIT) voiceOn = true;
        }
      }
    }
    const limit = effectiveVoiceMaxChars(cfg, voiceCfg);
    const voiceParts = splitVoiceChunks(body, limit);
    let canVoice = false;
    if (voiceOn === true) {
      if (voiceParts.length > 0) canVoice = true;
    }
    const given = Array.isArray(chunks) === true ? chunks : splitReply(body);
    const textList = [];
    for (const one of given) {
      const piece = String(one === undefined ? '' : one).trim();
      if (piece !== '') textList.push(piece);
    }
    if (textList.length === 0) textList.push(body);
    if (canVoice === false) return sendTextChunks(kind, targetId, textList);
    const keepText = cfg.voiceReplyKeepText === true;
    // 2026-12-06 防重发闸（同段文本同轮只发一次语音）：窗口内这个会话刚送达过同一段文本
    // （语音或文字兜底都算）→ 整条跳过，语音文字都不再发。修「两条一样的语音」。
    const targetKey = `${kind}:${targetId}`;
    const recent = recentDeliveries.get(targetKey);
    if (recent !== undefined) {
      if (Date.now() - recent.at < VOICE_DUPE_WINDOW_MS) {
        if (recent.bare === String(body).replace(/[^\p{L}\p{N}]+/gu, '')) {
          note(`[语音优先] 同一段文本刚发过（${targetKey}），本次跳过不重发：${body.slice(0, 40)}`);
          return true;
        }
      }
    }
    let partIndex = 0;
    for (const part of voiceParts) {
      partIndex += 1;
      const voice = await trySendVoiceReply(kind, targetId, part);
      // 2026-12-06 发送日志：每次语音落一行（第 i/j 段、长度 N），两条一样的语音不再靠猜。
      if (voice.sent === true) {
        note(`[语音优先] 语音已发（${kind}:${targetId}，第 ${partIndex}/${voiceParts.length} 段，长度 ${part.length} 字）：${part.slice(0, 40)}`);
      }
      if (voice.sent !== true) {
        // 任一语音没发成 → 文字版兜底；文字真送到了也记进防重发闸（同一段文本不再第二遍）。
        const fallbackOk = await sendTextChunks(kind, targetId, textList);
        if (fallbackOk === true) {
          recentDeliveries.set(targetKey, { text: body, bare: String(body).replace(/[^\p{L}\p{N}]+/gu, ''), at: Date.now() });
        }
        return fallbackOk;
      }
    }
    if (keepText === false) {
      recentDeliveries.set(targetKey, { text: body, bare: String(body).replace(/[^\p{L}\p{N}]+/gu, ''), at: Date.now() });
      return true;
    }
    // keepText=true：语音 + 文字各一次（整段一条，不按 40 字逐条刷屏）。
    // 能走到这里说明语音已全部发出，防重发闸按语音送达时间记录。
    const textOk = await sendTextChunks(kind, targetId, [body]);
    recentDeliveries.set(targetKey, { text: body, bare: String(body).replace(/[^\p{L}\p{N}]+/gu, ''), at: Date.now() });
    return textOk;
  }

  /** 文字分条发送（原 sendReply 的循环体原样抽出来；语音降级与 keepText 都走这里）。 */
  async function sendTextChunks(kind, targetId, chunks) {
    let sentAny = false;
    for (const chunk of chunks) {
      try {
        await onebotSend(kind, targetId, chunk);
        sentAny = true;
        await new Promise((resolve) => setTimeout(resolve, 800));
      } catch (error) {
        note(`[QQ桥] 发送失败（${kind}:${targetId}）：${shortError(error).slice(0, 160)}`);
        setState({ lastError: `发送失败：${shortError(error).slice(0, 160)}` });
        break;
      }
    }
    return sentAny;
  }

  /**
   * 发送回复（2026-12-04 语音优先出口；2026-12-05 改为整段一条语音）：
   *   1. 门禁通过 → 整段话合成一条语音；短回复（<= 生效上限）只发一条，不再按 40 字碎切；
   *      keepText=false（默认）→ 文字不再发，到此为止（有语音就不发文字）。
   *   2. keepText=true（设置页显式开的对照模式）或语音没发成 → 原文字分条路径兜底。
   * 文字版分条仍走 splitReply（40 字/条），与语音长度解耦。
   */
  async function sendReply(kind, targetId, text) {
    const body = String(text === undefined ? '' : text).replace(/\s+/g, ' ').trim();
    if (body === '') return false;
    return sendVoiceFirstReply(kind, targetId, body, splitReply(body));
  }

  /**
   * 工作回报专用出口（2026-12-05）：派发完成回报一律发文字，不走语音优先。
   * 背景：回报摘要常带路径/文件名/驼峰字段名/命令，TTS 念出来像读代码；
   * sendReply 的语音优先会把这种半技术文本整段合成语音（keepText=false 时文字也不发）。
   * 回报要走 sendReportReply：复用 splitReply 切条 + sendTextChunks 分条（门禁/队列/日志口径不变），
   * 只是跳过语音支线。sendReply 本身的行为（聊天/主动开口/联想）不变。
   */
  async function sendReportReply(kind, targetId, chunks) {
    const list = Array.isArray(chunks) === true ? chunks : splitReply(chunks);
    const flat = [];
    for (const one of list) {
      const piece = String(one === undefined ? '' : one).trim();
      if (piece !== '') flat.push(piece);
    }
    if (flat.length === 0) return false;
    return sendTextChunks(kind, targetId, flat);
  }

  function rememberTurn(key, patch) {
    const current = readChannels();
    const conversations = isPlainObject(current.bridgeConversations) ? current.bridgeConversations : {};
    const conv = isPlainObject(conversations[key]) ? conversations[key] : {};
    const next = { ...conv };
    for (const k of Object.keys(patch)) next[k] = patch[k];
    conversations[key] = next;
    const saved = writeChannels({ ...current, bridgeConversations: conversations });
    if (saved.ok !== true) note(`[QQ桥] 会话状态写盘失败（${key}）：${String(saved.error === undefined ? '' : saved.error)}`);
  }

  /* ── 待补发队列（2026-12-04）：快速窗口没拿到 → 登记；后台 tick 做完简化发 QQ ── */

  /**
   * 登记一条待补发。2026-12-06：同一 key 只留一条——已有的更新 baseline/queuedAt，
   * 不再 push 第二条。旧实现按 sessionId+baseline 去重，同会话不同基线两条并存，
   * 各自抓 seq 重发，是旧回复几小时后串进 QQ 的真因。
   */
  async function enqueuePendingReply({ key, kind, targetId, sessionId, baselineSeq }) {
    const list = readPendingReplies();
    const sid = String(sessionId === undefined ? '' : sessionId);
    const base = numOr0(baselineSeq);
    const targetKey = String(key === undefined ? `${kind}:${targetId}` : key);
    let found = null;
    let rest = [];
    for (const item of list) {
      if (!isPlainObject(item)) continue;
      const itemKey = String(item.key === undefined ? `${item.kind}:${item.targetId}` : item.key);
      if (itemKey === targetKey) {
        if (found === null) found = item;
        continue;
      }
      rest.push(item);
    }
    const now = Date.now();
    if (found !== null) {
      found.kind = kind;
      found.targetId = String(targetId === undefined ? '' : targetId);
      found.sessionId = sid;
      found.baselineSeq = base;
      found.queuedAt = now;
      delete found.repliedSeq;
      delete found.repliedAt;
      delete found.sendCount;
      rest.push(found);
    } else {
      rest.push({ key: targetKey, kind, targetId, sessionId: sid, baselineSeq: base, queuedAt: now });
    }
    const saved = writePendingReplies(rest);
    if (saved.ok !== true) {
      note(`[QQ桥] 待补发登记写盘失败：${String(saved.error === undefined ? '' : saved.error).slice(0, 120)}`);
      return false;
    }
    return found === null;
  }

  /** 主轮次成功发过回复后，把该会话里 baseline 更旧的 pending 清掉（旧回复已被覆盖，留着只会重发）。 */
  function dropPendingRepliesBefore(sessionId, minKeepSeq) {
    const list = readPendingReplies();
    const sid = String(sessionId === undefined ? '' : sessionId);
    const kept = list.filter((item) => {
      if (!isPlainObject(item)) return false;
      if (String(item.sessionId === undefined ? '' : item.sessionId) !== sid) return true;
      return numOr0(item.baselineSeq) >= numOr0(minKeepSeq);
    });
    if (kept.length === list.length) return 0;
    const saved = writePendingReplies(kept);
    if (saved.ok !== true) return 0;
    return list.length - kept.length;
  }

  /**
   * 发送一组简化短句（2026-12-05 修碎语音）：整段合成一条语音，短回复不再逐条各念一遍。
   * chunks 只作文字版分条；语音长度由 sendVoiceFirstReply 按生效上限决定。
   * 一条失败就停的语义保留在 sendVoiceFirstReply 的语音循环里（任一语音没发成 → 文字兜底）。
   */
  async function sendSimplifiedReply(kind, targetId, chunks) {
    const list = Array.isArray(chunks) === true ? chunks : [];
    const body = list.join('').replace(/\s+/g, ' ').trim();
    if (body === '') return false;
    try {
      return await sendVoiceFirstReply(kind, targetId, body, list);
    } catch (error) {
      note(`[QQ桥] 待补发发送失败（${kind}:${targetId}）：${shortError(error).slice(0, 120)}`);
      return false;
    }
  }

  /**
   * 拍板回复（2026-12-04）：要点只走文字、收尾只走语音，内容不重复。
   *   · points 用 sendTextChunks（不走 sendReply，避免被语音优先抢走）；
   *   · tail 用 trySendVoiceReply 发一条语音（复用现有 voice_say/onebotSendVoice 通道）；
   *   · 语音失败（没试/合成失败/发送失败/超长）→ 收尾句降级为文字，绝不静默丢；
   *   · 注入 detectVoiceImpl 时用它替代真实语音链路（冒烟用，线上不传）。
   * 返回 { sentAny, voiceSent }，供 tick 判断是否需要保留队列重试。
   */
  async function sendDecisionReply(kind, targetId, decision) {
    const result = { sentAny: false, voiceSent: false };
    const points = Array.isArray(decision.points) ? decision.points : [];
    const tail = String(decision.tail === undefined ? '' : decision.tail).trim();
    if (points.length > 0) {
      try {
        const sent = await sendTextChunks(kind, targetId, points);
        if (sent === true) result.sentAny = true;
      } catch (error) {
        note(`[QQ桥] 拍板要点发送失败（${kind}:${targetId}）：${shortError(error).slice(0, 120)}`);
      }
    }
    if (tail !== '') {
      let voice = null;
      if (detectVoiceImplFn !== null) {
        try {
          voice = await detectVoiceImplFn(kind, targetId, tail);
        } catch (error) {
          voice = { attempted: false, sent: false, reason: 'error' };
        }
      } else {
        voice = await trySendVoiceReply(kind, targetId, tail);
      }
      let voiceSent = false;
      if (isPlainObject(voice) === true) {
        if (voice.sent === true) voiceSent = true;
      }
      if (voiceSent === true) {
        result.voiceSent = true;
        result.sentAny = true;
      } else {
        // 语音失败降级为文字：收尾句单独发，不与要点重复。
        try {
          const sent = await sendTextChunks(kind, targetId, [tail]);
          if (sent === true) result.sentAny = true;
          note(`[QQ桥] 拍板收尾语音未发成（${isPlainObject(voice) ? String(voice.reason) : 'unknown'}），已降级为文字`);
        } catch (error) {
          note(`[QQ桥] 拍板收尾降级文字也失败（${kind}:${targetId}）：${shortError(error).slice(0, 120)}`);
        }
      }
    }
    return result;
  }

  /** 跨 tick 已发内容指纹：key → [{ bare, note, at }]，窗口 PENDING_REPLY_FINGERPRINT_WINDOW_MS。 */
  const recentPendingFingerprints = new Map();

  /**
   * 内容级去重（跨 tick，2026-12-06）：去标点全文相同、或前 40 字相似度 > 0.7，
   * 且距上次发送不到 5 分钟 → 视为同一句，不再补发。旧实现只在本 tick 去重，
   * 几小时后的跨 tick 重发挡不住；现在指纹带时间戳，跨 tick 也拦。
   */
  function isRecentPendingDuplicate(key, text, now) {
    const record = recentPendingFingerprints.get(key);
    if (record === undefined) return false;
    const bare = String(text === undefined ? '' : text).replace(/[^\p{L}\p{N}]+/gu, '');
    const note = String(text === undefined ? '' : text).slice(0, 40);
    const fresh = [];
    let dup = false;
    for (const seen of record) {
      if (now - seen.at > PENDING_REPLY_FINGERPRINT_WINDOW_MS) continue;
      fresh.push(seen);
      if (dup === true) continue;
      if (bare !== '') {
        if (seen.bare === bare) dup = true;
      }
      if (dup === false) {
        if (voiceSimilarity(seen.note, note) > VOICE_DUPE_SIMILARITY) dup = true;
      }
    }
    if (fresh.length === 0) recentPendingFingerprints.delete(key);
    else recentPendingFingerprints.set(key, fresh);
    return dup;
  }

  /** 记一条已发内容的指纹（跨 tick 去重与发送成功同刻落账）。 */
  function rememberPendingFingerprint(key, text, now) {
    const bare = String(text === undefined ? '' : text).replace(/[^\p{L}\p{N}]+/gu, '');
    const note = String(text === undefined ? '' : text).slice(0, 40);
    const record = recentPendingFingerprints.get(key);
    if (record === undefined) recentPendingFingerprints.set(key, [{ bare, note, at: now }]);
    else record.push({ bare, note, at: now });
  }

  /**
   * 后台补发 tick（默认 20 秒一轮；start() 起 setInterval，冒烟可直调）。
   * 遍历 pending：
   *   · 超 60 分钟没结果 → 发收尾句并移除（防无限堆积）；
   *   · 该 key 正忙（新一轮正在处理）→ 跳过留到下轮；
   *   · session/wait 查询失败（网络抖动）→ 保留，节流记日志，下轮重试；
   *   · running=false 且有 seq > 基线 的 assistant → 跨 tick 去重后简化发 QQ；
   *   · 发送成功（语音或文字兜底）→ pending 立即移除，不再跨小时盯旧回复；
   *   · 发送失败 → 保留，下轮重试（节流日志防刷屏）。
   */
  let pendingReplyRunning = false;
  let pendingTickNoteBudget = 0;
  async function runPendingReplyTick() {
    if (pendingReplyRunning) return null;
    const list = readPendingReplies();
    if (list.length === 0) return null;
    pendingReplyRunning = true;
    try {
      pendingTickNoteBudget = 2;
      const now = Date.now();
      const kept = [];
      let changed = false;
      for (const item of list) {
        if (!isPlainObject(item)) {
          changed = true;
          continue;
        }
        const sid = String(item.sessionId === undefined ? '' : item.sessionId);
        const kind = String(item.kind === undefined ? 'private' : item.kind);
        const targetId = String(item.targetId === undefined ? '' : item.targetId);
        const key = String(item.key === undefined ? `${kind}:${targetId}` : item.key);
        const queuedAt = numOr0(item.queuedAt);
        const baseline = numOr0(item.baselineSeq);
        // ① 超期：发一句收尾并移除（2026-12-06 起 pending 成功后即移除，走到这里说明一次都没发成）。
        if (queuedAt > 0) {
          if (now - queuedAt > PENDING_REPLY_MAX_AGE_MS) {
            try {
              await sendReply(kind, targetId, PENDING_REPLY_GIVEUP_NOTICE);
            } catch (error) {
              note(`[QQ桥] 待补发超期收尾发送失败（${key}，忽略）：${shortError(error).slice(0, 120)}`);
            }
            note(`[QQ桥] ${key} 待补发超过 ${Math.round(PENDING_REPLY_MAX_AGE_MS / 60000)} 分钟没结果，发收尾提示并移除`);
            changed = true;
            continue;
          }
        }
        // ② 该 key 正在处理新一轮：跳过（下轮再看），避免和新轮次抢同一会话的发送时机。
        if (busy.has(key) === true) {
          kept.push(item);
          continue;
        }
        // ③ 查 session/wait。
        let value = null;
        try {
          value = waitValueSource === null ? await readWaitValue(sid) : await waitValueSource(sid);
        } catch (error) {
          if (pendingTickNoteBudget > 0) {
            pendingTickNoteBudget -= 1;
            note(`[QQ桥] 待补发查询失败（${key}，保留下轮重试）：${shortError(error).slice(0, 120)}`);
          }
          kept.push(item);
          continue;
        }
        const st = stateOfWait(value);
        const running = st.running === true;
        if (running === true) {
          kept.push(item);
          continue;
        }
        // ④ 只认比基线更新的 assistant 回复（旧 seq 不冒充本轮结果）。
        const hit = latestAssistantFromRecords(recordsOf(value), baseline);
        if (hit.found !== true) {
          kept.push(item);
          continue;
        }
        if (looksLikeEnglishThinking(hit.text) === true) {
          const fallback = latestNormalAssistantFromRecords(recordsOf(value), baseline);
          if (fallback.found !== true) {
            if (enguardNotes < 3) {
              enguardNotes += 1;
              note(`[QQ桥] ${key} 待补发正文护栏拦下英文思考碎片（seq ${hit.seq}），没有正常回复可回退，本轮不发`);
            }
            kept.push(item);
            continue;
          }
          if (enguardNotes < 3) {
            enguardNotes += 1;
            note(`[QQ桥] ${key} 待补发正文护栏拦下英文思考碎片（seq ${hit.seq}），回退到正常回复（seq ${fallback.seq}）`);
          }
          hit.text = fallback.text;
          hit.seq = fallback.seq;
        }
        // ④b 派发标记补判（2026-12-08 QQ 三症状回归修复）：
        //   此前补发路径直接 simplifyForQQ 发 QQ，从不过 parseDispatchMarker ——
        //   长任务/慢回复超快速窗口时，对话会话回的是派发标记 JSON，被当聊天简化成
        //   兜底句发出去：活儿没派（对不上）、QQ 只收到敷衍话（敷衍）。
        //   这里补齐：标记命中就转派发链路 + 短确认，标记绝不发 QQ（与主轮次同构）。
        const pendingMarker = parseDispatchMarker(hit.text);
        if (pendingMarker !== null) {
          try {
            const svc = await ensureDispatch();
            const attempt = await svc.tryDispatch('qq', pendingMarker.text, { judged: true });
            if (attempt.dispatched === true) {
              const taskId = String(attempt.taskId === undefined ? '' : attempt.taskId);
              note(`[派发口径] ${key} 待补发补判：识别到派发标记，转派发任务 ${taskId}`);
              await sendReply(kind, targetId, pickDispatchAck(pendingMarker.text));
              rememberTurn(key, { lastReplyAt: Date.now() });
            } else {
              const why = String(attempt.reason === undefined ? '' : attempt.reason);
              note(`[派发口径] ${key} 待补发补判：标记已识别但派发未成（${why}），发兜底短句`);
              await sendReply(kind, targetId, DISPATCH_DEGRADE_NOTICE);
              rememberTurn(key, { lastReplyAt: Date.now() });
            }
          } catch (dispatchError) {
            note(`[派发口径] ${key} 待补发补判派发异常：${shortError(dispatchError).slice(0, 120)}`);
          }
          // 无论派发成败，标记都不当聊天发；pending 移除（最终结果走派发回报链路）。
          changed = true;
          continue;
        }
        // ⑤ 跨 tick 内容去重：5 分钟内相似内容只发一次，连 pending 一起移除（这条已送达）。
        if (isRecentPendingDuplicate(key, hit.text, now) === true) {
          note(`[QQ桥] ${key} 待补发内容近 5 分钟已发过（seq ${hit.seq}），移除 pending 不重发`);
          changed = true;
          continue;
        }
        // ⑥ 拍板识别：命中 → 要点文字 + 收尾语音；未命中 → 原压缩逻辑。
        const decision = detectDecisionReply(hit.text);
        let sentAny = false;
        let sentNote = '';
        if (decision.hit === true) {
          const outcome = await sendDecisionReply(kind, targetId, decision);
          sentAny = outcome.sentAny;
          sentNote = `已按拍板格式补发（${decision.points.length} 条要点文字 + ${outcome.voiceSent === true ? '收尾语音' : '收尾降级文字'}）`;
        } else {
          const chunks = simplifyForQQ(hit.text);
          sentAny = await sendSimplifiedReply(kind, targetId, chunks);
          sentNote = `已简化补发（${chunks.length} 条）`;
        }
        if (sentAny !== true) {
          if (pendingTickNoteBudget > 0) {
            pendingTickNoteBudget -= 1;
            note(`[QQ桥] 待补发发送没成功（${key}），保留队列下轮重试`);
          }
          kept.push(item);
          continue;
        }
        rememberTurn(key, { lastReplyAt: Date.now() });
        // 2026-12-06：发送成功立即移除 pending——最终结果由主轮次或新一轮正常回复处理，
        // 不让陈旧 pending 跨几小时把聊天会话的旧 assistant 消息再发一遍。
        rememberPendingFingerprint(key, hit.text, now);
        if (pendingTickNoteBudget < 2) pendingTickNoteBudget = 2;
        changed = true;
        note(`[QQ桥] ${key} 长任务补发，${sentNote}（seq ${hit.seq} > 基线 ${baseline}），pending 已移除`);
      }
      if (changed === true) {
        const saved = writePendingReplies(kept);
        if (saved.ok !== true) note(`[QQ桥] 待补发队列写盘失败：${String(saved.error === undefined ? '' : saved.error).slice(0, 120)}`);
      }
      return { checked: list.length, kept: kept.length };
    } catch (error) {
      note(`[QQ桥] 待补发 tick 异常（忽略）：${shortError(error).slice(0, 160)}`);
      return null;
    } finally {
      pendingReplyRunning = false;
    }
  }

  /* ── 主动开口（2026-12-04）：判定在 lib/qq-proactive.js，这里只做生成/发送接线 ── */

  /**
   * 生成一句主动开口的话：
   *   1. 组装带「这是你自己想开口」标注的内部短 prompt（2026-12-07 主人拍板：
   *      记忆不再注入 prompt——原文太长且都能查到，模型自己按需查 V2 记忆库）；
   *   2. session/prompt（mode:queue）→ pollReply 取回复。
   * 任何一步失败都返回空串（上层据此「不发送、不计额度」）。
   */
  async function generateProactive({ key, conv, config, idleMs }) {
    // per-key 生成锁（2026-12-04 防重复第一层）：进入生成就占住 key，无论成败
    // （含抛错）都在 finally 释放——宁可下次再生成，也不能把会话锁死。
    proactiveInFlight.add(key);
    try {
      const hours = numOr0(idleMs) / 3600e3;
      const prompt = buildProactivePrompt({ idleHours: hours });
      const { sessionId } = await ensureSessionForKey(key);
      const sentAt = Date.now();
      const api = await ensureDsh();
      const response = await api.callUnary('session/prompt', { sessionId, mode: 'queue', content: [{ type: 'text', text: prompt }] });
      const value = unwrap(response, 'session/prompt');
      const accepted = isPlainObject(value) ? value.accepted : true;
      if (accepted === false) throw new Error('session/prompt 被拒绝（会话可能刚发过请求）');
      const reply = await pollReply(sessionId, sentAt);
      if (reply.text === '') {
        note(`[主动开口] ${key} 没拿到内容（${reply.waitState}）`);
        return '';
      }
      return reply.text;
    } finally {
      proactiveInFlight.delete(key);
    }
  }

  /** 主动开口的发送：复用正常回复的分条发送（40 字/条、最多 3 条）。 */
  async function sendProactive({ key, kind, targetId, text }) {
    const ok = await sendReply(kind, targetId, text);
    if (ok === true) {
      // 与正常轮次一样记 lastReplyAt：主动说的话也算「我说过话了」。
      // lastProactiveText（2026-12-04 防重复第三层）：发成功才记这次说过的话，
      // attemptOne 发送前的 dup-text 检查靠它拦「任何路径漏网重发同一句」。
      rememberTurn(key, { lastReplyAt: Date.now(), lastProactiveText: text });
    }
    return ok === true;
  }

  const proactive = createProactiveController({
    readConfig: () => readProactiveConfig(),
    readConversations,
    remember: (key, patch) => { rememberTurn(key, patch); },
    inFlight: (key) => {
      // 只用「此刻真的在跑」的信号：busy（正在处理轮次）、mergeQueue（合并窗口里还有消息，
      // 2026-12-04 改队列收口后语义不变）、proactiveInFlight（主动开口自己的生成还在跑）。
      // turnKeys 是「投过 prompt 的 key」历史集合、从不删除，拿它判定会把该会话永久锁死，
      // 所以这里不用它（2026-12-04 实现时的实测结论）。
      if (busy.has(key)) return true;
      if (proactiveInFlight.has(key)) return true;
      return mergeQueue.has(key);
    },
    generate: generateProactive,
    send: sendProactive,
    log: note,
  });

  /* ── 聊天中联想（对话内追加一条，2026-12-04）──────────────────────────────
   * 与主动开口是**两条独立路径**：主动开口由定时器按「多久没说话」触发；
   * 这条是在正常回复已经发出之后，按概率顺着记忆再补一句。
   *
   * 关键：绝不把联想内容塞进 composePrompt（那会污染记忆，2026-12-03 修过）。
   * 这里发的是**另一条独立的 session/prompt**，取回复后**另外发一条 QQ 消息**。 */

  /** 记忆召回：不可用 / 失败都降级为空串（上层据此跳过，不硬编话题）。 */
  async function recallForChat({ key, text }) {
    try {
      const recalled = await memoryLink.buildContext({ text: text, key });
      if (typeof recalled === 'string') return recalled;
      return '';
    } catch (error) {
      note(`[聊天联想] ${key} 记忆召回失败（降级为空）：${shortError(error).slice(0, 120)}`);
      return '';
    }
  }

  /** 生成一句联想（内部 prompt → session/prompt → pollReply）。失败返回空串。 */
  async function generateChatRecall({ key, lastText, memoryContext }) {
    const prompt = buildChatRecallPrompt({ lastText, memoryContext });
    const { sessionId } = await ensureSessionForKey(key);
    const sentAt = Date.now();
    const api = await ensureDsh();
    const response = await api.callUnary('session/prompt', { sessionId, mode: 'queue', content: [{ type: 'text', text: prompt }] });
    const value = unwrap(response, 'session/prompt');
    const accepted = isPlainObject(value) ? value.accepted : true;
    if (accepted === false) throw new Error('session/prompt 被拒绝（会话可能刚发过请求）');
    const reply = await pollReply(sessionId, sentAt);
    if (reply.text === '') {
      note(`[聊天联想] ${key} 没拿到内容（${reply.waitState}）`);
      return '';
    }
    return reply.text;
  }

  /** 联想消息的发送：复用分条发送；也记 lastReplyAt（我确实说了话）。 */
  async function sendChatRecall({ key, kind, targetId, text }) {
    const ok = await sendReply(kind, targetId, text);
    if (ok === true) rememberTurn(key, { lastReplyAt: Date.now() });
    return ok === true;
  }

  const chatRecall = createChatRecallController({
    readConfig: () => readProactiveConfig(),
    readConversations,
    remember: (key, patch) => { rememberTurn(key, patch); },
    inFlight: (key) => {
      if (busy.has(key)) return true;
      // 主动开口生成进行中时不叠加联想（2026-12-04 防重复：同一时刻只发一条）。
      if (proactiveInFlight.has(key)) return true;
      return mergeQueue.has(key);
    },
    recall: recallForChat,
    generate: generateChatRecall,
    send: sendChatRecall,
    log: note,
  });

  /**
   * 主回复发出后的一次联想尝试。
   *
   * 硬要求：**绝不能**影响主链路 —— dispatchTurn 已经发完回复，这里任何异常
   * 都只落一行日志并返回 null，绝不向上抛、不重试。
   */
  async function runChatRecall({ key, kind, targetId, lastText }) {
    try {
      return await chatRecall.attemptOne({ key, kind, targetId, lastText });
    } catch (error) {
      note(`[聊天联想] ${key} 联想失败（不影响主回复）：${shortError(error).slice(0, 160)}`);
      return null;
    }
  }

  /** 手动测试（API recall-now）：忽略概率与间隔轮数，仍要求召回非空。 */
  async function triggerChatRecallNow({ key }) {
    const parts = splitConversationKey(key);
    if (parts.kind === '') {
      return { ok: false, code: 'QQ_CHAT_RECALL_KEY', error: '会话 key 认不出（要 private:123 或 group:456）', hint: '传 { action: "recall-now", key: "private:1427162657" }' };
    }
    const conv = readConversations()[key];
    const lastText = isPlainObject(conv) ? String(conv.lastText === undefined ? '' : conv.lastText) : '';
    return chatRecall.recallNow({ key, kind: parts.kind, targetId: parts.targetId, lastText });
  }

  /** 一条完整轮次：过滤 → 派发判定 → prompt → 投递 → 轮询回复 → 发回 → 情绪/记忆。 */
  async function dispatchTurn({ key, kind, targetId, text, atMe, botId, skipDispatch }) {
  /** 派发信息（2026-12-10 修：提到函数级，catch 块也要读它）。 */
  let dispatchInfo = null;
    if (busy.has(key)) {
      // 2026-12-05 追加需求：不再丢弃、也不合并——按到达顺序进队列，本轮结束后逐条接着处理。
      // 立刻回一句让他知道收到了（同一批只回一次），绝不沉默。
      void queueWhileBusy({ key, kind, targetId, text, atMe, botId }).catch((error) => {
        note('[QQ桥] ' + key + ' 入队失败：' + shortError(error).slice(0, 120));
      });
      return { skipped: true, reason: 'busy-queued', queued: true };
    }
    busy.add(key);
    // 主回复发出后要不要跑一次联想：先把「种子」记下来，等 busy 释放后再跑
    // （联想本身要再投一次 prompt，若还在 busy 里会被自己的 inFlight 判定挡掉）。
    let recallSeed = '';
    try {
      if (state.enabled !== true) return { skipped: true, reason: 'disabled' };
      const cfg = readBridgeConfig();
      const incoming = String(text === undefined ? '' : text).trim();
      if (incoming === '') return { skipped: true, reason: 'empty' };
      const verdict = shouldRespond({
        kind,
        fromId: kind === 'private' ? targetId : '',
        groupId: kind === 'group' ? targetId : '',
        atMe,
        botId,
        config: cfg,
      });
      if (verdict === false) return { skipped: true, reason: 'filtered' };
      // 对话会话只当调度台（2026-12-06 19:13 主人铁律，原话：
      // 「qq对话的会话还是在对话的会话中处理工作（头条），不要在对话的会话中工作，
      //  要让对话的会话把工作安排到绑定的工作会话中去，并告诉我已经在弄了，
      //  等工作会话处理结束，把结果放回给对话的会话，对话的会话进行总结，再通过qq告诉我，
      //  不必把处理过程告诉我，告诉我结果即可」）：
      //   ① 每条消息（含工作类）一律先投对话会话：判定交给模型，桥接不再预筛；
      //   ② 模型判为活儿时只回一行派发标记 JSON，桥接识别后走派发链路（绑定路由、回报、待补发全保留）；
      //   ③ 派发成功本轮只回一句短确认（DISPATCH_ACK），标记原文绝不发 QQ（防循环）；
      //   ④ 派发没成（开关关/绑定缺）发一句兜底短句，也不发标记原文；
      //   ⑤ 标记解析失败（text 空 / 多余文字 / 非 JSON）一律按普通聊天发出去：宁可少派不误派不吞消息；
      //   ⑥ 同一句话只派一次：behavior-runtime 指纹去重（10 分钟 TTL）+ 派发引擎任务表。
      // 2026-12-06 深夜 chatfilter 架构（主人拍板）：词表判定撤出桥接入口，**每条消息都进对话会话**，
      // 由对话会话按筛选行自判聊天还是活儿；判活儿只回一行派发标记 JSON，桥接识别后走派发链路
      // （绑定路由、回报、待补发全保留）。标记绝不发 QQ（防循环）；解析失败按聊天发（不吞消息）。
      rememberTurn(key, { lastIncomingAt: Date.now(), lastText: incoming.slice(0, 200) });
      const sentAt = Date.now();
      const { sessionId } = await ensureSessionForKey(key);
      const prompt = await composePrompt(key, incoming);
      const api = await ensureDsh();
      // 基线（2026-12-04）：投 prompt 前先记窗口里最大的 assistant seq；
      // 之后 pollReply 只认比它新的回复（seq 过滤取代 SETTLE_MS 安定门，短任务不再被拖 20 秒）。
      // 读不到（网络抖动）就给 -1，pollReply 回落老路径，行为不变只是稍慢。
      let baselineSeq = -1;
      try {
        const preValue = waitValueSource === null ? await readWaitValue(sessionId) : await waitValueSource(sessionId);
        baselineSeq = maxAssistantSeqFromRecords(recordsOf(preValue));
      } catch (error) {
        note(`[QQ桥] ${key} 基线读取失败（回落安定门路径）：${shortError(error).slice(0, 120)}`);
        baselineSeq = -1;
      }
      const response = await api.callUnary('session/prompt', { sessionId, mode: 'queue', content: [{ type: 'text', text: prompt }] });
      const value = unwrap(response, 'session/prompt');
      const accepted = isPlainObject(value) ? value.accepted : true;
      if (accepted === false) throw new Error('session/prompt 被拒绝（会话可能刚发过请求）');
      turnKeys.add(key);
      state.turns += 1;
      // 快速回复窗口（2026-12-04）：只等 quickReplyMs（默认 20 秒）。拿到就照旧立即发；
      // 没拿到不抛错不发超时提示，登记待补发，由后台 tick 在 DSH 做完后简化发 QQ。
      const quickMs = readBridgeConfig().quickReplyMs;
      const reply = await pollReply(sessionId, sentAt, quickMs, baselineSeq);
      if (reply.waitState === 'input-required') {
        await sendReply(kind, targetId, '这一步需要你确认，我在 DSH 里等你点头，先不继续。');
        return { waitState: reply.waitState };
      }
      if (reply.text === '') {
        if (reply.waitState === 'guard-empty') {
          note(`[QQ桥] ${key} 命中正文护栏但没有可回退的正常回复，本轮不发给 QQ；主人消息已记入会话，下一轮照常处理`);
          return { waitState: reply.waitState, guarded: true };
        }
        const quickTimedOut = reply.waitState === 'poll-timeout-running' ? true : (reply.waitState === 'poll-timeout-empty' ? true : false);
        if (quickTimedOut === true) {
          const enqueued = await enqueuePendingReply({ key, kind, targetId, sessionId, baselineSeq: reply.baselineSeq });
          if (enqueued === true) {
            note(`[QQ桥] ${key} 快速窗口 ${quickMs}ms 没拿到回复，已登记待补发（baseline seq ${reply.baselineSeq}），做完后台主动发`);
          } else {
            note(`[QQ桥] ${key} 快速窗口没拿到回复，待补发已登记过（去重），等后台 tick`);
          }
          // 派过任务时回执早已先行发出，这里不再重复；超窗待补发照旧登记。
          return { waitState: reply.waitState, pending: enqueued, dispatched: dispatchInfo !== null };
        }
        // 非超时类空回复：派过任务的已回过「派下去了」，没派的维持原样（不打空消息）。
        if (dispatchInfo === null) {
          note(`[QQ桥] ${key} 本轮没拿到回复（${reply.waitState}），不回复空消息`);
          setState({ lastError: `轮询超时：${reply.waitState}` });
          return { waitState: reply.waitState };
        }
        note(`[QQ桥] ${key} 本轮没拿到回复（${reply.waitState}），已派发回执先行，不重复`);
        return { waitState: reply.waitState, dispatched: true };
      }
      // chatfilter（2026-12-06）：先看是不是派发标记。是就只走派发链路 + 短确认，
      // 标记原文绝不发 QQ；解析失败（text 空 / 多余文字）一律按普通聊天发出去。
      const marker = parseDispatchMarker(reply.text);
      note(`[派发口径] ${key} 本轮标记识别：${marker === null ? '未识别（按聊天发）' : '识别到派发标记'}`);
      if (marker !== null) {
        const svc = await ensureDispatch();
        const attempt = await svc.tryDispatch('qq', marker.text, { judged: true });
        if (attempt.dispatched === true) {
          dispatchInfo = { taskId: String(attempt.taskId === undefined ? '' : attempt.taskId) };
          note(`[QQ桥] ${key} 对话会话判为活儿（标记协议），已转派发任务 ${dispatchInfo.taskId}，只回短确认`);
          try {
            // 2026-12-08：按派发任务文本挑一句确认，同类连续派发自动轮换（只换文案，不动链路）。
            await sendReply(kind, targetId, pickDispatchAck(marker.text));
            rememberTurn(key, { lastReplyAt: Date.now() });
          } catch (ackError) {
            note(`[QQ桥] ${key} 派发确认发送失败（不影响派发本身）：${shortError(ackError).slice(0, 120)}`);
          }
          return { dispatched: true, taskId: dispatchInfo.taskId, waitState: 'dispatched' };
        }
        // 标记有了但派发没成（开关关 / 绑定缺）：绝不能把标记 JSON 发 QQ，给一句兜底短句。
        note(`[QQ桥] ${key} 标记已识别但派发未成（${attempt.reason === undefined ? '' : attempt.reason}），发兜底短句`);
        try {
          await sendReply(kind, targetId, DISPATCH_DEGRADE_NOTICE);
          rememberTurn(key, { lastReplyAt: Date.now() });
        } catch (ackError) {
          note(`[QQ桥] ${key} 兜底短句发送失败（忽略）：${shortError(ackError).slice(0, 120)}`);
        }
        return { dispatched: false, waitState: 'dispatch-degraded' };
      }
      const sent = await sendReply(kind, targetId, reply.text);
      rememberTurn(key, { lastReplyAt: Date.now() });
      // seq 过滤路径知道这轮回复的 seq：把该会话里更旧的 pending 清掉（它们的回复已被覆盖）。
      if (Number.isFinite(reply.baselineSeq) === true) {
        const dropped = dropPendingRepliesBefore(sessionId, reply.baselineSeq);
        if (dropped > 0) note(`[QQ桥] ${key} 主轮次已直发（seq ${reply.baselineSeq}），顺手清掉 ${dropped} 条更旧的待补发`);
      }
      if (sent === true) recallSeed = incoming;
      // 情绪联动（autoEmotionFromText → recordEmotion；失败不拦）。
      try {
        const mood = autoEmotionFromText(reply.text);
        if (isPlainObject(mood)) {
          if (mood.mood) {
            recordEmotion({ mood: mood.mood, intensity: mood.intensity, text: reply.text.slice(0, 120), source: 'auto-turn' });
          }
        }
      } catch (error) {
        note(`[QQ桥] 情绪联动失败（忽略）：${shortError(error).slice(0, 120)}`);
      }
      // 记忆落盘（rememberChat 节流在 link 内部；失败不拦）。
      try {
        await memoryLink.rememberChat({ text: incoming, sessionId: key });
      } catch (error) {
        note(`[QQ桥] 记忆写入失败（忽略）：${shortError(error).slice(0, 120)}`);
      }
      return { sent, dispatched: dispatchInfo !== null, taskId: dispatchInfo === null ? '' : dispatchInfo.taskId };
    } catch (error) {
      const message = shortError(error).slice(0, 200);
      setState({ lastError: message });
      // 2026-12-10 修：绑定会话在 DSH 侧已失效（重启/清理）时，清掉绑定让下轮重建；否则每轮 resume failed 卡死。
      if (/resume failed|session\/not-found|unknown session|no such session/i.test(message)) {
        try {
          const staleMap = readSessionMap();
          if (staleMap[key]) {
            delete staleMap[key];
            const curCfg = readChannels();
            writeChannels({ ...curCfg, bridgeSessions: staleMap });
            note(`[QQ桥] ${key} 绑定会话已失效，已清除，下轮自动重建`);
          }
        } catch (clearError) { note(`[QQ桥] 清除失效绑定失败（忽略）：${shortError(clearError).slice(0, 100)}`); }
      }
      note(`[QQ桥] 轮次失败（${key}）：${message}`);
      // 派过任务的回执已先行发出（见派发分支），这里只记失败，不重复。
      return { error: message, dispatched: dispatchInfo !== null };
    } finally {
      busy.delete(key);
      // 超时提示去重按「轮」生效：本轮结束即清，下一轮真又超时才再提示一次。
      timeoutNotified.delete(key);
      // 2026-12-05 追加需求：本轮结束，把队列里的下一条接着处理（会话仍忙就留到下一轮）。
      void drainInboxQueue(key).catch((error) => {
        note('[QQ桥] 排队派发失败（' + key + '）：' + shortError(error).slice(0, 120));
      });
      if (recallSeed !== '') {
        // 先记轮次（供 minTurns 判定），再异步跑联想；不 await，绝不拖慢/打断主回复。
        try { chatRecall.noteTurn(key); } catch { /* 计数失败只是联想更频繁 */ }
        void runChatRecall({ key, kind, targetId, lastText: recallSeed }).catch((error) => {
          note(`[聊天联想] ${key} 异常（已忽略）：${shortError(error).slice(0, 160)}`);
        });
      }
    }
  }

  /* ── 事件合并窗口（逻辑收口在 createMergeQueue，这里只接线） ─────────────── */

  /** 500ms 轮询入口：滚动窗口（距最后一条静默满 mergeWindowMs）与硬上限判定都在队列里。 */
  function tick() {
    const flushed = mergeQueue.tick();
    // 补捞重试（2026-12-07）：上次拉取失败时每 15 秒再试一次，直到成功；成功一次即停。
    if (replayLastResult.ok === false) {
      if (Date.now() - replayLastResult.at >= REPLAY_RETRY_MS) {
        void runReplayOnce().catch((error) => {
          note('[QQ桥] 补捞重试异常（忽略）：' + shortError(error).slice(0, 120));
        });
      }
    }
    // 2026-12-05 追加需求：排队里的消息等会话真空闲再送，每轮 tick（500ms）试一次。
    // 一次只送每个 key 的一条（drainInboxQueue 内部保证），处理完 finally 再拉下一条。
    ensureInboxLoaded();
    if (inboxQueue.length > 0) {
      pruneInbox();
      const keys = [];
      for (const item of inboxQueue) {
        if (keys.includes(item.key) === false) keys.push(item.key);
      }
      for (const key of keys) {
        void drainInboxQueue(key).catch(() => { /* 单条失败不影响其它 */ });
      }
    }
    // 透传本轮合并窗口的 flush 条数（冒烟/排障用；线上调用方不读返回值，行为不变）。
    return flushed;
  }

  /* ── 主动开口定时检查 ─────────────────────────────────────────────────── */

  /**
   * 每 5 分钟一次。并发保护：上一轮还没跑完就跳过本轮（生成要等模型回复，最长 5 分钟）。
   * 2026-12-04 防重复第二层：手动 trigger（force:true）也走同一个守卫——已有 tick 在跑
   * 就返回 {ok:false, reason:'tick-in-progress'}（不排队、不等待），不再裸调控制器，
   * 杜绝「定时 tick 与手动触发并发跑同一会话」。
   * 未开启时立刻返回（几乎零开销）；任何异常只记日志，绝不抛给桥接主链路。
   */
  let proactiveRunning = false;
  async function runProactiveTick(opts = {}) {
    const o = isPlainObject(opts) ? opts : {};
    const force = o.force === true;
    if (proactiveRunning) {
      if (force === true) return { ok: false, reason: 'tick-in-progress', hint: '上一轮主动开口检查还在进行中，稍后再试' };
      return null;
    }
    if (force !== true) {
      if (readProactiveConfig().enabled !== true) return null;
    }
    proactiveRunning = true;
    try {
      return await proactive.tick({ force });
    } catch (error) {
      note(`[主动开口] 检查失败（忽略）：${shortError(error).slice(0, 160)}`);
      return null;
    } finally {
      proactiveRunning = false;
    }
  }

  /** 手动触发（API trigger-now）：忽略时间条件，复用 runProactiveTick 的并发守卫。 */
  async function triggerProactiveNow() {
    return runProactiveTick({ force: true });
  }

  /* ── 重启空窗补捞（2026-12-07）──────────────────────────────────────────
   * 桥随 DSH 重启那几秒，SnowLuma 照收消息、照落盘，但 WS 推来时没人消费 → 丢。
   * 启动时延迟一小会儿，按会话拉网关历史，用 message_id 去重后回灌 handleIncoming。
   * WS 与补捞共用同一份已见集合：每条 WS 消息也记 id，避免「先 WS 后补捞」重复。
   * 失败只记日志、水位不动，下轮 tick 重试，绝不静默吞。
   */
  let replaySeen = null;
  let replayRunning = false;
  let replayLastResult = { ok: true, at: 0, reason: '', replayed: 0, targets: 0 };
  let replayTimer = null;

  function loadReplaySeen() {
    if (replaySeen !== null) return replaySeen;
    try {
      replaySeen = readReplaySeen(readChannels());
    } catch (error) {
      note('[QQ桥] 补捞水位读取失败（按空水位起步）：' + shortError(error).slice(0, 120));
      replaySeen = {};
    }
    return replaySeen;
  }

  /** 记一条已见 message_id（WS 与补捞都走这里）；in-memory 必记，落盘失败只记日志。 */
  function markSeen(key, id) {
    let midValue = id;
    if (midValue === undefined) midValue = '';
    if (midValue === null) midValue = '';
    const mid = String(midValue).trim();
    if (mid === '') return false;
    const map = loadReplaySeen();
    if (typeof map[key] !== 'object') map[key] = [];
    if (map[key] === null) map[key] = [];
    if (map[key].indexOf(mid) >= 0) return false;
    map[key].push(mid);
    while (map[key].length > 200) map[key].shift();
    try {
      writeChannels({ ...readChannels(), ...replaySeenPatch(map) });
    } catch (error) {
      note('[QQ桥] 补捞水位写盘失败（内存已记）：' + shortError(error).slice(0, 120));
    }
    return true;
  }

  /** 补捞目标：主人私聊 + 白名单里的私聊/群。 */
  function replayTargets() {
    const cfg = readBridgeConfig();
    const out = [];
    const taken = new Set();
    const owner = String(cfg.owner === undefined ? '' : cfg.owner).trim();
    if (owner !== '') {
      const key = 'private:' + owner;
      if (taken.has(key) === false) {
        out.push({ key, kind: 'private', targetId: owner });
        taken.add(key);
      }
    }
    for (const entry of normalizeWhitelist(cfg.whitelist)) {
      const pos = entry.indexOf(':');
      if (pos < 0) continue;
      const kind = entry.slice(0, pos);
      const targetId = entry.slice(pos + 1).trim();
      if (targetId === '') continue;
      if (kind !== 'private') {
        if (kind !== 'group') continue;
      }
      if (taken.has(entry) === true) continue;
      out.push({ key: entry, kind, targetId });
      taken.add(entry);
    }
    return out;
  }

  /** 把历史条目还原成 OneBot message 事件，交给 handleIncoming 走原有白名单/合并/派发链。 */
  function replayEventOf(item, target) {
    const raw = isPlainObject(item.raw) === true ? item.raw : {};
    const message = Array.isArray(raw.message) === true ? raw.message : [];
    const event = {
      post_type: 'message',
      message_type: target.kind,
      sub_type: target.kind === 'private' ? 'friend' : 'normal',
      self_id: String(raw.self_id === undefined ? '' : raw.self_id),
      message_id: item.id,
      message,
    };
    if (target.kind === 'private') {
      event.user_id = target.targetId;
    } else {
      event.group_id = target.targetId;
      event.sender = { user_id: item.uid };
    }
    return event;
  }

  /**
   * 跑一轮补捞。返回 { ok, replayed, targets, reason }。
   * 失败（网关不可达 / retcode 非 0）不动水位，留待下一轮 tick 重试。
   */
  async function runReplayOnce(opts = {}) {
    if (replayRunning === true) return { ok: false, replayed: 0, targets: 0, reason: '上一轮还在跑' };
    const o = isPlainObject(opts) === true ? opts : {};
    const fetcher = typeof o.fetchImpl === 'function' ? o.fetchImpl : (voiceFetchImpl === null ? globalThis.fetch : voiceFetchImpl);
    const cfg = readBridgeConfig();
    const token = String(cfg.accessToken === undefined ? '' : cfg.accessToken).trim();
    const targets = Array.isArray(o.targets) === true ? o.targets : replayTargets();
    replayRunning = true;
    let replayed = 0;
    let lastReason = '';
    try {
      for (const target of targets) {
        const url = historyUrl(cfg.httpUrl, target.kind, target.targetId, REPLAY_HISTORY_LIMIT);
        const headers = { accept: 'application/json' };
        if (token !== '') headers.authorization = 'Bearer ' + token;
        let payload = null;
        try {
          const res = await fetcher(url, { method: 'GET', headers, signal: AbortSignal.timeout(8000) });
          payload = await res.json();
        } catch (error) {
          lastReason = shortError(error).slice(0, 120);
          note('[QQ桥] 补捞拉取失败（' + target.key + '，下轮重试）：' + lastReason);
          continue;
        }
        // 私聊历史只回灌对方（targetId）发的；群聊历史按 self_id 过滤掉机器人自己。
        const decodeOpts = {
          selfId: cfg.owner,
          onlyFrom: target.kind === 'private' ? target.targetId : '',
          maxAgeMs: REPLAY_MAX_AGE_MS,
        };
        const decoded = decodeHistoryMessages(payload, decodeOpts);
        if (decoded.ok === false) {
          lastReason = decoded.reason;
          note('[QQ桥] 补捞响应异常（' + target.key + '，下轮重试）：' + decoded.reason);
          continue;
        }
        const map = loadReplaySeen();
        const current = Array.isArray(map[target.key]) === true ? map[target.key] : [];
        // 已有水位：bridgeConversations.lastIncomingAt 是上一次真正消费过消息的时间。
        // 它之前的消息都处理过，静默记为已见、不回灌；空窗消息（晚于它）才补。
        let skipBefore = 0;
        try {
          const conv = readChannels().bridgeConversations;
          if (isPlainObject(conv) === true) {
            const st = conv[target.key];
            if (isPlainObject(st) === true) skipBefore = Number(st.lastIncomingAt);
          }
        } catch (error) {
          skipBefore = 0;
        }
        const picked = pickFreshMessages(decoded.list, current, { skipBefore });
        if (picked.fresh.length === 0) {
          // 水位已推进：把静默记为已见的 id 落盘，下次重启不再当新话。
          map[target.key] = picked.seen;
          try { writeChannels({ ...readChannels(), ...replaySeenPatch(map) }); } catch (error) { /* 内存已记 */ }
          continue;
        }
        note('[QQ桥] 补捞 ' + target.key + ' 空窗消息 ' + picked.fresh.length + ' 条，按序回灌');
        for (const item of picked.fresh) {
          try {
            handleIncoming(replayEventOf(item, target));
            markSeen(target.key, item.id);
            replayed += 1;
          } catch (error) {
            note('[QQ桥] 补捞回灌单条失败（' + target.key + '）：' + shortError(error).slice(0, 120));
          }
        }
      }
      const ok = lastReason === '';
      replayLastResult = { ok, at: Date.now(), reason: lastReason, replayed, targets: targets.length };
      if (replayed > 0) note('[QQ桥] 补捞完成，共回灌 ' + replayed + ' 条');
      return { ok, replayed, targets: targets.length, reason: lastReason };
    } finally {
      replayRunning = false;
    }
  }

  /** 启动后延迟一次补捞；等 WS 先连上，且不去抢启动瞬间的正常轮次。 */
  function scheduleReplay() {
    if (replayTimer !== null) return;
    replayTimer = setTimeout(() => {
      replayTimer = null;
      void runReplayOnce().catch((error) => {
        note('[QQ桥] 补捞异常（忽略，下轮重试）：' + shortError(error).slice(0, 160));
      });
    }, REPLAY_BOOT_DELAY_MS);
    if (typeof replayTimer.unref === 'function') replayTimer.unref();
  }

  /** OneBot 事件入口：只认 private/group 的 message 事件，其余忽略。 */
  function handleIncoming(event) {
    if (!isPlainObject(event)) return false;
    if (event.post_type !== 'message') return false;
    const kind = event.message_type === 'private' ? 'private' : (event.message_type === 'group' ? 'group' : '');
    // 补捞去重：WS 消息也记 id，和回灌共用一份水位，避免「先 WS 后补捞」重复投。
    if (kind !== '') {
      const incomingId = String(event.message_id === undefined ? '' : (event.message_id === null ? '' : event.message_id)).trim();
      if (incomingId !== '') {
        const inboundKey = deriveKey(kind, kind === 'private'
          ? String(event.user_id === undefined ? '' : event.user_id)
          : String(event.group_id === undefined ? '' : event.group_id));
        markSeen(inboundKey, incomingId);
      }
    }
    if (kind === '') return false;
    // 自己发的消息不处理（字符串比较，网关可能 number/string 混用）。
    const selfId = String(event.self_id === undefined ? '' : event.self_id);
    let senderId = '';
    if (kind === 'private') {
      senderId = String(event.user_id === undefined ? '' : event.user_id);
    } else {
      const sender = isPlainObject(event.sender) ? event.sender : {};
      senderId = String(sender.user_id === undefined ? '' : sender.user_id);
    }
    if (selfId !== '') {
      if (senderId === selfId) return false;
    }
    const targetId = kind === 'private' ? senderId : String(event.group_id === undefined ? '' : event.group_id);
    if (String(targetId).trim() === '') return false;
    const text = extractEventText(event);
    const atMe = kind === 'group' ? detectAtMe(event, selfId) : undefined;
    const key = deriveKey(kind, targetId);
    // 忙时 / 已有排队（2026-12-05 追加需求）：不走合并窗口，直接进 FIFO 队列。
    // 合并窗口只管**空闲时**连续到达的消息；忙时或队里有更旧的消息时走合并会把顺序搅乱。
    const busyNow = busy.has(key) === true;
    if (busyNow === true) {
      void queueWhileBusy({ key, kind, targetId, text, atMe, botId: selfId }).catch((error) => {
        note('[QQ桥] ' + key + ' 入队失败：' + shortError(error).slice(0, 120));
      });
      return true;
    }
    const hasQueued = inboxCountOf(key) > 0;
    if (hasQueued === true) {
      void queueWhileBusy({ key, kind, targetId, text, atMe, botId: selfId }).catch((error) => {
        note('[QQ桥] ' + key + ' 入队失败：' + shortError(error).slice(0, 120));
      });
      return true;
    }
    // 滚动窗口合并（2026-12-04）：每来一条就续窗（lastAt 刷新），距最后一条静默满
    // mergeWindowMs 才 flush；从第一条起算超过 mergeMaxWaitMs 强制 flush。
    // 首条计入 state.merged（沿用旧计数口径）。
    const created = mergeQueue.push({ key, kind, targetId, text, atMe, botId: selfId });
    if (created === true) state.merged += 1;
    return true;
  }

  /* ── 连接 ─────────────────────────────────────────────────────────────── */

  async function ensureOnebotBot(cfg) {
    const wsUrl = String(cfg.wsUrl === undefined ? '' : cfg.wsUrl).trim();
    const token = String(cfg.accessToken === undefined ? '' : cfg.accessToken);
    const sameBot = bot.client !== null;
    if (sameBot) {
      if (bot.wsUrl === wsUrl) {
        if (bot.accessToken === token) return bot.client;
      }
    }
    if (bot.client) {
      try { bot.client.close(1000, 'reconfigure'); } catch { /* 关不上就不管 */ }
      bot.client = null;
    }
    let mod = null;
    try {
      mod = await import('@snowluma/sdk');
    } catch (error) {
      state.sdkLoaded = false;
      throw new Error(`@snowluma/sdk 加载失败：${shortError(error).slice(0, 160)}（插件目录缺依赖，重装 dsh-channels 或把 @snowluma/sdk 装进同级 node_modules）`);
    }
    state.sdkLoaded = true;
    const Client = mod.SnowLumaWebSocketClient;
    if (typeof Client !== 'function') throw new Error('@snowluma/sdk 没有导出 SnowLumaWebSocketClient');
    const instance = new Client({ url: wsUrl, accessToken: token === '' ? undefined : token, reconnect: true });
    instance.onPrivateMessage((event) => {
      try { handleIncoming(event); } catch (error) { note(`[QQ桥] 私聊事件处理出错：${shortError(error).slice(0, 160)}`); }
    });
    instance.onGroupMessage((event) => {
      try { handleIncoming(event); } catch (error) { note(`[QQ桥] 群聊事件处理出错：${shortError(error).slice(0, 160)}`); }
    });
    instance.on('open', () => {
      setState({ connected: true, lastError: '' });
      note('[QQ桥] SnowLuma 已连接（bridge-lite）');
    });
    instance.on('close', () => {
      setState({ connected: false });
    });
    instance.on('error', (error) => {
      setState({ connected: false, lastError: shortError(error).slice(0, 200) });
    });
    bot.client = instance;
    bot.wsUrl = wsUrl;
    bot.accessToken = token;
    return instance;
  }

  /* ── 生命周期 ─────────────────────────────────────────────────────────── */

  async function start() {
    const cfg = readBridgeConfig();
    // 一次性迁移（允许读 surfcore config.json；失败留空并在状态里提示）。
    const mig = migrateAccessTokenIfMissing(cfg);
    if (mig.changed === true) {
      const current = readChannels();
      const block = { ...(isPlainObject(current.qqBridge) ? current.qqBridge : {}), accessToken: mig.token };
      const saved = writeChannels({ ...current, qqBridge: block });
      const wrote = saved.ok === true ? '（写盘成功）' : '（写盘失败，仅本次内存生效）';
      note(`[QQ桥] accessToken 已从 surfcore config.json 迁移${wrote}`);
    } else {
      if (cfg.accessToken === '') {
        if (mig.reason === 'no-candidate-file') {
          note('[QQ桥] accessToken 为空且找不到候选的 surfcore config.json（默认路径与插件自带 checkout 根都没有）：请在 Channels 设置页填入网关 accessToken');
        }
      }
    }
    const effective = readBridgeConfig();
    if (effective.enabled !== true) {
      setState({ enabled: false, connected: false });
      return { started: false, reason: 'disabled' };
    }
    if (effective.accessToken === '') {
      setState({ enabled: false, connected: false, lastError: 'accessToken 为空：请在 Channels 设置页填写（或确认迁移成功）' });
      note('[QQ桥] accessToken 为空，桥保持关闭');
      return { started: false, reason: 'no-token' };
    }
    let instance = null;
    try {
      instance = await ensureOnebotBot(effective);
    } catch (error) {
      setState({ enabled: false, connected: false, lastError: shortError(error).slice(0, 200) });
      note(`[QQ桥] 启动失败：${shortError(error).slice(0, 200)}`);
      return { started: false, reason: 'connect-failed' };
    }
    try {
      instance.connect();
    } catch (error) {
      setState({ enabled: false, connected: false, lastError: `连接失败：${shortError(error).slice(0, 160)}` });
      return { started: false, reason: 'connect-failed' };
    }
    setState({ enabled: true, lastError: '' });
    if (pollTimerRef.timer === null) {
      pollTimerRef.timer = setInterval(tick, 500);
      if (typeof pollTimerRef.timer.unref === 'function') pollTimerRef.timer.unref();
    }
    if (proactiveTimerRef.timer === null) {
      proactiveTimerRef.timer = setInterval(() => { void runProactiveTick(); }, PROACTIVE_TICK_MS);
      if (typeof proactiveTimerRef.timer.unref === 'function') proactiveTimerRef.timer.unref();
    }
    // 待补发后台 tick（2026-12-04）：DSH 做完长任务后主动发 QQ；没 pending 时秒回，零成本。
    if (pendingTimerRef.timer === null) {
      pendingTimerRef.timer = setInterval(() => { void runPendingReplyTick(); }, PENDING_REPLY_TICK_MS);
      if (typeof pendingTimerRef.timer.unref === 'function') pendingTimerRef.timer.unref();
    }
    const proactiveCfg = readProactiveConfig();
    // 派发口径关键层探测（2026-12-07 回退保护）：只探一次，失败不影响启动。
    // 取不到就把 prompt 换成极简兜底句——派发失灵可以，误派和吞消息不行。
    void probeDispatchRule();
    // 忙时收件队列（2026-12-05 追加需求）：启动即恢复落盘队列，接着处理上次没轮到的消息。
    ensureInboxLoaded();
    // 重启空窗补捞（2026-12-07）：延迟拉网关历史，补上桥断开期间丢的消息。
    scheduleReplay();
    note('[QQ桥] bridge-lite 已启动（精简版：白名单 + at 唤醒 + 记忆/情绪联动）');
    note(`[QQ桥] 忙时收件队列上限 ${INBOX_QUEUE_MAX} 条/会话（超限丢最旧），重启后自动恢复并接着处理`);
    note(`[QQ桥] 快速回复窗口 ${readBridgeConfig().quickReplyMs}ms；超窗登记待补发，后台每 ${Math.round(PENDING_REPLY_TICK_MS / 1000)} 秒查一次，做完简化发 QQ`);
    note(proactiveCfg.enabled === true
      ? `[主动开口] 已开启（静默 ${proactiveCfg.idleHours} 小时后触发，冷却 ${proactiveCfg.cooldownHours} 小时，每日上限 ${proactiveCfg.maxPerDay} 次，安静时段 ${proactiveCfg.quietStart}–${proactiveCfg.quietEnd}）`
      : '[主动开口] 未开启（设置页「主动开口」打开后生效）');
    return { started: true };
  }

  const pollTimerRef = { timer: null };
  const proactiveTimerRef = { timer: null };
  /** 待补发后台 tick 定时器（2026-12-04）：PENDING_REPLY_TICK_MS 一轮；stop() 清掉。 */
  const pendingTimerRef = { timer: null };

  function stop() {
    if (pollTimerRef.timer !== null) {
      clearInterval(pollTimerRef.timer);
      pollTimerRef.timer = null;
    }
    if (proactiveTimerRef.timer !== null) {
      clearInterval(proactiveTimerRef.timer);
      proactiveTimerRef.timer = null;
    }
    if (pendingTimerRef.timer !== null) {
      clearInterval(pendingTimerRef.timer);
      pendingTimerRef.timer = null;
    }
    if (replayTimer !== null) {
      clearTimeout(replayTimer);
      replayTimer = null;
    }
    if (bot.client) {
      try { bot.client.close(1000, 'bridge-stop'); } catch { /* 忽略 */ }
      bot.client = null;
    }
    // 语音优先的 streak 是运行时状态：桥停了就清零（重启桥 = 重新给语音机会）。
    voiceFailStreak = 0;
    voiceLockNote = '';
    setState({ enabled: false, connected: false });
    note('[QQ桥] bridge-lite 已停止');
  }

  /** 探活：WS readyState + OneBot get_login_info HTTP 探测。 */
  async function probe() {
    const cfg = readBridgeConfig();
    const result = { ok: true, ws: '', http: '', login: null, error: '' };
    const instance = bot.client;
    if (instance) {
      const ready = typeof instance.readyState === 'function' ? instance.readyState() : instance.readyState;
      if (ready === 1) result.ws = 'open';
      else result.ws = String(ready === undefined ? 'unknown' : ready);
    } else {
      result.ws = 'not-created';
    }
    try {
      const httpUrl = String(cfg.httpUrl === undefined ? '' : cfg.httpUrl).replace(/\/+$/, '');
      const token = String(cfg.accessToken === undefined ? '' : cfg.accessToken);
      const headers = { accept: 'application/json' };
      if (token !== '') headers.authorization = `Bearer ${token}`;
      const res = await fetch(`${httpUrl}/get_login_info`, { method: 'GET', headers, signal: AbortSignal.timeout(4000) });
      const body = await res.json().catch(() => null);
      const okEnvelope = isPlainObject(body) ? (body.retcode === 0 ? true : false) : false;
      if (res.ok) {
        if (okEnvelope) {
          result.http = 'ok';
          const data = isPlainObject(body.data) ? body.data : {};
          result.login = {
            userId: String(data.user_id === undefined ? '' : data.user_id),
            nickname: String(data.nickname === undefined ? '' : data.nickname),
          };
        } else {
          result.http = 'retcode 非 0';
          result.ok = false;
        }
      } else {
        result.http = `HTTP ${res.status}`;
        result.ok = false;
      }
    } catch (error) {
      result.http = 'unreachable';
      result.ok = false;
      result.error = shortError(error).slice(0, 160);
    }
    return result;
  }

  return {
    start,
    stop,
    probe,
    tick,
    handleIncoming,
    dispatchTurn,
    /** 测试钩子（2026-12-05）：冒烟里不经 start() 直跑 dispatchTurn；线上不调。 */
    __forceEnabled: () => { setState({ enabled: true }); },
    /** 回复等待上限（2026-12-04）：冒烟/排障读当前生效毫秒数。 */
    effectiveReplyTimeoutMs,
    /** 回复等待上限（2026-12-04）：冒烟用短值直接跑真实轮询路径（线上不调）。 */
    pollReplyOnce: pollReply,
    /** 超时提示去重冒烟（2026-12-04）：同一 key 连调两次，验证同轮只发一句。线上不走此入口。 */
    notifyTimeoutOnce: async (key, kind, targetId, waitState) => {
      const first = await sendTimeoutNoticeOnce(key, kind, targetId, waitState);
      const second = await sendTimeoutNoticeOnce(key, kind, targetId, waitState);
      return { first, second };
    },
    /** 语音优先出口（2026-12-04）：冒烟/调试直接驱动发送层（正常轮次/主动开口/联想都从这里走）。 */
    sendReply,
    /** 拍板回复出口（2026-12-04）：冒烟/调试直接驱动「要点文字 + 收尾语音」分工发送。 */
    sendDecisionReplyOnce: sendDecisionReply,
    /** 工作回报纯文字出口（2026-12-05）：派发回报专用，不发语音（冒烟/调试直调；线上由回报器调）。 */
    sendReportReply,
    /** 主动开口：手动触发一次（API trigger-now 用；忽略时间条件）。 */
    triggerProactiveNow,
    /** 主动开口：状态视图（配置 + 上次检查结果）。 */
    proactiveStatus: () => proactive.status(),
    /** 主动开口：跑一次定时检查（冒烟/调试直接调，不依赖定时器）。 */
    runProactiveTick,
    /** 聊天中联想：主回复后的一次尝试（冒烟/调试直接调）。 */
    runChatRecall,
    /** 聊天中联想：手动对该会话跑一次（API recall-now；忽略概率与间隔轮数）。 */
    triggerChatRecallNow,
    /** 聊天中联想：状态视图。 */
    chatRecallStatus: () => chatRecall.status(),
    /**
     * 待补发后台 tick（2026-12-04）：冒烟/调试直调；线上由 start() 的 setInterval 每 20 秒跑一次。
     * 快速窗口没拿到回复的会话在这里等 DSH 做完、简化后主动发 QQ。
     */
    runPendingReplyTick,
    /** 待补发登记（2026-12-04）：冒烟/调试直调（线上只有快速窗口超时的轮次才会调）。 */
    enqueuePendingReplyOnce: enqueuePendingReply,
    /**
     * 语音优先测试入口（POST /qq-proactive action:voice-test）：只跑 TTS 合成，
     * 返回成功/失败与文件是否存在，不真发 QQ 消息。不写 streak（手动测试不该让桥停用语音）。
     */
    voiceTest: async () => {
      const voiceCfg = readVoiceConfig();
      if (voiceCfg === null) {
        return { ok: false, code: 'VOICE_CFG_MISSING', error: 'voice 配置读不到', hint: '检查 channels.json 的 voice 段', text: '', path: '', exists: false };
      }
      const text = '语音通路测试，一切正常。';
      const r = await synthesizeDetail({ text, voiceCfg, fetchImpl: voiceFetchImpl });
      let exists = false;
      if (r.ok === true) {
        try {
          const st = fs.statSync(r.path);
          if (st.isFile() === true) {
            if (st.size > 44) exists = true;
          }
        } catch { /* 文件读不到 → exists=false，进失败分支 */ }
      }
      let ok = false;
      if (r.ok === true) {
        if (exists === true) ok = true;
      }
      return {
        ok,
        code: ok === true ? 'OK' : String(r.code ? r.code : 'FILE_MISSING'),
        error: ok === true ? '' : String(r.error ? r.error : '合成返回的文件不存在或不是有效音频'),
        hint: ok === true ? '' : String(r.hint ? r.hint : '确认 TTS 服务（8765）在跑、voice.outDir 可写'),
        text,
        path: r.path ? maskPathIn(r.path) : '',
        exists,
      };
    },
    /** 语音优先状态（设置页/排障用）。 */
    voiceStatus: () => {
      const cfg = readBridgeConfig();
      return {
        replyEnabled: cfg.voiceReplyEnabled === true,
        maxChars: cfg.voiceReplyMaxChars,
        keepText: cfg.voiceReplyKeepText === true,
        voicePadMs: cfg.voicePadMs,
        failStreak: voiceFailStreak,
        locked: voiceFailStreak >= VOICE_FAIL_STREAK_LIMIT,
        note: voiceLockNote,
      };
    },
    status: () => {
      const mc = readBridgeConfig();
      return {
        ok: true,
        enabled: state.enabled,
        connected: state.connected,
        sdkLoaded: state.sdkLoaded,
        lastError: state.lastError,
        merged: state.merged,
        turns: state.turns,
        busy: busy.size,
        sessions: sessionKeys(),
        wsUrl: bot.wsUrl,
        // 合并窗口（2026-12-04）：当前生效值 + 待合并条数（排障「为什么还没回」用）。
        mergeWindowMs: mc.mergeWindowMs,
        mergeMaxWaitMs: mc.mergeMaxWaitMs,
        replyTimeoutMs: mc.replyTimeoutMs,
        quickReplyMs: mc.quickReplyMs,
        pendingCount: mergeQueue.size(),
        busyBacklogCount: busyBacklogCountOf(),
        inboxQueueLength: inboxQueueLengthOf(),
        pendingReplies: readPendingReplies().length,
        // 重启空窗补捞状态：排障「启动后有没有补到消息」直接看这里。
        replay: { ...replayLastResult },
        proactive: proactive.status(),
        voiceReply: {
          enabled: readBridgeConfig().voiceReplyEnabled === true,
          failStreak: voiceFailStreak,
          locked: voiceFailStreak >= VOICE_FAIL_STREAK_LIMIT,
          note: voiceLockNote,
        },
      };
    },
    config: () => readBridgeConfig(),
    pendingCount: () => mergeQueue.size(),
    busyCount: () => busy.size,
    sessionKeys,
    /* ── 忙时收件队列（2026-12-05 追加需求）：冒烟/排障直接驱动，线上只经 dispatchTurn/tick ── */
    /** 队列内容快照（只读，按入队顺序）。 */
    inboxQueueSnapshot: () => {
      ensureInboxLoaded();
      return inboxQueue.map((it) => ({ ...it }));
    },
    /** 队列总条数。 */
    inboxQueueLength: () => inboxQueueLengthOf(),
    /** 某会话排队条数。 */
    inboxQueueLengthOf,
    /** 入队（含上限与落盘）。 */
    enqueueInboxOnce: enqueueInbox,
    /** 忙时入口：入队 + 立刻回一句（冒烟直接调它验证回执）。 */
    queueWhileBusyOnce: queueWhileBusy,
    /** 排空一轮（冒烟用：不等 tick，直接驱动下一条）。 */
    drainInboxQueueOnce: drainInboxQueue,
    /** 清理过期条目（冒烟用）。 */
    pruneInboxOnce: pruneInbox,
    /** 重置内存镜像（冒烟模拟重启：不清盘，只让下次读取重新从 channels.json 加载）。 */
    reloadInboxFromDisk: () => {
      inboxLoaded = false;
      inboxQueue = [];
      inboxNoticed.clear();
      draining.clear();
      return ensureInboxLoaded().length;
    },
    /* ── 重启空窗补捞（2026-12-07）：冒烟直接驱动，线上走 start() 的 scheduleReplay ── */
    /** 跑一轮补捞（可注入 fetchImpl / targets / skipBefore 断言）。 */
    runReplayOnce,
    /** 补捞接线参数（冒烟断言启动接线、重试节奏用；静态接线另由冒烟读源码断言）。 */
    replayHooks: () => ({
      bootDelayMs: REPLAY_BOOT_DELAY_MS,
      retryMs: REPLAY_RETRY_MS,
    }),
    /** 已见水位快照（只读）。 */
    replaySeenSnapshot: () => {
      const map = loadReplaySeen();
      const out = {};
      for (const key of Object.keys(map)) out[key] = map[key].slice();
      return out;
    },
    /** 重置补捞内存水位（冒烟模拟重启；不清盘）。 */
    reloadReplayFromDisk: () => {
      replaySeen = null;
      return loadReplaySeen();
    },
  };
}

/** 进程内单例（host.js / client-api.js 共用；disabled 时 start() 不建立连接）。 */
export function getQqBridge(log) {
  if (!runtime) runtime = createQqBridgeRuntime({ log });
  return runtime;
}

/** 状态快照（端点用；运行时未建时给 disabled 视图）。 */
export function bridgeStatusView() {
  if (runtime) return runtime.status();
  const cfg = readBridgeConfig();
  return {
    ok: true,
    enabled: false,
    connected: false,
    sdkLoaded: false,
    lastError: '',
    merged: 0,
    turns: 0,
    busy: 0,
    sessions: Object.keys(readSessionMap()),
    wsUrl: cfg.wsUrl,
    mergeWindowMs: cfg.mergeWindowMs,
    mergeMaxWaitMs: cfg.mergeMaxWaitMs,
    replyTimeoutMs: cfg.replyTimeoutMs,
    quickReplyMs: cfg.quickReplyMs,
    pendingCount: 0,
    busyBacklogCount: 0,
    inboxQueueLength: readInboxQueue().length,
    pendingReplies: readPendingReplies().length,
  };
}

export default {
  getQqBridge,
  createQqBridgeRuntime,
  bridgeStatusView,
  shouldRespond,
  buildPrompt,
  ONENESS_ANCHOR,
  ANCHOR_REF_LINE,
  parseDispatchMarker,
  classifyDispatchAck,
  pickDispatchAck,
  DISPATCH_ACK_POOLS,
  DISPATCH_MARKER_INSTRUCTION,
  DISPATCH_REF_LINE,
  DISPATCH_FALLBACK_LINE,
  DISPATCH_DEGRADE_NOTICE,
  splitReply,
  splitVoiceChunks,
  VOICE_CHUNK_MAX_PARTS,
  pickSession,
  buildNowLine,
  detectAtMe,
  extractEventText,
  deriveKey,
  readBridgeConfig,
  readProactiveConfig,
  normalizeWhitelist,
  normalizeMergeConfig,
  normalizeReplyTimeout,
  normalizeQuickReply,
  normalizeVoicePadMs,
  padAudioWithSilence,
  VOICE_PAD_MS_DEFAULT,
  VOICE_PAD_MS_MAX,
  simplifyForQQ,
  endsWithContinuationPunct,
  voiceTailIsExtension,
  VOICE_TAIL_SETTLE_MS,
  looksLikeEnglishThinking,
  detectDecisionReply,
  createMergeQueue,
  migrateAccessTokenIfMissing,
  bridgeConfigDefaults,
  CONTEXT_SEPARATOR,
  REPLY_TIMEOUT_NOTICE,
  REPLY_TIMEOUT_MIN_MS,
  REPLY_TIMEOUT_MAX_MS,
  QUICK_REPLY_MS,
  QUICK_REPLY_MIN_MS,
  QUICK_REPLY_MAX_MS,
  PENDING_REPLY_MAX,
  PENDING_REPLY_MAX_AGE_MS,
  PENDING_REPLY_MAX_SENDS,
  PENDING_REPLY_STALE_LOAD_MS,
  PENDING_REPLY_FINGERPRINT_WINDOW_MS,
  PENDING_REPLY_GIVEUP_NOTICE,
  SIMPLIFY_FALLBACK,
  INBOX_QUEUE_MAX,
  INBOX_QUEUE_TOTAL_MAX,
  INBOX_QUEUE_TTL_MS,
  INBOX_QUEUE_NOTICE,
};

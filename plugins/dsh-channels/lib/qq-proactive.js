/**
 * 主动开口（自动聊天）—— 判定与调度，纯逻辑层（2026-12-04）。
 *
 * ## 目标与边界
 *
 * 主人原话：「检查最后一次聊天的时间，根据与最后一次聊天时间大于多久后就触发回忆与
 * 记忆联想来触发主动聊天」。这里只做**判定 + 编排**，不碰网络、不碰 DSH、不碰 OneBot：
 * 真正的「生成一句话」「发出去」「写回 channels.json」都由调用方注入（deps），
 * 因此冒烟可以在纯内存里跑完九种条件，不碰任何真实凭据与网络。
 *
 * ## 为什么单独成文件
 *
 * qq-bridge.js 已经是 1100 多行的运行时，再塞判定逻辑会变成「改一处要读整段」的屎山。
 * 把纯函数（时间窗 / 跨午夜 / 每日计数 / 条件链）抽出来，冒烟直接 import 这个文件即可；
 * qq-bridge 只做接线（见 createProactiveController 的 deps 说明）。
 *
 * ## 失败口径（铁律 1.7）
 * 生成不到内容、发送失败、写盘失败一律**静默降级**：不抛给桥接主链路、不重试轰炸、
 * 不计当日额度（空跑不该占额度）。失败只落一行日志，并把原因放进 tick 报告里。
 *
 * ## 编码约定
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */

/* ── 常量 ─────────────────────────────────────────────────────────────────── */

/** 定时检查间隔：5 分钟（主人要求）。 */
export const PROACTIVE_TICK_MS = 5 * 60 * 1000;

/**
 * 配置默认值（channels.json 顶层 qqBridge.proactive）。
 * enabled 默认关：主动开口是「会主动发消息」的能力，必须主人自己在设置页开启。
 *
 * chatRecall*（2026-12-04）：聊天中的记忆联想找话题，复用同一段配置，不新增顶层字段。
 * 默认关、20% 概率、至少隔 3 轮——「偶尔」而不是「每轮都补一句」。
 * 光靠概率挡不住连续触发（2026-12-04 主人要求「每轮找话题做个上限，不要一直触发」），
 * 再加两道次数硬上限：chatRecallMaxPerDay 每天 2 次、chatRecallMaxPerSession 每段
 * 对话 5 次；0 = 不限，enabled 仍是总闸。判定顺序：总闸 → 两道上限 → 概率。
 */
export function proactiveDefaults() {
  return {
    enabled: false,
    idleHours: 4,
    cooldownHours: 6,
    quietStart: '23:30',
    quietEnd: '08:30',
    maxPerDay: 3,
    chatRecallEnabled: false,
    chatRecallChance: 0.2,
    chatRecallMinTurns: 3,
    chatRecallMaxPerDay: 2,
    chatRecallMaxPerSession: 5,
  };
}

/* ── 小工具 ───────────────────────────────────────────────────────────────── */

function isPlainObject(value) {
  if (value === null) return false;
  if (typeof value !== 'object') return false;
  if (Array.isArray(value)) return false;
  return true;
}

function finiteOr(value, fallback) {
  const n = Number(value);
  if (Number.isFinite(n)) return n;
  return fallback;
}

function numOr0(value) {
  const n = Number(value);
  if (Number.isFinite(n)) return n;
  return 0;
}

/** 截断（报告里给预览，不整段回显）。 */
export function clip(value, max) {
  const s = String(value === undefined ? '' : (value === null ? '' : value));
  const n = finiteOr(max, 80);
  if (s.length <= n) return s;
  return s.slice(0, n);
}

/* ── 配置归一 ─────────────────────────────────────────────────────────────── */

/** 解析 HH:MM（接受 8:30 / 08:30）→ 当天分钟数；非法返回 -1。 */
export function parseHHMM(text) {
  const raw = String(text === undefined ? '' : (text === null ? '' : text)).trim();
  const m = /^(\d{1,2}):(\d{2})$/.exec(raw);
  if (m === null) return -1;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0) return -1;
  if (h > 23) return -1;
  if (min < 0) return -1;
  if (min > 59) return -1;
  return h * 60 + min;
}

/**
 * 配置归一：缺字段补默认值，非法值回落默认值（读不到也不要崩）。
 *
 * 口径：
 *   · idleHours / cooldownHours 必须是 > 0 的有限数，否则用默认；
 *   · maxPerDay 必须是 >= 0 的整数，否则用默认；0 表示不限次数（enabled 才是总闸）；
 *   · quietStart / quietEnd 必须是合法 HH:MM，否则用默认。
 */
export function normalizeProactive(raw) {
  const out = proactiveDefaults();
  if (isPlainObject(raw) !== true) return out;
  if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled;
  const idle = finiteOr(raw.idleHours, NaN);
  if (Number.isFinite(idle)) {
    if (idle > 0) out.idleHours = idle;
  }
  const cool = finiteOr(raw.cooldownHours, NaN);
  if (Number.isFinite(cool)) {
    if (cool > 0) out.cooldownHours = cool;
  }
  const cap = finiteOr(raw.maxPerDay, NaN);
  if (Number.isFinite(cap)) {
    if (cap >= 0) out.maxPerDay = Math.floor(cap);
  }
  const qs = parseHHMM(raw.quietStart);
  if (qs >= 0) out.quietStart = String(raw.quietStart).trim();
  const qe = parseHHMM(raw.quietEnd);
  if (qe >= 0) out.quietEnd = String(raw.quietEnd).trim();
  // 聊天中联想（2026-12-04）：概率夹在 0~1，间隔轮数取 >= 0 的整数。
  if (typeof raw.chatRecallEnabled === 'boolean') out.chatRecallEnabled = raw.chatRecallEnabled;
  const chance = finiteOr(raw.chatRecallChance, NaN);
  if (Number.isFinite(chance)) {
    if (chance >= 0) {
      if (chance <= 1) out.chatRecallChance = chance;
      else out.chatRecallChance = 1;
    }
  }
  const gap = finiteOr(raw.chatRecallMinTurns, NaN);
  if (Number.isFinite(gap)) {
    if (gap >= 0) out.chatRecallMinTurns = Math.floor(gap);
  }
  // 次数硬上限（2026-12-04）：>= 0 的整数，0 表示不限；非法 / 缺失回落默认 2 / 5。
  const recallDayCap = finiteOr(raw.chatRecallMaxPerDay, NaN);
  if (Number.isFinite(recallDayCap)) {
    if (recallDayCap >= 0) out.chatRecallMaxPerDay = Math.floor(recallDayCap);
  }
  const recallSessionCap = finiteOr(raw.chatRecallMaxPerSession, NaN);
  if (Number.isFinite(recallSessionCap)) {
    if (recallSessionCap >= 0) out.chatRecallMaxPerSession = Math.floor(recallSessionCap);
  }
  return out;
}

/* ── 时间窗 ───────────────────────────────────────────────────────────────── */

/**
 * 是否落在安静时段（本地时间，北京时间）。
 *
 * 支持跨午夜：quietStart 23:30 / quietEnd 08:30 表示 [23:30, 24:00) ∪ [00:00, 08:30)。
 * start === end 视为「没有安静时段」（否则会变成全天静音，主人会以为功能坏了）。
 * 任一时刻非法 → 不静音（宁可多发一条，也别悄悄永远不发）。
 */
export function inQuietHours(now, quietStart, quietEnd) {
  const start = parseHHMM(quietStart);
  const end = parseHHMM(quietEnd);
  if (start < 0) return false;
  if (end < 0) return false;
  if (start === end) return false;
  const d = now instanceof Date ? now : new Date(finiteOr(now, Date.now()));
  const cur = d.getHours() * 60 + d.getMinutes();
  if (start < end) {
    if (cur >= start) {
      if (cur < end) return true;
    }
    return false;
  }
  // 跨午夜：晚段 [start, 24:00) 或 早段 [00:00, end)。
  if (cur >= start) return true;
  if (cur < end) return true;
  return false;
}

/** 本地日期键（跨天计数按本地日期重置）：YYYY-MM-DD。 */
export function localDayKey(now) {
  const d = now instanceof Date ? now : new Date(finiteOr(now, Date.now()));
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 当日已开口次数（proactiveDay 不是今天就归零）。 */
export function dayCountOf(conv, now) {
  const c = isPlainObject(conv) ? conv : {};
  const today = localDayKey(now);
  const storedDay = String(c.proactiveDay === undefined ? '' : (c.proactiveDay === null ? '' : c.proactiveDay));
  if (storedDay !== today) return 0;
  return Math.max(0, Math.floor(numOr0(c.proactiveCount)));
}

/** 该会话最后一次「有动静」的时刻：收 / 回 / 主动开口，取最大。 */
export function lastActivityOf(conv) {
  const c = isPlainObject(conv) ? conv : {};
  const lastIn = numOr0(c.lastIncomingAt);
  const lastReply = numOr0(c.lastReplyAt);
  const lastProactive = numOr0(c.lastProactiveAt);
  let last = lastIn;
  if (lastReply > last) last = lastReply;
  if (lastProactive > last) last = lastProactive;
  return last;
}

/** 冷却基准：上次成功开口 与 上次尝试（含失败）取最大，避免空跑每 5 分钟重试。 */
export function cooldownBaseOf(conv) {
  const c = isPlainObject(conv) ? conv : {};
  const ok = numOr0(c.lastProactiveAt);
  const attempt = numOr0(c.lastProactiveAttemptAt);
  if (attempt > ok) return attempt;
  return ok;
}

/* ── 判定 ─────────────────────────────────────────────────────────────────── */

/**
 * 单个会话的触发判定（纯函数，冒烟直接喂对象）。
 *
 * 条件（全部满足才触发）：
 *   1. config.enabled === true（force 时跳过）
 *   2. 该会话没有进行中的轮次（inFlight === false）
 *   3. 距最后动静 > idleHours（force 时跳过）
 *   4. 距上次开口（含失败尝试）> cooldownHours（force 时跳过）
 *   5. 不在安静时段（force 时跳过）
 *   6. 今日次数 < maxPerDay（force 时跳过；maxPerDay <= 0 视为不限）
 *
 * @returns {{ trigger: boolean, reason: string, lastAt: number, idleMs: number, dayCount: number }}
 */
export function decideProactive({ key, conv, config, now, inFlight, force } = {}) {
  const cfg = normalizeProactive(config);
  const at = finiteOr(now, Date.now());
  const c = isPlainObject(conv) ? conv : {};
  const lastAt = lastActivityOf(c);
  const idleMs = lastAt > 0 ? at - lastAt : 0;
  const dayCount = dayCountOf(c, at);
  const out = { trigger: false, reason: '', lastAt, idleMs, dayCount };

  // 进行中的轮次：force 也不能插队（否则会和真实回复撞同一个会话）。
  if (inFlight === true) {
    out.reason = 'in-flight';
    return out;
  }
  if (force !== true) {
    if (cfg.enabled !== true) {
      out.reason = 'disabled';
      return out;
    }
    if (lastAt <= 0) {
      // 一次都没聊过 → 不知道「多久没说话」，不主动开口（避免给陌生会话发第一条）。
      out.reason = 'no-history';
      return out;
    }
    if (idleMs <= cfg.idleHours * 3600e3) {
      out.reason = 'not-idle';
      return out;
    }
    const coolBase = cooldownBaseOf(c);
    if (coolBase > 0) {
      if (at - coolBase <= cfg.cooldownHours * 3600e3) {
        out.reason = 'cooldown';
        return out;
      }
    }
    if (inQuietHours(at, cfg.quietStart, cfg.quietEnd)) {
      out.reason = 'quiet-hours';
      return out;
    }
    if (cfg.maxPerDay > 0) {
      if (dayCount >= cfg.maxPerDay) {
        out.reason = 'daily-cap';
        return out;
      }
    }
  }
  out.trigger = true;
  out.reason = force === true ? 'forced' : 'due';
  return out;
}

/* ── 内部 prompt（标注「这是你自己想开口」，不是主人发言） ─────────────────── */

/**
 * 记忆片段注入上限（2026-12-06 放宽）：1~4 条关键片段、≤200 字。
 * 此前 2 条 / 120 字太瘦，主动开口场景下同样「记不清」；现在放宽，
 * 但绝不整段贴 V2 原文，仍带时间锚（proactiveTimeLine）与「旧记忆不代表现在」标注。
 */
export const PROMPT_MEMORY_FRAGMENT_LIMIT = 200;
export const PROMPT_MEMORY_FRAGMENT_PICKS = 4;

/**
 * 把 V2 召回块挤成 1~4 条关键片段（≤200 字）。
 * 跳过标题/心情/提示行，优先取「- 」开头的记忆条目；没有条目时取首个非空行。
 */
export function compactMemoryForPrompt(memoryContext, maxChars) {
  const raw = String(memoryContext === undefined ? '' : (memoryContext === null ? '' : memoryContext)).trim();
  if (raw === '') return '';
  const cap = Math.max(1, Math.floor(finiteOr(maxChars, PROMPT_MEMORY_FRAGMENT_LIMIT)));
  const picks = [];
  const fallback = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (t === '') continue;
    if (t.startsWith('―――')) continue;
    if (t.startsWith('当前心情')) continue;
    if (t.startsWith('另外')) continue;
    if (t.startsWith('相关记忆')) {
      const rest = t.slice(t.indexOf('：') + 1).trim();
      if (rest !== '') fallback.push(rest);
      continue;
    }
    const body = t.startsWith('- ') ? t.slice(2).trim() : t;
    if (body !== '') picks.push(body);
    if (picks.length === PROMPT_MEMORY_FRAGMENT_PICKS) break;
  }
  if (picks.length === 0) {
    for (const one of fallback) {
      picks.push(one);
      if (picks.length === PROMPT_MEMORY_FRAGMENT_PICKS) break;
    }
  }
  let out = picks.join('；');
  if (out.length > cap) out = `${out.slice(0, cap - 1)}…`;
  return out;
}

/** 当前时段措辞（本地时间/北京时间）；与 qq-bridge 的 clockPhrase 同一口径。 */
function proactiveClockPhrase(h) {
  if (h < 5) return '凌晨';
  if (h < 8) return '早上';
  if (h < 11) return '上午';
  if (h < 13) return '中午';
  if (h < 17) return '下午';
  if (h < 19) return '傍晚';
  if (h < 23) return '晚上';
  return '深夜';
}

/**
 * 【现在】行：让开口按当下时间说话，不把夜里旧记忆当成现在。
 * 2026-12-06 早上误发「快放下手机、真的晚安」后补：瘦身后 prompt 丢了时间锚点。
 * 入参 now 仅为可测；缺省用 new Date() 的本地时间（北京时间）。
 */
export function proactiveTimeLine(now) {
  const d = now instanceof Date ? now : new Date();
  const phrase = proactiveClockPhrase(d.getHours());
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const nightPhrases = ['晚上', '深夜', '凌晨'];
  const night = nightPhrases.indexOf(phrase) >= 0;
  const guide = night
    ? '夜里可以说句早点休息。'
    : '别说睡觉、晚安、放下手机，聊' + phrase + '的事。';
  return `【现在】现在是${phrase} ${hh}:${mm}（本地）。按现在这个时间说话：${guide}`;
}

/**
 * 主动开口的内部 prompt（2026-12-05 瘦身；2026-12-06 补当前时间；2026-12-07 主人拍板再砍）。
 *
 * 关键：必须明确写清「不是他发的消息」——否则模型会把这段当成主人说话，
 * 从而在回复里回答一个并不存在的问题。
 * 触发判断（沉默多久、冷却、安静时段、次数上限）全在代码层，prompt 只管
 * 「开口那一句怎么说」。
 * 2026-12-07 主人原话「大部分都是记忆里有的，直接调用记忆」：旧记忆参考段
 * 整个不贴了（12-06 的 ≤200 字压缩也不够），记忆数据一律让模型按需查 V2
 * 记忆库；骨架只剩身份标注 + 时间行 + 查库指引，全文 ≈ 110 字。
 * memoryContext 参数不再使用（签名保留兼容旧调用，传了也忽略）。
 */
export function buildProactivePrompt({ idleHours, now } = {}) {
  const lines = [];
  lines.push('（系统提示：这是你自己想主动找他，不是他发的消息。');
  lines.push(proactiveTimeLine(now));
  lines.push('只输出你要说的那句话本身：不写你在想什么、不说发过没发过、不解释为什么开口、不用括号括住说明；');
  lines.push('说一句短的，别提这条提示本身；');
  lines.push('需要背景就自己去 V2 记忆库查。）');
  return lines.join('\n');
}

/* ── 内部独白闸门（2026-12-07 主人实测「把想法都发过来了」）─────────────────
 *
 * 现象：主动开口发出去的是「下午那句去瞅瞅头条数据已经发出并回读确认了。这个提醒
 * 重复触发，不能追着刷第二条，只能安静待着，等数据真看完或者他回话再说。」
 * —— 那是「该不该发、已经发过、不能重复」的决策过程，不是要对主人说的话。
 *
 * 修法：prompt 里加硬约束（治源头），发送前再加一道闸门（兜底）。主动开口本身
 * 是可选行为，丢一条无所谓；把独白发出去才是事故（铁律 1.7：宁可少开口）。
 */

/** 内部独白特征词：命中任意一个，整条丢弃不发。 */
export const PROACTIVE_MONOLOGUE_MARKS = [
  '提醒重复触发',
  '重复触发',
  '已发出',
  '已回读',
  '回读确认',
  '不能追着刷',
  '追着刷',
  '只能安静待着',
  '安静待着',
  '这个提醒',
  '该不该',
  '已经发过',
  '等数据',
  '按规则',
  '所以不发',
  '这个判断',
  '我的判断',
  '不发送',
];

/** 括注对：中英文圆括号 + 方括号 + 方头括号。 */
const ASIDE_PAIRS = [
  ['（', '）'],
  ['(', ')'],
  ['【', '】'],
  ['[', ']'],
];

/**
 * 剥掉首尾的括号括注（中英文）。模型常把说明写成「（刚想起来）你吃饭没」，
 * 这种说明本身不该出现在消息里。
 */
export function stripProactiveAsides(text) {
  let s = String(text === undefined ? '' : (text === null ? '' : text)).trim();
  let changed = true;
  while (changed === true) {
    changed = false;
    for (const pair of ASIDE_PAIRS) {
      const open = pair[0];
      const close = pair[1];
      if (s.charAt(0) === open) {
        const head = s.indexOf(close);
        if (head > 0) {
          s = s.slice(head + 1).trim();
          changed = true;
        }
      }
      if (s.length > 0) {
        const tail = s.charAt(s.length - 1);
        if (tail === close) {
          const at = s.lastIndexOf(open);
          if (at >= 0) {
            s = s.slice(0, at).trim();
            changed = true;
          }
        }
      }
    }
  }
  return s.trim();
}

/**
 * 主动开口发送前的清洗 + 校验（纯函数，冒烟直接测）。
 *
 * 返回 { text, blocked, reason }：
 *   · blocked=true  → 整条不发（reason 说明原因，调用方记日志）
 *   · blocked=false → text 是剥掉括注后要发的正文
 */
export function cleanProactiveText(text) {
  const raw = String(text === undefined ? '' : (text === null ? '' : text)).trim();
  const stripped = stripProactiveAsides(raw);
  if (stripped === '') {
    return { text: '', blocked: true, reason: 'empty-after-strip' };
  }
  // 特征词查原文：连「（刚发过一遍）」这种括注里的独白也算泄漏。
  for (const mark of PROACTIVE_MONOLOGUE_MARKS) {
    if (raw.includes(mark) === true) {
      return { text: stripped, blocked: true, reason: `monologue:${mark}` };
    }
  }
  return { text: stripped, blocked: false, reason: '' };
}

/* ── 聊天中联想（对话内追加一条，2026-12-04） ─────────────────────────────── */

/**
 * 「跳过」的标记：内部 prompt 让模型不想说时只回一个短横线。
 * 只要回复里去掉空白与常见包装后等于它（或空），就当作「不发送」。
 */
export const CHAT_RECALL_SKIP = '-';

/** 去掉包裹用的引号/括号/句末标点，用于判定「这就是个跳过标记」。 */
function bareMarker(text) {
  let s = String(text === undefined ? '' : (text === null ? '' : text)).trim();
  s = s.replace(/^[「『"'“”‘’（(【\[]+/, '');
  s = s.replace(/[」』"'“”‘’）)】\]]+$/, '');
  s = s.replace(/[。．.，,！!~～\s]+$/g, '');
  return s.trim();
}

/**
 * 这一句该不该发出去？
 *
 * 拒绝口径（宁可少发，不要发一句「好」「嗯」来凑）：
 *   · 空串 / 只有标点 → 不发
 *   · 等于跳过标记（-、—、无、跳过、算了）→ 不发
 *   · 明显是拒绝/自我说明（不想说、跳过、没什么可说、这段是系统提示…）→ 不发
 *   · 纯英文占位（none / skip / null）→ 不发
 */
export function shouldSendChatRecall(text) {
  const raw = String(text === undefined ? '' : (text === null ? '' : text)).trim();
  if (raw === '') return false;
  const bare = bareMarker(raw);
  if (bare === '') return false;
  const marks = ['-', '--', '—', '——', '无', '没有', '跳过', '算了', '不说', '不想说'];
  for (const mark of marks) {
    if (bare === mark) return false;
  }
  const lower = bare.toLowerCase();
  const placeholders = ['none', 'skip', 'null', 'n/a', 'na', 'no'];
  for (const one of placeholders) {
    if (lower === one) return false;
  }
  // 模型把「我该不该说」的想法写出来了：不是要发的话。
  const refusals = ['不想说', '没什么可说', '没什么好说', '跳过', '这不合适', '就不说了'];
  for (const one of refusals) {
    if (bare.includes(one)) return false;
  }
  if (/^（?系统提示/.test(bare)) return false;
  return true;
}

/* ── 联想的次数上限（2026-12-04：光靠概率会连续触发，加两道硬上限） ───────── */

/**
 * 「一段对话」的切分阈值：距主人上次消息（lastIncomingAt）超过 30 分钟，
 * 视为新的一段对话，段计数归零（主人要求）。
 */
export const CHAT_RECALL_SESSION_GAP_MS = 30 * 60 * 1000;

/** 今日已联想次数（chatRecallDay 不是今天就按 0 算：跨天自动重置）。 */
export function chatRecallDayCountOf(conv, now) {
  const c = isPlainObject(conv) ? conv : {};
  const today = localDayKey(now);
  const storedDay = String(c.chatRecallDay === undefined ? '' : (c.chatRecallDay === null ? '' : c.chatRecallDay));
  if (storedDay !== today) return 0;
  return Math.max(0, Math.floor(numOr0(c.chatRecallDayCount)));
}

/** 本段对话已联想次数（距主人上次消息超过 30 分钟 → 新一段，按 0 算）。 */
export function chatRecallSessionCountOf(conv, now) {
  const c = isPlainObject(conv) ? conv : {};
  const count = Math.max(0, Math.floor(numOr0(c.chatRecallSessionCount)));
  const lastIn = numOr0(c.lastIncomingAt);
  if (lastIn <= 0) return count;
  const at = finiteOr(now, Date.now());
  if (at - lastIn > CHAT_RECALL_SESSION_GAP_MS) return 0;
  return count;
}

/**
 * 聊天中联想的判定（纯函数）。
 *
 * 条件（按序检查，全部满足才联想）：
 *   1. config.chatRecallEnabled === true（总闸，始终最先看）
 *   2. 该会话不在轮次中（inFlight === false）
 *   3. 今日次数 < chatRecallMaxPerDay（0 = 不限）—— 硬上限，概率再高也不触发
 *   4. 本段对话次数 < chatRecallMaxPerSession（0 = 不限）—— 同上
 *   5. 随机命中（rand < chatRecallChance；chance <= 0 直接不联想）
 *   6. 距上次联想 >= chatRecallMinTurns 轮（用 turnCount - lastChatRecallTurn 算）
 *
 * 上限计数带惰性重置：chatRecallDay 不是今天就按 0 算（跨天重置）；距主人上次
 * 消息超过 30 分钟段计数按 0 算（新一段对话）。真正的写回发生在联想成功后
 * （两个计数各 +1，见 attemptOne），被上限挡住的轮次不计数。
 *
 * @param {{ conv: object, config: object, inFlight: boolean, rand: number, force: boolean, now: number }} input
 * @returns {{ trigger: boolean, reason: string, turnGap: number, dayCount: number, sessionCount: number }}
 */
export function decideChatRecall(input = {}) {
  const i = isPlainObject(input) ? input : {};
  const cfg = normalizeProactive(i.config);
  const conv = isPlainObject(i.conv) ? i.conv : {};
  const at = finiteOr(i.now, Date.now());
  const turns = Math.max(0, Math.floor(numOr0(conv.turnCount)));
  const lastTurn = Math.max(0, Math.floor(numOr0(conv.lastChatRecallTurn)));
  const turnGap = lastTurn <= 0 ? turns : turns - lastTurn;
  const dayCount = chatRecallDayCountOf(conv, at);
  const sessionCount = chatRecallSessionCountOf(conv, at);
  const out = { trigger: false, reason: '', turnGap, dayCount, sessionCount };
  if (i.inFlight === true) {
    out.reason = 'in-flight';
    return out;
  }
  if (i.force !== true) {
    if (cfg.chatRecallEnabled !== true) {
      out.reason = 'disabled';
      return out;
    }
    // 两道次数上限先于概率（2026-12-04 主人要求）：任一到达就不再触发。
    if (cfg.chatRecallMaxPerDay > 0) {
      if (dayCount >= cfg.chatRecallMaxPerDay) {
        out.reason = 'max-per-day';
        return out;
      }
    }
    if (cfg.chatRecallMaxPerSession > 0) {
      if (sessionCount >= cfg.chatRecallMaxPerSession) {
        out.reason = 'max-per-session';
        return out;
      }
    }
    if (cfg.chatRecallChance <= 0) {
      out.reason = 'chance-zero';
      return out;
    }
    if (cfg.chatRecallMinTurns > 0) {
      if (lastTurn > 0) {
        if (turnGap < cfg.chatRecallMinTurns) {
          out.reason = 'min-turns';
          return out;
        }
      }
    }
    const r = finiteOr(i.rand, NaN);
    if (Number.isFinite(r)) {
      if (r >= cfg.chatRecallChance) {
        out.reason = 'miss';
        return out;
      }
    }
  }
  out.trigger = true;
  out.reason = i.force === true ? 'forced' : 'hit';
  return out;
}

/**
 * 聊天中联想的内部 prompt。
 *
 * 与主动开口的关键区别：这段**不塞进 composePrompt**，它是一次独立的 session/prompt，
 * 发完单独取回复、单独发一条消息。composePrompt 仍然是纯原话（2026-12-03 修复不能被破坏）。
 *
 * 必须写清「这是给你自己看的，不是主人说的话」，否则模型会把它当主人发言回答。
 * 2026-12-05 瘦身：记忆同样只放关键片段，要更多自己查 V2 记忆库。
 * 2026-12-06 晚放宽：片段上限 ≤200 字、最多四条（compactMemoryForPrompt 统一口径）。
 */
export function buildChatRecallPrompt({ lastText, memoryContext } = {}) {
  const said = clip(String(lastText === undefined ? '' : (lastText === null ? '' : lastText)).replace(/\s+/g, ' ').trim(), 120);
  const memory = compactMemoryForPrompt(memoryContext);
  const lines = [];
  lines.push('（系统提示：这段是给你自己看的，不是主人说的话。');
  if (said !== '') lines.push(`刚才聊到：${said}`);
  if (memory !== '') lines.push(`相关记忆：${memory}`);
  lines.push('需要背景就自己去 V2 记忆库查。');
  lines.push(`想补一句就说一句短的；不想说就只回复一个「${CHAT_RECALL_SKIP}」，什么都别发。）`);
  return lines.join('\n');
}

/* ── key 解析（private:123 / group:456） ──────────────────────────────────── */

/** 'private:123' → { kind:'private', targetId:'123' }；认不出给空 kind。 */
export function splitConversationKey(key) {
  const raw = String(key === undefined ? '' : (key === null ? '' : key)).trim();
  const idx = raw.indexOf(':');
  if (idx <= 0) return { kind: '', targetId: '' };
  const kind = raw.slice(0, idx).trim();
  const targetId = raw.slice(idx + 1).trim();
  if (kind !== 'private') {
    if (kind !== 'group') return { kind: '', targetId: '' };
  }
  if (targetId === '') return { kind: '', targetId: '' };
  return { kind, targetId };
}

/* ── 控制器（依赖全注入，冒烟纯内存） ─────────────────────────────────────── */

/**
 * 聊天中联想的控制器（2026-12-04）。
 *
 * 与 createProactiveController 的分工：那个是「主人很久没说话 → 主动开口」的定时路径，
 * 这个是「刚正常回完一句 → 偶尔顺着记忆再补一句」的对话内路径。两者共用
 * channels.json 的 qqBridge.proactive 配置段，但判定与记账互不影响。
 *
 * deps：
 *   readConfig()        → qqBridge.proactive 原始对象
 *   readConversations() → bridgeConversations（key → 会话状态）
 *   remember(key, patch) → 写回会话状态（复用 rememberTurn；只并字段、不覆盖）
 *   inFlight(key)       → 该会话是否还在轮次中
 *   recall({ key, text }) → 记忆召回文本（异步；空串=没有可用记忆）
 *   generate({ key, kind, targetId, conv, config, lastText, memoryContext }) → 文本（异步）
 *   send({ key, kind, targetId, text }) → 是否发出（异步布尔）
 *   rand()              → 0~1 随机数（测试注入确定值）
 *   log(msg)
 *   nowFn()
 */
export function createChatRecallController(deps = {}) {
  const d = isPlainObject(deps) ? deps : {};
  const log = typeof d.log === 'function' ? d.log : () => {};
  const nowFn = typeof d.nowFn === 'function' ? d.nowFn : () => Date.now();
  const readConfig = typeof d.readConfig === 'function' ? d.readConfig : () => ({});
  const readConversations = typeof d.readConversations === 'function' ? d.readConversations : () => ({});
  const remember = typeof d.remember === 'function' ? d.remember : () => {};
  const inFlight = typeof d.inFlight === 'function' ? d.inFlight : () => false;
  const recall = typeof d.recall === 'function' ? d.recall : null;
  const generate = typeof d.generate === 'function' ? d.generate : null;
  const send = typeof d.send === 'function' ? d.send : null;
  const rand = typeof d.rand === 'function' ? d.rand : () => Math.random();

  let lastReport = null;

  function configOf() {
    try {
      return normalizeProactive(readConfig());
    } catch {
      return proactiveDefaults();
    }
  }

  function convOf(key) {
    try {
      const all = readConversations();
      if (isPlainObject(all)) {
        if (isPlainObject(all[key])) return all[key];
      }
      return {};
    } catch {
      return {};
    }
  }

  /**
   * 对一个会话跑一次联想（在正常回复已经发出之后调用）。
   *
   * 任何一步失败都**不抛**：返回 { sent:false, reason }，调用方（dispatchTurn）
   * 已经发完主回复，这里绝不能让主链路出现异常。
   */
  async function attemptOne({ key, kind, targetId, lastText, force, config, now }) {
    const result = { key, sent: false, reason: '', preview: '', skipped: false };
    // 调用方没显式传 config（例如桥接在 dispatchTurn 的 finally 里直接调）时，
    // 必须自己读一次配置——否则归一后成了「全默认=关闭」，功能会静默失效。
    const cfg = isPlainObject(config) ? normalizeProactive(config) : configOf();
    const at = Number.isFinite(Number(now)) ? Number(now) : nowFn();
    const conv = convOf(key);
    let busyNow = false;
    try { busyNow = inFlight(key) === true; } catch { busyNow = false; }
    const verdict = decideChatRecall({
      conv,
      config: cfg,
      inFlight: busyNow,
      rand: rand(),
      force,
      now: at,
    });
    if (verdict.trigger !== true) {
      result.reason = verdict.reason;
      result.skipped = true;
      return result;
    }
    if (recall === null) {
      result.reason = 'no-recaller';
      return result;
    }
    let memoryContext = '';
    try {
      const recalled = await recall({ key, text: lastText });
      if (typeof recalled === 'string') memoryContext = recalled.trim();
    } catch (error) {
      const msg = error === undefined ? '' : (error.message === undefined ? error : error.message);
      log(`[聊天联想] ${key} 记忆召回失败（跳过）：${clip(msg, 140)}`);
      result.reason = 'recall-failed';
      return result;
    }
    if (memoryContext === '') {
      // 召回为空 → 不硬编话题（需求第 3 条），也不动 prompt。
      result.reason = 'no-memory';
      return result;
    }
    if (generate === null) {
      result.reason = 'no-generator';
      return result;
    }
    let text = '';
    try {
      const produced = await generate({ key, kind, targetId, conv, config, lastText, memoryContext });
      if (typeof produced === 'string') text = produced;
      else if (isPlainObject(produced)) {
        if (typeof produced.text === 'string') text = produced.text;
      }
    } catch (error) {
      const msg = error === undefined ? '' : (error.message === undefined ? error : error.message);
      log(`[聊天联想] ${key} 生成失败（不发送）：${clip(msg, 140)}`);
      result.reason = 'generate-failed';
      return result;
    }
    const candidate = String(text === undefined ? '' : (text === null ? '' : text)).trim();
    if (shouldSendChatRecall(candidate) !== true) {
      // 空 / 「-」/ 明显拒绝：不发、不计数（否则会连着一串「嗯」）。
      log(`[聊天联想] ${key} 这轮没内容（${candidate === '' ? 'empty' : 'declined'}），不发送`);
      result.reason = candidate === '' ? 'empty-reply' : 'declined';
      return result;
    }
    if (send === null) {
      result.reason = 'no-sender';
      return result;
    }
    let sentOk = false;
    try {
      sentOk = (await send({ key, kind, targetId, text: candidate })) === true;
    } catch (error) {
      const msg = error === undefined ? '' : (error.message === undefined ? error : error.message);
      log(`[聊天联想] ${key} 发送失败：${clip(msg, 140)}`);
      sentOk = false;
    }
    if (sentOk !== true) {
      result.reason = 'send-failed';
      return result;
    }
    const turns = Math.max(0, Math.floor(numOr0(conv.turnCount)));
    try {
      // 只并这几项：不动 lastIncomingAt / lastText / proactive* 等已有字段。
      remember(key, {
        lastChatRecallAt: at,
        lastChatRecallTurn: turns,
        chatRecallCount: Math.floor(numOr0(conv.chatRecallCount)) + 1,
        // 两道次数上限的计数（惰性重置在这里一并生效：跨天 / 超 30 分钟按 0 起算再 +1）。
        chatRecallDay: localDayKey(at),
        chatRecallDayCount: chatRecallDayCountOf(conv, at) + 1,
        chatRecallSessionCount: chatRecallSessionCountOf(conv, at) + 1,
      });
    } catch (error) {
      const msg = error === undefined ? '' : (error.message === undefined ? error : error.message);
      log(`[聊天联想] ${key} 记账失败（消息已发出）：${clip(msg, 120)}`);
    }
    log(`[聊天联想] ${key} 已追加一条联想（第 ${turns} 轮）`);
    result.sent = true;
    result.reason = 'sent';
    result.preview = clip(candidate, 80);
    return result;
  }

  /** 会话轮次 +1（正常回复发出后由桥接调用），供 minTurns 判定用。 */
  function noteTurn(key) {
    const conv = convOf(key);
    const turns = Math.max(0, Math.floor(numOr0(conv.turnCount))) + 1;
    try {
      remember(key, { turnCount: turns });
    } catch {
      // 计数写不进去只是让联想更频繁一点，不该影响主链路。
    }
    return turns;
  }

  function status() {
    const report = lastReport;
    return {
      ok: true,
      config: configOf(),
      lastAt: report === null ? 0 : numOr0(report.at),
      lastSent: report === null ? 0 : (report.sent === true ? 1 : 0),
      lastReason: report === null ? '' : String(report.reason === undefined ? '' : report.reason),
    };
  }

  /**
   * 手动跑一次（API recall-now）：忽略概率、间隔轮数与两道次数上限（明确的人为
   * 动作，成功后计数照加），仍然跳过进行中的会话、仍然要求召回非空
   * （否则只会得到一句硬编的话题）。
   */
  async function recallNow({ key, kind, targetId, lastText } = {}) {
    const now = nowFn();
    const config = configOf();
    const one = await attemptOne({ key, kind, targetId, lastText, force: true, config, now });
    const report = {
      ok: true,
      forced: true,
      at: now,
      sent: one.sent === true,
      reason: one.reason,
      preview: one.preview,
    };
    lastReport = report;
    return report;
  }

  return { attemptOne, recallNow, noteTurn, status, config: configOf };
}

/**
 * 主动开口控制器。
 *
 * deps：
 *   readConfig()            → channels.json 的 qqBridge.proactive 原始对象
 *   readConversations()     → bridgeConversations 对象（key → 会话状态）
 *   remember(key, patch)    → 写回会话状态（复用桥接的 rememberTurn）
 *   inFlight(key)           → 该会话是否有进行中的轮次
 *   generate({key,kind,targetId,conv,config,idleMs}) → 文本（异步；空串=没生成）
 *   send({key,kind,targetId,text})                   → 是否发出（异步布尔）
 *   log(msg)
 *   nowFn()                 → 毫秒时间戳（测试可注入固定时钟）
 */
export function createProactiveController(deps = {}) {
  const d = isPlainObject(deps) ? deps : {};
  const log = typeof d.log === 'function' ? d.log : () => {};
  const nowFn = typeof d.nowFn === 'function' ? d.nowFn : () => Date.now();
  const readConfig = typeof d.readConfig === 'function' ? d.readConfig : () => ({});
  const readConversations = typeof d.readConversations === 'function' ? d.readConversations : () => ({});
  const remember = typeof d.remember === 'function' ? d.remember : () => {};
  const inFlight = typeof d.inFlight === 'function' ? d.inFlight : () => false;
  const generate = typeof d.generate === 'function' ? d.generate : null;
  const send = typeof d.send === 'function' ? d.send : null;

  /** 最近一次 tick 的报告（status 用）。 */
  let lastReport = null;

  function conversationsOf() {
    try {
      const value = readConversations();
      if (isPlainObject(value)) return value;
      return {};
    } catch (error) {
      log(`[主动开口] 会话状态读不到，本轮跳过：${clip(error === undefined ? '' : (error.message === undefined ? error : error.message), 120)}`);
      return {};
    }
  }

  function configOf() {
    try {
      return normalizeProactive(readConfig());
    } catch {
      return proactiveDefaults();
    }
  }

  /** 单个会话的一次尝试：生成 → 同内容去重 → 发送 → 记账。失败静默，返回结构化结果。 */
  async function attemptOne({ key, kind, targetId, conv, config, now, idleMs }) {
    const result = { key, sent: false, reason: '', preview: '' };
    if (generate === null) {
      result.reason = 'no-generator';
      return result;
    }
    let text = '';
    try {
      const produced = await generate({ key, kind, targetId, conv, config, idleMs });
      if (typeof produced === 'string') text = produced;
      else if (isPlainObject(produced)) {
        if (typeof produced.text === 'string') text = produced.text;
      }
    } catch (error) {
      const msg = error === undefined ? '' : (error.message === undefined ? error : error.message);
      log(`[主动开口] ${key} 生成失败（不发送）：${clip(msg, 160)}`);
      text = '';
    }
    text = String(text === undefined ? '' : (text === null ? '' : text)).trim();
    if (text === '') {
      // 空跑不占当日额度，但记一次尝试时间 —— 否则下一 tick 又立刻重试，变成轰炸。
      try { remember(key, { lastProactiveAttemptAt: now }); } catch { /* 写盘失败不影响判定 */ }
      log(`[主动开口] ${key} 没生成出内容（不发送、不计当日额度）`);
      result.reason = 'empty-reply';
      return result;
    }
    // 内部独白闸门（2026-12-07 主人实测「把想法都发过来了」）：先剥首尾括注，
    // 再查独白特征词。命中就整条丢弃——主动开口本来就是可选行为，宁可少开一次口，
    // 也不能把「该不该发/已经发过」的决策过程发到 QQ 上。
    const cleaned = cleanProactiveText(text);
    if (cleaned.blocked === true) {
      try { remember(key, { lastProactiveAttemptAt: now }); } catch { /* 忽略 */ }
      log(`[主动开口] ${key} 生成内容像内部独白（${cleaned.reason}），整条丢弃不发送：${clip(text, 80)}`);
      result.reason = 'monologue-blocked';
      return result;
    }
    text = cleaned.text;
    if (text === '') {
      try { remember(key, { lastProactiveAttemptAt: now }); } catch { /* 忽略 */ }
      log(`[主动开口] ${key} 剥掉括注后为空（不发送）`);
      result.reason = 'empty-after-strip';
      return result;
    }
    // 同内容去重兜底（2026-12-04 防重复第三层）：发送前再读一次**最新**会话状态，
    // 与上次主动开口说过的文本完全相同就不发（前两层锁万一漏网时的最后兜底，
    // 主人实测「同一句连发两次」的形状）。读不到最新状态就不做去重（宁可发，不因读盘失败拦死正常开口）。
    let prevText = '';
    try {
      const freshAll = readConversations();
      const freshConv = isPlainObject(freshAll[key]) ? freshAll[key] : {};
      prevText = String(freshConv.lastProactiveText === undefined ? '' : (freshConv.lastProactiveText === null ? '' : freshConv.lastProactiveText)).trim();
    } catch {
      prevText = '';
    }
    if (prevText !== '') {
      if (prevText === text) {
        // 与空跑同口径：不占当日额度，但记一次尝试时间（否则下一 tick 又生成又拦，白烧一次模型）。
        try { remember(key, { lastProactiveAttemptAt: now }); } catch { /* 忽略 */ }
        log(`[主动开口] ${key} 生成内容与上次开口完全相同（dup-text），不发送`);
        result.reason = 'dup-text';
        return result;
      }
    }
    if (send === null) {
      result.reason = 'no-sender';
      return result;
    }
    let sentOk = false;
    try {
      sentOk = (await send({ key, kind, targetId, text })) === true;
    } catch (error) {
      const msg = error === undefined ? '' : (error.message === undefined ? error : error.message);
      log(`[主动开口] ${key} 发送失败：${clip(msg, 160)}`);
      sentOk = false;
    }
    if (sentOk !== true) {
      try { remember(key, { lastProactiveAttemptAt: now }); } catch { /* 忽略 */ }
      result.reason = 'send-failed';
      return result;
    }
    const day = localDayKey(now);
    const nextCount = dayCountOf(conv, now) + 1;
    try {
      remember(key, {
        lastProactiveAt: now,
        lastProactiveAttemptAt: now,
        proactiveDay: day,
        proactiveCount: nextCount,
      });
    } catch (error) {
      const msg = error === undefined ? '' : (error.message === undefined ? error : error.message);
      log(`[主动开口] ${key} 计数写盘失败（消息已发出）：${clip(msg, 120)}`);
    }
    log(`[主动开口] ${key} 已主动开口（今日第 ${nextCount} 次）`);
    result.sent = true;
    result.reason = 'sent';
    result.preview = clip(text, 80);
    return result;
  }

  /**
   * 一轮检查。force:true 时忽略 enabled / 空闲时长 / 冷却 / 安静时段 / 每日上限
   * （手动测试用），但**仍然**跳过进行中的会话。
   */
  async function tick(opts = {}) {
    const o = isPlainObject(opts) ? opts : {};
    const force = o.force === true;
    const now = Number.isFinite(Number(o.now)) ? Number(o.now) : nowFn();
    const config = configOf();
    const conversations = conversationsOf();
    const report = {
      ok: true,
      forced: force,
      enabled: config.enabled === true,
      now,
      checked: 0,
      triggered: [],
      skipped: [],
      sent: 0,
      failed: 0,
      config,
    };
    const keys = Object.keys(conversations);
    for (const key of keys) {
      const conv = isPlainObject(conversations[key]) ? conversations[key] : {};
      let busyNow = false;
      try { busyNow = inFlight(key) === true; } catch { busyNow = false; }
      const verdict = decideProactive({ key, conv, config, now, inFlight: busyNow, force });
      if (verdict.trigger !== true) {
        report.skipped.push({ key, reason: verdict.reason });
        continue;
      }
      report.checked += 1;
      const parts = splitConversationKey(key);
      if (parts.kind === '') {
        report.skipped.push({ key, reason: 'bad-key' });
        report.failed += 1;
        continue;
      }
      const one = await attemptOne({
        key,
        kind: parts.kind,
        targetId: parts.targetId,
        conv,
        config,
        now,
        idleMs: verdict.idleMs,
      });
      if (one.sent === true) {
        report.sent += 1;
        report.triggered.push(one);
      } else {
        report.failed += 1;
        report.triggered.push(one);
      }
    }
    report.lastRunAt = now;
    lastReport = report;
    return report;
  }

  function status() {
    const config = configOf();
    const report = lastReport;
    const out = {
      ok: true,
      config,
      lastRunAt: report === null ? 0 : numOr0(report.lastRunAt),
      lastSent: report === null ? 0 : numOr0(report.sent),
      lastFailed: report === null ? 0 : numOr0(report.failed),
      lastChecked: report === null ? 0 : numOr0(report.checked),
      skipped: report === null ? [] : report.skipped,
    };
    return out;
  }

  return { tick, status, config: configOf };
}

export default {
  PROACTIVE_TICK_MS,
  proactiveDefaults,
  normalizeProactive,
  parseHHMM,
  inQuietHours,
  localDayKey,
  dayCountOf,
  lastActivityOf,
  cooldownBaseOf,
  decideProactive,
  buildProactivePrompt,
  proactiveTimeLine,
  PROACTIVE_MONOLOGUE_MARKS,
  stripProactiveAsides,
  cleanProactiveText,
  compactMemoryForPrompt,
  PROMPT_MEMORY_FRAGMENT_LIMIT,
  PROMPT_MEMORY_FRAGMENT_PICKS,
  CHAT_RECALL_SKIP,
  CHAT_RECALL_SESSION_GAP_MS,
  chatRecallDayCountOf,
  chatRecallSessionCountOf,
  shouldSendChatRecall,
  decideChatRecall,
  buildChatRecallPrompt,
  createChatRecallController,
  splitConversationKey,
  createProactiveController,
  clip,
};

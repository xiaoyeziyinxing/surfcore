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
 */
export function proactiveDefaults() {
  return {
    enabled: false,
    idleHours: 4,
    cooldownHours: 6,
    quietStart: '23:30',
    quietEnd: '08:30',
    maxPerDay: 3,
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
 * 主动开口的内部 prompt。
 *
 * 关键：必须明确写清「不是他发的消息」——否则模型会把这段当成主人说话，
 * 从而在回复里回答一个并不存在的问题。
 */
export function buildProactivePrompt({ idleHours, memoryContext } = {}) {
  const hours = finiteOr(idleHours, 0);
  let shown = Math.round(hours * 10) / 10;
  if (hours >= 10) shown = Math.round(hours);
  const lines = [];
  lines.push(`（系统提示：主人已经 ${shown} 小时没说话了。这是你自己想主动找他，不是他发的消息。`);
  const memory = String(memoryContext === undefined ? '' : (memoryContext === null ? '' : memoryContext)).trim();
  if (memory !== '') lines.push(`参考记忆：\n${memory}`);
  lines.push('按你平时说话的口吻，主动说一句短的，别提这条提示本身。）');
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

  /** 单个会话的一次尝试：生成 → 发送 → 记账。失败静默，返回结构化结果。 */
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
  splitConversationKey,
  createProactiveController,
  clip,
};

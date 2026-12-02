/**
 * 每日回顾素材（2026-11-26，借鉴 baishuyue/dsh-feiyu 的「每日回顾」器官）。
 *
 * ## 要解决什么
 *
 * feiyu 每天会「翻今天 → 写日记 → 更新"我是谁"」。
 * 我们**已经有日记**（`whale-diary.md`，36KB），也有 `diary.mjs` 在写——
 * 但那套是 **B站 专用的**，只记 B站 的事。
 * 她在 QQ 陪主人聊了一晚、在抖音刷了半小时，**这两块进不了日记**。
 *
 * 所以缺的不是"日记"，是**跨平台素材汇总**：
 * 一天结束前，把三个平台发生的事摊开给她看，让她用自己的话写下来。
 *
 * ## 为什么不直接写日记
 *
 * 日记是她的叙事，是她的声音。**我们只准备素材，不代笔**。
 * 代笔会让她第二天看到一篇不是自己写的日记——那比没有日记更糟。
 *
 * ## 数据从哪来
 *
 * `memory-inbox.jsonl` 是三个平台唯一的共同落点（QQ 桥接、B站、抖音都往里写），
 * 而且 2026-11-26 起「她自己做的事」也进去了（`kind: 'action'`）。
 * 所以这里只读它，不碰各平台的会话日志（那些是 DSH 内部结构，升级就变）。
 *
 * @module surfcore/lib/daily-review
 */
import fs from 'node:fs';

export const DEFAULT_REVIEW_CONFIG = Object.freeze({
  enabled: true,
  /** 汇总哪一天（默认今天） */
  /** 每类最多列几条 */
  maxPerBucket: 6,
  /** 整块最多多少字（这是投递的提示词，不能太长） */
  maxChars: 700,
  /** 回顾时刻（本地时间 HH:MM） */
  at: '22:30',
});

export function normalizeReviewConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const int = (v, fallback, min, max) => {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };
  const at = String(src.at ?? '').trim();
  return {
    enabled: src.enabled !== false,
    maxPerBucket: int(src.maxPerBucket, DEFAULT_REVIEW_CONFIG.maxPerBucket, 1, 20),
    maxChars: int(src.maxChars, DEFAULT_REVIEW_CONFIG.maxChars, 200, 2000),
    at: /^\d{1,2}:\d{2}$/.test(at) ? at : DEFAULT_REVIEW_CONFIG.at,
  };
}

/** 本地日期键 YYYY-MM-DD。 */
export function localDayKey(at = Date.now()) {
  const d = new Date(at);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 把 inbox 的 at（ISO 字符串或毫秒）变成毫秒。解析不出来返回 NaN。 */
function atMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  const raw = String(value ?? '').trim();
  if (!raw) return NaN;
  if (/^\d{10,}$/.test(raw)) return Number(raw);
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : NaN;
}

/**
 * 把一天的事分成三桶：她自己做的 / 主人说的 / 别处聊的。
 *
 * @param {string[]} lines inbox 原始行
 * @param {object} p
 * @param {number} [p.now]
 * @param {object} [p.config]
 * @returns {{day:string, actions:string[], ownerLines:string[], otherLines:string[]}}
 */
export function collectDay(lines, { now = Date.now(), config = {} } = {}) {
  const cfg = normalizeReviewConfig(config);
  const day = localDayKey(now);
  const actions = [];
  const ownerLines = [];
  const otherLines = [];
  for (const raw of Array.isArray(lines) ? lines : []) {
    let item;
    try { item = JSON.parse(String(raw)); } catch { continue; }
    if (!item) continue;
    const at = atMs(item.at);
    if (!Number.isFinite(at)) continue;
    if (localDayKey(at) !== day) continue;
    const text = String(item.text ?? '').replace(/\s+/g, ' ').trim();
    if (!text || text.startsWith('/')) continue;
    if (/^\[(图片|表情|转发消息|拍一拍)\]/.test(text)) continue;
    if (item.kind === 'action') {
      if (actions.length < cfg.maxPerBucket && !actions.includes(text)) actions.push(text.slice(0, 60));
    } else if (item.isOwner === true) {
      if (ownerLines.length < cfg.maxPerBucket) ownerLines.push(text.slice(0, 60));
    } else if (otherLines.length < cfg.maxPerBucket) {
      otherLines.push(text.slice(0, 60));
    }
  }
  return { day, actions, ownerLines, otherLines };
}

/**
 * 渲染「今天发生了什么」素材块。**只给素材，不替她写**。
 *
 * 空的一天返回空串——不该为了"每天都要回顾"而硬凑。
 *
 * @param {string[]} lines
 * @param {object} [p]
 * @returns {string}
 */
export function renderDayMaterial(lines, { now = Date.now(), config = {} } = {}) {
  const cfg = normalizeReviewConfig(config);
  if (!cfg.enabled) return '';
  const { day, actions, ownerLines, otherLines } = collectDay(lines, { now, config: cfg });
  if (!actions.length && !ownerLines.length && !otherLines.length) return '';
  const parts = [`【今天（${day}）发生过的事】素材，供你回想——不用逐条复述：`];
  if (actions.length) {
    parts.push('你自己做的：');
    for (const a of actions) parts.push(`· ${a}`);
  }
  if (ownerLines.length) {
    parts.push('主人跟你说的：');
    for (const o of ownerLines) parts.push(`· ${o}`);
  }
  if (otherLines.length) {
    parts.push('别处聊到的：');
    for (const o of otherLines) parts.push(`· ${o}`);
  }
  parts.push('（这些是素材。想写就写几句，不想写也别硬编——别把没发生的写成发生了。）');
  let out = `${parts.join('\n')}\n\n`;
  if (out.length > cfg.maxChars) out = `${out.slice(0, cfg.maxChars - 20)}\n…（后面还有，先看这些）\n\n`;
  return out;
}

/**
 * 判断"现在该不该做回顾"：到了配置的时刻、且今天还没做过。
 *
 * @param {object} p
 * @param {number} [p.now]
 * @param {string} [p.lastReviewDay] 上次回顾的日期键（YYYY-MM-DD）
 * @param {object} [p.config]
 * @returns {boolean}
 */
export function shouldReviewNow({ now = Date.now(), lastReviewDay = '', config = {} } = {}) {
  const cfg = normalizeReviewConfig(config);
  if (!cfg.enabled) return false;
  const day = localDayKey(now);
  if (String(lastReviewDay ?? '') === day) return false; // 今天做过了
  const [hh, mm] = cfg.at.split(':').map((x) => Number(x));
  const d = new Date(now);
  const target = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hh || 0, mm || 0, 0, 0);
  // 到点之后才做；过了午夜就不再补昨天的（昨天的素材已经没意义）
  return d.getTime() >= target.getTime();
}

/**
 * 从文件读 inbox 尾部并渲染。失败返回空串（回顾失败绝不能影响别的事）。
 *
 * @param {object} p
 * @param {string} p.inboxFile
 * @param {number} [p.now]
 * @param {object} [p.config]
 * @param {(msg:string)=>void} [p.log]
 */
export function dayMaterialFromFile({ inboxFile = '', now = Date.now(), config = {}, log = () => {} } = {}) {
  if (!inboxFile) return '';
  try {
    const stat = fs.statSync(inboxFile);
    // 一天的量：尾部 256KB 足够（实测 inbox 每行 ~300 字节）
    const readBytes = Math.min(stat.size, 256 * 1024);
    const fd = fs.openSync(inboxFile, 'r');
    let chunk = '';
    try {
      const buf = Buffer.alloc(readBytes);
      fs.readSync(fd, buf, 0, readBytes, stat.size - readBytes);
      chunk = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    const lines = chunk.split('\n').filter(Boolean);
    if (readBytes < stat.size && lines.length) lines.shift(); // 第一行可能被切开
    return renderDayMaterial(lines, { now, config });
  } catch (error) {
    log(`[每日回顾] 读 inbox 失败：${String(error?.message ?? error).slice(0, 120)}`);
    return '';
  }
}

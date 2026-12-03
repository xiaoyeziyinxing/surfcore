/**
 * B站 精简记忆（2026-12-03 架构独立化 Phase E）。
 *
 * 与 surfcore src/bili-memory.js（37KB，记忆生成器）不同：本文件只做调度器
 * 必需的三本账，不做内容生成与分享池 —— 逻辑从 bili-memory / quota.mjs 的
 * 「去重 + 当日配额」核心借鉴重写，数据落 channels-state 目录自己的 jsonl/json。
 *
 * 三本账：
 *   1. 看过的视频 id（jsonl 追加，只读尾部判定，文件不养大）；
 *   2. 当日已发动态（按 kind 记 dateKey，跨天自动失效）；
 *   3. 评论小时配额（滚动 60 分钟窗口计数）。
 *
 * 编码约定：本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import fs from 'node:fs';
import path from 'node:path';

const MAX_SEEN = 2000;

function isPlainObject(v) {
  if (!v) return false;
  if (typeof v !== 'object') return false;
  if (Array.isArray(v)) return false;
  return true;
}

function readJson(file, fallback) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const parsed = JSON.parse(text);
    if (!isPlainObject(parsed)) return fallback;
    return parsed;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* tmp 不存在就算了 */ }
    return false;
  }
}

/** 本地日期键（与 greeting-schedule / bili-share-scheduler 同口径）。 */
export function localDateKey(at) {
  const d = at ? new Date(at) : new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 「HH:MM」→ 当天该时刻的时间戳；非法值回退 00:00。 */
export function parseClock(value, fallback = '00:00') {
  const text = String(value ? value : '').trim();
  let m = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (!m) m = /^(\d{1,2}):(\d{2})$/.exec(fallback);
  if (!m) return { hh: 0, mm: 0, text: fallback };
  const hh = Math.max(0, Math.min(23, Number(m[1])));
  const mm = Math.max(0, Math.min(59, Number(m[2])));
  return { hh, mm, text: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}` };
}

/** 把当天 HH:MM 变成绝对时间戳（用于四类时段判定）。 */
export function clockMsToday(at, clock) {
  const base = at ? new Date(at) : new Date();
  base.setHours(clock.hh, clock.mm, 0, 0);
  return base.getTime();
}

/**
 * 四类时段判定（纯函数，测试直接钉）：
 *   · now < slot → 未到点（false）；
 *   · slot ≤ now ≤ slot + grace → 到点（true，可触发）；
 *   · now > slot + grace → 过点不补（false）。
 */
export function slotDue(now, clockText, graceMinutes, atMs) {
  const clock = parseClock(clockText);
  const base = atMs ? new Date(atMs) : new Date(now);
  const slot = clockMsToday(base, clock);
  if (now < slot) return false;
  const grace = Math.max(1, Number(graceMinutes) > 0 ? Number(graceMinutes) : 15) * 60 * 1000;
  if (now > slot + grace) return false;
  return true;
}

/**
 * 创建 B站 精简记忆。stateDir 缺省由调用方给（channels-state）。
 * @param {{stateDir:string, log?:(msg:string)=>void}} options
 */
export function createBiliMemory({ stateDir, log } = {}) {
  const note = typeof log === 'function' ? log : (() => {});
  const seenFile = path.join(stateDir, 'bili-seen.jsonl');
  const dayFile = path.join(stateDir, 'bili-day.json');
  const hourFile = path.join(stateDir, 'bili-hour.json');

  /* ── 账本一：看过的视频 ───────────────────────────────────────────── */
  function seenRecently(bvid, { maxAgeMs = 7 * 86400000 } = {}) {
    let rows = [];
    try {
      const text = fs.readFileSync(seenFile, 'utf8');
      for (const line of text.split('\n')) {
        const t = line.trim();
        if (t === '') continue;
        try { rows.push(JSON.parse(t)); } catch { /* 单行坏就丢 */ }
      }
    } catch {
      return false;
    }
    const cutoff = Date.now() - maxAgeMs;
    const id = String(bvid);
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const r = rows[i];
      if (!isPlainObject(r)) continue;
      if (String(r.bvid) !== id) continue;
      if (Number(r.at) < cutoff) continue;
      return true;
    }
    return false;
  }

  function markSeen(bvid, meta) {
    const hasTitle = meta ? Boolean(meta.title) : false;
    const title = hasTitle ? String(meta.title) : '';
    const row = { bvid: String(bvid), at: Date.now(), title: title.slice(0, 80) };
    try {
      fs.mkdirSync(path.dirname(seenFile), { recursive: true });
      fs.appendFileSync(seenFile, `${JSON.stringify(row)}\n`, 'utf8');
      // 文件防膨胀：超过 MAX_SEEN 行时重写保留最近一半。
      let lines = 0;
      try {
        const text = fs.readFileSync(seenFile, 'utf8');
        lines = text.split('\n').filter((l) => l.trim() !== '').length;
      } catch { lines = 0; }
      if (lines > MAX_SEEN) {
        try {
          const text = fs.readFileSync(seenFile, 'utf8');
          const keep = text.split('\n').filter((l) => l.trim() !== '').slice(-Math.floor(MAX_SEEN / 2));
          fs.writeFileSync(seenFile, `${keep.join('\n')}\n`, 'utf8');
        } catch { /* 防膨胀失败不致命 */ }
      }
      return true;
    } catch (error) {
      note(`[bili-memory] seen 写入失败：${error ? error.message : error}`);
      return false;
    }
  }

  /* ── 账本二：当日已发动态 ─────────────────────────────────────────── */
  function readDay() {
    const raw = readJson(dayFile, {});
    if (!isPlainObject(raw.sent)) return { sent: {} };
    return raw;
  }

  function sentToday(kind, atMs) {
    const st = readDay();
    const today = localDateKey(atMs);
    return String(st.sent[kind]) === today;
  }

  function markSent(kind, meta, atMs) {
    const st = readDay();
    const today = localDateKey(atMs);
    st.sent[kind] = today;
    st.lastSentAt = new Date(atMs ? atMs : Date.now()).toISOString();
    st.lastKind = String(kind);
    if (meta) {
      if (meta.dynId) st.lastDynId = String(meta.dynId);
    }
    const ok = writeJsonAtomic(dayFile, st);
    if (!ok) note('[bili-memory] day 账本写入失败');
    return ok;
  }

  /* ── 账本三：评论小时配额（滚动 60 分钟窗口） ─────────────────────── */
  function readHour() {
    const raw = readJson(hourFile, {});
    if (!Array.isArray(raw.comments)) return { comments: [] };
    return raw;
  }

  function commentsLastHour(atMs) {
    const st = readHour();
    const cutoff = (atMs ? atMs : Date.now()) - 60 * 60 * 1000;
    let n = 0;
    for (const ts of st.comments) {
      if (Number(ts) >= cutoff) n += 1;
    }
    return n;
  }

  function markComment(atMs) {
    const st = readHour();
    const now = atMs ? atMs : Date.now();
    st.comments = st.comments.map((v) => Number(v)).filter((v) => v >= now - 60 * 60 * 1000);
    st.comments.push(now);
    const ok = writeJsonAtomic(hourFile, st);
    if (!ok) note('[bili-memory] hour 账本写入失败');
    return ok;
  }

  /* ── 私信回复间隔（≥60 秒硬间隔） ────────────────────────────────── */
  function dmGapOk(atMs, minGapMs = 60000) {
    const st = readJson(hourFile, {});
    const last = Number(st.lastDmAt ? st.lastDmAt : 0);
    if (last <= 0) return true;
    return (atMs ? atMs : Date.now()) - last >= minGapMs;
  }

  function markDm(atMs) {
    const st = readJson(hourFile, {});
    st.lastDmAt = atMs ? atMs : Date.now();
    const ok = writeJsonAtomic(hourFile, st);
    if (!ok) note('[bili-memory] dm 时间戳写入失败');
    return ok;
  }

  return {
    seenRecently,
    markSeen,
    sentToday,
    markSent,
    commentsLastHour,
    markComment,
    dmGapOk,
    markDm,
  };
}

export default createBiliMemory;

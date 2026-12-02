/**
 * 能力自评（2026-11-26，借鉴 baishuyue/dsh-feiyu 的 `competence` 器官）。
 *
 * ## 要解决什么
 *
 * 她做成一件事就爱说「我会了」「这个我熟」。但"做一次"和"会"是两回事：
 *   · 第一次调某个工具成功了，不代表下次还行（参数、权限、网络都可能变）；
 *   · 一次成功可能是运气（猜对了、恰好有缓存、对方恰好在线）。
 *
 * feiyu 的规矩值得抄：**成功 3 次才算「会」**，做一次就自夸是吹牛。
 *
 * ## 我们的做法（比 feiyu 轻）
 *
 * 只记两样：**尝试次数** 和 **成功次数**。不给它接任何执行路径——
 * 它只是「她能不能说'我会这个'」的判据，不决定她能不能去做。
 *
 * 三档：
 *   · `learning`  成功 0 次，或成功 < 3 且成功率 < 0.5 —— 可以说"在试/不太熟"
 *   · `capable`   成功 ≥ 3 次且成功率 ≥ 0.5 —— 可以说"会"
 *   · `flaky`     成功率 < 0.3 且尝试 ≥ 4 —— 要主动说"这个我不太稳"
 *
 * 为什么要有 `flaky`：只说"会/不会"会掩盖「有时行有时不行」这种最该如实交代的状态。
 * 她说"我会"然后失败，比她说"这个我不太稳"更伤人。
 *
 * ## 不做什么
 *
 * 不自动从对话里猜"她会不会"——那需要判断语义，容易错。
 * 由调用方（桥接看到工具结果时）显式记 `record(name, ok)`。
 *
 * @module surfcore/lib/competence-ledger
 */
import fs from 'node:fs';
import path from 'node:path';

/** 默认参数。 */
export const DEFAULT_COMPETENCE_CONFIG = Object.freeze({
  enabled: true,
  /** 成功几次才算「会」（feiyu 的口径） */
  capableAfter: 3,
  /** 成功率下限：够了次数但老失败，也不算会 */
  minSuccessRate: 0.5,
  /** 低于这个成功率且尝试够多 → flaky（要主动交代不太稳） */
  flakyBelow: 0.3,
  flakyAfterAttempts: 4,
  /** 最多记多少个能力名 */
  max: 60,
});

export function normalizeCompetenceConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const int = (v, fallback, min, max) => {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };
  const num = (v, fallback, min, max) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };
  return {
    enabled: src.enabled !== false,
    capableAfter: int(src.capableAfter, DEFAULT_COMPETENCE_CONFIG.capableAfter, 1, 20),
    minSuccessRate: num(src.minSuccessRate, DEFAULT_COMPETENCE_CONFIG.minSuccessRate, 0, 1),
    flakyBelow: num(src.flakyBelow, DEFAULT_COMPETENCE_CONFIG.flakyBelow, 0, 1),
    flakyAfterAttempts: int(src.flakyAfterAttempts, DEFAULT_COMPETENCE_CONFIG.flakyAfterAttempts, 2, 50),
    max: int(src.max, DEFAULT_COMPETENCE_CONFIG.max, 5, 500),
  };
}

/**
 * 单条能力记录 → 三档判定。纯函数，便于单测。
 *
 * @param {{attempts:number, successes:number}} rec
 * @param {object} [config]
 * @returns {'capable'|'learning'|'flaky'}
 */
export function levelOf(rec, config = {}) {
  const cfg = normalizeCompetenceConfig(config);
  const attempts = Math.max(0, Number(rec?.attempts) || 0);
  const successes = Math.max(0, Number(rec?.successes) || 0);
  if (attempts === 0) return 'learning';
  const rate = successes / attempts;
  // 先判 flaky：试过好几次但老失败，这比"还在学"更该说清楚
  if (attempts >= cfg.flakyAfterAttempts && rate < cfg.flakyBelow) return 'flaky';
  if (successes >= cfg.capableAfter && rate >= cfg.minSuccessRate) return 'capable';
  return 'learning';
}

/** 三档 → 她该怎么说的口径（给提示词用）。 */
const LEVEL_ADVICE = Object.freeze({
  capable: '这个你确实做过几次都成了，可以说「会」。',
  learning: '这个你还没做熟，别把话说满——说「我试试」「不太熟」都行。',
  flaky: '这个你试过几次、有成的也有不成的，要主动说「不太稳」，别打包票。',
});

export function createCompetenceLedger({ file = '', config = {}, log = () => {} } = {}) {
  const cfg = () => normalizeCompetenceConfig(config);
  /** name -> { attempts, successes, lastAt, lastOk } */
  let items = {};

  const save = () => {
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify({ version: 1, items }, null, 2)}\n`, 'utf8');
    } catch (error) {
      log(`能力自评落盘失败：${String(error?.message ?? error).slice(0, 120)}`);
    }
  };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && typeof raw.items === 'object' && raw.items) items = raw.items;
  } catch { items = {}; }

  const prune = () => {
    const c = cfg();
    const names = Object.keys(items);
    if (names.length <= c.max) return;
    // 丢"最久没碰过的"：能力会过时，长期不用的不该一直挂着
    names
      .sort((a, b) => (Number(items[a]?.lastAt) || 0) - (Number(items[b]?.lastAt) || 0))
      .slice(0, names.length - c.max)
      .forEach((n) => { delete items[n]; });
  };

  return {
    /**
     * 记一次尝试结果。
     * @param {string} name 能力名（如 'qq_send_voice' / 'bili_comment'）
     * @param {boolean} ok 这次成不成
     * @param {number} [now]
     */
    record(name, ok, now = Date.now()) {
      const c = cfg();
      if (!c.enabled) return null;
      const key = String(name ?? '').trim().slice(0, 60);
      if (!key) return null;
      const cur = items[key] ?? { attempts: 0, successes: 0, lastAt: 0, lastOk: false };
      cur.attempts += 1;
      if (ok === true) cur.successes += 1;
      cur.lastAt = now;
      cur.lastOk = ok === true;
      items[key] = cur;
      prune();
      save();
      return { name: key, ...cur, level: levelOf(cur, c) };
    },

    /** 查一条能力的状态。没记录过返回 learning。 */
    get(name, config2 = {}) {
      const c = normalizeCompetenceConfig({ ...cfg(), ...config2 });
      const key = String(name ?? '').trim();
      const rec = items[key];
      if (!rec) return { name: key, attempts: 0, successes: 0, level: 'learning' };
      return { name: key, ...rec, level: levelOf(rec, c) };
    },

    /** 全部（调试/控制台用）。 */
    all(config2 = {}) {
      const c = normalizeCompetenceConfig({ ...cfg(), ...config2 });
      return Object.entries(items).map(([name, rec]) => ({ name, ...rec, level: levelOf(rec, c) }));
    },

    /**
     * 渲染「你能说会什么」的提示词块。只列**有分歧风险**的那些：
     * 已经 capable 的不必天天提醒（她本来就会），learning/flaky 才需要提示。
     *
     * @param {number} [limit]
     * @returns {string}
     */
    promptBlock(limit = 5) {
      const c = cfg();
      if (!c.enabled) return '';
      const risky = this.all()
        .filter((x) => x.level !== 'capable' && x.attempts > 0)
        .sort((a, b) => (Number(b.attempts) || 0) - (Number(a.attempts) || 0))
        .slice(0, Math.max(1, limit));
      if (!risky.length) return '';
      const lines = ['【这几件你还没做熟】别把话说满——'];
      for (const x of risky) {
        lines.push(`· ${x.name}：${x.successes}/${x.attempts} 成。${LEVEL_ADVICE[x.level]}`);
      }
      return `${lines.join('\n')}\n\n`;
    },

    _reset() { items = {}; save(); },
  };
}

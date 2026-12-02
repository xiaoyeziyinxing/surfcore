/**
 * 承诺账本（2026-11-26，借鉴 baishuyue/dsh-feiyu 的 `promises` 设计）。
 *
 * ## 要解决什么
 *
 * 她说「这就去看」「等下就发」「我记下了」——然后没有然后。
 * 这不是态度问题，是**没有账本**：话说完就散了，没有任何机制在几小时后问她"那件事呢"。
 *
 * feiyu 的做法值得学：承诺写进账本、带截止时间、到点被注入提示词、
 * **只有带证据才算完成**（没证据一律算失败，不许"我觉得我做了"）。
 *
 * ## 我们的做法（比 feiyu 保守）
 *
 * 我们**不自动跑执行器**——因为我们的动作（发 QQ、发 B站评论、发空间）
 * 都是对外可见的，自动重放比"没做到"更危险。改成：
 *
 *   · `capture()`  —— 从她的回复文本里认出"承诺句"，记一条账（带 dueAt）
 *   · `due()`      —— 到点/过期的那些，注入提示词提醒她"你答应过这件事"
 *   · `settle()`   —— 她自己（或桥接看到真实动作后）结清，必须带证据
 *
 * 关键判据（照抄 feiyu 的刚性）：
 *   **没有证据的完成 = 失败**。她说"我做了"不算，要有落点（消息 id / 链接 / 文件）。
 *   但"做不了"是允许的：标 blocked 并写原因，不算失信——**不许静默消失**。
 *
 * ## 为什么不放进 pending-notices
 *
 * `pending-notices` 是「主人不在时攒下的话」，语义是"等她能发的时候发出去"。
 * 承诺是「她答应过要做的事」，语义是"别忘了"。两者的生命周期和结清方式完全不同，
 * 混在一起会让"攒着的话"被当成"已完成"清掉。
 *
 * @module surfcore/lib/promise-ledger
 */
import fs from 'node:fs';
import path from 'node:path';

/** 默认参数。全部可在 config 里覆盖。 */
export const DEFAULT_PROMISE_CONFIG = Object.freeze({
  enabled: true,
  /** 最多同时记多少条（超了丢最老的已完成项，未完成的不丢） */
  max: 40,
  /** 默认多久算到期（毫秒）。feiyu 用 dueAt，我们给默认 6 小时 */
  defaultDueMs: 6 * 60 * 60 * 1000,
  /** 过期多久后不再提醒（避免陈年旧账天天跳） */
  expireAfterMs: 7 * 24 * 60 * 60 * 1000,
  /** 提示词里最多列几条 */
  maxInPrompt: 4,
});

export function normalizePromiseConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const int = (v, fallback, min, max) => {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };
  return {
    enabled: src.enabled !== false,
    max: int(src.max, DEFAULT_PROMISE_CONFIG.max, 5, 200),
    defaultDueMs: int(src.defaultDueMs, DEFAULT_PROMISE_CONFIG.defaultDueMs, 60 * 1000, 7 * 24 * 60 * 60 * 1000),
    expireAfterMs: int(src.expireAfterMs, DEFAULT_PROMISE_CONFIG.expireAfterMs, 60 * 60 * 1000, 30 * 24 * 60 * 60 * 1000),
    maxInPrompt: int(src.maxInPrompt, DEFAULT_PROMISE_CONFIG.maxInPrompt, 1, 10),
  };
}

/**
 * 认「承诺句」的模式。
 *
 * 只收**她主动说要去做某事**的句子，不收：
 *   · 疑问句（"要不要我去看看？"——那是征求同意，不是承诺）
 *   · 否定句（"我不去看了"）
 *   · 泛指（"以后有空可以看看"——没有截止意图）
 *
 * 每条模式给出一个"这件事大概多久内该做"的暗示（dueMs），
 * 没给就用 defaultDueMs。宁可漏认，也不要错认——错认会让她被无中生有的账追着跑。
 */
const PROMISE_PATTERNS = [
  // 「这就/马上/等下 + 去/来 + 动作」——最典型的即时承诺
  { re: /(?:这就|马上|立刻|待会|等下|一会儿|回头)(?:就)?(?:去|来|给你|帮你)?\s*([^\n。！？!?]{2,24})/u, dueMs: 30 * 60 * 1000 },
  // 「我这就去看/我去看看」
  { re: /我(?:这就|马上|现在)?去(?:看|听|查|试|弄|做|发|问)([^\n。！？!?]{0,20})/u, dueMs: 60 * 60 * 1000 },
  // 「等下给你发/给你看」
  { re: /(?:等下|待会|回头|晚上|明天)(?:给你|给你发|发你|告诉你)([^\n。！？!?]{2,20})/u, dueMs: 3 * 60 * 60 * 1000 },
  // 「我记下了/记住了/记着」——承诺记住某件事
  { re: /我(?:记下|记住|记着)了?([^\n。！？!?]{0,24})/u, dueMs: 24 * 60 * 60 * 1000 },
];

/**
 * 这些词出现就整句跳过：疑问/否定/虚拟，都不是承诺。
 *
 * ⚠️ 否定词要覆盖「别」——第一版漏了它，于是「这就别发了」被认成承诺。
 * 这类误认的代价不对称：漏认只是少记一条账，错认会让她被一件**她从没答应过的事**
 * 追着问，比不记更糟。所以宁可宽一点跳过。
 */
const NOT_PROMISE = /[?？]|不(?:去|看|要|想|会|用|发)|别(?:去|看|发|弄|管|急)|没(?:空|时间|必要)|要不|如果|假如|要是|也许|可能|说不定|以后有空|有机会|算了/u;

/**
 * 从一段她自己说的话里认出承诺。
 *
 * @param {string} text 她发出的文本
 * @param {object} [p]
 * @param {number} [p.now]
 * @param {object} [p.config]
 * @returns {{text:string, dueAt:number, matched:string}|null}
 */
export function capturePromise(text, { now = Date.now(), config = {} } = {}) {
  const cfg = normalizePromiseConfig(config);
  if (!cfg.enabled) return null;
  const raw = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!raw || raw.length < 4) return null;
  // 按句切，逐句判——一句承诺就够，不要把整段都记成一条
  const sentences = raw.split(/(?<=[。！？!?\n])/).map((s) => s.trim()).filter(Boolean);
  for (const sentence of sentences) {
    if (sentence.length > 80) continue; // 太长的是段落，不是承诺
    if (NOT_PROMISE.test(sentence)) continue;
    for (const { re, dueMs } of PROMISE_PATTERNS) {
      const m = re.exec(sentence);
      if (!m) continue;
      const body = String(m[0] ?? '').trim();
      if (body.length < 4) continue;
      return {
        text: body.slice(0, 80),
        dueAt: now + Math.min(cfg.defaultDueMs, dueMs || cfg.defaultDueMs),
        matched: sentence.slice(0, 120),
      };
    }
  }
  return null;
}

/**
 * 账本本体。纯内存 + 落盘，不读时间以外的外部状态。
 *
 * 条目形态：
 * ```
 * { id, key, text, dueAt, createdAt, status, evidence, settledAt }
 * status: 'open' | 'done' | 'failed' | 'blocked'
 * ```
 */
export function createPromiseLedger({ file = '', config = {}, log = () => {} } = {}) {
  const cfg = () => normalizePromiseConfig(config);
  let items = [];

  const save = () => {
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify({ version: 1, items }, null, 2)}\n`, 'utf8');
    } catch (error) {
      log(`承诺账本落盘失败：${String(error?.message ?? error).slice(0, 120)}`);
    }
  };

  const load = () => {
    if (!file) return;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      items = Array.isArray(raw?.items) ? raw.items.filter((x) => x && x.id && x.text) : [];
    } catch { items = []; }
  };

  load();

  /** 只保留未结清 + 最近结清的，超上限先丢最老的已结清项。 */
  const prune = (now = Date.now()) => {
    const c = cfg();
    const alive = [];
    const settled = [];
    for (const it of items) {
      if (it.status === 'open') {
        // 过期太久的不再提醒，但也不静默删——标 failed 留痕
        if (Number(it.dueAt) + c.expireAfterMs < now) {
          it.status = 'failed';
          it.settledAt = now;
          it.evidence = it.evidence || '（超时未做，自动记失败）';
          settled.push(it);
        } else alive.push(it);
      } else settled.push(it);
    }
    settled.sort((a, b) => (Number(b.settledAt) || 0) - (Number(a.settledAt) || 0));
    const room = Math.max(0, c.max - alive.length);
    items = [...alive, ...settled.slice(0, room)];
    return { alive: alive.length, settled: Math.min(settled.length, room) };
  };

  return {
    /** 记一条承诺。同一会话里**完全相同**的未结清项不重复记。 */
    add({ key = '', text = '', dueAt = 0, now = Date.now() } = {}) {
      const c = cfg();
      if (!c.enabled) return null;
      const body = String(text ?? '').trim().slice(0, 80);
      if (!body) return null;
      // ⚠️ 用**完整文本**比对，不要比前 12 个字：
      //    第一版比 `slice(0,12)`，于是「这就去看那个视频」和「这就去看那个视频吧」
      //    被判成同一条——它们是两件不同的事（或同一件说了两遍），后者该被合并但不能
      //    把不同的事也吞掉。完全相等才去重，宁可多记一条也不要少记。
      const dup = items.find((it) => it.status === 'open'
        && it.key === key
        && String(it.text) === body);
      if (dup) return dup;
      const item = {
        id: `p-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        key: String(key ?? ''),
        text: body,
        dueAt: Number(dueAt) > 0 ? Number(dueAt) : now + c.defaultDueMs,
        createdAt: now,
        status: 'open',
        evidence: '',
        settledAt: 0,
      };
      items.push(item);
      prune(now);
      save();
      return item;
    },

    /**
     * 结清。
     * @param {string} id
     * @param {'done'|'failed'|'blocked'} status
     * @param {string} evidence 证据（done 必须非空，否则自动降级成 failed）
     */
    settle(id, status, evidence = '', now = Date.now()) {
      const it = items.find((x) => x.id === id);
      if (!it) return null;
      const ev = String(evidence ?? '').trim();
      let next = status === 'done' || status === 'failed' || status === 'blocked' ? status : 'failed';
      // ★ 刚性：没有证据的「完成」一律算失败（照抄 feiyu 的口径）。
      if (next === 'done' && !ev) {
        next = 'failed';
        log(`承诺 ${id} 声称完成但没有证据 → 记失败`);
      }
      it.status = next;
      it.evidence = ev.slice(0, 200);
      it.settledAt = now;
      prune(now);
      save();
      return it;
    },

    /** 到点或已过期的未结清项（按到期时间正序）。 */
    due(now = Date.now(), { includeOverdue = true } = {}) {
      const c = cfg();
      return items
        .filter((it) => it.status === 'open')
        .filter((it) => (includeOverdue ? Number(it.dueAt) <= now : Number(it.dueAt) > now && Number(it.dueAt) - now < c.defaultDueMs))
        .sort((a, b) => Number(a.dueAt) - Number(b.dueAt));
    },

    /** 全部未结清项。 */
    open() {
      return items.filter((it) => it.status === 'open').sort((a, b) => Number(a.dueAt) - Number(b.dueAt));
    },

    /** 全部（调试/控制台用）。 */
    all() {
      return [...items];
    },

    /** 统计。 */
    stats(now = Date.now()) {
      const open = items.filter((it) => it.status === 'open');
      const overdue = open.filter((it) => Number(it.dueAt) <= now);
      const done = items.filter((it) => it.status === 'done');
      const failed = items.filter((it) => it.status === 'failed');
      return { open: open.length, overdue: overdue.length, done: done.length, failed: failed.length, total: items.length };
    },

    /** 供测试/热重载重置。 */
    _reset() { items = []; save(); },
  };
}

/** 把毫秒差说成人话（和 bridge 的 agoPhrase 同口径，但这里是「还有多久」）。 */
function untilPhrase(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return '';
  if (n <= 0) {
    const late = Math.abs(n);
    const min = Math.floor(late / 60000);
    if (min < 60) return `已过期 ${Math.max(1, min)} 分钟`;
    const hour = Math.floor(min / 60);
    if (hour < 24) return `已过期 ${hour} 小时`;
    return `已过期 ${Math.floor(hour / 24)} 天`;
  }
  const min = Math.floor(n / 60000);
  if (min < 60) return `${Math.max(1, min)} 分钟后到期`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时后到期`;
  return `${Math.floor(hour / 24)} 天后到期`;
}

/**
 * 渲染成提示词块。没有到期项返回空串。
 *
 * 措辞刻意做成「提醒」而不是「命令」：她可以如实说做不了（blocked），
 * 但**不许装作没这回事**——这正是 feiyu 的「不许静默消失」。
 *
 * @param {Array} items due() 或 open() 的产物
 * @param {object} [p]
 * @param {number} [p.now]
 * @param {object} [p.config]
 * @returns {string}
 */
export function renderPromiseBlock(items, { now = Date.now(), config = {} } = {}) {
  const cfg = normalizePromiseConfig(config);
  if (!cfg.enabled) return '';
  const list = Array.isArray(items) ? items.filter((x) => x && x.text && x.status === 'open') : [];
  if (!list.length) return '';
  const shown = list.slice(0, cfg.maxInPrompt);
  const lines = ['【你答应过的事】下面这些是你自己说过的、还没结清的：'];
  for (const it of shown) {
    lines.push(`· ${it.text}（${untilPhrase(Number(it.dueAt) - now)}）`);
  }
  lines.push('做到就做到；做不到就如实说做不到（说清卡在哪），别装作没这回事。');
  if (list.length > shown.length) lines.push(`（另有 ${list.length - shown.length} 条没列出来。）`);
  return `${lines.join('\n')}\n\n`;
}

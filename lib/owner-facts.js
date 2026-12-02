/**
 * 主人事实账本（2026-11-26，借鉴 baishuyue/dsh-feiyu 的 facts 器官）。
 *
 * ## 要解决什么
 *
 * 记忆卡里 600 条 `records` 是**流水**——"他说中午吃了烧鸭"混在一堆聊天里。
 * 于是她会在第二天又问一遍「你中午吃啥了」。不是记性差，是**流水里查不出事实**：
 * 没有人把它抽成「午饭 = 烧鸭（11-26）」这种可以直接查的键值。
 *
 * feiyu 的做法：把这类话抽成结构化事实，**出门前有闸门**防止重复问。
 *
 * ## 我们的做法（比 feiyu 保守）
 *
 * 只抽**稳定的、会重复被问的**几类事实：吃了什么 / 在哪 / 在做什么 / 身体状况 / 心情。
 * 每类保留最近 N 条，带日期。注入提示词时只给「最近的几条」，
 * 并且明确写「这些你已经知道，别重复问」。
 *
 * ## 为什么不抽更多
 *
 * 抽得越多错得越多。**错认比漏认贵**：把她随口一句"想吃烧鸭"记成"午饭吃了烧鸭"，
 * 下次她会理直气壮地说错话。所以：
 *   · 只认**已经发生**的说法（"吃了" "去了" "在忙"），不认愿望（"想吃" "打算"）
 *   · 只认**主语是主人**的句子（她自己的事不算"主人事实"）
 *   · 抽不出来就不记，宁缺勿错
 *
 * @module surfcore/lib/owner-facts
 */
import fs from 'node:fs';
import path from 'node:path';

/** 事实类别。key 用于存储，label 用于提示词。 */
export const FACT_KINDS = Object.freeze({
  meal: { label: '吃的', max: 12 },
  place: { label: '在哪', max: 12 },
  doing: { label: '在做什么', max: 12 },
  body: { label: '身体', max: 8 },
  mood: { label: '心情', max: 8 },
});

export const DEFAULT_FACTS_CONFIG = Object.freeze({
  enabled: true,
  /** 每条事实最多留多少天（过期的问起来也没意义） */
  ttlDays: 14,
  /** 提示词里最多给几条 */
  maxInPrompt: 6,
});

export function normalizeFactsConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const int = (v, fallback, min, max) => {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };
  return {
    enabled: src.enabled !== false,
    ttlDays: int(src.ttlDays, DEFAULT_FACTS_CONFIG.ttlDays, 1, 365),
    maxInPrompt: int(src.maxInPrompt, DEFAULT_FACTS_CONFIG.maxInPrompt, 1, 20),
  };
}

/**
 * 抽取模式。每条给一个 kind 和一个"抓什么"的组。
 *
 * ⚠️ 全部用**已完成**的说法。愿望/计划一律不认：
 *   "想吃烧鸭" ≠ "吃了烧鸭"；"打算去公司" ≠ "在公司"。
 */
const EXTRACTORS = [
  // 吃了什么：我吃了/刚吃/中午吃/晚饭是
  {
    kind: 'meal',
    re: /(?:我)?(?:刚|今天|中午|晚上|早上|早饭|午饭|晚饭|夜宵)?(?:吃|喝)(?:了|过|的)?\s*([^\n，。！？,.!?]{1,18})/u,
  },
  // 在哪：我在/到了/在公司
  {
    kind: 'place',
    re: /我(?:现在|正)?(?:在|到了|回到)\s*([^\n，。！？,.!?]{1,14})/u,
  },
  // 在做什么：我在忙/我在写代码/在加班
  {
    kind: 'doing',
    re: /我(?:正)?在(?:忙|写|做|改|弄|加|赶|开|等|排|测|跑|学)\s*([^\n，。！？,.!?]{0,14})/u,
  },
  // 身体：头疼/感冒了/没睡好
  {
    kind: 'body',
    re: /(?:我)?(头疼|头痛|感冒|发烧|咳嗽|胃疼|肚子疼|腰疼|嗓子疼|不舒服|没睡好|失眠|过敏|牙疼)/u,
  },
  // 心情：累/烦/开心/难受
  {
    kind: 'mood',
    re: /(?:我)?(?:今天|现在|有点|好|真的|超级)?(累了|好累|很累|困了|烦|有点烦|难受|开心|高兴|难受死|emo了|崩了)/u,
  },
];

/** 这些词出现就整句跳过：愿望、计划、假设、否定。 */
const NOT_FACT = /[?？]|想(?:吃|去|要)|打算|准备(?:去|吃)|如果|假如|要是|可能|也许|说不定|没(?:吃|去)|不(?:吃|去|在)|要不要|以后|下次/u;

/**
 * 从主人说的一句话里抽事实。
 *
 * @param {string} text 主人发的原话
 * @param {object} [p]
 * @param {number} [p.now]
 * @param {object} [p.config]
 * @returns {Array<{kind:string, value:string}>} 可能 0 条，可能多条
 */
export function extractOwnerFacts(text, { now = Date.now(), config = {} } = {}) {
  const cfg = normalizeFactsConfig(config);
  if (!cfg.enabled) return [];
  const raw = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!raw || raw.length < 2) return [];
  const out = [];
  const seen = new Set();
  // 按句切：一句话里可能既有"吃"又有"累"
  for (const sentence of raw.split(/(?<=[。！？!?\n])/).map((s) => s.trim()).filter(Boolean)) {
    if (sentence.length > 100) continue; // 太长的是段落，不抽
    if (NOT_FACT.test(sentence)) continue; // 愿望/计划/否定整句跳过
    for (const { kind, re } of EXTRACTORS) {
      const m = re.exec(sentence);
      if (!m) continue;
      const value = String(m[1] ?? '').trim().replace(/[，。！？,.!?、]+$/u, '');
      if (!value || value.length < 1 || value.length > 20) continue;
      const dedupeKey = `${kind}:${value}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      out.push({ kind, value });
    }
  }
  return out;
}

export function createOwnerFacts({ file = '', config = {}, log = () => {} } = {}) {
  const cfg = () => normalizeFactsConfig(config);
  /** kind -> Array<{value, at}> */
  let items = {};

  const save = () => {
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify({ version: 1, items }, null, 2)}\n`, 'utf8');
    } catch (error) {
      log(`主人事实落盘失败：${String(error?.message ?? error).slice(0, 120)}`);
    }
  };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && typeof raw.items === 'object' && raw.items) items = raw.items;
  } catch { items = {}; }

  /** 丢掉过期和超量的。 */
  const prune = (now = Date.now()) => {
    const c = cfg();
    const cutoff = now - c.ttlDays * 24 * 60 * 60 * 1000;
    for (const kind of Object.keys(items)) {
      const list = Array.isArray(items[kind]) ? items[kind] : [];
      const alive = list.filter((x) => x && Number(x.at) >= cutoff);
      const cap = FACT_KINDS[kind]?.max ?? 12;
      items[kind] = alive.slice(-cap);
      if (!items[kind].length) delete items[kind];
    }
  };

  return {
    /**
     * 记一条事实。同 kind 同 value 的只更新时间，不重复堆。
     * @returns {{kind:string,value:string,at:number}|null}
     */
    add(kind, value, now = Date.now()) {
      const c = cfg();
      if (!c.enabled) return null;
      const k = String(kind ?? '').trim();
      const v = String(value ?? '').trim().slice(0, 20);
      if (!FACT_KINDS[k] || !v) return null;
      const list = Array.isArray(items[k]) ? items[k] : [];
      const hit = list.find((x) => x.value === v);
      if (hit) { hit.at = now; }
      else list.push({ value: v, at: now });
      items[k] = list;
      prune(now);
      save();
      return { kind: k, value: v, at: now };
    },

    /** 从主人一句话里抽并记。返回新记的条数。 */
    ingest(text, now = Date.now()) {
      const got = extractOwnerFacts(text, { now, config: cfg() });
      let n = 0;
      for (const { kind, value } of got) {
        if (this.add(kind, value, now)) n += 1;
      }
      return n;
    },

    /** 全部（调试/控制台用）。 */
    all() { return { ...items }; },

    /**
     * 渲染「你已经知道的主人的事」提示词块。
     *
     * 措辞刻意写「别重复问」——这是 feiyu 的闸门口径：
     * 他知道的事你还问，会显得没在听。
     *
     * @param {number} [now]
     * @returns {string}
     */
    promptBlock(now = Date.now()) {
      const c = cfg();
      if (!c.enabled) return '';
      prune(now);
      const rows = [];
      for (const [kind, meta] of Object.entries(FACT_KINDS)) {
        const list = Array.isArray(items[kind]) ? items[kind] : [];
        if (!list.length) continue;
        // 每类取最近一条：太久之前的细节问了也没意义
        const latest = list[list.length - 1];
        const days = Math.floor((now - Number(latest.at)) / (24 * 60 * 60 * 1000));
        const when = days <= 0 ? '今天' : days === 1 ? '昨天' : `${days} 天前`;
        rows.push({ kind, text: `${meta.label}：${latest.value}（${when}）`, at: Number(latest.at) });
      }
      if (!rows.length) return '';
      // 按时间从新到旧，只给最近的几条
      rows.sort((a, b) => b.at - a.at);
      const shown = rows.slice(0, c.maxInPrompt);
      const lines = ['【你已经知道的事】这些他说过，别重复问：'];
      for (const r of shown) lines.push(`· ${r.text}`);
      return `${lines.join('\n')}\n\n`;
    },

    _reset() { items = {}; save(); },
  };
}

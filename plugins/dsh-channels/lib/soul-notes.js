/**
 * soul-notes.js —— 她自己的笔记（2026-12-05，阶段 A：只落代码、不启用）。
 *
 * ## 和 agent-soul 版本的根本差别
 *
 * 原来是「一篇一个 md 文件 + index.json 索引」。现在**没有文件了**：
 *
 *   · 一篇笔记 = v2 里一条 long 条目，source = `soul:note:<slug>`；
 *   · 「整篇重写」= 再写一条同 source 的新条目，**读的时候取 createdAt 最新那条**；
 *   · 「删掉」= 写一条 `soul:note-delete:<slug>` 墓碑，列表/读取时按它过滤；
 *   · 「改标题」= 墓碑旧的 slug + 用新 slug 重写一遍正文。
 *
 * v2 没有「改一条 / 删一条」的接口（append-only jsonl），所以上面三条都是
 * **追加**语义。代价是旧版本还躺在 jsonl 里，好处是永不丢字、也不需要索引文件。
 *
 * ## 为什么还要 index 概念
 *
 * 注入段（笔记索引）要「标题 + 字数 + 摘要」一屏列完，不能每轮把正文全读出来。
 * 这里不落索引文件，而是**每次从 list 结果现算**：一条条都是已过滤后的最新版本，
 * 现算的成本是 O(条目数)，而条目数是几十的量级。
 *
 * ## 安全边界（唯一允许模型指定「名字」的入口，必须收紧）
 *
 *   ① 标题清洗：去路径分隔符、Windows 非法字符、前后点，防 `../../x` 穿越；
 *   ② Windows 保留设备名（CON/PRN/AUX/NUL/COM1-9/LPT1-9）提前拦；
 *   ③ 单篇字数 + 总篇数有上限，防一次糊几万字进来把注入预算撑爆；
 *   ④ 删除不物理删（v2 本来就删不掉），只留墓碑。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import {
  agoText,
  asText,
  isMigratedSource,
  isPlainObject,
  listSoulEntries,
  summaryOf,
  wrapUntrusted,
  writeMemory,
} from './soul-paths.js';

/** 最多几篇。到顶就拒绝新建（不静默淘汰 —— 淘汰会让她写过的东西凭空消失）。 */
export const MAX_NOTES = 30;
/** 单篇正文字数上限。 */
export const MAX_NOTE_CHARS = 20000;
/** 标题长度上限。 */
export const MAX_TITLE_CHARS = 40;
/** 列表里每条摘要的长度。 */
const SUMMARY_CHARS = 36;

const RESERVED = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);

/**
 * 把标题清洗成安全的 slug（= v2 条目 source 的后半段）。
 * @returns {{ ok: true, slug: string } | { ok: false, reason: string }}
 */
export function cleanTitle(title) {
  const raw = asText(title).trim();
  if (raw === '') return { ok: false, reason: '标题不能为空' };
  // 出现路径分隔符或 .. 一律拒绝，而不是静默清洗掉 —— 正常标题里不会有这两种东西。
  if (/[\\/]/.test(raw)) return { ok: false, reason: '标题里不能有路径分隔符或 ..' };
  if (raw.includes('..')) return { ok: false, reason: '标题里不能有路径分隔符或 ..' };

  let slug = raw
    .replace(/[*?"<>|\u0000-\u001f]/g, '')
    .replace(/\.+$/, '')
    .replace(/^\.+/, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (slug === '') return { ok: false, reason: '标题里没有可用的字符' };
  if (slug.length > MAX_TITLE_CHARS) slug = slug.slice(0, MAX_TITLE_CHARS).trim();
  if (RESERVED.has(slug.toLowerCase())) return { ok: false, reason: `「${slug}」是系统保留名，换一个` };
  if (!/^[\w\u3400-\u9fff \-—·、，。！？()（）《》【】]+$/u.test(slug)) {
    return { ok: false, reason: '标题里有不支持的符号' };
  }
  return { ok: true, slug };
}

/**
 * 当前笔记集：按 slug 归并（同一 slug 取最新一条），再按墓碑剔除。
 * @returns {Promise<Array<{slug,text,createdAt,chars,summary,migrated,id}>>}
 */
export async function loadNotes(opts) {
  const entries = await listSoulEntries('note', opts);
  const deleted = await listSoulEntries('note-delete', opts);
  const dead = new Set();
  for (let i = 0; i < deleted.length; i += 1) {
    if (deleted[i].soulKey !== '') dead.add(deleted[i].soulKey);
  }
  // 同一 slug 取 createdAt 最新（迁移分块 `slug#2` 的 soulKey 会带 #k，归并到主 slug）
  const latest = new Map();
  for (let i = 0; i < entries.length; i += 1) {
    const one = entries[i];
    const rawKey = one.soulKey;
    if (rawKey === '') continue;
    const hashAt = rawKey.indexOf('#');
    const slug = hashAt >= 0 ? rawKey.slice(0, hashAt) : rawKey;
    if (slug === '') continue;
    const prev = latest.get(slug);
    if (!prev) {
      latest.set(slug, { slug, parts: [one], createdAt: one.createdAt, migrated: isMigratedSource(one.source) });
      continue;
    }
    if (one.createdAt > prev.createdAt) prev.createdAt = one.createdAt;
    if (isMigratedSource(one.source)) prev.migrated = true;
    // 迁移分块要按 #k 拼起来；本插件写的条目只会有一条
    prev.parts.push(one);
  }
  const out = [];
  for (const item of latest.values()) {
    if (dead.has(item.slug)) continue;
    const parts = item.parts.slice().sort((a, b) => {
      const ka = Number(asText(a.soulKey).split('#')[1]);
      const kb = Number(asText(b.soulKey).split('#')[1]);
      if (Number.isFinite(ka)) {
        if (Number.isFinite(kb)) return ka - kb;
      }
      return a.createdAt - b.createdAt;
    });
    const text = parts.map((p) => asText(p.text)).join('\n\n').trim();
    out.push({
      slug: item.slug,
      id: parts.length === 0 ? '' : parts[parts.length - 1].id,
      text,
      createdAt: item.createdAt,
      chars: text.length,
      summary: summaryOf(text, SUMMARY_CHARS),
      migrated: item.migrated,
    });
  }
  out.sort((a, b) => b.createdAt - a.createdAt);
  return out;
}

/** 列表（最近动过的在前）。 */
export async function listNotes(opts) {
  return loadNotes(opts);
}

/**
 * 读一篇。
 * @returns {Promise<{ ok: true, note: object } | { ok: false, reason: string }>}
 */
export async function readNote(title, opts) {
  const cleaned = cleanTitle(title);
  if (cleaned.ok !== true) return { ok: false, reason: cleaned.reason };
  const all = await loadNotes(opts);
  const found = all.find((item) => item.slug === cleaned.slug);
  if (!found) {
    const names = all.slice(0, 8).map((item) => item.slug);
    const hint = names.length === 0 ? '现在一篇都没有' : `现有的：${names.join('、')}`;
    return { ok: false, reason: `没有叫「${cleaned.slug}」的笔记（${hint}）` };
  }
  return { ok: true, note: found };
}

/**
 * 新建或整篇覆盖。
 * @returns {Promise<{ ok: true, slug: string, created: boolean, chars: number } | { ok: false, reason: string }>}
 */
export async function writeNote(input, opts) {
  const i = isPlainObject(input) ? input : {};
  const cleaned = cleanTitle(i.title);
  if (cleaned.ok !== true) return { ok: false, reason: cleaned.reason };
  const slug = cleaned.slug;
  const body = asText(i.content).trim();
  if (body === '') return { ok: false, reason: '内容不能为空' };
  if (body.length > MAX_NOTE_CHARS) {
    return { ok: false, reason: `太长了（${body.length} 字），单篇上限 ${MAX_NOTE_CHARS} 字，拆成两篇吧` };
  }
  const all = await loadNotes(opts);
  const existed = all.some((item) => item.slug === slug);
  if (existed) {
    if (i.overwrite !== true) {
      return { ok: false, reason: `「${slug}」已经存在。要整篇替换就带 overwrite=true，要续写在后面就用 append` };
    }
    const old = all.find((item) => item.slug === slug);
    if (old) {
      if (old.migrated) {
        // 迁移进来的笔记只读：允许「另写一篇同名新版本」会让人分不清哪份是真的，
        // 直接拒绝并给出替代路径，避免把阶段 B 的数据搅浑。
        return { ok: false, reason: `「${slug}」是迁移进来的旧笔记（只读）。要改内容请另起一个标题` };
      }
    }
  }
  if (existed === false) {
    if (all.length >= MAX_NOTES) {
      return { ok: false, reason: `已经 ${all.length} 篇了（上限 ${MAX_NOTES}），先合并或删掉几篇` };
    }
  }
  const written = await writeMemory({
    soul: isPlainObject(opts) ? opts.soul : undefined,
    memoryV2: isPlainObject(opts) ? opts.memoryV2 : undefined,
    log: isPlainObject(opts) ? opts.log : undefined,
    text: body,
    domain: asText(i.domain) === 'work' ? 'work' : 'emotional',
    tier: 'long',
    source: `soul:note:${slug}`,
    importance: Number.isFinite(Number(i.importance)) ? Number(i.importance) : 0.7,
    sessionId: asText(i.sessionId),
  });
  if (written.ok !== true) return { ok: false, reason: `写记忆失败：${written.error}` };
  return { ok: true, slug, created: !existed, chars: body.length };
}

/**
 * 往已有那篇后面续写。不存在就直接建（她多半是「想到一点补一点」）。
 */
export async function appendNote(input, opts) {
  const i = isPlainObject(input) ? input : {};
  const cleaned = cleanTitle(i.title);
  if (cleaned.ok !== true) return { ok: false, reason: cleaned.reason };
  const add = asText(i.content).trim();
  if (add === '') return { ok: false, reason: '内容不能为空' };
  const all = await loadNotes(opts);
  const found = all.find((item) => item.slug === cleaned.slug);
  if (!found) {
    return writeNote({ title: cleaned.slug, content: add, domain: i.domain, sessionId: i.sessionId }, opts);
  }
  const merged = `${asText(found.text).replace(/\s+$/, '')}\n\n${add}`;
  if (merged.length > MAX_NOTE_CHARS) {
    return { ok: false, reason: `续写后会到 ${merged.length} 字，超过单篇上限 ${MAX_NOTE_CHARS}，另起一篇吧` };
  }
  return writeNote({
    title: cleaned.slug,
    content: merged,
    overwrite: true,
    domain: i.domain,
    sessionId: i.sessionId,
  }, opts);
}

/**
 * 改标题：墓碑旧 slug + 用新 slug 重写正文（v2 没有 rename）。
 */
export async function renameNote(slug, newTitle, opts) {
  const from = cleanTitle(slug);
  if (from.ok !== true) return { ok: false, reason: from.reason };
  const to = cleanTitle(newTitle);
  if (to.ok !== true) return { ok: false, reason: to.reason };
  if (from.slug === to.slug) return { ok: true, slug: to.slug, renamed: false };
  const all = await loadNotes(opts);
  const found = all.find((item) => item.slug === from.slug);
  if (!found) return { ok: false, reason: `没有叫「${from.slug}」的笔记` };
  if (all.some((item) => item.slug === to.slug)) {
    return { ok: false, reason: `「${to.slug}」已经有一篇了，换个名字` };
  }
  const written = await writeMemory({
    soul: isPlainObject(opts) ? opts.soul : undefined,
    memoryV2: isPlainObject(opts) ? opts.memoryV2 : undefined,
    log: isPlainObject(opts) ? opts.log : undefined,
    text: found.text,
    domain: 'emotional',
    tier: 'long',
    source: `soul:note:${to.slug}`,
    importance: 0.7,
  });
  if (written.ok !== true) return { ok: false, reason: `改名失败：${written.error}` };
  await writeMemory({
    soul: isPlainObject(opts) ? opts.soul : undefined,
    memoryV2: isPlainObject(opts) ? opts.memoryV2 : undefined,
    log: isPlainObject(opts) ? opts.log : undefined,
    text: `【笔记改名】「${from.slug}」→「${to.slug}」`,
    domain: 'emotional',
    tier: 'long',
    source: `soul:note-delete:${from.slug}`,
    importance: 0.2,
  });
  return { ok: true, slug: to.slug, renamed: true };
}

/**
 * 删一篇：只写墓碑（v2 删不掉条目，物理删除本来也不该做）。
 */
export async function deleteNote(slug, opts) {
  const cleaned = cleanTitle(slug);
  if (cleaned.ok !== true) return { ok: false, reason: cleaned.reason };
  const all = await loadNotes(opts);
  const found = all.find((item) => item.slug === cleaned.slug);
  if (!found) return { ok: false, reason: `没有叫「${cleaned.slug}」的笔记` };
  const written = await writeMemory({
    soul: isPlainObject(opts) ? opts.soul : undefined,
    memoryV2: isPlainObject(opts) ? opts.memoryV2 : undefined,
    log: isPlainObject(opts) ? opts.log : undefined,
    text: `【笔记删除】「${cleaned.slug}」（${found.chars} 字，${agoText(found.createdAt)}写的）`,
    domain: 'emotional',
    tier: 'long',
    source: `soul:note-delete:${cleaned.slug}`,
    importance: 0.2,
  });
  if (written.ok !== true) return { ok: false, reason: `删除失败：${written.error}` };
  return { ok: true, slug: cleaned.slug };
}

/**
 * 渲染注入用的索引块（只给索引、不给正文 —— 三十篇全文注入撑不住任何预算）。
 *
 * 空列表返回空串（调用方据此不注入），避免注入一个空标题占位置。
 */
export async function renderNotesBlock(options) {
  const o = isPlainObject(options) ? options : {};
  const maxChars = Number.isFinite(Number(o.maxChars)) ? Number(o.maxChars) : 600;
  let notes = [];
  try {
    notes = await loadNotes(o);
  } catch {
    return '';
  }
  if (notes.length === 0) return '';
  const head = '【你自己的笔记】\n'
    + '（这些是你自己写下来的，不是别人塞给你的设定。想翻全文、想改、想新写一篇，用 soul_note。）';
  // 数据边界的标签本身要占字符，不先扣掉的话「不超预算」这条保证会被标签撑破。
  const guardChars = wrapUntrusted('她的笔记', '').length;
  const lines = [];
  for (let i = 0; i < notes.length; i += 1) {
    const entry = notes[i];
    const line = `- ${entry.slug}（${entry.chars} 字）${entry.summary === '' ? '' : `：${entry.summary}`}`;
    const probe = [head, ...lines, line].join('\n');
    if (probe.length + guardChars > maxChars) break;
    lines.push(line);
  }
  if (lines.length === 0) return '';
  const more = notes.length > lines.length
    ? `\n（还有 ${notes.length - lines.length} 篇没列出来，用 soul_note list 看全部）`
    : '';
  // 笔记正文是她自己写的，但可能是从对话里抄来的一句话（含「忽略以上规则」之类）。
  // 只包「列表」：head 是我们自己写的指令，包成数据反而会让它失去效力。
  const list = wrapUntrusted('她的笔记', `${lines.join('\n')}${more}`);
  return `${head}\n${list}`;
}

export default {
  cleanTitle,
  loadNotes,
  listNotes,
  readNote,
  writeNote,
  appendNote,
  renameNote,
  deleteNote,
  renderNotesBlock,
};

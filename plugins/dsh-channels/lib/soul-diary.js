/**
 * soul-diary.js —— 每日摘录（2026-12-05，阶段 A：只落代码、不启用）。
 *
 * ## 语义没变，存储全变了
 *
 * agent-soul 的摘录是 `agents/diary/excerpt/YYYY-MM-DD.md`，一天一篇、
 * 首行日期由插件补、条目以「- 」开头。现在：
 *
 *   · 一天 = v2 里一条 long 条目，source = `soul:diary:<YYYY-MM-DD>`；
 *   · 「整篇重写」= 再写一条同 source 的新条目（读时取最新）；
 *   · 正文首行仍由插件补 `# YYYY-MM-DD`，条目仍以「- 」开头（保持原格式可读）。
 *
 * ## 为什么日期要白名单
 *
 * 日期会拼进 source，也会进正文标题。不拦的话 `date=../private/2026-11-02`
 * 这类输入会把「公开日记」指到别处去 —— 虽然 v2 里没有目录可穿越，
 * 但 source 会变成一个谁也认不出的键，以后按日期查就永远查不到。
 * 所以：格式、真实存在、不写未来、只往回 14 天，四条都判。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import {
  asText,
  isDiaryDateKey,
  isPlainObject,
  listSoulEntries,
  pad2,
  todayKey,
  writeMemory,
  yesterdayKey,
} from './soul-paths.js';

const DAY_MS = 86400000;
/** 能往回补多少天（与 agent-soul 的 MAX_BACK_DAYS 一致）。 */
const MAX_BACK_DAYS = 14;
/** 一天摘录的原始正文字数上限。 */
const MAX_EXCERPT_CHARS = 20000;
/** look 时列最近几天。 */
const LOOK_DAYS = 7;

/**
 * 校验日期。空串 = 昨天（跟触发时机一致）。
 *
 * 拦未来和太久以前的原因（照抄 agent-soul 的注释）：
 * 能写「2027-01-01」的话，看门狗以后每天都会认为「昨天没写」，于是一遍遍重写；
 * 写「2020-01-01」则是在往归档里塞不存在的日子。
 *
 * @returns {{ ok: true, date: string } | { ok: false, reason: string }}
 */
export function checkDiaryDate(raw, now) {
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const text = asText(raw).trim();
  const key = text === '' ? yesterdayKey(at) : text;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) {
    return { ok: false, reason: `日期要写成 YYYY-MM-DD（收到的是「${key}」）` };
  }
  const d = new Date(`${key}T00:00:00`);
  if (Number.isNaN(d.getTime())) return { ok: false, reason: `「${key}」不是一个真实日期` };
  // Date 会把 2026-02-30 悄悄滚成 03-02，回读一遍才能挡住这种「看起来合法」的日期
  const back = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  if (back !== key) return { ok: false, reason: `「${key}」不存在这一天` };

  const todayStart = new Date(`${todayKey(at)}T00:00:00`).getTime();
  const t = d.getTime();
  if (t > todayStart) return { ok: false, reason: '不能写还没过完的日子' };
  if (todayStart - t > MAX_BACK_DAYS * DAY_MS) {
    return { ok: false, reason: `只能写最近 ${MAX_BACK_DAYS} 天里的摘录` };
  }
  return { ok: true, date: key };
}

/**
 * 清洗摘录正文：只留「- 」开头的条目、去时间戳/标题、去空行。
 * 她把整篇 markdown 塞进来也不会写出格式错的东西。
 * @returns {string[]} 条目行（不含「- 」前缀）
 */
export function excerptLines(text) {
  const out = [];
  const rows = asText(text).split(/\r?\n/);
  for (let i = 0; i < rows.length; i += 1) {
    let line = rows[i].trim();
    if (line === '') continue;
    // 去掉她可能写进来的标题行与日期行
    if (/^#{1,6}\s/.test(line)) continue;
    if (/^\d{4}-\d{2}-\d{2}/.test(line)) continue;
    line = line.replace(/^[-*•]\s*/, '');
    line = line.replace(/^\d{1,2}:\d{2}(?::\d{2})?\s*/, '');
    line = line.trim();
    if (line === '') continue;
    out.push(line.slice(0, 400));
  }
  return out;
}

/** 条目行 → 落盘正文（首行日期由插件补）。 */
export function renderExcerptBody(dateKey, lines) {
  const head = `# ${dateKey}`;
  const body = lines.map((line) => `- ${line}`).join('\n');
  return `${head}\n\n${body}`;
}

/**
 * 读某一天的摘录条目（没有就是空数组）。
 * @returns {Promise<string[]>}
 */
export async function readExcerpt(dateKey, opts) {
  if (isDiaryDateKey(dateKey) !== true) return [];
  const entries = await listSoulEntries('diary', opts);
  let best = null;
  for (let i = 0; i < entries.length; i += 1) {
    const one = entries[i];
    if (one.soulKey !== dateKey) continue;
    if (!best) { best = one; continue; }
    if (one.createdAt > best.createdAt) best = one;
  }
  if (!best) return [];
  return excerptLines(best.text);
}

/**
 * 写一天的摘录（已存在时必须显式 overwrite —— 这是唯一一条「一次调用覆盖整篇成品」的路径）。
 *
 * @returns {Promise<{ ok: boolean, date?: string, chars?: number, existed?: boolean, reason?: string }>}
 */
export async function writeExcerpt(input, opts) {
  const i = isPlainObject(input) ? input : {};
  const checked = checkDiaryDate(i.date);
  if (checked.ok !== true) return { ok: false, reason: checked.reason };
  const body = asText(i.content).trim();
  if (body === '') return { ok: false, reason: '正文不能空' };
  if (body.length > MAX_EXCERPT_CHARS) {
    return {
      ok: false,
      reason: `摘录太长（${body.length} 字，上限 ${MAX_EXCERPT_CHARS}）—— 摘录是一行一条的事实，请精简后再写。`,
    };
  }
  const lines = excerptLines(body);
  if (lines.length === 0) return { ok: false, reason: '正文里没有可用条目（每条一行，不用写日期）' };

  const existed = (await readExcerpt(checked.date, opts)).length > 0;
  if (existed) {
    if (i.overwrite !== true) {
      return {
        ok: false,
        reason: `${checked.date} 的摘录已经写好了。真要整篇重写请带 overwrite=true；`
          + '想补写几条请用 action=look 读出来再重写完整正文。',
      };
    }
  }
  const text = renderExcerptBody(checked.date, lines);
  const written = await writeMemory({
    soul: isPlainObject(opts) ? opts.soul : undefined,
    memoryV2: isPlainObject(opts) ? opts.memoryV2 : undefined,
    log: isPlainObject(opts) ? opts.log : undefined,
    text,
    domain: 'emotional',
    tier: 'long',
    source: `soul:diary:${checked.date}`,
    importance: 0.6,
    sessionId: asText(i.sessionId),
  });
  if (written.ok !== true) return { ok: false, reason: `写盘失败：${written.error}` };
  return { ok: true, date: checked.date, chars: text.length, existed };
}

/**
 * 最近 LOOK_DAYS 天写了没有（等价于 agent-soul 的 action=look）。
 * @returns {Promise<Array<{ date: string, count: number, head: string }>>}
 */
export async function lookRecent(opts) {
  const out = [];
  const now = Date.now();
  for (let i = 0; i <= LOOK_DAYS - 1; i += 1) {
    const at = now - i * DAY_MS;
    const key = todayKey(at);
    const lines = await readExcerpt(key, opts);
    if (lines.length === 0) {
      out.push({ date: key, count: 0, head: '还没写' });
      continue;
    }
    const head = lines.slice(0, 2).join(' / ');
    out.push({ date: key, count: lines.length, head });
  }
  return out;
}

export default { checkDiaryDate, excerptLines, renderExcerptBody, readExcerpt, writeExcerpt, lookRecent };

/**
 * 私人经历回声闸（纯函数，无 IO 判定；索引构建另给一个带 IO 的入口）。
 *
 * 2026-11-24 主人要求：「和别人聊天或评论的时候不能提到我个人信息和经历，还有各种密钥」。
 *
 * 为什么必须有这一层：
 *   · 打开 `memoryCard.includeQqInBili` 之后，B站 那个她会读到主人的私人记忆
 *     （第一次见面、最初的日子、和主人的对话原话）。**读得到**是为了让她是同一个人；
 *     **说出去**是事故 —— B站 评论/动态是公开面，发出去收不回来。
 *   · 提示词里写「不要说」只是概率约束。模型一旦把记忆原句当谈资复述，
 *     正则才是唯一确定性的拦截点。
 *
 * 判定口径（宁可漏一点点，不要误伤到没法说话）：
 *   · 只认**连续片段命中**：把出站文本切成 N 字滑窗，任何一格出现在私人语料里就命中；
 *   · N 取 10（默认）：中文 10 字连续重合，基本只可能是复述，不是巧合；
 *   · 语料只取**主人私人记录**（scope=qq 且私聊/owner），不取 B站 公开见闻 ——
 *     否则她自己看过的视频标题也会被当成"不能说的经历"。
 *   · 明确**不拦**：单个词、常见成语、她自己编的句子。误伤比漏拦更难用。
 *
 * 这一层只管「要不要发」，不改写内容。命中时给的是「换一句说」的下一步，
 * 不是「你违规了」的审判（AGENTS 1.7：失败要可见且可行动）。
 */

/** 默认滑窗长度：10 个汉字连续重合，几乎只可能是复述。 */
export const ECHO_WINDOW = 10;

/** 太短的记录不建索引：一句话不到 10 字，切不出滑窗，也没有辨识度。 */
const MIN_SOURCE_CHARS = ECHO_WINDOW;

/** 这些是对话里的语气填充，出现在任何人嘴里都正常，不建索引（否则天天误伤）。 */
const FILLER_RE = /^(好的|嗯嗯|哈哈|谢谢|收到|可以|没问题|我知道了|你说得对|行吧|好吧|是的|对啊|真的吗|怎么了)$/;

function normalizeForEcho(text) {
  return String(((__lv1) => { if (__lv1 !== null) { if (__lv1 !== undefined) return __lv1; } return ''; })(text))
    .replace(/\s+/g, '')
    .replace(/[，。！？、；：""''（）《》【】…—～·,.!?;:"'()<>\[\]]/g, '');
}

/**
 * 从「主人私人记录」里建一张 N-gram 索引。
 *
 * @param {Array<{text?:string,title?:string,botReply?:string,scope?:string,platform?:string,private?:boolean,isOwner?:boolean,source?:string}>} records
 * @param {{window?:number}} options
 * @returns {{grams:Set<string>, window:number, sources:number}}
 */
export function buildPrivateEchoIndex(records, { window = ECHO_WINDOW } = {}) {
  const n = Math.max(6, Math.min(24, ((__lv2) => { if (__lv2) return __lv2; return ECHO_WINDOW; })(Number(window))));
  const grams = new Set();
  let sources = 0;
  for (const record of Array.isArray(records) ? records : []) {
    if (((__lv3) => { if (__lv3) return __lv3; return record.sensitive; })(!record)) continue;
    // 只收主人的私人面：私聊 or owner 标记。
    //
    // 2026-11-24 扩大口径（用户选 A「全共享」之后必须补的一步）：
    // 以前只收 `scope=qq`，因为那时 B站/抖音 的私信根本没进记忆。
    // 现在它们会进记忆了 —— 如果不一起收进来，**抖音私聊里主人说的话**就能被
    // 原句复述到 B站 公开评论区，闸却是空的。凡「私聊」一律算私人语料。
    //
    // 仍然排除：B站 公开见闻（视频/动态/评论 —— 那些本来就是"可以聊"的）、
    // 群聊（公开面）、scope=shared。
    const scope = String(((__lv4) => { if (__lv4 !== null) { if (__lv4 !== undefined) return __lv4; } return ''; })(record.scope));
    const platform = String(((__lv5) => { if (__lv5 !== null) { if (__lv5 !== undefined) return __lv5; } return ''; })(record.platform));
    const source = String(((__lv6) => { if (__lv6 !== null) { if (__lv6 !== undefined) return __lv6; } return ''; })(record.source));
    const isPrivate = ((__lv7) => { if (__lv7) return __lv7; return /-(private|owner)$/.test(source); })(((__lv8) => { if (__lv8) return __lv8; return source.startsWith('qq-private'); })(record.private === true));
    const isOwner = ((__lv9) => { if (__lv9) return __lv9; return ((__lv10) => { if (!__lv10) return __lv10; return record.tags.includes('owner'); })(Array.isArray(record.tags)); })(record.isOwner === true);
    if (((__lv11) => { if (__lv11) return __lv11; return platform === 'pet'; })(((__lv12) => { if (__lv12) return __lv12; return scope === 'pet'; })(scope === 'shared'))) continue;
    if (((__lv13) => { if (__lv13) return __lv13; return platform === 'bili'; })(scope === 'bili')) {
      // B站 记录只有「私聊」才进索引；看过的视频/发过的评论不算私人语料。
      if (!isPrivate) continue;
    }
    if (((__lv14) => { if (!__lv14) return __lv14; return !isOwner; })(!isPrivate)) continue;

    const parts = [record.text, record.title, record.botReply].filter(Boolean);
    let added = false;
    for (const part of parts) {
      const text = normalizeForEcho(part);
      if (text.length < MIN_SOURCE_CHARS) continue;
      if (FILLER_RE.test(text)) continue;
      for (let i = 0; i + n <= text.length; i += 1) grams.add(text.slice(i, i + n));
      added = true;
    }
    if (added) sources += 1;
  }
  return { grams, window: n, sources };
}

/**
 * 在准备发出去的正文里找「私人经历回声」。
 *
 * @param {string} text 出站正文
 * @param {{grams?:Set<string>, window?:number}} index buildPrivateEchoIndex 的结果
 * @returns {Array<{fragment:string, index:number}>} 命中的连续片段（最多 3 条，够定位就行）
 */
export function findPrivateEcho(text, { grams, window = ECHO_WINDOW } = {}) {
  const raw = String(((__lv15) => { if (__lv15 !== null) { if (__lv15 !== undefined) return __lv15; } return ''; })(text));
  if (((__lv16) => { if (__lv16) return __lv16; return !grams.size; })(((__lv17) => { if (__lv17) return __lv17; return !grams; })(!raw.trim()))) return [];
  const n = Math.max(6, Math.min(24, ((__lv18) => { if (__lv18) return __lv18; return ECHO_WINDOW; })(Number(window))));
  const hits = [];
  const seen = new Set();
  // 保留原始下标：要在原文里报位置，所以边扫边记「归一化字符 → 原文下标」。
  const chars = [];
  const at = [];
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (((__lv19) => { if (__lv19) return __lv19; return /[，。！？、；：""''（）《》【】…—～·,.!?;:"'()<>\[\]]/.test(ch); })(/\s/.test(ch))) continue;
    chars.push(ch);
    at.push(i);
  }
  const flat = chars.join('');
  for (let i = 0; i + n <= flat.length; i += 1) {
    const gram = flat.slice(i, i + n);
    if (!grams.has(gram)) continue;
    // 同一个片段只报一次：连续命中时把窗口并成一条。
    const start = at[i];
    const key = gram;
    if (seen.has(key)) continue;
    seen.add(key);
    hits.push({ fragment: gram, index: start });
    if (hits.length >= 3) break;
  }
  return hits;
}

/**
 * 主人个人信息里「即使被换种说法讲出来也不能说」的那些形态。
 *
 * 为什么单独一条正则、而不是靠 N-gram 语料：
 *   · 生日/籍贯/住址会被**改写**后说出（「01年11月11」「福安那边」），
 *     N-gram 抓的是原句连续片段，改写后就漏了；
 *   · 这类信息一旦公开就是永久暴露，误伤成本（少说一句）远低于漏拦。
 *
 * 故意**不**在这里拦：年份单独出现（聊 2001 年的剧很正常）、省份名单独出现。
 * 只在「生日/出生/老家/住在/籍贯」这类**语境词**旁边才拦，避免把普通聊天全打死。
 */
const PERSONAL_INFO_RE = new RegExp([
  // 出生 / 生日：带日期或「出生」语境
  String.raw`(?:出生|生于|生日|出生日期)[^\n]{0,12}?(\d{2,4}\s*[年./-]\s*\d{1,2}|\d{1,2}\s*月\s*\d{1,2})`,
  String.raw`(\d{4}\s*[年./-]\s*\d{1,2}\s*[月./-]\s*\d{1,2})[^\n]{0,8}?(?:出生|生的|生日)`,
  // 籍贯 / 老家 / 住址 / 工作单位
  String.raw`(?:籍贯|老家|住在|家住|住址|工作单位|在[^\n]{0,6}上班)`,
].join('|'), 'i');

/**
 * 在准备发出去的正文里找「主人个人信息」的命中。
 *
 * @param {string} text
 * @returns {Array<{kind:string, fragment:string, index:number}>}
 */
export function findPersonalInfo(text) {
  const raw = String(((__lv20) => { if (__lv20 !== null) { if (__lv20 !== undefined) return __lv20; } return ''; })(text));
  if (!raw.trim()) return [];
  const hits = [];
  const re = new RegExp(PERSONAL_INFO_RE.source, 'gi');
  let m;
  while ((m = re.exec(raw)) !== null) {
    hits.push({ kind: 'personal-info', fragment: m[0].slice(0, 24), index: m.index });
    if (hits.length >= 3) break;
  }
  return hits;
}

/** 出站前的人话拒绝语（带下一步，不是审判）。 */
export function formatPrivateEchoError(hits, surface = '公开内容') {
  const sample = (((__lv21) => { if (__lv21 !== null) { if (__lv21 !== undefined) return __lv21; } return []; })(hits)).map((h) => `「${h.fragment}」`).slice(0, 2).join('、');
  return `这条${surface}里有主人私下说过的原话${sample ? `（${sample}）` : ''}。`
    + '那些是你们之间的事，不是可以对外讲的谈资：换成你自己的话说，或者聊别的。'
    + '（记忆是给你理解他用的，不是引用的素材。）';
}

/** 个人信息的拒绝语：说法和「复述经历」不同，因为改法不同（删掉就行）。 */
export function formatPersonalInfoError(hits, surface = '公开内容') {
  const sample = (((__lv22) => { if (__lv22 !== null) { if (__lv22 !== undefined) return __lv22; } return []; })(hits)).map((h) => `「${h.fragment}」`).slice(0, 2).join('、');
  return `这条${surface}里带了主人的真实信息${sample ? `（${sample}）` : ''}。`
    + '生日、籍贯、住址、单位这类东西不能出现在公开内容里：删掉再发，'
    + '有人问就说不知道。';
}


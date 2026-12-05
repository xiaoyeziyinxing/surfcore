/**
 * soul-persona.js —— 人格注入段（2026-12-05，阶段 A：只落代码、不启用）。
 *
 * ## 为什么是「确定性列出」而不是 recall
 *
 * agent-soul 的人格段是 `composePersona()` 直接读 AGENT.md 拼出来的，逐字节稳定。
 * v2 的 recall() 是关键词触发、还带阈值和低置信兜底 —— 拿它当人格来源会出现
 * 「这一轮忽然不认识自己」这种事故。所以这里只做一件事：
 *
 *   把 v2 里 source 以 `soul-migrate:persona:` / `soul:persona:` 开头的 long/short
 *   条目全部取出来，按 soulKey（小节序号）稳定排序，拼成一段。
 *
 * 不靠召回、不靠关键词、不看当前对话 —— 每轮同样的库内容必然得到同样的字节。
 *
 * ## 为什么带缓存
 *
 * 人格段是**每轮都重发**的常驻成本，而且它一变 prefix cache 就整段失效。
 * 所以按「条目 id + createdAt 的指纹」缓存：库没变就返回上次那段原文，
 * 变了立刻重算（不是等满 N 轮）。
 *
 * ## 段名与顺序
 *
 * name = `channels:persona`，order = 260，required = true。
 * 与 agent-soul 的 `soul:persona` 同序位：两者同时开着会**两份人格**，
 * 所以阶段 B 切换时必须先关 agent-soul（见迁移方案 §5 阶段 4）。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import { PERSONA_GUARD, asText, isPlainObject, listSoulEntries } from './soul-paths.js';
import { createSyncSegment } from './soul-segment-cache.js';

/** 人格正文上限（与 agent-soul composePersona 的 40000 同量级）。 */
const MAX_PERSONA_CHARS = 40000;

/** 缓存：一个进程一份（人格不区分会话，全局共享）。 */
let cache = { sig: '', text: '' };

/** 指纹：条目 id + createdAt 串起来取短哈希（顺序无关，靠排序后再算）。 */
function sigOf(entries) {
  const parts = [];
  for (let i = 0; i < entries.length; i += 1) {
    parts.push(`${entries[i].id}:${entries[i].createdAt}`);
  }
  const s = parts.join('|');
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${entries.length}-${h.toString(16)}`;
}

/** soulKey 排序：纯数字按数值（persona:1 < persona:10），否则按字典序。 */
function compareKey(a, b) {
  const na = Number(a.soulKey);
  const nb = Number(b.soulKey);
  if (Number.isFinite(na)) {
    if (Number.isFinite(nb)) return na - nb;
  }
  return String(a.soulKey).localeCompare(String(b.soulKey));
}

/**
 * 读人格条目并拼装（不做缓存，供诊断/设置页用）。
 * @param {{ soul?: object, memoryV2?: object, log?: Function }} opts
 * @returns {Promise<{ text: string, count: number, sig: string }>}
 */
export async function composePersona(opts) {
  const entries = await listSoulEntries('persona', opts);
  if (entries.length === 0) return { text: '', count: 0, sig: '0-0' };
  const sorted = entries.slice().sort(compareKey);
  const sig = sigOf(sorted);
  const parts = [];
  let total = 0;
  for (let i = 0; i < sorted.length; i += 1) {
    const body = asText(sorted[i].text).trim();
    if (body === '') continue;
    if (total + body.length > MAX_PERSONA_CHARS) break;
    parts.push(body);
    total += body.length;
  }
  if (parts.length === 0) return { text: '', count: 0, sig };
  return { text: parts.join('\n\n'), count: parts.length, sig };
}

/**
 * 取人格段正文（带缓存）。空串 = 这一轮不注入（库里没有人格条目）。
 * 失败一律返回空串：人格段挂了不该把会话搞死。
 * @param {{ soul?: object, memoryV2?: object, log?: Function }} opts
 */
export async function personaText(opts) {
  const composed = await composePersona(opts);
  if (composed.text === '') return '';
  if (composed.sig === cache.sig) return cache.text;
  // 人格正文不进 untrusted_data（语义是要遵守的设定），只加前置声明。
  const text = `${PERSONA_GUARD}\n\n${composed.text}`;
  cache = { sig: composed.sig, text };
  return text;
}

/** 测试/热重载用：丢掉人格缓存。 */
export function resetPersonaCache() {
  cache = { sig: '', text: '' };
}

/**
 * 把人格段挂到 systemPrompt 上。
 *
 * @param {object} ctx 插件上下文（ctx.get('systemPrompt') 或 ctx.systemPrompt）
 * @param {{ getSoulConfig: () => object, log?: (msg: string) => void }} options
 *   getSoulConfig 每次求值都调一次：设置页把 soul.enabled 关掉后，
 *   下一轮段正文立刻变空，不用重启插件。
 * @returns {{ ok: boolean, reason?: string }}
 */
export function registerPersonaSegment(ctx, options) {
  const o = isPlainObject(options) ? options : {};
  const log = typeof o.log === 'function' ? o.log : () => {};
  const getCfg = typeof o.getSoulConfig === 'function' ? o.getSoulConfig : () => ({});
  let systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : null;
  if (!systemPrompt) systemPrompt = ctx.systemPrompt;
  if (!systemPrompt) return { ok: false, reason: 'systemPrompt 不可用' };
  if (typeof systemPrompt.context !== 'function') return { ok: false, reason: 'systemPrompt.context 不可用' };

  // 内核 assemble()/resolveContext() 是同步求值，text 回调**必须**返回字符串；
  // 返回 Promise 会变成 `text.indexOf is not a function`（整轮在第一步前失败）。
  const segment = createSyncSegment({
    name: 'channels:persona',
    ttlMs: 15000,
    log,
    compute: async () => {
      try {
        const cfg = isPlainObject(getCfg()) ? getCfg() : {};
        if (cfg.enabled !== true) return '';
        return await personaText({
          soul: cfg,
          memoryV2: isPlainObject(o.memoryV2Cfg) ? o.memoryV2Cfg : undefined,
          log,
        });
      } catch (error) {
        log(`⚠️ 人格段求值失败（本轮不注入）：${asText(error ? error.message : error).slice(0, 160)}`);
        return '';
      }
    },
  });

  const mount = () => {
    try {
      segment.warm();
      return systemPrompt.context({
        name: 'channels:persona',
        order: 260,
        // required：人格是「她是谁」。精简上下文（includeRuntimeContext=false）时
        // 也不能整个丢掉 —— 那种模式下 agent 会变得没有身份。
        required: true,
        text: segment,
      });
    } catch (error) {
      const msg = asText(error ? error.message : error);
      // 幂等保护：loader 偶尔会在无 scope 的 ctx 上装配两次，同名重复注册会抛。
      if (msg.includes('already registered')) {
        log('人格段已注册，跳过重复注册');
        return null;
      }
      log(`人格段挂载失败：${msg.slice(0, 160)}`);
      return null;
    }
  };

  try {
    if (typeof ctx.effect === 'function') {
      ctx.effect(mount, 'dsh-channels: persona context');
    } else {
      mount();
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: asText(error ? error.message : error) };
  }
}

export default { registerPersonaSegment, personaText, composePersona, resetPersonaCache };

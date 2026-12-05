/**
 * soul-index.js —— soul 模块的装配入口（2026-12-05，阶段 A：只落代码、不启用）。
 *
 * ## 一句话
 *
 * `channels.json` 的 `soul.enabled === true` 时：四个工具在 tools.js 里注册
 * （见 registerChannelTools），人格段与惦记段在 host.js 里挂上（见本文件的
 * registerSoulSegments）。默认 false，所以现在装上去**什么都不发生**。
 *
 * ## 为什么拆成「工具」和「段」两处装配
 *
 *   · 工具注册归 tools.js（与 channel_* 三个工具同一处，便于统一记日志与幂等处理）；
 *   · 系统提示段归 host.js（那里才有 apply(ctx) 的生命周期，段要用 ctx.effect 跟插件走）。
 *
 * 本文件只放两样东西：配置归一（normalizeSoulConfig）+ 段的挂载（registerSoulSegments）。
 * 任何失败都只记日志，绝不抛到 apply() 外面 —— soul 挂了不能连累通道层。
 *
 * ## 开关怎么开（阶段 B 用）
 *
 *   ~/.dsh/surfcore/channels.json 顶层加：
 *     "soul": { "enabled": true, "source": "v2", "mirror": false }
 *
 * 改完要重启 DSH（工具与系统提示段都是装配期注册的）。
 * `soul.mirror` 现在没有实现镜像写（阶段 A 不写 agent-soul 的任何文件），
 * 保留字段只为阶段 B 决定「要不要双写观察期」。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import { asText, isPlainObject } from './soul-paths.js';
import { createSyncSegment } from './soul-segment-cache.js';
import { registerPersonaSegment } from './soul-persona.js';
import { renderGoalsBlock } from './soul-goal.js';
import { renderNotesBlock } from './soul-notes.js';

/** soul 段的默认值（与 store.js 的 SOUL_DEFAULTS 必须一致）。 */
export const SOUL_DEFAULTS = {
  enabled: false,
  source: 'v2',
  mirror: false,
};

/** 把外部传入的 soul 段归一成稳定形状（不认识的字段原样保留，供阶段 B 扩展）。 */
export function normalizeSoulConfig(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const out = { ...SOUL_DEFAULTS };
  out.enabled = src.enabled === true;
  out.source = asText(src.source).trim() === '' ? SOUL_DEFAULTS.source : asText(src.source).trim();
  out.mirror = src.mirror === true;
  if (asText(src.v2ModulePath).trim() !== '') out.v2ModulePath = asText(src.v2ModulePath).trim();
  if (asText(src.v2DataDir).trim() !== '') out.v2DataDir = asText(src.v2DataDir).trim();
  if (isPlainObject(src.persona)) out.persona = src.persona;
  return out;
}

/**
 * 笔记索引段（order 250，2026-12-05 补）：对齐 agent-soul 的 soul:notes。
 * 只注入标题索引（renderNotesBlock 自带 600 字预算与数据边界包装），不注全文；
 * 空列表返回空串不占位。开关开着、库里没笔记时等于没有这一段。
 */
function registerNotesSegment(ctx, options) {
  const o = isPlainObject(options) ? options : {};
  const log = typeof o.log === 'function' ? o.log : () => {};
  const getCfg = typeof o.getSoulConfig === 'function' ? o.getSoulConfig : () => ({});
  let systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : null;
  if (!systemPrompt) systemPrompt = ctx.systemPrompt;
  if (!systemPrompt) return { ok: false, reason: 'systemPrompt 不可用' };
  if (typeof systemPrompt.context !== 'function') return { ok: false, reason: 'systemPrompt.context 不可用' };
  // 同 persona：内核同步求值，text 必须是字符串（Promise 会抛 text.indexOf）。
  const segment = createSyncSegment({
    name: 'channels:notes',
    ttlMs: 15000,
    log,
    compute: async () => {
      try {
        const cfg = isPlainObject(getCfg()) ? getCfg() : {};
        if (cfg.enabled !== true) return '';
        return await renderNotesBlock({
          soul: cfg,
          memoryV2: isPlainObject(o.memoryV2Cfg) ? o.memoryV2Cfg : undefined,
          log,
          maxChars: 600,
        });
      } catch (error) {
        log('⚠️ 笔记段求值失败（本轮不注入）：' + asText(error ? error.message : error).slice(0, 160));
        return '';
      }
    },
  });

  const mount = () => {
    try {
      segment.warm();
      return systemPrompt.context({
        name: 'channels:notes',
        order: 250,
        // 不是 required：笔记索引是「加分项」，精简上下文时可以先不要。
        required: false,
        text: segment,
      });
    } catch (error) {
      const msg = asText(error ? error.message : error);
      if (msg.includes('already registered')) {
        log('笔记段已注册，跳过重复注册');
        return null;
      }
      log('笔记段挂载失败：' + msg.slice(0, 160));
      return null;
    }
  };
  try {
    if (typeof ctx.effect === 'function') ctx.effect(mount, 'dsh-channels: notes context');
    else mount();
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: asText(error ? error.message : error) };
  }
}
/** 惦记段（order 240）：只在 soul 开着、且库里有 goal 时才有内容。 */
function registerGoalsSegment(ctx, options) {
  const o = isPlainObject(options) ? options : {};
  const log = typeof o.log === 'function' ? o.log : () => {};
  const getCfg = typeof o.getSoulConfig === 'function' ? o.getSoulConfig : () => ({});
  let systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : null;
  if (!systemPrompt) systemPrompt = ctx.systemPrompt;
  if (!systemPrompt) return { ok: false, reason: 'systemPrompt 不可用' };
  if (typeof systemPrompt.context !== 'function') return { ok: false, reason: 'systemPrompt.context 不可用' };
  // 同 persona：内核同步求值，text 必须是字符串（Promise 会抛 text.indexOf）。
  const segment = createSyncSegment({
    name: 'channels:goals',
    ttlMs: 15000,
    log,
    compute: async () => {
      try {
        const cfg = isPlainObject(getCfg()) ? getCfg() : {};
        if (cfg.enabled !== true) return '';
        return await renderGoalsBlock({
          soul: cfg,
          memoryV2: isPlainObject(o.memoryV2Cfg) ? o.memoryV2Cfg : undefined,
          log,
          maxGoals: 3,
          maxChars: 320,
        });
      } catch (error) {
        log(`⚠️ 惦记段求值失败（本轮不注入）：${asText(error ? error.message : error).slice(0, 160)}`);
        return '';
      }
    },
  });

  const mount = () => {
    try {
      segment.warm();
      return systemPrompt.context({
        name: 'channels:goals',
        order: 240,
        // 不是 required：惦记是「加分项」，精简上下文时可以先不要。
        required: false,
        text: segment,
      });
    } catch (error) {
      const msg = asText(error ? error.message : error);
      if (msg.includes('already registered')) {
        log('惦记段已注册，跳过重复注册');
        return null;
      }
      log(`惦记段挂载失败：${msg.slice(0, 160)}`);
      return null;
    }
  };
  try {
    if (typeof ctx.effect === 'function') ctx.effect(mount, 'dsh-channels: goals context');
    else mount();
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: asText(error ? error.message : error) };
  }
}

/**
 * 挂三段系统提示（人格 order 260 required、笔记 order 250 非 required、惦记 order 240 非 required）。
 * soul.enabled !== true 时直接返回 { enabled: false }，一个段都不挂。
 *
 * @param {object} ctx cordis 上下文
 * @param {{ getSoulConfig: () => object, getMemoryV2Config?: () => object,
 *           log?: (msg: string) => void }} options
 * @returns {{ enabled: boolean, persona?: object, goals?: object }}
 */
export function registerSoulSegments(ctx, options) {
  const o = isPlainObject(options) ? options : {};
  const log = typeof o.log === 'function' ? o.log : () => {};
  const getCfg = typeof o.getSoulConfig === 'function' ? o.getSoulConfig : () => ({});
  const cfg = normalizeSoulConfig(getCfg());
  if (cfg.enabled !== true) return { enabled: false };
  const memoryV2Cfg = typeof o.getMemoryV2Config === 'function' ? o.getMemoryV2Config() : undefined;

  let persona = null;
  try {
    persona = registerPersonaSegment(ctx, { getSoulConfig: getCfg, memoryV2Cfg, log });
    if (persona.ok !== true) log(`人格段未挂载：${asText(persona.reason)}`);
  } catch (error) {
    log(`人格段挂载异常：${asText(error ? error.message : error)}`);
  }

  let notes = null;
  try {
    notes = registerNotesSegment(ctx, { getSoulConfig: getCfg, memoryV2Cfg, log });
    if (notes.ok !== true) log(`笔记段未挂载：${asText(notes.reason)}`);
  } catch (error) {
    log(`笔记段挂载异常：${asText(error ? error.message : error)}`);
  }

  let goals = null;
  try {
    goals = registerGoalsSegment(ctx, { getSoulConfig: getCfg, memoryV2Cfg, log });
    if (goals.ok !== true) log(`惦记段未挂载：${asText(goals.reason)}`);
  } catch (error) {
    log(`惦记段挂载异常：${asText(error ? error.message : error)}`);
  }

  log(`soul 系统提示段已挂载（persona order=260 required / notes order=250 / goals order=240）`);
  return { enabled: true, persona, notes, goals };
}

export default { registerSoulSegments, normalizeSoulConfig, SOUL_DEFAULTS };

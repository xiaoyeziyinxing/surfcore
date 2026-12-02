/**
 * 抖音记忆卡注入（2026-11-24，用户选 A「全共享」）。
 *
 * 为什么需要这个模块：`dsh-douyin-watch` 是个**第三方 npm 包**，它自己完全不读 surfcore
 * 的记忆卡（在它的 index.js 里搜 memoryCard / surfcore = 0 处命中）。它只挂一套
 * `personaPreset` 人设，记忆靠 dsh-agent-soul 那套全局卡 —— 跟 surfcore 这张
 * 600 条的卡**不是同一份**。于是出现「早上装的插件，抖音那边问了不记得」。
 *
 * 为什么不去改那个包：它是外部依赖，`node_modules` 里的改动一升级就没了，
 * 而且它和 surfcore 是两个独立的发布物，不该互相改源码。正确做法是从 surfcore 侧
 * 往抖音会话的系统提示词里补一段 —— DSH 的 `systemPrompt.context` 支持按 agent 求值，
 * `text()` 里拿得到 `context.agent.session.header`，够我们认出「这是抖音那条会话」。
 *
 * 认会话的方式：抖音会话的 cwd 和 B站 是**同一个目录**（state/bili-agents），
 * 所以不能只看 cwd。用 watch-config.json 里的 `sessionId` 精确匹配：
 *   · 有 sessionId → 只认那一条；
 *   · 没有 sessionId → 不注入（宁可不动，也不要往别的会话里塞错记忆）。
 *
 * 失败一律静默返回空串：注入失败绝不能把抖音会话搞挂。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 抖音插件把 watch-config.json 放在它自己的 home 里；home 可能带 [PLACEHOLDER_DOUYIN_HOME] 这种字面名。 */
export function douyinConfigCandidates({ dshHome = '' } = {}) {
  const home = String(dshHome ?? '');
  const out = [];
  if (!home) return out;
  // 已知位置（用户这台机器上就是这个）；另外给两个常见变体兜底。
  out.push(path.join(home, 'profiles', 'desktop', '[PLACEHOLDER_DOUYIN_HOME]', 'watch-config.json'));
  out.push(path.join(home, 'douyin-watch', 'watch-config.json'));
  out.push(path.join(home, 'surfcore', 'douyin', 'watch-config.json'));
  return out;
}

/** 读抖音会话 id（认不出来返回空串）。 */
export function readDouyinSessionId({ dshHome = '' } = {}) {
  for (const file of douyinConfigCandidates({ dshHome })) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const id = String(raw?.sessionId ?? '').trim();
      if (id) return id;
    } catch { /* 下一个候选 */ }
  }
  return '';
}

/** 这条会话是不是抖音那条？只按 sessionId 精确匹配。 */
export function isDouyinSession(agent, { dshHome = '' } = {}) {
  const want = readDouyinSessionId({ dshHome });
  if (!want) return false;
  const got = String(agent?.session?.header?.id ?? agent?.session?.id ?? '').trim();
  if (!got) return false;
  // 两边都可能带/不带 `session-` 前缀，统一去掉再比。
  const norm = (v) => String(v ?? '').replace(/^session-/, '');
  return norm(got) === norm(want);
}

/**
 * 把「抖音记忆卡」挂到 systemPrompt 上。
 *
 * @param {object} ctx 插件上下文（需要 ctx.get('systemPrompt') 或 ctx.systemPrompt）
 * @param {object} options
 * @param {string} options.dshHome ~/.dsh
 * @param {() => string} options.readBlock 返回当前抖音记忆块（空串 = 不注入）
 * @param {(msg:string)=>void} [options.log]
 * @returns {{ok:boolean, reason?:string}}
 */
export function registerDouyinMemorySegment(ctx, { dshHome = '', readBlock, log = () => {} } = {}) {
  const systemPrompt = (typeof ctx?.get === 'function' ? ctx.get('systemPrompt') : null) ?? ctx?.systemPrompt;
  if (!systemPrompt || typeof systemPrompt.context !== 'function') {
    return { ok: false, reason: 'systemPrompt 不可用' };
  }
  if (typeof readBlock !== 'function') return { ok: false, reason: 'readBlock 缺失' };

  const mount = () => {
    try {
      return systemPrompt.context({
        name: 'surfcore:douyin-memory',
        // 245 = 紧贴 agent-soul 的记忆段（250）之后、人格段之前。
        // 放在它后面：两套记忆一起出现时，让 surfcore 这张更具体的卡更靠近对话。
        order: 245,
        // required：即使这个 agent 关掉了 runtime context 也要拿到记忆，
        // 否则抖音那边直接「失忆」而没有任何信号。
        required: true,
        text: (context) => {
          try {
            if (!isDouyinSession(context?.agent, { dshHome })) return '';
            return String(readBlock() ?? '').trim();
          } catch {
            return '';
          }
        },
      });
    } catch (error) {
      log(`抖音记忆段挂载失败：${String(error?.message ?? error).slice(0, 160)}`);
      return null;
    }
  };

  // 有 ctx.effect 就跟着插件生命周期走（禁用/重载时自动摘掉）；没有就直接挂。
  try {
    if (typeof ctx?.effect === 'function') {
      ctx.effect(mount, 'surfcore.douyin-memory');
    } else {
      mount();
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) };
  }
}

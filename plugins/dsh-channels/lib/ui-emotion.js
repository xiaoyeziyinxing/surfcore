/**
 * ui-emotion.js —— 全局「此刻心情」+「锚定引用」系统提示段（2026-12-09）。
 *
 * ## 现象与根因
 *
 * 从 QQ 换到 DSH 界面跟紫轩聊天，她情绪从「傲娇」变平淡。
 * 静态人格并不缺（channels:persona 全局挂载），缺的是 QQ 桥独占的两样东西：
 *   1) 每轮 recordEmotion 写 channels-emotion.json，下一轮经 memory-v2-link.buildContext
 *      把「当前心情：傲娇」注回 prompt，形成自我强化；
 *   2) composePrompt 把 ANCHOR_REF_LINE 塞进 QQ 消息体。
 * DSH 界面会话不走桥，两样都拿不到。
 *
 * ## 修法（最小面）
 *
 * 把这两个信号做成全局 systemPrompt.context 段，跟 channels:persona 同款 required 段，
 * 在 host.js apply() 里挂上——两个通道都拿到，DSH 界面不再平淡。
 * qq-bridge 的 composePrompt 保持原样（两边都保留，避免回归）。
 *
 * ## 为什么不做「每轮 recordEmotion」
 *
 * DSH 界面的回合由 GUI 直接驱动，dsh-channels 没有拿到每轮 assistant 文本的钩子
 * （QQ 桥是自己轮询 session/wait 才拿到的）。猜 cordis 事件名会碰 dsh-memory-v2 核心，
 * 风险大，按授权跳过：情绪推进仍由 QQ 桥负责，两个通道共享同一份 channels-emotion.json。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import { currentEmotion } from './emotion-state.js';
import { ANCHOR_REF_LINE } from './qq-bridge.js';
import { createSyncSegment } from './soul-segment-cache.js';
import { asText, isPlainObject } from './soul-paths.js';

/**
 * 拼「此刻心情」段正文。
 * 没记录过情绪返回空串（与 QQ 桥 buildContext 无候选时不注入对齐）。
 * @param {object|null} emotion currentEmotion() 的返回；不传就现读。
 */
export function buildEmotionLine(emotion) {
  const e = isPlainObject(emotion) ? emotion : currentEmotion();
  if (!e) return '';
  const mood = asText(e.mood).trim();
  if (mood === '') return '';
  const intensity = Number.isFinite(Number(e.intensity)) ? Number(e.intensity) : 0.6;
  const lines = [
    '【此刻心情】' + mood + '（强度 ' + String(intensity) + '）',
    '这是你此刻的情绪，不是主人发言；按它调整语气，别复述这一行。',
  ];
  return lines.join('\n');
}

/**
 * 挂两个全局段：channels:emotion（此刻心情，order 257 required）
 * 与 channels:anchor（锚定引用，order 256 required）。
 * 拿不到 systemPrompt 返回 { ok:false }；单段重复注册按幂等跳过。
 */
export function registerGlobalEmotionSegments(ctx, options) {
  const o = isPlainObject(options) ? options : {};
  const log = typeof o.log === 'function' ? o.log : () => {};
  let systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : null;
  if (!systemPrompt) systemPrompt = ctx.systemPrompt;
  if (!systemPrompt) return { ok: false, reason: 'systemPrompt 不可用' };
  if (typeof systemPrompt.context !== 'function') return { ok: false, reason: 'systemPrompt.context 不可用' };

  // 内核同步求值，text 必须同步返回字符串；用 createSyncSegment 包一层（同 persona）。
  // TTL 3 秒：情绪更新后最多迟 3 秒进 prompt，符合「情绪持续到下一条」的语义。
  const emotionSegment = createSyncSegment({
    name: 'channels:emotion',
    ttlMs: 3000,
    log,
    compute: async () => {
      try {
        return buildEmotionLine(currentEmotion());
      } catch (error) {
        log('⚠️ 情绪段求值失败（本轮不注入）：' + asText(error ? error.message : error).slice(0, 160));
        return '';
      }
    },
  });
  emotionSegment.warm();

  const specs = [
    { name: 'channels:emotion', order: 257, text: emotionSegment, source: 'dsh-channels: emotion context' },
    { name: 'channels:anchor', order: 256, text: () => ANCHOR_REF_LINE, source: 'dsh-channels: anchor context' },
  ];
  const mounted = [];
  for (const spec of specs) {
    const mount = () => {
      try {
        return systemPrompt.context({
          name: spec.name,
          order: spec.order,
          // required：精简上下文时也要留住 —— 情绪与「我是谁」都是她的状态。
          required: true,
          text: spec.text,
        });
      } catch (error) {
        const msg = asText(error ? error.message : error);
        // 幂等：loader 偶尔无 scope 装配两次，同名重复注册会抛。
        if (msg.includes('already registered')) {
          log(spec.name + ' 段已注册，跳过重复注册');
          return null;
        }
        log(spec.name + ' 段挂载失败：' + msg.slice(0, 160));
        return null;
      }
    };
    try {
      if (typeof ctx.effect === 'function') ctx.effect(mount, spec.source);
      else mount();
      mounted.push(spec.name);
    } catch (error) {
      log(spec.name + ' 段挂载异常：' + asText(error ? error.message : error).slice(0, 160));
    }
  }
  return { ok: mounted.length > 0, segments: mounted };
}

export default { buildEmotionLine, registerGlobalEmotionSegments, ANCHOR_REF_LINE };

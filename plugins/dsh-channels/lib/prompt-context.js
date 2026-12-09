/**
 * QQ 桥的系统上下文段（2026-12-08）。
 *
 * 问题：主人 QQ 只发一句，DSH 界面却看到一大段提示词（锚定+时间+派发规则全塞在消息正文里）。
 * 修法：正文只发主人原话；这些系统上下文改由 systemPrompt.context 挂成独立段，
 *       不进消息体、不污染对话记录、也不进记忆。
 *
 * 编码约定：不使用 && / || / ??。
 */
import { readChannels } from './store.js';

/** 时间行（每轮现算，不缓存）。 */
export function buildNowLineFromState(state) {
  const o = (state && typeof state === 'object') ? state : {};
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const parts = ['【现在】' + now.getFullYear() + '年' + (now.getMonth() + 1) + '月' + now.getDate() + '日 ' + hh + ':' + mm];
  if (o.lastUserAt) {
    const d = Math.max(0, Math.round((Date.now() - Number(o.lastUserAt)) / 60000));
    parts.push('对方最后一次说话：' + (d <= 0 ? '刚刚' : d + ' 分钟前'));
  }
  if (o.lastBotAt) {
    const d = Math.max(0, Math.round((Date.now() - Number(o.lastBotAt)) / 60000));
    parts.push('你上一次说话：' + (d <= 0 ? '刚刚' : d + ' 分钟前'));
  }
  parts.push('时间以这里为准，别自己推算。');
  return parts.join('\n');
}

/**
 * 挂两个系统段：channels:now（时间）与 channels:dispatch（派发规则）。
 * 拿不到 systemPrompt 就返回 false（桥接照常跑，只是这些段不注入）。
 */
export function registerQqContextSegments(ctx, options) {
  const o = (options && typeof options === 'object') ? options : {};
  const log = typeof o.log === 'function' ? o.log : () => {};
  const getTurnState = typeof o.getTurnState === 'function' ? o.getTurnState : () => ({});
  const getDispatchLine = typeof o.getDispatchLine === 'function' ? o.getDispatchLine : () => '';
  let sp = null;
  try { sp = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : null; } catch (e) { sp = null; }
  if (!sp) sp = ctx.systemPrompt;
  if (!sp || typeof sp.context !== 'function') return { ok: false, reason: 'systemPrompt 不可用' };
  const out = [];
  try {
    ctx.effect(() => sp.context({
      name: 'channels:now',
      order: 254,
      required: true,
      text: () => {
        try { return buildNowLineFromState(getTurnState()); } catch (e) { return ''; }
      },
    }), 'channels: now line');
    out.push('channels:now');
  } catch (e) { log('[channels] now 段挂载失败：' + String(e && e.message ? e.message : e)); }
  try {
    ctx.effect(() => sp.context({
      name: 'channels:dispatch',
      order: 253,
      required: true,
      text: () => {
        try { return String(getDispatchLine() || ''); } catch (e) { return ''; }
      },
    }), 'channels: dispatch rule');
    out.push('channels:dispatch');
  } catch (e) { log('[channels] dispatch 段挂载失败：' + String(e && e.message ? e.message : e)); }
  return { ok: out.length > 0, segments: out };
}

export default { buildNowLineFromState, registerQqContextSegments };

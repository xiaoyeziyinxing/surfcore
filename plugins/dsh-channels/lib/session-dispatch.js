/**
 * DSH 会话派发（2026-12-10）。
 *
 * 问题：channel 的派发只挂在 QQ 桥上（qq-bridge 的两处 tryDispatch），
 * DSH 网页聊天完全不经过它——整个 lib 对 session/event 零监听。
 * 结果：superagent 的「主会话评估→派 Ticket」只搬到了 QQ 一条通道。
 *
 * 本模块：监听 DSH 会话事件，捕获 assistant 回复里的派发标记，触发同一个 dispatch 服务。
 *   · 只认严格的一行 JSON 标记（复用 qq-bridge 的 parseDispatchMarker 规则）；
 *   · 按 sessionId 去重，同一条回复只派一次；
 *   · 失败只记日志，绝不影响宿主会话。
 *
 * 编码约定：不使用 && / || / ??。
 */
import { getDispatchService } from './dispatch-service.js';

/** 从 assistant 事件里取纯文本块。 */
function textOfBlocks(blocks) {
  if (typeof blocks === 'string') return blocks.trim();
  if (!Array.isArray(blocks)) return '';
  return blocks.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim();
}

/** 宽松解析派发标记（与 parseDispatchMarker 同口径，内联避免循环依赖）。 */
export function parseMarkerLoose(raw) {
  let body = String(raw === undefined ? '' : raw).trim();
  if (body === '') return null;
  if (body.startsWith('```') === true) {
    body = body.slice(3);
    const end = body.lastIndexOf('```');
    if (end >= 0) body = body.slice(0, end);
    body = body.replace(/^[a-zA-Z]*\s*/, '').trim();
  }
  if (body === '') return null;
  if (body.indexOf('\n') >= 0) return null;
  if (body.startsWith('{') === false) return null;
  if (body.endsWith('}') === false) return null;
  let obj = null;
  try { obj = JSON.parse(body); } catch { return null; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  if (obj.dispatch !== true) return null;
  const text = typeof obj.text === 'string' ? obj.text.trim() : '';
  if (text === '') return null;
  return { text: text.slice(0, 400) };
}

/**
 * 挂 DSH 会话派发。
 * @param {object} ctx cordis 上下文
 * @param {object} opts { log, readChannels, enabled() }
 */
export function registerSessionDispatch(ctx, options) {
  const o = (options && typeof options === 'object') ? options : {};
  const log = typeof o.log === 'function' ? o.log : () => {};
  const enabled = typeof o.enabled === 'function' ? o.enabled : () => true;
  if (typeof ctx.on !== 'function') return { ok: false, reason: 'ctx.on 不可用' };
  // 每个会话记最近处理过的回复指纹，防重复派发。
  const seen = new Map();
  const SEEN_MAX = 200;

  const handler = (sessionObj, event) => {
    try {
      if (!enabled()) return;
      const type = String(event && event.type ? event.type : '');
      if (type !== 'assistant/message') return;
      const payload = event.payload !== undefined ? event.payload : event.data;
      const text = textOfBlocks(payload ? payload.content : undefined);
      if (text === '') return;
      const marker = parseMarkerLoose(text);
      if (marker === null) return;
      const sid = String(sessionObj && sessionObj.header && sessionObj.header.id
        ? sessionObj.header.id
        : (sessionObj && sessionObj.id ? sessionObj.id : ''));
      const fp = sid + '|' + marker.text;
      if (seen.has(fp)) return;
      seen.set(fp, Date.now());
      if (seen.size > SEEN_MAX) {
        const first = seen.keys().next().value;
        if (first !== undefined) seen.delete(first);
      }
      log('[会话派发] 识别到派发标记（' + sid.slice(0, 16) + '）：' + marker.text.slice(0, 40));
      void (async () => {
        try {
          const svc = await getDispatchService(log);
          if (!svc) { log('[会话派发] 派发服务不可用'); return; }
          const attempt = await svc.tryDispatch('qq', marker.text, { judged: true });
          if (attempt && attempt.dispatched === true) {
            log('[会话派发] 已派发 任务 ' + String(attempt.taskId || '') + '（来自 DSH 会话）');
          } else {
            log('[会话派发] 未派发（' + String(attempt && attempt.reason ? attempt.reason : 'rejected') + '）');
          }
        } catch (error) {
          log('[会话派发] 异常：' + String(error && error.message ? error.message : error));
        }
      })();
    } catch (error) {
      log('[会话派发] 处理异常：' + String(error && error.message ? error.message : error));
    }
  };

  try {
    ctx.on('session/event', handler);
    log('[会话派发] 已挂载：DSH 会话 assistant 回复里的派发标记会触发派发');
    return { ok: true };
  } catch (error) {
    log('[会话派发] 挂载失败：' + String(error && error.message ? error.message : error));
    return { ok: false, reason: 'ctx.on 抛错' };
  }
}

export default { parseMarkerLoose, registerSessionDispatch };

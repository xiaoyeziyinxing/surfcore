/**
 * soul-segment-cache.js —— 让 soul 提示段以「同步字符串」形态供内核求值。
 *
 * ## 为什么需要这一层
 *
 * 内核 @deepseek-ai/dsh-system-prompt 的 resolveContext / assemble 是**同步**求值：
 *
 *     text: typeof entry.text === 'function' ? entry.text(context) : entry.text
 *
 * 没有 await。所以 text 回调一旦写成 `async () => ...`，内核拿到的是 Promise，
 * 随后 interpolate() 里 `text.indexOf('{{')` 直接抛
 * `TypeError: text.indexOf is not a function`，整个 turn 在第一步之前就失败
 * （surface 上表现为 UNKNOWN）。
 *
 * ## 做法
 *
 *   · compute() 仍然是异步的（要读 v2 库），但只在后台跑；
 *   · 段回调同步返回上一份算好的字符串，TTL 过期时顺手触发一次后台刷新；
 *   · 首次挂载时 warm() 先跑一次，把首轮空窗压到最小。
 *
 * 任何异常都只记日志并沿用上一份文本 —— 段挂了不能把会话搞死。
 */
import { asText, isPlainObject } from './soul-paths.js';

/**
 * @param {{ name?: string, ttlMs?: number, compute: () => Promise<string>, log?: Function }} options
 * @returns {(() => string) & { refresh: () => Promise<void>, warm: () => void }}
 */
export function createSyncSegment(options) {
  const o = isPlainObject(options) ? options : {};
  const compute = typeof o.compute === 'function' ? o.compute : async () => '';
  const ttlMs = Number.isFinite(o.ttlMs) ? Number(o.ttlMs) : 15000;
  const log = typeof o.log === 'function' ? o.log : () => {};
  const name = asText(o.name);

  let value = '';
  let lastAt = 0;
  let inflight = null;

  const refresh = () => {
    if (inflight !== null) return inflight;
    inflight = Promise.resolve()
      .then(compute)
      .then((next) => {
        value = typeof next === 'string' ? next : '';
        lastAt = Date.now();
      })
      .catch((error) => {
        lastAt = Date.now();
        log(`⚠️ ${name} 段后台求值失败（沿用上一份文本）：${asText(error ? error.message : error).slice(0, 160)}`);
      })
      .then(() => {
        inflight = null;
      });
    return inflight;
  };

  const segment = () => {
    if (Date.now() - lastAt > ttlMs) refresh();
    return value;
  };
  segment.refresh = refresh;
  segment.warm = () => {
    refresh();
  };
  return segment;
}

export default { createSyncSegment };
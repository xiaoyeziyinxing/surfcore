/**
 * 派发标记（2026-12-04 长任务触发点）。
 *
 * buildAiRound 命中派发时返回这个标记，behavior 层据此跳过本体短回复
 * （B站私信不 dmSend / 抖音不写 memory），避免派发与本体重复处理同一条消息。
 * 独立成文件是为了让 behavior-runtime 与两个 behavior 共享，且不构成循环 import。
 *
 * 编码约定：本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */

export const DISPATCHED_MARKER = '⟦已派发到工作区⟧';

/** 文本是否为本模块发出的派发标记。 */
export function isDispatchedMarker(text) {
  const body = String(text === undefined ? '' : text).trim();
  return body === DISPATCHED_MARKER;
}

export default { DISPATCHED_MARKER, isDispatchedMarker };

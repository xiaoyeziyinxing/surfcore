/**
 * 抖音出站内容闸（2026-11-25，主人拍板「全通」）。
 *
 * ## 为什么必须有这一层
 *
 * 主人要求 QQ / B站 / 抖音 三边记忆互通。互通之后，她在 QQ 私聊里读到的
 * 「他刚断了一场幻想中的伴侣，有戒断反应」这类内容，在抖音上也是「读得到」的。
 * 但抖音插件（`dsh-douyin-watch`，第三方 npm 包）**完全没有内容面的出站闸**：
 *
 *   · `douyin_send`        → `guardOutbound()`：只查本机路径 / 密钥 / 手机号 / 邮箱
 *   · `douyin_comment`     → `checkPublicComment()`：只查网址 / 站外引导 / 去重 / 频次
 *
 * 而 B站 和 QQ空间 都有 `findPersonalInfo` + `findPrivateEcho` 两道（见
 * `plugins/surfcore/tools/lib/outbound-guard.mjs`、`src/bridge.js` qzone 分支）。
 * 抖音这两道是缺的 —— 也就是说「读到 ≠ 可以说」这条红线在抖音上是空的。
 *
 * ## 为什么不改那个包
 *
 * `node_modules` 里的改动一升级就没了（PITFALLS 明令禁止）。所以闸放在**宿主侧**：
 * 用 DSH 的 `tools/pre-execute` 瀑布钩子，在抖音工具真正执行前拦下。
 * 好处是插件升级不影响我们，坏处是我们得自己认出「这是抖音的发送工具」。
 *
 * ## 失败口径（重要）
 *
 * **fail-closed**：索引建不起来（记忆卡还没生成 / 角色目录没就绪）时，
 * 对「公开面」工具一律拒绝，对「私信」放行但记日志。
 * 理由：公开面泄露不可撤回，私信是点对点、且抖音本来就有形状闸兜底。
 * 宁可少发一条评论，也不能把主人的私事发到公开评论区。
 *
 * @module surfcore/lib/douyin-outbound-guard
 */
import fs from 'node:fs';
import path from 'node:path';

import {
  buildPrivateEchoIndex, findPersonalInfo, findPrivateEcho,
  formatPersonalInfoError, formatPrivateEchoError,
} from '../../../src/private-echo-guard.js';

/** 抖音工具名 → 这个工具会把内容发到哪儿。 */
export const DOUYIN_SEND_TOOLS = Object.freeze({
  douyin_send: 'dm',
  douyin_comment: 'public',
  douyin_comment_at: 'public',
});

/** 从工具入参里取「要发出去的正文」。抖音这几个工具都是 `{ text }`。 */
export function outboundTextOf(name, args) {
  if (!Object.prototype.hasOwnProperty.call(DOUYIN_SEND_TOOLS, String(name ?? ''))) return '';
  return String(args?.text ?? '').trim();
}

/**
 * 读当前角色的记忆卡，建「私人经历」N-gram 索引。
 *
 * 为什么读记忆卡：它是**她真正会读到的**那份语料。拿它建索引，
 * 才能保证「能读到什么」和「不许说什么」是同一份口径（和 B站 那边同源）。
 *
 * @returns {{grams:Set<string>, window:number, sources:number, ok:boolean, error?:string}}
 */
export function buildEchoIndexFromCard({ surfcoreDir = '' } = {}) {
  const empty = { grams: new Set(), window: 10, sources: 0 };
  if (!surfcoreDir) return { ...empty, ok: false, error: 'surfcoreDir 缺失' };
  try {
    const charsDir = path.join(surfcoreDir, 'characters');
    const current = JSON.parse(fs.readFileSync(path.join(charsDir, 'current.json'), 'utf8'));
    const id = String(current?.id ?? '').trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(id)) {
      return { ...empty, ok: false, error: `角色 id 不合法：${id || '(空)'}` };
    }
    const file = path.join(charsDir, id, 'memory', 'memory-card.json');
    const card = JSON.parse(fs.readFileSync(file, 'utf8'));
    const index = buildPrivateEchoIndex(Array.isArray(card?.records) ? card.records : []);
    return { ...index, ok: true };
  } catch (error) {
    return { ...empty, ok: false, error: String(error?.message ?? error).slice(0, 160) };
  }
}

/**
 * 判一条抖音出站内容能不能发。
 *
 * @param {object} p
 * @param {string} p.name 工具名
 * @param {object} p.args 工具入参
 * @param {{grams:Set<string>,window:number,sources:number,ok:boolean,error?:string}} p.echoIndex
 * @param {(msg:string)=>void} [p.log]
 * @returns {{allow:boolean, code?:string, reason?:string}}
 */
export function checkDouyinOutbound({ name, args, echoIndex, log = () => {} } = {}) {
  const surface = DOUYIN_SEND_TOOLS[String(name ?? '')];
  if (!surface) return { allow: true }; // 不是发送类工具，不管
  const text = outboundTextOf(name, args);
  if (!text) return { allow: true }; // 空正文：交给插件自己报错，别抢它的活

  const label = surface === 'public' ? '抖音评论' : '抖音私信';

  // ① 个人信息（真名/生日/籍贯/住址/单位）—— 改写后也能抓，靠语境词。
  const info = findPersonalInfo(text);
  if (info.length) {
    const reason = formatPersonalInfoError(info, label);
    log(`⛔ ${label}被个人信息闸拦下（${name}）：${reason}`);
    return { allow: false, code: 'douyin.personal-info', reason };
  }

  // ② 私人经历原句回声 —— 互通之后这条才是主要防线。
  if (!echoIndex?.ok) {
    // 公开面 fail-closed：索引建不起来就不许发，否则「闸失效」等于「没闸」。
    if (surface === 'public') {
      const reason = `${label}被拦下：私人经历索引不可用（${echoIndex?.error ?? '未知原因'}），`
        + `公开面在闸失效时不允许发送。请先让记忆卡生成一次（设置 → SurfCore → 记忆），或稍后重试。`;
      log(`⛔ ${label} fail-closed：${echoIndex?.error ?? '索引不可用'}`);
      return { allow: false, code: 'douyin.echo-index-unavailable', reason };
    }
    // 私信是点对点：索引不可用时不拦，但要留痕，别静默放行。
    log(`⚠️ ${label}放行但私人经历闸未生效：${echoIndex?.error ?? '索引不可用'}`);
    return { allow: true };
  }

  const echo = findPrivateEcho(text, echoIndex);
  if (echo.length) {
    const reason = formatPrivateEchoError(echo, label);
    log(`⛔ ${label}被私人经历闸拦下（${name}）：${reason}`);
    return { allow: false, code: 'douyin.private-echo', reason };
  }

  return { allow: true };
}

/**
 * 把闸挂到 DSH 的 `tools/pre-execute` 瀑布钩子上。
 *
 * 用瀑布钩子而不是 `ctx.tools.guard()`：guard 是同步的，而我们要读记忆卡文件
 * （虽然可以缓存，但首次读盘不该阻塞工具注册）。瀑布钩子允许 async。
 *
 * @param {object} ctx 插件上下文
 * @param {object} options
 * @param {string} options.surfcoreDir
 * @param {(msg:string)=>void} [options.log]
 * @returns {{ok:boolean, reason?:string}}
 */
export function registerDouyinOutboundGuard(ctx, { surfcoreDir = '', log = () => {} } = {}) {
  if (!surfcoreDir) return { ok: false, reason: 'surfcoreDir 缺失' };
  if (typeof ctx?.on !== 'function') return { ok: false, reason: 'ctx.on 不可用（宿主不支持瀑布钩子）' };

  // 索引按记忆卡 mtime 缓存：抖音评论一天最多几条，但工具调用可能密集，
  // 每次都读 600 条记录建 N-gram 太浪费（实测 memory-card.json 824KB）。
  let cache = { sig: '', index: null };
  const indexFor = () => {
    try {
      const charsDir = path.join(surfcoreDir, 'characters');
      const current = JSON.parse(fs.readFileSync(path.join(charsDir, 'current.json'), 'utf8'));
      const id = String(current?.id ?? '').trim();
      const file = /^[a-z0-9][a-z0-9_-]{0,39}$/.test(id)
        ? path.join(charsDir, id, 'memory', 'memory-card.json')
        : '';
      if (!file) return buildEchoIndexFromCard({ surfcoreDir });
      const stat = fs.statSync(file);
      const sig = `${file}:${stat.mtimeMs}:${stat.size}`;
      if (cache.sig === sig && cache.index) return cache.index;
      const index = buildEchoIndexFromCard({ surfcoreDir });
      cache = { sig, index };
      return index;
    } catch {
      return buildEchoIndexFromCard({ surfcoreDir });
    }
  };

  const listener = async (exec, next) => {
    try {
      const name = String(exec?.name ?? '');
      if (!Object.prototype.hasOwnProperty.call(DOUYIN_SEND_TOOLS, name)) return next();
      const verdict = checkDouyinOutbound({
        name,
        args: exec?.args ?? exec?.arguments ?? {},
        echoIndex: indexFor(),
        log,
      });
      if (!verdict.allow) {
        return {
          kind: 'deny',
          reason: `[${verdict.code}] ${verdict.reason}`,
          info: { name: 'DouyinOutboundBlocked', code: verdict.code },
        };
      }
      return next();
    } catch (error) {
      // 闸自己炸了：公开面一律拒（fail-closed），私信放行。
      const surface = DOUYIN_SEND_TOOLS[String(exec?.name ?? '')];
      const message = String(error?.message ?? error).slice(0, 200);
      log(`抖音出站闸异常：${message}`);
      if (surface === 'public') {
        return {
          kind: 'deny',
          reason: `[douyin.guard-failed] 出站内容检查出错，公开面在检查失效时不允许发送：${message}`,
          info: { name: 'DouyinOutboundBlocked', code: 'douyin.guard-failed' },
        };
      }
      return next();
    }
  };

  try {
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => ctx.on('tools/pre-execute', listener), 'surfcore.douyin-outbound-guard');
    } else {
      ctx.on('tools/pre-execute', listener);
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error).slice(0, 160) };
  }
}

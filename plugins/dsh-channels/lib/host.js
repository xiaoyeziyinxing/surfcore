/**
 * dsh-channels —— DSH 宿主入口：把统一通道层挂成独立插件（host + client API 两面）。
 *
 * ## 为什么单独一个文件
 *
 * lib/index.js 是「通道层的能力面」（send / doctor / setup），被 CLI、自检、
 * 工具注册共用；本文件是「插件身份面」（name / inject / apply）。
 * 两个面分开，主入口保持纯函数、不依赖 cordis 上下文，测试可以脱离 DSH 跑。
 *
 * ## 工具名与兼容性
 *
 * channel_send / channel_status / channel_setup 三个名字**全局只注册一份**。
 * 如果 surfcore 那一半还开着（旧版本还在 profile 里），它的注册会因重名失败
 * （tools.js 的 reg() 会捕获并记 errors，不会炸插件）；只装本包时这三个工具
 * 由本插件提供，两边代码完全一致，行为没有任何差别。
 *
 * ## client API（2026-12-02 新增）
 *
 * 设置页（client 半边 lib/client.js）需要数据面：/dsh-channels/api/*。
 * webServer 服务可得时注册；拿不到（宿主版本旧 / 测试环境）就跳过并记一行，
 * 工具注册不受影响 —— 与 tools.js 的「重名捕获」同一条降级思路。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import { registerChannelTools } from './tools.js';
import { createChannelsApiHandler } from './client-api.js';
import { isLoopbackReq, sameOrigin } from './http-guard-lite.js';

import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir as _hd } from 'node:os';
import { join as _jp } from 'node:path';
function plog(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  try {
    const d = _jp(_hd(), '.dsh', 'logs');
    mkdirSync(d, { recursive: true });
    appendFileSync(_jp(d, 'dsh-channels.log'), line + '\n', 'utf8');
  } catch {}
}
export const name = 'dsh-channels';
export const inject = ['tools', 'webServer', 'connection'];

export function apply(ctx) {
  const stamp = () => `[${new Date().toISOString()}]`;
  try {
    const reg = registerChannelTools(ctx);
    if (reg.ok) {
      plog(`[dsh-channels] 已注册 ${reg.registered.join(' / ')}`);
    } else {
      plog(`[dsh-channels] 注册未完全成功：${reg.errors.join('；')}`);
    }
  } catch (error) {
    plog(`[dsh-channels] 注册异常：${String(error ? error.message : error)}`);
  }

  // 设置页数据面（可选）：webServer 服务在就挂，不在就跳过。
  try {
    const ws = ctx ? (ctx.webServer ? ctx.webServer : (typeof ctx.get === 'function' ? ctx.get('webServer') : null)) : null;
    const conn = ctx ? (ctx.connection ? ctx.connection : (typeof ctx.get === 'function' ? ctx.get('connection') : null)) : null;
    const canRegister = ws ? typeof ws.register === 'function' : false;
    if (!canRegister) {
      plog(`[dsh-channels] client API 未挂载（宿主没有 webServer.register），设置页将显示「接口不可用」`);
      return;
    }
    const rejection = conn ? (typeof conn.requestRejection === 'function' ? (req) => conn.requestRejection(req) : null) : null;
    const handler = createChannelsApiHandler({
      isLoopback: isLoopbackReq,
      sameOrigin,
      requestRejection: rejection,
    });
    const dispose = ws.register({
      kind: 'prefix',
      path: '/dsh-channels/api',
      handler,
    });
    plog(`[dsh-channels] client API 已挂载：/dsh-channels/api（设置页数据面）`);
    if (typeof dispose === 'function') return dispose;
  } catch (error) {
    plog(`[dsh-channels] client API 挂载失败：${String(error ? error.message : error)}`);
  }
  return undefined;
}

export default { name, inject, apply };

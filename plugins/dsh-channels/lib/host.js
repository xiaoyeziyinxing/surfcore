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
// 派发运行时（2026-12-03 架构独立化 Phase C）：宿主进程内的引擎 + 60 秒 poll。
import { getDispatchService } from './dispatch-service.js';
// 独立 QQ 桥（2026-12-03 架构独立化 Phase D）：bridge-lite，开关开着才建立连接。
import { getQqBridge } from './qq-bridge.js';
// B站 行为调度器 + 抖音行为（2026-12-03 架构独立化 Phase E）：enabled 才跑 tick。
import { getBiliScheduler, getDouyinBehavior } from './behavior-runtime.js';
// 一键启动 + 健康巡检（bootstrap/supervisor）：延迟 3 秒自启，之后每 60 秒探活。
import { getBootstrap } from './bootstrap.js';
import { getSupervisor } from './supervisor.js';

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
    // 派发运行时（Phase C）：异步启动，不阻塞插件装配；失败只记日志（/dispatch 端点会回结构化错误）。
    try {
      getDispatchService(plog).then((svc) => {
        if (svc) svc.start();
      }).catch(() => { /* getDispatchService 内部已记日志 */ });
    } catch (error) {
      plog(`[dsh-channels] 派发服务启动失败：${String(error ? error.message : error)}`);
    }
    // 独立 QQ 桥（Phase D）：qqBridge.enabled === true 才建连（disabled 时 start() 直接返回，
    // 不 import SDK、不连 WS）；启动失败只记日志，不影响 DSH 本体。
    try {
      const bridge = getQqBridge(plog);
      bridge.start().then((r) => {
        if (r.started === true) plog('[dsh-channels] 独立 QQ 桥已启动（bridge-lite，精简版）');
      }).catch((error) => {
        plog(`[dsh-channels] 独立 QQ 桥启动异常：${String(error ? error.message : error)}`);
      });
    } catch (error) {
      plog(`[dsh-channels] 独立 QQ 桥初始化失败：${String(error ? error.message : error)}`);
    }
    // B站 行为调度器（Phase E）：60 秒 tick；enabled=false 时 tick 直接跳过，不建连不发请求。
    try {
      const scheduler = getBiliScheduler(plog);
      scheduler.start();
      plog('[dsh-channels] B站 行为调度器已挂载（60 秒 tick；enabled=false 时跳过）');
    } catch (error) {
      plog(`[dsh-channels] B站 行为调度器初始化失败：${String(error ? error.message : error)}`);
    }
    // 抖音行为（Phase E）：每小时跟随记忆；插件缺失/开关关时 tick 直接跳过。
    try {
      const behavior = getDouyinBehavior(plog);
      behavior.start();
      plog('[dsh-channels] 抖音行为已挂载（每小时跟随记忆；不可用时跳过）');
    } catch (error) {
      plog(`[dsh-channels] 抖音行为初始化失败：${String(error ? error.message : error)}`);
    }
    // 自启 + 巡检（bootstrap/supervisor）：延迟 3 秒等 DSH 就绪，之后每 60 秒健康探活。
    // dispose 时连同巡检定时器一起清掉，避免重载插件后双实例。
    let supervisor = null;
    try {
      supervisor = getSupervisor(getBootstrap(plog), plog);
      supervisor.start();
    } catch (error) {
      plog(`[dsh-channels] 自启巡检挂载失败：${String(error ? error.message : error)}`);
    }
    if (typeof dispose === 'function') {
      const originalDispose = dispose;
      return () => {
        try { if (supervisor) supervisor.dispose(); } catch { /* 清理失败不影响注销 */ }
        return originalDispose();
      };
    }
    if (supervisor) {
      return () => { supervisor.dispose(); };
    }
  } catch (error) {
    plog(`[dsh-channels] client API 挂载失败：${String(error ? error.message : error)}`);
  }
  return undefined;
}

export default { name, inject, apply };

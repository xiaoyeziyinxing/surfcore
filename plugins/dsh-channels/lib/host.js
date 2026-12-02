/**
 * dsh-channels —— DSH 宿主入口：把统一通道层挂成独立插件。
 *
 * ## 为什么单独一个文件
 *
 * lib/index.js 是「通道层的能力面」（send / doctor / setup），被 CLI、自检、
 * 工具注册共用；本文件是「插件身份面」（name / inject / apply），
 * 只做一件事：apply 时把三个 channel_* 工具注册进宿主，然后打一行日志。
 * 两个面分开，主入口保持纯函数、不依赖 cordis 上下文，测试可以脱离 DSH 跑。
 *
 * ## 工具名与兼容性
 *
 * channel_send / channel_status / channel_setup 三个名字**全局只注册一份**。
 * 如果 surfcore 那一半还开着（旧版本还在 profile 里），它的注册会因重名失败
 * （tools.js 的 reg() 会捕获并记 errors，不会炸插件）；只装本包时这三个工具
 * 由本插件提供，两边代码完全一致，行为没有任何差别。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import { registerChannelTools } from './tools.js';

export const name = 'dsh-channels';
export const inject = ['tools'];

export function apply(ctx) {
  const stamp = () => `[${new Date().toISOString()}]`;
  try {
    const reg = registerChannelTools(ctx);
    if (reg.ok) {
      console.log(`${stamp()} [dsh-channels] 已注册 ${reg.registered.join(' / ')}`);
    } else {
      console.log(`${stamp()} [dsh-channels] 注册未完全成功：${reg.errors.join('；')}`);
    }
  } catch (error) {
    console.log(`${stamp()} [dsh-channels] 注册异常：${String(error ? error.message : error)}`);
  }
}

export default { name, inject, apply };

/**
 * 统一通道层 —— 薄转发（2026-12-02 拆包）。
 *
 * ## 真相在哪里
 *
 * 实现整体迁去了独立包 **dsh-channels**（plugins/dsh-channels，单独安装、单独发布）。
 * 本文件不再持有任何通道逻辑，只 re-export —— **双份真相为零**：
 * 改通道行为只改 dsh-channels 一处，这里永远跟着它走。
 *
 * ## 路径为什么是 ../../../dsh-channels
 *
 * 两种安装布局下这个相对路径都成立：
 *   · 开发仓库：plugins/surfcore/lib/channels → 上三级 = repo/plugins → dsh-channels
 *   · profile 安装：node_modules/surfcore/lib/channels → 上三级 = node_modules
 *     → dsh-channels（插件管理装进同一 profile 的位置）
 * dsh-channels 没装时会直接 ERR_MODULE_NOT_FOUND（fail-loud，不静默降级）。
 *
 * ## 为什么保留这一层而不是直接删
 *
 * surfcore 的 lib/index.js 与老用法（import 'surfcore/channels'）引用的是
 * './channels/index.js'。保留薄转发 = 升级期不破坏任何引用方；
 * 确认没有调用方后可整目录删除（另一个提交的事，不要顺手做）。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
export {
  // 统一入口
  send,
  doctor,
  normalizeChannel,
  // 配置与安全
  readChannels,
  writeChannels,
  patchChannel,
  channelsExists,
  publicView,
  maskSecret,
  maskPathIn,
  assertOwnerScope,
  CHANNELS,
  CHANNELS_FILE,
  // 首次运行向导
  setup,
  formatSetup,
  // 工具注册
  registerChannelTools,
  channelSummary,
} from '../../../dsh-channels/lib/index.js';

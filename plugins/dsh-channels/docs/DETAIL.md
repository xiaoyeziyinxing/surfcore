# 统一社交通道层（dsh-channels）

**dsh-channels** 把「发 QQ / B站 / 抖音」收敛成一条入口：三个工具
`channel_send`（统一发送）、`channel_status`（三通道自检）、`channel_setup`（首次运行向导）。
凭据只落一份文件 `~/.dsh/surfcore/channels.json`，任何工具入参、任何返回值都不带 token/cookie。

## 快速开始

1. 装本插件（插件管理 → 添加插件 → 本目录），重启 DSH。
2. 对 agent 说「跑一下通道向导」，或自己执行：
   `node <本目录>/tools/channels.mjs setup`
3. `node <本目录>/tools/channels-selftest.mjs` 看三通道各自「已就绪 / 缺什么 / 怎么修」。

## 它能做什么

| 工具 | 作用 |
| --- | --- |
| `channel_send` | `channel: qq/bili/douyin` + `text`（可选 `target`/`dry`/`allowOther`/`scope`） |
| `channel_status` | 三通道状态一次报完，凭据掩码 |
| `channel_setup` | 自动探测 SnowLuma / B站 cookie / 抖音 profile 并写配置，支持 `only="qq,bili"` |

## 依赖关系（透明声明，不是隐式耦合）

- **QQ**：SnowLuma 网关（第三方专有运行时，本插件只读它的 `onebot_<uin>.json` 探测 token，不部署不改写）。
- **B站 写操作**：依赖 surfcore 插件的 `tools/bili.mjs`（额度闸/出站闸在那边）。探测失败时报
  `BILI_TOOLS_MISSING` 并给出三条修复路径，绝不静默绕闸直连 API。
- **抖音**：依赖 `dsh-douyin-watch` 插件的 `tools/im-send.mjs`（真实 Chrome 自动化）。

## 安全边界

- 只允许主人（`owner.qq`）触发本机通道操作；群聊/他人私聊传 scope 一律拒绝（fail-closed）。
- QQ 私聊默认只发主人；发别人必须显式 `allowOther=true`。
- 配置写入前自动备份；报告一律掩码。
- 全部代码不使用 `&&` / `||` / `??`（桥接历史踩坑：压缩后逻辑运算符会变分号）。

详细文档见包根 README.md。

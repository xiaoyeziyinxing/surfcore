# dsh-channels —— DSH 统一社交通道层

> 从 surfcore 插件拆出来的独立包（2026-12-02）：一个发送入口发 QQ / B站 / 抖音，
> 一次配置（`~/.dsh/surfcore/channels.json`，与拆包前完全同一份文件，**升级零迁移**）。

## 安装

DSH 桌面端 / Web GUI → 插件 → 添加插件 → 选本目录；或命令行：

```bash
# 本地目录安装（链接，改动即生效；重载 JS 需重启 DSH）
# DSH GUI：插件管理 → 添加插件 → 选择 <仓库>/plugins/dsh-channels
```

安装后重启 DSH 一次（bundle 层要重启才装配）。日志里看到
`[dsh-channels] 已注册 channel_send / channel_status / channel_setup` 即为成功。

## 首次配置（换电脑后第一条命令）

```bash
cd <仓库>/plugins/dsh-channels
node tools/channels.mjs setup              # 三项都探测
node tools/channels.mjs setup --only qq    # 只配其中几项
node tools/channels.mjs doctor             # 自检
node tools/channels-selftest.mjs           # 通道 + 代码 + 依赖 + 安全，一次报完
```

向导会自动探测并写 `~/.dsh/surfcore/channels.json`：
SnowLuma token / 端口、B站 cookie 路径与 mid、抖音 home / im-send / 浏览器 / 主人昵称，
并探测 surfcore 工具链路径（`bili.biliTools`）。凭据一律掩码显示。

## 平台限制（不是零配置，别误解）

| 通道 | 载体 | 绕不开的东西 |
| --- | --- | --- |
| QQ | SnowLuma 常驻 + OneBot HTTP(3000) | 必须有登录着你 QQ 的客户端替你发；发中文已内置 UTF-8 字节编码 |
| B站 | cookie 直连 HTTP API | cookie 会过期；私信写死「只发主人 + 必须互关 + 一天 1 人」 |
| 抖音 | 真实 Chrome（登录态在 profile） | 没有公开 API；短消息（≤15 字）通过率最高，必须回读校验 |

**跨包依赖（peer，运行时探测）**：

- **B站写操作**走 surfcore 的 `tools/bili.mjs`（dm/comment/dynamic 的额度闸与出站闸都在那边）。
  探测顺序：`channels.json 的 bili.biliTools` → 环境变量 `SURFCORE_BILI_TOOLS` →
  `import.meta.resolve('surfcore')` → 平级目录 + profiles 扫描（必须过指纹校验）。
  全部失败会报 `BILI_TOOLS_MISSING`，**不会**静默绕过闸门直连 API。
  只想用 QQ/抖音通道的话，B站 报「未就绪」不影响另外两路。
- **抖音**走 `dsh-douyin-watch` 的 `tools/im-send.mjs`。探测顺序：显式路径 →
  `import.meta.resolve('dsh-douyin-watch')` → profiles 扫描。

## 对外接口

```js
import { send } from 'dsh-channels/channels'

await send({ channel: 'qq',   text: '在吗' })                       // 默认发主人
await send({ channel: 'bili', target: 'owner', text: '…' })         // 私信主人
await send({ channel: 'bili', target: 'comment:BV1xx411c7mD', text: '…' })
await send({ channel: 'douyin', text: '…' })
```

CLI：

```bash
node tools/channels.mjs send qq "在吗"
node tools/channels.mjs send bili "…" --to owner --dry
node tools/channels.mjs send douyin "…" --to owner --dry
node tools/channels.mjs show / enable qq / disable bili
```

DSH 工具（重启后可用）：`channel_send` / `channel_status` / `channel_setup`。

## 安全边界（与拆包前一致，没有放松）

- **只允许主人**：`owner.qq`（默认 1427162657）。群聊 / 他人私聊传 scope 一律 `NOT_OWNER`；
  QQ 私聊默认只发主人，发别人必须显式 `allowOther=true`。
- **凭据不进工具入参、不进返回值**：`publicView()` 只给掩码。
- **配置落点不变**：`~/.dsh/surfcore/channels.json`（写前自动备份到 `backups/`）。
  如果 surfcore 插件也装着，它的桥接只认自己的 `config.json`——向导会把 SnowLuma 三项
  **镜像**过去（探测到桥接根才镜像，找不到只是提示、不报错）。
- qq-tool-restrict 白名单属于 surfcore；本包自检会探测它，装了就检查、没装就提示。

## 编码约定

本包所有文件**不使用逻辑与/或运算符**（`&&` / `||` / `??`），一律 if 分支或三元。
原因：桥接链路历史踩过三次坑——压缩/转译后 `&&` `||` 会变成分号，整个文件静默跑成另一段逻辑。

## 换电脑怎么装（完整清单）

```bash
# 0) 前置：Node ≥ 22.13、DSH 可用、Chrome 已装（抖音用）、SnowLuma 已装并登录（QQ 用）
node -v

# 1) 把本包目录拷到新机器任意位置（或 git clone 仓库后进 plugins/dsh-channels）

# 2) 在 DSH 插件管理里「添加插件」选本目录，重启 DSH

# 3) 跑向导 + 自检
cd plugins/dsh-channels
node tools/channels.mjs setup
node tools/channels-selftest.mjs

# 4) 想要 B站 通道：再装 surfcore 插件（同 profile），或把 tools/bili.mjs 的绝对路径
#    写进 channels.json 的 bili.biliTools（setup 也会自动探测）
```

各通道第一次要人做的事：QQ 扫码登录 + 开 OneBot HTTP；B站 F12 复制 cookie 写进
`~/.dsh/surfcore/bili/credentials.json`；抖音在 `dsh-douyin-watch` 里登录一次并「认领主人」。

## 详细说明页

见 [docs/DETAIL.md](docs/DETAIL.md)（DSH 插件详情页引用）。

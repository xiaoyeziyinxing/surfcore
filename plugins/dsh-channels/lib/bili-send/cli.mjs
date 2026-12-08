#!/usr/bin/env node
/**
 * cli.mjs —— dsh-channels 内置 B站 工具链的统一入口。
 *
 * 把 surfcore 的 tools/bili.mjs 路由表**本包化**：只保留「发送」相关的写通道
 * （dm / comment / dynamic）与它们依赖的 quota / notify / selftest。
 * 用法与 surfcore 版一致：node cli.mjs <命令> [参数...]，参数原样透传。
 *
 * 编码约定：本文件不使用逻辑与/或运算符（&& / || / ??）。
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const map = {
  // —— 写（会真的发出去；都必须显式 --dry 或 --go） ——
  dm: ['commands/dm.mjs', '私信（专属通道）：一天 1 条 · 只发主人 · 必须互关（都写死）'],
  comment: ['commands/comment.mjs', '发一条视频评论；带 --root/--parent 就是二级回复'],
  dynamic: ['commands/dynamic.mjs', '动态：post / rm / check'],
  // —— 依赖 ——
  quota: ['commands/quota.mjs', '限额闸：status / check --auto|--share / record / set --daily N / allow <范围>'],
  notify: ['commands/notify.mjs', '通知分发（自主发言后必须报备）'],
  selftest: ['commands/selftest.mjs', '启动测试：配置/凭据/登录态/目录'],
}

const [cmd, ...rest] = process.argv.slice(2)
const hit = map[cmd]
if (!hit) {
  console.error(`dsh-channels bili-send：不认识的命令 "${cmd ? cmd : '（空）'}"`)
  console.error('可用：' + Object.keys(map).join(' / '))
  process.exit(2)
}
const target = path.join(here, hit[0])
const r = spawnSync(process.execPath, [target, ...rest], {
  stdio: 'inherit',
  windowsHide: true,
})
process.exit(r.status === null ? 1 : r.status)

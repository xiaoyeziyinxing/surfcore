/**
 * lib/toutiao-send/paths.mjs —— 头条模块的家目录（独立于抖音 profile）
 * 默认 ~/.dsh/toutiao-duty；环境变量 TOUTIAO_HOME 可覆盖。
 * 9334 上现有浏览器用的是抖音 profile，本模块**只复用它的 CDP 端口**，
 * 不拿它当自己的 profile：pickPort 默认扫到 profile 不符就跳过，
 * 真要连 9334 读登录态时显式用 TOUTIAO_CDP_PORT=9334。
 * 本文件不用 && / || / ??（本包编码约定）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))

export const pluginDir = () => resolve(HERE, '..')

export function homeDir({ create = true } = {}) {
  const fromEnv = String(process.env.TOUTIAO_HOME ? process.env.TOUTIAO_HOME : '').trim()
  let dir = fromEnv
  if (!dir) {
    const dshHome = String(process.env.DSH_HOME ? process.env.DSH_HOME : '').trim()
    if (dshHome) dir = join(dshHome, 'toutiao-duty')
    else dir = join(homedir(), '.dsh', 'toutiao-duty')
  }
  if (!dir) throw new Error('拿不到头条模块家目录：请设置 TOUTIAO_HOME')
  dir = resolve(dir)
  if (create) mkdirSync(dir, { recursive: true })
  return dir
}

export const profileDir = () => join(homeDir(), 'chrome-profile')
export const runtimeFile = () => join(homeDir(), 'runtime.json')
export const configFile = () => join(homeDir(), 'config.json')

export function readRuntime() {
  try { const j = JSON.parse(readFileSync(runtimeFile(), 'utf8')); return j ? j : {} } catch { return {} }
}

export function writeRuntime(patch) {
  const next = { ...readRuntime(), ...(patch ? patch : {}) }
  try { writeFileSync(runtimeFile(), JSON.stringify(next, null, 2), 'utf8') } catch { /* 写不进不致命 */ }
  return next
}

export { homedir }

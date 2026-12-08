/**
 * B站 出站身份闸（2026-10-23 用户要求：只准自己互认，不许泄露主人和别人的信息）。
 *
 * 为什么在工具层：
 *   · B站 评论/动态是**公开面**，一旦把主人的 QQ 号、主人的 B站 mid、或对齐表里
 *     别人的账号贴出去，就再也收不回来；
 *   · 提示词里的「不许泄露」只是概率约束，正则才是确定性的。
 *
 * 受保护的东西（只认这些，避免误伤普通数字）：
 *   · 主人：合体层 `admin.qq` / `admin.biliMid`、`bili.config.json` 的 `owner.mid`；
 *   · 别人：`alignments.json` 里每个 link 的各平台 id（QQ 号 / B站 mid / 贴吧 uid）；
 *   · 任何「QQ / 群号 + 数字」形态（即使不在名单里，那也是在往外递联系方式）。
 * 明确**不拦**：她自己的 B站 mid（公开资料）、昵称（会撞、误伤成本高）、普通数字。
 *
 * 只负责「要不要发」，不做内容改写。
 *
 * 2026-11-15：收集逻辑搬到 `src/outbound-identity.js`。
 *   起因：QQ 空间说说也要用同一道闸，而它在**桥接进程**里跑。判定只有一份才不会
 *   出现「插件认得主人、桥接不认」的两边口径漂移。插件 → src 是仓库既定的依赖方向，
 *   所以逻辑放 src、这里保留原 API 委托过去，B站侧行为不变。
 */
import { findIdentityLeaks, formatIdentityLeakError } from '../../../src/identity-guard.js';
import { collectProtectedIdentities as collectProtectedIdentitiesCore } from '../../../src/outbound-identity.js';
import {
  buildPrivateEchoIndex,
  findPrivateEcho,
  findPersonalInfo,
  formatPrivateEchoError,
  formatPersonalInfoError,
} from '../../../src/private-echo-guard.js';
import { SURFCORE_DIR } from './state-paths.mjs';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 收集「不许出现在 B站 出站文本里」的 ID。
 * @param {{surfcoreDir?:string}} options 覆盖配置目录（测试用）
 * @returns {string[]}
 */
export function collectProtectedIdentities({ surfcoreDir = SURFCORE_DIR } = {}) {
  return collectProtectedIdentitiesCore({ surfcoreDir });
}

/**
 * 出站前检查。命中就抛 Error（调用方负责打印并中止发送）。
 * @param {string} text 准备发出去的正文
 * @param {{surface?:string, surfcoreDir?:string, ids?:string[], echoIndex?:object}} options
 */
export function assertOutboundIdentitySafe(text, { surface = 'B站 内容', surfcoreDir, ids, echoIndex } = {}) {
  const protectedIds = Array.isArray(ids) ? ids : collectProtectedIdentities({ surfcoreDir });
  const hits = findIdentityLeaks(text, { ids: protectedIds });
  if (hits.length) throw new Error(formatIdentityLeakError(hits, surface));

  // 2026-11-24 主人要求：「和别人聊天或评论的时候不能提到我个人信息和经历，还有各种密钥」。
  // 账号 ID 那道闸只管号码；这里补两块**内容**面：
  //   ① 个人信息（生日/籍贯/住址/单位）——改写后也能抓，靠语境词；
  //   ② 私人经历原句回声 —— 打开 includeQqInBili 后她能读到主人的私事，读到不等于可以说。
  // 两块都在 throw 之前判完，命中哪块报哪块（改法不同：一个删掉，一个换话说）。
  const info = findPersonalInfo(text);
  if (info.length) throw new Error(formatPersonalInfoError(info, surface));

  const index = ((__lv1) => { if (__lv1 !== null) { if (__lv1 !== undefined) return __lv1; } return collectPrivateEchoIndex({ surfcoreDir }); })(echoIndex);
  const echo = findPrivateEcho(text, index);
  if (echo.length) throw new Error(formatPrivateEchoError(echo, surface));

  return { ok: true, hits };
}

/**
 * 读当前角色的记忆卡，建「私人经历」N-gram 索引（带 IO，按文件 mtime 缓存）。
 *
 * 为什么读记忆卡而不是别处：记忆卡是**她真正会读到的**那份语料。
 * 拿它建索引，才能保证"能读到什么"和"不许说什么"是同一份口径。
 * 读不到（还没角色 / 文件坏了）就返回空索引 —— 这一层失败不能拦住正常发评论。
 */
let echoCache = { key: '', index: { grams: new Set(), window: 10, sources: 0 } };

export function collectPrivateEchoIndex({ surfcoreDir = SURFCORE_DIR } = {}) {
  try {
    const charsDir = path.join(surfcoreDir, 'characters');
    const current = JSON.parse(fs.readFileSync(path.join(charsDir, 'current.json'), 'utf8'));
    const id = String(((__lv2) => { if (__lv2 !== null) { if (__lv2 !== undefined) return __lv2; } return ''; })(current?.id)).trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(id)) return { grams: new Set(), window: 10, sources: 0 };
    const file = path.join(charsDir, id, 'memory', 'memory-card.json');
    const stat = fs.statSync(file);
    const key = `${file}:${stat.mtimeMs}:${stat.size}`;
    if (echoCache.key === key) return echoCache.index;
    const card = JSON.parse(fs.readFileSync(file, 'utf8'));
    const index = buildPrivateEchoIndex(card.records);
    echoCache = { key, index };
    return index;
  } catch {
    return { grams: new Set(), window: 10, sources: 0 };
  }
}


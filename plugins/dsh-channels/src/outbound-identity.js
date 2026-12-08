/**
 * 出站身份闸的**受保护 ID 收集**（跨平台出站共用）。
 *
 * 为什么从插件搬到 src：
 *   原来 `collectProtectedIdentities()` 只住在插件侧（B站 动态/评论 的 CLI 用它）。
 *   QQ 空间说说也要用同一道闸——它也是**出站面**，同样不能把主人和别人的号递出去。
 *   两个进程（桥接 / 插件工具）要同一份判定，就不能各写一份：
 *   插件 → src 是仓库既定的依赖方向（FOLDER_MAP：插件通过相对路径直接引用 src/*.js），
 *   所以逻辑放 src、插件改成委托，B站那边的行为完全不变。
 *
 * 受保护的东西（只认这些，避免误伤普通数字）：
 *   · 主人：合体层 `admin.qq` / `admin.biliMid`、`bili.config.json` 的 `owner.mid`；
 *   · 别人：`alignments.json` 里每个 link 的各平台 id（QQ 号 / B站 mid / 贴吧 uid）；
 *   · 任何「QQ / 群号 + 数字」形态（即使不在名单里，那也是在往外递联系方式）。
 * 明确**不拦**：她自己的 B站 mid（公开资料）、昵称（会撞、误伤成本高）、普通数字。
 */
import fs from 'node:fs';
import path from 'node:path';

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

/**
 * 收集「不许出现在出站文本里」的 ID。
 *
 * @param {object} options
 * @param {string} options.surfcoreDir 运行时数据目录（默认 ~/.dsh/surfcore）
 * @param {string[]} options.extraConfigFiles 额外的 config.json 来源（桥接把仓库根的也喂进来，
 *        免得「插件认得主人、桥接不认」这种两边口径漂移）
 * @returns {string[]}
 */
export function collectProtectedIdentities({ surfcoreDir, extraConfigFiles = [] } = {}) {
  const dir = ((__lv1) => { if (__lv1) return __lv1; return path.join(((__lv2) => { if (__lv2) return __lv2; return path.join(((__lv3) => { if (__lv3) return __lv3; return '.'; })(((__lv4) => { if (__lv4) return __lv4; return process.env.HOME; })(process.env.USERPROFILE)), '.dsh'); })(process.env.DSH_HOME), 'surfcore'); })(surfcoreDir);
  const ids = new Set();
  let selfMid = '';

  const add = (value) => {
    const s = String(((__lv5) => { if (__lv5 !== null) { if (__lv5 !== undefined) return __lv5; } return ''; })(value)).trim();
    if (((__lv6) => { if (__lv6) return __lv6; return s === selfMid; })(!/^\d{4,15}$/.test(s))) return;
    ids.add(s);
  };

  // 先读 bili.config.json：self.mid 是「她自己」，不能被当成受保护对象。
  const bili = ((__lv7) => { if (__lv7 !== null) { if (__lv7 !== undefined) return __lv7; } return {}; })(readJson(path.join(dir, 'bili.config.json'), {}));
  const self = ((__lv8) => { if (!__lv8) return __lv8; return bili.self; })(((__lv9) => { if (!__lv9) return __lv9; return typeof bili.self === 'object'; })(bili)) ? bili.self : {};
  selfMid = String(((__lv10) => { if (__lv10 !== null) { if (__lv10 !== undefined) return __lv10; } return ''; })(self.mid)).trim();

  const owner = ((__lv11) => { if (!__lv11) return __lv11; return bili.owner; })(((__lv12) => { if (!__lv12) return __lv12; return typeof bili.owner === 'object'; })(bili)) ? bili.owner : {};
  add(owner.mid);

  const configs = [
    ((__lv13) => { if (__lv13 !== null) { if (__lv13 !== undefined) return __lv13; } return {}; })(readJson(path.join(dir, 'config.json'), {})),
    ...extraConfigFiles.map((file) => ((__lv14) => { if (__lv14 !== null) { if (__lv14 !== undefined) return __lv14; } return {}; })(readJson(file, {}))),
  ];
  for (const unified of configs) {
    const admin = ((__lv15) => { if (!__lv15) return __lv15; return unified.admin; })(((__lv16) => { if (!__lv16) return __lv16; return typeof unified.admin === 'object'; })(unified)) ? unified.admin : {};
    add(admin.qq);
    add(admin.biliMid);
  }

  const align = ((__lv17) => { if (__lv17 !== null) { if (__lv17 !== undefined) return __lv17; } return {}; })(readJson(path.join(dir, 'alignments.json'), {}));
  for (const link of Array.isArray(align.links) ? align.links : []) {
    const identities = ((__lv18) => { if (!__lv18) return __lv18; return typeof link.identities === 'object'; })(link) ? link.identities : {};
    for (const identity of Object.values(identities)) add(((__lv19) => { if (!__lv19) return __lv19; return identity.id; })(identity));
  }
  return [...ids];
}

/**
 * B站 通道适配器（cookie 直连 HTTP API，不需要浏览器常驻）。
 *
 * ## 复用而不是重写
 *
 * 真正干活的是 surfcore 包的工具链（tools/bili.mjs → commands/dm.mjs / comment.mjs 等），
 * 它们已经带了额度闸门、出站身份闸、去重、互关校验。这里只做两件事：
 *   ① 探活：读 cookie → 调 x/web-interface/nav 验证登录态
 *   ② 发送：按 target 类型 spawn 对应的既有脚本，参数原样透传
 *
 * ## 2026-12-02 拆包后的依赖探测（跨包依赖不再走隐式相对路径）
 *
 * 本包（dsh-channels）曾经寄居在 surfcore 里，当时用 `HERE/../..` 就能找到
 * tools/bili.mjs；拆出来之后这是**隐式相对路径假设**，装到别的 profile 就断。
 * 现在按优先级探测，全部失败时给出结构化报错（fail-loud，绝不静默降级成 fetch）：
 *
 *   ① 显式路径：channels.json 的 bili.biliTools 字段（换电脑后向导会写）
 *   ② 环境变量：SURFCORE_BILI_TOOLS
 *   ③ import.meta.resolve('surfcore')：dsh-channels 和 surfcore 装在同一个
 *      node_modules（profile 根）时直接命中 —— 这是 DSH 装机后的标准形态
 *   ④ 兜底：保留一次旧布局猜测（…/surfcore 目录在 dsh-channels 旁边），且
 *      必须通过「bili.mjs + commands/dm.mjs 同时存在」的指纹校验才采用
 *
 * ## 为什么发送必须走子进程而不是直接 fetch
 *
 * B站 私信/评论的写操作背后有三道闸：`interact.enabled`、`quota-gate`、
 * `outbound-guard`（身份/隐私/私人经历）。它们都在脚本里，直接 fetch 会绕过全部三道。
 * 所以统一入口只负责路由，判定交给既有脚本 —— 这就是「不重写能用的部分」。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME = process.env.USERPROFILE ? process.env.USERPROFILE : os.homedir();
const DSH_HOME = process.env.DSH_HOME ? process.env.DSH_HOME : path.join(HOME, '.dsh');

/** 指纹校验：这个目录必须长得像 surfcore 的 tools/（入口 + 私信脚本都在）。 */
function looksLikeSurfcoreTools(dir) {
  if (!dir) return false;
  const entry = path.join(dir, 'bili.mjs');
  const dm = path.join(dir, 'commands', 'dm.mjs');
  try {
    if (!fs.existsSync(entry)) return false;
    if (!fs.existsSync(dm)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * 定位 surfcore 的 tools/bili.mjs。
 * 返回 { ok, file, via } 或 { ok:false, code, error, hint } —— 永远结构化，不静默。
 */
export function resolveBiliTools(explicit) {
  // ① 显式：调用方（channels.json 的 bili.biliTools）说了算
  if (explicit) {
    const p = path.resolve(String(explicit));
    if (looksLikeSurfcoreTools(path.dirname(p))) {
      return { ok: true, file: p, via: 'config' };
    }
  }
  // ② 环境变量
  const envP = String(process.env.SURFCORE_BILI_TOOLS ? process.env.SURFCORE_BILI_TOOLS : '').trim();
  if (envP) {
    const p = path.resolve(envP);
    if (looksLikeSurfcoreTools(path.dirname(p))) {
      return { ok: true, file: p, via: 'env:SURFCORE_BILI_TOOLS' };
    }
  }
  // ③ 同一个 node_modules 里的 surfcore 包（DSH profile 标准形态）
  let surfPkgUrl = '';
  try {
    surfPkgUrl = import.meta.resolve('surfcore');
  } catch {
    surfPkgUrl = '';
  }
  if (surfPkgUrl) {
    try {
      const surfPkgDir = path.dirname(fileURLToPath(surfPkgUrl));
      const p = path.join(surfPkgDir, 'tools', 'bili.mjs');
      if (looksLikeSurfcoreTools(path.join(surfPkgDir, 'tools'))) {
        return { ok: true, file: p, via: 'surfcore-package' };
      }
    } catch {
      /* resolve 失败就继续走兜底 */
    }
  }
  // ④ 旧布局兜底：dsh-channels 与 surfcore 平级（开发仓库里的形态）。
  //    必须过指纹校验，否则宁可报错也不拿一个不是 tools/ 的目录去 spawn。
  const guess = path.resolve(HERE, '..', '..', '..', 'surfcore', 'tools', 'bili.mjs');
  if (looksLikeSurfcoreTools(path.dirname(guess))) {
    return { ok: true, file: guess, via: 'sibling-layout' };
  }
  const DSH_PROFILES = path.join(DSH_HOME, 'profiles');
  let profDirs = [];
  try {
    profDirs = fs.readdirSync(DSH_PROFILES);
  } catch {
    profDirs = [];
  }
  for (let i = 0; i < profDirs.length; i += 1) {
    const p = path.join(DSH_PROFILES, profDirs[i], 'node_modules', 'surfcore', 'tools', 'bili.mjs');
    if (looksLikeSurfcoreTools(path.dirname(p))) {
      return { ok: true, file: p, via: `profiles/${profDirs[i]}` };
    }
  }
  return {
    ok: false,
    code: 'BILI_TOOLS_MISSING',
    error: '找不到 surfcore 的 tools/bili.mjs（B站 通道的写操作全靠它，本包不内置副本）',
    hint: '装上 surfcore 插件（与本插件同一 profile），或在 channels.json 的 bili.biliTools 写 tools/bili.mjs 的绝对路径，或设环境变量 SURFCORE_BILI_TOOLS',
  };
}

/** 当前解析结果（doctor / setup 共用；每次调用重新解析，跟随配置变化）。 */
export function biliToolsState(explicit) {
  const r = resolveBiliTools(explicit);
  return r;
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function errText(error) {
  if (!error) return String(error);
  if (error.message) return String(error.message);
  return String(error);
}

function readJson(file, fallback) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/** 读 cookie 文件。兼容两种键名（sessdata / SESSDATA），避免手抄时大小写不一致。 */
export function readCred(file) {
  const raw = readJson(file, null);
  if (!raw) return { ok: false, code: 'NO_CRED_FILE', error: `没有凭据文件：${file}` };
  const sessdata = String(raw.sessdata ? raw.sessdata : (raw.SESSDATA ? raw.SESSDATA : '')).trim();
  const biliJct = String(raw.bili_jct ? raw.bili_jct : (raw.BILI_JCT ? raw.BILI_JCT : '')).trim();
  const buvid3 = String(raw.buvid3 ? raw.buvid3 : (raw.BUVID3 ? raw.BUVID3 : '')).trim();
  const missing = [];
  if (!sessdata) missing.push('sessdata');
  if (!biliJct) missing.push('bili_jct');
  if (!buvid3) missing.push('buvid3');
  if (missing.length) {
    return {
      ok: false,
      code: 'INCOMPLETE_CRED',
      error: `凭据文件缺这些项：${missing.join(', ')}`,
      hint: 'B站 → F12 → Application → Cookies 复制 SESSDATA / bili_jct / buvid3',
    };
  }
  return {
    ok: true,
    sessdata,
    bili_jct: biliJct,
    buvid3,
    mid: String(raw.mid ? raw.mid : ''),
    name: String(raw.name ? raw.name : ''),
    file,
  };
}

/** 探活：先确认工具链在不在，再调 nav 验证登录态（轻量、只读、不改任何状态）。 */
export async function status(cfg) {
  const file = String(cfg.credFile ? cfg.credFile : '');
  if (!file) {
    return { channel: 'bili', ready: false, code: 'NO_CRED_PATH', detail: 'channels.json 里没有 bili.credFile', fix: 'node dsh-channels/tools/channels.mjs setup --only bili' };
  }
  // 工具链探测（拆包后新增）：写操作靠 surfcore 的脚本，没有它状态就是「半就绪」。
  const tools = resolveBiliTools(cfg.biliTools);
  if (tools.ok !== true) {
    return { channel: 'bili', ready: false, code: tools.code, detail: tools.error, fix: tools.hint };
  }
  const cred = readCred(file);
  if (!cred.ok) {
    return { channel: 'bili', ready: false, code: cred.code, detail: cred.error, fix: cred.hint ? cred.hint : '把 cookie 写进凭据文件' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch('https://api.bilibili.com/x/web-interface/nav', {
      headers: {
        'user-agent': UA,
        referer: 'https://www.bilibili.com/',
        cookie: `SESSDATA=${cred.sessdata}; bili_jct=${cred.bili_jct}; buvid3=${cred.buvid3}`,
      },
      signal: controller.signal,
    });
    const body = await res.json();
    if (body.code !== 0) {
      return {
        channel: 'bili',
        ready: false,
        code: 'COOKIE_EXPIRED',
        detail: `登录态无效（code=${body.code} ${body.message ? body.message : ''}）`,
        fix: '重新复制一份 cookie 写进凭据文件，然后 node tools/bili.mjs session 复核',
      };
    }
    const data = body.data ? body.data : {};
    const mid = String(data.mid ? data.mid : '');
    const uname = String(data.uname ? data.uname : '');
    const expected = String(cfg.mid ? cfg.mid : '');
    let warn = '';
    if (expected) {
      if (mid !== expected) warn = `（注意：当前登录的是 ${uname}/${mid}，配置里记的是 ${expected}）`;
    }
    return {
      channel: 'bili',
      ready: true,
      code: 'OK',
      detail: `cookie 有效，账号 ${uname}（${mid}）${warn}`,
      fix: '',
      mid,
      name: uname,
      mobileVerified: data.mobile_verified === true,
    };
  } catch (error) {
    const isAbort = error ? error.name === 'AbortError' : false;
    return {
      channel: 'bili',
      ready: false,
      code: isAbort ? 'TIMEOUT' : 'NETWORK',
      detail: isAbort ? 'nav 接口超时' : `连不上 B站：${errText(error)}`,
      fix: '检查网络；B站 接口在国内需要直连，代理可能拦',
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 解析结果缓存（resolve 失败时是 null；biliTools 变化后由 store 的 patch 触发不了缓存 —— 干脆不缓存，每次 send 前解析一次，开销可忽略）。 */
function biliEntry(explicit) {
  return resolveBiliTools(explicit);
}

function runBili(explicit, args, timeoutMs) {
  const entry = biliEntry(explicit);
  if (entry.ok !== true) {
    return { status: -1, stdout: '', stderr: '', missing: entry };
  }
  const r = spawnSync(process.execPath, [entry.file, ...args], {
    encoding: 'utf8',
    timeout: timeoutMs ? timeoutMs : 120000,
    cwd: path.dirname(path.dirname(entry.file)),
    windowsHide: true,
  });
  const stdout = r.stdout ? String(r.stdout) : '';
  const stderr = r.stderr ? String(r.stderr) : '';
  return { status: r.status, stdout, stderr };
}

function missingResult(entry) {
  return {
    ok: false,
    channel: 'bili',
    code: entry.code,
    error: entry.error,
    hint: entry.hint,
  };
}

/**
 * 私信主人：走 surfcore 既有的 tools/commands/dm.mjs。
 *
 * 为什么只给一条路：dm.mjs 里写死了「只发主人 + 必须互关 + 一天锁 1 个收信人」，
 * 那是 B站 风控下唯一能长期活着的姿势。适配器不提供任何绕过开关。
 */
function sendDm(cfg, options, text, dry) {
  const args = ['dm', '--msg', text];
  args.push(dry ? '--dry' : '--go');
  const r = runBili(cfg.biliTools, args, 120000);
  if (r.missing) return missingResult(r.missing);
  const okSent = r.status === 0;
  return {
    ok: okSent,
    channel: 'bili',
    code: okSent ? (dry ? 'DRY_RUN' : 'SENT') : 'DM_FAILED',
    detail: okSent ? (dry ? '预检通过（--dry，未真的发出）' : '已交给 dm.mjs 发送，看它打印的回读') : `dm.mjs 退出码 ${r.status}`,
    output: `${r.stdout}${r.stderr}`.slice(0, 1200),
    hint: okSent ? '' : '常见原因：没互关 / 今天已锁定别的收信人 / 额度用完；看 output 里的原因',
  };
}

/**
 * 发送。
 *
 * target 支持：
 *   · 'owner' / 纯数字（主人 mid）→ 私信主人（走 dm.mjs，带互关 + 一天 1 人限制）
 *   · 'comment:<BV号或oid>'        → 发一条视频评论（走 comment.mjs）
 *   · 'dynamic'                    → 发动态（走 dynamic.mjs）
 *
 * 说明：B站 私信在代码里写死「只发主人」+「必须互关」，这是既有安全边界，
 * 本适配器不提供任何绕过开关。
 */
export async function send(cfg, options) {
  const target = String(options.target ? options.target : '').trim();
  const text = String(options.text ? options.text : '');
  const dry = options.dry === true;
  if (!target) {
    return { ok: false, channel: 'bili', code: 'BAD_TARGET', error: 'target 不能为空', hint: '私信主人用 owner；评论用 comment:<BV号>' };
  }
  if (!text.trim()) {
    return { ok: false, channel: 'bili', code: 'EMPTY_TEXT', error: 'text 不能为空', hint: '一条消息至少要有内容' };
  }

  const cred = readCred(String(cfg.credFile ? cfg.credFile : ''));
  if (!cred.ok) {
    return { ok: false, channel: 'bili', code: cred.code, error: cred.error, hint: cred.hint ? cred.hint : '先配 cookie' };
  }

  const isOwnerAlias = target === 'owner';
  const isNumeric = /^\d+$/.test(target);
  if (isOwnerAlias) {
    return sendDm(cfg, options, text, dry);
  }
  if (isNumeric) {
    const ownerMid = String(cfg.mid ? cfg.mid : (options.ownerMid ? options.ownerMid : ''));
    if (ownerMid) {
      if (target !== ownerMid) {
        return {
          ok: false,
          channel: 'bili',
          code: 'NOT_OWNER',
          error: `B站 私信只允许发给主人（${ownerMid}），拒绝发给 ${target}`,
          hint: 'B站 私信是风控最凶的接口，代码里写死只发主人 + 必须互关；不提供绕过开关',
        };
      }
    }
    return sendDm(cfg, options, text, dry);
  }

  if (target.startsWith('comment:')) {
    const bvid = target.slice('comment:'.length).trim();
    if (!bvid) {
      return { ok: false, channel: 'bili', code: 'BAD_TARGET', error: 'comment: 后面要跟 BV 号', hint: '例如 comment:BV1xx411c7mD' };
    }
    // comment.mjs 的参数是 --oid / --bvid / --message（不是 --msg）；
    // 只给 bvid 时它自己用 WBI 换 aid（见 tools/commands/comment.mjs 的 recon 分支）。
    const args = ['comment', '--bvid', bvid, '--message', text];
    args.push(dry ? '--dry' : '--go');
    const r = runBili(cfg.biliTools, args, 180000);
    if (r.missing) return missingResult(r.missing);
    const okSent = r.status === 0;
    return {
      ok: okSent,
      channel: 'bili',
      code: okSent ? (dry ? 'DRY_RUN' : 'SENT') : 'COMMENT_FAILED',
      detail: okSent ? (dry ? '预检通过（--dry，未真的发出）' : '已交给 comment.mjs 发送') : `comment.mjs 退出码 ${r.status}`,
      output: `${r.stdout}${r.stderr}`.slice(0, 1200),
      hint: okSent ? '' : '常见原因：额度用完 / 同视频冷却 / 出站身份闸命中；看 output',
    };
  }

  if (target === 'dynamic') {
    // dynamic.mjs 的参数是 --text（不是 --msg）。
    const args = ['dynamic', 'post', '--text', text];
    args.push(dry ? '--dry' : '--go');
    const r = runBili(cfg.biliTools, args, 180000);
    if (r.missing) return missingResult(r.missing);
    const okSent = r.status === 0;
    return {
      ok: okSent,
      channel: 'bili',
      code: okSent ? (dry ? 'DRY_RUN' : 'SENT') : 'DYNAMIC_FAILED',
      detail: okSent ? (dry ? '预检通过（--dry，未真的发出）' : '已交给 dynamic.mjs 发送') : `dynamic.mjs 退出码 ${r.status}`,
      output: `${r.stdout}${r.stderr}`.slice(0, 1200),
      hint: okSent ? '' : '常见原因：额度 / 冷却 / 出站闸；看 output',
    };
  }

  return {
    ok: false,
    channel: 'bili',
    code: 'BAD_TARGET',
    error: `不认识的 B站 target：${target}`,
    hint: '可用：owner（私信主人）/ comment:<BV号>（评论）/ dynamic（发动态）',
  };
}

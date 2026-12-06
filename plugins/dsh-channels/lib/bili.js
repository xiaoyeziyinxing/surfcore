/**
 * B站 通道适配器（cookie 直连 HTTP API，不需要浏览器常驻）。
 *
 * ## 2026-12-02 第二棒：完全独立化
 *
 * 写操作（私信/评论/动态）现在走**本包内置**的工具链 lib/bili-send/：
 *   · cli.mjs       统一入口（路由到 commands/）
 *   · commands/dm.mjs       私信（只发主人 + 必须互关 + 一天锁定 1 人，写死）
 *   · commands/comment.mjs  评论（四本账额度 + 鱼群保护 + 出站身份闸）
 *   · commands/dynamic.mjs  动态
 *   · commands/quota.mjs    限额闸（额度账本）
 *   · lib/outbound-guard.mjs 出站身份/隐私闸（读 src/ 的三份闸）
 *
 * 安全闸一条不少：interact.enabled（沉默逛）、quota（额度）、outbound-guard
 * （出站身份/个人信息/私人经历回声）。与 surfcore 里的同名脚本同源同判。
 *
 * 兼容性：channels.json 的 bili.biliTools 字段仍在，但只作**显式覆盖**用；
 * 不填就走本包内置工具链 —— surfcore 停了/卸了完全不影响本包发送。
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
import { expandPathIn } from './store.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME = process.env.USERPROFILE ? process.env.USERPROFILE : os.homedir();
const DSH_HOME = process.env.DSH_HOME ? process.env.DSH_HOME : path.join(HOME, '.dsh');

/** 本包内置工具链入口（cli.mjs），随包分发，永远存在（除非装漏文件）。 */
function localCli() {
  return path.join(HERE, 'bili-send', 'cli.mjs');
}

/**
 * 解析 B站 工具链位置。返回 { ok, file, via }。
 * 独立化后只有两种来源：
 *   ① 显式覆盖：channels.json 的 bili.biliTools（换工具链时用，仍做指纹校验）
 *   ② 本包内置 lib/bili-send/cli.mjs（默认，不再依赖 surfcore）
 */
export function resolveBiliTools(explicit) {
  if (explicit) {
    const p = path.resolve(String(explicit));
    const dir = path.dirname(p);
    try {
      const hasEntry = fs.existsSync(p);
      const hasDm = fs.existsSync(path.join(dir, 'commands', 'dm.mjs'));
      if (hasEntry) {
        if (hasDm) {
          return { ok: true, file: p, via: 'config-override' };
        }
      }
    } catch {
      /* 探测失败就回落内置 */
    }
  }
  const local = localCli();
  try {
    if (fs.existsSync(local)) {
      return { ok: true, file: local, via: 'builtin' };
    }
  } catch {
    /* fallthrough */
  }
  return {
    ok: false,
    code: 'BILI_TOOLS_MISSING',
    error: '本包内置的 lib/bili-send/cli.mjs 不见了（装漏文件）',
    hint: '重新安装 dsh-channels 插件（plugin_manager install_bundle）',
  };
}

/** 当前解析结果（doctor / setup 共用；每次调用重新解析）。 */
export function biliToolsState(explicit) {
  return resolveBiliTools(explicit);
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
export function readCred(credFile) {
  // 2026-12-06：配置里可能写的是 `$DSH_HOME\...` 这种占位前缀，直接当路径读必然 ENOENT。
  // 只在读时展开（expandPathIn 不写回配置），用户已写的值一个字不改。
  const file = expandPathIn(credFile);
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

/** 探活：确认内置工具链在，再调 nav 验证登录态（轻量、只读、不改任何状态）。 */
export async function status(cfg) {
  const file = String(cfg.credFile ? cfg.credFile : '');
  if (!file) {
    return { channel: 'bili', ready: false, code: 'NO_CRED_PATH', detail: 'channels.json 里没有 bili.credFile', fix: 'node dsh-channels/tools/channels.mjs setup --only bili' };
  }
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

function runBili(explicit, args, timeoutMs) {
  const entry = resolveBiliTools(explicit);
  if (entry.ok !== true) {
    return { status: -1, stdout: '', stderr: '', missing: entry };
  }
  const r = spawnSync(process.execPath, [entry.file, ...args], {
    encoding: 'utf8',
    timeout: timeoutMs ? timeoutMs : 120000,
    cwd: path.dirname(entry.file),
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
 * 私信主人：走本包内置 commands/dm.mjs（与 surfcore 同源）。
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
    detail: okSent ? (dry ? '预检通过（--dry，未真的发出）' : '已交给内置 dm.mjs 发送，看它打印的回读') : `dm.mjs 退出码 ${r.status}`,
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
    // 只给 bvid 时它自己用 WBI 换 aid（见 commands/comment.mjs 的 recon 分支）。
    const args = ['comment', '--bvid', bvid, '--message', text];
    args.push(dry ? '--dry' : '--go');
    const r = runBili(cfg.biliTools, args, 180000);
    if (r.missing) return missingResult(r.missing);
    const okSent = r.status === 0;
    return {
      ok: okSent,
      channel: 'bili',
      code: okSent ? (dry ? 'DRY_RUN' : 'SENT') : 'COMMENT_FAILED',
      detail: okSent ? (dry ? '预检通过（--dry，未真的发出）' : '已交给内置 comment.mjs 发送') : `comment.mjs 退出码 ${r.status}`,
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
      detail: okSent ? (dry ? '预检通过（--dry，未真的发出）' : '已交给内置 dynamic.mjs 发送') : `dynamic.mjs 退出码 ${r.status}`,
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

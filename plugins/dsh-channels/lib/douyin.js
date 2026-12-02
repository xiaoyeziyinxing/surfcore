/**
 * 抖音 通道适配器（必须开真实浏览器；没有公开发送接口）。
 *
 * ## 复用而不是重写
 *
 * 真正干活的是已装的 `dsh-douyin-watch` 包里的 `tools/im-send.mjs`：
 * 它起无头 Chrome、连 CDP、点开会话、粘正文、回车，再**回读**校验
 * 「我发的」里真的多出这条（抖音会静默吞消息，不回读等于不知道发没发）。
 * 本适配器只做三件事：找到那个脚本、按它的参数格式调用、把 JSON 结果翻译成统一结构。
 *
 * ## 为什么不复制一份进来
 *
 * 那份脚本依赖包内 `lib/chrome.mjs`（找 Chrome/Edge、端口、CDP 客户端）和
 * `lib/paths.mjs`（DOUYIN_HOME 注入）。复制进来就会变成「两份会漂移的实现」，
 * 而且升级第三方包时我们的副本不会跟着修。所以走**外部调用**，路径由向导探测。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOME = process.env.USERPROFILE ? process.env.USERPROFILE : os.homedir();
const DSH_HOME = process.env.DSH_HOME ? process.env.DSH_HOME : path.join(HOME, '.dsh');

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

function exists(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

/**
 * 抖音 home 候选与打分。
 *
 * ⚠️ 2026-12-02 实测的坑：这台机器上**真正在用的** home 是
 *   ~/.dsh/profiles/desktop/[PLACEHOLDER_DOUYIN_HOME]/
 * 而不是看起来更合理的 ~/.dsh/douyin-duty/。后者也有 chrome-profile，
 * 但**没有 owner.json / douyin_cookie.txt** —— 只按「目录存在」判定会选错，
 * 选错的后果是「状态显示就绪、发消息却不知道发给谁」。
 *
 * 所以按**证据数量**打分：owner.json（认领过主人）> douyin_cookie.txt（登录过）
 * > chrome-profile（能起浏览器）。分高的才算。
 */
export function candidateHomes(explicit) {
  const out = [];
  if (explicit) out.push(explicit);
  const envHome = String(process.env.DOUYIN_HOME ? process.env.DOUYIN_HOME : '').trim();
  if (envHome) out.push(envHome);
  out.push(path.join(DSH_HOME, 'douyin-duty'));
  out.push(path.join(DSH_HOME, 'douyin-watch'));

  // profile 下的字面占位目录（第三方包自己起的名）+ 所有 profiles 子目录
  const profilesRoot = path.join(DSH_HOME, 'profiles');
  let profDirs = [];
  try {
    profDirs = fs.readdirSync(profilesRoot);
  } catch {
    profDirs = [];
  }
  for (let i = 0; i < profDirs.length; i += 1) {
    out.push(path.join(profilesRoot, profDirs[i], '[PLACEHOLDER_DOUYIN_HOME]'));
    out.push(path.join(profilesRoot, profDirs[i], 'douyin-duty'));
  }
  // 去重
  const seen = {};
  const uniq = [];
  for (let i = 0; i < out.length; i += 1) {
    const p = out[i];
    if (!p) continue;
    if (seen[p]) continue;
    seen[p] = true;
    uniq.push(p);
  }
  return uniq;
}

/** 给一个 home 打分：越高越可能是「真在用的那个」。 */
export function scoreHome(dir) {
  let score = 0;
  const marks = [];
  if (exists(path.join(dir, 'owner.json'))) {
    score += 8;
    marks.push('owner.json');
  }
  if (exists(path.join(dir, 'douyin_cookie.txt'))) {
    score += 4;
    marks.push('cookie');
  }
  if (exists(path.join(dir, 'chrome-profile'))) {
    score += 2;
    marks.push('profile');
  }
  if (exists(path.join(dir, 'runtime.json'))) {
    score += 1;
    marks.push('runtime');
  }
  return { dir, score, marks };
}

/** 选出最像的那个 home。全 0 分时返回默认路径（让向导报「缺什么」）。 */
export function resolveHome(explicit) {
  const list = candidateHomes(explicit).map(scoreHome).filter((x) => x.score > 0);
  list.sort((a, b) => b.score - a.score);
  if (!list.length) return { dir: explicit ? explicit : path.join(DSH_HOME, 'douyin-duty'), score: 0, marks: [] };
  return list[0];
}

/** 从 owner.json 读抖音侧的主人昵称 / sec_uid（im-send 靠它找人）。 */
export function readOwner(homeDir) {
  const raw = readJson(path.join(homeDir, 'owner.json'), null);
  if (!raw) return { ok: false, nick: '', secUid: '' };
  return {
    ok: true,
    nick: String(raw.nick ? raw.nick : ''),
    secUid: String(raw.sec_uid ? raw.sec_uid : ''),
  };
}

/** 已安装的浏览器候选（与 dsh-douyin-watch 的 lib/chrome.mjs 同序，便于诊断时对齐）。 */
function browserCandidates() {
  const out = [];
  const envBrowser = String(process.env.DOUYIN_BROWSER ? process.env.DOUYIN_BROWSER : '').trim();
  if (envBrowser) out.push(envBrowser);
  if (process.platform === 'win32') {
    const roots = [process.env['PROGRAMFILES'], process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA];
    for (let i = 0; i < roots.length; i += 1) {
      const r = roots[i];
      if (!r) continue;
      out.push(path.join(r, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      out.push(path.join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
    out.push('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
    out.push('C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe');
    out.push('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe');
  } else if (process.platform === 'darwin') {
    out.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    out.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  } else {
    out.push('/usr/bin/google-chrome');
    out.push('/usr/bin/chromium');
    out.push('/usr/bin/chromium-browser');
  }
  return out;
}

export function findBrowser(explicit) {
  if (explicit) {
    if (exists(explicit)) return explicit;
  }
  const list = browserCandidates();
  for (let i = 0; i < list.length; i += 1) {
    if (exists(list[i])) return list[i];
  }
  return '';
}

/** 在已装插件里找 dsh-douyin-watch 的 im-send.mjs。
 *
 * 拆包后（2026-12-02）探测顺序：
 *   ① 显式路径（channels.json 的 douyin.imSend）
 *   ② import.meta.resolve('dsh-douyin-watch')：两包装在同一个 node_modules
 *      （DSH profile 根）时直接命中 —— 标准形态，不再靠目录名猜
 *   ③ 兜底：扫 DSH_HOME 下 profiles 各 profile 的 node_modules
 */
export function findImSend(explicit) {
  if (explicit) {
    if (exists(explicit)) return explicit;
  }
  let pkgUrl = '';
  try {
    pkgUrl = import.meta.resolve('dsh-douyin-watch');
  } catch {
    pkgUrl = '';
  }
  if (pkgUrl) {
    try {
      const pkgDir = path.dirname(fileURLToPath(pkgUrl));
      const p = path.join(pkgDir, 'tools', 'im-send.mjs');
      if (exists(p)) return p;
    } catch {
      /* resolve 失败继续走兜底 */
    }
  }
  const roots = [];
  roots.push(path.join(DSH_HOME, 'profiles'));
  const names = ['desktop', 'web', 'default'];
  for (let i = 0; i < roots.length; i += 1) {
    for (let j = 0; j < names.length; j += 1) {
      const p = path.join(roots[i], names[j], 'node_modules', 'dsh-douyin-watch', 'tools', 'im-send.mjs');
      if (exists(p)) return p;
    }
    // 再扫一遍 profiles 下所有目录（profile 名可能不是 desktop/web）
    let dirs = [];
    try {
      dirs = fs.readdirSync(roots[i]);
    } catch {
      dirs = [];
    }
    for (let k = 0; k < dirs.length; k += 1) {
      const p = path.join(roots[i], dirs[k], 'node_modules', 'dsh-douyin-watch', 'tools', 'im-send.mjs');
      if (exists(p)) return p;
    }
  }
  return '';
}

function readRuntime(homeDir) {
  const file = path.join(homeDir, 'runtime.json');
  return readJson(file, {});
}

/** 探活：profile 在不在、浏览器在不在、im-send 在不在、认没认领主人。 */
export async function status(cfg) {
  const picked = resolveHome(String(cfg.homeDir ? cfg.homeDir : ''));
  const homeDir = picked.dir;
  const profileDir = path.join(homeDir, 'chrome-profile');
  const hasProfile = exists(profileDir);
  const imSend = findImSend(String(cfg.imSend ? cfg.imSend : ''));
  const browser = findBrowser(String(cfg.browser ? cfg.browser : ''));
  const rt = readRuntime(homeDir);
  const owner = readOwner(homeDir);

  const problems = [];
  if (!hasProfile) problems.push('浏览器 profile 不存在（还没登录过抖音）');
  if (!imSend) problems.push('找不到 dsh-douyin-watch 的 tools/im-send.mjs（那个包没装）');
  if (!browser) problems.push('没找到 Chrome/Edge');
  if (!owner.ok) problems.push('还没认领主人（owner.json 缺失，不知道该发给谁）');

  if (problems.length) {
    let fix = 'node dsh-channels/tools/channels.mjs setup --only douyin';
    if (!imSend) fix = 'plugin_manager install_bundle target="dsh-douyin-watch" 装完再跑 setup';
    else if (!hasProfile) fix = '在抖音插件里点「保存登录」（会开一个有头浏览器，你手动扫码登录一次）';
    else if (!owner.ok) fix = '在抖音插件里点开你和它的私信会话，再点「认领主人」';
    return {
      channel: 'douyin',
      ready: false,
      code: hasProfile ? (imSend ? (owner.ok ? 'NO_BROWSER' : 'NO_OWNER') : 'NO_IM_SEND') : 'NO_PROFILE',
      detail: problems.join('；'),
      fix,
      profileDir,
      homeDir,
    };
  }

  return {
    channel: 'douyin',
    ready: true,
    code: 'OK',
    detail: `home=${homeDir.split(path.sep).slice(-1)[0]}、浏览器 ${path.basename(browser)}、认领 ${owner.nick}${rt.browserPid ? `（CDP ${rt.cdpPort ? rt.cdpPort : '?'}）` : ''}`,
    fix: '',
    profileDir,
    homeDir,
    ownerNick: owner.nick,
    cdpPort: rt.cdpPort ? rt.cdpPort : null,
  };
}

/**
 * 调用 im-send.mjs 并解析它打印的那一行 JSON。
 *
 * 注意：它可能打印多行（缩进 JSON，见脚本里 `JSON.stringify(o, null, 1)`）。
 * 所以不能按行取最后一行，得从第一个 `{` 到最后一个 `}` 截出来再 parse。
 */
function runImSend(imSendPath, args, homeDir, timeoutMs) {
  return new Promise((resolve) => {
    const env = {};
    const keys = Object.keys(process.env);
    for (let i = 0; i < keys.length; i += 1) env[keys[i]] = process.env[keys[i]];
    env.DOUYIN_HOME = homeDir;
    let child = null;
    try {
      child = spawn(process.execPath, [imSendPath, ...args], {
        cwd: path.dirname(path.dirname(imSendPath)),
        env,
        windowsHide: true,
      });
    } catch (error) {
      resolve({ ok: false, code: 'SPAWN_FAILED', error: errText(error) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        /* 忽略 */
      }
      resolve({
        ok: false,
        code: 'TIMEOUT',
        error: `im-send.mjs 超过 ${Math.round((timeoutMs ? timeoutMs : 180000) / 1000)} 秒没返回`,
        stdout: stdout.slice(0, 800),
        stderr: stderr.slice(0, 800),
      });
    }, timeoutMs ? timeoutMs : 180000);

    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, code: 'SPAWN_FAILED', error: errText(error) });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const first = stdout.indexOf('{');
      const last = stdout.lastIndexOf('}');
      let parsed = null;
      const hasStart = first >= 0;
      const hasEnd = last > first;
      if (hasStart) {
        if (hasEnd) {
          try {
            parsed = JSON.parse(stdout.slice(first, last + 1));
          } catch {
            parsed = null;
          }
        }
      }
      resolve({
        ok: parsed !== null,
        code: parsed !== null ? 'PARSED' : 'NO_JSON',
        exitCode: code,
        json: parsed,
        stdout: stdout.slice(0, 1200),
        stderr: stderr.slice(0, 1200),
      });
    });
  });
}

/**
 * 发送。
 *
 * target 支持：
 *   · 'owner'（默认）→ 发给配置里的 owner（抖音侧靠昵称，见 dsh-douyin-watch 的 cfg.owner）
 *   · 任意昵称        → --to <昵称>
 *   · 'id:<sec_uid>'  → --to-id <sec_uid>（同名时用这个）
 *
 * ⚠️ 抖音私信实测：短消息（≤15 字）通过率高，长消息/带链接的经常被静默吞。
 *    所以 delivered 才是判据，ok=true 不等于对方收到。
 */
export async function send(cfg, options) {
  const picked = resolveHome(String(cfg.homeDir ? cfg.homeDir : ''));
  const homeDir = picked.dir;
  const imSend = findImSend(String(cfg.imSend ? cfg.imSend : ''));
  if (!imSend) {
    return {
      ok: false,
      channel: 'douyin',
      code: 'NO_IM_SEND',
      error: '找不到 dsh-douyin-watch 的 tools/im-send.mjs',
      hint: '先装 dsh-douyin-watch，然后 node dsh-channels/tools/channels.mjs setup --only douyin',
    };
  }
  const target = String(options.target ? options.target : 'owner').trim();
  const text = String(options.text ? options.text : '');
  if (!text.trim()) {
    return { ok: false, channel: 'douyin', code: 'EMPTY_TEXT', error: 'text 不能为空', hint: '一条消息至少要有内容' };
  }
  if (text.length > 1800) {
    return {
      ok: false,
      channel: 'douyin',
      code: 'TOO_LONG',
      error: `正文 ${text.length} 字，抖音私信放不下`,
      hint: '拆成几条；实测短消息（≤15 字）通过率最高',
    };
  }

  const args = [];
  if (target === 'owner') {
    const owner = String(cfg.ownerName ? cfg.ownerName : '');
    if (!owner) {
      return {
        ok: false,
        channel: 'douyin',
        code: 'NO_OWNER_NAME',
        error: '还没设置抖音侧的主人昵称（target=owner 时要用它去会话列表里找人）',
        hint: '在 dsh-douyin-watch 里认领主人，或在 channels.json 的 douyin.ownerName 填上那个昵称',
      };
    }
    args.push('--to', owner);
  } else if (target.startsWith('id:')) {
    args.push('--to-id', target.slice('id:'.length));
  } else {
    args.push('--to', target);
  }
  args.push('--text', text);
  if (options.dry === true) args.push('--dry');

  const r = await runImSend(imSend, args, homeDir, 180000);
  if (!r.ok) {
    return {
      ok: false,
      channel: 'douyin',
      code: r.code,
      error: r.error ? r.error : 'im-send.mjs 没有输出可解析的 JSON',
      hint: '看 output：常见原因是没登录（profile 过期）、被风控、或浏览器起不来',
      output: `${r.stdout ? r.stdout : ''}${r.stderr ? r.stderr : ''}`.slice(0, 1200),
    };
  }
  const j = r.json;
  if (j.ok !== true) {
    return {
      ok: false,
      channel: 'douyin',
      code: 'SEND_REJECTED',
      error: String(j.error ? j.error : 'im-send.mjs 报失败'),
      hint: String(j.hint ? j.hint : '看 candidates / detail 字段定位'),
      output: JSON.stringify(j).slice(0, 1200),
    };
  }
  // --dry：只验证「找得到这个人、能打开会话」，不发东西。
  // 不区分这一条会把试运行报成「被风控吞了」，是假警报。
  if (j.dry === true) {
    return {
      ok: true,
      channel: 'douyin',
      code: 'DRY_RUN',
      delivered: false,
      to: String(j.to ? j.to : target),
      detail: `预检通过：找到「${j.to ? j.to : target}」（${j.matched_by ? j.matched_by : '?'}），未真的发送`,
      hint: '',
      output: JSON.stringify(j).slice(0, 1200),
    };
  }
  let delivered = false;
  if (j.delivered === true) delivered = true;
  if (j.readback) delivered = true;
  return {
    ok: true,
    channel: 'douyin',
    code: delivered ? 'DELIVERED' : 'UNVERIFIED',
    delivered,
    to: String(j.to ? j.to : target),
    detail: delivered
      ? `已发出并在「我发的」里回读到（对端：${j.to ? j.to : target}）`
      : '执行了发送动作，但回读没找到 —— 大概率被风控静默吞了',
    hint: delivered ? '' : '短一点（≤15 字）、别带链接，分条再发',
    output: JSON.stringify(j).slice(0, 1200),
  };
}

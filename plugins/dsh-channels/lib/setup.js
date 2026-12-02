/**
 * 首次运行向导：一条命令把三通道探测 + 落盘 + 报告做完。
 *
 * ## 设计取舍（为什么是「探测」而不是「让用户填」）
 *
 * 换电脑时的真实痛点不是「不会填」，而是「不知道该填什么、填在哪」：
 *   · SnowLuma 的 token 在 C:\SnowLuma\config\onebot_<uin>.json，用户根本不知道有这份文件；
 *   · B站 cookie 在 ~/.dsh/surfcore/bili/credentials.json，格式还得自己拼；
 *   · 抖音的 profile 在 ~/.dsh/douyin-duty/chrome-profile，路径是插件自己生成的。
 * 所以向导的顺序是：**先自己找，找到就写进去，找不到才告诉用户缺什么、跑哪条命令**。
 *
 * ## 分项配置（需求 3：支持只配其中几项）
 *
 *   node dsh-channels/tools/channels.mjs setup                 # 三项都探测
 *   node dsh-channels/tools/channels.mjs setup --only qq       # 只配 QQ
 *   node dsh-channels/tools/channels.mjs setup --only qq,bili  # 只配 QQ + B站
 *
 * ## 落盘规矩
 *
 * 1. 写 channels.json（唯一权威），写前备份（store.js 负责）。
 * 2. 把 snowluma 三项**镜像**进 <仓库>/config.json，因为桥接进程只认那份。
 *    镜像不是第二份权威：用户永远只改 channels.json，这里只是同步。
 * 3. 绝不打印 token/cookie 明文；报告里一律掩码。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readChannels, writeChannels, patchChannel, publicView, maskPathIn, CHANNELS } from './store.js';
import { discoverSnowLumaConfig, status as qqStatus } from './qq.js';
import { status as biliStatus, readCred, resolveBiliTools } from './bili.js';
import { status as douyinStatus, findImSend, findBrowser, resolveHome, readOwner } from './douyin.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// 拆包后 PLUGIN_ROOT 指向本包（plugins/dsh-channels），REPO_ROOT 只是镜像备份的
// 候选目录之一 —— 桥接根（surfcore 仓库根）现在要通过 surfcore 包解析。
export const PLUGIN_ROOT = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(PLUGIN_ROOT, '..', '..');

function errText(error) {
  if (!error) return String(error);
  if (error.message) return String(error.message);
  return String(error);
}

function readJsonSafe(file, fallback) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function looksLikeBridgeRoot(dir) {
  try {
    const a = fs.existsSync(path.join(dir, 'config.json'));
    const b = fs.existsSync(path.join(dir, 'src', 'bridge.js'));
    if (!a) return false;
    return b;
  } catch {
    return false;
  }
}

/** 桥接根目录（config.json + src/bridge.js 同时存在才算）。
 *
 * 拆包后：优先 import.meta.resolve('surfcore')（同 profile 标准形态），
 * 环境变量与平级目录只是开发仓库的兜底。
 */
export function resolveBridgeRoot() {
  let surfPkgUrl = '';
  try {
    surfPkgUrl = import.meta.resolve('surfcore');
  } catch {
    surfPkgUrl = '';
  }
  const candidates = [
    process.env.SURFCORE_ROOT,
    process.env.SURFCORE_QQBOT_ROOT,
  ].filter(Boolean);
  if (surfPkgUrl) {
    try {
      // surfcore 包根的上一级是 plugins/，再上一级是仓库根（开发布局）；
      // profile 里装的是 link，包根就是插件目录本身 —— 两种都试。
      const surfPkgDir = path.dirname(fileURLToPath(surfPkgUrl));
      candidates.push(path.resolve(surfPkgDir, '..', '..'));
      candidates.push(surfPkgDir);
    } catch {
      /* resolve 失败继续 */
    }
  }
  candidates.push(REPO_ROOT);
  candidates.push(path.resolve(PLUGIN_ROOT, '..', '..', '..'));
  candidates.push(process.cwd());
  for (let i = 0; i < candidates.length; i += 1) {
    if (looksLikeBridgeRoot(candidates[i])) return candidates[i];
  }
  return '';
}

/**
 * 把 snowluma 三项镜像进桥接的 config.json。
 *
 * 为什么必须镜像：src/bridge.js 启动时读的是 <仓库>/config.json 的 snowluma 段，
 * 它不认识 channels.json。不镜像的话，向导「配好了」但桥接还是连不上，
 * 用户会以为向导在骗人。
 */
export function mirrorToBridgeConfig(qqCfg) {
  const root = resolveBridgeRoot();
  if (!root) {
    return {
      ok: false,
      code: 'NO_BRIDGE_ROOT',
      error: '找不到桥接根目录（需要同时有 config.json 和 src/bridge.js）',
      hint: '用 SURFCORE_ROOT 指定仓库根；或只跑通道层（不镜像）也能发消息',
    };
  }
  const file = path.join(root, 'config.json');
  const cfg = readJsonSafe(file, null);
  if (!cfg) {
    return { ok: false, code: 'BAD_BRIDGE_CONFIG', error: `${file} 读不出来`, hint: '先修好这份文件，本工具不会覆盖坏文件' };
  }
  if (typeof cfg !== 'object') {
    return { ok: false, code: 'BAD_BRIDGE_CONFIG', error: `${file} 不是合法 JSON`, hint: '先修好这份文件，本工具不会覆盖坏文件' };
  }
  const before = cfg.snowluma ? { ...cfg.snowluma } : {};
  const next = { ...before };
  if (qqCfg.httpUrl) next.httpUrl = qqCfg.httpUrl;
  if (qqCfg.wsUrl) next.wsUrl = qqCfg.wsUrl;
  if (qqCfg.accessToken) next.accessToken = qqCfg.accessToken;
  if (qqCfg.homeDir) next.homeDir = qqCfg.homeDir;

  const changed = [];
  const keys = ['httpUrl', 'wsUrl', 'accessToken', 'homeDir'];
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    if (String(before[k] ? before[k] : '') !== String(next[k] ? next[k] : '')) changed.push(k);
  }
  if (!changed.length) {
    return { ok: true, changed: [], file: maskPathIn(file), note: '桥接 config.json 已经是这份值，不用改' };
  }

  try {
    // 备份写在桥接仓库的 _backups（与旧版一致）；找不到仓库就放本包的 _backups。
    const backupRoot = looksLikeBridgeRoot(root) ? root : REPO_ROOT;
    const backupDir = path.join(backupRoot, '_backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.copyFileSync(file, path.join(backupDir, `config.json.setup-${stamp}`));
    cfg.snowluma = next;
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
    return {
      ok: true,
      changed,
      file: maskPathIn(file),
      note: `已镜像 ${changed.join(' / ')}（桥接重启后生效）`,
    };
  } catch (error) {
    return {
      ok: false,
      code: 'MIRROR_FAILED',
      error: `写桥接 config.json 失败：${errText(error)}`,
      hint: '检查文件权限；channels.json 已经写好了，只有镜像这步没成',
    };
  }
}

function normalizeOnly(input) {
  if (!input) return CHANNELS.slice();
  const raw = Array.isArray(input) ? input : String(input).split(',');
  const out = [];
  for (let i = 0; i < raw.length; i += 1) {
    const s = String(raw[i]).trim().toLowerCase();
    if (!s) continue;
    if (s === 'qq') out.push('qq');
    else if (s === 'snowluma') out.push('qq');
    else if (s === 'bili') out.push('bili');
    else if (s === 'bilibili') out.push('bili');
    else if (s === 'b站') out.push('bili');
    else if (s === 'douyin') out.push('douyin');
    else if (s === 'dy') out.push('douyin');
    else if (s === '抖音') out.push('douyin');
  }
  if (!out.length) return CHANNELS.slice();
  return out;
}

/**
 * 探测 QQ：端口 → SnowLuma 配置 → token → 登录态。
 * 找到 token 就写进 channels.json，并镜像到桥接 config.json。
 */
async function setupQq(report) {
  const cfg = readChannels();
  const qqCfg = { ...cfg.channels.qq };
  const steps = [];

  // ① 找 SnowLuma 的 onebot 配置（拿 token 与端口）
  const discovered = discoverSnowLumaConfig(qqCfg.homeDir);
  if (discovered.ok) {
    steps.push({ step: 'snowluma-config', ok: true, detail: `找到 ${maskPathIn(discovered.file)}（uin ${discovered.uin}）` });
    qqCfg.httpUrl = discovered.httpUrl;
    qqCfg.wsUrl = discovered.wsUrl;
    qqCfg.homeDir = discovered.homeDir;
    if (discovered.accessToken) qqCfg.accessToken = discovered.accessToken;
    qqCfg.source = 'snowluma-config';
  } else {
    steps.push({ step: 'snowluma-config', ok: false, detail: discovered.error, fix: discovered.hint });
  }

  // ② 端口 + 登录态
  const st = await qqStatus(qqCfg);
  steps.push({ step: 'status', ok: st.ready === true, detail: st.detail, fix: st.fix ? st.fix : '' });

  // ③ 落盘（只写通道层）
  const w = patchChannel('qq', {
    httpUrl: qqCfg.httpUrl,
    wsUrl: qqCfg.wsUrl,
    accessToken: qqCfg.accessToken,
    homeDir: qqCfg.homeDir,
    source: qqCfg.source,
  });
  if (!w.ok) {
    steps.push({ step: 'write', ok: false, detail: w.error, fix: w.hint });
  } else {
    steps.push({ step: 'write', ok: true, detail: `已写 ${maskPathIn(w.file)}（token 掩码 ${publicView(w.config).channels.qq.tokenMasked}）` });
  }

  // ④ 镜像到桥接 config.json（让桥接也能用上）
  const mirror = mirrorToBridgeConfig(qqCfg);
  steps.push({
    step: 'mirror',
    ok: mirror.ok === true,
    detail: mirror.ok === true ? mirror.note : mirror.error,
    fix: mirror.ok === true ? '' : (mirror.hint ? mirror.hint : ''),
  });

  report.qq = { ready: st.ready === true, steps, status: st };
}

/** 探测 B站：找 cookie 文件 → 验登录态 → 确认 surfcore 工具链可达。 */
async function setupBili(report) {
  const cfg = readChannels();
  const biliCfg = { ...cfg.channels.bili };
  const steps = [];

  const file = String(biliCfg.credFile ? biliCfg.credFile : '');
  const cred = readCred(file);
  if (cred.ok) {
    steps.push({ step: 'cred-file', ok: true, detail: `${maskPathIn(file)}（${cred.name ? cred.name : '?'} / ${cred.mid ? cred.mid : '?'}）` });
  } else {
    steps.push({
      step: 'cred-file',
      ok: false,
      detail: cred.error,
      fix: cred.hint ? cred.hint : `把 {"sessdata":"…","bili_jct":"…","buvid3":"…"} 写进 ${maskPathIn(file)}`,
    });
  }

  // 拆包后新增：写操作靠 surfcore 的 tools/bili.mjs，这里探测并回填路径。
  const tools = resolveBiliTools(biliCfg.biliTools);
  if (tools.ok) {
    biliCfg.biliTools = tools.file;
    steps.push({ step: 'bili-tools', ok: true, detail: `${maskPathIn(tools.file)}（via ${tools.via}）` });
  } else {
    steps.push({
      step: 'bili-tools',
      ok: false,
      detail: tools.error,
      fix: tools.hint,
    });
  }

  const st = await biliStatus(biliCfg);
  steps.push({ step: 'status', ok: st.ready === true, detail: st.detail, fix: st.fix ? st.fix : '' });

  const patch = { credFile: file, biliTools: biliCfg.biliTools ? biliCfg.biliTools : '', source: 'credentials-file' };
  if (st.ready === true) {
    patch.mid = String(st.mid ? st.mid : biliCfg.mid);
    patch.name = String(st.name ? st.name : biliCfg.name);
  }
  const w = patchChannel('bili', patch);
  steps.push({ step: 'write', ok: w.ok === true, detail: w.ok === true ? `已写 ${maskPathIn(w.file)}` : w.error, fix: w.ok === true ? '' : w.hint });

  report.bili = { ready: st.ready === true, steps, status: st };
}

/** 探测抖音：profile / 浏览器 / im-send。 */
async function setupDouyin(report) {
  const cfg = readChannels();
  const dyCfg = { ...cfg.channels.douyin };
  const steps = [];

  // ① 先定位「真在用的那个 home」（owner.json / cookie 打分，见 douyin.js 注释）
  const picked = resolveHome(String(dyCfg.homeDir ? dyCfg.homeDir : ''));
  dyCfg.homeDir = picked.dir;
  if (picked.score > 0) {
    steps.push({
      step: 'home',
      ok: true,
      detail: `${maskPathIn(picked.dir)}（证据：${picked.marks.join(' + ')}）`,
    });
  } else {
    steps.push({
      step: 'home',
      ok: false,
      detail: '没有找到任何带登录痕迹的抖音 home',
      fix: '先在抖音插件里登录一次（会生成 chrome-profile / douyin_cookie.txt）',
    });
  }

  const imSend = findImSend(String(dyCfg.imSend ? dyCfg.imSend : ''));
  if (imSend) {
    dyCfg.imSend = imSend;
    steps.push({ step: 'im-send', ok: true, detail: maskPathIn(imSend) });
  } else {
    steps.push({
      step: 'im-send',
      ok: false,
      detail: '没找到 dsh-douyin-watch/tools/im-send.mjs',
      fix: 'plugin_manager install_bundle target="dsh-douyin-watch"',
    });
  }

  const browser = findBrowser(String(dyCfg.browser ? dyCfg.browser : ''));
  if (browser) {
    dyCfg.browser = browser;
    steps.push({ step: 'browser', ok: true, detail: maskPathIn(browser) });
  } else {
    steps.push({ step: 'browser', ok: false, detail: '没找到 Chrome / Edge', fix: '装一个 Chrome（抖音的滑块验证需要真人过）' });
  }

  // ② 认领主人（im-send 靠昵称找人，没有这个就不知道该发给谁）
  const owner = readOwner(picked.dir);
  if (owner.ok) {
    dyCfg.ownerName = owner.nick;
    dyCfg.ownerSecUid = owner.secUid;
    steps.push({ step: 'owner', ok: true, detail: `已认领：${owner.nick}` });
  } else {
    steps.push({
      step: 'owner',
      ok: false,
      detail: '还没认领主人（owner.json 缺失）',
      fix: '在抖音插件里点开你和它的私信会话，再点「认领主人」',
    });
  }

  const st = await douyinStatus(dyCfg);
  steps.push({ step: 'status', ok: st.ready === true, detail: st.detail, fix: st.fix ? st.fix : '' });

  const w = patchChannel('douyin', {
    homeDir: dyCfg.homeDir,
    imSend: dyCfg.imSend,
    browser: dyCfg.browser,
    ownerName: dyCfg.ownerName ? dyCfg.ownerName : '',
    ownerSecUid: dyCfg.ownerSecUid ? dyCfg.ownerSecUid : '',
    source: 'auto-detect',
  });
  steps.push({ step: 'write', ok: w.ok === true, detail: w.ok === true ? `已写 ${maskPathIn(w.file)}` : w.error, fix: w.ok === true ? '' : w.hint });

  report.douyin = { ready: st.ready === true, steps, status: st };
}

/**
 * 跑向导。
 *
 * @param {{only?:string|string[], quiet?:boolean}} options
 */
export async function setup(options) {
  const opt = options ? options : {};
  const only = normalizeOnly(opt.only);
  const report = { startedAt: new Date().toISOString(), only };

  if (only.indexOf('qq') >= 0) await setupQq(report);
  if (only.indexOf('bili') >= 0) await setupBili(report);
  if (only.indexOf('douyin') >= 0) await setupDouyin(report);

  const done = [];
  const failed = [];
  const names = Object.keys(report);
  for (let i = 0; i < names.length; i += 1) {
    const k = names[i];
    const v = report[k];
    if (!v) continue;
    if (typeof v !== 'object') continue;
    if (typeof v.ready !== 'boolean') continue;
    if (v.ready) done.push(k);
    else failed.push(k);
  }

  report.finishedAt = new Date().toISOString();
  report.summary = {
    ready: done,
    notReady: failed,
    ok: failed.length === 0,
  };
  report.config = publicView(readChannels());
  return report;
}

/** 人读的报告（CLI 用）。 */
export function formatSetup(report) {
  const lines = [];
  lines.push('');
  lines.push('══════ 社交通道 · 首次运行向导 ══════');
  lines.push(`只配：${report.only.join(' / ')}`);
  lines.push('');
  const order = ['qq', 'bili', 'douyin'];
  const label = { qq: 'QQ（SnowLuma / OneBot）', bili: 'B站（cookie 直连）', douyin: '抖音（浏览器自动化）' };
  for (let i = 0; i < order.length; i += 1) {
    const name = order[i];
    const r = report[name];
    if (!r) continue;
    const mark = r.ready === true ? '✓' : '✗';
    lines.push(`${mark} ${label[name]}`);
    for (let j = 0; j < r.steps.length; j += 1) {
      const s = r.steps[j];
      const m = s.ok === true ? '  ✓' : '  ✗';
      lines.push(`${m} ${s.step.padEnd(15)} ${s.detail}`);
      if (s.ok !== true) {
        if (s.fix) lines.push(`      → 修复：${s.fix}`);
      }
    }
    lines.push('');
  }
  lines.push('──── 汇总 ────');
  lines.push(`已就绪：${report.summary.ready.length ? report.summary.ready.join(' / ') : '（无）'}`);
  lines.push(`还差：  ${report.summary.notReady.length ? report.summary.notReady.join(' / ') : '（无）'}`);
  lines.push(`配置文件：${report.config.file}`);
  lines.push('');
  return lines.join('\n');
}

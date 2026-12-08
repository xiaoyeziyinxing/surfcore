/**
 * 环境检测器（第三棒新增）：一次性检测 dsh-channels 全套运行依赖并分级报告。
 *
 * ## 检测什么（与三条发送链路一一对应）
 *
 *   dsh       DSH 本体（数据目录、channels.json、插件文件齐全）
 *   snowluma  进程/端口 3000 可连 + token 文件可读 + QQ 已登录（get_login_info）
 *   chrome    可执行文件存在 + 抖音 profile 存在 + CDP 端口（9334 起）可达
 *   tts       本地 8765 可连（必须）；云端 8767 可连（可选，连不上不算失败）
 *   ffmpeg    语音转码依赖（网关侧转码用它；PATH 里有没有即可）
 *   node      Node 版本是否达到 package.json engines 要求（>=22）
 *
 * ## 分级
 *
 *   ok      就绪
 *   warn    缺了但不挡主链路（如云端 TTS 可选、CDP 端口只是没起浏览器）
 *   bad     缺了会挡对应链路（如 SnowLuma 端口不通 → QQ 发不了）
 *
 * ## 只读承诺
 *
 * 本模块**只探测不修改**：不写文件、不发消息、不装东西。安装/修复见 env-install.mjs。
 * 检测结果里绝不出现 token / cookie 明文（沿用 store.js 的脱敏口径）。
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

import { readChannels, channelsExists, maskPathIn, DSH_HOME_DIR, STATE_DIR } from './store.js';
import { discoverSnowLumaConfig, probePort, status as qqStatus } from './qq.js';
import { status as douyinStatus, findBrowser, resolveHome } from './douyin.js';
import { DEFAULT_TTS_URL } from './voice.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(HERE, '..');

function errText(error) {
  if (!error) return String(error);
  if (error.message) return String(error.message);
  return String(error);
}

function exists(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

async function fetchOk(url, timeoutMs) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs ? timeoutMs : 1500) });
    return { ok: true, status: res.status };
  } catch (error) {
    return { ok: false, error: errText(error) };
  }
}

/** ① DSH 本体：数据目录 + channels.json + 本包关键文件。 */
function checkDsh() {
  const problems = [];
  if (!exists(DSH_HOME_DIR)) problems.push('DSH 数据目录不存在');
  if (!channelsExists()) problems.push('channels.json 还没初始化（跑一次安装器/向导就会生成）');
  const keyFiles = ['lib/index.js', 'lib/host.js', 'lib/store.js', 'lib/qq.js'];
  const missing = [];
  for (let i = 0; i < keyFiles.length; i += 1) {
    if (!exists(path.join(PLUGIN_ROOT, keyFiles[i]))) missing.push(keyFiles[i]);
  }
  if (missing.length) problems.push(`插件文件缺失：${missing.join('、')}`);
  if (problems.length) {
    return {
      name: 'dsh',
      label: 'DSH 本体',
      level: 'bad',
      ready: false,
      detail: problems.join('；'),
      fix: '确认 DSH 已安装且插件已注册（plugin_manager list_plugins）；重装插件可补齐文件',
    };
  }
  return {
    name: 'dsh',
    label: 'DSH 本体',
    level: 'ok',
    ready: true,
    detail: `数据目录 ${maskPathIn(DSH_HOME_DIR)}；插件文件齐全${channelsExists() ? '' : '；channels.json 待初始化'}`,
    fix: '',
  };
}

/** ② SnowLuma：token 文件 → 端口 → 登录态，逐级报告坏在哪一层。 */
async function checkSnowluma() {
  const cfg = readChannels();
  const disc = discoverSnowLumaConfig(cfg.channels.qq.homeDir);
  if (!disc.ok) {
    return {
      name: 'snowluma',
      label: 'SnowLuma（QQ 网关）',
      level: 'bad',
      ready: false,
      detail: `${disc.error}（找过 C:\\SnowLuma\\config 等候选目录）`,
      fix: '安装并启动 SnowLuma，登录 QQ 并启用 OneBot HTTP（默认 3000）',
    };
  }
  const portProbe = await probePort(disc.httpUrl.includes(':') ? Number(disc.httpUrl.split(':').pop()) : 3000, '127.0.0.1', 1200);
  if (!portProbe.ok) {
    return {
      name: 'snowluma',
      label: 'SnowLuma（QQ 网关）',
      level: 'bad',
      ready: false,
      detail: `token 文件在（uin ${disc.uin}，已掩码），但 OneBot HTTP 端口连不上`,
      fix: '启动 SnowLuma（进程没跑）；启动后端口 3000 应可连',
    };
  }
  const st = await qqStatus({ httpUrl: disc.httpUrl, accessToken: disc.accessToken });
  if (st.ready !== true) {
    return {
      name: 'snowluma',
      label: 'SnowLuma（QQ 网关）',
      level: 'bad',
      ready: false,
      detail: `端口通，但 get_login_info 失败（${st.code}）：${st.detail}`,
      fix: st.fix ? st.fix : '确认 QQ 已扫码登录',
    };
  }
  return {
    name: 'snowluma',
    label: 'SnowLuma（QQ 网关）',
    level: 'ok',
    ready: true,
    detail: `token 文件在（uin ${disc.uin}）、端口可连、QQ 已登录`,
    fix: '',
  };
}

/** ③ Chrome + 抖音 profile + CDP 端口。 */
async function checkChrome() {
  const browser = findBrowser('');
  const cfg = readChannels();
  const picked = resolveHome(String(cfg.channels.douyin.homeDir ? cfg.channels.douyin.homeDir : ''));
  const hasProfile = picked.score > 0;
  const problems = [];
  let level = 'ok';
  if (!browser) {
    problems.push('没找到 Chrome/Edge 可执行文件');
    level = 'bad';
  }
  if (!hasProfile) {
    problems.push(`抖音 profile 缺失（${maskPathIn(picked.dir)} 下没有 owner.json / cookie / chrome-profile）`);
    if (level === 'ok') level = 'warn';
  }
  // CDP：runtime.json 记过的端口优先，再试默认 9334。
  const cdpPort = await probeCdp(picked.dir);
  if (!cdpPort.ok) {
    problems.push(`CDP 端口（9334 起）不可达（浏览器没以调试模式开着，发送时会自动拉起，不算致命）`);
    if (level === 'ok') level = 'warn';
  }
  if (problems.length) {
    return {
      name: 'chrome',
      label: 'Chrome / 抖音浏览器',
      level,
      ready: level === 'ok',
      detail: problems.join('；'),
      fix: !browser ? 'winget install Google.Chrome（安装器可代跑）' : '在抖音插件里登录一次生成 profile；CDP 不用管',
    };
  }
  return {
    name: 'chrome',
    label: 'Chrome / 抖音浏览器',
    level: 'ok',
    ready: true,
    detail: `浏览器 ${path.basename(browser)}、profile 在（证据 ${picked.marks.join(' + ')}）、CDP 可达`,
    fix: '',
  };
}

/** 读 runtime.json 的 cdpPort 再探；没有记录就探 9334。 */
async function probeCdp(homeDir) {
  let port = 9334;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(homeDir, 'runtime.json'), 'utf8'));
    const remembered = Number(raw ? raw.cdpPort : 0);
    if (remembered > 0) port = remembered;
  } catch {
    /* 没有记录就用默认 */
  }
  const r = await probePort(port, '127.0.0.1', 900);
  if (r.ok) return { ok: true, port };
  const fallback = await probePort(9334, '127.0.0.1', 900);
  if (fallback.ok) return { ok: true, port: 9334 };
  return { ok: false, port };
}

/** ④ TTS：本地 8765 必须；云端 8767 可选（缺了只是 warn）。 */
async function checkTts() {
  const cfg = readChannels();
  const localUrl = String(cfg.voice.localUrl ? cfg.voice.localUrl : DEFAULT_TTS_URL);
  const cloudUrl = String(cfg.voice.cloudUrl ? cfg.voice.cloudUrl : '');
  const local = await fetchOk(localUrl.replace(/\/+$/, ''), 1500);
  const out = { name: 'tts', label: 'TTS（语音合成）', local, cloud: null };
  if (!local.ok) {
    return {
      ...out,
      level: 'bad',
      ready: false,
      detail: `本地 TTS（${maskPathIn(localUrl)}）连不上：${local.error}`,
      fix: '启动 DSH 自带语音服务（voxd / voice-tts，默认 8765）；或检查 voice.localUrl',
    };
  }
  let cloudNote = '';
  if (cloudUrl) {
    const cloud = await fetchOk(cloudUrl.replace(/\/+$/, ''), 1500);
    out.cloud = cloud;
    if (!cloud.ok) cloudNote = `；云端路（${maskPathIn(cloudUrl)}）连不上（可选项，不影响本地路）`;
  } else {
    cloudNote = '；云端路未配置（可选项）';
  }
  return {
    ...out,
    level: 'ok',
    ready: true,
    detail: `本地 TTS 可达${cloudNote}`,
    fix: '',
  };
}

/** ⑤ ffmpeg：PATH 上能否跑 `ffmpeg -version`。 */
function checkFfmpeg() {
  return new Promise((resolve) => {
    let child = null;
    let settled = false;
    const done = (found, detail) => {
      if (settled) return;
      settled = true;
      try {
        if (child) child.kill();
      } catch {
        /* 忽略 */
      }
      resolve({ found, detail: detail ? detail : '' });
    };
    try {
      child = spawn('ffmpeg', ['-version'], { windowsHide: true });
      let out = '';
      child.stdout.on('data', (d) => {
        out += String(d);
      });
      child.on('error', () => done(false, 'PATH 里没有 ffmpeg'));
      child.on('close', (code) => {
        const first = out.split('\n')[0] ? out.split('\n')[0].trim() : '';
        done(code === 0, first.slice(0, 80));
      });
      setTimeout(() => done(false, 'ffmpeg 探测超时'), 6000);
    } catch (error) {
      done(false, errText(error));
    }
  }).then((r) => {
    if (!r.found) {
      return {
        name: 'ffmpeg',
        label: 'ffmpeg（音频转码）',
        level: 'bad',
        ready: false,
        detail: 'PATH 里找不到 ffmpeg（SnowLuma 网关转码语音要用）',
        fix: 'winget install Gyan.FFmpeg（安装器可代跑），装完重开终端让它进 PATH',
      };
    }
    return {
      name: 'ffmpeg',
      label: 'ffmpeg（音频转码）',
      level: 'ok',
      ready: true,
      detail: r.detail ? `在 PATH：${r.detail}` : '在 PATH',
      fix: '',
    };
  });
}

/** ⑥ Node 版本：package.json engines.node 要求 >=22.13.0。 */
function checkNode() {
  const major = Number(process.versions.node.split('.')[0]);
  const minor = Number(process.versions.node.split('.')[1] ? process.versions.node.split('.')[1] : 0);
  const wantMajor = 22;
  const wantMinor = 13;
  const ok = major > wantMajor ? true : (major === wantMajor ? minor >= wantMinor : false);
  return {
    name: 'node',
    label: 'Node 版本',
    level: ok ? 'ok' : 'warn',
    ready: ok,
    detail: `当前 v${process.versions.node}（要求 >=22.13）`,
    fix: ok ? '' : '升级 Node（DSH 自带 runtime 时以 DSH 的为准，此项可忽略）',
  };
}

/**
 * 跑一次全套检测。
 * @returns {Promise<{at:string, items:Array, summary:{ready:number,total:number,ok:boolean,bad:string[],warn:string[]}}>}
 */
export async function envCheck() {
  const items = [];
  items.push(checkDsh());
  items.push(await checkSnowluma());
  items.push(await checkChrome());
  items.push(await checkTts());
  items.push(await checkFfmpeg());
  items.push(checkNode());
  const bad = [];
  const warn = [];
  let ready = 0;
  for (let i = 0; i < items.length; i += 1) {
    if (items[i].level === 'ok') ready += 1;
    else if (items[i].level === 'bad') bad.push(items[i].name);
    else warn.push(items[i].name);
  }
  return {
    at: new Date().toISOString(),
    items,
    summary: {
      ready,
      total: items.length,
      ok: bad.length === 0,
      bad,
      warn,
    },
  };
}

/** 人读报告（CLI / 界面日志共用）。 */
export function formatEnvCheck(report) {
  const lines = [];
  lines.push('');
  lines.push('══════ dsh-channels · 环境体检 ══════');
  lines.push(`时间：${report.at}`);
  lines.push('');
  for (let i = 0; i < report.items.length; i += 1) {
    const it = report.items[i];
    const mark = it.level === 'ok' ? '✓' : (it.level === 'warn' ? '△' : '✗');
    lines.push(`${mark} ${it.label}：${it.detail}`);
    if (it.level !== 'ok') {
      if (it.fix) lines.push(`     → ${it.fix}`);
    }
  }
  lines.push('');
  lines.push(`就绪 ${report.summary.ready}/${report.summary.total}` +
    (report.summary.bad.length ? `；缺失：${report.summary.bad.join(' / ')}` : '') +
    (report.summary.warn.length ? `；提醒：${report.summary.warn.join(' / ')}` : ''));
  lines.push('');
  return lines.join('\n');
}

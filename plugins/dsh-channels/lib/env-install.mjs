/**
 * 一键安装器（第三棒新增）：按 env-check 的检测结果「缺啥装啥」。
 *
 * ## 安全边界（硬性，写在最前面）
 *
 * 1. **只跑安全命令**：本模块只会执行 `winget install`（固定官方包 ID）与
 *    「写 channels.json 骨架」两件事；**绝不**下载任意文件、改注册表、
 *    动 SnowLuma 配置、写任何密钥/凭据（凭据只能由主人在界面/CLI 里填）。
 * 2. **dry-run 优先**：默认 dry=true，只返回「将执行的步骤清单」不动手；
 *    真执行必须显式 dry=false（界面按钮两段式：先预览再确认）。
 * 3. **指路而不代跑**：SnowLuma（第三方专有，EULA §5.4 不部署）、TTS 服务
 *    启动，都只给指引不自动拉起。
 * 4. **完整日志**：每一步记录 { step, ok, detail, command?, fix }，永不打印凭据。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readChannels, writeChannels, channelsExists, maskPathIn, DEFAULT_OWNER_QQ } from './store.js';
import { envCheck } from './env-check.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(HERE, '..');

function errText(error) {
  if (!error) return String(error);
  if (error.message) return String(error.message);
  return String(error);
}

/** 每一步的形状：{ step, label, need, kind, command?, detail, ok, fix } */
function stepOf(step, label, need, kind, extra) {
  const e = extra ? extra : {};
  return {
    step,
    label,
    need: need === true,
    kind, // guide | winget | config | skip
    command: e.command ? e.command : '',
    detail: e.detail ? e.detail : '',
    ok: e.ok === true,
    skipped: e.skipped === true,
    fix: e.fix ? e.fix : '',
  };
}

/** 规划阶段：根据 envCheck 生成「将执行的步骤清单」（不动手）。 */
export function planInstall(report) {
  const byName = {};
  for (let i = 0; i < report.items.length; i += 1) byName[report.items[i].name] = report.items[i];
  const steps = [];

  // DSH 本体 / 插件文件缺失：给指引（重装插件是 DSH 内的动作，安装器不代跑）。
  const dsh = byName.dsh;
  if (dsh) {
    if (dsh.ready !== true) {
      steps.push(stepOf('dsh-guide', 'DSH 本体/插件文件', true, 'guide', {
        detail: dsh.detail,
        fix: '在 DSH 设置里重装 dsh-channels 插件（plugin_manager）；本安装器不代跑这一步',
      }));
    } else {
      steps.push(stepOf('dsh-guide', 'DSH 本体/插件文件', false, 'skip', { detail: '已就绪', skipped: true, ok: true }));
    }
  }

  // SnowLuma：第三方专有 → 指引。
  const sl = byName.snowluma;
  if (sl) {
    if (sl.ready !== true) {
      steps.push(stepOf('snowluma-guide', 'SnowLuma（QQ 网关）', true, 'guide', {
        detail: sl.detail,
        fix: '新电脑配 SnowLuma（本工具不代装：第三方专有软件，EULA 禁止自动部署，winget 也无此包）：' +
          '① 到 SnowLuma 官方渠道下载解压到 C:\\SnowLuma；② 装好并登录 PC 版 QQ 客户端（SnowLuma 靠注入已登录的 QQ 客户端工作，不扫码）；③ 启动 SnowLuma（双击 launcher.bat，会弹一个黑控制台显示日志，不用管）；④ OneBot HTTP 3000 / WS 3001 / accessToken 由 SnowLuma 启动时自动生成，不用手动开；⑤ 回到设置页点「重新体检」确认变绿，再到 QQ 页签点「一键绑定 QQ」。',
      }));
    } else {
      steps.push(stepOf('snowluma-guide', 'SnowLuma（QQ 网关）', false, 'skip', { detail: '已就绪', skipped: true, ok: true }));
    }
  }

  // Chrome：winget 可代跑。
  const chrome = byName.chrome;
  if (chrome) {
    const noBrowser = chrome.detail.indexOf('没找到 Chrome') >= 0;
    if (noBrowser) {
      steps.push(stepOf('chrome-install', 'Chrome 浏览器', true, 'winget', {
        command: 'winget install --id Google.Chrome -e --accept-source-agreements --accept-package-agreements',
        detail: '检测到没有 Chrome/Edge；用 winget 装官方 Chrome',
      }));
    } else {
      steps.push(stepOf('chrome-install', 'Chrome 浏览器', false, 'skip', { detail: '已有浏览器', skipped: true, ok: true }));
    }
  }

  // ffmpeg：winget 可代跑。
  const ff = byName.ffmpeg;
  if (ff) {
    if (ff.ready !== true) {
      steps.push(stepOf('ffmpeg-install', 'ffmpeg', true, 'winget', {
        command: 'winget install --id Gyan.FFmpeg -e --accept-source-agreements --accept-package-agreements',
        detail: 'PATH 里没有 ffmpeg；用 winget 装好后需重开终端/重启 DSH 让它进 PATH',
      }));
    } else {
      steps.push(stepOf('ffmpeg-install', 'ffmpeg', false, 'skip', { detail: '已在 PATH', skipped: true, ok: true }));
    }
  }

  // TTS：DSH 自带能力 → 指引开启路径，不代启。
  const tts = byName.tts;
  if (tts) {
    if (tts.ready !== true) {
      steps.push(stepOf('tts-guide', 'TTS 语音服务', true, 'guide', {
        detail: tts.detail,
        fix: 'TTS 是 DSH 自带语音能力（voice-tts / voxd，默认 8765）：在 DSH 设置的语音/voice 相关设置里开启本地语音服务；' +
          '或启动你已有的 TTS 服务后改 channels.json 的 voice.localUrl',
      }));
    } else {
      steps.push(stepOf('tts-guide', 'TTS 语音服务', false, 'skip', { detail: '已就绪', skipped: true, ok: true }));
    }
  }

  // 配置初始化：channels.json 不存在或主人 QQ 是默认占位时提示。
  const cfg = readChannels();
  const owner = String(cfg.owner.qq ? cfg.owner.qq : '');
  const ownerIsDefault = owner === DEFAULT_OWNER_QQ;
  if (!channelsExists()) {
    steps.push(stepOf('config-init', 'channels.json 骨架', true, 'config', {
      detail: 'channels.json 还不存在；将写入默认骨架（凭据字段留空，主人 QQ 需要你之后在设置页填）',
    }));
  } else {
    steps.push(stepOf('config-init', 'channels.json 骨架', false, 'skip', {
      detail: `已存在 ${maskPathIn(STATE_FILE_SAFE())}${ownerIsDefault ? '；主人 QQ 还是默认占位值，记得在设置页改成你自己的' : ''}`,
      skipped: true,
      ok: !ownerIsDefault,
      fix: ownerIsDefault ? '设置页「QQ」tab 填主人 QQ 号' : '',
    }));
  }

  return { steps, dryPlan: true };
}

function STATE_FILE_SAFE() {
  try {
    return readChannels().file;
  } catch {
    return '~/.dsh/surfcore/channels.json';
  }
}

/** winget 真执行（只有 kind=winget 且 dry=false 才会走到这里）。 */
function runWinget(command) {
  return new Promise((resolve) => {
    let child = null;
    let settled = false;
    let out = '';
    let errOut = '';
    const done = (ok, detail, code) => {
      if (settled) return;
      settled = true;
      try {
        if (child) child.kill();
      } catch {
        /* 忽略 */
      }
      resolve({ ok, detail, code: code === undefined ? -1 : code });
    };
    try {
      // winget 在非交互 shell 下要带 --accept-* 协议参数；输出进日志（不含凭据）。
      child = spawn('cmd.exe', ['/c', command], { windowsHide: true });
      child.stdout.on('data', (d) => {
        out += String(d);
      });
      child.stderr.on('data', (d) => {
        errOut += String(d);
      });
      child.on('error', (error) => done(false, `启动 winget 失败：${errText(error)}`));
      child.on('close', (code) => {
        const tail = (out + '\n' + errOut).split('\n').filter((l) => l.trim()).slice(-3).join(' | ');
        if (code === 0) done(true, `winget 完成${tail ? `：${tail.slice(0, 200)}` : ''}`, code);
        else done(false, `winget 退出码 ${code}${tail ? `：${tail.slice(0, 200)}` : ''}`, code);
      });
      // 安装可能要几分钟：给 10 分钟硬上限。
      setTimeout(() => done(false, 'winget 超时（10 分钟）', -1), 600000);
    } catch (error) {
      done(false, errText(error));
    }
  });
}

/** 写 channels.json 骨架（走 store.js 的唯一写路径，写前自动备份）。 */
function initConfig() {
  const cfg = readChannels(); // mergeDeep 会补齐骨架
  cfg.owner.qq = String(cfg.owner.qq ? cfg.owner.qq : DEFAULT_OWNER_QQ);
  const w = writeChannels(cfg);
  if (!w.ok) return { ok: false, detail: w.error, fix: w.hint };
  return { ok: true, detail: `已写 ${maskPathIn(w.file)}（凭据留空；主人 QQ 当前=${w.config.owner.qq}）`, fix: '' };
}

/**
 * 执行安装。
 * @param {{dry?:boolean, confirm?:boolean}} options
 *   dry=true（默认）只出计划；真执行必须 dry=false 且 confirm=true（双保险，界面两段式按钮）。
 */
export async function envInstall(options) {
  const opt = options ? options : {};
  const dry = opt.dry !== false;
  const confirm = opt.confirm === true;
  const report = await envCheck();
  const plan = planInstall(report);
  const todo = plan.steps.filter((s) => s.need === true);

  if (((__lv1) => { if (__lv1) return __lv1; return !confirm; })(dry)) {
    return {
      ok: true,
      dry: true,
      code: 'DRY_RUN',
      summary: report.summary,
      plan: plan.steps,
      todoCount: todo.length,
      text: formatInstall(plan.steps, todo.length, true),
      note: '这是 dry-run：上面是「将执行的步骤清单」，没有动任何东西。确认无误后带 confirm=true 再跑真执行。',
      at: new Date().toISOString(),
    };
  }

  const executed = [];
  for (let i = 0; i < plan.steps.length; i += 1) {
    const s = plan.steps[i];
    if (s.need !== true) {
      executed.push({ ...s, ran: false });
      continue;
    }
    if (s.kind === 'winget') {
      const r = await runWinget(s.command);
      executed.push({ ...s, ran: true, ok: r.ok, detail: `${s.detail} → ${r.detail}` });
      continue;
    }
    if (s.kind === 'config') {
      const r = initConfig();
      executed.push({ ...s, ran: true, ok: r.ok, detail: `${s.detail} → ${r.detail}`, fix: r.ok ? '' : (r.fix ? r.fix : '') });
      continue;
    }
    // guide 类：不代跑，标记为「待主人手动完成」。
    executed.push({ ...s, ran: false, ok: undefined, detail: `${s.detail}（指引步骤，需要你手动完成）` });
  }
  const ranOk = executed.filter((e) => e.ran === true).every((e) => e.ok === true);
  return {
    ok: ranOk,
    dry: false,
    code: ranOk ? 'INSTALLED' : 'PARTIAL',
    summary: report.summary,
    steps: executed,
    todoCount: todo.length,
    text: formatInstall(executed, todo.length, false),
    note: '安装动作只包含 winget 官方包与配置骨架；SnowLuma/TTS/登录类步骤按指引手动完成后点「重新体检」复核。',
    at: new Date().toISOString(),
  };
}

/** 人读输出（CLI / 界面日志共用）。 */
export function formatInstall(steps, todoCount, isDry) {
  const lines = [];
  lines.push('');
  lines.push(`══════ dsh-channels · 一键安装${isDry ? '（dry-run 预览）' : '（执行记录）'} ══════`);
  lines.push(`待执行步骤：${todoCount}`);
  lines.push('');
  for (let i = 0; i < steps.length; i += 1) {
    const s = steps[i];
    const mark = s.skipped ? '−' : (s.ok === false ? '✗' : (s.ran === true ? '✓' : '▷'));
    lines.push(`${mark} [${s.kind}] ${s.label}${s.need ? '（待处理）' : '（就绪/跳过）'}`);
    if (s.detail) lines.push(`    ${s.detail}`);
    if (s.command) lines.push(`    命令：${s.command}`);
    if (s.fix) lines.push(`    → ${s.fix}`);
  }
  lines.push('');
  return lines.join('\n');
}

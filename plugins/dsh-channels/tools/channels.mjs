#!/usr/bin/env node
/**
 * 社交通道层 CLI（dsh-channels 包）—— 向导、自检、发送。
 *
 * 用法：
 *   node tools/channels.mjs setup                    首次运行向导（三项都探测）
 *   node tools/channels.mjs setup --only qq,bili     只配其中几项
 *   node tools/channels.mjs doctor                   自检：三通道状态一次报完
 *   node tools/channels.mjs doctor --json            自检（机器读）
 *   node tools/channels.mjs send qq "文本"            发 QQ（默认发主人）
 *   node tools/channels.mjs send bili "文本" --to owner --dry
 *   node tools/channels.mjs send douyin "文本" --to 某昵称
 *   node tools/channels.mjs show                     看当前配置（凭据已掩码）
 *   node tools/channels.mjs enable|disable <通道>     开关某路
 *
 * 退出码：0 = 全好 / 发送成功；1 = 有问题；2 = 用法错。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
import { send, doctor, readChannels, publicView, normalizeChannel, CHANNELS } from '../lib/index.js';
import { setup, formatSetup } from '../lib/setup.js';
import { patchChannel } from '../lib/store.js';

function errText(error) {
  if (!error) return String(error);
  if (error.message) return String(error.message);
  return String(error);
}

function stackText(error) {
  if (!error) return '';
  if (!error.stack) return '';
  return String(error.stack).slice(0, 600);
}

const argv = process.argv.slice(2);
const cmd = argv[0] ? argv[0] : '';

function argOf(name, fallback) {
  const i = argv.indexOf(name);
  if (i < 0) return fallback;
  const v = argv[i + 1];
  if (v === undefined) return true;
  if (String(v).startsWith('--')) return true;
  return v;
}

function has(flag) {
  return argv.indexOf(flag) >= 0;
}

function print(obj) {
  process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
}

function usage() {
  process.stdout.write([
    '社交通道层（dsh-channels）—— 一条命令管 QQ / B站 / 抖音',
    '',
    '  node tools/channels.mjs setup [--only qq,bili,douyin]   首次运行向导',
    '  node tools/channels.mjs doctor [--json]                 自检三通道',
    '  node tools/channels.mjs send <通道> <文本> [--to X] [--dry]',
    '  node tools/channels.mjs show                            看配置（已掩码）',
    '  node tools/channels.mjs enable|disable <通道>            开关某路',
    '',
    `通道：${CHANNELS.join(' / ')}（也认 bilibili / 抖音 这些别名）`,
    '',
    'target 写法：',
    '  qq     1427162657（私聊，默认发主人）/ group:<群号>',
    '  bili   owner（私信主人）/ comment:<BV号> / dynamic',
    '  douyin owner（默认）/ 昵称 / id:<sec_uid>',
    '',
  ].join('\n'));
}

async function main() {
  const isHelp = cmd === 'help';
  const isH = cmd === '-h';
  const isLongH = cmd === '--help';
  if (!cmd) {
    usage();
    process.exit(2);
  }
  if (isHelp) {
    usage();
    process.exit(0);
  }
  if (isH) {
    usage();
    process.exit(0);
  }
  if (isLongH) {
    usage();
    process.exit(0);
  }

  if (cmd === 'setup') {
    const only = argOf('--only', '');
    const report = await setup({ only });
    if (has('--json')) print(report);
    else process.stdout.write(formatSetup(report));
    process.exit(report.summary.ok === true ? 0 : 1);
  }

  if (cmd === 'doctor') {
    const report = await doctor({});
    if (has('--json')) {
      print(report);
    } else {
      const lines = [];
      lines.push('');
      lines.push('══════ 社交通道 · 自检 ══════');
      lines.push('');
      const label = { qq: 'QQ  ', bili: 'B站 ', douyin: '抖音' };
      for (let i = 0; i < report.channels.length; i += 1) {
        const r = report.channels[i];
        const mark = r.ready === true ? '✓' : '✗';
        lines.push(`${mark} ${label[r.channel]} ${r.detail}`);
        if (r.ready !== true) {
          if (r.fix) lines.push(`     → ${r.fix}`);
        }
      }
      lines.push('');
      lines.push(`就绪 ${report.ready}/${report.total}`);
      lines.push(`配置文件：${report.config.file}`);
      lines.push(`主人 QQ ：${report.config.ownerQQ}`);
      lines.push('');
      process.stdout.write(lines.join('\n'));
    }
    process.exit(report.ok === true ? 0 : 1);
  }

  if (cmd === 'show') {
    print(publicView(readChannels()));
    process.exit(0);
  }

  const isEnable = cmd === 'enable';
  const isDisable = cmd === 'disable';
  if (isEnable) {
    const name = normalizeChannel(argv[1]);
    if (!name) {
      process.stderr.write(`不认识的通道：${argv[1]}\n可用：${CHANNELS.join(' / ')}\n`);
      process.exit(2);
    }
    const r = patchChannel(name, { enabled: isEnable });
    if (!r.ok) {
      process.stderr.write(`${JSON.stringify(r)}\n`);
      process.exit(1);
    }
    print({ ok: true, channel: name, enabled: isEnable, file: r.file });
    process.exit(0);
  }
  if (isDisable) {
    const name = normalizeChannel(argv[1]);
    if (!name) {
      process.stderr.write(`不认识的通道：${argv[1]}\n可用：${CHANNELS.join(' / ')}\n`);
      process.exit(2);
    }
    const r = patchChannel(name, { enabled: isEnable });
    if (!r.ok) {
      process.stderr.write(`${JSON.stringify(r)}\n`);
      process.exit(1);
    }
    print({ ok: true, channel: name, enabled: isEnable, file: r.file });
    process.exit(0);
  }

  if (cmd === 'send') {
    const channel = normalizeChannel(argv[1]);
    const text = argv[2];
    if (!channel) {
      process.stderr.write(`不认识的通道：${argv[1]}\n可用：${CHANNELS.join(' / ')}\n`);
      process.exit(2);
    }
    if (text === undefined) {
      process.stderr.write('send 需要文本：node tools/channels.mjs send qq "你好"\n');
      process.exit(2);
    }
    const to = argOf('--to', '');
    const dry = has('--dry');
    const result = await send({ channel, target: to ? to : undefined, text, dry });
    print(result);
    process.exit(result.ok === true ? 0 : 1);
  }

  process.stderr.write(`未知命令：${cmd}\n`);
  usage();
  process.exit(2);
}

main().catch((error) => {
  process.stderr.write(`${JSON.stringify({ ok: false, code: 'FATAL', error: errText(error), stack: stackText(error) }, null, 2)}\n`);
  process.exit(1);
});

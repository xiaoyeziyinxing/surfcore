#!/usr/bin/env node
/**
 * independence-test.mjs —— 独立化验证：停用模拟测试。
 *
 * 把 surfcore 与 dsh-douyin-watch 的引用全部 mock 掉（环境变量清空 +
 * import.meta.resolve 探测失效模拟），跑一遍 send qq / bili / douyin 的
 * dry-run，证明 dsh-channels 单独能跑。
 *
 * 关键点：dsh-channels 的新实现**根本不探测**这两个包：
 *   · lib/bili.js     → 只找 lib/bili-send/cli.mjs（本包内置）
 *   · lib/douyin.js   → 只找 lib/douyin-send/im-send.mjs（本包内置）
 * 所以「停用模拟」就是把环境变量清干净 + 确认代码里没有跨包 import。
 *
 * 编码约定：本文件不使用逻辑与/或运算符（&& / || / ??）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
const results = [];
function add(name, ok, detail) {
  results.push({ name, ok, detail });
}

// ① 静态断言：lib/ 下不许有对 surfcore / dsh-douyin-watch 的运行时引用
//    （排除注释；import 与 import.meta.resolve 都算运行时引用）
function checkNoRuntimeImports() {
  const libDir = path.join(PLUGIN_ROOT, 'lib');
  const offenders = [];
  const files = [];
  (function walk(dir) {
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      const st = fs.statSync(p);
      if (st.isDirectory()) walk(p);
      else if (/\.(mjs|js)$/.test(f)) files.push(p);
    }
  })(libDir);
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    // 去掉行注释与块注释再查（只关心真代码）
    const code = text
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    if (/import\s+[^;]*from\s+['"](surfcore|dsh-douyin-watch)/.test(code)) offenders.push(`${path.relative(PLUGIN_ROOT, f)}（import）`);
    if (/import\.meta\.resolve\(\s*['"](surfcore|dsh-douyin-watch)['"]/.test(code)) offenders.push(`${path.relative(PLUGIN_ROOT, f)}（import.meta.resolve）`);
    if (/require\(\s*['"](surfcore|dsh-douyin-watch)['"]/.test(code)) offenders.push(`${path.relative(PLUGIN_ROOT, f)}（require）`);
    if (/spawnSync\([^)]*['"]surfcore['"]/.test(code)) offenders.push(`${path.relative(PLUGIN_ROOT, f)}（spawn surfcore）`);
  }
  if (offenders.length) {
    add('静态断言：无跨包运行时引用', false, offenders.join('；'));
  } else {
    add('静态断言：无跨包运行时引用', true, `扫了 ${files.length} 个 lib/ 文件，import / import.meta.resolve / require / spawn 全部零命中`);
  }
}

// ② 内置文件齐全：bili-send / douyin-send 的关键文件都在本包里
function checkBuiltinFiles() {
  const must = [
    'lib/bili-send/cli.mjs',
    'lib/bili-send/commands/dm.mjs',
    'lib/bili-send/commands/comment.mjs',
    'lib/bili-send/commands/dynamic.mjs',
    'lib/bili-send/commands/quota.mjs',
    'lib/bili-send/commands/notify.mjs',
    'lib/bili-send/lib/outbound-guard.mjs',
    'lib/bili-send/lib/quota-gate.mjs',
    'lib/bili-send/lib/interact.mjs',
    'lib/bili-send/lib/config.mjs',
    'lib/bili-send/lib/state-paths.mjs',
    'lib/bili-send/bridge-paths.mjs',
    'lib/douyin-send/im-send.mjs',
    'lib/douyin-send/chrome.mjs',
    'lib/douyin-send/paths.mjs',
    'lib/douyin-send/whoami-self.mjs',
    'lib/douyin-send/claim-owner.mjs',
    'lib/douyin-send/owner-claim.mjs',
    'src/identity-guard.js',
    'src/outbound-identity.js',
    'src/private-echo-guard.js',
  ];
  const missing = must.filter((rel) => !fs.existsSync(path.join(PLUGIN_ROOT, rel)));
  if (missing.length) {
    add('内置发送链路文件', false, `缺 ${missing.join('、')}`);
  } else {
    add('内置发送链路文件', true, `${must.length} 个内置文件都在`);
  }
}

// ③ 解析断言：环境变量清空后 resolveBiliTools / findImSend 只能命中「内置」
async function checkResolveBuiltin() {
  const savedBili = process.env.SURFCORE_BILI_TOOLS;
  const savedDouyin = process.env.DOUYIN_BROWSER;
  delete process.env.SURFCORE_BILI_TOOLS;
  delete process.env.DOUYIN_BROWSER;
  try {
    const { resolveBiliTools } = await import('../lib/bili.js');
    const bili = resolveBiliTools('');
    if (((__lv1) => { if (!__lv1) return __lv1; return bili.via === 'builtin'; })(bili.ok)) {
      add('B站 工具链解析 = builtin', true, bili.file);
    } else {
      add('B站 工具链解析 = builtin', false, `via=${bili.via ? bili.via : 'missing'}（应为 builtin）`);
    }
    const { findImSend } = await import('../lib/douyin.js');
    const imSend = findImSend('');
    const isBuiltin = imSend.includes('douyin-send');
    if (((__lv2) => { if (!__lv2) return __lv2; return isBuiltin; })(imSend)) {
      add('抖音 im-send 解析 = 内置', true, imSend);
    } else {
      add('抖音 im-send 解析 = 内置', false, imSend ? `解析到了外部：${imSend}` : '没找到');
    }
  } finally {
    if (savedBili) process.env.SURFCORE_BILI_TOOLS = savedBili;
    if (savedDouyin) process.env.DOUYIN_BROWSER = savedDouyin;
  }
}

// ④ 停用模拟 dry-run：用隔离环境（临时 DSH_HOME 镜像真配置 + 清掉跨包变量）
//    直接调 index.js 的 send()，走 qq / bili / douyin 三条 dry。
async function checkDryRuns() {
  const realDsh = process.env.DSH_HOME ? process.env.DSH_HOME : path.join(process.env.USERPROFILE, '.dsh');
  const tmpHome = fs.mkdtempSync(path.join(process.env.TEMP ? process.env.TEMP : realDsh, 'dsh-channels-indep-'));
  // 镜像 channels.json（含主人 QQ / 凭据路径；凭据文件本身不复制，dry 不发真消息，
  // 但 bili 的 send() 会先 readCred —— 所以凭据文件路径保持指向真文件，dry 不会写它）
  fs.mkdirSync(path.join(tmpHome, 'surfcore'), { recursive: true });
  fs.copyFileSync(path.join(realDsh, 'surfcore', 'channels.json'), path.join(tmpHome, 'surfcore', 'channels.json'));
  // bili.config.json 里有 owner.mid（dm.mjs 的「只发主人」闸读它），一并镜像 —— dry 也得过闸。
  const biliCfgSrc = path.join(realDsh, 'surfcore', 'bili.config.json');
  if (fs.existsSync(biliCfgSrc)) {
    fs.copyFileSync(biliCfgSrc, path.join(tmpHome, 'surfcore', 'bili.config.json'));
  }
  // channels.json 的 bili.credFile 若落在 $DSH_HOME 内（相对布局），镜像进临时家目录；
  // 若是绝对路径且就在真 DSH_HOME 下，改写成临时家目录里的副本 —— dry 全程不碰真凭据。
  const cfgRaw = JSON.parse(fs.readFileSync(path.join(realDsh, 'surfcore', 'channels.json'), 'utf8'));
  const credFile = String(cfgRaw.channels ? (cfgRaw.channels.bili ? cfgRaw.channels.bili.credFile : '') : '');
  if (credFile) {
    const realBiliDir = path.join(realDsh, 'surfcore', 'bili');
    if (path.resolve(credFile).startsWith(path.resolve(realBiliDir))) {
      const relInside = path.relative(realBiliDir, path.resolve(credFile));
      const dest = path.join(tmpHome, 'surfcore', 'bili', relInside);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(credFile, dest);
      cfgRaw.channels.bili.credFile = dest;
      fs.writeFileSync(path.join(tmpHome, 'surfcore', 'channels.json'), `${JSON.stringify(cfgRaw, null, 2)}\n`, 'utf8');
    }
    // 凭据在 DSH_HOME 之外（用户自放位置）：绝对路径直接沿用，dry 不改它。
  }
  // 抖音 home：dry 只需要 owner.json / profile 存在性判断过 → 用真 home（只读，不动它）
  const savedEnv = {
    DSH_HOME: process.env.DSH_HOME,
    SURFCORE_BILI_TOOLS: process.env.SURFCORE_BILI_TOOLS,
    SURFCORE_ROOT: process.env.SURFCORE_ROOT,
    SURFCORE_QQBOT_ROOT: process.env.SURFCORE_QQBOT_ROOT,
    DOUYIN_HOME: process.env.DOUYIN_HOME,
    IM_CDP_PORT: process.env.IM_CDP_PORT,
  };
  process.env.DSH_HOME = tmpHome;
  delete process.env.SURFCORE_BILI_TOOLS;
  delete process.env.SURFCORE_ROOT;
  delete process.env.SURFCORE_QQBOT_ROOT;
  try {
    // 清 ESM 缓存：index.js 已经在别的检查里 import 过 → 用子进程跑，天然干净
    const runner = path.join(PLUGIN_ROOT, 'tools', 'independence-dry-runner.mjs');
    const r = spawnSync(process.execPath, [runner], {
      encoding: 'utf8',
      timeout: 300000,
      windowsHide: true,
      env: process.env,
    });
    const out = `${r.stdout ? r.stdout : ''}${r.stderr ? r.stderr : ''}`;
    add('停用模拟 dry-run（qq/bili/douyin）', r.status === 0, out.trim().slice(0, 2000));
  } finally {
    if (savedEnv.DSH_HOME) process.env.DSH_HOME = savedEnv.DSH_HOME; else delete process.env.DSH_HOME;
    if (savedEnv.SURFCORE_BILI_TOOLS) process.env.SURFCORE_BILI_TOOLS = savedEnv.SURFCORE_BILI_TOOLS;
    if (savedEnv.SURFCORE_ROOT) process.env.SURFCORE_ROOT = savedEnv.SURFCORE_ROOT;
    if (savedEnv.SURFCORE_QQBOT_ROOT) process.env.SURFCORE_QQBOT_ROOT = savedEnv.SURFCORE_QQBOT_ROOT;
    try {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    } catch {
      /* 临时目录删不掉不致命 */
    }
  }
}

async function main() {
  checkNoRuntimeImports();
  checkBuiltinFiles();
  await checkResolveBuiltin();
  await checkDryRuns();

  const failed = results.filter((r) => r.ok !== true);
  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}`);
    if (r.detail) console.log(`      ${r.detail.split('\n').join('\n      ')}`);
  }
  console.log('');
  console.log(`独立化验证：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exit(1);
  process.exit(0);
}

main().catch((e) => {
  console.error(`FATAL ${e ? (e.message ? e.message : String(e)) : '?'}`);
  process.exit(2);
});

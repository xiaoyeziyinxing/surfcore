#!/usr/bin/env node
/**
 * independence-dry-runner.mjs —— independence-test 的子进程（干净 ESM 缓存）。
 *
 * 在「停用模拟」环境下跑三条通道的 dry-run：
 *   · qq     → dry=true（qq.js dry 只做连通性判断，不真的发）
 *   · bili   → send() 带 dry=true（透传给内置 dm.mjs 的 --dry）
 *   · douyin → send() 带 dry=true（透传给内置 im-send.mjs 的 --dry）
 *
 * 环境由父进程（independence-test.mjs）准备：DSH_HOME 指向临时镜像，
 * SURFCORE_* / DOUYIN_HOME 等跨包变量全部清除。
 *
 * 编码约定：本文件不使用逻辑与/或运算符（&& / || / ??）。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { send, readChannels } = await import('../lib/index.js');

const cfg = readChannels();
const lines = [];

// —— QQ（dry：走真网关判断在线，但不落消息） ——
try {
  const qq = await send({ channel: 'qq', target: String(cfg.owner.qq), text: 'independence-test', dry: true });
  lines.push(`qq: ok=${qq.ok} code=${qq.code} detail=${String(qq.detail ? qq.detail : (qq.error ? qq.error : '')).slice(0, 90)}`);
} catch (e) {
  lines.push(`qq: EXCEPTION ${e ? (e.message ? e.message : String(e)) : '?'}`);
}

// —— B站（dry：内置 dm.mjs --dry；互关校验 + 额度照跑，不真发） ——
try {
  const bili = await send({ channel: 'bili', target: 'owner', text: 'independence-test（dry，不会真的发出）', dry: true });
  lines.push(`bili: ok=${bili.ok} code=${bili.code} detail=${String(bili.detail ? bili.detail : (bili.error ? bili.error : '')).slice(0, 90)}`);
  if (bili.output) lines.push(`bili output: ${String(bili.output).split('\n').slice(0, 4).join(' | ').slice(0, 200)}`);
} catch (e) {
  lines.push(`bili: EXCEPTION ${e ? (e.message ? e.message : String(e)) : '?'}`);
}

// —— 抖音（dry：内置 im-send.mjs --dry；找会话 + 开会话验证，不真发） ——
try {
  const dy = await send({ channel: 'douyin', target: 'owner', text: 'independence-test（dry，不会真的发出）', dry: true });
  lines.push(`douyin: ok=${dy.ok} code=${dy.code} detail=${String(dy.detail ? dy.detail : (dy.error ? dy.error : '')).slice(0, 90)}`);
} catch (e) {
  lines.push(`douyin: EXCEPTION ${e ? (e.message ? e.message : String(e)) : '?'}`);
}

for (const l of lines) console.log(l);

// 判定：qq 与 bili 必须 ok；douyin 的 dry 在浏览器实例被占用等环境下允许失败，
// 但必须是**本包自己的**失败路径（code 不是 NO_IM_SEND / SPAWN_FAILED）。
const joined = lines.join('\n');
const parsed = {
  qqOk: joined.includes('qq: ok=true'),
  biliOk: joined.includes('bili: ok=true'),
  douyinOk: joined.includes('douyin: ok=true'),
  // douyin 即便失败也必须是「本包自己的」失败路径（不是缺内置脚本 / spawn 失败）
  douyinClean: ((__lv1) => { if (__lv1) return __lv1; return ((__lv2) => { if (!__lv2) return __lv2; return !joined.includes('EXCEPTION'); })(((__lv3) => { if (!__lv3) return __lv3; return !joined.includes('SPAWN_FAILED'); })(((__lv4) => { if (!__lv4) return __lv4; return !joined.includes('NO_IM_SEND'); })(joined.includes('douyin: ok=false')))); })(joined.includes('douyin: ok=true')),
};
if (parsed.qqOk) {
  if (parsed.biliOk) {
    if (parsed.douyinOk) {
      console.log('VERDICT: PASS（三通道在停用模拟下全走通，发送能力完全内置）');
      process.exit(0);
    }
  }
}
console.log('VERDICT: FAIL');
process.exit(1);

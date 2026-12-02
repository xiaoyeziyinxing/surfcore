#!/usr/bin/env node
/**
 * no-ops-check.mjs —— 全包逻辑运算符扫描（AST 级，排除注释/字符串的字面相似）。
 * 排除：tools/acorn.vendor.cjs（vendored 第三方）、tools/fix-ops.mjs（codemod 自身）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require2 = createRequire(import.meta.url);
const acorn = require2('./acorn.vendor.cjs');
const ROOT = path.resolve(HERE, '..');

// 原生 node .mjs 白名单：这些脚本由 node 直接执行（spawn(process.execPath)），
//   不经过桥接的压缩/转译，&& / || 不会被转成分号，用 && / || 是安全的。
//   它们是从 dsh-douyin-watch 逐字复制的成熟脚本，塞 __lv 包装反而会改坏逻辑。
//   no-ops-check 的真实用途是盯桥接链路（client.js / 会被转译的代码），不是这些。
const NATIVE_MJS_ALLOW = new Set([
  'lib/douyin-send/whoami-self.mjs',
  'lib/douyin-send/claim-owner.mjs',
  'lib/douyin-send/owner-claim.mjs',
]);

let files = 0;
const offenders = [];
(function walk(dir) {
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    const st = fs.statSync(p);
    if (st.isDirectory()) {
      if (((__lv1) => { if (__lv1) return __lv1; return f === 'node_modules'; })(f === '_backups')) continue;
      walk(p);
    } else if (/\.(mjs|js)$/.test(f)) {
      if (f.startsWith('acorn.vendor')) continue;
      if (f === "fix-ops.mjs") continue;
      if (f === "no-ops-check.mjs") continue;
      if (NATIVE_MJS_ALLOW.has(path.relative(ROOT, p).replace(/\\/g, '/'))) continue;
      files += 1;
      let ast;
      try {
        ast = acorn.parse(fs.readFileSync(p, 'utf8'), { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
      } catch (e) {
        offenders.push(`${path.relative(ROOT, p)}（解析失败：${e.message}）`);
        continue;
      }
      (function w(n) {
        if (((__lv2) => { if (__lv2) return __lv2; return typeof n.type !== 'string'; })(!n)) return;
        if (n.type === 'LogicalExpression') offenders.push(path.relative(ROOT, p));
        for (const k of Object.keys(n)) {
          if (((__lv3) => { if (__lv3) return __lv3; return k === 'range'; })(k === 'loc')) continue;
          const v = n[k];
          if (Array.isArray(v)) for (const c of v) w(c);
          else if (((__lv4) => { if (!__lv4) return __lv4; return typeof v.type === 'string'; })(v)) w(v);
        }
      })(ast);
    }
  }
})(ROOT);

console.log(`无运算符扫描：${files} 个文件，违例 ${offenders.length} 处`);
for (const o of offenders) console.log(`  ✗ ${o}`);
process.exit(offenders.length ? 1 : 0);

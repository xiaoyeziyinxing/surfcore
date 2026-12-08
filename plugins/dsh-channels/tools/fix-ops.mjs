/**
 * AST 级 codemod：把 && / || / ?? 换成语义等价且不含这些运算符的写法。
 * 每次只替换一个（最外层）LogicalExpression，然后重新 parse —— 偏移永远正确。
 *
 *   a && b  →  ((x) => { if (!x) return x; return b; })(a)
 *   a || b  →  ((x) => { if (x) return x; return b; })(a)
 *   a ?? b  →  ((x) => { if (x !== null) { if (x !== undefined) return x; } return b; })(a)
 *
 * 用法：node fix-ops.mjs <file...>   （就地改写；出错不改该文件）
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const acorn = require('./acorn.vendor.cjs');

const PARSE = { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true };

function findFirstLogical(ast) {
  let found = null;
  (function walk(n) {
    if (!n || found || typeof n.type !== 'string') return;
    if (n.type === 'LogicalExpression') { found = n; return; }
    for (const key of Object.keys(n)) {
      if (key === 'loc' || key === 'range' || key === 'start' || key === 'end') continue;
      const v = n[key];
      if (Array.isArray(v)) { for (const c of v) walk(c); }
      else if (v && typeof v.type === 'string') walk(v);
    }
  })(ast);
  return found;
}

function hasAsyncish(node) {
  let found = false;
  (function walk(n) {
    if (!n || found || typeof n.type !== 'string') return;
    if (n.type === 'AwaitExpression' || n.type === 'YieldExpression') { found = true; return; }
    for (const key of Object.keys(n)) {
      if (key === 'loc' || key === 'range' || key === 'start' || key === 'end') continue;
      const v = n[key];
      if (Array.isArray(v)) { for (const c of v) walk(c); }
      else if (v && typeof v.type === 'string') walk(v);
    }
  })(node);
  return found;
}

function transformFile(file) {
  let src = fs.readFileSync(file, 'utf8');
  let count = 0;
  let guard = 0;
  for (;;) {
    guard += 1;
    if (guard > 5000) throw new Error(`${file}: 替换次数超过上限，放弃`);
    const ast = acorn.parse(src, PARSE);
    const node = findFirstLogical(ast);
    if (!node) break;
    const left = src.slice(node.left.start, node.left.end);
    const right = src.slice(node.right.start, node.right.end);
    const name = `__lv${count + 1}`;
    const arrowHead = hasAsyncish(node.right) ? 'async (' : '(';
    let body;
    if (node.operator === '&&') body = `if (!${name}) return ${name}; return ${right};`;
    else if (node.operator === '||') body = `if (${name}) return ${name}; return ${right};`;
    else body = `if (${name} !== null) { if (${name} !== undefined) return ${name}; } return ${right};`;
    const repl = `(${arrowHead}${name}) => { ${body} })(${left})`;
    src = src.slice(0, node.start) + repl + src.slice(node.end);
    count += 1;
  }
  acorn.parse(src, PARSE);
  if (count) fs.writeFileSync(file, src, 'utf8');
  return count;
}

let total = 0;
for (const f of process.argv.slice(2)) {
  const n = transformFile(path.resolve(f));
  console.log(`${n} 处替换：${f}`);
  total += n;
}
console.log(`合计 ${total} 处`);

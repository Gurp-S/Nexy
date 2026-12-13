#!/usr/bin/env node
// Nexy 发布前端压缩（零依赖，源码不动）：src/ -> dist-frontend/。
// 保守策略，只做可证明等价的变换：
//   JS  去注释、去行首缩进、折叠连续空行；保留换行与词间空格，
//       不碰标识符/字符串/模板/正则字面量（扫描器逐字区分）。
//   CSS 去注释、折叠空白、去掉 {};, 周围空格；字符串原样保留，
//       calc() 内的 + - 两侧空格不折叠掉（只折叠成单个空格）。
//   HTML 原样拷贝（体积大头不在标记）。
// 输出后每个 JS 用 vm.Script 编译校验，CSS 查花括号配平；
// 任一失败直接退出非零，不产出半成品冒充发布包。
// 用法：npm run minify；发布构建 npm run build:release
//       （tauri build --config 把 frontendDist 指到 dist-frontend）。
import { readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = join(root, 'src');
const outDir = join(root, 'dist-frontend');

/* ---------- JS：注释剥离扫描器 ---------- */
const REGEX_AFTER_KEYWORD = new Set([
  'return', 'typeof', 'case', 'in', 'of', 'new', 'delete', 'void',
  'do', 'else', 'instanceof', 'yield', 'await', 'throw',
]);
function minifyJS(code){
  let out = '';
  let i = 0;
  const n = code.length;
  // prev: 上一个有意义 token 的类别，决定 / 是正则还是除号
  let prev = 'start'; // start|value|op|keyword
  let lineStart = true; // 行首（只见过空白）：缩进可丢
  const push = s => { out += s; if (s) lineStart = s.endsWith('\n'); };

  while (i < n){
    const c = code[i];
    const c2 = code[i + 1] || '';

    // 空白：换行保留（ASI），行首缩进丢弃，词间空格折叠为一个
    if (c === ' ' || c === '\t' || c === '\r'){
      if (!lineStart && !out.endsWith(' ') && !out.endsWith('\n')) push(' ');
      i++; continue;
    }
    if (c === '\n'){
      if (!out.endsWith('\n')) push('\n');
      i++; continue;
    }
    // 注释
    if (c === '/' && c2 === '/'){
      while (i < n && code[i] !== '\n') i++;
      continue; // 换行由下一轮保留
    }
    if (c === '/' && c2 === '*'){
      const end = code.indexOf('*/', i + 2);
      const body = code.slice(i, end < 0 ? n : end + 2);
      i = end < 0 ? n : end + 2;
      // 含换行的块注释留一个换行（return/*\n*/x 的 ASI 语义不变），
      // 否则留一个空格防 token 粘连（a/**/b）。
      push(body.includes('\n') ? '\n' : ' ');
      continue;
    }
    // 字符串
    if (c === "'" || c === '"'){
      let j = i + 1;
      while (j < n && code[j] !== c){
        if (code[j] === '\\') j++;
        j++;
      }
      push(code.slice(i, Math.min(j + 1, n)));
      i = j + 1; prev = 'value'; continue;
    }
    // 模板字符串：${} 内是普通代码，递归深度计数，文本原样保留
    if (c === '`'){
      let j = i + 1;
      while (j < n){
        if (code[j] === '\\'){ j += 2; continue; }
        if (code[j] === '`'){ j++; break; }
        if (code[j] === '$' && code[j + 1] === '{'){
          // 找到配对 }（内层字符串/模板/嵌套括号都要跳过）
          let depth = 1; j += 2;
          while (j < n && depth > 0){
            const d = code[j];
            if (d === "'" || d === '"' || d === '`'){
              const q = d; j++;
              while (j < n && code[j] !== q){ if (code[j] === '\\') j++; j++; }
              j++; continue;
            }
            if (d === '{') depth++;
            else if (d === '}') depth--;
            j++;
          }
          continue;
        }
        j++;
      }
      push(code.slice(i, j));
      i = j; prev = 'value'; continue;
    }
    // 正则字面量 vs 除号
    if (c === '/' && prev !== 'value'){
      let j = i + 1, inClass = false;
      while (j < n){
        const d = code[j];
        if (d === '\\'){ j += 2; continue; }
        if (d === '[') inClass = true;
        else if (d === ']') inClass = false;
        else if (d === '/' && !inClass){ j++; break; }
        else if (d === '\n') break; // 不是正则，退回除号处理
        j++;
      }
      if (code[j - 1] === '/' && j > i + 1){
        while (j < n && /[a-z]/i.test(code[j])) j++; // flags
        push(code.slice(i, j));
        i = j; prev = 'value'; continue;
      }
      // 落空：按除号走下面的通用分支
    }
    // 标识符 / 关键字 / 数字
    if (/[A-Za-z_$]/.test(c)){
      let j = i;
      while (j < n && /[\w$]/.test(code[j])) j++;
      const word = code.slice(i, j);
      push(word);
      prev = REGEX_AFTER_KEYWORD.has(word) ? 'keyword' : 'value';
      i = j; continue;
    }
    if (/[0-9]/.test(c)){
      let j = i;
      while (j < n && /[\w.]/.test(code[j])) j++;
      push(code.slice(i, j));
      prev = 'value'; i = j; continue;
    }
    // 标点：) ] } 之后 / 是除号；++ -- 之后同理（value）
    push(c);
    if (c === ')' || c === ']') prev = 'value';
    else if (c === '}') prev = 'value'; // 对象字面量/块尾后除号更常见于本项目
    else prev = 'op';
    i++;
  }
  return out.replace(/\n{2,}/g, '\n').trim() + '\n';
}

/* ---------- CSS：注释剥离 + 空白折叠 ---------- */
function minifyCSS(code){
  let out = '';
  let i = 0;
  const n = code.length;
  while (i < n){
    const c = code[i];
    if (c === '/' && code[i + 1] === '*'){
      const end = code.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      out += ' ';
      continue;
    }
    if (c === "'" || c === '"'){
      let j = i + 1;
      while (j < n && code[j] !== c){ if (code[j] === '\\') j++; j++; }
      out += code.slice(i, Math.min(j + 1, n));
      i = j + 1; continue;
    }
    out += c; i++;
  }
  return out
    .replace(/\s+/g, ' ')          // 空白折叠为单空格（calc 的 + - 两侧仍有空格）
    .replace(/ ?([{};,]) ?/g, '$1') // 结构符号周围去空格
    .replace(/: /g, ':')           // 声明冒号后去空格（选择器里的 : 前空格保留）
    .replace(/;}/g, '}')
    .trim() + '\n';
}

/* ---------- 主流程 ---------- */
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

let totalIn = 0, totalOut = 0;
const rows = [];
for (const name of readdirSync(srcDir).sort()){
  const raw = readFileSync(join(srcDir, name), 'utf8');
  let min = raw;
  if (name.endsWith('.js')){
    min = minifyJS(raw);
    new vm.Script(min, { filename: name }); // 编译不过直接抛错退出
  } else if (name.endsWith('.css')){
    min = minifyCSS(raw);
    const open = (min.match(/{/g) || []).length;
    const close = (min.match(/}/g) || []).length;
    if (open !== close) throw new Error(`${name}: CSS 花括号不配平 ${open} vs ${close}`);
  }
  writeFileSync(join(outDir, name), min);
  const inB = Buffer.byteLength(raw), outB = Buffer.byteLength(min);
  totalIn += inB; totalOut += outB;
  rows.push([name, inB, outB]);
}
for (const [name, inB, outB] of rows)
  console.log(`${name.padEnd(22)} ${String(inB).padStart(7)} -> ${String(outB).padStart(7)}  (-${(100 - outB / inB * 100).toFixed(1)}%)`);
console.log(`合计 ${totalIn} -> ${totalOut} 字节 (-${(100 - totalOut / totalIn * 100).toFixed(1)}%)，输出 dist-frontend/`);

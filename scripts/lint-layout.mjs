#!/usr/bin/env node
// Nexy 布局 / 动画护栏（零依赖，只用 Node 原生）。
//
// 用法：
//   npm run lint
//   node scripts/lint-layout.mjs            # 检查本项目
//   node scripts/lint-layout.mjs --root DIR # 检查另一份副本（注入违规验证时用）
//
// 这不是通用 CSS linter，只守 Nexy 已定稿、且以前真出过事的规则：
// 几何常量跨 CSS/JS/Rust/配置一致、动画只动 transform/opacity、
// 材质只实心、间距只约束布局级、CSS 变量不许未定义、
// 弹窗翻转与展开态添加栏不许回归、anim-off 真的全部关掉、
// 智能打分常量不许悄悄漂移。改设计先改这里的规则并说明理由，
// 不要为了让 lint 变绿把规则写空。
//
// 批次4 清债后锁死（原存量约定已清零，不许回涨）：
// 1. 颜色过渡 40 处已删（hover/选中/状态色改瞬切，终态视觉不变），
//    transition 只许 transform/opacity（+visibility 0s 离散显隐），
//    background/color/box-shadow/布局属性过渡一律报错，无基线棘轮。
// 2. 硬编码颜色 47 处已进 token（--c-*/--sh-*，值逐字不变）：
//    颜色字面量只许出现在自定义属性（token）定义里，组件声明
//    出现 #hex/rgb()/命名色直接报错。
// 3. anim-reduced 未覆盖的 8 个选择器已补（约减半）：硬编码时长
//    必须有选择器精确匹配的 body.anim-reduced 覆盖，否则报错。
// 4. styles.css 巨石已按区块拆 11 文件：link 顺序锁死、单文件
//    <=320 行、旧 styles.css 不许长回来。
// 一处有意保留的存量约定（不是漏查）：
// 组件内微调间距：2A 已确认 padding 3/5/6/9/10px 等微调保留。
//    本脚本只对布局级选择器与 >=16px 的大间距报错，
//    其余非 4 倍数微调只汇总警告计数，不逐条刷屏。
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const args = process.argv.slice(2);
const rootIdx = args.indexOf('--root');
const ROOT = rootIdx >= 0
  ? resolve(args[rootIdx + 1])
  : resolve(dirname(fileURLToPath(import.meta.url)), '..');

const errors = [];
const warnings = [];
let checks = 0;
function ok(cond, msg) { checks++; if (!cond) errors.push(msg); return cond; }
function warn(msg) { warnings.push(msg); }

function read(rel) {
  const p = join(ROOT, rel);
  if (!existsSync(p)) { errors.push(`缺文件：${rel}`); return ''; }
  return readFileSync(p, 'utf8').replace(/\r\n/g, '\n'); // Windows CRLF 检出不许让护栏正则失效
}
const html = read('src/index.html');
// 样式 seam（批次4 拆分）：styles.css 巨石按区块拆 11 文件，index.html
// 以 <link> 按原级联顺序加载。护栏跟随 seam：stylesCss = 按 link 顺序
// 拼接的全部样式（原先查单文件的检查改查拼接结果，防止拆分后检查
// 变空）；cssLoc 把拼接行号映射回具体文件:行，报错能定位。
const styleHrefs = [...html.matchAll(/<link[^>]*rel="stylesheet"[^>]*href="([^"]+)"/g)].map(m => m[1]);
const styleParts = styleHrefs.map(href => read('src/' + href));
const stylesCss = styleParts.join('\n');
const cssLoc = line => {
  let start = 1;
  for (let i = 0; i < styleParts.length; i++) {
    const span = (styleParts[i].match(/\n/g) || []).length + 1; // +1 为拼接分隔换行
    if (line < start + span) return `src/${styleHrefs[i]}:${line - start + 1}`;
    start += span;
  }
  return `src/styles-*.css:${line}`;
};
const smartScoreJs = read('src/smart-score.js');
const storeJs = read('src/store.js');
const bridgeJs = read('src/tauri-bridge.js');
const dataSafetyJs = read('src/data-safety.js');
const captureJs = read('src/capture-parse.js');
// JS seam（巨石拆分）：index.html 内联 JS 按接缝拆到 src/ 普通 script 模块，
// 全局作用域与加载顺序等价（不用 module）。护栏跟随 seam：mainJs = index.html
// （含残留内联）+ 拆出的应用模块（按 script 标签顺序），原先查 html 的 JS 内容
// 检查改查 mainJs，防止拆分后检查变空；appJs 再含全部外部脚本，查泄漏/材质引用。
const scriptSrcs = [...html.matchAll(/<script\s+src="([^"]+)"><\/script>/g)].map(m => m[1]);
const scriptParts = scriptSrcs.map(src => read('src/' + src));
const appJs = html + '\n' + scriptParts.join('\n');
const EXTERNAL_JS = ['tauri-bridge.js', 'store.js', 'smart-score.js', 'data-safety.js', 'capture-parse.js'];
const mainJs = html + '\n' + scriptSrcs
  .map((src, i) => [src, scriptParts[i]])
  .filter(([src]) => !EXTERNAL_JS.includes(src))
  .map(([, code]) => code).join('\n');
const scriptIdx = name => scriptSrcs.indexOf(name);
const libRs = read('src-tauri/src/lib.rs');
let conf = {};
try { conf = JSON.parse(read('src-tauri/tauri.conf.json')); }
catch (e) { errors.push(`tauri.conf.json 不是合法 JSON：${e.message}`); }

const lineOf = (text, idx) => text.slice(0, idx).split('\n').length;

// ---------- CSS 提取与解析 ----------
// 样式 seam 锁死：link 顺序 = 原单文件级联顺序（重排会改同特异性
// 规则的胜负）、旧巨石 styles.css 不许长回来、内联 <style> 不许
// 回涨、单文件 <=320 行防再长成巨石（超了按区块再拆一个文件）。
const EXPECTED_STYLES = ['styles-base.css', 'styles-shell.css', 'styles-composer.css',
  'styles-list.css', 'styles-subtask.css', 'styles-status.css', 'styles-popups.css',
  'styles-archive.css', 'styles-menus.css', 'styles-settings.css', 'styles-detail.css', 'styles-board.css', 'styles-board-views.css', 'styles-board-tags.css',
  'styles-material.css'];
ok(styleHrefs.join(',') === EXPECTED_STYLES.join(','),
  `样式 seam：link 加载顺序应为 ${EXPECTED_STYLES.join(' > ')}，实际 ${styleHrefs.join(' > ') || '（无）'}`);
ok(!existsSync(join(ROOT, 'src/styles.css')),
  '样式 seam：旧巨石 src/styles.css 已拆分删除，不许长回来');
ok(!/<style[\s>]/.test(html),
  '样式 seam：src/index.html 不许再出现内联 <style> 块，样式统一放 src/styles-*.css');
for (let i = 0; i < styleParts.length; i++) {
  const n = styleParts[i].split('\n').length - 1;
  ok(n <= 320, `样式 seam：src/${styleHrefs[i]} 应 <=320 行（实际 ${n} 行），超了按区块再拆`);
}
const rawCss = stylesCss;
const cssLineBase = 1;
// 去注释但保留换行，行号不漂移
const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' '));

function splitTopLevel(s, sep) {
  const out = []; let depth = 0, cur = '';
  for (const ch of s) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === sep && depth === 0) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}
function parseDecls(body) {
  const decls = [];
  for (const part of splitTopLevel(body, ';')) {
    const i = part.indexOf(':');
    if (i < 0) continue;
    decls.push({ prop: part.slice(0, i).trim().toLowerCase(), value: part.slice(i + 1).trim() });
  }
  return decls;
}
// 极简 CSS 规则解析：够守本项目单文件样式，不追求通用完备。
const rules = [];      // {selector, decls, line}
const keyframes = [];  // {name, decls:[...], line}
function parseCss(text, offset) {
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /[\s;]/.test(text[i])) i++;
    if (i >= text.length) break;
    const start = i;
    while (i < text.length && text[i] !== '{' && text[i] !== ';') i++;
    const prelude = text.slice(start, i).trim();
    if (text[i] === ';') { i++; continue; }
    if (i >= text.length) break;
    let depth = 0; const bodyStart = i + 1;
    while (i < text.length) {
      if (text[i] === '{') depth++;
      else if (text[i] === '}') { depth--; if (depth === 0) break; }
      i++;
    }
    const body = text.slice(bodyStart, i);
    i++; // 跳过 }
    const line = cssLineBase + lineOf(css, offset + start) - 1;
    if (/^@(media|supports)/.test(prelude)) {
      parseCss(body, offset + bodyStart);
    } else if (/^@keyframes/.test(prelude)) {
      const name = prelude.replace(/^@keyframes\s+/, '').trim();
      const inner = [];
      parseCssCollect(body, inner);
      keyframes.push({ name, decls: inner, line });
    } else if (prelude) {
      rules.push({ selector: prelude.replace(/\s+/g, ' '), decls: parseDecls(body), line });
    }
  }
}
function parseCssCollect(text, out) {
  // keyframes 内部：from/to/% { decls }
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /[\s;]/.test(text[i])) i++;
    if (i >= text.length) break;
    while (i < text.length && text[i] !== '{') i++;
    if (i >= text.length) break;
    let depth = 0; const bodyStart = i + 1;
    while (i < text.length) {
      if (text[i] === '{') depth++;
      else if (text[i] === '}') { depth--; if (depth === 0) break; }
      i++;
    }
    out.push(...parseDecls(text.slice(bodyStart, i)));
    i++;
  }
}
parseCss(css, 0);
const ruleFor = sel => rules.find(r => r.selector === sel);
const declOf = (rule, prop) => rule?.decls.find(d => d.prop === prop)?.value;
const norm = s => (s || '').replace(/\s+/g, '');

// ---------- 1. 几何不变量：260 / 浮卡232+间隙8=500 / 20 / 4 / 36 ----------
// 详情形态用户 2026-12-12 拍板：独立小浮卡 232、间隙 8、总宽 500，
// 推翻旧 248 等高无缝拼接（508）。桌面定稿：几何状态机三状态
// collapsed 20 / expanded 260 / detail 500，前端只发状态不发宽度。
const rootRule = ruleFor(':root');
for (const [varName, want] of [
  ['--panel-w', '260px'], ['--rail-w', '20px'], ['--rail-bar-w', '4px'],
  ['--h-add', '36px'], ['--h-head', '40px'], ['--pad', '12px'], ['--gutter', '8px'],
]) {
  ok(norm(declOf(rootRule, varName)) === want,
    `几何：:root ${varName} 应为 ${want}，实际 ${declOf(rootRule, varName) ?? '（缺失）'}`);
}
ok(norm(declOf(ruleFor('.detail-side'), 'width')) === '232px',
  `几何：.detail-side width 应为 232px（详情浮卡），实际 ${declOf(ruleFor('.detail-side'), 'width') ?? '（缺失）'}`);
ok(norm(declOf(rootRule, '--detail-w')) === '232px' && norm(declOf(rootRule, '--detail-gap')) === '8px',
  '几何：:root --detail-w/--detail-gap 应为 232px/8px');
ok(norm(declOf(ruleFor('.detail-side'), 'height')) === '340px',
  `几何：.detail-side height 应为 340px（固定高），实际 ${declOf(ruleFor('.detail-side'), 'height') ?? '（缺失）'}`);
ok(norm(declOf(ruleFor('.composer-inner'), 'width')) === '236px'
   && norm(declOf(ruleFor('.composer-inner'), 'height')) === '36px'
   && norm(declOf(ruleFor('.composer-inner'), 'padding')) === '06px'
   && norm(declOf(ruleFor('.composer-plus'), 'width')) === '24px' /* padding6+24/2=18 圆心 */
   && norm(declOf(ruleFor('.cs-cap'), 'width')) === '36px'
   && norm(declOf(ruleFor('.cs-body'), 'width')) === '200px'
   && norm(declOf(ruleFor('.cs-face-cap'), 'width')) === '33px'
   && !mainJs.includes('composer-orb') && !mainJs.includes('composer-bg') && !mainJs.includes('composer-core')
   && !css.includes('.composer-orb') && !css.includes('.composer-bg') && !css.includes('.composer-core')
   && !declOf(ruleFor('.composer-inner'), 'clip-path'),
  '几何：添加栏 FLIP 三件套 36真圆->236胶囊（圆帽36+中段200）、plus 中心 6+12=18 与圆心重合，无 clip-path');
ok(/const PANEL_W = 260, DETAIL_W = 232, DETAIL_GAP = 8/.test(mainJs),
  '几何：JS 应有 const PANEL_W = 260, DETAIL_W = 232, DETAIL_GAP = 8');
ok(!/resize_panel/.test(mainJs) && /setState\('detail'/.test(mainJs) && /setState\('expanded'/.test(mainJs),
  '几何：JS 只发状态 setState(detail/expanded)，不许再发尺寸 resize_panel');
ok(/panelW:\s*260/.test(mainJs) && /m\.panelW = 260/.test(mainJs),
  '几何：settings 默认 panelW 与旧存值迁移都应锁 260');
ok(!/data-range="panelW"/.test(mainJs),
  '几何：面板宽固定 260，不许再出现 panelW 滑杆（data-range="panelW"）');
if (/key === 'panelW'/.test(mainJs) && !/data-range="panelW"/.test(mainJs)) {
  warn('几何：JS 里还有 panelW 的 range 处理分支但已无滑杆，属死代码，建议清理（不阻塞）');
}
for (const [name, want] of [['RAIL_W', 20], ['PANEL_W', 260], ['PANEL_H', 400], ['DETAIL_W', 232], ['DETAIL_GAP', 8]]) {
  const m = libRs.match(new RegExp(`const ${name}: u32 = (\\d+)`));
  ok(m && +m[1] === want, `几何：Rust ${name} 应为 ${want}，实际 ${m ? m[1] : '（缺失）'}`);
}
ok(/const DETAIL_TOTAL_W: u32 = DETAIL_W \+ DETAIL_GAP \+ PANEL_W/.test(libRs)
   && !/MAX_W|508/.test(libRs),
  '几何：Rust DETAIL_TOTAL_W 应为 232+8+260=500，不许残留 MAX_W/508');
ok(/fn set_window_state/.test(libRs) && /Self::Collapsed => RAIL_W/.test(libRs)
   && /Self::Detail => DETAIL_TOTAL_W/.test(libRs) && libRs.includes('SetWindowRgn') && libRs.includes('let w = DETAIL_TOTAL_W'),
  '几何：Rust 状态表 collapsed=20/expanded=260/detail=500，set_window_state 唯一入口');
ok(/const BOARD_W: u32 = 1120/.test(libRs) && /const BOARD_H: u32 = 720/.test(libRs)
   && libRs.includes('"board" => Ok(Self::Board)') && libRs.includes('fn apply_board_state')
   && mainJs.includes("setState('board'"),
  '几何：看板大窗 board 状态 1120×720 工作区钳制，前端只发状态');
ok((html.match(/data-board-attr=/g) || []).length === 3
   && html.includes('class="cand-pop board-cand"') && html.includes('class="split-btn board-split"')
   && !html.includes('id="boardSearch"'),
  '看板：搜索+添加合一框，右侧只状态/到期/优先级 3 chip，候选/拆分钮复用主界面类');
ok(css.includes('.board-composer.focused input') && css.includes('padding-right: 308px')
   && !css.includes('input:placeholder-shown{ padding-right:0'),
  '看板：搜索栏聚焦/有字时输入区预留 chip 位，placeholder 不与属性 chip 重叠');
ok(mainJs.includes("if (d.colKey !== 'done' && !t.done) renderBoard(false);")
   && css.includes('inset 0 0 20px -8px var(--c-board-ongoing-glow)'),
  '看板：拖卡待办↔进行落位后重渲染不闪回；整列泛光外晕+内晕保留（略弱于原版）');
ok(mainJs.includes('boardCandList = candMatches(boardAddEl.value)')
   && mainJs.includes('candMeta(t)') && mainJs.includes("menu.className = 'gmenu'"),
  '看板：候选匹配/元信息/选组菜单复用主界面 candMatches/candMeta/.gmenu，不另写一套');
ok(norm(declOf(ruleFor('.dock.detail-open'), 'background')) === 'transparent',
  '几何：详情 8px 间隙应填面板同色 var(--c-surface-solid)，不透桌面');
ok(232 + 8 + 260 === 500, '几何：浮卡 232 + 间隙 8 + 面板 260 应等于 500');
const win = conf?.app?.windows?.[0] || {};
ok(win.width === 500 && win.height === 400,
  `几何：tauri.conf.json 常驻窗应为 500×400，实际 ${win.width}×${win.height}`);

// ---------- 2. 材质：A+C（2026-12-14 用户定，默认 A 原生亚克力，失败回落 C 预烘焙） ----------
ok(/<html[^>]*data-material="glass"/.test(html),
  '材质：<html> 应带 data-material="glass"（默认玻璃材质）');
ok(!existsSync(join(ROOT, 'src/liquid-glass.js')),
  '材质：旧 src/liquid-glass.js 不许长回来（现方案为 Rust 亚克力 + 预烘焙 CSS）');
ok(/data-seg="material"/.test(html) && /data-val="glass"/.test(html) && /data-val="solid"/.test(html),
  '材质：设置页应有材质切换 UI（glass / solid）');
ok(/\['solid','liquid'\]\.includes\(saved\.material\)/.test(mainJs)
   && /dataset\.material = mode === 'solid' \? 'solid' : 'glass'/.test(mainJs)
   && /function applyMaterial\(\)/.test(mainJs) && /setMaterial\(mode,/.test(mainJs)
   && /material:'glass', glassShot:'off'/.test(mainJs),
  '材质：mergeSettings 旧值回落 glass（liquid 试验默认关），applyMaterial 按生效材质挂类');
ok(/fn set_material\(window: WebviewWindow, mode: String, dark: bool, shot: Option<bool>\)/.test(libRs)
   && libRs.includes("apply_acrylic") && libRs.includes('SM_REMOTESESSION') && libRs.includes('set_material,'),
  '材质：Rust 应有 set_material 命令（原生亚克力 + 远程会话回落 baked）并注册');
ok(existsSync(join(ROOT, 'src/styles-material.css')) && styleHrefs.includes('styles-material.css'),
  '材质：玻璃材质样式应在独立 src/styles-material.css 并引入 index.html');
for (const sel of ['.panel', '.detail-side']) {
  const r = ruleFor(sel);
  ok(norm(declOf(r, 'backdrop-filter')) === 'none',
    `材质：${sel} 基础 backdrop-filter 应为 none，实际 ${declOf(r, 'backdrop-filter') ?? '（缺失）'}`);
  ok(norm(declOf(r, 'background')) === 'var(--c-surface-solid)',
    `材质：${sel} 基础 background 应为 var(--c-surface-solid)，实际 ${declOf(r, 'background') ?? '（缺失）'}`);
}
ok(win.transparent === true, '材质：tauri.conf.json transparent 应为 true（间隙/收起透桌面）');
ok(!/windowEffects/i.test(JSON.stringify(conf)) && !/acrylic/i.test(JSON.stringify(conf)),
  '材质：tauri.conf.json 不许有 windowEffects / Acrylic');
// blur 全禁（含 toast）：只剩实心材质。toast 曾用 backdrop blur，
// 提醒出现时合成器采样背后整页，整表文字闪（2026-12-12 实证），
// 改独立实心层后不许长回来。
for (const r of rules) {
  for (const d of r.decls) {
    if ((d.prop === 'backdrop-filter' || d.prop === '-webkit-backdrop-filter')
        && /blur\(/.test(d.value)) {
      ok(false,
        `材质：${cssLoc(r.line)} ${r.selector} 的 backdrop-filter blur 违规，`
        + '只实心材质不许 blur（toast 也不例外）');
    }
  }
}

// ---------- 3. 动画：只动 transform/opacity（批次4 颜色过渡清零锁死） ----------
let colorTransitions = 0;
let widthTransitions = [];
for (const r of rules) {
  for (const d of r.decls) {
    if (d.prop === 'transition') {
      ok(!/\ball\b/.test(d.value),
        `动画：${cssLoc(r.line)} ${r.selector} 不许 transition: all`);
      for (const part of splitTopLevel(d.value, ',')) {
        const prop = part.trim().split(/\s+/)[0]?.toLowerCase();
        if (!prop || prop === 'none') continue; // transition:none 是关动画，不是动画属性
        if (prop === 'transform' || prop === 'opacity') continue;
        // visibility 0s 是离散显隐（关闭态不绘制阴影/不占层），不是动画属性
        if (prop === 'visibility' && /\b0s\b/.test(part)) continue;
        if (prop === 'width' || prop === 'border-radius') {
          widthTransitions.push({ selector: r.selector, prop, line: r.line });
          ok(false,
            `动画：${cssLoc(r.line)} ${r.selector} 的 ${prop} 过渡违规——`
            + '全项目零 width/border-radius 过渡（添加栏已 FLIP 化）');
          continue;
        }
        if (prop === 'height') {
          ok(false, `动画：${cssLoc(r.line)} ${r.selector} 的 height 过渡违规`);
          continue;
        }
        if (prop === 'background' || prop === 'background-color' || prop === 'color'
            || prop === 'border-color' || prop === 'box-shadow') {
          colorTransitions++;
          ok(false,
            `动画：${cssLoc(r.line)} ${r.selector} 的 ${prop} 过渡违规——`
            + '批次4 颜色过渡已清零，只许 transform/opacity，颜色改瞬切或用 opacity 叠层');
          continue;
        }
        ok(false,
          `动画：${cssLoc(r.line)} ${r.selector} transition 里出现 ${prop}，`
          + '只许 transform/opacity');
      }
    }
    if (d.prop === 'transition-property') {
      for (const prop of splitTopLevel(d.value, ',').map(s => s.trim().toLowerCase())) {
        ok(['transform', 'opacity'].includes(prop),
          `动画：${cssLoc(r.line)} ${r.selector} transition-property 出现 ${prop}`);
      }
    }
    if (d.prop === 'animation' || d.prop === 'animation-name') {
      ok(!/infinite/.test(d.value),
        `动画：${cssLoc(r.line)} ${r.selector} 不许无限动画`);
    }
  }
}
ok(widthTransitions.length === 0,
  `动画：width/border-radius 过渡全项目应为 0 处，实际 ${widthTransitions.length} 处`);
ok(colorTransitions === 0,
  `动画：颜色过渡全项目应为 0 处（批次4 清零），实际 ${colorTransitions} 处`);
for (const kf of keyframes) {
  for (const d of kf.decls) {
    ok(['transform', 'opacity'].includes(d.prop),
      `动画：@keyframes ${kf.name} 里出现 ${d.prop}，只许 transform/opacity`);
  }
}
// 硬编码颜色锁死（批次4 清零 47 处）：颜色字面量只许出现在自定义
// 属性定义里（:root/主题 token、局部 --c-ring 等）；组件声明里出现
// #hex / rgb() / hsl() / 命名色一律报错，改引用 var(--c-*)/var(--sh-*)。
// var(...) 引用先剥掉再查（--c-black 的名字里有 black 不是字面量）；
// color-mix 里引用 token 派生色合法，字面量混进去仍会被查出；
// transparent/currentColor 不是选色，豁免。
const COLOR_LITERAL = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(|\b(?:white|black|red|green|blue|gray|grey|orange|purple|pink|yellow|brown)\b/;
let hardColors = 0;
for (const r of [...rules, ...keyframes.map(kf => ({ selector: '@keyframes ' + kf.name, decls: kf.decls, line: kf.line }))]) {
  for (const d of r.decls) {
    if (d.prop.startsWith('--')) continue; // token 定义处允许字面量
    const stripped = d.value.replace(/var\([^)]*\)/g, '');
    const m = stripped.match(COLOR_LITERAL);
    if (m) {
      hardColors++;
      ok(false,
        `颜色 token：${cssLoc(r.line)} ${r.selector} 的 ${d.prop}: ${d.value} 含硬编码颜色「${m[0]}」——`
        + '批次4 已清零，颜色只许进 token 定义，组件引用 var(--c-*)/var(--sh-*)');
    }
  }
}
ok(hardColors === 0, `颜色 token：硬编码颜色应为 0 处（批次4 清零），实际 ${hardColors} 处`);
// 弹簧/过冲只许三处：
// ① 面板容器 --ease-jelly，只许 .dock.open .panel 用；
// ② 详情浮卡气泡 --ease-bubble，只许 .detail-side.open 展开用；
// ③ 添加栏液滴 --ease-morph 先快后慢无过冲，只许背景层与 plus 用。
for (const r of rules) {
  for (const d of r.decls) {
    for (const m of d.value.matchAll(/cubic-bezier\(([^)]*)\)/g)) {
      const nums = m[1].split(',').map(Number);
      const overshoot = nums[1] > 1 || nums[3] > 1;
      if (overshoot) {
        ok(d.prop === '--ease-jelly' || d.prop === '--ease-bubble' || d.prop === '--ease-morph',
          `动画：${cssLoc(r.line)} ${r.selector} 的 ${d.prop} 含过冲曲线，过冲只许 --ease-jelly（面板）/--ease-bubble（详情浮卡）/--ease-morph（添加栏胶囊）`);
      }
    }
    if (/var\(--ease-jelly\)/.test(d.value)) {
      ok(r.selector === '.dock.open .panel',
        `动画：${cssLoc(r.line)} ${r.selector} 用了弹簧 --ease-jelly，弹簧只给面板容器 .dock.open .panel`);
    }
    if (/var\(--ease-morph\)/.test(d.value)) {
      ok(['.cs-body','.cs-cap','.cs-face-body','.cs-face-cap','.composer-plus svg'].includes(r.selector),
        `动画：${cssLoc(r.line)} ${r.selector} 用了液滴曲线 --ease-morph，只许背景层、plus 与内容跟随`);
    }
    if (/var\(--ease-bubble\)/.test(d.value)) {
      ok(['.detail-side.open','.view-menu','.st-pop','.slide-ind'].includes(r.selector),
        `动画：${cssLoc(r.line)} ${r.selector} 用了气泡曲线 --ease-bubble，过冲只许详情浮卡展开 .detail-side.open`);
    }
  }
}

// ---------- 4. 间距：只约束布局级 ----------
for (const varName of ['--pad', '--gutter', '--pad-panel']) {
  const v = parseFloat(declOf(rootRule, varName));
  ok(Number.isFinite(v) && v % 4 === 0, `间距：token ${varName} 应为 4px 倍数，实际 ${declOf(rootRule, varName)}`);
}
const SPACING_PROPS = /^(padding|margin)(-(top|right|bottom|left))?$|^(gap|row-gap|column-gap|top|right|bottom|left|inset)$/;
const STRUCTURAL_SELECTORS = new Set([
  '.panel', '.head', '.composer', '.list', '.detail-side', '.d-body', '.dock', '.rail',
]);
let microSpacing = 0;
for (const r of rules) {
  for (const d of r.decls) {
    if (!SPACING_PROPS.test(d.prop)) continue;
    if (/var\(|calc\(|%/.test(d.value)) continue;
    for (const m of d.value.matchAll(/(-?\d+(?:\.\d+)?)px/g)) {
      const v = Math.abs(parseFloat(m[1]));
      if (v === 0 || v <= 2 || v % 4 === 0) continue; // 发丝线/微调豁免
      if (STRUCTURAL_SELECTORS.has(r.selector.trim())) {
        ok(false, `间距：${cssLoc(r.line)} 布局选择器 ${r.selector} 的 ${d.prop}: ${d.value} 不是 4px 倍数`);
      } else if (v >= 16 && !(['.cs-body','.cs-face-body'].includes(r.selector.trim()) && d.prop === 'left' && v === 18)) {
        // 豁免：添加栏 FLIP 中段 left:18 = 圆帽半径几何量，非布局间距
        ok(false, `间距：${cssLoc(r.line)} ${r.selector} 的 ${d.prop}: ${d.value} 是 >=16px 大间距但不是 4px 倍数（布局级应按 4/8/12/16/24）`);
      } else {
        microSpacing++;
      }
    }
  }
}
if (microSpacing) {
  warn(`间距：组件内微调非 4 倍数共 ${microSpacing} 处（3/5/6/9/10/13px 等，2A 已确认保留，只汇总不报错）`);
}

// ---------- 5. CSS 变量不许未定义 ----------
const definedVars = new Set();
for (const r of rules) for (const d of r.decls) if (d.prop.startsWith('--')) definedVars.add(d.prop);
for (const m of mainJs.matchAll(/setProperty\(\s*['"](--[\w-]+)/g)) definedVars.add(m[1]);
const usedVars = new Map();
for (const m of (mainJs + '\n' + rawCss).matchAll(/var\(\s*(--[\w-]+)(\s*,)?/g)) {
  if (!usedVars.has(m[1])) usedVars.set(m[1], { fallback: false, count: 0 });
  const u = usedVars.get(m[1]); u.count++; if (m[2]) u.fallback = true;
}
for (const [name, u] of usedVars) {
  if (definedVars.has(name)) continue;
  if (u.fallback) warn(`变量：${name} 未定义但有 fallback（${u.count} 处），建议补定义或删引用`);
  else ok(false, `变量：var(${name}) 未定义且无 fallback（${u.count} 处引用），会静默失效`);
}

// ---------- 6. 微文字对比度 ----------
const dayRule = rules.find(r => r.selector === 'html[data-theme="day"]');
const nightRule = rules.find(r => r.selector === 'html[data-theme="night"]');
ok(norm(declOf(dayRule, '--c-ink-3')) === 'rgba(0,0,0,.56)',
  `微文字：日间 --c-ink-3 应为 rgba(0,0,0,.56)（AA 对比度），实际 ${declOf(dayRule, '--c-ink-3') ?? '（缺失）'}`);
ok(norm(declOf(nightRule, '--c-ink-3')) === 'rgba(255,255,255,.58)',
  `微文字：夜间 --c-ink-3 应为 rgba(255,255,255,.58)（AA 对比度），实际 ${declOf(nightRule, '--c-ink-3') ?? '（缺失）'}`);

// ---------- 7. 弹窗面板层定位（根治裁剪）+ 展开态添加栏 ----------
ok(mainJs.includes('function placePopInPanel(pop, anchorEl)')
   && mainJs.includes("panel.appendChild(pop)")
   && mainJs.includes('pr.height - popH - margin')
   && !mainJs.includes('popFlipClass'),
  '弹窗：状态/删除应挂 #panel 层并钳制在面板内，不再行内翻转');
ok((mainJs.match(/placePopInPanel\(/g) || []).length >= 3,
  '弹窗：placePopInPanel 应被状态与删除两处调用');
ok(!/\.animating[^{]*\{[^}]*box-shadow:\s*none/.test(css)
   && !/\.composer\.(pressing|opening|closing) \.composer-shape\{[^}]*filter:\s*none/.test(css),
  '动画期不摘阴影：禁止 animating/composer 动画类 box-shadow:none/filter:none 切换');
ok(!css.includes('.flip-cover{') && css.includes('.sg-bot') && css.includes('.sg-mid')
   && !mainJs.includes("pseudoElement: '::before'"),
  '子任务FLIP：灰块三件套圆角恒定，禁止整层 scaleY 压圆角/矩形 flip-cover');
ok(norm(declOf(ruleFor('.cs-body'), 'background')) === 'var(--c-add-bg)'
   && norm(declOf(ruleFor('.cs-cap'), 'background')) === 'var(--c-add-bg)'
   && norm(declOf(ruleFor('.cs-face-body'), 'background')) === 'var(--c-surface-solid)'
   && norm(declOf(ruleFor('.cs-face-cap'), 'background')) === 'var(--c-surface-solid)'
   && norm(declOf(ruleFor('.cs-cap'), 'border-radius')) === '50%'
   && norm(declOf(ruleFor('.composer-shape'), 'filter')) === 'var(--sh-composer)'
   && norm(declOf(ruleFor('.composer-plus .plus-light'), 'color')) === 'var(--c-add-plus)'
   && norm(declOf(ruleFor('.composer-plus .plus-dark'), 'color')) === 'var(--c-ink-1)'
   && !declOf(ruleFor('.composer-plus'), 'mix-blend-mode')
   && norm(declOf(ruleFor('.split-btn'), 'background')) === 'var(--c-add-bg)'
   && norm(declOf(ruleFor('.split-btn'), 'color')) === 'var(--c-add-plus)'
   && css.includes('--c-add-bg: #2b2b2e;') && css.includes('--c-add-bg: #f4f4f6;')
   && css.includes('--c-add-plus: #17171a;')
   && css.includes('body.has-bg{ --c-chip-bg:') && css.includes('--c-add-bg: rgba(43,43,46,.88);')
   && css.includes('--c-add-bg: rgba(244,244,246,.88);'),
  '添加栏 FLIP：墨色三件套（日间深炭灰/夜间白圆黑加号/背景微透）+面内缩1.5px、drop-shadow 泛光、plus 双层交叉、无 blend，拆分按钮同体系');
ok(css.includes('--ease-morph: cubic-bezier(.34,1.3,.64,1)')
   && css.includes('transition: transform var(--d-long) var(--ease-morph);')
   && css.includes('.composer.open .cs-body,.composer.open .cs-face-body{ transform:scaleX(1); }')
   && css.includes('.composer.open .cs-cap-r,.composer.open .cs-face-cap-r{ transform:translateX(200px); }')
   && !/\.composer-inner\{[^}]*transition:[^}]*width/.test(css)
   && css.includes('.composer.pressing .composer-inner{ transform:scale(.94,.88); }')
   && !css.includes('@keyframes dropOpen') && !css.includes('@keyframes orbOpen')
   && !css.includes('border-radius:118px') && !css.includes('g2-composer') && !mainJs.includes('g2-composer'),
  '添加栏：点击小幅竖压、三件套 transform/opacity 同步360ms弹性ease-out、无直角中间态');
ok(norm(declOf(ruleFor('.cand-pop'), 'background')) === 'var(--c-surface-solid)'
   && css.includes('.composer.open.active:not(.closing) .split-btn{')
   && !css.includes('.composer.active .split-btn{'),
  '候选框主题实心token日夜自适应；添加按钮仅open+active显、关栏/closing必藏防残留');
ok(!scriptParts.some(js => js.includes('</' + 'script')),
  '预览泄漏：src/*.js 不许含闭合 script 标签（内联打包会截断脚本、裸代码泄漏到背景）');
ok(!/animateComposerMorph|composerMorph|animateDrop|dropPath/.test(mainJs)
   && mainJs.includes("composerEl.classList.add('pressing')")
   && mainJs.includes('composerPressTimer = setTimeout(apply, 120)')
   && mainJs.includes('}, 380);'),
  '添加栏：setComposerOpen 先 pressing 竖压120ms再切 open，聚焦延迟380ms');
ok(css.includes('.composer.opening.open input{ transition: opacity var(--d-1) var(--ease-out) 180ms, transform var(--d-pop) var(--ease-out) 180ms; }')
   && css.includes('.composer.opening.open.active .split-btn{')
   && css.includes('.composer.opening.open .composer-target{ transition: opacity var(--d-1) var(--ease-out) 180ms; }')
   && css.includes('transition: opacity var(--d-hl) var(--ease-out);')
   && mainJs.includes("composerEl.classList.add('opening')")
   && mainJs.includes("setTimeout(() => composerEl.classList.remove('opening'), 380)"),
  '添加栏内容编排：展开前180ms内容不可见、末段淡入（input/拆分/目标标签），收起90ms先淡出');
ok(/\.composer-plus svg\{[^}]*transition: transform var\(--d-long\) var\(--ease-morph\)/.test(css)
   && /\.composer:not\(\.open\) input\{ opacity:0; pointer-events:none; transform:translateX\(-10px\); \}/.test(css),
  '添加栏：+ 转 × 360ms 弹性同曲线，收起内容不可见（plus 中心恒 18）');

// ---------- 8. anim-off / anim-reduced 覆盖 ----------
const animOffVars = ruleFor('body.anim-off');
for (const v of ['--d-1', '--d-2', '--d-3', '--d-5', '--d-collapse']) {
  ok(norm(declOf(animOffVars, v)) === '1ms',
    `anim-off：body.anim-off 应把 ${v} 压到 1ms，实际 ${declOf(animOffVars, v) ?? '（缺失）'}`);
}
// 硬编码时长靠全称覆盖规则兜底：没有它，FAB 300ms / head 320ms 等关不掉。
const blanket = rules.find(r =>
  /body\.anim-off\s+\*/.test(r.selector)
  && norm(declOf(r, 'transition-duration')) === '1ms!important'
  && norm(declOf(r, 'animation-duration')) === '1ms!important');
ok(!!blanket,
  'anim-off：应有 body.anim-off * 全称覆盖（transition/animation-duration: 1ms !important），'
  + '否则硬编码时长（液滴 420ms、head/composer 220/320ms 等）关不掉');
const animReducedVars = ruleFor('body.anim-reduced');
for (const v of ['--d-2', '--d-3', '--d-5', '--d-collapse']) {
  ok(!!declOf(animReducedVars, v), `anim-reduced：body.anim-reduced 应覆盖 ${v}`);
}
for (const selPart of ['.confirm-pop', '.cal-pop', '.view-menu', '.cand-pop',
                       '.detail-side', '.task.flash']) {
  ok(rules.some(r => r.selector.includes('body.anim-reduced') && r.selector.includes(selPart)),
    `anim-reduced：应有覆盖 ${selPart} 的减弱规则`);
}
// 减弱档没有全称规则（没法把任意硬编码时长自动减半），批次4 把
// 漏覆盖的 8 个选择器补齐后锁死：凡 transition/animation 写死
// >=10ms 的规则，每个选择器都必须有选择器精确匹配的
// body.anim-reduced 覆盖（剥掉前缀后逐字相等，不许子串冒充——
// 旧版子串启发式曾把 .head/.composer 误判为已覆盖），否则报错。
// 时长走 var(--d-*) 的由 body.anim-reduced 变量覆盖，不在此列。
const reducedCovered = new Set();
for (const r of rules) {
  if (!r.selector.includes('body.anim-reduced')) continue;
  for (const sel of splitTopLevel(r.selector, ',')) {
    reducedCovered.add(sel.trim().replace(/^body\.anim-reduced\s+/, ''));
  }
}
let uncoveredReduced = 0;
for (const r of rules) {
  if (r.selector.includes('anim-')) continue;
  for (const d of r.decls) {
    if ((d.prop === 'transition' || d.prop === 'animation')
        && /\b\d{2,}ms\b/.test(d.value)) {
      for (const sel of splitTopLevel(r.selector, ',')) {
        const base = sel.trim();
        if (!reducedCovered.has(base)) {
          uncoveredReduced++;
          ok(false,
            `anim-reduced：${cssLoc(r.line)} ${base} 的硬编码时长「${d.value}」`
            + '没有精确匹配的 body.anim-reduced 覆盖，减弱档下会按原时长跑——补一条约减半的覆盖');
        }
      }
    }
  }
}
// 规范6：同义时长一份 token——transition/animation 的时长不许写字面量
// （延迟是编排偏移，出现在曲线之后，允许）；JS 曲线只许 EASE_OUT/EASE_IN。
let literalDur = 0;
for (const r of rules) {
  if (r.selector.includes('anim-')) continue;
  for (const d of r.decls) {
    if (d.prop !== 'transition' && d.prop !== 'animation') continue;
    for (const seg of splitTopLevel(d.value, ',')) {
      const beforeEase = seg.split(/var\(--ease-|cubic-bezier/)[0];
      if (/\b\d+ms\b/.test(beforeEase)) {
        literalDur++;
        ok(false, `规范6：${cssLoc(r.line)} ${r.selector} 时长写死「${seg.trim()}」——改用 var(--d-*) token`);
      }
    }
  }
}
ok(literalDur === 0, `规范6：transition/animation 字面量时长应为 0 处，实际 ${literalDur} 处`);
ok((mainJs.match(/cubic-bezier/g) || []).length === 2,
  '规范6：JS cubic-bezier 字面量只许 EASE_OUT/EASE_IN 定义处两处，其余引用常量');
ok(uncoveredReduced === 0,
  `anim-reduced：硬编码时长未覆盖应为 0 个选择器（批次4 补齐 8 个），实际 ${uncoveredReduced} 个`);

// ---------- 9. 智能打分常量不许漂移 ----------
// 打分 seam：逻辑已抽到 src/smart-score.js（improve-codebase-architecture
// 第二步拆分），index.html 在主脚本之前以相对路径引入，与 store.js 等
// 外部脚本同一机制。护栏必须跟随 seam：引入丢了、顺序错了、或常量/
// 函数在 index.html 里再定义一份，都报错，防止拆分后检查变空或双 owner。
const smartScriptIdx = html.indexOf('<script src="smart-score.js"></script>');
ok(smartScriptIdx >= 0,
  '打分 seam：src/index.html 应以 <script src="smart-score.js"></script> 引入打分模块');
ok(smartScriptIdx >= 0 && (scriptIdx('app-state.js') < 0 || scriptIdx('smart-score.js') < scriptIdx('app-state.js'))
   && mainJs.includes('let tasks = seed()') && mainJs.includes('const SET_DEFAULTS'),
  '打分 seam：smart-score.js 必须在 app-state.js（tasks 初始化）之前引入');
ok(!/const SMART_SCORE_DEFAULTS\s*=/.test(mainJs)
   && !/function (scoreTask|smartTasks|mergeSmartScore)\s*\(/.test(mainJs),
  '打分 seam：SMART_SCORE_DEFAULTS/scoreTask/smartTasks/mergeSmartScore 不许在应用模块里再定义一份，统一放 src/smart-score.js');
const scoreBlock = smartScoreJs.match(/const SMART_SCORE_DEFAULTS = \{([\s\S]*?)\n\};/)?.[1] || '';
ok(!!scoreBlock, '打分：src/smart-score.js 应有 SMART_SCORE_DEFAULTS 常量块');
for (const [label, re] of [
  ['threshold 20', /threshold:\s*20\b/],
  ['maxShown 10', /maxShown:\s*10\b/],
  ['priority high 40 / medium 15', /priority:\s*\{\s*high:\s*40,\s*medium:\s*15/],
  ['due overdueBase 35 / cap 60 / today 30 / tomorrow 20',
    /overdueBase:\s*35.*overdueCap:\s*60,\s*today:\s*30,\s*tomorrow:\s*20/],
  ['status ongoing 20', /status:\s*\{\s*ongoing:\s*20/],
  ['createdToday 20', /createdToday:\s*20\b/],
  ['agentAwaitingReview 25', /agentAwaitingReview:\s*25\b/],
  ['urgentSubtask 20', /urgentSubtask:\s*20\b/],
  ['中午窗口 cap 10', /start:\s*'11:30',\s*end:\s*'12:00',\s*cap:\s*10,\s*floor:\s*6/],
  ['下午窗口 cap 15', /start:\s*'17:00',\s*end:\s*'18:00',\s*cap:\s*15,\s*floor:\s*11/],
  ['晚间窗口 20:00–21:00 cap 20（用户已确认）',
    /start:\s*'20:00',\s*end:\s*'21:00',\s*cap:\s*20,\s*floor:\s*16/],
]) {
  ok(re.test(scoreBlock), `打分：SMART_SCORE_DEFAULTS 应保持 ${label}`);
}

// ---------- 9b. 数据安全 seam 与版本一致性（0.5.6） ----------
const dataScriptIdx = html.indexOf('<script src="data-safety.js"></script>');
ok(dataScriptIdx >= 0 && (scriptIdx('app-state.js') < 0 || scriptIdx('data-safety.js') < scriptIdx('app-state.js')),
  '数据安全 seam：index.html 应在 app-state.js 之前引入 data-safety.js');
ok(dataSafetyJs.includes("NEXY_SYNC_FILE = 'nexy-sync.json'"),
  '数据安全：同步固定文件名应为 nexy-sync.json');
ok(libRs.includes('fn write_backup') && libRs.includes('fn write_text_file')
   && libRs.includes('fn read_text_file'),
  '数据安全：Rust 应有 write_backup/write_text_file/read_text_file 命令');
const pkgVersion = (() => { try { return JSON.parse(read('package.json')).version; } catch (_) { return ''; } })();
ok(!!pkgVersion && conf.version === pkgVersion
   && mainJs.includes("version:'" + pkgVersion + "'"),
  '版本一致性：package.json / tauri.conf.json / BUILD 标记版本应一致');

// ---------- 9c. 捕获/提醒 seam（0.5.7） ----------
const captureScriptIdx = html.indexOf('<script src="capture-parse.js"></script>');
ok(captureScriptIdx >= 0 && (scriptIdx('app-state.js') < 0 || scriptIdx('capture-parse.js') < scriptIdx('app-state.js')),
  '捕获 seam：index.html 应在 app-state.js 之前引入 capture-parse.js');
ok(captureJs.includes('function parseCapture') && captureJs.includes('function reminderDecision'),
  '捕获 seam：capture-parse.js 应有 parseCapture/reminderDecision 纯逻辑');
ok(libRs.includes('tauri_plugin_global_shortcut') && libRs.includes('tauri_plugin_notification')
   && libRs.includes('fn show_panel'),
  '捕获/提醒：Rust 应注册 global-shortcut/notification 插件并有 show_panel 命令');
ok(mainJs.includes("global:'Ctrl+Alt+N'"),
  '捕获：全局快捷键默认应为 Ctrl+Alt+N');
ok(!mainJs.includes('datetime-local') && !mainJs.includes('data-d-group'),
  '详情元信息：无自定义提醒输入框、组纯显示无交互');
ok(captureJs.includes('REMIND_PRESETS') && captureJs.includes("'1mo'"),
  '详情元信息：提醒提前量预设表完整（无→1月）');
ok(/\.d-meta\{[^}]*flex-wrap:nowrap/.test(stylesCss),
  '详情元信息：nowrap 一行显示完');

// ---------- 9d. 性能五件（2026-12-12 第二轮） ----------
ok(libRs.includes('#[cfg(not(debug_assertions))]') && libRs.includes('macro_rules! log_line')
   && !/\blog_line\(/.test(libRs),
  '性能：release 构建 log_line! 应为空操作宏（逐帧零文件 I/O），debug 才写 dock.log');
ok(mainJs.includes('const CAND_CAP = 50') && mainJs.includes('function parentPickerList()')
   && mainJs.includes('function candHay('),
  '性能：候选/父选择器 DOM 封顶 50 + 有序列表/haystack 缓存');
ok(mainJs.includes('syncNow(true, true).catch') && !mainJs.includes('await syncNow(true, true)'),
  '性能：启动先渲染后异步同步，首帧不被同步文件读阻塞');
ok(mainJs.includes('function queueSaveSettings()') && mainJs.includes('currentSnapshotText(true)'),
  '性能：备份/同步共用紧凑快照一次序列化，设置落盘防抖合并');
ok(!/content-visibility\s*:/.test(stylesCss),
  '绘制：任务行禁 content-visibility（2026-12-13 真机智能4只画1行上方空白，cv 跳过绘制）');
ok(!mainJs.includes('setInterval(checkReminders') && mainJs.includes('function scheduleReminders()'),
  '性能：提醒按最近 remindAt 单次定时，不再 30 秒轮询全扫');

// ---------- 9e. 展开动画 + 拖动浮起（2026-12-12） ----------
ok(mainJs.includes('function animateSubBox(') && mainJs.includes('function dragShiftSlots(')
   && mainJs.includes('function dragSettleOffset('),
  '展开/拖动：FLIP 高度动画与让位/落位纯函数应在');
ok(!mainJs.includes('draggable="true"') && !mainJs.includes('setDragImage')
   && mainJs.includes("classList.add('lift')"),
  '拖动：主任务指针拖动固定浮起，不再 HTML5 幽灵图');
ok(/\.task\.lift\{[^}]*box-shadow/.test(stylesCss)
   && /\.sub-row\.lift \.sub-row-main\{[^}]*box-shadow/.test(stylesCss)
   && !stylesCss.includes('.sub-inline.expanding'),
  '拖动/展开：浮起阴影应在，子行入场只走 WAAPI 不与 CSS 双重动画');

// ---------- 10. JS 语法（只编译不执行） ----------
for (const [label, code] of scriptSrcs.map((src, i) => ['src/' + src, scriptParts[i]])) {
  checks++;
  try { new vm.Script(code, { filename: label }); }
  catch (e) { errors.push(`语法：${label} 编译失败：${e.message}`); }
}
// JS seam 收紧（巨石拆分完成）：内联 JS 不许回涨、加载顺序锁死、
// 普通 script 全局作用域（不用 type=module 改语义）、index.html 只剩标记。
const EXPECTED_SCRIPTS = ['early-error.js', 'tauri-bridge.js', 'store.js', 'smart-score.js',
  'data-safety.js', 'capture-parse.js', 'app-state.js', 'task-template.js', 'render.js',
  'dock.js', 'composer.js', 'list-views.js', 'popups.js', 'detail.js', 'attachments-drag.js',
  'settings.js', 'settings-data.js', 'hotkey-remind.js', 'perf-guide.js', 'board.js', 'history.js', 'boot.js'];
const inlineScripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)];
ok(inlineScripts.length === 0,
  'JS seam：index.html 不许再有内联 <script> 块，JS 统一放 src/ 模块（防内联回涨）');
ok(scriptSrcs.join(',') === EXPECTED_SCRIPTS.join(','),
  `JS seam：script 加载顺序应为 ${EXPECTED_SCRIPTS.join(' > ')}，实际 ${scriptSrcs.join(' > ') || '（无）'}`);
ok(!/type\s*=\s*["']module["']/.test(html),
  'JS seam：只用普通 script 保持全局作用域与顺序等价，不用 type=module 改语义');
ok(html.split('\n').length - 1 <= 330,
  `JS seam：index.html 应只剩标记（<=330 行，实际 ${html.split('\n').length - 1} 行），内联 JS 回涨会超限`);

// 全 GPU 动画护栏（2026-12-12）：WAAPI 不许动 height/width，
// 内容切换 35% 退场/50% 入场，子任务 FLIP 可 reverse 打断。
ok(!/\.animate\(\[?\{[^}]*\b(height|width):/.test(mainJs),
  '全GPU：WAAPI 关键帧不许动 height/width，只许 transform/opacity');
ok(mainJs.includes('offset: 0.35') && mainJs.includes('function crossfadeSwap('),
  '全GPU：内容切换旧内容 35% 退场、新内容 50% 入场（crossfadeSwap）');
ok((mainJs.match(/fill: 'both'/g) || []).length >= 2
  && mainJs.includes("el.style.opacity = '0';\n    swap();")
  && !mainJs.includes('scale(.985)'),
  '全GPU：crossfadeSwap 退场/入场 fill both + swap 前钉 opacity 0 + 无整表 scale（防切换组文字闪一帧/重栅格化）');
ok(mainJs.includes('a.reverse()') && mainJs.includes('flip-sib')
   && mainJs.includes('function patchListHTML('),
  '全GPU：子任务展开 FLIP 假推开可 reverse；列表按行复用节点防整表闪');


// CSS 复用治理（2026-12-12）：高亮/选中/子任务灰块/子行灰只许
// 引用统一 token，不许硬编码颜色/圆角再分叉；squircle 挂 .task
// 全状态 + 灰块顶/底帽，避免选中与展开圆角曲率不一致。
ok(stylesCss.includes('--c-hl: color-mix(in srgb, var(--c-fill-2) 68%, transparent)')
  && stylesCss.includes('--bg-hl: linear-gradient(var(--c-hl),var(--c-hl)),var(--c-surface-solid)')
  && stylesCss.includes('--c-sub-row: var(--c-fill)')
  && stylesCss.includes('--r-hl: var(--r-card)')
  && stylesCss.includes('--r-sub: 6px'),
  'CSS复用：高亮 token 组（--c-hl/--bg-hl/--c-sub-row/--r-hl/--r-sub）应在');
ok(stylesCss.includes('--d-hl: 90ms') && /\.task-row::before\{[^}]*background:var\(--c-hl\); opacity:0;[^}]*transition:opacity var\(--d-hl\)/.test(stylesCss) && stylesCss.includes('.task.selected .task-row::before{ opacity:1; }')
  && /\.sub-gray i\{[^}]*background:var\(--bg-hl\)/.test(stylesCss)
  && /\.sub-row-main\{[^}]*background:\s*var\(--c-sub-row\); border-radius:var\(--r-sub\)/.test(stylesCss)
  && !/\.(task\.selected|sub-gray|sub-row-main)[^{]*\{[^}]*(--c-fill-2|border-radius:\s*(6px|var\(--r-card\)))/.test(stylesCss),
  'CSS复用：选中/灰块/子行只许引用 token，不许硬编码 fill-2/圆角分叉');
ok(stylesCss.includes('.task, .sg-top, .sg-bot,')
  && !stylesCss.includes('.task.selected, .task.has-sub-open,'),
  'CSS复用：corner-shape squircle 挂 .task 全状态+灰块帽，圆角曲率不分叉');

// 蓝绿勾（2026-12-12）：完成者 token 与字段路径锁死，人绿 Agent 蓝。
ok(stylesCss.includes('--c-done-human: var(--c-done)') && stylesCss.includes('--c-done-agent:')
  && stylesCss.includes('.st-dot.done.done-by-agent .ring{ background: var(--c-done-agent); }')
  && stylesCss.includes('.arch-sub-check.by-agent{ background: var(--c-done-agent); }'),
  '蓝绿勾：完成圆/归档勾只许引用 --c-done-human/--c-done-agent token');
ok(storeJs.includes('completed_by') && dataSafetyJs.includes("completedBy: t.completedBy === 'agent' ? 'agent' : 'human'")
  && mainJs.includes('function setState(t, v, by)') && mainJs.includes('function toggleSub(t, i, taskEl, alreadyAnimated, by)'),
  '蓝绿勾：completedBy 字段/SQLite 列/MCP 预留 by 参数应在');
ok(captureJs.includes('nextRepeatDue') && mainJs.includes('spawnNextRepeat')
  && mainJs.includes('data-d-wheel="meta-mode"') && storeJs.includes("'repeat'")
  && read('src-tauri/src/lib.rs').includes('repeat: String'),
  '重复任务：nextRepeatDue/完成生成下一条/提醒重复同段切换/repeat 列应在');

// 桌面动画时序（2026-12-12 真机：卡顿/切换缩放闪/延迟/不靠边）：
// 窗口几何只在动画前/后各改一次，禁止逐帧移窗与先切类后 resize。
const rustLib = read('src-tauri/src/lib.rs');
ok(!rustLib.includes('fn collapse_slide') && !mainJs.includes('slideCollapse'),
  '桌面时序：禁止 collapse_slide 逐帧移窗，收起纯 transform 后一次缩窗');
ok(rustLib.includes('rcWork') && rustLib.includes('GetDpiForMonitor') && rustLib.includes('SWP_NOCOPYBITS'),
  '桌面时序：贴边按工作区右缘 rcWork + 窗口 DPI + NOCOPYBITS 防 resize 残影');
ok(/\.panel\{[^}]*width:\s*var\(--panel-w\)/.test(stylesCss)
  && /\.rail\{[^}]*right:0/.test(stylesCss),
  '桌面时序：panel 固定 260 宽、rail 恒贴右缘，resize 时不拉伸不跳位');
ok(mainJs.indexOf('await window.Nexy.win.expand()') >= 0
  && mainJs.indexOf('await window.Nexy.win.expand()') < mainJs.indexOf("dock.classList.add('open')"),
  '桌面时序：展开先 resize 落定再加 .open 跑弹簧');
ok(bridgeJs.includes('_geoQueued'),
  '桌面时序：几何 IPC 合并只保留最新目标，拖高不排队追赶');


// 主待办右拖删除（2026-12-12 用户定）：无分隔线、无行面 ×，
// 右拖露出「删除」再点才删，点别处收回。
ok(!stylesCss.includes('.task + .task::before') && !mainJs.includes('class="task-del"'),
  '右拖删除：任务分隔线与行面删除 × 应已删');
ok(mainJs.includes('data-del-reveal') && mainJs.includes('function delSwipeOffset(')
  && mainJs.includes('closeDelReveal(null)') && stylesCss.includes('.task.del-open .task-row'),
  '右拖删除：露出层/橡皮筋位移/点别处收回/吸附打开应在');

// 三问题修复护栏（2026-12-12 真机）：详情切换抖/标题白条偶闪/删除割裂。
ok(mainJs.includes('function crossfadeDetailLayers()')
  && mainJs.includes('renderDetail(detailInactiveLayer)')
  && !mainJs.includes('crossfadeSwap(detailBody')
  && (mainJs.match(/class="d-layer/g) || []).length >= 2
  && stylesCss.includes('.d-layer.is-back{ opacity:0; visibility:hidden; pointer-events:none; }'),
  '详情双缓冲：两层叠放预渲染、同一时钟 opacity 对调，禁止单层定时器换内容');
ok(stylesCss.includes('background:color-mix(in srgb, var(--c-pending) 16%, var(--c-surface-solid))')
  && !/\.task-del-reveal\{[^}]*background:var\(--c-pending\);/.test(stylesCss),
  '右拖删除：柔和红底掺表面色融入行面，不许实心 pending 整块');
// 长按排序（2026-12-12 用户定）：主/子任务六点去掉，静止约300ms浮起。
ok(!mainJs.includes('data-grip') && !mainJs.includes('data-sub-grip')
  && !stylesCss.includes('.grip{') && !stylesCss.includes('.sub-grip{')
  && mainJs.includes('const TASK_LONG_PRESS_MS = 300;')
  && mainJs.includes('const SUB_LONG_PRESS_MS = 300;')
  && stylesCss.includes('--content-x: 24px'),
  '长按排序：六点已删、主/子任务 300ms 长按浮起、标题左线 token 不变');
// 长按拖拽跟手（2026-12-12 真机：拖起行消失/卡住）：move 同步处理不许
// rAF 门控、dy 钳制在列表内防自滚累积跑出裁剪区、浮起行关 content-visibility。
ok(!mainJs.includes('moveQueued')
  && mainJs.includes('clampDragDy')
  && mainJs.includes('setTimeout(commit, dur + 150)')
  && mainJs.includes('setTimeout(commitSort, dur + 150)')
  && mainJs.includes("addEventListener('lostpointercapture', endTaskDrag)")
  && mainJs.includes('_dragging') && mainJs.includes('d.settleAnim.cancel()'),
  '长按拖拽：同步跟手+dy钳制+落位超时兜底+丢捕获清理+拖拽中禁重渲染，防不跟手卡住残留空位');
// 删「+ 子任务」卡片入口（2026-12-12 用户定：已有左下角加号多余）：
// 无子任务不显示入口，有子任务 n/n 计数保留，左下角三路径保留。
ok(!mainJs.includes('sub-entry-add') && !stylesCss.includes('.sub-entry-add')
  && !mainJs.includes('+ 子任务</button>')
  && mainJs.includes('子任务 ${subDoneCount(t)}/${subs.length}')
  && mainJs.includes('openComposerForSubtask'),
  '子任务入口：卡片内 + 子任务已删，n/n 计数与左下角添加路径保留');
ok(rustLib.includes('DwmSetWindowAttribute') && rustLib.includes('nc_kill_proc')
  && rustLib.includes('assert_no_caption(window);')
  && read('src-tauri/tauri.conf.json').includes('"visible": false'),
  '标题白条：DWM 禁 NC 渲染+子类吞 NC 消息+样式复检+创建时隐藏');
ok(rustLib.includes('fn current_logical_height() -> u32')
  && !rustLib.includes('current_logical_height(window)')
  && rustLib.includes('工作区临时变矮只钳制本次显示高')
  && !stylesCss.includes('border-radius: var(--r-panel) 0 0 var(--r-panel)'),
  '比例圆角：逻辑高只认保存值不反推、临时钳制不写回，面板/设置四角圆角');
ok(rustLib.includes('reapply_from_hwnd') && rustLib.includes('0x007E | 0x02E0')
  && rustLib.includes('ScaleFactorChanged'),
  '贴边自愈：显示/DPI/工作区变化重新贴边，防面板滑出屏外不可见/详情裁切');

// 增量保存（批次1）：脏行 diff + 一次 save_batch IPC + Rust 单事务。
// 主路径只许一次 invoke；逐行 execute 只许留在回退函数里；
// Rust 必须开 app_config_dir 下同一 nexy.db、单事务提交，
// create_if_missing=false 防路径对不上时新建空库丢数据。
ok((storeJs.match(/T\.core\.invoke\('save_batch'/g) || []).length === 1
  && storeJs.includes('function buildBatch(') && storeJs.includes('seedSavedRows(groups, tasks, frows)')
  && storeJs.includes('async function saveAllLegacy('),
  '增量保存：store.js 应脏行 diff 后一次 invoke save_batch，逐行写只留回退路径');
ok(rustLib.includes('async fn save_batch(') && rustLib.includes('app_config_dir()')
  && rustLib.includes('.join("nexy.db")') && rustLib.includes('create_if_missing(false)')
  && rustLib.includes('tx.commit()') && rustLib.includes('save_batch,'),
  '增量保存：Rust save_batch 应开 app_config_dir/nexy.db 单事务并注册命令');
ok(read('src-tauri/Cargo.toml').includes('sqlx = { version = "0.8"'),
  '增量保存：sqlx 直接依赖应与 plugin-sql 同为 0.8（复用传递依赖）');
ok(mainJs.includes('markFullReplace()'),
  '增量保存：导入/恢复/同步拉取（applySnapshot）应 markFullReplace 走 full 批次');

// 分层（2026-12-13 用户定）：底材/全高内容/顶部渐变遮蔽/浮层不占布局。
// 浮层开合不推挤待办；渐变点击穿透且在内容上、浮层下；首末行靠列表
// 上下内边距避浮层；拖拽钳制/自滚内缩到浮层之间；设置盖浮层、菜单弹窗在其上。
ok(!html.includes('top-fade') && !stylesCss.includes('--fade-top')
  && stylesCss.includes('--mask-list: linear-gradient(to bottom,')
  && stylesCss.includes('-webkit-mask-image: var(--mask-list); mask-image: var(--mask-list);')
  && stylesCss.includes('html[data-theme="day"] body.has-bg{ --c-chip-bg:'),
  '分层：列表 mask 上下渐隐替代顶部色罩（背景图上无硬分割线），日间背景模式牌子/添加钮柔化协调');
ok(stylesCss.includes('--h-chip: 28px')
  && /\.view-capsule\{[^}]*height: var\(--h-chip\);[^}]*background: var\(--c-chip-bg\); color: var\(--c-ink-1\);[^}]*box-shadow: var\(--sh-chip\);[^}]*font-weight:600;/.test(stylesCss)
  && /\.icon-btn\{[^}]*width: var\(--h-chip\); height: var\(--h-chip\);[^}]*background: var\(--c-chip-bg\); color: var\(--c-ink-1\);[^}]*box-shadow: var\(--sh-chip\);/.test(stylesCss),
  '分层：组胶囊与设置齿轮同高浮层牌子（实心面+细边框环+柔和阴影+一级墨色加粗，共用 chip token）');
ok(html.includes('id="rzCapsule"') && stylesCss.includes('.rz-capsule{') && stylesCss.includes('body.win-resizing .rz-capsule{ opacity:1;')
  && stylesCss.includes('.rz-b:hover::after'),
  'LeiBox第二批：拖高尺寸胶囊+把手悬停显现');
ok(!stylesCss.includes('grid-template-rows: var(--h-head)')
  && /\.list-wrap\{[^}]*position:absolute; inset:0; z-index:1;/.test(stylesCss)
  && stylesCss.includes('padding: var(--h-head) var(--pad) calc(var(--h-add) + var(--pad) + 8px) var(--inset-hl)')
  && stylesCss.includes('scroll-padding: var(--h-head) 0 calc(var(--h-add) + var(--pad) + 8px)'),
  '分层：列表全高滚动、上下内边距避浮层保首末行位置，禁止回 grid 占位');
ok(/\.head\{[^}]*position:absolute;[^}]*z-index:30; pointer-events:none;/.test(stylesCss)
  && /\.composer\{[^}]*position:absolute;[^}]*bottom: var\(--pad\); z-index:30;/.test(stylesCss)
  && stylesCss.includes('.head > *{ pointer-events:auto; }')
  && /\.settings-view\{[^}]*z-index:35;/.test(stylesCss),
  '分层：顶栏/添加栏绝对定位浮层空隙穿透，设置 z35 盖浮层');
ok(mainJs.includes('function listDragBounds()')
  && mainJs.includes('return { top: lr.top + 40, bottom: lr.bottom - 48 };')
  && (mainJs.match(/listDragBounds\(\)/g) || []).length >= 3
  && mainJs.includes('const track = clientHeight - 100;'),
  '分层：主/子拖拽钳制自滚与滚动条轨道内缩到顶栏/添加栏浮层之间');

// 自定义背景图（2026-12-13 用户定）：黑白主题不变，只加图片选项。
// 底材层 cover + 主题色罩，无图透明恢复原样；存压缩 data URL 限长。
ok(html.includes('id="panelBg"') && html.includes('id="bgFileInput"')
  && html.includes('accept="image/*"')
  && /\.panel-bg\{[^}]*z-index:0;[^}]*background-size:cover;/.test(stylesCss)
  && stylesCss.includes('.panel-bg.has-bg{ opacity:1; }')
  && stylesCss.includes('background:var(--c-bg-scrim)')
  && stylesCss.includes('--c-bg-scrim: rgba(255,255,255,.45)')
  && stylesCss.includes('--c-bg-scrim: rgba(18,18,20,.45)'),
  '自定义背景：panel-bg 底材层 cover+日夜主题色罩45%，设置选图入口在外观');
ok(mainJs.includes("bgImage:''") && mainJs.includes("startsWith('data:image/')")
  && mainJs.includes('function applyBgImage()') && mainJs.includes('applyBgImage();')
  && mainJs.includes("a === 'pick-bg'") && mainJs.includes("a === 'clear-bg'")
  && mainJs.includes('780 / img.naturalWidth')
  && mainJs.includes('async function blurBgDataUrl')
  && mainJs.includes('bgBlurred')
  && stylesCss.includes('body.has-bg .task-row{ background:transparent; }')
  && stylesCss.includes('body.has-bg .task:hover .task-row{ background:var(--bg-row-hover); }'),
  '自定义背景：选图预模糊存 settings/旧图迁移，背景模式行面透明悬停选中半透明');

// 撤销+活动日志/开始日暂缓/键盘流（2026-12-14 用户按序 1/2/4）
ok(mainJs.includes('function recordHistory(') && mainJs.includes('function undoHistory(')
  && mainJs.includes('function redoHistory(') && mainJs.includes("activity_log")
  && html.includes('id="activityLog"'),
  '撤销日志：快照栈+Ctrl+Z/toast撤销，活动日志独立键设置页可见');
ok(mainJs.includes("const DETAIL_META_MODES = ['remind', 'repeat', 'start', 'snooze']")
  && mainJs.includes('function cycleMetaMode(')
  && mainJs.includes("openCalPop(wheelBtn, t, -1, 'startAt')")
  && mainJs.includes("openCalPop(wheelBtn, t, -1, 'snoozeUntil')"),
  '开始日/暂缓：复用提醒重复标签滚轮四档，右边值开日历设日期');
ok(appJs.includes('start_at') && appJs.includes('snooze_until')
  && mainJs.includes('function deferredUntil('),
  '开始日/暂缓：SQLite 两列+未来日期退出智能/今天/逾期');
ok(mainJs.includes('window.kbSelId') && mainJs.includes("e.key === 'ArrowDown'")
  && mainJs.includes("e.key === 'Delete'") && stylesCss.includes('.task.kb-sel'),
  '键盘流：上下选/回车详情/空格完成/123优先级/E改期/Delete删除');

ok(stylesCss.includes('--h-row-smart: 62px') && stylesCss.includes('--h-row: 46px')
  && /\.task\{[^}]*margin-bottom: 0;/.test(stylesCss)
  && stylesCss.includes('inset:0; /* 高亮满行连续')
  && stylesCss.includes('padding-inline:3px')
  && stylesCss.includes('opacity:.78'),
  '高亮呼吸：连续列表无行距，内边距加大+柔高亮+非选中微降透明');
ok(mainJs.includes('data-board-tag') && mainJs.includes('function boardEditTags(')
  && mainJs.includes('boardTagRailHTML') && appJs.includes("'tags'") || mainJs.includes('normTags'),
  '标签只看板：卡片chip/左栏筛选/@编辑，数据 tags 列全链');

// ---------- 汇报 ----------
for (const w of warnings) console.log(`警告：${w}`);
if (errors.length) {
  for (const e of errors) console.error(`错误：${e}`);
  console.error(`\nlint 失败：${errors.length} 个错误，${warnings.length} 条警告（共 ${checks} 项检查）`);
  process.exit(1);
}
console.log(`lint 通过：${checks} 项检查，0 错误，${warnings.length} 条警告`);

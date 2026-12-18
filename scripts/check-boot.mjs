#!/usr/bin/env node
// Nexy 启动白屏回归检查（零依赖 Node + vm 最小 DOM harness）。
// 背景：修复轮 2 把 listEl 的 keydown 监听写在 const listEl 声明之前，
// TDZ ReferenceError 中断主脚本，boot 永不运行，dock 停在收起态只剩 rail，
// 手机预览整屏空白。lint/语法检查拦不住这类运行时顺序错误，故加此环：
// 按 index.html 顺序执行全部脚本（外部 + 内联），断言顶层不抛错、
// boot 后 dock 进入 open、列表有内容、head/composer 不被收起态隐藏。
// 另覆盖旧预览 localStorage 数据（nexy-web-data-v1 旧结构）兼容。
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'src/index.html'), 'utf8');
/* JS seam：内联 JS 已按接缝拆到 src/ 普通 script 模块；源码内容检查改查
   mainJs（index.html + 拆出的应用模块按标签顺序），防止拆分后检查变空。 */
const EXTERNAL_JS = ['tauri-bridge.js', 'store.js', 'smart-score.js', 'data-safety.js', 'capture-parse.js'];
const mainJs = html + '\n' + [...html.matchAll(/<script\s+src="([^"]+)"><\/script>/g)]
  .map(m => m[1]).filter(src => !EXTERNAL_JS.includes(src))
  .map(src => readFileSync(join(root, 'src', src), 'utf8')).join('\n');
/* 样式 seam（批次4 拆分）：CSS 按区块拆 11 文件，内容检查查按
   index.html <link> 顺序拼接的全部样式，防止拆分后检查变空。 */
const allCss = [...html.matchAll(/<link[^>]*rel="stylesheet"[^>]*href="([^"]+)"/g)]
  .map(m => readFileSync(join(root, 'src', m[1]), 'utf8')).join('\n');

let checks = 0; const errors = [];
function ok(cond, msg){ checks++; if (!cond) errors.push(msg); }

/* ---------- 最小 DOM stub：只够顶层执行 + boot 渲染 ---------- */
function makeEl(id){
  const classes = new Set();
  const el = {
    id: id || '', children: [], dataset: {}, style: {}, value: '',
    textContent: '', innerHTML: '', hidden: false, disabled: false,
    scrollTop: 0, scrollHeight: 0, clientHeight: 0, offsetWidth: 260,
    classList: {
      add: (...c) => c.forEach(x => classes.add(x)),
      remove: (...c) => c.forEach(x => classes.delete(x)),
      toggle: (c, v) => { if (v === undefined) v = !classes.has(c); v ? classes.add(c) : classes.delete(c); return v; },
      contains: c => classes.has(c),
    },
    addEventListener(){}, removeEventListener(){},
    querySelector(){ return makeEl(''); },
    querySelectorAll(){ return []; },
    closest(){ return null; }, contains(){ return false; },
    appendChild(c){ el.children.push(c); return c; },
    setAttribute(){}, getAttribute(){ return null; },
    focus(){}, blur(){}, click(){}, setPointerCapture(){},
    getBoundingClientRect(){ return { left:0, top:0, right:260, bottom:400, width:260, height:400 }; },
  };
  el.style.setProperty = () => {};
  return el;
}

async function runBoot(label, seedStorage){
  const els = new Map();
  const getEl = id => { if (!els.has(id)) els.set(id, makeEl(id)); return els.get(id); };
  const store = new Map(Object.entries(seedStorage || {}));
  const timers = [];
  const sandbox = {
    console: { log(){}, warn(){}, error: console.error }, URLSearchParams, Date, Math, JSON, Set, Map, Promise,
    setTimeout: (fn, ms) => { const t = setTimeout(fn, Math.min(ms || 0, 5)); timers.push(t); return t; },
    clearTimeout, setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: fn => { fn(performance.now() + 10000); return 0; },
    cancelAnimationFrame: () => {}, performance,
    location: { search: '' },
    innerWidth: 390, innerHeight: 844,
    matchMedia: () => ({ matches: false, addEventListener(){} }),
    localStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k),
    },
    document: {
      title: '', activeElement: null,
      documentElement: Object.assign(makeEl('html'), { dataset: {} }),
      body: makeEl('body'),
      getElementById: getEl,
      querySelector(sel){ return getEl('qs:'+sel); },
      querySelectorAll(){ return []; },
      createElement(){ return makeEl(''); },
      addEventListener(){},
    },
    addEventListener(){}, removeEventListener(){},
    navigator: {},
    CSS: { supports: () => false, escape: s => String(s) },
    ResizeObserver: class { observe(){} unobserve(){} disconnect(){} },
    MutationObserver: class { observe(){} disconnect(){} },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    Blob: class {}, URL: { createObjectURL: () => '', revokeObjectURL(){} },
    FileReader: class {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  /* 按 index.html 出现顺序收集脚本：外部 src 读文件，内联取内容 */
  const scripts = [];
  const re = /<script(?:\s+src="([^"]+)")?>([\s\S]*?)<\/script>/g;
  let m;
  while ((m = re.exec(html))){
    if (m[1]) scripts.push({ name: m[1], code: readFileSync(join(root, 'src', m[1]), 'utf8') });
    else if (m[2].trim()) scripts.push({ name: 'inline', code: m[2] });
  }
  const EXPECTED_SCRIPTS = ['early-error.js', 'tauri-bridge.js', 'store.js', 'smart-score.js',
    'data-safety.js', 'capture-parse.js', 'app-state.js', 'task-template.js', 'render.js',
    'dock.js', 'composer.js', 'list-views.js', 'popups.js', 'detail.js', 'attachments-drag.js',
    'settings.js', 'settings-data.js', 'hotkey-remind.js', 'perf-guide.js', 'board.js', 'history.js', 'boot.js'];
  ok(scripts.map(x => x.name).join(',') === EXPECTED_SCRIPTS.join(','),
     `${label}：脚本顺序与拆分定版一致、无内联脚本（实际 ${scripts.map(x => x.name).join(' > ')}）`);
  ok(!scripts.some(s => s.name.includes('liquid-glass')),
     `${label}：不加载 liquid-glass.js（材质只实心）`);

  let thrown = null;
  for (const s of scripts){
    try { vm.runInContext(s.code, sandbox, { filename: s.name }); }
    catch (e){ thrown = `${s.name}: ${e && e.message} @ ${String(e && e.stack).split('\n')[1] || ''}`; break; }
  }
  ok(!thrown, `${label}：全部脚本顶层执行不抛错${thrown ? '，实际抛错 ' + thrown : ''}`);

  /* boot 是 async IIFE：等微任务与短定时器跑完 */
  for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 5));
  timers.forEach(clearTimeout);

  const dock = getEl('dock');
  ok(dock.classList.contains('open'), `${label}：boot 后 dock 进入 open 展开态（否则只剩 rail 白屏）`);
  ok(getEl('list').innerHTML.length > 0, `${label}：boot 后列表已渲染有内容`);
  ok(sandbox.__err === undefined || sandbox.__err.length === 0,
     `${label}：启动无捕获错误${sandbox.__err && sandbox.__err.length ? '，实际 ' + sandbox.__err.join('; ') : ''}`);
  return { sandbox, store, getEl };
}

/* 场景 1：无旧数据，首次打开预览。顺带覆盖子任务第二轮：
   预览种子子任务已补并展开、无顺序开关/添加按钮、拖动纯函数变换。 */
const fresh = await runBoot('首次打开', {});
{
  const html = fresh.getEl('list').innerHTML;
  ok(!html.includes('整理现有问题'),
     '首次打开：已完成种子子任务不在清单、只进已归档');
  ok(html.includes('拆出第一步') && html.includes('确认边界情况') && html.includes('补上验证清单'),
     '首次打开：未完成种子子任务 3 条在清单展开可见');
  /* 归档折叠懒渲染：折叠态只出计数行、不建隐藏条目 DOM，展开才建。 */
  ok(html.includes('已归档') && !html.includes('arch-sub-title'),
     '归档懒渲染：折叠态有计数行、无归档条目 DOM');
  const archHtml = typeof fresh.sandbox.archSubHTML === 'function'
    ? fresh.sandbox.archSubHTML({ parent:{ id:'p1', title:'父任务' },
        sub:{ title:'子任务' }, index:0 }) : '';
  ok(archHtml.includes('arch-sub-title') && archHtml.includes('arch-sub-parent'),
     '归档子任务双行（标题子任务+小字父任务）模板可达');
  ok(archHtml.indexOf('arch-sub-main') > -1
     && archHtml.indexOf('arch-sub-main') < archHtml.indexOf('arch-sub-check'),
     '归档结构：标题/小字在左、绿色对勾圆圈在右（与已归档正常任务同语言）');
  ok(!html.includes('data-sub-input') && !html.includes('sub-add'),
     '首次打开：清单内无添加子任务输入行');
  const archFn = fresh.sandbox.archivedSubItems;
  ok(typeof archFn === 'function', '归档子任务纯函数 archivedSubItems 可达');
  if (typeof archFn === 'function'){
    const items = archFn([{ id:'p1', title:'父任务', subtasks:[
      { title:'已完成子任务', done:true, completedAt: 2 },
      { title:'未完成子任务', done:false },
      { title:'旧数据完成', done:true },
    ]}]);
    ok(items.length === 2 && items[0].sub.title === '已完成子任务' && items[0].index === 0
       && items[1].sub.title === '旧数据完成',
       '归档子任务：只收 done（含旧数据无 completedAt），保留原下标供恢复');
  }
  const pickFn = fresh.sandbox.parentPickerCandidates;
  ok(typeof pickFn === 'function', '父任务选择器纯函数 parentPickerCandidates 可达');
  if (typeof pickFn === 'function'){
    const list = [
      { id:'a', title:'窗口约束', done:false, createdAt: 1 },
      { id:'b', title:'智能任务', done:false, createdAt: 3 },
      { id:'c', title:'最近任务', done:false, createdAt: 2 },
      { id:'d', title:'已完成父任务', done:true, createdAt: 4 },
    ];
    const def = pickFn(list, ['c'], [list[1]], '');
    ok(def.map(t => t.id).join('') === 'cba',
       '父任务选择器：默认最近+智能去重在前，已完成不列');
    ok(pickFn(list, [], [], '窗口').map(t => t.id).join('') === 'a',
       '父任务选择器：打字只按父标题过滤');
    ok(pickFn(list, [], [], '>窗口').length === 1,
       '父任务选择器：> 前缀不影响过滤');
  }
  ok(typeof fresh.sandbox.openComposerForSubtask === 'function'
     && typeof fresh.sandbox.restoreArchivedSub === 'function',
     '添加栏子任务模式与归档恢复函数可达');
  ok(html.includes('子任务 1/4'), '首次打开：小字行入口显示子任务 1/4');
  ok(html.includes('今天到期') && !html.includes('高优先 ·'),
     '首次打开：小字行左侧保留父任务智能原因（今天到期，高优先只留红点不写字）');
  ok(!html.includes('子任务「'),
     '首次打开：紧急子任务文案不覆盖/截断智能原因小字');
  ok(/子任务 1\/4<span class="sub-entry-arr">/.test(html),
     '首次打开：入口格式为“子任务 1/4 >”（箭头紧随计数）');
  ok(!html.includes('+ 子任务') && !html.includes('sub-entry-add'),
     '首次打开：卡片内无 + 子任务入口（添加走左下角）');
  ok(!html.includes('按顺序做') && !html.includes('sub-add-btn'),
     '首次打开：展开区无“按顺序做”开关、无大加号按钮');
  ok(!html.includes('data-sub-grip') && !html.includes('data-grip')
     && html.indexOf('sub-spacer') < html.indexOf('sub-due-inline'),
     '首次打开：主/子任务六点已去掉、日期靠右（spacer 之后）');
  ok(!html.includes('data-sub-check') && html.includes('sub-swipe-bg')
     && html.includes('data-sub-complete'),
     '首次打开：子任务无完成圆圈，右拖露出完成底，悬停完成钮保留可达性');
  const decide = fresh.sandbox.subDragDecision;
  ok(typeof decide === 'function', '子任务拖动方向判定纯函数 subDragDecision 可达');
  if (typeof decide === 'function'){
    ok(decide(180, 4, null, 236).mode === 'complete' && decide(180, 4, null, 236).complete,
       '拖动判定：右拖 180px（行宽 236 的 76%）→ 越过 70% 阈值完成');
    ok(decide(118, 2, null, 236).mode === 'complete' && !decide(118, 2, null, 236).complete,
       '拖动判定：右拖半行（50%）未越 70% 阈值 → 松手弹回不完成');
    ok(Math.abs(decide(59, 2, null, 236).progress - 0.25) < 1e-9,
       '拖动判定：progress 按行宽比例（拖 25% 行宽 progress=0.25）');
    ok(decide(4, 40).mode === 'sort' && !decide(4, 40).complete,
       '拖动判定：上下拖纵向占优 → 排序不完成');
    ok(decide(-60, 2).mode !== 'complete',
       '拖动判定：左拖不触发完成');
    ok(decide(80, 90, 'sort').mode === 'sort' && decide(10, 90, 'complete').mode === 'complete',
       '拖动判定：方向锁定后斜拖不切换模式');
  }
  /* Bug 回归：子任务多/全完成时点父任务行/标签必须打开详情预览，
     不能被添加栏子任务模式劫持。先人为进入子任务模式再模拟点行。 */
  {
    const parentId = (html.match(/class="task[^"]*" data-id="([^"]+)"/) || [])[1];
    const fakeParent = { id: parentId, title: '父任务', done: false, views: 0,
      subtasks: Array.from({ length: 12 }, (_, i) => ({ title: '子任务' + i, done: true })) };
    ok(!!parentId && typeof fresh.sandbox.handleParentRowClick === 'function'
       && typeof fresh.sandbox.toggleSubExpand === 'function',
       '父任务点击回归：处理函数可达');
    fresh.sandbox.openComposerForSubtask(fakeParent);
    ok(fresh.getEl('composer').classList.contains('sub-mode'),
       '父任务点击回归：前置条件添加栏已在子任务模式');
    const previewed = fresh.sandbox.handleParentRowClick(fakeParent);
    ok(previewed && !fresh.getEl('composer').classList.contains('sub-mode')
       && fresh.getEl('composerTarget').hidden,
       '父任务点击回归：点父行退出子任务模式并打开详情预览');
    await new Promise(r => setTimeout(r, 20));
    ok(fresh.getEl('detailView').classList.contains('open'),
       '父任务点击回归：详情浮卡已打开');
    const detailOpen0 = () => fresh.getEl('detailView').classList.contains('open');
    /* 全完成（满）时点“子任务 n/n”标签只展开/收起（用户定路由），
       详情状态不变、不进添加模式 */
    const flip1 = fresh.sandbox.toggleSubExpand(fakeParent, null);
    ok(typeof flip1 === 'boolean' && detailOpen0()
       && !fresh.getEl('composer').classList.contains('sub-mode'),
       '点击路由：全完成点标签 → 只翻转展开，详情不变不进添加');
    ok(fresh.sandbox.toggleSubExpand(fakeParent, null) === !flip1 && detailOpen0(),
       '点击路由：全完成再点标签 → 反向翻转，详情仍不变');
    /* 残留路径审计（用户 2026-12-12“还是有bug”）：逐组合断言点父行/
       标签只打开/切换/保持详情预览，绝不进添加模式。 */
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const detailOpen = () => fresh.getEl('detailView').classList.contains('open');
    const inSubMode = () => fresh.getEl('composer').classList.contains('sub-mode');
    await sleep(30); /* 等上一轮 toggle 关闭的异步收尾 */
    /* 组合 A/B（用户定路由）：点标签只翻转展开，详情开/关都不受影响 */
    const detailBeforeAB = detailOpen();
    const flipA = fresh.sandbox.toggleSubExpand(fakeParent, null);
    ok(typeof flipA === 'boolean' && detailOpen() === detailBeforeAB && !inSubMode(),
       '点击组合A：全完成点标签 → 只翻转展开，详情状态不变');
    ok(fresh.sandbox.toggleSubExpand(fakeParent, null) === !flipA
       && detailOpen() === detailBeforeAB && !inSubMode(),
       '点击组合B：全完成再点标签 → 反向翻转，详情状态不变');
    /* 组合 C：详情开着，点另一个父任务行 → 切换预览 */
    const otherId = [...html.matchAll(/class="task[^"]*" data-id="([^"]+)"/g)]
      .map(x => x[1]).find(id => id !== parentId);
    const otherParent = { id: otherId, title: '另一个父任务', done: false, views: 0,
      subtasks: [{ title: '未完成子任务', done: false }] };
    fresh.sandbox.handleParentRowClick(otherParent);
    await sleep(20);
    ok(detailOpen() && !inSubMode(),
       '点击组合C：详情已开点另一父行 → 切换预览不进添加');
    /* 组合 D：添加栏残留子任务模式（目标是另一父任务）+ 点父行
       → 退出添加模式并切换预览 */
    fresh.sandbox.openComposerForSubtask(otherParent);
    ok(inSubMode(), '点击组合D：前置添加栏在子任务模式');
    fresh.sandbox.handleParentRowClick(fakeParent);
    await sleep(20);
    ok(detailOpen() && !inSubMode() && fresh.getEl('composerTarget').hidden,
       '点击组合D：残留子任务模式点父行 → 退出添加并预览');
    /* 组合 E：很多未完成子任务，点标签展开/收起 → 不进添加、预览不动 */
    const manyParent = { id: otherId, title: '另一个父任务', done: false, views: 0,
      subtasks: Array.from({ length: 12 }, (_, i) => ({ title: '子任务' + i, done: false })) };
    const detailBeforeE = detailOpen();
    ok(fresh.sandbox.toggleSubExpand(manyParent, null) === true
       && fresh.sandbox.toggleSubExpand(manyParent, null) === false,
       '点击组合E：多子任务点标签展开→收起翻转');
    await sleep(20);
    ok(!inSubMode() && detailOpen() === detailBeforeE,
       '点击组合E：标签展开收起不进添加、详情状态不变');
    /* 组合 F：详情关闭动画中立刻再点父行 → 重新打开预览，
       不能被同行 toggle 再次关掉（快速连点竞态） */
    fresh.sandbox.handleParentRowClick(fakeParent); /* 同行 toggle 开始关闭 */
    fresh.sandbox.handleParentRowClick(fakeParent); /* 关闭中立刻再点 */
    await sleep(40);
    ok(detailOpen() && !inSubMode(),
       '点击组合F：关闭中连点父行 → 预览重新打开不进添加');
  }
  /* 占位文字逐字（用户 2026-12-12）：普通模式占位含 > 子待办提示 */
  if (typeof fresh.sandbox.setComposerSubParent === 'function'){
    fresh.sandbox.setComposerSubParent(null);
    ok(fresh.getEl('addInput').placeholder === '一句话添加待办，> 添加子待办',
       '占位文字：一句话添加待办，> 添加子待办');
  }
  /* 右拖完成渐进动画比例纯函数：绿色底随距离成比例露出 */
  const swipeStyle = fresh.sandbox.subSwipeStyle;
  /* 拖动让位/落位纯函数：中间行反向让一槽，被拖行原位占位 */
  const shift = fresh.sandbox.dragShiftSlots;
  const settle = fresh.sandbox.dragSettleOffset;
  ok(typeof shift === 'function' && typeof settle === 'function',
     '拖动浮起：dragShiftSlots/dragSettleOffset 纯函数可达');
  if (typeof shift === 'function' && typeof settle === 'function'){
    ok(shift(0, 0, 3) === 0 && shift(1, 0, 3) === -1 && shift(2, 0, 3) === -1 && shift(3, 0, 3) === 0,
       '拖动让位：向下拖，中间行上移一槽，落点行不动');
    ok(shift(3, 3, 0) === 0 && shift(0, 3, 0) === 1 && shift(2, 3, 0) === 1,
       '拖动让位：向上拖，中间行下移一槽');
    ok(settle([50, 50, 50, 50], 0, 3) === 100 && settle([50, 50, 50, 50], 3, 0) === -150
       && settle([50, 50], 0, 1) === 0,
       '拖动落位：松手滑到空隙偏移正确');
  }
  ok(typeof swipeStyle === 'function', '渐进动画纯函数 subSwipeStyle 可达');
  if (typeof swipeStyle === 'function'){
    ok(swipeStyle(0).progress === 0 && swipeStyle(0).fillScaleX === 0
       && swipeStyle(0).labelOpacity === 0,
       '渐进动画：未拖时绿色底与完成文字完全不露');
    ok(Math.abs(swipeStyle(59, 236).fillScaleX - 0.25) < 1e-9
       && Math.abs(swipeStyle(118, 236).fillScaleX - 0.5) < 1e-9,
       '渐进动画：拖行宽 25% 绿色露 25%、拖 50% 露 50%，不提前全满');
    ok(Math.abs(swipeStyle(165.2, 236).fillScaleX - 0.7) < 1e-9
       && swipeStyle(165.2, 236).labelOpacity === 1
       && swipeStyle(118, 236).labelOpacity < 1,
       '渐进动画：拖到 70% 阈值绿色露 70%、文字完整显现');
    ok(swipeStyle(118, 236).labelCenterX === 59
       && swipeStyle(236, 236).labelCenterX === 118
       && swipeStyle(400, 236).labelCenterX === 118
       && swipeStyle(0, 236).labelCenterX === 0,
       '完成标签居中：中心=已露出绿色区中心（拖一半居中于左半区，拖满居中整行）');
    ok(swipeStyle(236, 236).mainX === 236 && swipeStyle(400, 236).mainX === 236
       && swipeStyle(118, 236).mainX === 118,
       '完全消失：标题层跟随放满行宽，拖到行尾整层移出行外不残六点/残字');
    ok(swipeStyle(236, 236).fillScaleX === 1
       && swipeStyle(400, 236).progress === 1 && swipeStyle(-10, 236).progress === 0,
       '渐进动画：拖到行尾才全满、超拖封顶、左拖为 0');
  }
  /* 右拖完成整行消失（用户 2026-12-12 截图：只滑标题层、绿色底
     兄弟元素整行残留）：滑出计划必须整行右移超行宽 + 淡出到 0，
     且 endSubDrag 把计划应用到行本身，动画后重渲染移除无残留 */
  const outPlan = fresh.sandbox.subSwipeOutPlan;
  ok(typeof outPlan === 'function', '滑出计划纯函数 subSwipeOutPlan 可达');
  if (typeof outPlan === 'function'){
    const p = outPlan();
    const rowPct = parseFloat((p.rowTransform.match(/translateX\(([-\d.]+)%\)/) || [])[1]);
    ok(rowPct >= 100 && p.rowOpacity === '0' && p.mainOpacity === '0',
       '滑出计划：整行（含绿色底）右移 ≥100% 行宽并淡出到 0，不残留');
  }
  {
    const srcHtml = mainJs;
    const css = allCss;
    ok(srcHtml.includes("d.rowEl.classList.add('swipe-out-row')")
       && srcHtml.includes('d.rowEl.style.transform = plan.rowTransform')
       && css.includes('.sub-row.swipe-out-row'),
       '滑出接线：endSubDrag 对行本身应用滑出计划，CSS 有整行过渡');
    ok(/\.sub-inline\{[^}]*gap:4px/.test(css),
       '子任务间隙：展开区行间 4px，独立圆角灰底不连片');
    ok(/\.st-dot\.ongoing \.ring\{[^}]*inset 0 0 0 2px var\(--c-ongoing\)[^}]*0 0 0 3px var\(--c-ongoing-fill\)/.test(css)
       && !css.includes('.st-dot.ongoing .ring::before'),
       '进行中样式：完整雾蓝环2px+极淡光晕，无半弧/半填充伪元素');
    ok(/\.arch-sub-check svg\{[^}]*display:block[^}]*margin-top:-1px/.test(css)
       && /\.st-dot \.ring svg\{[^}]*display: block[^}]*margin-top: -1px/.test(css),
       '对勾居中：归档子任务与已归档正常任务对勾同参数（block 消基线偏移）');
  }
  /* 触屏 tap 锁定按下目标：键盘收起导致抬起落点漂移也按按下目标执行 */
  const tapDecide = fresh.sandbox.listTapDecision;
  ok(typeof tapDecide === 'function', 'tap 判定纯函数 listTapDecision 可达');
  if (typeof tapDecide === 'function'){
    const down = { kind:'subtoggle', id:'p', x:200, y:300, at:1000 };
    ok(tapDecide(down, { x:203, y:302, at:1100 }) === 'subtoggle',
       'tap 判定：按下标签、抬起小漂移 → 仍执行标签展开/收起');
    ok(tapDecide(down, { x:216, y:312, at:1600 }) === 'subtoggle',
       'tap 判定：标签容忍键盘收起漂移（24px/1000ms 内）→ 仍路由标签');
    ok(tapDecide(down, { x:200, y:340, at:1100 }) === null,
       'tap 判定：标签移动超 24px 视为滚动 → 不触发');
    ok(tapDecide(down, { x:200, y:300, at:2100 }) === null,
       'tap 判定：标签长按超 1000ms → 不触发 tap');
    const clickRoute = fresh.sandbox.listClickRoute;
    ok(typeof clickRoute === 'function'
       && clickRoute({ kind:'subtoggle', id:'p', at:1000, handled:false }, 'p', 1400) === 'subtoggle'
       && clickRoute({ kind:'subtoggle', id:'p', at:1000, handled:true }, 'p', 1400) === null
       && clickRoute({ kind:'subtoggle', id:'p', at:1000, handled:false }, 'q', 1400) === null,
       'click 兜底：按下标签、落点漂移到同任务父行 → 仍路由标签不劫持详情');
    ok(tapDecide({ kind:'parent', id:'p', x:100, y:100, at:0 },
                 { x:101, y:99, at:80 }) === 'parent',
       'tap 判定：点父行 → 打开详情');
    ok(tapDecide({ kind:'subtoggle', id:'p', x:200, y:300, at:1000, handled:true },
                 { x:200, y:300, at:1100 }) === null,
       'tap 判定：pointerdown 已翻转（handled）→ pointerup 不二次路由');
    const listViewsSrc = readFileSync(join(root, 'src/list-views.js'), 'utf8');
    const hotkeySrc = readFileSync(join(root, 'src/hotkey-remind.js'), 'utf8');
    ok(/if \(down && down\.handled\)\{[\s\S]*?_suppressListClickUntil/.test(listViewsSrc),
       '子任务单次触发：pointerup 对 handled 只续抑制 click');
    ok(hotkeySrc.includes("const row = !detailId && listEl.querySelector"),
       '提醒不闪：详情开着时提醒只弹 toast，不滚动/不高亮整表');
  }
  ok(fresh.store.get('nexy-preview-sub-seed-v1') === '1',
     '首次打开：预览补种标记位已写（防重复补）');
  const reorder = fresh.sandbox.reorderSubtasks;
  ok(typeof reorder === 'function', '拖动排序纯函数 reorderSubtasks 可达');
  if (typeof reorder === 'function'){
    const list = ['a','b','c','d'];
    ok(reorder(list, 0, 3).join('') === 'bcad', '拖动变换：首项拖到第 3 位前 → bcad');
    ok(reorder(list, 3, 0).join('') === 'dabc', '拖动变换：末项拖到最前 → dabc');
    ok(reorder(list, 1, 4).join('') === 'acdb', '拖动变换：拖到末尾之后 → acdb');
    ok(reorder(list, 1, 1).join('') === 'abcd' && reorder(list, 1, 2).join('') === 'abcd',
       '拖动变换：原地/相邻指示线不改变顺序');
    ok(list.join('') === 'abcd', '拖动变换：不改原数组');
  }
}

/* 场景 2：上一轮预览留下的旧数据（任务缺 remindAt/子任务字段等） */
const oldData = {
  groups: [{ id:'g0', name:'收件箱' }, { id:'g1', name:'设计' }],
  tasks: [{ id:'t-old-1', title:'旧预览里的任务', gid:'g0', status:'pending', done:false,
            due:'', priority:2, createdAt: Date.now() - 86400000 }],
  settings: { theme:'day', view:'smart' },
};
const oldRun = await runBoot('旧预览数据', { 'nexy-web-data-v1': JSON.stringify(oldData) });
{
  const saved = JSON.parse(oldRun.store.get('nexy-web-data-v1') || '{}');
  const seeded = (saved.tasks || []).find(t => (t.subtasks || []).length === 4);
  ok(!!seeded, '旧预览数据：全无子任务时已补种子子任务并持久化');
  ok(oldRun.store.get('nexy-preview-sub-seed-v1') === '1',
     '旧预览数据：补种标记位已写，删光后不再重复补');
}
/* 场景 2b：标记位已在、全无子任务 → 不再补（用户删光了也不复活） */
const markedRun = await runBoot('已补过标记', {
  'nexy-web-data-v1': JSON.stringify(oldData),
  'nexy-preview-sub-seed-v1': '1',
});
{
  const saved = JSON.parse(markedRun.store.get('nexy-web-data-v1') || '{}');
  ok(!(saved.tasks || []).some(t => (t.subtasks || []).length),
     '已补过标记：不再重复补种子子任务');
}

/* 场景 3：旧数据损坏（半截 JSON）也要能打开，不能白屏 */
await runBoot('损坏旧数据', { 'nexy-web-data-v1': '{"groups":[' });

/* 详情固定高+极简元信息行+滚轮纯函数（2026-12-12） */
{
  const css = allCss;
  ok(/\.detail-side\{[^}]*height:340px/.test(css), '详情固定高 340px');
  const iC = mainJs.indexOf('d-sec-content'), iF = mainJs.indexOf('d-sec-files');
  ok(iC > 0 && iC < iF, '详情顺序：内容 > 文件');
  ok(!mainJs.includes('d-sec-settings') && !mainJs.includes('d-attr-row'), '详情无中间设置段');
  const iMeta = mainJs.indexOf('class="d-meta"');
  const metaOrder = ['data-d-wheel="due"', 'remindMetaHTML(t)', 'd-meta-group', 'data-d-wheel="prio"']
    .map(x => mainJs.indexOf(x, iMeta));
  ok(iMeta > iC && metaOrder.every((v, i) => v > iMeta && (i === 0 || v > metaOrder[i - 1])),
     '元信息行顺序：时间 / 提示 / 组 / 优先级');
  ok(!mainJs.includes('data-d-prio=') && !mainJs.includes('d-remind-seg'), '详情无分段控件盒子');
  ok(!mainJs.includes('d-meta-label">组：'), '元信息行无“组：”前缀，只显示分组名');
  ok(css.includes('padding: var(--h-head) var(--pad) calc(var(--h-add) + var(--pad) + 8px) var(--inset-hl)') && css.includes('--content-x: 24px') && css.includes('calc(var(--content-x) - var(--inset-hl))'), '待办内容线 24px：--content-x 推导（无六点）');
  ok((css.match(/padding: 0 var\(--pad\);/g) || []).length >= 2
     && !css.includes('padding: 0 var(--pad) 0 6px'),
     '顶栏/FAB 边距恢复 12（靠边只给待办内容）');
  ok(!/\.(view-menu|cand-pop|composer-target|capture-chips)\{[^}]*left:6px/.test(css),
     '浮层左缘恢复 12');
  const sb = fresh.sandbox;
  ok(sb.fmtDueShort('2026-12-16') === '12/16' && sb.fmtDueShort('') === '无日期', '日期不显示年份 MM/DD');
  ok(sb.wheelDueISO('2026-12-16', 1, false, '2026-12-12') === '2026-12-17', '滚轮逐日 +1');
  ok(sb.wheelDueISO('2026-12-16', -1, false, '2026-12-12') === '2026-12-15', '滚轮逐日 -1');
  ok(sb.wheelDueISO('2026-01-31', 1, true, '2026-12-12') === '2026-02-28', 'Shift 滚轮逐月钳制月末');
  ok(sb.wheelDueISO('', 1, false, '2026-12-12') === '2026-12-12', '无日期滚轮设今天');
  ok(sb.cyclePrio(0, 1) === 3 && sb.cyclePrio(1, 1) === 0 && sb.cyclePrio(0, -1) === 1, '优先级滚轮循环 无→低→中→高');
  ok(!mainJs.includes('data-d-group') && !mainJs.includes('nextGroupId'), '组纯显示无交互');
  ok(!mainJs.includes('datetime-local') && !mainJs.includes('d-remind-custom')
     && !css.includes('.d-remind-custom'), '无自定义提醒输入框');
  ok(/\.d-meta\{[^}]*flex-wrap:nowrap/.test(css), '元信息 nowrap 一行');
  ok(/\.d-meta-group \.d-val-in\{[^}]*text-overflow:ellipsis/.test(css), '组名长时省略号不挤优先级');
  ok(/\.afile\{[^}]*display:inline-flex[^}]*height:22px[^}]*border-radius:999px[^}]*font-size:11px/.test(css)
     && /\.d-files\{[^}]*flex-wrap:wrap/.test(css) && !mainJs.includes('class="sz'),
     '关联文件小胶囊：inline流式高22字号11，无大小显示');
  ok(/\.d-files\{[^}]*display:flex[^}]*flex-wrap:wrap[^}]*gap:6px/.test(css)
     && /\.afile\{[^}]*max-width:calc\(50% - 3px\)/.test(css),
     '文件胶囊一行多个：flex-wrap gap6，胶囊 max-width 48%');
  ok(mainJs.includes('contenteditable="true"') && mainJs.includes('data-placeholder="添加备注"')
     && !mainJs.includes('d-note-edit') && !css.includes('.d-note-edit')
     && /\.d-note\{[^}]*border:0[^}]*outline:0[^}]*background:transparent/.test(css)
     && /\.d-note:focus\{[^}]*outline:0[^}]*background:transparent[^}]*box-shadow:none/.test(css)
     && css.includes('.d-note:empty::before'),
     '备注无感编辑：contenteditable 无边框无背景无焦点框，空占位弱提示');
  ok(/\.afile \.x\{[^}]*position:absolute[^}]*opacity:0/.test(css)
     && css.includes('.afile:hover .x{ opacity:1;'),
     '胶囊悬停叉：覆盖右侧不挤布局，悬停显示');
  const ctxActs = [...mainJs.matchAll(/data-act="(copy-path|copy-name|folder|remove)"/g)].map(m=>m[1]);
  ok(ctxActs.join(',') === 'copy-path,copy-name,folder'
     && mainJs.includes('复制文件路径') && mainJs.includes('复制文件名') && mainJs.includes('在文件夹中打开'),
     '右键菜单只有三项：复制文件路径/复制文件名/在文件夹中打开，无删除');
  ok(/\.ctx\{[^}]*border-radius:12px[^}]*background:var\(--c-surface-solid\)/.test(css)
     && mainJs.includes('fileLongTimer') && mainJs.includes('copyTextFallback'),
     '菜单实心圆角12、长按出菜单、复制降级');
  ok(mainJs.includes('stepRemindPreset(t, dir, false)') && mainJs.includes('stepRemindPreset(t, 1, true)'),
     '提醒滚轮钳制步进/点击下一档');
  ok(css.includes('.composer-inner{') && css.includes('height: 36px; width:236px; padding: 0 6px;')
     && css.includes('.cs-cap{') && css.includes('width:36px; height:36px; border-radius:50%; background:var(--c-add-bg);') && css.includes('--c-add-bg: #2b2b2e;') && css.includes('--c-add-bg: #f4f4f6;') && css.includes('--c-add-plus: #17171a;') && css.includes('--c-add-bg: rgba(43,43,46,.88);') && css.includes('--c-add-bg: rgba(244,244,246,.88);') && mainJs.includes('syncSelectedHighlight(t.id)') && mainJs.includes('syncSelectedHighlight(null)')
     && css.includes('.composer.open .cs-body,.composer.open .cs-face-body{ transform:scaleX(1); }')
     && css.includes('.composer.open .cs-cap-r,.composer.open .cs-face-cap-r{ transform:translateX(200px); }')
     && css.includes('.composer.open .cs-face{ opacity:1; }')
     && !/\.composer-inner\{[^}]*transition:[^}]*width/.test(css)
     && css.includes('--ease-morph: cubic-bezier(.34,1.3,.64,1)')
     && css.includes('.composer.pressing .composer-inner{ transform:scale(.94,.88); }')
     && !mainJs.includes('composer-orb') && !mainJs.includes('composer-bg') && !mainJs.includes('composer-core')
     && !css.includes('.composer-orb') && !css.includes('.composer-bg') && !css.includes('.composer-core')
     && !css.includes('mix-blend-mode:difference')
     && !css.includes('@keyframes dropOpen') && !css.includes('@keyframes orbOpen')
     && !css.includes('border-radius:118px') && !mainJs.includes('g2-composer') && !css.includes('g2-composer'),
     '添加栏极简单客体：36墨圆（日炭灰/夜白）->236胶囊泛光、竖压120ms、同步弹性360ms、无三层/blend/直角中间态；详情高亮点击瞬间切class');
  ok(css.includes('.composer.opening.open input{ transition: opacity var(--d-1) var(--ease-out) 180ms, transform var(--d-pop) var(--ease-out) 180ms; }')
     && css.includes('.composer.opening.open .composer-target{ transition: opacity var(--d-1) var(--ease-out) 180ms; }')
     && mainJs.includes("composerEl.classList.add('pressing')")
     && mainJs.includes('composerPressTimer = setTimeout(apply, 120)'),
     '添加栏内容延迟180ms末段淡入，动画没结束内容不出现');
  ok(mainJs.includes("composerEl.classList.add('closing')")
     && mainJs.includes('composerClosingTimer = setTimeout(() => composerEl.classList.remove(\'closing\'), 380)')
     && css.includes('.composer.closing input,')
     && css.includes('opacity:0 !important; pointer-events:none; transition:none !important;'),
     '子任务模式关闭：先无过渡隐藏输入再恢复普通占位，不闪现 > 添加子待办');
  ok(!/\.animating[^{]*\{[^}]*box-shadow:\s*none/.test(css)
     && !css.includes('.composer.closing .composer-shape{ filter:none; }')
     && css.includes('.dock.animating .panel{')
     && css.includes('.detail-side.animating{')
     && css.includes('will-change:transform, opacity;')
     && css.includes('corner-shape: squircle;')
     && !css.includes('corner-shape:round')
     && !css.includes('clip-path:url(#g2')
     && !html.includes('g2-panel') && !html.includes('g2-detail') && !html.includes('g2-card'),
     'G2定版：动画全程原生 squircle 不切 round、无 SVG 裁剪回落，阴影全程保留不摘除');
  ok(/\.composer-target\{[^}]*z-index:60[^}]*background:var\(--c-black\)/.test(css)
     && /\.cand-pop\{[^}]*background:\s*var\(--c-surface-solid\)/.test(css)
     && css.includes('.composer.open.active:not(.closing) .split-btn{'),
     '目标标签纯黑/候选主题实心token不透字；添加按钮仅open+active显防残留');
}

/* 材质 A+C（2026-12-14）：默认 glass，旧 liquid 归 glass，只有显式 solid 才实心 */
{
  const css = allCss;
  ok(mainJs.includes('data-seg="material"') && mainJs.includes('data-val="glass"')
     && mainJs.includes('applyMaterial') && css.includes('data-material="glass"'),
     '材质：设置页有材质切换 UI，glass 选择器与 applyMaterial 生效逻辑存在');
  const merge = fresh.sandbox.mergeSettings;
  ok(typeof merge === 'function'
     && merge({ material: 'solid' }).material === 'solid'
     && merge({ material: 'liquid' }).material === 'liquid'
     && ['glass', 'bogus', '', 123, null, {}, []]
          .every(v => merge({ material: v }).material === 'glass')
     && merge(null).material === 'glass' && merge({}).material === 'glass',
     '材质兼容：显式 solid/liquid 保留，其余非法值回落默认 glass');
  const legacy = await runBoot('旧材质存值', {
    'nexy-web-data-v1': JSON.stringify({
      groups: oldData.groups, tasks: oldData.tasks,
      settings: { theme: 'day', view: 'smart', material: 'liquid', _materialMigrated044: true },
    }),
    'nexy-preview-sub-seed-v1': '1',
  });
  ok(legacy.sandbox.document.documentElement.dataset.material === 'glass',
     '材质兼容：旧 liquid 存值 boot 后 dataset.material=glass');
  const savedLegacy = JSON.parse(legacy.store.get('nexy-web-data-v1') || '{}');
  ok(savedLegacy.settings && savedLegacy.settings.material === 'liquid'
     && !('_materialMigrated044' in savedLegacy.settings),
     '材质兼容：liquid 存值保留为试验档且旧迁移标记已清');
}

/* 数据层审计修复接线：加载失败守卫 / 同步轮询 / 暂缓排程 / 撤销对账 / 活动日志 */
{
  const bootSrc = readFileSync(join(root, 'src/boot.js'), 'utf8');
  const storeSrc = readFileSync(join(root, 'src/store.js'), 'utf8');
  const sdSrc = readFileSync(join(root, 'src/settings-data.js'), 'utf8');
  const histSrc = readFileSync(join(root, 'src/history.js'), 'utf8');
  const remindSrc = readFileSync(join(root, 'src/hotkey-remind.js'), 'utf8');
  const appStateSrc = readFileSync(join(root, 'src/app-state.js'), 'utf8');
  ok(bootSrc.includes('if (!loadError){') && bootSrc.includes('scheduleDataSafety();')
     && bootSrc.includes("toast('数据加载失败"),
     'boot 加载失败：不 persist/备份/同步且 toast 报错');
  ok(bootSrc.includes('桌面空库') && appStateSrc.includes('种子仅网页预览'),
     '桌面空库只建默认组、种子仅网页预览');
  ok(storeSrc.includes('loadFailed && !forceFullSave') && storeSrc.includes('isLoadFailed'),
     'store：普通 save 拦截、markFullReplace 放行');
  ok(sdSrc.includes('function startSyncWatch()') && sdSrc.includes('_scheduleSyncWatch(45000)')
     && sdSrc.includes('delay = 5000') && sdSrc.includes('delay = 10000')
     && sdSrc.includes('clearTimeout(_syncWatchTimer)'),
     '同步轮询：45s 周期、busy 5s/defer 10s 重试、单 timer');
  ok(sdSrc.includes("state: 'loadFailed'") && sdSrc.includes('dataLoadFailed()) return'),
     '加载失败暂停同步/备份/LAN');
  ok(remindSrc.includes('effectiveRemindAt(t)') && remindSrc.includes('暂缓结束日 9:00'),
     'scheduleReminders 排到暂缓结束时刻');
  ok(histSrc.includes('reconcileFullReplaceData(snap.groups, snap.tasks)')
     && sdSrc.includes("{ reconcile: true }"),
     '撤销/导入走 reconcileFullReplace 对账');
  ok(histSrc.includes('_activityChain') && histSrc.includes('_activityClearedAt')
     && histSrc.includes('loadActivityState') && storeSrc.includes('写前重读'),
     '活动日志：串行链、清空水位、启动合并、写前重读');
  ok(typeof fresh.sandbox.startSyncWatch === 'function'
     && typeof fresh.sandbox.reconcileFullReplaceData === 'function'
     && typeof fresh.sandbox.clearPresentTombstones === 'function',
     '同步轮询/reconcile/清墓碑函数可达');
  /* 功能：loadFailed 时 syncNow 直接暂停返回，不碰传输 */
  const sb = fresh.sandbox;
  const origIsLoadFailed = sb.NexyStore.isLoadFailed;
  sb.NexyStore.isLoadFailed = () => true;
  const paused = await sb.syncNow(false, true);
  ok(paused && paused.state === 'loadFailed', 'syncNow 加载失败暂停返回 loadFailed');
  sb.NexyStore.isLoadFailed = origIsLoadFailed;
}

if (errors.length){
  console.error(`check:boot 失败：${checks} 项检查，${errors.length} 错误`);
  errors.forEach(e => console.error('  ✗ ' + e));
  process.exit(1);
}
console.log(`check:boot 通过：${checks} 项检查，0 错误`);

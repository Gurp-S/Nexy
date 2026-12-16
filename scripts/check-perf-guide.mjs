#!/usr/bin/env node
// Nexy 批次2+3 检查：帧率实测采集 + 手势示意发现性。
// 假 DOM/rAF 环境驱动真实 src/perf-guide.js：
// - 纯统计：中位/p95/p99/长帧计数/最长帧时刻/断档剔除
// - 采集开关：start 才起 rAF、stop 后不再续帧（不常驻）、
//   重复 start 不叠加、结果可复制文本成形
// - 手势示意：首次展开弹、关闭落盘 seen、看过不再弹、
//   设置重看可再开、动态全局键文案
// - 静态接线：设置页入口、dock 三钩子（展开弹/Esc/防收起）、
//   settings 默认值与合并、脚本加载顺序在 boot 之前
// 用法：npm run check:perf
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => readFileSync(join(ROOT, rel), 'utf8');
const perfJs = read('src/perf-guide.js');
const html = read('src/index.html');
const dockJs = read('src/dock.js');
const settingsJs = read('src/settings.js');
/* 样式 seam（批次4 拆分）：按 index.html <link> 顺序拼接全部样式文件 */
const css = [...html.matchAll(/<link[^>]*rel="stylesheet"[^>]*href="([^"]+)"/g)]
  .map(m => read('src/' + m[1])).join('\n');

let checks = 0;
const errors = [];
function ok(cond, msg) { checks++; if (!cond) errors.push(msg); return cond; }
const near = (a, b, eps = 0.11) => Math.abs(a - b) <= eps;

/* ---------- 假 DOM：只够 perf-guide 顶层 + 引导/采集路径 ---------- */
function makeEl(id) {
  const classes = new Set();
  const el = {
    id: id || '', children: [], dataset: {}, style: {}, value: '',
    textContent: '', innerHTML: '', hidden: false, disabled: false,
    classList: {
      add: (...c) => c.forEach(x => classes.add(x)),
      remove: (...c) => c.forEach(x => classes.delete(x)),
      toggle: (c, v) => { if (v === undefined) v = !classes.has(c); v ? classes.add(c) : classes.delete(c); return v; },
      contains: c => classes.has(c),
    },
    _listeners: {},
    addEventListener(ev, fn) { (el._listeners[ev] ||= []).push(fn); },
    removeEventListener() {},
    querySelector() { return el._closeBtn || (el._closeBtn = makeEl('guideClose')); },
    querySelectorAll() { return []; },
    closest() { return null; },
    contains() { return false; },
    appendChild(c) { el.children.push(c); return c; },
    remove() { el._removed = true; },
    setAttribute() {}, getAttribute() { return null; },
    focus() { el._focused = true; }, blur() {},
  };
  return el;
}

function makeEnv() {
  const els = new Map();
  const getEl = id => { if (!els.has(id)) els.set(id, makeEl(id)); return els.get(id); };
  const rafQueue = new Map();
  let rafSeq = 0;
  const state = { saved: 0, toasts: [], copied: null };
  const sandbox = {
    console,
    setTimeout, clearTimeout,
    requestAnimationFrame(fn) { const id = ++rafSeq; rafQueue.set(id, fn); return id; },
    cancelAnimationFrame(id) { rafQueue.delete(id); },
    document: {
      activeElement: null,
      getElementById: getEl,
      createElement: () => makeEl(''),
      addEventListener() {},
      contains: () => true,
    },
    settings: {
      anim: 'full', gestureGuideSeen: false, globalHotkeyOn: true,
      hotkeys: { global: 'Ctrl+Alt+N' },
    },
    tasks: [{ id: 't1' }, { id: 't2' }],
    BUILD: { version: '0.5.7', commit: 'test' },
    openState: true,
    esc: s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])),
    saveSettings() { state.saved++; },
    toast(msg) { state.toasts.push(msg); },
    copyTextFallback: async text => { state.copied = text; return true; },
    downloadFile() {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(perfJs, sandbox, { filename: 'perf-guide.js' });
  /* 手动泵 rAF：每泵一帧喂一个时间戳，返回泵后队列长度 */
  const pump = ts => {
    const fns = [...rafQueue.values()];
    rafQueue.clear();
    fns.forEach(fn => fn(ts));
    return rafQueue.size;
  };
  return { sandbox, els, getEl, rafQueue, pump, state };
}

async function main() {
  /* ===== 纯统计 ===== */
  const env = makeEnv();
  const { summarize, formatReport } = env.sandbox.window.NexyPerf;
  // 60 帧 16.7ms + 1 帧 50ms + 1 帧 100ms
  const deltas = [...Array(60).fill(16.7), 50, 100];
  const s = summarize(deltas, 2);
  ok(s.frames === 62, `帧数应 62，实际 ${s.frames}`);
  ok(near(s.medianMs, 16.7), `中位应 16.7，实际 ${s.medianMs}`);
  ok(s.p95Ms === 16.7 && s.p99Ms === 100, `p95/p99 应 16.7/100，实际 ${s.p95Ms}/${s.p99Ms}`);
  ok(s.maxMs === 100 && s.over20 === 2 && s.over33 === 2 && s.over50 === 1,
    `长帧计数应 max=100 >20=2 >33=2 >50=1，实际 ${s.maxMs}/${s.over20}/${s.over33}/${s.over50}`);
  ok(s.refreshHz === 60, `估算刷新率应 60Hz，实际 ${s.refreshHz}`);
  ok(near(s.avgFps, 62 / ((60 * 16.7 + 150) / 1000), 0.2), `平均 fps 口径不对：${s.avgFps}`);
  ok(s.gaps === 2, '断档计数应透传');
  const lf50 = s.longFrames.find(f => f.ms === 50);
  const lf100 = s.longFrames.find(f => f.ms === 100);
  ok(lf50 && near(lf50.atMs, 60 * 16.7 + 50, 1) && lf100
    && s.longFrames.every((f, i, a) => i === 0 || a[i - 1].atMs <= f.atMs),
    '最长帧应带发生时刻且按时刻排');
  const empty = summarize([], 0);
  ok(empty.frames === 0 && empty.avgFps === 0 && empty.maxMs === 0, '空采集不应 NaN/除零');
  const report = formatReport({
    mode: 'auto', at: Date.now(), tauri: true, anim: 'full',
    taskCount: 2, build: '0.5.7 test', summary: s,
  });
  ok(report.includes('平均') && report.includes('p95') && report.includes('>33.3ms')
    && report.includes('隐藏断档 2'), '报告文本应含 fps/p95/长帧/断档');

  /* ===== 采集开关：不常驻 ===== */
  ok(env.rafQueue.size === 0 && !env.sandbox.window.NexyPerf.capturing(),
    '未触发时不应有 rAF 在跑（不常驻）');
  ok(env.sandbox.window.NexyPerf.start('manual') === true, '手动采集应能启动');
  ok(env.sandbox.window.NexyPerf.start('manual') === false, '重复启动不应叠加第二条 rAF 链');
  let ts = 1000;
  env.pump(ts);                       // 首帧只记基准
  for (let i = 0; i < 30; i++) { ts += 16.7; env.pump(ts); }
  ts += 80; env.pump(ts);             // 一帧长帧
  ts += 1000; env.pump(ts);           // 隐藏断档 >250ms，应剔除计数
  ts += 16.7; env.pump(ts);
  const r = env.sandbox.window.NexyPerf.stop();
  ok(r && r.summary.frames === 32, `采集帧数应 32（断档剔除），实际 ${r && r.summary.frames}`);
  ok(r.summary.gaps === 1 && r.summary.maxMs === 80,
    `断档应计数 1 且不进 max，实际 gaps=${r.summary.gaps} max=${r.summary.maxMs}`);
  ok(env.rafQueue.size === 0, 'stop 后 rAF 队列应为空（不续帧）');
  ok(env.sandbox.window.NexyPerf.stop() === null, '重复 stop 应返回 null 不抛错');
  ok(r.text.includes('手动采集') && r.deltas.length === 32,
    '结果应含可复制文本与原始帧间隔数组（保存文件用）');
  ok(env.getEl('perfResult').hidden === false
    && env.getEl('perfResult').value === r.text, '结果应显示在设置页文本框');
  ok(env.getEl('perfCopyBtn').disabled === false
    && env.getEl('perfSaveBtn').disabled === false, '有结果后复制/保存按钮应可用');

  /* ===== 手势示意：首弹 / 关后不再弹 / 可重看 ===== */
  const guide = env.sandbox.window.NexyGuide;
  const panel = env.getEl('panel');
  ok(guide.maybeShow() === true, '未看过且面板展开时应安排首弹');
  await new Promise(res => setTimeout(res, 520)); // 450ms 延迟等展开落定
  ok(guide.isOpen() && panel.children.length === 1, '延迟后示意应出现在面板层');
  const guideHtml = panel.children[0].innerHTML;
  ok(guideHtml.includes('右拖') && guideHtml.includes('再点才删')
    && guideHtml.includes('70%') && guideHtml.includes('长按约 0.3 秒')
    && guideHtml.includes('<kbd>Ctrl</kbd>') && guideHtml.includes('<kbd>Alt</kbd>')
    && guideHtml.includes('<kbd>N</kbd>'),
    '一屏应含右拖删除/完成、长按排序、Ctrl+Alt+N 三项');
  ok(guide.close() === true, '关闭示意应成功');
  ok(env.sandbox.settings.gestureGuideSeen === true && env.state.saved === 1,
    '关闭后应落盘 gestureGuideSeen=true');
  ok(guide.maybeShow() === false, '看过后展开不再弹');
  ok(guide.open() === true && guide.isOpen(), '设置重看应能再次打开');
  ok(guide.close() === true && env.state.saved === 1, '重看关闭不重复落盘');
  // 收起态不弹；改过的全局键文案跟随设置
  env.sandbox.settings.gestureGuideSeen = false;
  env.sandbox.openState = false;
  ok(guide.maybeShow() === false, '面板收起时不弹（弹了也看不见）');
  env.sandbox.openState = true;
  env.sandbox.settings.hotkeys.global = 'Ctrl+Shift+X';
  guide.open();
  ok(panel.children[panel.children.length - 1].innerHTML.includes('<kbd>X</kbd>'),
    '全局键文案应跟随用户改键，不写死 Ctrl+Alt+N');
  guide.close();

  /* ===== 静态接线 ===== */
  ok(html.includes('data-act="gesture-guide"') && html.includes('data-act="perf-auto"')
    && html.includes('data-act="perf-manual"') && html.includes('data-act="perf-copy"')
    && html.includes('data-act="perf-save"') && html.includes('id="perfResult"'),
    '设置页应有手势重看 + 帧率四按钮 + 结果框');
  const scriptOrder = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map(m => m[1]);
  ok(scriptOrder.indexOf('perf-guide.js') > scriptOrder.indexOf('settings-data.js')
    && scriptOrder.indexOf('perf-guide.js') < scriptOrder.indexOf('boot.js'),
    'perf-guide.js 应在 settings 之后、boot 之前加载');
  ok(dockJs.includes('maybeShowGestureGuide()'), 'dock 展开应钩首次示意');
  ok(dockJs.includes('if (detailId) return true;') && dockJs.includes('boardOpen'), '自动收起被详情/看板打字拦截（2026-12-16 修订）');
  ok(dockJs.includes('closeGestureGuide()'), 'Esc 应先关手势示意');
  ok(settingsJs.includes('gestureGuideSeen:false')
    && settingsJs.includes('m.gestureGuideSeen = m.gestureGuideSeen === true'),
    'settings 应有 gestureGuideSeen 默认 false 与合并兜底');
  ok(perfJs.includes('cancelAnimationFrame(cap.raf)')
    && perfJs.includes("e.key).toLowerCase() !== 'f'"),
    '采集停止应 cancel rAF，快捷键 Ctrl+Shift+F 应接线');
  ok(css.includes('.gesture-guide') && css.includes('.perf-result')
    && /\.gesture-guide\{[^}]*transition:opacity/.test(css),
    '示意/结果样式应存在且只动 opacity/transform');

  if (errors.length) {
    for (const e of errors) console.error('错误：' + e);
    console.error(`\ncheck:perf 失败：${errors.length} 个错误（共 ${checks} 项检查）`);
    process.exit(1);
  }
  console.log(`check:perf 通过：${checks} 项检查，0 错误`);
}

main().catch(e => { console.error(e); process.exit(1); });

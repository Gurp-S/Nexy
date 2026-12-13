/* ============================================================
   批次2 帧率实测 + 批次3 手势发现性（2026-12-12）
   ------------------------------------------------------------
   帧率：一次性 / 可开关采集。只在用户点「自动跑一遍」、
   「手动采集」或按 Ctrl+Shift+F 时才起 rAF 循环，停止即
   cancelAnimationFrame，不常驻、不轮询、不逐帧写 DOM
   （状态文字只在开始/停止时更新一次），平时零开销。
   统计的是动画期间 rAF 回调间隔（帧时间），不是渲染耗时；
   >250ms 的间隔视为窗口隐藏/系统休眠的断档，单独计数
   不进统计，免得一个断档把平均值拖爆。
   结果：设置页文本框可看，复制为文本摘要，保存为 JSON
   （含原始帧间隔数组，桌面走保存对话框，网页走下载）。

   手势：首次展开面板时一屏示意（右拖删除/完成、长按
   排序、全局唤出），点「知道了」/ Esc / 点遮罩关闭后
   settings.gestureGuideSeen 落盘，看过不再弹；设置页
   「帮助与诊断」可重看。平时不加任何常驻提示噪点。
   ============================================================ */

/* ---------- 纯统计（check:perf 直接驱动） ---------- */
function perfPercentile(sorted, p){
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p / 100 * sorted.length) - 1));
  return sorted[i];
}
function perfSummarize(deltas, gaps){
  const clean = (deltas || []).filter(d => Number.isFinite(d) && d > 0);
  const sorted = [...clean].sort((a, b) => a - b);
  const n = clean.length;
  const durationMs = clean.reduce((s, d) => s + d, 0);
  const medianMs = perfPercentile(sorted, 50);
  /* 最长 5 帧带发生时刻（相对采集开始），定位卡顿发生在
     序列哪一段（展开/添加栏/详情…），比只看最大值有用。 */
  let at = 0;
  const longFrames = clean.map(d => { at += d; return { atMs: at, ms: d }; })
    .sort((a, b) => b.ms - a.ms).slice(0, 5)
    .sort((a, b) => a.atMs - b.atMs);
  const over = t => clean.filter(d => d > t).length;
  return {
    frames: n,
    durationMs,
    avgFps: durationMs > 0 ? n / (durationMs / 1000) : 0,
    meanMs: n ? durationMs / n : 0,
    medianMs,
    p95Ms: perfPercentile(sorted, 95),
    p99Ms: perfPercentile(sorted, 99),
    maxMs: n ? sorted[n - 1] : 0,
    refreshHz: medianMs > 0 ? Math.round(1000 / medianMs) : 0,
    over20: over(20),      /* 60Hz 下已丢一帧 */
    over33: over(33.3),    /* 掉到 30fps 以下 */
    over50: over(50),
    gaps: gaps || 0,
    longFrames,
  };
}
const perfRound = (v, d) => {
  const k = Math.pow(10, d == null ? 1 : d);
  return Math.round(v * k) / k;
};
function perfFormatReport(result){
  const s = result.summary;
  const pct = c => s.frames ? perfRound(c / s.frames * 100, 1) + '%' : '0%';
  const lines = [
    'Nexy 帧率实测 · ' + new Date(result.at).toLocaleString('zh-CN'),
    '模式：' + (result.mode === 'auto'
      ? '自动（收起→展开→添加栏展开→收起→设置页）'
      : '手动采集'),
    '环境：' + (result.tauri ? '桌面版' : '网页预览')
      + ' · 动画档位 ' + result.anim
      + ' · 任务 ' + result.taskCount + ' 条'
      + ' · 构建 ' + result.build,
    '时长 ' + perfRound(s.durationMs / 1000, 2) + 's · ' + s.frames + ' 帧'
      + ' · 平均 ' + perfRound(s.avgFps, 1) + ' fps'
      + ' · 估算刷新率约 ' + s.refreshHz + 'Hz',
    '帧时间：中位 ' + perfRound(s.medianMs, 1) + 'ms'
      + ' · 平均 ' + perfRound(s.meanMs, 1) + 'ms'
      + ' · p95 ' + perfRound(s.p95Ms, 1) + 'ms'
      + ' · p99 ' + perfRound(s.p99Ms, 1) + 'ms'
      + ' · 最大 ' + perfRound(s.maxMs, 1) + 'ms',
    '长帧：>20ms ' + s.over20 + '（' + pct(s.over20) + '）'
      + ' · >33.3ms ' + s.over33 + '（' + pct(s.over33) + '）'
      + ' · >50ms ' + s.over50 + '（' + pct(s.over50) + '）'
      + (s.gaps ? ' · 隐藏断档 ' + s.gaps + ' 次（已剔除）' : ''),
  ];
  if (s.longFrames.length){
    lines.push('最长帧：' + s.longFrames
      .map(f => '+' + Math.round(f.atMs) + 'ms 处 ' + perfRound(f.ms, 1) + 'ms')
      .join('；'));
  }
  return lines.join('\n');
}

/* ---------- 采集状态：perfCap 非空才有 rAF 在跑 ---------- */
let perfCap = null;   /* { mode, deltas, gaps, last, raf, timer } */
let perfLast = null;  /* 最近一次结果 { mode, at, summary, text, deltas, ... } */
const PERF_MAX_FRAMES = 3600;   /* 30s×120Hz 上限，防手动忘停无限涨 */
const PERF_MANUAL_MAX_MS = 30000;
const PERF_GAP_MS = 250;

function perfEl(id){ return document.getElementById(id); }
function updatePerfUI(){
  const autoBtn = perfEl('perfAutoBtn');
  const manualBtn = perfEl('perfManualBtn');
  const copyBtn = perfEl('perfCopyBtn');
  const saveBtn = perfEl('perfSaveBtn');
  const status = perfEl('perfStatus');
  const result = perfEl('perfResult');
  if (autoBtn) autoBtn.disabled = !!perfCap;
  if (manualBtn){
    manualBtn.disabled = !!perfCap && perfCap.mode !== 'manual';
    manualBtn.textContent = (perfCap && perfCap.mode === 'manual') ? '停止采集' : '手动采集';
  }
  if (copyBtn) copyBtn.disabled = !perfLast;
  if (saveBtn) saveBtn.disabled = !perfLast;
  if (status){
    status.textContent = perfCap
      ? (perfCap.mode === 'auto'
        ? '自动实测中，面板会收起再展开…'
        : '手动采集中：去做动画（展开/详情/拖动），再点停止或按 Ctrl+Shift+F（最多 30 秒）')
      : (perfLast ? '上次实测 ' + new Date(perfLast.at).toLocaleTimeString('zh-CN')
        + '，结果可复制或保存为文件' : '尚未实测');
  }
  if (result && perfLast){
    result.hidden = false;
    if (result.value !== perfLast.text) result.value = perfLast.text;
  }
}

function perfStart(mode){
  if (perfCap) return false;
  const cap = { mode, deltas: [], gaps: 0, last: 0, raf: 0, timer: 0 };
  perfCap = cap;
  const step = ts => {
    if (perfCap !== cap) return; /* 已停止：不再续 rAF */
    if (cap.last){
      const d = ts - cap.last;
      if (d > PERF_GAP_MS) cap.gaps++;
      else if (d > 0) cap.deltas.push(d);
      if (cap.deltas.length >= PERF_MAX_FRAMES){
        perfStop();
        toast('帧率采集已达上限，已自动停止');
        return;
      }
    }
    cap.last = ts;
    cap.raf = requestAnimationFrame(step);
  };
  cap.raf = requestAnimationFrame(step);
  if (mode === 'manual'){
    cap.timer = setTimeout(() => {
      if (perfCap === cap){ perfStop(); toast('手动采集满 30 秒，已自动停止'); }
    }, PERF_MANUAL_MAX_MS);
  }
  updatePerfUI();
  return true;
}

function perfStop(){
  if (!perfCap) return null;
  const cap = perfCap;
  perfCap = null;
  cancelAnimationFrame(cap.raf);
  clearTimeout(cap.timer);
  const summary = perfSummarize(cap.deltas, cap.gaps);
  perfLast = {
    mode: cap.mode,
    at: Date.now(),
    summary,
    deltas: cap.deltas.map(d => perfRound(d, 2)),
    gaps: cap.gaps,
    tauri: !!(window.LiteNote && window.LiteNote.IS_TAURI),
    anim: (typeof settings !== 'undefined' && settings.anim) || 'full',
    taskCount: (typeof tasks !== 'undefined' && Array.isArray(tasks)) ? tasks.length : 0,
    build: (typeof BUILD !== 'undefined') ? BUILD.version + ' ' + BUILD.commit : '',
  };
  perfLast.text = perfFormatReport(perfLast);
  updatePerfUI();
  return perfLast;
}
const perfToastSummary = r => r
  ? '帧率实测：平均 ' + perfRound(r.summary.avgFps, 1)
    + ' fps · p95 ' + perfRound(r.summary.p95Ms, 1) + 'ms'
  : '没有采到帧';

/* 自动跑一遍：只动 UI 状态、不改数据（不开详情，免 views
   计数污染智能评分）。采集前先关设置并等它落定，序列本身
   是收起→展开→添加栏→设置页四段真实动画；结束停在设置页
   直接看结果。期间被快捷键停掉则放弃序列、不抢控制权。 */
const perfWait = ms => new Promise(r => setTimeout(r, ms));
async function perfRunAuto(){
  if (perfCap){ toast('正在采集，先停止再跑自动实测'); return; }
  if (guideEl) closeGestureGuide();
  const wasComposerOpen = composerEl.classList.contains('open');
  closeSettings();
  await perfWait(350);
  if (!perfStart('auto')) return;
  const cap = perfCap;
  const alive = () => perfCap === cap;
  await setOpen(false); await perfWait(750); if (!alive()) return;
  await setOpen(true); await perfWait(850); if (!alive()) return;
  setComposerOpen(true, { context: false }); await perfWait(650); if (!alive()) return;
  setComposerOpen(false); await perfWait(600); if (!alive()) return;
  openSettings(); await perfWait(450); if (!alive()) return;
  const r = perfStop();
  if (wasComposerOpen) setComposerOpen(true, { context: false });
  toast(perfToastSummary(r));
}

function perfToggleManual(fromShortcut){
  if (perfCap && perfCap.mode === 'manual'){
    const r = perfStop();
    toast(perfToastSummary(r) + '，结果在设置页可复制');
    return;
  }
  if (perfCap){ toast('自动实测中，等它跑完'); return; }
  if (perfStart('manual') && fromShortcut){
    toast('手动采集中：做动画后按 Ctrl+Shift+F 停止');
  }
}

async function perfCopyResult(){
  if (!perfLast){ toast('先跑一次帧率实测'); return; }
  const ok = await copyTextFallback(perfLast.text);
  toast(ok ? '实测结果已复制' : '复制失败，可在结果框里手动全选复制');
}
async function perfSaveResult(){
  if (!perfLast){ toast('先跑一次帧率实测'); return; }
  const d = new Date(perfLast.at);
  const pad = n => String(n).padStart(2, '0');
  const name = 'nexy-frame-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate())
    + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()) + '.json';
  const text = JSON.stringify({
    app: 'Nexy', kind: 'frame-capture', at: d.toISOString(),
    mode: perfLast.mode, tauri: perfLast.tauri, anim: perfLast.anim,
    taskCount: perfLast.taskCount, build: perfLast.build,
    summary: perfLast.summary, deltasMs: perfLast.deltas,
  }, null, 2);
  const f = (window.LiteNote && window.LiteNote.file) || null;
  if (f && window.LiteNote.IS_TAURI){
    try {
      const picked = await f.pickSave(name, 'JSON', 'json');
      if (!picked){ toast('已取消保存'); return; }
      await f.writeText(picked, text);
      toast('已保存到 ' + picked);
      return;
    } catch (e) {
      console.warn('perf save failed', e);
      toast('保存失败：' + (e && e.message ? e.message : e));
      return;
    }
  }
  downloadFile(name, text, 'application/json');
  toast('已改为浏览器下载');
}

/* Ctrl+Shift+F 开始/停止手动采集（页内快捷键；全局唤出仍是
   Ctrl+Alt+N）。改键捕获中、输入框打字时不抢。 */
document.addEventListener('keydown', e => {
  if (!(e.ctrlKey || e.metaKey) || !e.shiftKey || e.altKey) return;
  if (String(e.key).toLowerCase() !== 'f') return;
  if (typeof capturing !== 'undefined' && capturing) return;
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
  e.preventDefault();
  perfToggleManual(true);
});

/* ============================================================
   手势示意：一屏三行，关掉即落盘不再弹
   ============================================================ */
let guideEl = null;
let guideReturnFocus = null;
let guideTimer = 0;

function gestureGuideHTML(){
  const combo = (settings.hotkeys && settings.hotkeys.global) || 'Ctrl+Alt+N';
  const keys = combo.split('+').map(k => '<kbd>' + esc(k) + '</kbd>').join('<span class="gg-plus">+</span>');
  const hotkeyDesc = settings.globalHotkeyOn
    ? '在任何软件里一键唤出 Nexy，再按收起'
    : '当前已关闭，可在设置 → 快捷键里开启';
  const arrow = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12h15M13 6l6 6-6 6"/></svg>';
  const updown = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v16M6 9l6-5 6 5M6 15l6 5 6-5"/></svg>';
  const bolt = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2L4 14h6l-1 8 9-12h-6l1-8z"/></svg>';
  return '<div class="gg-card" role="document">'
    + '<h2 class="gg-title">三个手势，够用了</h2>'
    + '<p class="gg-sub">平时不占地方，忘了可在设置里重看。</p>'
    + '<div class="gg-row"><span class="gg-ico">' + arrow + '</span><div class="gg-txt">'
    + '<b>右拖</b><span>主任务露出「删除」，再点才删；子任务拖过约 70% 松手完成</span></div></div>'
    + '<div class="gg-row"><span class="gg-ico">' + updown + '</span><div class="gg-txt">'
    + '<b>长按约 0.3 秒</b><span>行浮起后上下拖，调整主任务 / 子任务顺序</span></div></div>'
    + '<div class="gg-row"><span class="gg-ico">' + bolt + '</span><div class="gg-txt">'
    + '<b>' + keys + '</b><span>' + hotkeyDesc + '</span></div></div>'
    + '<button class="gg-ok" data-guide-close>知道了</button>'
    + '</div>';
}

function openGestureGuide(){
  if (guideEl) return false;
  const panel = document.getElementById('panel');
  if (!panel) return false;
  guideReturnFocus = document.activeElement;
  const el = document.createElement('div');
  el.className = 'gesture-guide';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-modal', 'true');
  el.setAttribute('aria-label', '手势示意');
  el.innerHTML = gestureGuideHTML();
  guideEl = el;
  panel.appendChild(el);
  const closeBtn = el.querySelector('[data-guide-close]');
  if (closeBtn) closeBtn.addEventListener('click', () => closeGestureGuide());
  el.addEventListener('click', e => { if (e.target === el) closeGestureGuide(); });
  /* 焦点只在「知道了」一个按钮上，Tab 不跑到示意层背后 */
  el.addEventListener('keydown', e => {
    if (e.key === 'Tab'){ e.preventDefault(); if (closeBtn) closeBtn.focus({ preventScroll: true }); }
  });
  requestAnimationFrame(() => el.classList.add('show'));
  if (closeBtn) closeBtn.focus({ preventScroll: true });
  return true;
}

/* 关闭即记「看过」并落盘（重看时已是 true，重复写无害）；
   淡出播完再移除 DOM，与其它弹窗同一口径。 */
function closeGestureGuide(){
  if (!guideEl) return false;
  const el = guideEl;
  guideEl = null;
  clearTimeout(guideTimer);
  el.classList.remove('show');
  setTimeout(() => el.remove(), 200);
  if (!settings.gestureGuideSeen){
    settings.gestureGuideSeen = true;
    saveSettings(true);
  }
  if (guideReturnFocus && document.contains(guideReturnFocus)){
    guideReturnFocus.focus({ preventScroll: true });
  }
  guideReturnFocus = null;
  return true;
}

/* 首次展开才弹：收起态弹了也看不见。dock.setOpen(true) 落定
   后调用，延迟 450ms 等展开弹簧跑完再淡入，不和面板动画
   抢帧；期间又收起/已看过则不弹。 */
function maybeShowGestureGuide(){
  if (guideEl || settings.gestureGuideSeen) return false;
  if (typeof openState !== 'undefined' && !openState) return false;
  clearTimeout(guideTimer);
  guideTimer = setTimeout(() => {
    if (!settings.gestureGuideSeen
      && (typeof openState === 'undefined' || openState)) openGestureGuide();
  }, 450);
  return true;
}

/* 设置页「帮助与诊断」按钮（与 settings-data 的委托并存，
   各认自己的 data-act，互不干扰） */
const perfGuideSettingsView = document.getElementById('settingsView');
if (perfGuideSettingsView){
  perfGuideSettingsView.addEventListener('click', e => {
    const act = e.target.closest && e.target.closest('[data-act]');
    if (!act || act.disabled) return;
    const a = act.dataset.act;
    if (a === 'gesture-guide') openGestureGuide();
    else if (a === 'perf-auto') perfRunAuto();
    else if (a === 'perf-manual') perfToggleManual(false);
    else if (a === 'perf-copy') perfCopyResult();
    else if (a === 'perf-save') perfSaveResult();
  });
}
/* 快捷键开始采集后打开设置，按钮/状态要反映采集中 */
const perfGuideSettingsBtn = document.getElementById('settingsBtn');
if (perfGuideSettingsBtn){
  perfGuideSettingsBtn.addEventListener('click', updatePerfUI);
}

/* 检查脚本与调试入口（纯函数 + 采集开关，不常驻） */
window.NexyPerf = {
  summarize: perfSummarize, formatReport: perfFormatReport,
  start: perfStart, stop: perfStop, toggleManual: perfToggleManual,
  runAuto: perfRunAuto, last: () => perfLast, capturing: () => !!perfCap,
};
window.NexyGuide = {
  open: openGestureGuide, close: closeGestureGuide,
  maybeShow: maybeShowGestureGuide, isOpen: () => !!guideEl,
};

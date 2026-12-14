/* ============================================================
   Dock open/close
   ============================================================ */
const dock = document.getElementById('dock');
/* 网页预览缩放：500/260 几何不变，只等比塞进手机视口，左右不切 */
function fitWebPreview(){
  if (!document.documentElement.classList.contains('web-preview')) return;
  const board = dock.classList.contains('board-open');
  const w = board ? 1120 : dock.classList.contains('detail-open') ? 500 : 260;
  const h = board ? 720 : 400;
  const scale = Math.min(1, (window.innerWidth - 16) / w, (window.innerHeight - 16) / h);
  const tf = `translate(-50%,-50%) scale(${Math.max(scale, 0.1)})`;
  if (dock.style.transform !== tf) dock.style.transform = tf; /* 同值不重写，防整表重栅格闪 */
}
window.addEventListener('resize', fitWebPreview);
let dockAnimTimer = 0;
let openState = false;   /* 幂等：状态未变时不重复调用 Rust，避免振荡 */

/* 展开/收起时序（2026-12-12 真机修复）：窗口几何只在动画前/后各改一次，
   动画全程纯 transform。旧版展开先切 .open 后 resize（面板宽随窗口跳变、
   transition 中途改目标）、收起 CSS 位移 + Rust 逐帧移窗双重运动，
   是真机卡顿/闪烁/延迟的主因。rail 恒贴窗口右缘，resize 时不跳位。 */
let dockGen = 0;
const nextFrame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
async function setOpen(v){
  if (openState === v){
    /* 状态自愈：openState 与 DOM 脱节时（唤醒/显示变化后）按目标态补类，
       不再 early-return 让面板永远不可见（2026-12-13 真机不见了） */
    dock.classList.toggle('open', v);
    return;
  }
  openState = v;
  const gen = ++dockGen;
  closeStatusPop();
  if (v){
    /* 先把窗口一次扩到 260（面板仍收起态 translateX+opacity0、rail 贴右缘），
       落定后下一帧再加 .open 跑弹簧，transition 目标全程不变。 */
    if (window.LiteNote && window.LiteNote.IS_TAURI){
      try { await window.LiteNote.win.expand(); } catch (err) { window.__err.push('expand failed: ' + err); }
      if (gen !== dockGen || !openState) return;
      await nextFrame();
      if (gen !== dockGen || !openState) return;
    }
    dock.classList.add('animating');
    clearTimeout(dockAnimTimer);
    dockAnimTimer = setTimeout(() => dock.classList.remove('animating'), 500);
    dock.classList.add('open');
    /* 批次3：首次展开弹手势示意（看过不再弹，函数内自判） */
    if (typeof maybeShowGestureGuide === 'function') maybeShowGestureGuide();
    if (composerEl.classList.contains('open')){
      requestAnimationFrame(() => document.getElementById('addInput').focus({preventScroll:true}));
    }
  } else {
    cancelAutoCollapse();
    closeViewMenu();
    closeCandPop();
    closeGmenu();
    /* 详情开着直接瞬时清掉，不等浮卡缩回+恢复宽两段 resize 再收面板 */
    if (typeof boardOpen !== 'undefined' && boardOpen) closeBoard();
    if (detailId || dock.classList.contains('detail-open')){
      detailGen++; detailClosing = false; detailId = null;
      detailView.classList.remove('open');
      dock.classList.remove('detail-open'); fitWebPreview(); render();
    }
    dock.classList.add('animating');
    clearTimeout(dockAnimTimer);
    dockAnimTimer = setTimeout(() => dock.classList.remove('animating'), 320);
    dock.classList.remove('open'); /* 面板纯 transform 滑出 250ms，窗口不动 */
    if (window.LiteNote && window.LiteNote.IS_TAURI){
      const collapseStartedAt = Date.now();
      await new Promise(r => setTimeout(r, 270));
      if (gen !== dockGen || openState) return; /* 期间又展开，不再缩窗 */
      try { await window.LiteNote.win.collapse(); } catch (err) { window.__err.push('collapse failed: ' + err); }
      setTimeout(() => {
        if (!openState && lastMouseEnterAt > collapseStartedAt) setOpen(true);
      }, 400);
    }
  }
}
/* 窄条：悬停 80ms 或点击展开 */
let railTimer = 0;
const railEl = document.getElementById('rail');
railEl.addEventListener('mouseenter', () => {
  clearTimeout(railTimer);
  railTimer = setTimeout(() => setOpen(true), 80);
});
railEl.addEventListener('mouseleave', () => clearTimeout(railTimer));
railEl.addEventListener('click', () => { clearTimeout(railTimer); setOpen(true); });
/* ============================================================
   自动收起：鼠标离开整个窗口 500ms 后收起，移回则取消。
   保护：编辑中、3 秒内刚打过字、有弹窗打开
   （状态小弹窗/日历/删除确认/组菜单）、拖拽/按下鼠标时不收起。
   Esc 与托盘菜单仍可收起（备用）。
   ============================================================ */
let autoCollapseTimer = 0, mouseOutside = false, pointerDown = false;
let lastMouseEnterAt = 0; /* 最近一次 mouseenter 的时间戳，供收起复核判断“鼠标是否在滑块期间回来” */
document.addEventListener('mousedown', () => { pointerDown = true; }, true);
document.addEventListener('mouseup', () => { pointerDown = false; }, true);
/* pointerDown 卡住的 bug：标题栏拖窗口时在窗外松手，document 收不到 mouseup，
   pointerDown 永远 true → 自动收起被永久挡住。以下三处兜底清零：
   pointercancel、窗口失焦、鼠标重新进入窗口（此时旧拖拽必然已结束，
   新按下会重新经 mousedown 置 true，不会误清正在进行的拖拽）。 */
document.addEventListener('pointercancel', () => { pointerDown = false; }, true);
window.addEventListener('blur', () => { pointerDown = false; });
function cancelAutoCollapse(){ if (autoCollapseTimer){ clearTimeout(autoCollapseTimer); autoCollapseTimer = 0; } }
function autoCollapseBlocked(){
  if (detailNoteEditing || detailTitleEditing) return true;
  /* 焦点本身不再挡收起（鼠标离开时输入框已失焦，见 armAutoCollapse）；
     只有 3 秒内刚打过字才挡：刚输完就收起会打断连续输入 */
  if (Date.now() - lastTypingAt < 3000) return true;
  /* 发送高亮 600ms 内不收起：键盘添加时鼠标可能已在窗外（lastTypingAt 已超 3 秒），
     没这道 guard，500ms 收起会把高亮截断、用户看不到发送反馈 */
  if (Date.now() - lastSendAt < 700) return true;
  /* 浮层若已被重绘销毁（元素已脱离文档），视为已关闭：
     状态弹窗挂在任务行里、日历挂在详情卡片里、删除确认挂在行/详情里，
     列表或详情一重绘（innerHTML 重建）就会销毁元素、但变量还指着它，
     不清掉会自动收起被永久挡住。 */
  if (popEl && !popEl.isConnected) popEl = null;
  if (calPopEl && !calPopEl.isConnected){ calPopEl = null; calTaskId = null; calSubIdx = -1; }
  if (confirmPopEl && !confirmPopEl.isConnected) confirmPopEl = null;
  if (popEl || calPopEl || confirmPopEl) return true;
  if (document.querySelector('.view-menu.show') || document.querySelector('.cand-pop.show')) return true;
  if (document.querySelector('.gesture-guide.show')) return true; /* 手势示意看着时不自动收起 */
  if (typeof boardOpen !== 'undefined' && boardOpen) return true; /* 看板看着时不自动收起 */
  if (document.getElementById('panel').classList.contains('show-settings')) return true;
  if (pointerDown) return true; /* 正在拖窗口/拖排序/框选文字 */
  if (document.querySelector('.gmenu.show')) return true;
  return false;
}
/* 打字计时：任何输入框/备注的输入都刷新 lastTypingAt */
document.addEventListener('input', e => {
  if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) lastTypingAt = Date.now();
}, true);
function scheduleAutoCollapse(delay){
  cancelAutoCollapse();
  autoCollapseTimer = setTimeout(() => {
    autoCollapseTimer = 0;
    if (!mouseOutside || !openState) return;
    if (autoCollapseBlocked()){
      /* 仍在编辑/弹窗/拖拽：1.5s 后再检，不设上限——鼠标在外就一直挂着，
         修掉“10 次后彻底放弃”的 bug */
      scheduleAutoCollapse(1500);
      return;
    }
    setOpen(false);
  }, delay || 500);
}
function armAutoCollapse(){
  if (mouseOutside) return;
  mouseOutside = true;
  /* 鼠标离开时让输入框失焦：焦点本身不再挡收起 */
  const ae = document.activeElement;
  if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) ae.blur();
  if (openState) scheduleAutoCollapse(500);
}
function disarmAutoCollapse(){ mouseOutside = false; lastMouseEnterAt = Date.now(); pointerDown = false; cancelAutoCollapse(); }
document.documentElement.addEventListener('mouseleave', armAutoCollapse);
document.documentElement.addEventListener('mouseenter', disarmAutoCollapse);
document.addEventListener('mouseout', e => { if (!e.relatedTarget) armAutoCollapse(); });


document.addEventListener('keydown', e => {
  if (e.key === 'Escape'){
    /* Esc 优先级：手势示意 → 状态小弹窗 → 日历 → 删除确认 → 候选浮层 → 视图菜单 → 详情 → 设置页 → 添加栏收起 → 收起。
       状态弹窗的处理器在后注册：这里先关弹窗并 return，后面的处理器
       见 popEl 已空会直接返回，一次 Esc 只关一层。 */
    if (typeof closeGestureGuide === 'function' && closeGestureGuide()) return;
    if (popEl){ closeStatusPop(); return; }
    if (calPopEl){ closeCalPop(); return; }
    if (confirmPopEl){ closeConfirmPop(); return; }
    if (typeof parentPickerOpen !== 'undefined' && parentPickerOpen){
      const draft = pickerDraft; closeParentPicker(draft); setComposerSubParent(null); return;
    }
    if (typeof composerSubParentId !== 'undefined' && composerSubParentId && composerEl.classList.contains('open')){
      setComposerSubParent(null); closeCandPop(); return;
    }
    if (candPopEl && candPopEl.classList.contains('show')){ closeCandPop(); return; }
    if (gmenuEl){ closeGmenu(); return; } /* 选组小菜单：之前 Esc 链里漏了它，Esc 会跳过它直接缩添加栏 */
    if (viewMenuEl && viewMenuEl.classList.contains('show')){ closeViewMenu(); return; }
    if (detailId){ closeDetail(); return; }
    if (typeof boardOpen !== 'undefined' && boardOpen){ closeBoard(); return; }
    if (document.getElementById('panel').classList.contains('show-settings')){ closeSettings(); return; }
    /* 添加栏开着：先缩回圆钮，再按 Esc 才收起面板 */
    if (composerEl.classList.contains('open')){ setComposerOpen(false); return; }
    setOpen(false);
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'g'){
    e.preventDefault();
    document.body.classList.toggle('show-grid');
    settings.grid = document.body.classList.contains('show-grid');
    saveSettings(); syncSettingsUI();
  }
});
/* 不再"点击外部即收起"：与"可缩放 + 常驻"的产品决策冲突，
   会导致备注编辑时面板被收起。收起改为点击头部按钮或托盘隐藏。 */

/* ============================================================
   窗口缩放（下 / 左下角拖拽调高度；面板宽固定 260，见 1类-11）
   ============================================================ */
(() => {
  /* 面板宽固定 260：详情开着时窗口总宽 500 = 260+8+232，关着时 260；只调高度 */
  const PANEL_W = 260, DETAIL_W = 232, DETAIL_GAP = 8, MIN_H = 260, MAX_H = 900;
  let drag = null;

  document.addEventListener('pointerdown', e => {
    const h = e.target.closest('[data-rz]');
    if (!h) return;
    e.preventDefault();
    e.stopPropagation();

    const dir = h.dataset.rz;
    drag = {
      dir,
      startX: e.screenX,
      startY: e.screenY,
      startW: window.innerWidth,
      startH: window.innerHeight,
    };
    h.setPointerCapture?.(e.pointerId);
    document.body.style.userSelect = 'none';
    document.body.classList.add('win-resizing');
    const cap = document.getElementById('rzCapsule'); if (cap) cap.textContent = Math.round(drag.startH) + ' px';
  });

  let resizeQueued = false;
  document.addEventListener('pointermove', e => {
    if (!drag) return;
    drag.lastScreenY = e.screenY;
    /* 一帧合并：免每 move 发 Tauri IPC + 重写恒定 --panel-w 触发样式失效。 */
    if (resizeQueued) return;
    resizeQueued = true;
    requestAnimationFrame(() => {
      resizeQueued = false;
      if (!drag) return;
      let h = drag.startH;
      if (drag.dir === 'bottom' || drag.dir === 'both'){
        h = drag.startH + (drag.lastScreenY - drag.startY);
      }
      h = Math.max(MIN_H, Math.min(MAX_H, Math.round(h)));
      const cap = document.getElementById('rzCapsule'); if (cap) cap.textContent = h + ' px';
      if (h === drag.h) return; /* 高度没变不发 IPC */
      const w = detailId ? PANEL_W + DETAIL_GAP + DETAIL_W : PANEL_W;
      drag.w = w; drag.h = h; drag.panelW = PANEL_W;
      if (window.LiteNote && window.LiteNote.IS_TAURI){
        window.LiteNote.win.setState(detailId ? 'detail' : 'expanded', h).catch(() => {});
      }
    });
  });

  document.addEventListener('pointerup', () => {
    if (!drag) return;
    drag = null;
    document.body.style.userSelect = '';
    document.body.classList.remove('win-resizing');
    /* 宽固定 260，不再落盘（拖到 520 不落盘的问题随之消除，见 2类-8）；
       高度不落盘（与旧行为一致）。 */
  });
})();

/* ============================================================
   Theme
   ============================================================ */
/* 头部主题按钮已删：主题切换只在设置页（外观 → 主题，跟随系统/日间/夜间） */


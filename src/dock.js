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
    if (window.Nexy && window.Nexy.IS_TAURI){
      try { await window.Nexy.win.expand(); } catch (err) { window.__err.push('expand failed: ' + err); }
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
    if (window.Nexy && window.Nexy.IS_TAURI){
      await new Promise(r => setTimeout(r, 270));
      if (gen !== dockGen || openState) return; /* 期间又展开，不再缩窗 */
      try { await window.Nexy.win.collapse(); } catch (err) { window.__err.push('collapse failed: ' + err); }
    }
  }
}
/* 窄条：单击展开；按住上下拖动 = 移动纵向位置（2026-12-15 用户定，方案 A）。
   不再悬停自动展开：悬停计时会抢在按下之前展开成面板，无法拖动。
   拖动用 screenY 差值（窗口跟随移动时 clientY 会被带着漂，screenY 不会），
   每次移动把 dy（CSS px）交 Rust 改窗口 y（只动纵向、贴右缘、夹在工作区内），
   松手 commit 一次落盘位置比例；没移动就当单击展开。 */
const railEl = document.getElementById('rail');
(() => {
  let railDrag = null; /* { id, startY, lastY, moved } */
  const canMove = () => !!(window.Nexy && window.Nexy.IS_TAURI && window.Nexy.invoke);
  railEl.addEventListener('pointerdown', e => {
    if (e.button !== 0 || openState) return;
    e.preventDefault();
    railDrag = { id: e.pointerId, startY: e.screenY, lastY: e.screenY, moved: false };
    try { railEl.setPointerCapture(e.pointerId); } catch (_) {}
  });
  railEl.addEventListener('pointermove', e => {
    if (!railDrag || e.pointerId !== railDrag.id) return;
    if (!railDrag.moved && Math.abs(e.screenY - railDrag.startY) < 4) return;
    railDrag.moved = true;
    railEl.classList.add('dragging');
    const dy = e.screenY - railDrag.lastY;
    if (!dy) return;
    railDrag.lastY = e.screenY;
    if (canMove()) window.Nexy.invoke('move_rail', { dy, commit: false }).catch(() => {});
  });
  const endRailDrag = e => {
    if (!railDrag || e.pointerId !== railDrag.id) return;
    const d = railDrag; railDrag = null;
    railEl.classList.remove('dragging');
    try { railEl.releasePointerCapture(d.id); } catch (_) {}
    if (d.moved){
      if (canMove()) window.Nexy.invoke('move_rail', { dy: 0, commit: true }).catch(() => {});
      return; /* 拖动结束不触发展开 */
    }
    setOpen(true); /* 没移动 = 单击展开 */
  };
  railEl.addEventListener('pointerup', endRailDrag);
  railEl.addEventListener('pointercancel', endRailDrag);
})();
/* ============================================================
   自动收起：鼠标离开整个窗口 500ms 后收起，移回则取消。
   保护：编辑中、3 秒内刚打过字、有弹窗打开
   （状态小弹窗/日历/删除确认/组菜单）、拖拽/按下鼠标时不收起。
   Esc 与托盘菜单仍可收起（备用）。
   ============================================================ */
let autoCollapseTimer = 0, mouseOutside = false, pointerDown = false;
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
  /* 用户 2026-12-14 定：只有详情打开时不自动收起；其余一律不挡。
     2026-12-16 修订：看板搜索框打字时面板消失——看板开着且正在输入
     （焦点在看板输入框/3 秒内打过字/搜索框有内容）时挡收起。 */
  if (detailId) return true;
  if (typeof boardOpen !== 'undefined' && boardOpen){
    const ae = document.activeElement;
    const boardView = document.getElementById('boardView');
    if (ae && boardView && boardView.contains(ae) &&
        (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) return true;
    if (Date.now() - lastTypingAt < 3000) return true;
    const add = document.getElementById('boardAdd');
    if (add && add.value.trim()) return true;
  }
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
  /* 鼠标离开时让输入框失焦：焦点本身不再挡收起。
     看板开着时不抢焦点，否则搜索框打字中途被 blur。 */
  const ae = document.activeElement;
  if (!(typeof boardOpen !== 'undefined' && boardOpen) &&
      ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) ae.blur();
  if (openState) scheduleAutoCollapse(500);
}
function disarmAutoCollapse(){ mouseOutside = false; pointerDown = false; cancelAutoCollapse(); }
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
      if (window.Nexy && window.Nexy.IS_TAURI){
        window.Nexy.win.setState(detailId ? 'detail' : 'expanded', h).catch(() => {});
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


/* ============================================================
   Nexy 风格小提示：原生 title 是系统黑框，与界面不搭。
   统一把 title 转 data-tip（MutationObserver 覆盖动态渲染），
   悬停 400ms 后显示浅色小提示，fixed 定位防被容器裁剪。
   ============================================================ */
(() => {
  const tip = document.createElement('div');
  tip.className = 'nexy-tip';
  tip.setAttribute('role', 'tooltip');
  document.body.appendChild(tip);
  let timer = 0, current = null;
  const convert = root => {
    const els = root.querySelectorAll ? root.querySelectorAll('[title]') : [];
    els.forEach(el => {
      const t = el.getAttribute('title');
      if (!t) return;
      el.dataset.tip = t;
      el.removeAttribute('title');
      if (!el.getAttribute('aria-label') && el.tagName === 'BUTTON')
        el.setAttribute('aria-label', t);
    });
  };
  convert(document);
  new MutationObserver(muts => {
    for (const m of muts){
      if (m.type === 'attributes' && m.target.getAttribute('title')) convert(m.target.parentNode || document);
      m.addedNodes && m.addedNodes.forEach(n => { if (n.nodeType === 1) convert(n.parentNode || n); });
    }
  }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['title'] });
  const hide = () => { clearTimeout(timer); current = null; tip.classList.remove('show'); };
  document.addEventListener('mouseover', e => {
    const el = e.target.closest && e.target.closest('[data-tip]');
    if (!el || el === current) return;
    hide(); current = el;
    timer = setTimeout(() => {
      if (current !== el) return;
      tip.textContent = el.dataset.tip;
      tip.classList.add('show');
      const r = el.getBoundingClientRect();
      const tw = tip.offsetWidth, th = tip.offsetHeight;
      let x = Math.max(8, Math.min(r.left + r.width / 2 - tw / 2, window.innerWidth - tw - 8));
      let y = r.bottom + 6;
      if (y + th > window.innerHeight - 8) y = r.top - th - 6;
      tip.style.left = x + 'px'; tip.style.top = Math.max(8, y) + 'px';
    }, 400);
  });
  document.addEventListener('mouseout', e => {
    if (current && !current.contains(e.relatedTarget)) hide();
  });
  document.addEventListener('pointerdown', hide, true);
  document.addEventListener('scroll', hide, true);
})();

/* 全屏任意拖动：面板/看板空白区按住拖动整窗（阈值 6px 区分点击）。
   交互元素（按钮/输入/任务行/卡片/滑杆等）不触发，保留原手势。 */
(() => {
  let fd = null;
  const interactive = t => t.closest('button,input,textarea,select,a,.task,.board-card,.sub-row,.seg2,.slider,.sw,.hk,.mini-btn,.icon-btn,.composer,.detail-side,.pop,.view-menu,.cand-pop,.gmenu');
  document.addEventListener('pointerdown', e => {
    if (e.button !== 0 || !openState) return;
    if (!e.target.closest('.panel,.board-view')) return;
    if (interactive(e.target)) return;
    fd = { id: e.pointerId, sx: e.screenX, sy: e.screenY, lx: e.screenX, ly: e.screenY, moved: false };
  }, true);
  document.addEventListener('pointermove', e => {
    if (!fd || e.pointerId !== fd.id) return;
    if (!fd.moved && Math.hypot(e.screenX - fd.sx, e.screenY - fd.sy) < 6) return;
    fd.moved = true;
    const dx = e.screenX - fd.lx, dy = e.screenY - fd.ly;
    fd.lx = e.screenX; fd.ly = e.screenY;
    if ((dx || dy) && window.Nexy && window.Nexy.IS_TAURI)
      window.Nexy.invoke('move_window_free', { dx, dy }).catch(() => {});
  }, true);
  const endFd = e => {
    if (!fd || e.pointerId !== fd.id) return;
    const moved = fd.moved; fd = null;
    if (moved){ e.preventDefault(); e.stopPropagation(); }
  };
  document.addEventListener('pointerup', endFd, true);
  document.addEventListener('pointercancel', endFd, true);
})();

/* 检查更新：Tauri updater 查 GitHub Release latest.json，有新版下载安装并重启 */
document.addEventListener('click', async e => {
  const btn = e.target.closest('[data-act="check-update"]');
  if (!btn) return;
  const state = document.getElementById('updateState');
  if (!(window.Nexy && window.Nexy.IS_TAURI)){ if (state) state.textContent = '网页预览不支持更新'; return; }
  btn.disabled = true;
  if (state) state.textContent = '正在检查…';
  try {
    const upd = await window.Nexy.invoke('plugin:updater|check');
    if (!upd){ if (state) state.textContent = '已是最新版本'; return; }
    if (state) state.textContent = '发现新版本 ' + upd.version + '，正在下载…';
    await window.Nexy.invoke('plugin:updater|download_and_install', { rid: upd.rid });
    if (state) state.textContent = '安装完成，正在重启…';
    await window.Nexy.invoke('plugin:process|restart');
  } catch (err) {
    if (state) state.textContent = '检查失败：' + String(err).slice(0, 60);
  } finally { btn.disabled = false; }
});

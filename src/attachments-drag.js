/* ============================================================
   附件右键菜单
   ============================================================ */
let ctxEl = null;

function closeCtx(){
  if (ctxEl){ ctxEl.remove(); ctxEl = null; }
}

/* 真实绝对路径；没有 path 时返回 ''，调用处判空，不要用假路径 */
function filePath(f){
  return f.path || '';
}

async function copyTextFallback(text){
  if (await window.LiteNote.file.copy(text)) return true;
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand('copy'); ta.remove(); return ok;
  } catch (_) { return false; }
}

/* 右键/长按菜单只有三项（2026-12-12 用户定）：复制文件路径、复制文件名、
   在文件夹中打开。删除不在菜单里，只靠胶囊悬停 ×。 */
function openFileCtx(e, t, f){
  e.preventDefault(); e.stopPropagation();
  closeCtx();
  const menu = document.createElement('div');
  menu.className = 'ctx';
  menu.innerHTML = `
    <button data-act="copy-path">${I.copy}<span>复制文件路径</span></button>
    <button data-act="copy-name">${I.copy}<span>复制文件名</span></button>
    <button data-act="folder" ${(f.missing || !filePath(f)) ? 'disabled' : ''}>${I.folder}<span>在文件夹中打开</span></button>`;
  document.body.appendChild(menu);
  const r = menu.getBoundingClientRect();
  const card = document.querySelector('.detail-card');
  const cr = card ? card.getBoundingClientRect() : { left:6, top:6, right:innerWidth-6, bottom:innerHeight-6 };
  const minX = Math.max(6, cr.left + 6), maxX = Math.min(innerWidth - r.width - 6, cr.right - r.width - 6);
  const minY = Math.max(6, cr.top + 6), maxY = Math.min(innerHeight - r.height - 6, cr.bottom - r.height - 6);
  menu.style.left = Math.max(minX, Math.min(e.clientX, maxX)) + 'px';
  menu.style.top = Math.max(minY, Math.min(e.clientY, maxY)) + 'px';
  ctxEl = menu;
  requestAnimationFrame(() => menu.classList.add('show'));
  menu.addEventListener('click', async ev => {
    const b = ev.target.closest('[data-act]');
    if (!b || b.disabled) return;
    const act = b.dataset.act;
    closeCtx();
    if (act === 'copy-path'){
      const p = filePath(f);
      if (!p){ toast('该附件没有真实路径'); return; }
      toast(await copyTextFallback(p) ? '已复制文件路径' : p);
    } else if (act === 'copy-name'){
      toast(await copyTextFallback(f.name) ? '已复制文件名' : f.name);
    } else if (act === 'folder'){
      if (f.missing){ toast('文件已丢失，无法打开'); return; }
      const p = filePath(f);
      if (!p){ toast('该附件没有真实路径'); return; }
      if (!window.LiteNote.IS_TAURI){ toast('网页预览无法打开文件夹，桌面端可用'); return; }
      const ok = await window.LiteNote.file.reveal(p);
      if (!ok) toast('打开失败');
    }
  });
}

/* 手机长按胶囊出同一菜单（触屏无右键）；长按后抑制随后的 click */
let fileLongTimer = 0, fileLongFiredAt = 0;
detailBody.addEventListener('pointerdown', e => {
  if (e.pointerType === 'mouse') return;
  const pill = e.target.closest('[data-file]');
  if (!pill || e.target.closest('[data-rmfile]')) return;
  clearTimeout(fileLongTimer);
  fileLongTimer = setTimeout(() => {
    const t = detailTask(); if (!t) return;
    const f = t.files[+pill.dataset.file]; if (!f) return;
    fileLongFiredAt = Date.now();
    openFileCtx({ preventDefault(){}, stopPropagation(){}, clientX:e.clientX, clientY:e.clientY }, t, f);
  }, 500);
});
['pointerup','pointercancel','pointermove'].forEach(ev =>
  detailBody.addEventListener(ev, () => clearTimeout(fileLongTimer)));
detailBody.addEventListener('click', e => {
  if (Date.now() - fileLongFiredAt < 400 && e.target.closest('[data-file]')){
    e.stopPropagation(); e.preventDefault();
  }
}, true);

/* ---------- 附件有效性：点击时检测一次，结果缓存在 file.checked ---------- */
/* 选择并关联文件 */
async function addFiles(t){
  const picked = await window.LiteNote.file.pick();
  if (!picked.length) return;

  for (const abs of picked){
    const name = abs.split(/[\\/]/).pop();
    const r = await window.LiteNote.file.stat(abs);
    t.files.push({
      name,
      size: r.exists ? humanSize(r.size) : '—',
      path: abs,
      checked: true,          // 刚选的文件刚 stat 过
      missing: r.missing,
    });
  }
  render();
  persist();
  if (detailId === t.id) renderDetail();
}

let _applyingSnapshotAt = 0; /* 导入/恢复/同步拉取时保留快照的 updatedAt */
function persist(){
  if (window.LiteStore) window.LiteStore.scheduleSave(() => ({ groups, tasks }));
  /* 提醒时刻可能刚被增删改：重排单次定时器（hotkey-remind.js 后加载，
     运行时才调用，typeof 守卫防早期调用）。 */
  if (typeof scheduleReminders === 'function') scheduleReminders();
  /* 0.5.6：数据变更打时间戳，防抖写自动备份 + 同步文件 */
  if (typeof settings !== 'undefined' && settings){
    if (typeof flushStatsDaily === 'function') flushStatsDaily(); /* 删除/变更前先固化当日统计 */
    settings.dataUpdatedAt = _applyingSnapshotAt || Date.now();
    scheduleDataSafety();
  }
}



async function statOnce(t, f){
  if (f.checked) return false;      // 已检测过，不再 stat
  if (!filePath(f)) return false;   // 没有真实路径，无从检测
  f.checked = true;
  const r = await window.LiteNote.file.stat(filePath(f));
  f.missing = r.missing;
  f.size = r.exists ? humanSize(r.size) : (f.size || '—');
  return !!f.missing;
}

function humanSize(n){
  if (!n) return '0 B';
  const u = ['B','KB','MB','GB'];
  let i = 0, v = n;
  while (v >= 1024 && i < u.length - 1){ v /= 1024; i++; }
  return (i === 0 ? v : v.toFixed(1)) + ' ' + u[i];
}



/* 全局拦截右键：否则会弹出 WebView2 自带的"返回/刷新/打印"菜单 */
document.addEventListener('contextmenu', e => {
  e.preventDefault();
}, { capture: true });



document.addEventListener('pointerdown', e => {
  if (ctxEl && !ctxEl.contains(e.target)) closeCtx();
});
window.addEventListener('blur', closeCtx);

/* ============================================================
   Drag & drop — 主任务长按拖动排序（2026-12-12 用户定：六点去掉）
   静止长按约 300ms 整行浮起（放大+阴影+实心底）钉在指针上，
   原位空隙占位，其他行平滑让位，松手滑进空隙落位。
   长按前移动取消：短按开详情、右拖删除、纵移滚动互不冲突。
   manualSort 关时不长按排序。
   ============================================================ */
let _taskDrag = null;
let _taskLongPress = null;
const TASK_LONG_PRESS_MS = 300;

listEl.addEventListener('pointerdown', e => {
  if (e.button > 0 || !settings.manualSort) return;
  const taskEl = e.target.closest && e.target.closest('.task');
  if (!taskEl || taskEl.classList.contains('del-open')) return;
  if (e.target.closest('button, .sub-inline, [data-arch-sub]')) return;
  clearTimeout(_taskLongPress && _taskLongPress.timer);
  const pending = { taskEl, pointerId:e.pointerId,
    startX:e.clientX, startY:e.clientY, lastX:e.clientX, lastY:e.clientY, timer:0 };
  pending.timer = setTimeout(() => {
    if (_taskLongPress !== pending || !taskEl.isConnected) return;
    _taskLongPress = null;
    const sibs = [...taskEl.parentElement.querySelectorAll(':scope > .task')];
    _taskDrag = {
      id: taskEl.dataset.id, taskEl, sibs, pointerId: pending.pointerId,
      fromPos: sibs.indexOf(taskEl), pos: sibs.indexOf(taskEl),
      startY: pending.lastY, lastClientY: pending.lastY, dy: 0, active: true, liftAnim: null, scrollRaf: 0, committed: false,
      rects: sibs.map(el => { const r = el.getBoundingClientRect(); return { top: r.top, height: r.height }; }),
      slotHs: sibs.map(el => el.getBoundingClientRect().height), /* 连续列表无行距 */
    };
    /* 长按已成立：吞掉随后 pointerup/click，绝不顺带开详情；
       右拖删除的候选状态一并取消。 */
    if (typeof _listTapDown !== 'undefined' && _listTapDown) _listTapDown.handled = true;
    if (typeof _suppressListClickUntil !== 'undefined') _suppressListClickUntil = Date.now() + 600;
    if (typeof _delSwipe !== 'undefined') _delSwipe = null;
    taskEl.classList.add('lift');
    sibs.forEach(el => { if (el !== taskEl) el.classList.add('drag-shift'); });
    try { taskEl.setPointerCapture(pending.pointerId); } catch (_) {}
    if (taskEl.animate && animDur(160)){
      _taskDrag.liftAnim = taskEl.animate(
        [{ transform:'scale(1)' }, { transform:'scale(1.02)' }],
        { duration:animDur(160), easing:'cubic-bezier(.22,1,.36,1)', fill:'forwards' });
    } else taskEl.style.transform = 'scale(1.02)';
  }, TASK_LONG_PRESS_MS);
  _taskLongPress = pending;
});

function processTaskDragMove(d){
  if (d.liftAnim){ try { d.liftAnim.cancel(); } catch (_) {} d.liftAnim = null; }
  const lr = listDragBounds(); /* 分层：钳制/自滚在顶栏与添加栏浮层之间 */
  const base = d.rects[d.fromPos];
  /* dy 钳制：行中心不出列表，防自滚累积把行推出裁剪区消失卡住 */
  d.dy = clampDragDy(d.lastClientY - d.startY, base.top, base.height, lr.top, lr.bottom);
  d.taskEl.style.transform = `translateY(${d.dy}px) scale(1.02)`;
  const centerY = base.top + base.height / 2 + d.dy;
  let pos = d.sibs.length;
  for (let i = 0; i < d.rects.length; i++){
    if (centerY < d.rects[i].top + d.rects[i].height / 2){ pos = i; break; }
  }
  if (pos !== d.pos){
    d.pos = pos;
    d.sibs.forEach((el, i) => {
      if (el === d.taskEl) return;
      const sh = dragShiftSlots(i, d.fromPos, pos);
      el.style.transform = sh ? `translateY(${sh * d.slotHs[d.fromPos]}px)` : '';
    });
  }
  /* 边缘自滚帧驱动（不按 pointermove 事件累积）：指针停在边缘也滚，
     每帧固定步进，rects/startY 同步平移，dy 始终由指针坐标推导。 */
  const nearEdge = d.lastClientY < lr.top + 36 ? -1
    : d.lastClientY > lr.bottom - 36 ? 1 : 0;
  if (nearEdge && !d.scrollRaf){
    const step = () => {
      d.scrollRaf = 0;
      if (_taskDrag !== d) return;
      const before = listEl.scrollTop;
      listEl.scrollTop += nearEdge * 6;
      const real = listEl.scrollTop - before;
      if (!real) return;
      d.startY -= real;
      d.rects.forEach(r => { r.top -= real; });
      processTaskDragMove(d);
    };
    d.scrollRaf = requestAnimationFrame(step);
  }
}
window.addEventListener('pointermove', e => {
  if (_taskLongPress && e.pointerId === _taskLongPress.pointerId){
    _taskLongPress.lastX = e.clientX; _taskLongPress.lastY = e.clientY;
    if (Math.hypot(e.clientX - _taskLongPress.startX,
                   e.clientY - _taskLongPress.startY) > 8){
      clearTimeout(_taskLongPress.timer); _taskLongPress = null;
    }
  }
  const d = _taskDrag;
  if (!d || e.pointerId !== d.pointerId) return;
  /* 同步跟手：只写 transform，不 rAF 门控（WebView2 rAF 延迟=不跟手） */
  d.lastClientY = e.clientY;
  processTaskDragMove(d);
});
function endTaskDrag(e){
  if (_taskLongPress && e.pointerId === _taskLongPress.pointerId){
    clearTimeout(_taskLongPress.timer); _taskLongPress = null;
  }
  const d = _taskDrag;
  if (!d || e.pointerId !== d.pointerId) return;
  processTaskDragMove(d);
  if (d.scrollRaf) cancelAnimationFrame(d.scrollRaf);
  _taskDrag = null;
  if (!d.active) return;
  if (d.liftAnim){ try { d.liftAnim.cancel(); } catch (_) {} d.liftAnim = null; }
  if (typeof _listTapDown !== 'undefined' && _listTapDown) _listTapDown.handled = true;
  if (typeof _suppressListClickUntil !== 'undefined') _suppressListClickUntil = Date.now() + 500;
  const commit = () => { if (d.committed) return; d.committed = true;
    /* 必须取消落位动画：fill:forwards 不取消会永久覆盖 style.transform，
       行被钉在偏移处、原位留空白（2026-12-13 真机拖后智能4只见3行） */
    if (d.settleAnim){ try { d.settleAnim.cancel(); } catch (_) {} d.settleAnim = null; }
    /* 按可见行落点重排 tasks：插到落点行之前（pos=末尾则其后） */
    const from = tasks.findIndex(t => t.id === d.id);
    if (from >= 0 && d.pos !== d.fromPos && d.pos !== d.fromPos + 1){
      const [m] = tasks.splice(from, 1);
      if (d.pos >= d.sibs.length){
        const lastId = d.sibs[d.sibs.length - 1].dataset.id;
        tasks.splice(tasks.findIndex(t => t.id === lastId) + 1, 0, m);
      } else {
        tasks.splice(tasks.findIndex(t => t.id === d.sibs[d.pos].dataset.id), 0, m);
      }
      persist();
    }
    d.sibs.forEach(el => { el.classList.remove('drag-shift'); el.style.transform = ''; });
    d.taskEl.classList.remove('lift');
    d.taskEl.style.transform = '';
    rerenderKeepScroll();
  };
  /* 松手落位：浮起行滑进空隙再重渲染 */
  const settleY = dragSettleOffset(d.slotHs, d.fromPos, d.pos);
  const dur = animDur(200);
  if (dur && d.taskEl.animate){
    const anim = d.taskEl.animate(
      [{ transform: `translateY(${d.dy}px) scale(1.02)` },
       { transform: `translateY(${settleY}px) scale(1)` }],
      { duration: dur, easing: 'cubic-bezier(.22,1,.36,1)', fill: 'forwards' });
    d.settleAnim = anim;
    anim.onfinish = commit;
    anim.oncancel = commit;
    /* onfinish 丢失兜底（窗口被遮挡/时间线暂停时 WAAPI 可能永不 finish，
       旧版 transform/lift 残留=拖拽卡住+空位，2026-12-13 真机） */
    setTimeout(commit, dur + 150);
  } else commit();
}
window.addEventListener('pointerup', endTaskDrag);
window.addEventListener('pointercancel', endTaskDrag);
/* 指针捕获被系统收走（节点移动/窗口失活）时落位清理，不卡浮起态 */
window.addEventListener('lostpointercapture', endTaskDrag);
/* 失焦兜底：拖拽中窗口失焦/指针被系统收走时落位清理，不卡死在浮起态 */
window.addEventListener('blur', () => {
  if (_taskLongPress){ clearTimeout(_taskLongPress.timer); _taskLongPress = null; }
  if (_taskDrag) endTaskDrag({ pointerId: _taskDrag.pointerId });
  if (typeof _subDrag !== 'undefined' && _subDrag) endSubDrag({ pointerId: _subDrag.pointerId });
});

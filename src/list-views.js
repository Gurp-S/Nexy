/* ============================================================
   List delegation
   ============================================================ */
/* ============================================================
   视图下拉栏（胶囊入口）
   下拉栏：首行“智能”（回默认视图，带数量），然后是各组（带数量）。
   点组名 = 切换列表到该组。组管理两处都有（2026-12-15 用户定）：
   主界面下拉栏与轻量看板左侧分组栏都可改名/删除/新建；操作按钮悬停、
   选中或聚焦才浮出，常态零额外占位。
   组悬浮子菜单已删除（2026-12-11）：悬停组不再浮出子菜单，点组即切换；
   预测三角 / menu-aim（triSign / pointInTri / hoverGid / aimTri）已一并删除。
   候选浮层（添加栏上方、点候选跳转高亮）是另一个独立功能，不受影响。
   ============================================================ */
const viewMenuEl = document.getElementById('viewMenu');

function openViewMenu(){
  const smartN = smartTasks().length;
  let h = `<div class="vm-hd">视图</div>`;
  h += `<button data-view="smart" aria-selected="${currentView.type === 'smart'}"><span class="dotmark"></span>智能<span class="cnt">${smartN}</span></button>`;
  const counts = groupOpenCounts();
  h += groups.map(g => {
    const n = counts.get(g.id) || 0;
    const sel = currentView.type === 'group' && currentView.gid === g.id;
    const ops =
      `<button type="button" class="vm-op" data-group-rename="${g.id}" title="重命名分组" aria-label="重命名分组 ${esc(g.name)}">${I.edit}</button>` +
      `<button type="button" class="vm-op vm-op-del" data-group-del="${g.id}" title="删除分组" aria-label="删除分组 ${esc(g.name)}">${I.x}</button>`;
    return `<div class="vm-row${sel ? ' sel' : ''}">` +
      `<button type="button" data-gid="${g.id}" aria-selected="${sel}"><span class="dotmark"></span><span class="vm-name">${esc(g.name)}</span><span class="cnt">${n}</span></button>${ops}</div>`;
  }).join('');
  h += `<div class="vm-sep"></div><button data-act="new-group">＋ 新建组</button>`;
  viewMenuEl.innerHTML = h;
  viewMenuEl.hidden = false;
  attachSlideInd(viewMenuEl,'button[data-view],button[data-gid]');
  requestAnimationFrame(() => viewMenuEl.classList.add('show'));
  document.getElementById('viewCapsule').classList.add('open');
}
function closeViewMenu(){
  if (!viewMenuEl) return;
  viewMenuEl.classList.remove('show');
  document.getElementById('viewCapsule').classList.remove('open');
  /* 同 closeCandPop：淡出播完再 hidden，170ms 内重开不隐藏。 */
  setTimeout(() => { if (!viewMenuEl.classList.contains('show')) viewMenuEl.hidden = true; }, 170);
}
function switchView(v){
  closeDetail();
  const same = currentView.type === v.type && currentView.gid === v.gid;
  const apply = () => { currentView = v; if (v.type === 'group') activeGid = v.gid; render(); };
  if (same){ apply(); return; }
  crossfadeSwap(listEl, apply);
}
document.getElementById('viewCapsule').addEventListener('click', e => {
  e.stopPropagation();
  if (viewMenuEl.classList.contains('show')) closeViewMenu();
  else openViewMenu();
});
viewMenuEl.addEventListener('click', e => {
  const smartBtn = e.target.closest('[data-view="smart"]');
  if (smartBtn){ switchView({ type:'smart' }); closeViewMenu(); return; }
  const rn = e.target.closest('[data-group-rename]');
  if (rn){ startRenameGroup(rn.dataset.groupRename); return; }
  const del = e.target.closest('[data-group-del]');
  if (del){
    const g = groups.find(x => x.id === del.dataset.groupDel);
    if (!g) return;
    if (groups.length <= 1){ toast('至少保留一个分组'); return; }
    const moved = tasks.filter(t => t.gid === g.id).length;
    const fallback = groups.find(x => x.id !== g.id);
    openConfirmPop({
      container: document.getElementById('panel'),
      title: '删除「' + g.name + '」？' + (moved ? moved + ' 条任务移入「' + fallback.name + '」' : ''),
      confirmText: '删除',
      onConfirm: () => { closeViewMenu(); deleteGroup(g.id); },
    });
    return;
  }
  const row = e.target.closest('[data-gid]');
  if (row){ switchView({ type:'group', gid: row.dataset.gid }); closeViewMenu(); return; }
  if (e.target.closest('[data-act="new-group"]')){ startNewGroupInMenu(); return; }
});
/* 下拉栏里就地重命名分组：复用新建组的 .gchip-input，回车/失焦提交，Esc 取消 */
function startRenameGroup(id){
  const g = groups.find(x => x.id === id);
  if (!g) return;
  const mainBtn = viewMenuEl.querySelector(`[data-gid="${id}"]`);
  const rowEl = mainBtn && mainBtn.closest('.vm-row');
  if (!rowEl || rowEl.querySelector('.gchip-input')) return;
  rowEl.innerHTML = '';
  const inp = document.createElement('input');
  inp.className = 'gchip-input';
  inp.setAttribute('data-tauri-drag-region', 'false');
  inp.value = g.name;
  inp.maxLength = 12;
  inp.placeholder = '组名';
  rowEl.appendChild(inp);
  inp.focus(); inp.select();
  let done = false;
  const finish = commit => {
    if (done) return; done = true;
    /* 点外面先关菜单再触发 blur：菜单已关不再重开（同新建组） */
    if (!viewMenuEl.classList.contains('show')) return;
    const name = inp.value.trim();
    if (!commit || name === g.name){ openViewMenu(); return; }
    const err = groupNameError(name, id);
    if (err){ toast(err); openViewMenu(); return; }
    closeViewMenu();
    renameGroup(id, name);
    toast('已重命名为「' + name + '」');
  };
  inp.addEventListener('blur', () => finish(true), { once: true });
  inp.addEventListener('keydown', ev => {
    if (ev.key === 'Enter'){ ev.preventDefault(); inp.blur(); }
    if (ev.key === 'Escape'){ ev.preventDefault(); ev.stopPropagation(); finish(false); }
  });
}
/* 下拉栏里新建组：就地输入框，回车/失焦提交并切到新组 */
function startNewGroupInMenu(){
  if (viewMenuEl.querySelector('.gchip-input')) return;
  const btn = viewMenuEl.querySelector('[data-act="new-group"]');
  if (!btn) return;
  const inp = document.createElement('input');
  inp.className = 'gchip-input';
  inp.setAttribute('data-tauri-drag-region', 'false');
  inp.placeholder = '组名';
  inp.maxLength = 12;
  btn.replaceWith(inp);
  inp.focus();
  let done = false;
  const finish = commit => {
    if (done) return; done = true;
    /* 点外面会先 pointerdown 关菜单、随后才 blur：菜单已关不再 reopen */
    if (!viewMenuEl.classList.contains('show')) return;
    const name = inp.value.trim();
    if (!commit || !name){ openViewMenu(); return; }
    const err = groupNameError(name, null);
    if (err){ toast(err); openViewMenu(); return; }
    const g = createGroup(name);
    if (!g){ openViewMenu(); return; }
    closeViewMenu();
    switchView({ type:'group', gid: g.id });
    toast(`已新建组「${g.name}」`);
  };
  inp.addEventListener('blur', () => finish(true), { once: true });
  inp.addEventListener('keydown', ev => {
    if (ev.key === 'Enter'){ ev.preventDefault(); inp.blur(); }
    if (ev.key === 'Escape'){ ev.preventDefault(); ev.stopPropagation(); inp.value = ''; finish(false); }
  });
}
document.addEventListener('pointerdown', e => {
  if (viewMenuEl.classList.contains('show')
      && !viewMenuEl.contains(e.target)
      && !e.target.closest('#viewCapsule')) closeViewMenu();
});

/* 触屏 tap 锁定按下目标（用户 2026-12-12 实证 bug）：添加栏开着时
   点“子任务 n/n”标签，pointerdown 先让输入框失焦、键盘收起、
   预览缩放重排，元素在 pointerup 前移位，浏览器 click 落到共同
   祖先而非标签，怎么点都打不开；点归档子任务（行更大、键盘已收）
   却能打开。改在 pointerup 按按下时记录的目标执行，并抑制随后
   的 click 防双触发。移动超 10px 视为滚动/拖动，不算 tap。 */
let _listTapDown = null;      /* 最近一次按下目标，click 兜底也认它 */
let _suppressListClickUntil = 0;
function listTapDecision(down, up){
  if (!down || !up || down.handled) return null;
  const dist = Math.hypot(up.x - down.x, up.y - down.y);
  const dt = up.at - down.at;
  /* 标签是小目标且常伴随键盘收起/缩放重排，容忍更大漂移与时长；
     父行保持严格，避免滚动起手误开详情。 */
  if (down.kind === 'subtoggle'){
    if (dist > 24 || dt > 1000) return null;
  } else if (dist > 10 || dt > 600) return null;
  return down.kind; /* 以按下目标为准，抬起落点漂移不影响 */
}
/* click 兜底路由（纯函数，check:boot 覆盖）：pointerup 未处理时，
   若 click 落点因重排漂移到父行、但按下的是标签且同一任务，
   仍按标签路由——这是上一轮详情劫持标签的残留路径。 */
function listClickRoute(down, clickTaskId, now){
  if (!down || down.handled) return null;
  if (now - down.at > 1000) return null;
  if (clickTaskId && clickTaskId !== down.id) return null;
  return down.kind;
}
function routeListTap(kind, t, taskEl){
  if (kind === 'subtoggle') return toggleSubExpand(t, taskEl);
  if (kind === 'parent') return handleParentRowClick(t);
  return null;
}
listEl.addEventListener('pointerdown', e => {
  _listTapDown = null;
  if (e.button > 0) return;
  const taskEl = e.target.closest && e.target.closest('.task');
  if (!taskEl) return;
  const subT = e.target.closest('[data-subtoggle]');
  if (subT){
    /* 按下即动（2026-12-12）：旧版等 pointerup，手指停留整段算延迟，
       灰块几百毫秒才消失。标签按下立即翻转，抑制随后 click/pointerup。 */
    const t0 = tasks.find(x => x.id === taskEl.dataset.id);
    _listTapDown = { kind:'subtoggle', id: taskEl.dataset.id,
      x: e.clientX, y: e.clientY, at: Date.now(), handled:true };
    _suppressListClickUntil = Date.now() + 600;
    if (t0) toggleSubExpand(t0, taskEl);
    return;
  }
  if (e.target.closest('button, .sub-inline, [data-arch-sub]')) return;
  _listTapDown = { kind:'parent', id: taskEl.dataset.id,
    x: e.clientX, y: e.clientY, at: Date.now(), handled:false };
  /* 按下即预切换高亮（90ms 淡化起步不等抬手）；拖动/滚动/长按
     判定失败在 pointerup/cancel 回退到 detailId，不误留。 */
  if (detailId && detailId !== taskEl.dataset.id)
    syncSelectedHighlight(taskEl.dataset.id);
});
listEl.addEventListener('pointerup', e => {
  const down = _listTapDown;
  /* pointerdown 已翻转子任务：pointerup 只续抑制 click，绝不二次路由。
     旧版 decision 不看 handled，抬手又翻回去，表现为闪一下立马收起。 */
  if (down && down.handled){
    _suppressListClickUntil = Date.now() + 400;
    return;
  }
  const kind = listTapDecision(down, { x: e.clientX, y: e.clientY, at: Date.now() });
  if (!kind){ syncSelectedHighlight(detailId); return; } /* 预切换回退；保留 _listTapDown 给 click 兜底 */
  const t = tasks.find(x => x.id === down.id);
  if (!t) return;
  down.handled = true;
  _suppressListClickUntil = Date.now() + 400;
  routeListTap(kind, t, listEl.querySelector(`.task[data-id="${t.id}"]`));
});
listEl.addEventListener('pointercancel', () => { _listTapDown = null; syncSelectedHighlight(detailId); });

/* ============================================================
   主待办右拖删除（2026-12-12 用户定）：整行右拖露出左侧「删除」，
   松手吸附打开，再点「删除」才真删；点别处/点本行收回。
   与长按上下拖排序（静止约300ms浮起）、点击开详情（短按）、
   列表竖滚（纵向占优即放弃）互不冲突。只动 transform。
   ============================================================ */
const DEL_REVEAL_W = 64;      /* 露出宽度，与 CSS .task-del-reveal 一致 */
const DEL_SNAP_AT = 36;       /* 松手吸附打开的位移阈值 */
function delSwipeOffset(dx){  /* 超出露出宽后橡皮筋阻尼 */
  if (dx <= 0) return 0;
  return dx <= DEL_REVEAL_W ? dx : DEL_REVEAL_W + (dx - DEL_REVEAL_W) * .25;
}
function closeDelReveal(except){
  listEl.querySelectorAll('.task.del-open').forEach(el => {
    if (el !== except) el.classList.remove('del-open');
  });
}
let _delSwipe = null;
listEl.addEventListener('pointerdown', e => {
  if (e.button > 0) return;
  if (e.target.closest('[data-del-reveal]')) return; /* 点删除本身不收回 */
  const taskEl = e.target.closest && e.target.closest('.task');
  /* 点别处收回已露出的删除；点本行也收回且不顺带开详情 */
  const wasOpen = taskEl && taskEl.classList.contains('del-open');
  closeDelReveal(null);
  if (wasOpen && !e.target.closest('button, .sub-inline')){
    _listTapDown = { kind:'parent', id: taskEl.dataset.id,
      x: e.clientX, y: e.clientY, at: Date.now(), handled:true };
    _suppressListClickUntil = Date.now() + 500;
    return;
  }
  if (!taskEl) return;
  if (e.target.closest('button, .sub-inline, [data-arch-sub]')) return;
  _delSwipe = { taskEl, rowEl: taskEl.querySelector('[data-row]'),
    pointerId: e.pointerId, startX: e.clientX, startY: e.clientY,
    dx: 0, active: false, dead: false };
});
window.addEventListener('pointermove', e => {
  const d = _delSwipe;
  if (!d || e.pointerId !== d.pointerId || d.dead) return;
  const dx = e.clientX - d.startX, dy = e.clientY - d.startY;
  if (!d.active){
    if (Math.abs(dy) > 10 && Math.abs(dy) >= Math.abs(dx)){ d.dead = true; return; }
    if (dx < 10 || dx < Math.abs(dy) * 1.4) return; /* 横向占优才接管 */
    d.active = true;
    d.taskEl.classList.add('swiping');
    try { d.rowEl.setPointerCapture(e.pointerId); } catch (_) {}
  }
  d.dx = dx;
  d.rowEl.style.transform = `translateX(${delSwipeOffset(dx)}px)`;
  e.preventDefault();
});
function endDelSwipe(e){
  const d = _delSwipe;
  if (!d || e.pointerId !== d.pointerId) return;
  _delSwipe = null;
  if (!d.active) return;
  d.taskEl.classList.remove('swiping');
  d.rowEl.style.transform = '';
  if (d.dx >= DEL_SNAP_AT) d.taskEl.classList.add('del-open');
  /* 拖完的 click 不许开详情 */
  if (_listTapDown) _listTapDown.handled = true;
  _suppressListClickUntil = Date.now() + 500;
}
window.addEventListener('pointerup', endDelSwipe);
window.addEventListener('pointercancel', endDelSwipe);
/* 点列表外（详情/顶栏/添加栏等）也收回 */
document.addEventListener('pointerdown', e => {
  if (!listEl.contains(e.target)) closeDelReveal(null);
});


listEl.addEventListener('click', e => {
  if (Date.now() < _suppressListClickUntil) return; /* pointerup tap 已处理 */
  /* 按下目标优先：落点漂移到父行也不许详情劫持标签点击 */
  {
    const clickTaskEl = e.target.closest && e.target.closest('.task');
    const route = listClickRoute(_listTapDown,
      clickTaskEl ? clickTaskEl.dataset.id : null, Date.now());
    if (route){
      const t = tasks.find(x => x.id === _listTapDown.id);
      _listTapDown.handled = true;
      if (t){ routeListTap(route, t, clickTaskEl); return; }
    }
  }
  if (e.target.closest('#archBtn')){ archiveOpen = !archiveOpen; render(); return; }
  if (e.target.closest('#recentBtn')){ recentOpen = !recentOpen; render(); return; }

  const archSub = e.target.closest('[data-arch-sub]');
  if (archSub){
    const parent = tasks.find(x => x.id === archSub.dataset.parent);
    if (parent) restoreArchivedSub(parent, +archSub.dataset.subIndex);
    return;
  }
  const taskEl = e.target.closest('.task');
  if (!taskEl){
    /* 点列表空白处（不在任何行内、不是归档按钮）关闭详情 */
    if (detailId) closeDetail();
    return;
  }
  const t = tasks.find(x => x.id === taskEl.dataset.id);
  if (!t) return;

  /* 子任务入口（小字行右侧）：点一下行内展开/收起，不打开详情 */
  const subT = e.target.closest('[data-subtoggle]');
  if (subT){
    e.stopPropagation();
    toggleSubExpand(t, taskEl);
    return;
  }
  /* 悬停完成按钮（键盘/鼠标可达的非手势入口） */
  const subC = e.target.closest('[data-sub-complete]');
  if (subC){
    e.stopPropagation();
    toggleSub(t, +subC.dataset.subComplete, taskEl);
    return;
  }

  const subPrio = e.target.closest('[data-sub-prio]');
  if (subPrio){ e.stopPropagation(); const s = subtasksOf(t)[+subPrio.dataset.subPrio]; if (s){ recordHistory('子任务「' + s.title + '」改优先级', { key: 'subprio:' + t.id + ':' + subPrio.dataset.subPrio }); s.priority = s.priority === 1 ? 2 : s.priority === 2 ? 3 : 1; persist(); rerenderKeepScroll(); } return; }
  const subDue = e.target.closest('[data-sub-due]');
  if (subDue){ e.stopPropagation(); openCalPop(subDue, t, +subDue.dataset.subDue); return; }
  const subDel = e.target.closest('[data-sub-del]');
  if (subDel){ e.stopPropagation(); const _sd = subtasksOf(t)[+subDel.dataset.subDel]; recordHistory('删除子任务「' + (_sd ? _sd.title : '') + '」'); subtasksOf(t).splice(+subDel.dataset.subDel, 1); persist(); rerenderKeepScroll(); return; }
  if (e.target.closest('.sub-inline')) return; /* 行内子任务区点击不开关详情 */

  /* 右拖露出的「删除」：点一下才真删（右拖露出本身就是第一步确认，
     不再叠确认浮层，用户 2026-12-12 定） */
  const delBtn = e.target.closest('[data-del-reveal]');
  if (delBtn){
    e.stopPropagation();
    deleteTask(t);
    return;
  }

  /* 点击状态圈 → 弹出三项选择 */
  const stBtn = e.target.closest('[data-st]');
  if (stBtn){
    e.stopPropagation();
    openStatusPop(stBtn, t);
    return;
  }

  /* 其余位置点行 → 父任务预览。先退出添加栏子任务模式，避免上下文
     直达残留把预览点击劫持成“添加子任务”（子任务多/满时尤其明显）。 */
  handleParentRowClick(t);
});
/* 退出添加栏子任务模式（目标标签/父任务选择器/残留草稿一并清），
   返回是否原本在子任务模式。点父行/标签前先走这里，保证预览点击
   绝不被添加子任务劫持（用户 2026-12-12 两轮 bug）。 */
function exitComposerSubMode(){
  const wasSubMode = typeof composerSubParentId !== 'undefined'
    && !!(composerSubParentId || parentPickerOpen);
  if (!wasSubMode) return false;
  parentPickerOpen = false;
  pickerDraft = '';
  if (input.value.startsWith('>')) input.value = '';
  setComposerSubParent(null);
  closeCandPop();
  if (composerEl.classList.contains('open')) setComposerOpen(false);
  return true;
}
function handleParentRowClick(t){
  const wasSubMode = exitComposerSubMode();
  /* 本来就在预览这个父任务、只是添加栏残留子任务模式时，
     点行是回到预览，不要顺带把详情关掉。关闭动画中则重新打开。 */
  if (wasSubMode && detailId === t.id && !detailClosing) return true;
  openDetail(t);
  return detailId === t.id && !composerSubParentId && !parentPickerOpen;
}
/* 子任务行键盘完成：行聚焦时回车/空格完成，不依赖右拖手势 */
listEl.addEventListener('keydown', e => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const rowEl = e.target.closest && e.target.closest('[data-sub-row]');
  if (!rowEl || e.target !== rowEl) return;
  const taskEl = rowEl.closest('.task');
  const t = taskEl && tasks.find(x => x.id === taskEl.dataset.id);
  if (!t) return;
  e.preventDefault();
  toggleSub(t, +rowEl.dataset.subRow, taskEl);
});


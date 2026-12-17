/* ============================================================
   状态选择弹层
   ============================================================ */
/* 弹窗根治（2026-12-12）：状态/删除弹窗挂到 #panel 层（不在滚动列表内），
   按锚点在面板坐标系定位并钳制在面板内，顶/底行完整显示不被裁。
   返回几何供自检：{top,right,height,panelH}。 */
function placePopInPanel(pop, anchorEl){
  const panel = document.getElementById('panel');
  if (!panel || !anchorEl) return null;
  panel.appendChild(pop);
  const pr = panel.getBoundingClientRect();
  const ar = anchorEl.getBoundingClientRect();
  const popH = pop.offsetHeight, popW = pop.offsetWidth;
  const margin = 8;
  let top = (ar.top + ar.height / 2) - pr.top - popH / 2;
  top = Math.max(margin, Math.min(top, pr.height - popH - margin));
  let right = pr.right - ar.left + 6;
  right = Math.max(margin, Math.min(right, pr.width - popW - margin));
  pop.style.top = top + 'px';
  pop.style.right = right + 'px';
  pop.style.bottom = 'auto';
  pop.style.transformOrigin = right + popW > pr.width / 2 ? 'right center' : 'left center';
  return { top, right, height: popH, width: popW, panelH: pr.height, panelW: pr.width };
}

let popEl = null;

function closeStatusPop(){
  if (!popEl) return;
  const el = popEl; popEl = null;
  el.classList.remove('show');
  /* 淡出播完再从 DOM 移除，否则关闭动画会被立刻截断（打开是淡入、关闭是瞬消，不对称）。 */
  setTimeout(() => el.remove(), 170);
}

function openStatusPop(anchor, t){
  closeStatusPop();

  const pop = document.createElement('div');
  pop.className = 'st-pop';
  /* 两组选项：状态（待办/进行中/已完成）+ 优先级（无/低/中/高），点选即生效 */
  pop.innerHTML = `
    <div class="st-pop-group">
      <div class="st-pop-label">状态</div>
      <button data-v="pending" aria-selected="${!t.done && t.status==='pending'}">
        <i class="i-pending"></i>未开始<kbd>1</kbd></button>
      <button data-v="ongoing" aria-selected="${!t.done && t.status==='ongoing'}">
        <i class="i-ongoing"></i>进行中<kbd>2</kbd></button>
      <button data-v="done" aria-selected="${t.done}">
        <i class="i-done"></i>已完成<kbd>3</kbd></button>
    </div>
    <div class="st-pop-group">
      <div class="st-pop-label">优先级</div>
      <button data-p="0" aria-selected="${(t.priority || 0) === 0}">
        <i class="i-p0"></i>无</button>
      <button data-p="1" aria-selected="${t.priority === 1}">
        <i class="i-p1"></i>高</button>
      <button data-p="2" aria-selected="${t.priority === 2}">
        <i class="i-p2"></i>中</button>
      <button data-p="3" aria-selected="${t.priority === 3}">
        <i class="i-p3"></i>低</button>
    </div>`;
  popEl = pop;
  placePopInPanel(pop, anchor);
  pop.querySelectorAll('.st-pop-group').forEach(g=>attachSlideInd(g,'button'));
  requestAnimationFrame(() => pop.classList.add('show'));
  pop.addEventListener('click', ev => {
    ev.stopPropagation();
    const b = ev.target.closest('[data-v]');
    if (b){ setState(t, b.dataset.v); closeStatusPop(); return; }
    const pb = ev.target.closest('[data-p]');
    if (!pb) return;
    recordHistory('「' + t.title + '」优先级改为' + (PRIO_LABEL[+pb.dataset.p] || '无'), { key: 'prio:' + t.id });
    t.priority = +pb.dataset.p;
    persist(); render();
    if (detailId === t.id) renderDetail();
    closeStatusPop();
  });
}

/* 重复任务完成生成下一条：原条进归档保留完成者勾，下一条复制
   标题/备注/组/优先级/附件/子任务（重置未完成，子任务 due 随主 due 平移），
   due 按原到期推一档、逾期跳未来不补账（capture-parse nextRepeatDue），
   提醒保留原提前量。只在未完成->完成跃迁时生成，恢复/重开不重复生成。 */
function spawnNextRepeat(t){
  const cap = window.NexyCapture;
  if (!cap || !cap.normalizeRepeat(t.repeat)) return null;
  const todayISO = localISO(new Date());
  const nextDue = cap.nextRepeatDue(t.due, t.repeat, todayISO);
  const dayMs = 86400000;
  const shiftDays = t.due && nextDue
    ? Math.round((new Date(nextDue + 'T00:00:00') - new Date(t.due + 'T00:00:00')) / dayMs) : 0;
  const shiftISO = iso => {
    if (!iso || !shiftDays) return iso || '';
    const d = new Date(iso + 'T00:00:00'); d.setDate(d.getDate() + shiftDays);
    return localISO(d);
  };
  /* 提前量 ≥ 周期时 clamp 到未来（nextRemindAt），不生成即弹/即过期 */
  const remindAt = cap.nextRemindAt ? cap.nextRemindAt(t, nextDue) : 0;
  /* monthly 锚日编码：已有锚日保留；plain monthly 按锚定日编码
     （due 锚定取原 due 日，完成日锚定取今天），1/31->2/28->3/31 不丢锚 */
  const rp = cap.repeatParts ? cap.repeatParts(t.repeat) : null;
  const anchorDay = rp && rp.anchor ? rp.anchor
    : (rp && rp.done ? new Date().getDate()
      : (t.due ? Number(String(t.due).slice(8, 10)) : new Date().getDate()));
  const nextRepeat = cap.encodeMonthlyRepeat
    ? cap.encodeMonthlyRepeat(t.repeat, anchorDay) : t.repeat;
  const next = {
    id: nid(), title: t.title, note: t.note || '', status: 'pending', done: false,
    gid: t.gid, createdAt: Date.now(), due: nextDue,
    priority: t.priority, completedAt: 0, completedBy: 'human',
    source: t.source || 'user', preview: t.preview || '', agentSession: t.agentSession || '',
    subtasks: subtasksOf(t).map(s => ({
      id: nid(), title: s.title, done: false, due: shiftISO(s.due),
      priority: s.priority, completedAt: 0, completedBy: 'human',
    })),
    sequential: !!t.sequential, views: 0, noveltyBonus: 0,
    remindAt, remindedAt: 0, repeat: nextRepeat,
    startAt: shiftISO(t.startAt), snoozeUntil: '', tags: Array.isArray(t.tags) ? t.tags.slice() : [],
    files: (t.files || []).map(f => ({ ...f })),
  };
  const idx = tasks.indexOf(t);
  tasks.splice(idx >= 0 ? idx + 1 : tasks.length, 0, next);
  return next;
}

/* by：完成者，UI 调用默认 human（绿勾）；MCP 将来完成任务传 'agent'（蓝勾） */
function setState(t, v, by){
  const beforeDone = t.done;
  const _curState = t.done ? 'done' : t.status;
  if (_curState !== v)
    recordHistory(v === 'done' ? '完成「' + t.title + '」'
      : v === 'ongoing' ? '「' + t.title + '」改为进行中'
      : (beforeDone ? '恢复「' + t.title + '」' : '「' + t.title + '」改为待办'));
  let spawned = null;

  if (v === 'done'){
    t.done = true;
    if (!t.completedAt) t.completedAt = Date.now();
    t.completedBy = by === 'agent' ? 'agent' : 'human';
    if (!beforeDone) spawned = spawnNextRepeat(t);
  } else {
    t.done = false;
    t.completedAt = 0;
    t.completedBy = 'human';
    t.status = v;
  }

  // 只有"归档/取消归档"会改变分区，需要重排列表；
  // 未开始 ↔ 进行中 只在原地换 class，零重绘
  if (beforeDone !== t.done){
    render();
    persist();
    if (spawned) toast('已生成下一次 · ' + fmtDue(spawned.due), '撤销', undoHistory);
    /* 详情保持打开（任务只是换了分区），同步底部按钮文案与内容 */
    if (detailId === t.id) renderDetail();
    return;
  }

  const taskEl = listEl.querySelector(`.task[data-id="${t.id}"]`);
  if (!taskEl){ persist(); if (detailId === t.id) renderDetail(); return; }
  const dot = taskEl.querySelector('[data-st]');
  dot.className = dotClass(t);
  dot.title = stateLabel(t);
  dot.querySelector('.ring').innerHTML = t.done ? I.checkSmall : '';
  taskEl.classList.toggle('done', t.done);
  persist();
  if (detailId === t.id) renderDetail();

}

document.addEventListener('pointerdown', e => {
  if (popEl && !popEl.contains(e.target) && !e.target.closest('[data-st]')) closeStatusPop();
  if (calPopEl && !calPopEl.contains(e.target) && !e.target.closest('[data-d-due]')) closeCalPop();
  if (confirmPopEl && !confirmPopEl.contains(e.target) && !e.target.closest('[data-del]') && !e.target.closest('[data-d-del]')) closeConfirmPop();
});
document.addEventListener('keydown', e => {
  if (!popEl) return;
  if (e.key === 'Escape'){ closeStatusPop(); return; }
  const b = popEl.querySelector(e.key === '1' ? '[data-v="pending"]' : e.key === '2' ? '[data-v="ongoing"]' : e.key === '3' ? '[data-v="done"]' : '');
  if (b) b.click();
});

/* ============================================================
   删除确认小浮层：与状态弹窗同款视觉（删除/取消两个按钮），
   不再让删除按钮原地变成光秃秃的“确认？”。
   ============================================================ */
let confirmPopEl = null;
function closeConfirmPop(){
  if (!confirmPopEl) return;
  const el = confirmPopEl; confirmPopEl = null;
  el.classList.remove('show');
  setTimeout(() => el.remove(), 170);
}
function openConfirmPop(opts){
  closeConfirmPop();
  const pop = document.createElement('div');
  pop.className = 'confirm-pop' + (opts.inRow ? ' in-row' : '');
  pop.innerHTML = `<div class="cf-t">${opts.title || '删除这个任务？'}</div>` +
    `<div class="cf-btns"><button type="button" class="cf-btn cf-cancel">取消</button>` +
    `<button type="button" class="cf-btn cf-del">${opts.confirmText || '删除'}</button></div>`;
  confirmPopEl = pop;
  if (opts.inRow) placePopInPanel(pop, opts.anchor || opts.container);
  else opts.container.appendChild(pop);
  requestAnimationFrame(() => pop.classList.add('show'));
  pop.addEventListener('click', ev => {
    ev.stopPropagation();
    if (ev.target.closest('.cf-cancel')){ closeConfirmPop(); return; }
    if (ev.target.closest('.cf-del')){ const cb = opts.onConfirm; closeConfirmPop(); cb && cb(); }
  });
  return pop;
}

/* ============================================================
   自定义日历（替代原生 <input type="date">，与软件样式一致）
   纯函数 calCells(year, month) 返回 42 格，周一起始；
   点某天 / 今天 / 清除 → setDue 落盘并关闭。
   ============================================================ */
let calPopEl = null, calYear = 0, calMonth = 0, calTaskId = null, calSubIdx = -1, calField = 'due'; /* calSubIdx>=0 子任务 due；calField due|startAt|snoozeUntil */
function calCells(year, month){
  const first = new Date(year, month, 1);
  const startOffset = (first.getDay() + 6) % 7; /* 周一为首：周日(0)→6 */
  const cells = [];
  for (let i = 0; i < 42; i++){
    const d = new Date(year, month, 1 - startOffset + i);
    cells.push({ y: d.getFullYear(), m: d.getMonth(), d: d.getDate(), out: d.getMonth() !== month });
  }
  return cells;
}
function fmtDue(iso){
  if (!iso) return '无截止日期';
  const p = iso.split('-');
  return `${+p[1]}月${+p[2]}日`;
}
function closeCalPop(){
  if (!calPopEl) return;
  const el = calPopEl; calPopEl = null; calTaskId = null; calSubIdx = -1; calField = 'due';
  el.classList.remove('show');
  setTimeout(() => el.remove(), 170);
}
function setDue(id, iso){
  const t = tasks.find(x => x.id === id); if (!t) return;
  const _fieldName = calField === 'startAt' ? '开始日' : calField === 'snoozeUntil' ? '暂缓至' : '截止';
  recordHistory('「' + t.title + '」' + (calSubIdx >= 0 ? '子任务' : '') +
    (iso ? _fieldName + '改为 ' + fmtDue(iso) : '清除' + _fieldName),
    { key: calField + ':' + id + ':' + calSubIdx });
  if (calSubIdx >= 0){
    const s = subtasksOf(t)[calSubIdx];
    if (s) s.due = iso;
  } else if (calField !== 'due'){
    t[calField] = iso;
  } else {
    /* 改截止日期保持提醒提前量同步：预设档按新 due 重算；
       旧自定义时刻同移天数；清除 due 不清提醒（绝对时刻保留） */
    if (iso && t.remindAt && window.NexyCapture){
      const preset = window.NexyCapture.remindPresetOf(t);
      if (preset !== 'none' && preset !== 'custom'){
        t.remindAt = window.NexyCapture.presetRemindAt(iso, preset);
        t.remindedAt = 0;
      } else if (t.due){
        const oldD = new Date(t.due + 'T00:00:00'), newD = new Date(iso + 'T00:00:00');
        t.remindAt += Math.round((newD - oldD) / 86400000) * 86400000;
        t.remindedAt = 0;
      }
    }
    t.due = iso;
    /* monthly 锚日跟随新 due：改到 29/30/31 编码锚日，改回小日期归 plain */
    if (iso && t.repeat && window.NexyCapture && window.NexyCapture.encodeMonthlyRepeat)
      t.repeat = window.NexyCapture.encodeMonthlyRepeat(t.repeat, Number(iso.slice(8, 10)));
  }
  persist(); renderDetail(); render();
  closeCalPop();
}
function renderCalPop(){
  const pop = calPopEl; if (!pop) return;
  const _t = tasks.find(x => x.id === calTaskId) || null;
  const t = calSubIdx >= 0 ? { due: (_t && subtasksOf(_t)[calSubIdx] || {}).due || '' }
    : (_t ? { due: _t[calField] || '' } : null);
  const today = new Date();
  const cells = calCells(calYear, calMonth);
  pop.innerHTML = `
    <div class="cal-head">
      <button type="button" class="cal-nav" data-cal-nav="-1" title="上月">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M15 6l-6 6 6 6"/></svg></button>
      <span class="cal-title">${calYear}年${calMonth + 1}月</span>
      <button type="button" class="cal-nav" data-cal-nav="1" title="下月">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg></button>
    </div>
    <div class="cal-week"><span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span><span>日</span></div>
    <div class="cal-grid">${cells.map(c => {
      const iso = localISO(new Date(c.y, c.m, c.d));
      const cls = ['cal-day', c.out ? 'out' : '',
        (c.y === today.getFullYear() && c.m === today.getMonth() && c.d === today.getDate()) ? 'today' : '',
        (t && t.due === iso) ? 'sel' : ''].join(' ');
      return `<button type="button" class="${cls}" data-cal-day="${iso}">${c.d}</button>`;
    }).join('')}</div>
    <div class="cal-foot"><button type="button" data-cal-clear>清除</button><button type="button" data-cal-today>今天</button></div>`;
}
function openCalPop(triggerBtn, t, subIdx, field){
  closeCalPop();
  calTaskId = t.id;
  calSubIdx = (typeof subIdx === 'number') ? subIdx : -1;
  calField = (calSubIdx < 0 && (field === 'startAt' || field === 'snoozeUntil')) ? field : 'due';
  const _due = calSubIdx >= 0 ? (subtasksOf(t)[calSubIdx] || {}).due : t[calField];
  const base = _due ? new Date(_due + 'T00:00:00') : new Date();
  calYear = base.getFullYear(); calMonth = base.getMonth();
  const card = document.querySelector('.detail-card');
  const pop = document.createElement('div');
  pop.className = 'cal-pop';
  pop.addEventListener('click', ev => {
    ev.stopPropagation();
    const nav = ev.target.closest('[data-cal-nav]');
    if (nav){
      calMonth += +nav.dataset.calNav;
      if (calMonth < 0){ calMonth = 11; calYear--; }
      if (calMonth > 11){ calMonth = 0; calYear++; }
      renderCalPop(); return;
    }
    const day = ev.target.closest('[data-cal-day]');
    if (day){ setDue(calTaskId, day.dataset.calDay); return; }
    if (ev.target.closest('[data-cal-clear]')){ setDue(calTaskId, ''); return; }
    if (ev.target.closest('[data-cal-today]')){ setDue(calTaskId, localISO(new Date())); return; }
  });
  card.appendChild(pop);
  calPopEl = pop;
  renderCalPop();
  /* 定位：默认在日期按钮下方；下方空间不够时翻到上方 */
  const cr = card.getBoundingClientRect(), tr = triggerBtn.getBoundingClientRect();
  const popH = pop.offsetHeight || 260;
  let top = tr.bottom - cr.top + 6;
  if (top + popH > cr.height - 4) top = Math.max(4, tr.top - cr.top - popH - 6);
  pop.style.top = top + 'px';
  pop.style.left = '12px';
  requestAnimationFrame(() => pop.classList.add('show'));
}


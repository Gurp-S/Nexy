/* ============================================================
   Template
   ============================================================ */
function taskHTML(t, reasonInfoArg, todayStrArg){
  /* A 精修：行只留状态圈、标题、一个最紧急标记、AI 徽标；删除改右拖露出「删除」再点（2026-12-12 用户定），行面无 ×。
     逾期未完成 → 红色“逾期 N 天”（不受 prioShow 控制，始终显示）；
     优先级不再单独占一个小圆点，改由状态圈圆心填充表示。 */
  /* 智能原因小字（用户 2026-12-12 拍板）：只智能列表、标题下第二行，
     无胶囊纯排版；逾期信息并入小字，不再行尾红字重复。
     非智能视图保留行尾逾期红字。 */
  const inSmart = currentView.type === 'smart' && !t.done;
  /* 逾期天数只在非智能视图、未完成且已过期时算；用 UTC 日数差（与 smart-score 同口径），
     render 批量传 todayStr，省掉每行两次 new Date 且避免夏令时 23h 取整成 0 天 */
  let overdueDays = 0;
  if (!inSmart && !t.done && t.due){
    const todayStr = todayStrArg || localISO(new Date());
    if (t.due < todayStr){
      const ymdDays = s => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / 86400000;
      const diff = ymdDays(todayStr) - ymdDays(t.due);
      if (diff > 0) overdueDays = Math.round(diff);
    }
  }
  const marker = (!inSmart && overdueDays > 0)
    ? `<span class="overdue-tag">逾期 ${overdueDays} 天</span>` : '';
  /* 智能列表原因由 smartTasks 批量算好传入（.reasons），不逐行重算；
     未传（最近查看/归档等）才现算。 */
  const reasonInfo = inSmart
    ? (reasonInfoArg !== undefined ? reasonInfoArg : smartReasonInfo(t)) : null;
  /* 小字行左侧永远是父任务自己的智能原因。紧急子任务只参与打分，
     不得覆盖/截断主原因，也不在这里重复子任务标题；子任务信息只由
     右侧“子任务 1/4 >”入口表达（用户 2026-12-12 第三轮修正）。 */
  const _defUntil = (!t.done && typeof deferredUntil === 'function') ? deferredUntil(t) : '';
  const reasonLine = reasonInfo
    ? `<span class="reason-line kind-${reasonInfo.kind}"><span class="reason-dot"></span>${esc(reasonInfo.text)}</span>`
    : (_defUntil ? `<span class="reason-line kind-deferred"><span class="reason-dot"></span>${t.snoozeUntil && t.snoozeUntil >= _defUntil ? '暂缓至' : '开始于'} ${fmtDue(_defUntil)}</span>` : '');
  /* 小字行：左原因（仅智能列表）+ 右子任务入口（见下方子任务区块
     subEntryHTML）。普通分组无原因时，有子任务才出现小字行，
     只放子任务计数入口靠右；无子任务不显示「+ 子任务」（2026-12-12
     用户定：已有左下角加号，卡片内入口多余）。标题行不放子任务按钮。 */
  const subEntry = subEntryHTML(t);
  const metaLine = (reasonLine || subEntry)
    ? `<span class="meta-line">${reasonLine}${subEntry}</span>` : '';

  return `
  <div class="task${t.done?' done':''}${detailId===t.id?' selected':''}${window.kbSelId===t.id?' kb-sel':''}${metaLine?' has-meta':''}${expandedSubs.has(t.id) && subtasksOf(t).length?' has-sub-open':''}" data-id="${t.id}" tabindex="-1">
    ${expandedSubs.has(t.id) && subtasksOf(t).length ? '<i class="sub-gray"><i class="sg-top"></i><i class="sg-mid"></i><i class="sg-bot"></i></i>' : ''}
    <button class="task-del-reveal" data-del-reveal title="删除这个任务" aria-label="删除「${esc(t.title)}」">删除</button>
    <div class="task-row" data-row>

      <div class="task-main">
        <span class="task-title" data-title>${esc(t.title)}</span>
        ${metaLine}
      </div>
      ${marker}
      ${(settings.agentBadge && t.source === 'agent') ? `<span class="agent-badge" title="Agent 创建的任务">AI</span>` : ''}

      <!-- 合并圆圈：圆心=优先级，环=状态；点开弹出状态+优先级两组选项 -->
      <button class="${dotClass(t)}" data-st
              aria-haspopup="true" title="${stateLabel(t)}${t.done ? (completedByOf(t) === 'agent' ? ' · Agent 完成' : ' · 人完成') : ''}${t.priority ? ' · ' + PRIO_LABEL[t.priority] + '优先级' : ''}">
        <span class="ring">${t.done ? I.checkSmall : ''}</span>
      </button>

    </div>
    ${expandedSubs.has(t.id) && subtasksOf(t).length ? subInlineHTML(t) : ''}
  </div>`;
}
/* ============================================================
   子任务区块（2026-12-12 最终方案，用户纠正：不要 Things 小方框，
   当前样式不变——灰块保留；子任务无完成圆圈，无六点，
   右拖行完成消失，长按行上下拖排序；清单内不再有添加输入行，
   添加统一走左下角添加栏三路径；已完成子任务
   进已归档，清单只留未完成。CSS 在 styles-subtask.css“子任务区块”。）
   入口在小字行右侧只显示已有子任务计数 n/n；无子任务不显示
   「+ 子任务」，添加只走左下角三路径。天然顺序明暗不锁定。
   sequential 字段保留兼容，无 UI。
   ============================================================ */
let lastExpandedSubId = null; /* 添加栏上下文直达的次选父任务 */
const _subCloseTimers = new Map(); /* 收起动画定时器：期间再点展开须取消，否则刚展开又被旧定时器收掉 */
function subEntryHTML(t){
  if (!settings.subtasks || t.done) return '';
  const subs = subtasksOf(t);
  const open = expandedSubs.has(t.id);
  if (subs.length){
    return `<button class="sub-entry${open ? ' open' : ''}" data-subtoggle
      title="子任务：点一下${open ? '收起' : '行内展开'}">子任务 ${subDoneCount(t)}/${subs.length}<span class="sub-entry-arr">${I.chev}</span></button>`;
  }
  return '';
}
function subInlineHTML(t){
  const open = openSubtasksOf(t);
  if (!open.length){
    const subs = subtasksOf(t);
    return subs.length
      ? `<div class="sub-inline"><div class="sub-empty">已完成 ${subDoneCount(t)}/${subs.length} · 在已归档恢复</div></div>`
      : '';
  }
  const rows = open.map(({ s, i }, pos) => {
    const later = pos > 0;
    const prio = [1,2,3].includes(+s.priority) ? +s.priority : 2;
    return `<div class="sub-row${later ? ' later' : ''}" data-sub-row="${i}" tabindex="0"
      role="button" aria-label="子任务 ${esc(s.title)}：向右拖动完成，长按后上下拖动排序；聚焦后按回车完成">
      <span class="sub-swipe-bg" aria-hidden="true"><span class="sub-swipe-fill"></span><span class="sub-swipe-label">${I.checkSmall}<span>完成</span></span></span>
      <span class="sub-row-main">
        <span class="sub-title">${esc(s.title)}</span>
        ${prio !== 2 ? `<span class="sub-prio-dot p${prio}" title="${{1:'高',3:'低'}[prio]}优先级"></span>` : ''}
        <span class="sub-spacer"></span>
        <button class="sub-act sub-complete-act" data-sub-complete="${i}" title="完成，进已归档">${I.checkSmall}</button>
        <button class="sub-act p${prio}" data-sub-prio="${i}" title="子任务优先级">${{1:'高',2:'中',3:'低'}[prio]}</button>
        ${s.due ? '' : `<button class="sub-act" data-sub-due="${i}" title="子任务截止日期">日期</button>`}
        <button class="sub-act" data-sub-del="${i}" title="删除子任务">${I.x}</button>
        ${s.due ? `<button class="sub-due-inline" data-sub-due="${i}" title="子任务截止日期">${fmtDue(s.due)}</button>` : ''}
      </span>
    </div>`;
  }).join('');
  return `<div class="sub-inline">${rows}</div>`;
}
/* 归档子任务行：与已归档正常任务同语言——标题左（划线淡色）、
   小字父任务在标题下、绿色对勾圆圈在右（与主任务状态环同列）；
   点整行恢复（用户 2026-12-12） */
function archSubHTML(entry){
  const { parent, sub, index } = entry;
  return `<button class="arch-sub" data-arch-sub data-parent="${parent.id}" data-sub-index="${index}"
    title="恢复到「${esc(parent.title)}」">
    <span class="arch-sub-main">
      <span class="arch-sub-title">${esc(sub.title)}</span>
      <span class="arch-sub-parent">${esc(parent.title)}</span>
    </span>
    <span class="arch-sub-check by-${completedByOf(sub)}" title="${completedByOf(sub) === 'agent' ? 'Agent 完成' : '人完成'}">${I.checkSmall}</span>
  </button>`;
}
function restoreArchivedSub(parent, index){
  const s = subtasksOf(parent)[index];
  if (!s || !s.done) return false;
  recordHistory('恢复子任务「' + s.title + '」');
  s.done = false;
  s.completedAt = 0;
  s.completedBy = 'human';
  expandedSubs.add(parent.id);
  lastExpandedSubId = parent.id;
  persist();
  rerenderKeepScroll();
  if (detailId === parent.id) renderDetail();
  return true;
}
/* 拖动落位纯函数：把 from 处子任务移到 insertAt（0..length，指示线
   位置语义）处，返回新数组，不改原数组。check:boot 覆盖此变换。 */
function reorderSubtasks(list, from, insertAt){
  const arr = list.slice();
  if (from < 0 || from >= arr.length) return arr;
  const to = Math.max(0, Math.min(arr.length, insertAt));
  const [m] = arr.splice(from, 1);
  arr.splice(from < to ? to - 1 : to, 0, m);
  return arr;
}
/* 拖动让位纯函数（check:boot 覆盖）：被拖行从 fromPos 移到插入位 pos
   时，第 index 行应平移几个槽位。被拖行本身返回 0（原位留空隙占位），
   夹在中间的行反向让一个槽位，其余不动。主/子任务拖动共用。 */
function dragShiftSlots(index, fromPos, pos){
  if (index === fromPos) return 0;
  if (fromPos < pos && index > fromPos && index < pos) return -1;
  if (pos < fromPos && index >= pos && index < fromPos) return 1;
  return 0;
}
/* 落位偏移纯函数：被拖行松手时应滑到的 translateY（槽位高数组求和）。 */
function dragSettleOffset(slotHs, fromPos, pos){
  let y = 0;
  if (pos > fromPos) for (let i = fromPos + 1; i < pos; i++) y += slotHs[i] || 0;
  else for (let i = pos; i < fromPos; i++) y -= slotHs[i] || 0;
  return y;
}
/* dy 钳制纯函数（2026-12-12 真机：拖起行消失）：被拖行中心不许出
   列表上下界，防边缘自滚按事件累积 dy 把行推出 overflow 裁剪区，
   推出后指针回移也追不回，表现为消失+卡住。 */
/* 分层后列表全高：拖拽钳制/自滚边界内缩到浮层之间（顶栏 40 =
   --h-head，添加栏区 48 = --h-add + --pad），被拖行不钻到浮层下，
   自滚触发区与分层前一致。 */
function listDragBounds(){
  const lr = listEl.getBoundingClientRect();
  return { top: lr.top + 40, bottom: lr.bottom - 48 };
}
function clampDragDy(dy, rowTop, rowH, listTop, listBottom){
  const min = listTop - rowTop - rowH / 2;
  const max = listBottom - rowTop - rowH / 2;
  return Math.max(min, Math.min(max, dy));
}
/* 规范6：JS 动画曲线与 CSS token 同一份数值，只许引用不许再写字面量 */
const EASE_OUT = 'cubic-bezier(.22,1,.36,1)'; /* = --ease-out */
const EASE_IN = 'cubic-bezier(.4,0,1,1)';     /* = --ease-in */
function animDur(full){
  if (document.body.classList.contains('anim-off')) return 0;
  if (document.body.classList.contains('anim-reduced')) return Math.round(full / 2);
  return full;
}
/* 子任务拖动方向判定（纯函数，check:boot 覆盖）：横向占优且右移
   超过 12px 锁定完成方向，纵向占优锁定排序；完成阈值 48px。
   一旦锁定方向，本次手势不再切换，避免斜拖时完成/排序互相抢。 */
const SUB_COMPLETE_RATIO = 0.7; /* 拖过行宽 70% 才完成（用户要求拖到底） */
const SUB_ROW_W_FALLBACK = 236;
function subCompleteThreshold(rowW){
  return Math.max(48, (rowW || SUB_ROW_W_FALLBACK) * SUB_COMPLETE_RATIO);
}
function subDragDecision(dx, dy, lockedMode, rowW){
  let mode = lockedMode || null;
  if (!mode){
    if (dx > 12 && dx >= Math.abs(dy) * 1.15) mode = 'complete';
    else if (Math.abs(dy) > 4 && Math.abs(dy) >= Math.abs(dx)) mode = 'sort';
  }
  const w = rowW || SUB_ROW_W_FALLBACK;
  return {
    mode,
    complete: mode === 'complete' && dx >= subCompleteThreshold(w),
    progress: mode === 'complete' ? Math.max(0, Math.min(1, dx / w)) : 0,
  };
}
/* 右拖完成渐进露出（纯函数，check:boot 覆盖比例）：绿色底不要一移动
   就整块出现，宽度（scaleX）/不透明度/对勾与“完成”文字显现程度
   全部与右拖距离成比例，拖回同步收回，行宽 70% 阈值达到完整强度。
   只动 transform/opacity（用户 2026-12-12 修正）。 */
function subSwipeStyle(dx, rowW){
  const w = rowW || SUB_ROW_W_FALLBACK;
  /* 绿色底按拖动距离占整行宽度的比例露出：拖 25% 露 25%，
     拖到 70% 阈值才接近全满（scaleX=0.7），拖近行尾才全满。 */
  const progress = Math.max(0, Math.min(1, dx / w));
  const ready = Math.max(0, Math.min(1, progress / SUB_COMPLETE_RATIO));
  return {
    progress,
    fillScaleX: progress,
    fillOpacity: 0.35 + 0.65 * ready,
    labelOpacity: Math.max(0, Math.min(1, (progress - 0.08) / (SUB_COMPLETE_RATIO - 0.08))),
    /* “✓ 完成”中心 = 已露出绿色区中心（露出宽=min(dx,行宽)），
       随拖动动态居中，不钉左也不偏右（用户 2026-12-12） */
    labelCenterX: Math.max(0, Math.min(dx, w)) / 2,
    /* 标题层跟随上限放满行宽：拖到行尾整层移出行外完全消失，
       旧 92% 封顶在右边缘残留残字（用户截图） */
    mainX: Math.max(0, Math.min(dx, w)),
  };
}
/* 右拖完成滑出计划（纯函数，check:boot 覆盖）：整行（含绿色完成底
   与标题）一起向右滑出并淡出，动画后由 toggleSub 重渲染移除。
   旧实现只滑 .sub-row-main，绿色底是兄弟元素留在原地整行残留
   （用户 2026-12-12 截图），故行本身必须动。 */
function subSwipeOutPlan(){
  return { rowTransform: 'translateX(110%)', rowOpacity: '0',
           mainTransform: 'translateX(110%)', mainOpacity: '0' };
}
function applySubSwipe(d, dx){
  if (!d || !d.swipeFill) return;
  const s = subSwipeStyle(dx, d.rowW);
  d.swipeFill.style.transform = `scaleX(${s.fillScaleX})`;
  d.swipeFill.style.opacity = String(s.fillOpacity);
  if (d.swipeLabel){
    d.swipeLabel.style.opacity = String(s.labelOpacity);
    d.swipeLabel.style.transform =
      `translateX(${s.labelCenterX - (d.swipeLabelW || 0) / 2}px)`; /* 宽 begin 时量一次，免逐 move 强制布局 */
  }
}
/* 子任务拖动（2026-12-12 用户定：六点去掉，与主待办一致）：
   静止长按约 300ms 浮起上下拖排序；长按前横向右拖仍完成；
   长按前纵移取消，交给列表滚动。只动 transform/opacity。 */
let _subDrag = null;
let _subLongPress = null;
const SUB_LONG_PRESS_MS = 300;
function beginSubDrag(taskEl, rowEl, pointerId, clientX, clientY, captureEl){
  const t = tasks.find(x => x.id === taskEl.dataset.id);
  if (!t) return;
  const rowEls = [...taskEl.querySelectorAll('[data-sub-row]')];
  _subDrag = {
    t, taskEl, rowEl, mainEl: rowEl.querySelector('.sub-row-main') || rowEl,
    swipeFill: rowEl.querySelector('.sub-swipe-fill'),
    swipeLabel: rowEl.querySelector('.sub-swipe-label'),
    rowEls, pointerId, mode: null, fromPos: rowEls.indexOf(rowEl),
    from: +rowEl.dataset.subRow, insertAt: +rowEl.dataset.subRow,
    startX: clientX, startY: clientY, dx: 0, dy: 0, active: false,
    swipeLabelW: 0, lastClientY: clientY, dropPos: -1, committed: false,
    rowW: rowEl.getBoundingClientRect().width || SUB_ROW_W_FALLBACK,
    rects: rowEls.map(el => { const r = el.getBoundingClientRect(); return { top: r.top, height: r.height }; }),
    slotHs: rowEls.map(el => el.getBoundingClientRect().height), /* 连续列表无行距 */
  };
  if (_subDrag.swipeLabel) _subDrag.swipeLabelW = _subDrag.swipeLabel.offsetWidth;
  try { (captureEl || rowEl).setPointerCapture(pointerId); } catch (_) {}
}
function startSubDrag(e){
  if (e.button > 0) return;
  const rowEl = e.target.closest('[data-sub-row]');
  if (!rowEl || e.target.closest('button')) return;
  const taskEl = rowEl.closest('.task');
  if (!taskEl) return;
  clearTimeout(_subLongPress && _subLongPress.timer);
  const pending = { taskEl, rowEl, pointerId:e.pointerId,
    startX:e.clientX, startY:e.clientY, lastX:e.clientX, lastY:e.clientY, timer:0 };
  pending.timer = setTimeout(() => {
    if (_subLongPress !== pending) return;
    _subLongPress = null;
    beginSubDrag(taskEl, rowEl, pending.pointerId, pending.lastX, pending.lastY, rowEl);
    if (!_subDrag) return;
    _subDrag.mode = 'sort';
    _subDrag.active = true;
    rowEl.classList.add('dragging', 'lift');
    if (rowEl.animate && animDur(160)){
      _subDrag.liftAnim = rowEl.animate(
        [{ transform:'scale(1)' }, { transform:'scale(1.03)' }],
        { duration:animDur(160), easing:EASE_OUT, fill:'forwards' });
    } else rowEl.style.transform = 'scale(1.03)';
  }, SUB_LONG_PRESS_MS);
  _subLongPress = pending;
}
function moveSubDrag(e){
  if (_subLongPress && e.pointerId === _subLongPress.pointerId){
    const p = _subLongPress;
    p.lastX = e.clientX; p.lastY = e.clientY;
    const dx = e.clientX - p.startX, dy = e.clientY - p.startY;
    if (dx > 12 && dx >= Math.abs(dy) * 1.15){
      /* 长按前右拖：完成手势立即接管，不等长按 */
      clearTimeout(p.timer); _subLongPress = null;
      beginSubDrag(p.taskEl, p.rowEl, p.pointerId, p.startX, p.startY, p.rowEl);
    } else if (Math.hypot(dx, dy) > 8){
      clearTimeout(p.timer); _subLongPress = null; return; /* 纵移交给滚动 */
    } else return;
  }
  const d = _subDrag;
  if (!d || e.pointerId !== d.pointerId) return;
  d.dx = e.clientX - d.startX;
  d.dy = e.clientY - d.startY;
  d.lastClientY = e.clientY;
  /* 同步跟手：只写 transform，不 rAF 门控（同主任务，防不跟手） */
  processSubDragMove(d);
}
function processSubDragMove(d){
  if (d.liftAnim){ try { d.liftAnim.cancel(); } catch (_) {} d.liftAnim = null; }
  const decision = subDragDecision(d.dx, d.dy, d.mode, d.rowW);
  if (!decision.mode) return;
  const modeChanged = d.mode !== decision.mode;
  d.mode = decision.mode;
  d.active = true;
  if (modeChanged){
    d.rowEl.classList.add('dragging');
    d.rowEl.classList.toggle('swipe-complete', d.mode === 'complete');
  }
  d.rowEl.classList.toggle('swipe-ready', decision.complete);
  if (d.mode === 'complete'){
    d.rowEl.classList.remove('lift');
    d.rowEl.style.transform = '';
    d.rowEls.forEach(el => { el.classList.remove('drag-shift'); el.style.transform = ''; });
    const x = subSwipeStyle(d.dx, d.rowW).mainX; /* 拖到行尾整层移出，不残片 */
    d.mainEl.style.transform = `translateX(${x}px)`;
    d.mainEl.style.opacity = String(1 - decision.progress * 0.25);
    applySubSwipe(d, d.dx); /* 绿色完成底随拖动距离渐进露出/收回 */
    if (d.dropPos !== -1){
      d.dropPos = -1;
      d.rowEls.forEach(el => el.classList.remove('drop-before', 'drop-after'));
    }
    return;
  }
  /* 固定浮起：整行抬离列表（放大+阴影+实心底）钉在指针上跟随，
     原位空隙即占位；不再半透明贴在列表里滑（用户 2026-12-12）。 */
  d.rowEl.classList.add('lift');
  const lr2 = listDragBounds();
  const base2 = d.rects[d.fromPos] || { top: d.startY, height: 29 };
  d.dy = clampDragDy(d.dy, base2.top, base2.height, lr2.top, lr2.bottom);
  d.rowEl.style.transform = `translateY(${d.dy}px) scale(1.03)`;
  d.mainEl.style.transform = '';
  if (d.mainEl.style.opacity) d.mainEl.style.opacity = '';
  applySubSwipe(d, 0); /* 排序方向不露绿色完成底 */
  /* 落点映射回 subtasks 原下标（已完成子任务不在清单，行下标不连续） */
  let pos = d.rowEls.length;
  for (let i = 0; i < d.rects.length; i++){
    if (d.lastClientY < d.rects[i].top + d.rects[i].height / 2){ pos = i; break; }
  }
  d.insertAt = pos < d.rowEls.length
    ? +d.rowEls[pos].dataset.subRow
    : +d.rowEls[d.rowEls.length - 1].dataset.subRow + 1;
  if (pos !== d.dropPos){
    d.dropPos = pos;
    /* 其他行平滑让位：夹在原位与落点之间的行反向平移一个槽位，
       空隙随落点移动，不再只画一条指示线。 */
    d.rowEls.forEach((el, i) => {
      const sh = dragShiftSlots(i, d.fromPos, pos);
      el.classList.toggle('drag-shift', sh !== 0);
      el.style.transform = sh ? `translateY(${sh * (d.slotHs[d.fromPos] || 29)}px)` : '';
    });
  }
}
function endSubDrag(e){
  if (_subLongPress && e.pointerId === _subLongPress.pointerId){
    clearTimeout(_subLongPress.timer); _subLongPress = null;
  }
  const d = _subDrag;
  if (!d || e.pointerId !== d.pointerId) return;
  processSubDragMove(d); /* 松手落点以最后坐标为准 */
  _subDrag = null;
  if (!d.active){ d.rowEl.classList.remove('dragging'); return; }
  if (d.mode === 'complete'){
    if (subDragDecision(d.dx, d.dy, d.mode, d.rowW).complete){
      /* 越过行宽 70% 松手：绿色底补满完整强度，整行（含绿色底/标题）一起向右滑出淡出，动画后重渲染移除，不残留 */
      d.rowEl.classList.add('swipe-settling');
      applySubSwipe(d, d.rowW); /* 松手滑出时绿色补满整行 */
      const plan = subSwipeOutPlan();
      d.rowEl.classList.add('swipe-out-row');
      d.rowEl.style.transform = plan.rowTransform;
      d.rowEl.style.opacity = plan.rowOpacity;
      d.mainEl.classList.add('swipe-out');
      d.mainEl.style.transform = plan.mainTransform;
      d.mainEl.style.opacity = plan.mainOpacity;
      const wait = document.body.classList.contains('anim-off') ? 0
        : document.body.classList.contains('anim-reduced') ? 120 : 240;
      setTimeout(() => toggleSub(d.t, d.from, d.taskEl, true), wait);
    } else {
      /* 未越阈值：弹回原位，绿色底同步渐进收回消失 */
      d.rowEl.classList.add('swipe-settling');
      applySubSwipe(d, 0);
      d.mainEl.classList.add('swipe-back');
      d.mainEl.style.transform = '';
      d.mainEl.style.opacity = '';
      setTimeout(() => {
        d.rowEl.classList.remove('dragging', 'swipe-complete', 'swipe-ready', 'swipe-settling');
        d.mainEl.classList.remove('swipe-back');
        if (d.swipeFill){ d.swipeFill.style.transform = ''; d.swipeFill.style.opacity = ''; }
        if (d.swipeLabel){ d.swipeLabel.style.transform = ''; d.swipeLabel.style.opacity = ''; }
      }, document.body.classList.contains('anim-off') ? 0 : 220);
    }
    return;
  }
  d.mainEl.style.transform = '';
  d.mainEl.style.opacity = '';
  const commitSort = () => { if (d.committed) return; d.committed = true;
    if (d.settleAnim){ try { d.settleAnim.cancel(); } catch (_) {} d.settleAnim = null; } /* fill:forwards 不取消会钉住行留空白，同主任务 */
    const next = reorderSubtasks(subtasksOf(d.t), d.from, d.insertAt);
    if (next.some((x, i) => x !== subtasksOf(d.t)[i])){
      d.t.subtasks = next;
      persist();
    }
    rerenderKeepScroll();
  };
  /* 松手落位：浮起行滑进空隙再重渲染，不瞬移。 */
  const settleY = dragSettleOffset(d.slotHs, d.fromPos, d.dropPos < 0 ? d.fromPos : d.dropPos);
  const dur = animDur(200);
  if (dur && d.rowEl.animate){
    const anim = d.rowEl.animate(
      [{ transform: `translateY(${d.dy}px) scale(1.03)` },
       { transform: `translateY(${settleY}px) scale(1)` }],
      { duration: dur, easing: EASE_OUT, fill: 'forwards' });
    d.settleAnim = anim;
    anim.onfinish = commitSort;
    anim.oncancel = commitSort;
    setTimeout(commitSort, dur + 150); /* onfinish 丢失兜底，同主任务 */
  } else commitSort();
}
/* 预览种子子任务（仅网页预览）：全无子任务且未补过时给第一个智能
   任务补 4 个并展开。已完成种子按新规则进已归档，清单只剩 3 条，
   计数仍 1/4。标记位防重复补；桌面不走此路。 */
function seedPreviewSubtasks(){
  if (!document.documentElement.classList.contains('web-preview')) return;
  try {
    if (localStorage.getItem('nexy-preview-sub-seed-v1')) return;
    localStorage.setItem('nexy-preview-sub-seed-v1', '1');
  } catch (_) { return; }
  if (tasks.some(t => subtasksOf(t).length)) return;
  const smart = (typeof smartTasks === 'function') ? smartTasks() : [];
  const target = smart[0] || tasks.find(t => !t.done);
  if (!target) return;
  target.subtasks = [
    { id: nid(), title: '整理现有问题', done: true, due: '', priority: 2, completedAt: Date.now(), completedBy: 'human' },
    { id: nid(), title: '拆出第一步', done: false, due: '', priority: 2, completedAt: 0 },
    { id: nid(), title: '确认边界情况', done: false, due: localISO(new Date(Date.now() + 86400000)), priority: 1, completedAt: 0 },
    { id: nid(), title: '补上验证清单', done: false, due: '', priority: 3, completedAt: 0 },
  ];
  expandedSubs.add(target.id);
  lastExpandedSubId = target.id;
  persist();
}
/* 展开/收起（用户 2026-12-12 定路由）：点子任务标签只翻转展开，
   绝不打开/关闭详情；全完成 n/n 同样只展开/收起，展开区显示
   已完成计数空态。无子任务无入口（添加走左下角三路径）。
   返回展开状态，供 check:boot 断言。 */
/* 展开/收起全 GPU FLIP（用户 2026-12-12 定）：不动 height。
   布局一次到位（展开区占真实高度），下方行用 translateY 假装
   被推开/收回，子行 transform/opacity 错开入场；中途再点
   WAAPI reverse() 从当前帧原路返回，不跳帧。 */
function animateSubBox(box, opening, done){
  const dur = animDur(280);
  if (!box || !dur || !box.animate){ if (done) done(); return; }
  const taskEl = box.closest('.task');
  const h = box.offsetHeight;
  const sibs = [];
  if (taskEl){ let n = taskEl.nextElementSibling; while (n){ sibs.push(n); n = n.nextElementSibling; } }
  if (taskEl) taskEl.classList.add('animating');
  sibs.forEach(el => el.classList.add('flip-sib'));
  const ease = EASE_OUT;
  const anims = sibs.map(el => el.animate(
    opening ? [{ transform: `translateY(${-h}px)` }, { transform: 'translateY(0)' }]
            : [{ transform: 'translateY(0)' }, { transform: `translateY(${-h}px)` }],
    { duration: dur, easing: ease, fill: 'both' }));
  /* 灰块三件套（2026-12-12 深挖）：旧 ::before scaleY 把 12px 底圆角
     纵向压到约 3.8px，中间态与始/终态不一样。改顶帽(上圆角)/中段
     scaleY(直边)/底帽 translateY(下圆角)——圆角全程恒定 12px，
     与下方行同 dur/同曲线，点击即动、消失同步。 */
  if (taskEl){
    const total = taskEl.offsetHeight || (h + 44);
    const rowH = Math.max(24, total - h);
    const midFrom = Math.max(0.02, (rowH - 24) / Math.max(1, total - 24));
    const mid = taskEl.querySelector('.sg-mid');
    const bot = taskEl.querySelector('.sg-bot');
    if (mid) anims.push(mid.animate(
      opening ? [{ transform: `scaleY(${midFrom})` }, { transform: 'scaleY(1)' }]
              : [{ transform: 'scaleY(1)' }, { transform: `scaleY(${midFrom})` }],
      { duration: dur, easing: ease, fill: 'both' }));
    if (bot) anims.push(bot.animate(
      opening ? [{ transform: `translateY(${-h}px)` }, { transform: 'translateY(0)' }]
              : [{ transform: 'translateY(0)' }, { transform: `translateY(${-h}px)` }],
      { duration: dur, easing: ease, fill: 'both' }));
  }
  [...box.children].forEach((el, i) => {
    anims.push(el.animate(
      opening ? [{ opacity: '0', transform: 'translateY(-6px)' }, { opacity: '1', transform: 'translateY(0)' }]
              : [{ opacity: '1', transform: 'translateY(0)' }, { opacity: '0', transform: 'translateY(-6px)' }],
      { duration: Math.round(dur * (opening ? 0.65 : 0.35)),
        delay: opening ? Math.min(i, 6) * 30 : 0,
        easing: ease, fill: 'both' }));
  });
  box._flipAnims = anims;
  box._flipOpening = opening;
  const main = anims[0] || anims[anims.length - 1];
  const finish = () => {
    if (box._flipAnims !== anims) return;
    box._flipAnims = null;
    sibs.forEach(el => el.classList.remove('flip-sib'));
    if (taskEl) taskEl.classList.remove('animating');
    anims.forEach(a => { try { a.cancel(); } catch (_) {} });
    if (typeof syncScrollbar === 'function') syncScrollbar(false);
    if (detailViewEl && detailViewEl.classList.contains('open')
        && typeof positionDetail === 'function') positionDetail();
    if (done) done();
  };
  box._flipFinish = finish;
  main.onfinish = finish;
  setTimeout(finish, dur + 60); /* onfinish 丢失兜底，灰块不滞留 */
}
/* 动画中再点：全部 reverse 从当前帧原路返回，终点回调换向。 */
function reverseSubBox(box, done){
  const anims = box && box._flipAnims;
  if (!anims || !anims.length) return false;
  box._flipOpening = !box._flipOpening;
  anims.forEach(a => { try { a.reverse(); } catch (_) {} });
  const main = anims[0];
  const prevFinish = box._flipFinish;
  main.onfinish = () => { if (prevFinish) prevFinish(); if (done) done(); };
  return true;
}
function toggleSubExpand(t, taskEl){
  if (!subtasksOf(t).length) return false; /* 无入口，不进添加模式 */
  const box = taskEl && taskEl.querySelector('.sub-inline');
  if (box && box._flipAnims){
    /* 播到一半返回/再展开：从当前帧原路反向 */
    const willOpen = !box._flipOpening;
    reverseSubBox(box, () => {
      if (!willOpen && expandedSubs.has(t.id)){
        expandedSubs.delete(t.id); rerenderKeepScroll();
      }
    });
    return willOpen;
  }
  if (expandedSubs.has(t.id)){
    clearTimeout(_subCloseTimers.get(t.id)); _subCloseTimers.delete(t.id);
    if (box && animDur(280)){
      animateSubBox(box, false, () => {
        if (expandedSubs.has(t.id)){
          expandedSubs.delete(t.id); rerenderKeepScroll();
        }
      });
    } else {
      expandedSubs.delete(t.id); rerenderKeepScroll();
    }
    return false;
  }
  clearTimeout(_subCloseTimers.get(t.id)); _subCloseTimers.delete(t.id);
  expandedSubs.add(t.id);
  lastExpandedSubId = t.id;
  rerenderKeepScroll();
  const fresh = listEl.querySelector('.task[data-id="' + t.id + '"] .sub-inline');
  if (fresh) animateSubBox(fresh, true);
  return true;
}
/* 完成子任务：淡出后进已归档，清单不再留划线行 */
/* by：完成者，UI 调用默认 human；MCP 将来完成子任务传 'agent'（蓝勾） */
function toggleSub(t, i, taskEl, alreadyAnimated, by){
  const s = subtasksOf(t)[i];
  if (!s || s.done) return;
  const commit = () => {
    recordHistory('完成子任务「' + s.title + '」');
    s.done = true;
    s.completedAt = Date.now();
    s.completedBy = by === 'agent' ? 'agent' : 'human';
    if (!openSubtasksOf(t).length) expandedSubs.delete(t.id);
    persist();
    rerenderKeepScroll();
    if (detailId === t.id) renderDetail();
  };
  const rowEl = taskEl && taskEl.querySelector(`[data-sub-row="${i}"]`);
  if (alreadyAnimated){ commit(); return; }
  if (rowEl && !document.body.classList.contains('anim-off')){
    rowEl.classList.add('completing');
    setTimeout(commit, document.body.classList.contains('anim-reduced') ? 80 : 160);
  } else commit();
}
function rerenderKeepScroll(){
  const st = listEl.scrollTop;
  render();
  listEl.scrollTop = st;
}


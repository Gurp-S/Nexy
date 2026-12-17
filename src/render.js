/* ============================================================
   Render — 只重绘列表，不动外层高度
   ============================================================ */
const listEl = document.getElementById('list');
const listWrap = document.getElementById('listWrap');
const capNameEl = document.getElementById('capName');
const capCountEl = document.getElementById('capCount');
const detailViewEl = document.getElementById('detailView');
/* 子任务拖动注册必须在 const listEl 声明之后（TDZ 白屏回归，check:boot 守着）。 */
listEl.addEventListener('pointerdown', startSubDrag);
window.addEventListener('pointermove', moveSubDrag);
window.addEventListener('pointerup', endSubDrag);
window.addEventListener('pointercancel', endSubDrag);
window.addEventListener('lostpointercapture', endSubDrag);

/* 胶囊：当前视图名 + 数量，样式克制；数量 = 当前视图的未完成条数 */
/* n=render 的 active.length（各视图恰为未完成数），不再为胶囊重跑 smartTasks/filter。 */
function renderCapsule(n){
  if (!capNameEl || !capCountEl) return;
  let name = '智能';
  if (currentView.type === 'group'){
    const g = groupOf(currentView.gid);
    name = g ? g.name : '分组';
  } else if (currentView.type === 'all') name = '全部';
  else if (currentView.type === 'today') name = '今天';
  else if (currentView.type === 'overdue') name = '逾期';
  if (capNameEl.textContent !== name) capNameEl.textContent = name;
  const count = String(n == null ? scopeTasks().active.length : n);
  if (capCountEl.textContent !== count) capCountEl.textContent = count;
}

/* rAF 合并高频触发（滑杆 input）；需立刻读 DOM 的调用方仍用同步 render()。 */
let _renderQueued = false;
function scheduleRender(){
  if (_renderQueued) return;
  _renderQueued = true;
  requestAnimationFrame(() => { _renderQueued = false; render(); });
}
let _lastListHTML = null;

function _listKey(el, seen){
  const base = el.dataset && el.dataset.id ? 't:' + el.dataset.id
    : el.id ? 'id:' + el.id : 'c:' + el.className;
  const n = seen.get(base) || 0; seen.set(base, n + 1);
  return base + '#' + n;
}
const _ROW_TRANSIENT = ['animating', 'flip-sib', 'flash', 'lift', 'drag-shift', 'del-open', 'swiping'];
/* 行节点比较：不 cloneNode/不序列化 outerHTML，直接比根元素 class（剔除瞬态类）
   与 innerHTML；fresh 来自刚解析的模板，天然干净。 */
function _cleanRowClass(el){
  let out = '';
  const cl = el.classList;
  for (let i = 0; i < cl.length; i++){
    const c = cl[i];
    if (!_ROW_TRANSIENT.includes(c)) out += c + ' ';
  }
  return out;
}
function patchListHTML(html){
  const tpl = document.createElement('div');
  tpl.innerHTML = html;
  if (!tpl.children.length){ listEl.innerHTML = html; return; } /* 假 DOM 回落 */
  const seenOld = new Map(), pool = new Map();
  [...listEl.children].forEach(el => pool.set(_listKey(el, seenOld), el));
  const seenNew = new Map();
  const nodes = [ ...tpl.children].map(fresh => {
    const old = pool.get(_listKey(fresh, seenNew));
    if (!old) return fresh;
    if (_cleanRowClass(old) === fresh.className && old.innerHTML === fresh.innerHTML) return old;
    /* 同 key 变行原地 morph（2026-12-12）：整节点替换触发
       content-visibility 重绘+子元素过渡，整表文字闪。保留节点，
       只换 class（保 animating/flip-sib）与 innerHTML。 */
    const keep = _ROW_TRANSIENT.filter(c => old.classList.contains(c));
    old.className = fresh.className;
    keep.forEach(c => old.classList.add(c));
    if (old.innerHTML !== fresh.innerHTML) old.innerHTML = fresh.innerHTML;
    return old;
  });
  listEl.classList.add('list-no-trans');
  nodes.forEach((el, i) => {
    el.style.setProperty('--i', Math.min(i, 6));
    if (listEl.children[i] !== el) listEl.insertBefore(el, listEl.children[i] || null);
  });
  while (listEl.children.length > nodes.length) listEl.lastElementChild.remove();
  requestAnimationFrame(() => requestAnimationFrame(() => listEl.classList.remove('list-no-trans')));
}

let _boardRenderTimer = 0;
function render(){
  /* 看板大窗打开时主面板被隐藏（styles-board.css .dock.board-open），
     胶囊/列表/滚动条全不可见：只刷看板，不再拼一份看不见的主列表。 */
  if (typeof boardOpen !== 'undefined' && boardOpen){
    /* 拖卡中或分组名输入聚焦时整板重建会摘掉被拖卡/输入框（丢 capture、
       输入中断）：推迟 400ms 补刷，届时仍忙则 render 内再推迟。 */
    const ae = document.activeElement;
    if ((typeof boardDrag !== 'undefined' && boardDrag) ||
        (ae && ae.classList && ae.classList.contains('gchip-input'))){
      clearTimeout(_boardRenderTimer);
      _boardRenderTimer = setTimeout(() => { _boardRenderTimer = 0; render(); }, 400);
      return;
    }
    renderBoard();
    if (detailViewEl && detailViewEl.classList.contains('open')) positionDetail();
    return;
  }
  const { active, arch } = scopeTasks();
  let html = '';
  if (active.length){
    /* 分组头只留发丝线+计数，视图名/数量在顶栏胶囊，不重复 */
    html += `<div class="sec"><span class="rule"></span></div>`;
    const reasons = active.reasons; /* 仅智能视图有（smartTasks 挂的 Map） */
    const todayStr = localISO(new Date());
    html += active.map(t => taskHTML(t,
      reasons && reasons.has(t.id) ? reasons.get(t.id) : undefined, todayStr)).join('');
  } else {
    const _emptyText = currentView.type === 'smart' ? '没有需要关注的任务'
      : currentView.type === 'today' ? '今天没有待办'
      : currentView.type === 'overdue' ? '没有逾期任务' : '还没有待办';
    html += `<div class="empty">${I.inbox}<span>${_emptyText}</span><span class="empty-hint">点左下角 + 或按 Ctrl+K 添加一条</span></div>`;
  }
  /* 智能首页的“最近查看”小分区：样式与“已归档”折叠行一样，可折叠 */
  if (currentView.type === 'smart'){
    let recents = [];
    if (recentViewed.length){
      const byId = new Map(tasks.map(t => [t.id, t]));
      recents = recentViewed.map(id => byId.get(id)).filter(Boolean);
    }
    if (recents.length){
      /* 折叠时懒渲染：只出计数行，不建隐藏 DOM（展开时 render 重跑再建）。 */
      html += `<button class="archive-btn${recentOpen ? ' open' : ''}" id="recentBtn">
        ${I.chev}<span>最近查看</span><b>${recents.length}</b></button>
        <div class="archive-list${recentOpen ? ' open' : ''}">${recentOpen ? recents.map(t => taskHTML(t)).join('') : ''}</div>`;
    }
  }
  /* 已归档 = 已完成任务 + 已完成子任务（标题子任务/小字父任务，点恢复）。
     子任务按父任务所在范围计；父任务本身已归档时不重复列其子任务。 */
  const todayStr = localISO(new Date());
  const inArchScope = t => (
    currentView.type === 'smart' || currentView.type === 'all' ? true
    : currentView.type === 'group' ? t.gid === currentView.gid
    : currentView.type === 'today' ? t.due === todayStr
    : !!(t.due && t.due < todayStr));
  /* 折叠时懒渲染：只数已完成子任务个数，单遍扫描，不建隐藏中间数组；
     展开（archiveOpen）时才收集 archParents、走 archivedSubItems + 拼条目。 */
  let archSubCount = 0;
  let archParents = null;
  if (settings.subtasks){
    if (archiveOpen){
      archParents = tasks.filter(t => !t.done && inArchScope(t));
      for (const t of archParents)
        for (const s of subtasksOf(t)) if (s.done) archSubCount++;
    } else {
      for (const t of tasks){
        if (t.done || !inArchScope(t)) continue;
        for (const s of subtasksOf(t)) if (s.done) archSubCount++;
      }
    }
  }
  const archTotal = arch.length + archSubCount;
  if (archTotal){
    let archEntries = '';
    if (archiveOpen){
      const archSubs = (settings.subtasks && archParents) ? archivedSubItems(archParents) : [];
      archEntries = [
        ...arch.map(t => ({ at: Number(t.completedAt) || 0, html: taskHTML(t, undefined, todayStr) })),
        ...archSubs.map(e => ({ at: e.completedAt, html: archSubHTML(e) })),
      ].sort((a, b) => b.at - a.at).map(x => x.html).join('');
    }
    html += `<button class="archive-btn${archiveOpen ? ' open' : ''}" id="archBtn">
      ${I.chev}<span>已归档</span><b>${archTotal}</b></button>
      <div class="archive-list${archiveOpen ? ' open' : ''}">${archEntries}</div>`;
  }
  /* 按行复用节点（2026-12-12 根治详情改内容整表文字闪）：
     旧版 html 一变就 innerHTML 整表重建，所有文字节点重绘闪一下。
     现在 key 对齐复用未变行、只替换变了的行、顺序变了只移动节点。 */
  /* 拖拽中禁止 patch：移动被拖节点会丢 pointer capture、morph 会摘
     transform，表现为不跟手/卡住残留空位（2026-12-13 真机）。
     不更新 _lastListHTML，落位后 rerenderKeepScroll 自然补上。 */
  const _dragging = (typeof _taskDrag !== 'undefined' && _taskDrag)
    || (typeof _subDrag !== 'undefined' && _subDrag);
  if (html !== _lastListHTML && !_dragging){
    _lastListHTML = html;
    patchListHTML(html);
  }

  renderCapsule(active.length);
  fitPanel();
  /* 详情浮卡跟随被点行：列表重绘后行位置可能变，浮卡平滑跟上 */
  if (detailViewEl && detailViewEl.classList.contains('open')) positionDetail();
}

/* 尺寸锁死：面板高度是常量，任何内容变化都不改外框尺寸。
   展开的内容在列表内部滚动，外面永远不动 → 彻底没有"窗口突然变大" */
let _sbSyncQueued = false;
function fitPanel(){
  fitWebPreview();
  if (_sbSyncQueued) return;
  _sbSyncQueued = true;
  requestAnimationFrame(() => { _sbSyncQueued = false; syncScrollbar(false); });
}

/* ---------- 自绘滚动条：跟随滚动，静止后淡出 ---------- */
const sb = document.getElementById('sb');
let sbTimer = 0;

function syncScrollbar(show){
  const { scrollTop, scrollHeight, clientHeight } = listEl;
  const overflow = scrollHeight - clientHeight;

  /* 没有溢出：直接隐藏并清零，避免残留满高条 */
  if (overflow <= 1){
    sb.classList.remove('on', 'active');
    sb.style.height = '0px';
    sb.style.transform = 'translateY(0)';
    return;
  }

  sb.classList.add('on');
  const track = clientHeight - 100; /* 分层后列表全高：轨道仍在顶栏(40)与添加栏区(48)之间，上下各 6 内缩 */
  const thumb = Math.max(20, track * (clientHeight / scrollHeight));
  const y = (scrollTop / overflow) * (track - thumb);

  const hPx = thumb + 'px', tf = `translateY(${y}px)`;
  if (sb.style.height !== hPx) sb.style.height = hPx;
  if (sb.style.transform !== tf) sb.style.transform = tf;

  if (show){
    sb.classList.add('active');
    clearTimeout(sbTimer);
    sbTimer = setTimeout(() => sb.classList.remove('active'), 1100);
  }
}

/* 滚动一帧同步一次（positionDetail 读 rect，逐事件跑强制布局）。 */
let _scrollQueued = false;
listEl.addEventListener('scroll', () => {
  if (_scrollQueued) return;
  _scrollQueued = true;
  requestAnimationFrame(() => {
    _scrollQueued = false;
    syncScrollbar(true);
    if (detailViewEl && detailViewEl.classList.contains('open')) positionDetail(true);
  });
}, { passive:true });
let _resizeQueued = false;
window.addEventListener('resize', () => {
  if (_resizeQueued) return;
  _resizeQueued = true;
  requestAnimationFrame(() => { _resizeQueued = false; syncScrollbar(false); });
}, { passive:true });

/* 滚动条可拖拽：按下后按位移映射到 scrollTop */
let sbDrag = null;
sb.addEventListener('pointerdown', e => {
  e.preventDefault();
  const { scrollHeight, clientHeight } = listEl;
  sbDrag = {
    startY: e.clientY,
    startTop: listEl.scrollTop,
    track: clientHeight - 100, /* 同 syncScrollbar 轨道区 */
    thumb: parseFloat(sb.style.height) || 24
  };
  sbDrag.ratio = (scrollHeight - clientHeight) / Math.max(1, sbDrag.track - sbDrag.thumb);
  sb.classList.add('dragging');
  sb.setPointerCapture(e.pointerId);
});
let _sbMoveQueued = false;
sb.addEventListener('pointermove', e => {
  if (!sbDrag) return;
  sbDrag.lastY = e.clientY;
  if (_sbMoveQueued) return;
  _sbMoveQueued = true;
  requestAnimationFrame(() => {
    _sbMoveQueued = false;
    if (sbDrag) listEl.scrollTop = sbDrag.startTop + (sbDrag.lastY - sbDrag.startY) * sbDrag.ratio;
  });
});
const endSbDrag = () => {
  if (!sbDrag) return;
  sbDrag = null;
  sb.classList.remove('dragging');
  syncScrollbar(true);
};
sb.addEventListener('pointerup', endSbDrag);
sb.addEventListener('pointercancel', endSbDrag);


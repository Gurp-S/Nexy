/* ============================================================
   轻量看板（2026-12-13 重做）：设置入口打开独立大窗。
   首版挤在详情 500 宽区显示有问题，用户定参考 Kaneo（MIT，
   借看板/筛选/拖拽占位思路）与所知截图重做：左 180 组栏、
   右待办/进行/完成三状态列、顶搜索+添加合一+筛选。合一框
   与主界面同一逻辑（2026-12-14 用户定）：下方候选复用
   candMatches/candMeta 与 .cand-pop 样式动画、点候选跳卡
   高亮，添加复用 capture-parse 解析与 .split-btn 拆分钮，
   右侧只留状态/到期/优先级 3 枚属性 chip；卡片拖列
   改状态（完成走 setState：人绿勾、重复生成下一条），点卡片
   在大窗内开详情浮层；MCP 外部写经 render() 同步刷新。
   主面板前端与贴边几何不动：窗口只新增 board 几何状态
   （居中大窗，Rust 状态表定尺寸，前端只发状态）。
   ============================================================ */
let boardOpen = false;
let boardGid = 'all';        /* 'all' | gid */
let boardFilter = 'all';     /* all|today|overdue（2026-12-14 用户定：筛选只管时间范围） */
let boardSort = 'time';      /* time|priority（排序与筛选分开，不再混在一排） */
let boardTag = '';           /* 标签筛选（只看板有标签，主面板详情不露防噪音） */
const boardViewEl = document.getElementById('boardView');
const boardColsEl = document.getElementById('boardCols');
const boardRailEl = document.getElementById('boardRail');
const boardComposerEl = document.getElementById('boardComposer');
const boardAddEl = document.getElementById('boardAdd');
const boardCandEl = document.getElementById('boardCandPop');

const BOARD_COLS = [
  { key: 'pending', name: '待办' },
  { key: 'ongoing', name: '进行' },
  { key: 'done', name: '完成' },
];
const boardColOf = t => t.done ? 'done' : (t.status === 'ongoing' ? 'ongoing' : 'pending');

function boardVisible(t){
  if (boardGid !== 'all' && t.gid !== boardGid) return false;
  const today = localISO(new Date());
  if (boardFilter === 'today' && t.due !== today) return false;
  if (boardFilter === 'overdue' && !(t.due && t.due < today && !t.done)) return false;
  if (boardTag && !(Array.isArray(t.tags) && t.tags.includes(boardTag))) return false;
  return true;
}

/* 排序：按时间=到期早→晚（无到期排最后，同到期高优先在前）；
   按优先级=高→低（同级到期早在前）。完成列按时间即完成时间新→旧。 */
function boardSortCmp(colKey){
  const dueCmp = (a, b) => {
    if (a.due && b.due) return a.due < b.due ? -1 : a.due > b.due ? 1 : 0;
    if (a.due) return -1;
    if (b.due) return 1;
    return 0;
  };
  /* 平局不加 createdAt 决胜：Array.sort 稳定，保留 tasks 数组序，
     即拖卡手动排序的结果；加决胜会让同到期/同优先级拖完闪回原位 */
  if (boardSort === 'priority')
    return (a, b) => (prioRank(a) - prioRank(b)) || dueCmp(a, b);
  if (colKey === 'done')
    return (a, b) => ((b.completedAt||0) - (a.completedAt||0)) || dueCmp(a, b);
  return (a, b) => dueCmp(a, b) || (prioRank(a) - prioRank(b));
}

function boardCardHTML(t, i){
  const meta = [];
  /* 组名不跟在标题后（难看）：全部/归档视图放卡片左下小标签，单组视图隐藏 */
  const gname = boardGid === 'all'
    ? (groupOf(t.gid) || {}).name : '';
  if (t.due) meta.push(fmtDue(t.due));
  if (t.repeat) meta.push(repeatLabel(t.repeat) + '重复');
  const _def = typeof deferredUntil === 'function' ? deferredUntil(t) : '';
  if (_def) meta.push((t.snoozeUntil && t.snoozeUntil >= _def ? '暂缓至 ' : '开始于 ') + fmtDue(_def));
  const subs = subtasksOf(t);
  if (subs.length) meta.push('子任务 ' + subDoneCount(t) + '/' + subs.length);
  if (t.done) meta.push(completedByOf(t) === 'agent' ? 'Agent 完成' : '人完成');
  const prio = t.priority === 1 && !t.done
    ? '<span class="board-prio" title="高优先级" aria-hidden="true"></span>' : '';
  const checkCls = t.done ? ' done by-' + completedByOf(t) : (t.status === 'ongoing' ? ' ongoing' : '');
  /* 标题单行省略 + 小字同线靠左紧随标题，完成圈移右（用户截图反馈） */
  return '<article class="board-card' + (t.done ? ' is-done' : '') + '" data-board-task="' + esc(t.id) +
    '" style="--i:' + Math.min(i, 10) + '" tabindex="0" role="button" aria-label="' + esc(t.title) + '">' +
    '<span class="board-card-main"><span class="board-card-t">' + prio + esc(t.title) + '</span>' +
    ((gname || meta.length || (t.tags && t.tags.length))
      ? '<span class="board-card-sub">' +
        (gname ? '<span class="board-card-group">' + esc(gname) + '</span>' : '') +
        (meta.length ? '<span class="board-card-m num">' + esc(meta.join(' · ')) + '</span>' : '') +
        (Array.isArray(t.tags) ? t.tags.map(tag =>
          '<button type="button" class="board-tag' + (boardTag === tag ? ' sel' : '') +
          '" data-board-tag="' + esc(tag) + '" title="只看 @' + esc(tag) + '">@' + esc(tag) + '</button>').join('') : '') +
        '</span>' : '') +
    '</span>' +
    '<button type="button" class="board-tag-edit" data-board-tagedit="' + esc(t.id) +
    '" title="编辑标签（逗号分隔）" aria-label="编辑标签">@</button>' +
    '<button type="button" class="board-check' + checkCls + '" data-board-check="' + esc(t.id) +
    '" title="' + (t.done ? '恢复待办' : '完成') + '" aria-label="' + (t.done ? '恢复待办' : '完成') + '">' +
    (t.done ? I.checkSmall : '') + '</button></article>';
}

/* ---------- 视图切换（2026-12-15）：看板 / 日历 / 时间线 / 复盘 ----------
   同一轻量看板大窗内切换；看板模式保持原有三列拖拽，其它模式
   只读浏览（点条目/卡片仍走同一 data-board-task 详情浮层）。 */
let boardMode = 'kanban';
let boardCalMonth = ''; /* YYYY-MM，空=进入时取当月 */
function boardModeSwitch(mode){
  boardMode = ['kanban', 'cal', 'time', 'stats'].includes(mode) ? mode : 'kanban';
  if (boardMode === 'cal' && !boardCalMonth){
    const n = new Date();
    boardCalMonth = n.getFullYear() + '-' + String(n.getMonth() + 1).padStart(2, '0');
  }
  renderBoard(true);
}
function _shiftMonth(ym, delta){
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}
function _wdName(iso){
  const [y, m, d] = iso.split('-').map(Number);
  return '周' + '日一二三四五六'[new Date(y, m - 1, d).getDay()];
}
function boardCalHTML(){
  if (!boardCalMonth){
    const n = new Date();
    boardCalMonth = n.getFullYear() + '-' + String(n.getMonth() + 1).padStart(2, '0');
  }
  const ym = boardCalMonth;
  const [y, m] = ym.split('-').map(Number);
  const startOffset = (new Date(y, m - 1, 1).getDay() + 6) % 7; /* 周一为首列 */
  const daysInMonth = new Date(y, m, 0).getDate();
  const today = localISO(new Date());
  const byDay = new Map();
  for (const t of tasks){
    if (boardGid !== 'all' && t.gid !== boardGid) continue;
    if (!t.due) continue;
    const d = String(t.due).slice(0, 10);
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d).push(t);
  }
  let cells = ['一', '二', '三', '四', '五', '六', '日'].map(w => '<span class="bcal-wd">' + w + '</span>').join('');
  for (let i = 0; i < startOffset; i++) cells += '<div class="bcal-d out"></div>';
  for (let day = 1; day <= daysInMonth; day++){
    const iso = y + '-' + String(m).padStart(2, '0') + '-' + String(day).padStart(2, '0');
    const list = (byDay.get(iso) || []).slice().sort((a, b) => (a.done - b.done) || (prioRank(a) - prioRank(b)));
    cells += '<div class="bcal-d' + (iso === today ? ' today' : '') + '"><div class="bcal-dn num">' + day + '</div>' +
      list.slice(0, 3).map(t => '<button type="button" class="bcal-t' + (t.done ? ' done' : '') +
        '" data-board-task="' + esc(t.id) + '" title="' + esc(t.title) + '">' + esc(t.title) + '</button>').join('') +
      (list.length > 3 ? '<div class="bcal-more num">+' + (list.length - 3) + '</div>' : '') + '</div>';
  }
  const tail = (7 - ((startOffset + daysInMonth) % 7)) % 7;
  for (let i = 0; i < tail; i++) cells += '<div class="bcal-d out"></div>';
  return '<div class="bcal"><div class="bcal-hd">' +
    '<button type="button" class="board-filter" data-board-cal="-1" title="上一月">‹</button>' +
    '<span class="bcal-title num">' + y + ' 年 ' + m + ' 月</span>' +
    '<button type="button" class="board-filter" data-board-cal="1" title="下一月">›</button>' +
    '<span class="bcal-hint">点条目看详情</span></div>' +
    '<div class="bcal-grid">' + cells + '</div></div>';
}
function boardTimelineHTML(){
  const today = localISO(new Date());
  const list = tasks.filter(t => (boardGid === 'all' || t.gid === boardGid) && t.due && !t.done);
  const byDay = new Map();
  for (const t of list){
    const d = String(t.due).slice(0, 10);
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d).push(t);
  }
  const keys = [...byDay.keys()].sort();
  if (!keys.length) return '<div class="btl btl-empty">暂无带日期的未完成待办</div>';
  const dayDiff = iso => Math.round((new Date(iso + 'T00:00:00') - new Date(today + 'T00:00:00')) / 86400000);
  return '<div class="btl">' + keys.map(d => {
    const dd = dayDiff(d);
    const rel = dd === 0 ? '今天' : dd === 1 ? '明天' : dd < 0 ? ('逾期 ' + (-dd) + ' 天') : (_wdName(d) + ' · ' + dd + ' 天后');
    const rows = byDay.get(d).slice().sort((a, b) => prioRank(a) - prioRank(b)).map(t => {
      const g = groupOf(t.gid);
      return '<button type="button" class="btl-row" data-board-task="' + esc(t.id) + '">' +
        '<span class="btl-dot p' + (t.priority || 0) + '"></span><span class="btl-t">' + esc(t.title) + '</span>' +
        (g ? '<span class="btl-g">' + esc(g.name) + '</span>' : '') +
        (t.status === 'ongoing' ? '<span class="btl-st">进行中</span>' : '') + '</button>';
    }).join('');
    return '<section class="btl-day' + (dd < 0 ? ' overdue' : '') + '"><div class="btl-date">' +
      '<b class="num">' + d.slice(5).replace('-', '/') + '</b><span>' + rel + '</span></div>' +
      '<div class="btl-items">' + rows + '</div></section>';
  }).join('') + '</div>';
}
function boardStatsHTML(){
  /* 只读：statsDaily 的落账在数据变更/清理前（flushStatsDaily），
     渲染时再全表重算一遍既浪费又会让看板停在复盘时每次重绘都白算。 */
  const st = settings.statsDaily || {};
  const today = localISO(new Date());
  const dayISO = offset => { const n = new Date(); n.setDate(n.getDate() + offset); return localISO(n); };
  const val = d => (st[d] && st[d].c) || 0;
  let streak = 0;
  for (let i = val(today) > 0 ? 0 : 1; i < 3660; i++){
    if (val(dayISO(-i)) > 0) streak++; else break;
  }
  const bars = [];
  let maxV = 1;
  for (let i = 13; i >= 0; i--){
    const d = dayISO(-i), v = val(d);
    if (v > maxV) maxV = v;
    bars.push({ d, v });
  }
  const week = bars.slice(7).reduce((a, b) => a + b.v, 0);
  const monthStart = today.slice(0, 8) + '01';
  let month = 0, totalC = 0, totalA = 0;
  for (const d of Object.keys(st)){
    const r = st[d] || {}, c = r.c || 0;
    totalC += c; totalA += r.a || 0;
    if (d >= monthStart && d <= today) month += c;
  }
  const open = tasks.filter(t => !t.done).length;
  const rate = totalC ? Math.round(totalA * 100 / totalC) : 0;
  const counts = groupOpenCounts();
  const denom = Math.max(1, open);
  const gRows = groups.map(g => ({ name: g.name, n: counts.get(g.id) || 0 })).sort((a, b) => b.n - a.n);
  const cards = [['今日完成', val(today)], ['近 7 天', week], ['本月完成', month],
    ['连续天数', streak], ['当前待办', open], ['Agent 占比', rate + '%']];
  return '<div class="bst">' +
    '<div class="bst-cards">' + cards.map(c => '<div class="bst-card"><span class="bst-v num">' + c[1] + '</span><span class="bst-k">' + c[0] + '</span></div>').join('') + '</div>' +
    '<div class="bst-sec"><div class="bst-h">近 14 天完成</div><div class="bst-bars">' + bars.map(b =>
      '<div class="bst-bar"><div class="bst-bar-f" style="height:' + Math.round(b.v * 100 / maxV) + '%"></div>' +
      '<span class="bst-bar-n num">' + b.v + '</span><span class="bst-bar-d num">' + b.d.slice(8) + '</span></div>').join('') + '</div></div>' +
    '<div class="bst-sec"><div class="bst-h">各组未完成（共 ' + open + '）</div>' + gRows.map(r =>
      '<div class="bst-g"><span class="bst-gn">' + esc(r.name) + '</span><span class="bst-gbar"><i style="width:' +
      Math.round(r.n * 100 / denom) + '%"></i></span><span class="bst-gv num">' + r.n + '</span></div>').join('') + '</div>' +
    '<div class="bst-sec bst-note">累计完成 ' + totalC + ' 条（其中 Agent ' + totalA + ' 条）。清理已归档不会丢历史。</div></div>';
}

function boardAllTags(){
  const m = new Map();
  for (const t of tasks) if (Array.isArray(t.tags))
    for (const tag of t.tags) m.set(tag, (m.get(tag) || 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}
function boardTagRailHTML(){
  const tags = boardAllTags();
  if (!tags.length) return '';
  return '<div class="board-rail-h">标签</div>' + tags.map(([tag, n]) =>
    '<button type="button" class="board-group' + (boardTag === tag ? ' sel' : '') +
    '" data-board-tag="' + esc(tag) + '"><span class="board-group-n">@' + esc(tag) + '</span>' +
    '<span class="board-group-c num">' + n + '</span></button>').join('');
}
function renderBoard(animate){
  if (!boardColsEl || !boardRailEl) return;
  document.querySelectorAll('[data-board-mode]').forEach(b =>
    b.classList.toggle('sel', b.dataset.boardMode === boardMode));
  boardViewEl.dataset.mode = boardMode;
  boardRailEl.hidden = boardMode !== 'kanban';
  if (boardMode !== 'kanban'){
    boardColsEl.innerHTML = boardMode === 'cal' ? boardCalHTML()
      : boardMode === 'time' ? boardTimelineHTML() : boardStatsHTML();
    if (animate){
      boardColsEl.classList.remove('enter');
      void boardColsEl.offsetWidth;
      boardColsEl.classList.add('enter');
      setTimeout(() => boardColsEl.classList.remove('enter'), 520);
    }
    return;
  }
  if (boardGid !== 'all' && !groupOf(boardGid)) boardGid = 'all';
  const openCounts = groupOpenCounts();
  const totalOpen = tasks.filter(t => !t.done).length;
  boardRailEl.innerHTML =
    '<button type="button" class="board-group' + (boardGid === 'all' ? ' sel' : '') +
    '" data-board-gid="all"><span class="board-group-n">全部</span>' +
    '<span class="board-group-c num">' + totalOpen + '</span></button>' +
    groups.map(g => {
      const sel = boardGid === g.id;
      return '<div class="board-group-row' + (sel ? ' sel' : '') + '">' +
        '<button type="button" class="board-group' + (sel ? ' sel' : '') +
        '" data-board-gid="' + esc(g.id) + '"><span class="board-group-n">' + esc(g.name) + '</span>' +
        '<span class="board-group-c num">' + (openCounts.get(g.id) || 0) + '</span></button>' +
        '<button type="button" class="board-gop" data-board-grename="' + esc(g.id) + '" title="重命名分组" aria-label="重命名分组 ' + esc(g.name) + '">' + I.edit + '</button>' +
        '<button type="button" class="board-gop board-gop-del" data-board-gdel="' + esc(g.id) + '" title="删除分组" aria-label="删除分组 ' + esc(g.name) + '">' + I.x + '</button>' +
        '</div>';
    }).join('') +
    '<button type="button" class="board-newgroup" data-board-newgroup>＋ 新建组</button>' +
    boardTagRailHTML();
  let shown = 0;
  boardColsEl.innerHTML = BOARD_COLS.map(col => {
    const list = tasks.filter(t => boardColOf(t) === col.key && boardVisible(t))
      .slice().sort(boardSortCmp(col.key));
    shown += list.length;
    return '<section class="board-col ' + col.key + '" data-board-col="' + col.key + '">' +
      '<header class="board-col-h"><span class="board-col-dot ' + col.key + '"></span>' +
      '<span class="board-col-n">' + col.name + '</span>' +
      '<span class="board-col-c num">' + list.length + '</span></header>' +
      '<div class="board-col-b" data-board-body="' + col.key + '">' +
      (list.length ? list.map(boardCardHTML).join('')
        : '<div class="board-empty">' + (col.key === 'done' ? '还没有完成的' : '拖到这里') + '</div>') +
      '</div></section>';
  }).join('');
  document.querySelectorAll('[data-board-filter]').forEach(b =>
    b.classList.toggle('sel', b.dataset.boardFilter === boardFilter));
  document.querySelectorAll('[data-board-sort]').forEach(b =>
    b.classList.toggle('sel', b.dataset.boardSort === boardSort));
  if (animate){
    boardColsEl.classList.remove('enter');
    void boardColsEl.offsetWidth;
    boardColsEl.classList.add('enter');
    setTimeout(() => boardColsEl.classList.remove('enter'), 520);
  }
}

/* 筛选/切组交叉淡化：列区先淡出小半再换内容，只动 opacity/transform */
function boardRefreshAnimated(){
  if (!boardColsEl.animate){ renderBoard(true); return; }
  const out = boardColsEl.animate(
    [{ opacity: 1, transform: 'translateY(0)' }, { opacity: 0, transform: 'translateY(4px)' }],
    { duration: 90, easing: 'cubic-bezier(.4,0,1,1)', fill: 'both' });
  out.onfinish = () => {
    renderBoard(true);
    out.cancel();
    boardColsEl.animate(
      [{ opacity: 0, transform: 'translateY(-4px)' }, { opacity: 1, transform: 'translateY(0)' }],
      { duration: 160, easing: 'cubic-bezier(.22,1,.36,1)', fill: 'both' });
  };
}

async function openBoard(){
  if (boardOpen) return;
  if (detailId) await closeDetail();
  boardOpen = true;
  boardGid = currentView.type === 'group' ? currentView.gid : 'all';
  renderBoard(false);
  dock.classList.add('board-open'); fitWebPreview();
  if (window.Nexy && window.Nexy.IS_TAURI){
    try { await window.Nexy.win.setState('board', null); } catch (_) {}
  }
  if (!boardOpen) return;
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  boardViewEl.classList.add('open');
  boardViewEl.setAttribute('aria-hidden', 'false');
  renderBoard(true);
  syncBoardComposer();
  if (boardAddEl) boardAddEl.focus({ preventScroll: true });
}

async function closeBoard(){
  if (!boardOpen) return;
  if (detailId) await closeDetail(); /* boardOpen 仍真：详情关闭不碰窗口几何 */
  boardOpen = false;
  closeBoardCand(); closeGmenu();
  boardViewEl.classList.remove('open');
  boardViewEl.setAttribute('aria-hidden', 'true');
  await new Promise(r => setTimeout(r, 170));
  dock.classList.remove('board-open'); fitWebPreview();
  if (window.Nexy && window.Nexy.IS_TAURI && openState){
    try { await window.Nexy.win.setState('expanded', null); } catch (_) {}
  }
  render();
}

document.getElementById('boardBackBtn').addEventListener('click', closeBoard);
/* 分组栏就地输入（重命名复用组名 / 新建组）：回车或失焦提交，Esc 取消 */
function boardStartGroupInput(rowEl, value, placeholder, commit){
  if (!rowEl || rowEl.querySelector('.gchip-input')) return;
  rowEl.innerHTML = '';
  const inp = document.createElement('input');
  inp.className = 'gchip-input';
  inp.setAttribute('data-tauri-drag-region', 'false');
  inp.value = value || '';
  inp.placeholder = placeholder;
  inp.maxLength = 12;
  rowEl.appendChild(inp);
  inp.focus(); inp.select();
  let done = false;
  const finish = ok => {
    if (done) return; done = true;
    if (commit(ok, inp.value.trim()) === false) renderBoard(false);
  };
  inp.addEventListener('blur', () => finish(true), { once: true });
  inp.addEventListener('keydown', ev => {
    if (ev.key === 'Enter'){ ev.preventDefault(); inp.blur(); }
    if (ev.key === 'Escape'){ ev.preventDefault(); ev.stopPropagation(); inp.value = ''; finish(false); }
  });
}
boardRailEl.addEventListener('click', e => {
  /* 组管理（轻量面板是唯一入口）：重命名 / 删除 / 新建 */
  const rn = e.target.closest('[data-board-grename]');
  if (rn){
    const g = groups.find(x => x.id === rn.dataset.boardGrename);
    const rowEl = rn.closest('.board-group-row');
    if (g && rowEl) boardStartGroupInput(rowEl, g.name, '组名', (ok, name) => {
      if (!ok || name === g.name) return false;
      const err = groupNameError(name, g.id);
      if (err){ toast(err); return false; }
      renameGroup(g.id, name);
      toast('已重命名为「' + name + '」');
      return true;
    });
    return;
  }
  const del = e.target.closest('[data-board-gdel]');
  if (del){
    const g = groups.find(x => x.id === del.dataset.boardGdel);
    if (!g) return;
    if (groups.length <= 1){ toast('至少保留一个分组'); return; }
    const moved = tasks.filter(t => t.gid === g.id).length;
    const fallback = groups.find(x => x.id !== g.id);
    openConfirmPop({
      container: boardViewEl,
      title: '删除「' + g.name + '」？' + (moved ? moved + ' 条任务移入「' + fallback.name + '」' : ''),
      confirmText: '删除',
      onConfirm: () => { deleteGroup(g.id); },
    });
    return;
  }
  if (e.target.closest('[data-board-newgroup]')){
    boardStartGroupInput(boardRailEl, '', '新分组名', (ok, name) => {
      if (!ok) return false;
      const err = groupNameError(name, null);
      if (err){ toast(err); return false; }
      const g = createGroup(name);
      if (!g) return false;
      toast('已新建分组「' + name + '」');
      return true;
    });
    return;
  }
  const tg = e.target.closest('[data-board-tag]');
  if (tg){
    boardTag = boardTag === tg.dataset.boardTag ? '' : tg.dataset.boardTag;
    boardRefreshAnimated();
    return;
  }
  const b = e.target.closest('[data-board-gid]');
  if (!b || b.dataset.boardGid === boardGid) return;
  boardGid = b.dataset.boardGid;
  boardRefreshAnimated();
});
document.querySelectorAll('[data-board-filter]').forEach(b => {
  b.addEventListener('click', () => {
    if (boardFilter === b.dataset.boardFilter) return;
    boardFilter = b.dataset.boardFilter;
    boardRefreshAnimated();
  });
});
document.querySelectorAll('[data-board-sort]').forEach(b => {
  b.addEventListener('click', () => {
    if (boardSort === b.dataset.boardSort) return;
    boardSort = b.dataset.boardSort;
    boardRefreshAnimated();
  });
});
/* ---------- 顶部搜索+添加合一：复用主界面逻辑 ----------
   主界面 composer 的三件套原样搬逻辑不搬 DOM：候选匹配
   candMatches/candMeta（composer.js）、一句话解析
   NexyCapture.parseCapture、拆分添加钮 .split-btn 与选组
   .gmenu（styles-composer/menus）。差别只在位置：看板框在
   顶部，候选在框下方（主界面在上方）；右侧属性只留状态/
   到期/优先级 3 枚 chip，解析出的值自动反映到 chip 上，
   点按 chip 循环改值且手动值优先于解析，防右侧堆七八个。 */
let boardAttr = { status: null, due: null, priority: null }; /* null=跟随解析/默认 */
let boardAddGid = null;      /* null=当前组/默认组，同主界面 addGid 语义 */
let boardCandList = [];
let boardCandIndex = -1;     /* -1=未用方向键选候选，回车走添加 */
let _lastBoardCandHTML = null;

function boardCapture(){
  if (!window.NexyCapture || !boardAddEl.value.trim()) return null;
  return window.NexyCapture.parseCapture(boardAddEl.value, groups, Date.now(), null);
}
function boardDueOptions(){
  const out = [{ v: '', label: '无' }];
  const names = ['今天', '明天', '后天'];
  for (let i = 0; i < 3; i++){
    const d = new Date(); d.setDate(d.getDate() + i);
    out.push({ v: localISO(d), label: names[i] });
  }
  return out;
}
function boardEffectiveAttrs(parsed){
  return {
    status: boardAttr.status || 'pending',
    due: boardAttr.due !== null ? boardAttr.due : ((parsed && parsed.due) || ''),
    priority: boardAttr.priority || (parsed && parsed.priority) || 2,
  };
}
function renderBoardAttrs(){
  const parsed = boardCapture();
  const eff = boardEffectiveAttrs(parsed);
  const dueOpt = boardDueOptions().find(o => o.v === eff.due);
  const labels = {
    status: '状态·' + (eff.status === 'done' ? '完成' : eff.status === 'ongoing' ? '进行' : '待办'),
    due: '到期·' + (dueOpt ? dueOpt.label : fmtDue(eff.due)),
    priority: '优先级·' + (PRIO_LABEL[eff.priority] || '中'),
  };
  boardComposerEl.querySelectorAll('[data-board-attr]').forEach(b => {
    const k = b.dataset.boardAttr;
    b.textContent = labels[k];
    b.classList.toggle('manual', boardAttr[k] !== null);
  });
  const caret = document.getElementById('boardAddGroupBtn');
  if (caret){
    const g = groupOf((parsed && parsed.gid) || boardAddGid ||
      (boardGid !== 'all' ? boardGid : defaultGid()));
    caret.title = '添加到「' + (g ? g.name : '收件箱') + '」，点按选组';
  }
}
function syncBoardComposer(){
  boardComposerEl.classList.toggle('active', !!boardAddEl.value.trim());
  renderBoardAttrs();
}
boardComposerEl.querySelectorAll('[data-board-attr]').forEach(b => {
  b.addEventListener('click', () => {
    const k = b.dataset.boardAttr;
    const eff = boardEffectiveAttrs(boardCapture());
    if (k === 'status'){
      const order = ['pending', 'ongoing', 'done'];
      boardAttr.status = order[(order.indexOf(eff.status) + 1) % order.length];
    } else if (k === 'due'){
      const opts = boardDueOptions();
      const i = opts.findIndex(o => o.v === eff.due);
      boardAttr.due = opts[(i + 1) % opts.length].v;
    } else {
      const order = [2, 1, 3]; /* 中→高→低 */
      boardAttr.priority = order[(order.indexOf(eff.priority) + 1) % order.length];
    }
    renderBoardAttrs();
    boardAddEl.focus({ preventScroll: true });
  });
});

/* 候选浮层：.cand-pop 样式/高亮/动画全复用主界面，只改朝向；
   键盘上下选（picker-active 同主界面父选择器），回车跳选中的，
   没选过回车就是添加，与主界面回车添加一致。 */
function renderBoardCand(){
  boardCandList = candMatches(boardAddEl.value);
  if (!boardCandList.length){ closeBoardCand(); return; }
  boardCandIndex = Math.max(-1, Math.min(boardCandIndex, boardCandList.length - 1));
  const html = boardCandList.map((t, i) =>
    '<button data-board-cand="' + esc(t.id) + '"' +
    (i === boardCandIndex ? ' class="picker-active"' : '') +
    '><span class="cand-title">' + esc(t.title) + '</span>' +
    '<span class="cand-meta">' + esc(candMeta(t)) + '</span></button>').join('');
  if (html !== _lastBoardCandHTML){ _lastBoardCandHTML = html; boardCandEl.innerHTML = html; }
  boardCandEl.hidden = false;
  requestAnimationFrame(() => boardCandEl.classList.add('show'));
}
function closeBoardCand(){
  if (!boardCandEl) return;
  boardCandEl.classList.remove('show');
  boardCandIndex = -1;
  setTimeout(() => { if (!boardCandEl.classList.contains('show')) boardCandEl.hidden = true; }, 170);
}
function flashBoardCard(id){
  requestAnimationFrame(() => {
    const el = boardColsEl.querySelector('[data-board-task="' + id + '"]');
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 650);
  });
}
function jumpBoardTask(t){
  closeBoardCand();
  boardAddEl.value = '';
  boardAttr = { status: null, due: null, priority: null };
  syncBoardComposer();
  /* 跳转同主界面 jumpToTask：切到任务所在范围再高亮，不开详情。
     看板里即组切全部、筛选切全部，保证卡片一定在列里。 */
  boardGid = 'all'; boardFilter = 'all';
  renderBoard(false);
  flashBoardCard(t.id);
  boardAddEl.focus({ preventScroll: true });
}
boardCandEl.addEventListener('click', e => {
  const b = e.target.closest('[data-board-cand]');
  if (!b) return;
  const t = tasks.find(x => x.id === b.dataset.boardCand);
  if (t) jumpBoardTask(t);
});
document.addEventListener('pointerdown', e => {
  if (boardOpen && boardCandEl.classList.contains('show')
      && !boardComposerEl.contains(e.target)) closeBoardCand();
});
document.getElementById('boardPlus').addEventListener('click', () => {
  boardAddEl.value = '';
  boardAttr = { status: null, due: null, priority: null };
  closeBoardCand(); syncBoardComposer();
  boardAddEl.focus({ preventScroll: true });
});
boardAddEl.addEventListener('focus', () => boardComposerEl.classList.add('focused'));
boardAddEl.addEventListener('blur', () => boardComposerEl.classList.remove('focused'));
boardAddEl.addEventListener('input', () => {
  boardCandIndex = -1;
  syncBoardComposer();
  renderBoardCand();
});

function boardAddTask(){
  const v = boardAddEl.value.trim();
  if (!v){
    boardComposerEl.classList.remove('shake'); void boardComposerEl.offsetWidth;
    boardComposerEl.classList.add('shake');
    setTimeout(() => boardComposerEl.classList.remove('shake'), 320);
    return;
  }
  const parsed = boardCapture() || { title: v, due: '', remindAt: 0, priority: null, gid: null, repeat: '' };
  /* 看板添加 @标签：从原文摘 @词进 tags，标题里去掉（主界面不解析，防噪音） */
  const addTags = window.__nexyNormTags
    ? window.__nexyNormTags([...v.matchAll(/@([^\s@#，,]+)/g)].map(m => m[1])) : [];
  if (addTags.length && parsed.title)
    parsed.title = parsed.title.replace(/@[^\s@#，,]+/g, '').replace(/\s{2,}/g, ' ').trim() || parsed.title;
  const eff = boardEffectiveAttrs(parsed);
  const now = Date.now();
  const gid = parsed.gid || boardAddGid || (boardGid !== 'all' ? boardGid : defaultGid());
  const t = {
    id: nid(), title: parsed.title || v, note: '', status: 'pending', done: false, files: [],
    gid, createdAt: now, due: eff.due,
    priority: eff.priority,
    completedAt: 0, completedBy: 'human', source: 'user', preview: '', agentSession: '',
    subtasks: [], sequential: false, views: 0,
    noveltyBonus: computeNoveltyBonus(tasks, smartScoreCfg(), now),
    /* 手动改到期后解析出的提醒时刻对不上新日期，宁可不提醒不误报 */
    remindAt: eff.due === (parsed.due || '') ? (parsed.remindAt || 0) : 0,
    remindedAt: 0, repeat: parsed.repeat || '', startAt: '', snoozeUntil: '', tags: addTags,
  };
  recordHistory('添加「' + t.title + '」');
  tasks.unshift(t);
  lastSendAt = now;
  boardAddEl.value = '';
  boardAttr = { status: null, due: null, priority: null };
  closeBoardCand(); syncBoardComposer();
  if (eff.status === 'done'){ window._histSuppress = (window._histSuppress || 0) + 1; setState(t, 'done'); window._histSuppress--; } /* 人绿勾/重复生成下一条全复用 */
  else if (eff.status === 'ongoing'){ t.status = 'ongoing'; persist(); render(); }
  else { persist(); render(); }
  /* render() 内已 renderBoard()（boardOpen 时），不再重复整板重建 */
  flashBoardCard(t.id); /* 同主界面发送高亮，只闪新卡自己 */
  boardAddEl.focus({ preventScroll: true });
}
boardAddEl.addEventListener('keydown', e => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp'){
    if (!boardCandList.length || boardCandEl.hidden) return;
    e.preventDefault();
    const n = boardCandList.length;
    boardCandIndex = boardCandIndex < 0
      ? (e.key === 'ArrowDown' ? 0 : n - 1)
      : (boardCandIndex + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
    renderBoardCand();
    const act = boardCandEl.querySelector('.picker-active');
    if (act) act.scrollIntoView({ block: 'nearest' });
    return;
  }
  if (e.key === 'Escape' && boardCandEl.classList.contains('show')){
    e.preventDefault(); closeBoardCand(); return;
  }
  if (e.key === 'Enter'){
    e.preventDefault();
    if (boardCandIndex >= 0 && boardCandList[boardCandIndex]){
      jumpBoardTask(boardCandList[boardCandIndex]);
      return;
    }
    boardAddTask();
  }
});
document.getElementById('boardAddBtn').addEventListener('click', boardAddTask);

/* 拆分钮右半边选组：.gmenu 样式与 closeGmenu 全复用主界面，
   菜单挂看板层、从框下方展开（主界面在添加栏上方）。 */
document.getElementById('boardAddGroupBtn').addEventListener('click', e => {
  e.stopPropagation();
  if (gmenuEl){ closeGmenu(); return; }
  const menu = document.createElement('div');
  menu.className = 'gmenu';
  const counts = groupOpenCounts();
  const cur = boardAddGid || (boardGid !== 'all' ? boardGid : defaultGid());
  menu.innerHTML = '<div class="gmenu-hd">添加到</div>' +
    groups.map(g =>
      '<button data-board-pickgid="' + esc(g.id) + '" aria-selected="' + (g.id === cur) + '">' +
      '<span class="dotmark"></span>' + esc(g.name) +
      '<span class="cnt">' + (counts.get(g.id) || 0) + '</span></button>').join('');
  boardViewEl.appendChild(menu);
  const br = e.currentTarget.getBoundingClientRect();
  const vr = boardViewEl.getBoundingClientRect();
  menu.style.right = (vr.right - br.right) + 'px';
  menu.style.top = (br.bottom - vr.top + 6) + 'px';
  menu.style.transformOrigin = 'top right';
  gmenuEl = menu;
  requestAnimationFrame(() => menu.classList.add('show'));
  menu.addEventListener('click', ev => {
    ev.stopPropagation();
    const b = ev.target.closest('[data-board-pickgid]');
    if (!b) return;
    boardAddGid = b.dataset.boardPickgid;
    closeGmenu(); renderBoardAttrs();
    boardAddEl.focus({ preventScroll: true });
  });
});

/* ---------- 卡片点击开详情 / 圆圈完成恢复 ---------- */
let boardSuppressClick = false;
document.querySelectorAll('[data-board-mode]').forEach(b => {
  b.addEventListener('click', () => boardModeSwitch(b.dataset.boardMode));
});
boardColsEl.addEventListener('click', e => {
  if (boardSuppressClick) return;
  const nav = e.target.closest('[data-board-cal]');
  if (nav){
    boardCalMonth = _shiftMonth(boardCalMonth, +nav.dataset.boardCal);
    renderBoard(true);
    return;
  }
  const chk = e.target.closest('[data-board-check]');
  if (chk){
    const t = tasks.find(x => x.id === chk.dataset.boardCheck);
    if (t) setState(t, t.done ? 'pending' : 'done');
    return;
  }
  const tg = e.target.closest('[data-board-tag]');
  if (tg){
    boardTag = boardTag === tg.dataset.boardTag ? '' : tg.dataset.boardTag;
    boardRefreshAnimated();
    return;
  }
  const te = e.target.closest('[data-board-tagedit]');
  if (te){
    const t = tasks.find(x => x.id === te.dataset.boardTagedit);
    if (t) boardEditTags(t, te);
    return;
  }
  const card = e.target.closest('[data-board-task]');
  if (!card) return;
  const t = tasks.find(x => x.id === card.dataset.boardTask);
  if (t) openDetail(t);
});
/* 标签编辑：卡片 @ 就地输入，逗号/空格分隔，回车或失焦保存，Esc 取消。
   只在看板出现；主面板与详情不显示标签，防噪音（用户定）。 */
function boardEditTags(t, anchor){
  document.querySelectorAll('.board-tag-pop').forEach(el => el.remove());
  const pop = document.createElement('div');
  pop.className = 'board-tag-pop';
  pop.innerHTML = '<input type="text" placeholder="标签，逗号分隔，如 等待, 电脑前" autocomplete="off" spellcheck="false">';
  boardViewEl.appendChild(pop);
  const inp = pop.querySelector('input');
  inp.value = (Array.isArray(t.tags) ? t.tags : []).join(', ');
  const ar = anchor.getBoundingClientRect(), vr = boardViewEl.getBoundingClientRect();
  pop.style.left = Math.max(8, Math.min(ar.left - vr.left - 180, vr.width - 248)) + 'px';
  pop.style.top = (ar.bottom - vr.top + 6) + 'px';
  requestAnimationFrame(() => pop.classList.add('show'));
  inp.focus(); inp.select();
  let done = false;
  const finish = ok => {
    if (done) return; done = true;
    pop.remove();
    if (!ok) return;
    const next = window.__nexyNormTags
      ? window.__nexyNormTags(inp.value.split(/[,，\s]+/)) : [];
    if (JSON.stringify(next) === JSON.stringify(t.tags || [])) return;
    recordHistory('改标签「' + t.title + '」');
    t.tags = next;
    logActivity('改标签「' + t.title + '」' + (next.length ? ' @' + next.join(' @') : '（清空）'));
    persist(); render();
  };
  inp.addEventListener('blur', () => finish(true), { once: true });
  inp.addEventListener('keydown', ev => {
    ev.stopPropagation();
    if (ev.key === 'Enter'){ ev.preventDefault(); inp.blur(); }
    if (ev.key === 'Escape'){ ev.preventDefault(); finish(false); }
  });
  pop.addEventListener('pointerdown', ev => ev.stopPropagation());
}
boardColsEl.addEventListener('keydown', e => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const card = e.target.closest && e.target.closest('[data-board-task]');
  if (!card || e.target.closest('[data-board-check]')) return;
  e.preventDefault();
  const t = tasks.find(x => x.id === card.dataset.boardTask);
  if (t) openDetail(t);
});

/* ---------- 拖卡换列：浮起跟手 + 占位让位 + 落列归位 ----------
   只动 transform/opacity；占位是布局元素但只在拖拽期存在，
   其它卡片靠占位自然让位（Kaneo 同款思路，自己实现）。 */
let boardDrag = null;
boardColsEl.addEventListener('pointerdown', e => {
  if (boardMode !== 'kanban') return; /* 非看板视图不拖卡 */
  if (e.button !== 0 || e.target.closest('[data-board-check],[data-board-tag],[data-board-tagedit]')) return;
  const card = e.target.closest('[data-board-task]');
  if (!card) return;
  boardDrag = {
    id: card.dataset.boardTask, card,
    startX: e.clientX, startY: e.clientY,
    active: false, ghost: null, ph: null, colKey: null, pointerId: e.pointerId,
  };
  /* capture 到卡片：拖出窗口外 move/up 仍回卡片（冒泡到 window 处理器），
     不丢 pointerup 让 ghost 残留；click 目标仍是卡片，不影响点开详情。 */
  try { card.setPointerCapture(e.pointerId); } catch (_) {}
});
window.addEventListener('pointermove', e => {
  const d = boardDrag;
  if (!d || e.pointerId !== d.pointerId) return;
  if (!(e.buttons & 1)){ endBoardDrag(false); return; } /* 松手漏了：取消拖拽收尾 */
  if (!d.active){
    if (Math.hypot(e.clientX - d.startX, e.clientY - d.startY) < 4) return;
    d.active = true;
    const r = d.card.getBoundingClientRect();
    d.offX = e.clientX - r.left; d.offY = e.clientY - r.top;
    d.ghost = d.card.cloneNode(true);
    d.ghost.classList.add('board-ghost');
    d.ghost.style.width = r.width + 'px';
    d.ghost.style.left = r.left + 'px';
    d.ghost.style.top = r.top + 'px';
    document.body.appendChild(d.ghost);
    d.ph = document.createElement('div');
    d.ph.className = 'board-ph';
    d.ph.style.height = r.height + 'px';
    d.card.after(d.ph);
    /* 源卡直接隐藏、占位顶替原位：放回原处时占位在 ghost 正下方，
       不再出现源卡+空占位框双份高度（用户截图反馈） */
    d.card.style.display = 'none';
    d.card.classList.add('drag-src');
    document.body.classList.add('board-dragging');
    d.gx = e.clientX - d.offX - r.left; d.gy = e.clientY - d.offY - r.top;
    d.tx = d.gx; d.ty = d.gy; d.lastBody = null; d.lastBefore = undefined;
    d.lift = 0; d.tilt = 0;
    const stepGhost = () => {
      if (!boardDrag || boardDrag !== d || !d.ghost) return;
      /* 拿起手感：lift 渐进放大+阴影已在 ghost 上，横移速度带微倾，
         停下自动回正；跟手 lerp .38 不拖泥也不生硬跳 */
      d.lift += (1 - d.lift) * .16;
      const vx = d.tx - d.gx;
      d.gx += vx * .38; d.gy += (d.ty - d.gy) * .38;
      const wantTilt = Math.max(-2.2, Math.min(2.2, vx * .05));
      d.tilt += (wantTilt - d.tilt) * .14;
      d.ghost.style.transform =
        'translate(' + d.gx + 'px,' + d.gy + 'px) scale(' +
        (1 + .03 * d.lift).toFixed(4) + ') rotate(' + (d.tilt * d.lift).toFixed(3) + 'deg)';
      d.raf = requestAnimationFrame(stepGhost);
    };
    d.raf = requestAnimationFrame(stepGhost);
  }
  e.preventDefault();
  d.tx = e.clientX - d.offX - parseFloat(d.ghost.style.left);
  d.ty = e.clientY - d.offY - parseFloat(d.ghost.style.top);
  /* 目标列与插入位：按列矩形与卡片中点判定 */
  let targetBody = null, targetKey = null;
  boardColsEl.querySelectorAll('[data-board-body]').forEach(body => {
    const r = body.closest('.board-col').getBoundingClientRect();
    if (e.clientX >= r.left && e.clientX <= r.right){ targetBody = body; targetKey = body.dataset.boardBody; }
  });
  if (!targetBody) return;
  d.colKey = targetKey;
  boardColsEl.querySelectorAll('.board-col').forEach(c =>
    c.classList.toggle('drop-hint', c.dataset.boardCol === targetKey));
  const empty = targetBody.querySelector('.board-empty');
  if (empty) empty.remove();
  let before = null;
  targetBody.querySelectorAll('.board-card:not(.drag-src)').forEach(c => {
    if (before) return;
    const r = c.getBoundingClientRect();
    if (e.clientY < r.top + r.height / 2) before = c;
  });
  if (d.lastBody === targetBody && d.lastBefore === before) return;
  /* FLIP 让位：占位移动前后量其它卡矩形，差值 transform 动画归零，
     卡片滑开而不是跳格（拖动画顺滑） */
  const cards = [...boardColsEl.querySelectorAll('.board-card:not(.drag-src)')];
  const rects = new Map(cards.map(c => [c, c.getBoundingClientRect()]));
  if (before) targetBody.insertBefore(d.ph, before);
  else targetBody.appendChild(d.ph);
  d.lastBody = targetBody; d.lastBefore = before;
  cards.forEach(c => {
    const a = rects.get(c), b = c.getBoundingClientRect();
    const dx = a.left - b.left, dy = a.top - b.top;
    if ((dx || dy) && c.animate) c.animate(
      [{ transform: 'translate(' + dx + 'px,' + dy + 'px)' }, { transform: 'none' }],
      { duration: 180, easing: 'cubic-bezier(.22,1,.36,1)' });
  });
});
function endBoardDrag(commit){
  const d = boardDrag;
  if (!d) return;
  boardDrag = null;
  try { d.card.releasePointerCapture(d.pointerId); } catch (_) {}
  if (!d.active) return;
  if (d.raf) cancelAnimationFrame(d.raf);
  boardSuppressClick = true;
  setTimeout(() => { boardSuppressClick = false; }, 80);
  document.body.classList.remove('board-dragging');
  boardColsEl.querySelectorAll('.board-col.drop-hint')
    .forEach(c => c.classList.remove('drop-hint'));
  const t = tasks.find(x => x.id === d.id);
  const nextCard = d.ph ? d.ph.nextElementSibling : null;
  const nextId = nextCard && nextCard.dataset ? nextCard.dataset.boardTask : null;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    if (d.ghost) d.ghost.remove();
    if (d.ph) d.ph.remove();
    if (d.card){ d.card.classList.remove('drag-src'); d.card.style.display = ''; }
    if (!commit || !t || !d.colKey){ renderBoard(false); return; }
    /* 顺序：按占位后一张卡定位插入 tasks（手动排序即数组序） */
    recordHistory('看板移动「' + t.title + '」');
    const from = tasks.indexOf(t);
    if (from >= 0) tasks.splice(from, 1);
    const at = nextId ? tasks.findIndex(x => x.id === nextId) : -1;
    if (at >= 0) tasks.splice(at, 0, t); else tasks.push(t);
    if (boardColOf(t) !== d.colKey){
      /* setState 内部 render+persist：完成人绿勾/重复生成下一条全复用 */
      window._histSuppress = (window._histSuppress || 0) + 1;
      setState(t, d.colKey === 'done' ? 'done' : d.colKey);
      window._histSuppress--;
      /* 待办↔进行 setState 只原地更新主列表圆点、不 render，
         看板 DOM 还停在原列：ghost 落位后源卡在原列恢复显示，
         看起来像在目的地停一秒又闪回去。落位后必须重渲染看板
         （完成/恢复路径 render() 已含 renderBoard，重复一次无害
         但为省整板重建只补未覆盖的待办↔进行）。 */
      if (d.colKey !== 'done' && !t.done) renderBoard(false);
    } else {
      persist(); render();
    }
    /* render() 内已 renderBoard()，不再重复整板重建 */
  };
  /* 落列归位：ghost 飞到占位矩形再提交。松手即收阴影——
     boxShadow 与 transform 同步 190ms 收掉，不再落位后阴影还拖着
     （2026-12-13 用户反馈松手阴影消失慢、不顺手） */
  if (commit && d.ghost && d.ph && d.ghost.animate){
    const pr = d.ph.getBoundingClientRect();
    const sh = getComputedStyle(d.ghost).boxShadow;
    const anim = d.ghost.animate([
      { transform: d.ghost.style.transform, opacity: 1, boxShadow: sh },
      { transform: 'translate(' + (pr.left - parseFloat(d.ghost.style.left)) + 'px,' +
          (pr.top - parseFloat(d.ghost.style.top)) + 'px) scale(1) rotate(0deg)',
        opacity: 1, boxShadow: '0 0 0 0 rgba(0,0,0,0)' },
    ], { duration: 190, easing: 'cubic-bezier(.22,1,.36,1)', fill: 'forwards' });
    anim.onfinish = finish;
    setTimeout(finish, 260); /* WAAPI 被打断兜底 */
  } else finish();
}
window.addEventListener('pointerup', e => {
  if (boardDrag && e.pointerId === boardDrag.pointerId) endBoardDrag(true);
});
window.addEventListener('pointercancel', e => {
  if (boardDrag && e.pointerId === boardDrag.pointerId) endBoardDrag(false);
});
window.addEventListener('blur', () => { if (boardDrag) endBoardDrag(false); });

/* 设置入口：自认 data-act，与 perf-guide 同模式，不动 settings-data */
document.addEventListener('click', e => {
  const act = e.target.closest && e.target.closest('[data-act="open-board"]');
  if (act) openBoard();
});

/* ============================================================
   撤销 + 活动日志 + 键盘全流程（2026-12-14 用户按序做 1/2/4）
   撤销：变更前快照栈（groups+tasks 深拷贝，cap 30），Ctrl+Z /
   toast「撤销」；Ctrl+Shift+Z / Ctrl+Y 重做。滚轮连改同 key
   1.2s 内合并为一步，保留最初快照。
   活动日志：settings.activity_log 独立键 cap 200，面板与 MCP
   共写；设置 Agent/MCP 区显示最近 8 条。谁/何时/改了什么。
   键盘：↑↓ 选任务、Enter 详情、Space 完成/恢复、1/2/3 优先级、
   E 改期（开详情+日历）、Delete 删除（可撤销）。输入框/编辑中/
   弹窗开着时不抢键；看板内同套键作用于卡片。
   ============================================================ */
let activityLog = [];
let _activityClearedAt = 0; /* 清空水位：at<=此值的条目合并回来也丢弃，防复活 */
let _activityChain = Promise.resolve(); /* 串行链：写前重读合并按序执行不交错 */
let _undoStack = [], _redoStack = [], _lastHistKey = '', _lastHistAt = 0;
const _cloneData = () => JSON.parse(JSON.stringify({ groups, tasks }));
const _activityId = () => 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
function _mergeActivityLocal(a, b){
  const D = window.NexyDataSafety;
  if (D && D.mergeActivityLogs) return D.mergeActivityLogs(a, b, _activityClearedAt);
  return (Array.isArray(b) ? b : a || []).slice(-200);
}
function _saveActivity(opts){
  const snapshot = activityLog.slice();
  const o = opts || {};
  if (o.clear) o.clearedAt = _activityClearedAt;
  _activityChain = _activityChain.then(async () => {
    if (!(window.NexyStore && window.NexyStore.saveActivity)) return;
    /* store 写前重读并集合并，返回合并结果；与当前内存再并一次，
       不覆盖排队期间新记的条目，清空水位防旧条目复活 */
    const merged = await window.NexyStore.saveActivity(snapshot, o);
    if (Array.isArray(merged)) activityLog = _mergeActivityLocal(merged, activityLog);
    renderActivityLog();
  }).catch(() => {});
  renderActivityLog();
  return _activityChain;
}
function logActivity(text, actor){
  activityLog.push({
    id: _activityId(),
    /* 清空后同毫秒新记的条目 at 必须越过水位，否则被防复活误吞 */
    at: Math.max(Date.now(), _activityClearedAt ? _activityClearedAt + 1 : 0),
    actor: actor || 'human', text: String(text || ''),
  });
  if (activityLog.length > 200) activityLog = activityLog.slice(-200);
  _saveActivity();
}
/* 变更前调用：recordHistory('删除「x」')。opts.key 合并连改；
   opts.log=false 只留撤销快照不写日志（Agent 外部写已由 MCP 记）。 */
function recordHistory(label, opts){
  if (window._histSuppress > 0) return;
  const o = opts || {};
  const now = Date.now();
  const key = o.key || label;
  const coalesce = key === _lastHistKey && now - _lastHistAt < 1200 && _undoStack.length;
  if (!coalesce){
    _undoStack.push({ label, snap: _cloneData() });
    if (_undoStack.length > 30) _undoStack.shift();
    _redoStack = [];
  } else if (_undoStack.length) _undoStack[_undoStack.length - 1].label = label;
  _lastHistKey = key; _lastHistAt = now;
  if (o.log === false) return;
  if (coalesce && activityLog.length){
    const last = activityLog[activityLog.length - 1];
    last.at = now; last.text = label; _saveActivity();
  } else logActivity(label, o.actor);
}
function _applySnap(snap){
  /* 撤销/重做全量替换先对账：diff bump、在场清墓碑、消失记墓碑，
     否则同步合并会把撤销结果打回/把已删记录复活 */
  if (typeof reconcileFullReplaceData === 'function'){
    const r = reconcileFullReplaceData(snap.groups, snap.tasks);
    groups = r.groups; tasks = r.tasks;
  } else {
    groups = snap.groups; tasks = snap.tasks;
  }
  if (!groups.some(g => g.id === activeGid)) activeGid = groups.length ? groups[0].id : 'g0';
  if (currentView.type === 'group' && !groups.some(g => g.id === currentView.gid))
    currentView = { type: 'smart' };
  recentViewed = recentViewed.filter(id => tasks.some(t => t.id === id));
  settings.recentViewed = recentViewed;
  if (detailId && !tasks.some(t => t.id === detailId)) closeDetail();
  if (window.NexyStore && window.NexyStore.markFullReplace) window.NexyStore.markFullReplace();
  persist(); render();
  if (detailId) renderDetail();
}
function undoHistory(){
  const item = _undoStack.pop();
  if (!item){ toast('没有可撤销的操作'); return false; }
  _redoStack.push({ label: item.label, snap: _cloneData() });
  _lastHistKey = '';
  _applySnap(item.snap);
  logActivity('撤销：' + item.label);
  toast('已撤销：' + item.label, '重做', redoHistory);
  return true;
}
function redoHistory(){
  const item = _redoStack.pop();
  if (!item){ toast('没有可重做的操作'); return false; }
  _undoStack.push({ label: item.label, snap: _cloneData() });
  _lastHistKey = '';
  _applySnap(item.snap);
  logActivity('重做：' + item.label);
  toast('已重做：' + item.label, '撤销', undoHistory);
  return true;
}
function renderActivityLog(){
  const el = document.getElementById('activityLog');
  if (!el) return;
  const rows = activityLog.slice(-8).reverse();
  el.innerHTML = rows.length ? rows.map(e => {
    const d = new Date(Number(e.at) || 0);
    const p = n => String(n).padStart(2, '0');
    const when = (d.getMonth() + 1) + '/' + d.getDate() + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    return '<div class="act-row"><span class="act-when num">' + when + '</span>' +
      '<span class="act-who' + (e.actor === 'agent' ? ' agent' : '') + '">' +
      (e.actor === 'agent' ? 'Agent' : '你') + '</span>' +
      '<span class="act-text">' + esc(e.text || '') + '</span></div>';
  }).join('') : '<div class="act-row"><span class="act-text">暂无记录</span></div>';
}
async function loadActivityLog(){
  try {
    if (window.NexyStore && window.NexyStore.loadActivityState){
      const st = await window.NexyStore.loadActivityState();
      if (st && Number(st.clearedAt) > _activityClearedAt)
        _activityClearedAt = Number(st.clearedAt);
      /* 启动合并：与内存已有条目（加载完成前记的）集合并，不整表替换丢条目 */
      if (st && Array.isArray(st.list))
        activityLog = _mergeActivityLocal(st.list, activityLog);
    } else if (window.NexyStore && window.NexyStore.loadActivity){
      const v = await window.NexyStore.loadActivity();
      if (Array.isArray(v)) activityLog = _mergeActivityLocal(v, activityLog);
    }
  } catch (_) {}
  renderActivityLog();
}
document.addEventListener('click', e => {
  const act = e.target.closest && e.target.closest('[data-act="clear-activity"]');
  if (!act) return;
  _activityClearedAt = Date.now(); /* 水位先行：并发旧条目合并回来也丢弃 */
  activityLog = [];
  _saveActivity({ clear: true });
  toast('活动日志已清空');
});
loadActivityLog();

/* ---------- 键盘全流程 ---------- */
window.kbSelId = null;
function _kbRows(){
  if (typeof boardOpen !== 'undefined' && boardOpen)
    return [...document.querySelectorAll('.board-card[data-board-task]')];
  return [...listEl.querySelectorAll('.task[data-id]')];
}
function _kbIdOf(el){ return el.dataset.boardTask || el.dataset.id; }
function kbSelect(id, focus){
  window.kbSelId = id;
  document.querySelectorAll('.task.kb-sel').forEach(el => el.classList.remove('kb-sel'));
  const el = _kbRows().find(x => _kbIdOf(x) === id);
  if (el){
    if (el.classList.contains('task')) el.classList.add('kb-sel');
    el.scrollIntoView({ block: 'nearest' });
    if (focus !== false) el.focus({ preventScroll: true });
  }
  return el;
}
function _kbMove(dir){
  const rows = _kbRows();
  if (!rows.length) return;
  let i = rows.findIndex(x => _kbIdOf(x) === window.kbSelId);
  if (i < 0) i = dir > 0 ? -1 : rows.length;
  i = Math.max(0, Math.min(rows.length - 1, i + dir));
  kbSelect(_kbIdOf(rows[i]));
}
function _kbTask(){
  const id = window.kbSelId || detailId;
  return id ? tasks.find(t => t.id === id) : null;
}
document.addEventListener('keydown', e => {
  const ae = document.activeElement;
  const typing = ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable);
  const mod = e.ctrlKey || e.metaKey;
  if (mod && !e.altKey && (e.key === 'z' || e.key === 'Z')){
    if (typing || (typeof capturing !== 'undefined' && capturing)) return;
    e.preventDefault();
    if (e.shiftKey) redoHistory(); else undoHistory();
    return;
  }
  if (mod && !e.altKey && (e.key === 'y' || e.key === 'Y')){
    if (typing) return;
    e.preventDefault(); redoHistory(); return;
  }
  if (typing || mod || e.altKey) return;
  if (typeof capturing !== 'undefined' && capturing) return;
  /* 弹窗/菜单/候选开着时让它们自己的键盘处理（状态弹窗 1/2/3 等） */
  if (typeof popEl !== 'undefined' && popEl) return;
  if (typeof calPopEl !== 'undefined' && calPopEl) return;
  if (typeof confirmPopEl !== 'undefined' && confirmPopEl) return;
  if (typeof gmenuEl !== 'undefined' && gmenuEl) return;
  const panel = document.getElementById('panel');
  if (panel && panel.classList.contains('show-settings') &&
      !(typeof boardOpen !== 'undefined' && boardOpen)) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp'){
    /* 焦点在按钮/子任务行上时不抢（它们有自己的回车/空格语义） */
    if (ae && ae.closest && ae.closest('button, .sub-row') &&
        !ae.classList.contains('task') && !ae.classList.contains('board-card')) return;
    e.preventDefault(); _kbMove(e.key === 'ArrowDown' ? 1 : -1); return;
  }
  const t = _kbTask();
  if (!t) return;
  const focusedRow = ae && ae.closest && ae.closest('.task, .board-card');
  if (!focusedRow && !detailId) return; /* 没选中行、没开详情：普通打字不触发 */
  if (e.key === 'Enter'){
    if (ae && ae.closest && ae.closest('button')) return;
    e.preventDefault(); openDetail(t);
  } else if (e.key === ' '){
    if (ae && ae.tagName === 'BUTTON' && !ae.classList.contains('board-card')) return;
    e.preventDefault();
    setState(t, t.done ? 'pending' : 'done');
    toast(t.done ? '已完成「' + t.title + '」' : '已恢复「' + t.title + '」', '撤销', undoHistory);
  } else if (e.key === '1' || e.key === '2' || e.key === '3'){
    e.preventDefault();
    const p = +e.key;
    recordHistory('「' + t.title + '」优先级改为' + PRIO_LABEL[p], { key: 'prio:' + t.id });
    t.priority = p; persist(); render();
    if (detailId === t.id) renderDetail();
    kbSelect(t.id);
  } else if (e.key === 'e' || e.key === 'E'){
    e.preventDefault();
    openDetail(t);
    setTimeout(() => {
      const btn = document.querySelector('.detail-card [data-d-wheel="due"]');
      if (btn && detailTask() === t) openCalPop(btn, t);
    }, 60);
  } else if (e.key === 'Delete'){
    e.preventDefault(); deleteTask(t);
  }
});

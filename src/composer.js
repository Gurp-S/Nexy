/* ============================================================
   Composer
   ============================================================ */
const input = document.getElementById('addInput');
const composer = document.getElementById('composer');
const composerEl = composer; /* FAB 变形的状态挂在 #composer 的 .open 类上 */
const candPopEl = document.getElementById('candPop');
const captureChipsEl = document.getElementById('captureChips');
let _lastCandHTML = null; /* 候选/父选择器共用同一浮层：HTML 未变跳过 innerHTML 重建 */
function setCandHTML(html){
  if (html !== _lastCandHTML){ _lastCandHTML = html; candPopEl.innerHTML = html; }
  candPopEl.hidden = false;
  requestAnimationFrame(() => candPopEl.classList.add('show'));
}
/* ---------- 添加子任务三路径（2026-12-12 最终方案） ----------
   a 上下文直达：选中任务（详情开/子任务展开）点 +，目标标签直达；
   b > 两段式：打 > 或点目标标签，浮层先选父任务（默认最近+智能，
     打字按父标题过滤），再写子任务——不依赖子/父共同关键词；
   c Tab 转换：已打文字保留为草稿，浮层选父任务后回车挂上。
   子任务模式一句话解析日期/优先级作用于子任务；#分组忽略
   （子任务无分组，解析时排除 group，片段留在标题里明示）。 */
let composerSubParentId = null;
let parentPickerOpen = false;
let pickerDraft = '';
let pickerIndex = 0;
const composerTargetEl = document.getElementById('composerTarget');
function composerSubParent(){
  return composerSubParentId ? tasks.find(t => t.id === composerSubParentId && !t.done) : null;
}
function contextSubParent(){
  if (!settings.subtasks) return null;
  const byDetail = detailId && tasks.find(t => t.id === detailId && !t.done);
  if (byDetail) return byDetail;
  if (lastExpandedSubId && expandedSubs.has(lastExpandedSubId)){
    return tasks.find(t => t.id === lastExpandedSubId && !t.done) || null;
  }
  return null;
}
function renderComposerTarget(){
  const parent = composerSubParent();
  composerEl.classList.toggle('sub-mode', !!parent);
  composerEl.classList.toggle('has-target', !!parent);
  if (!parent){
    if (composerSubParentId) composerSubParentId = null;
    composerTargetEl.hidden = true;
    composerTargetEl.innerHTML = '';
    if (!parentPickerOpen) input.placeholder = '一句话添加待办，> 添加子待办';
    return;
  }
  composerTargetEl.hidden = false;
  composerTargetEl.innerHTML =
    `<button type="button" class="composer-target-main" data-target-pick title="切换父任务">添加到「${esc(parent.title)}」</button>` +
    `<button type="button" class="composer-target-x" data-target-clear title="切回添加普通待办" aria-label="切回添加普通待办">×</button>`;
  if (!parentPickerOpen) input.placeholder = '添加子任务';
}
function setComposerSubParent(parent){
  composerSubParentId = parent ? parent.id : null;
  renderComposerTarget();
  renderCaptureChips();
}
function openComposerForSubtask(parent){
  if (!parent) return;
  setComposerSubParent(parent);
  setComposerOpen(true, { keepTarget: true });
  requestAnimationFrame(() => input.focus({ preventScroll: true }));
}
/* 父任务选择器候选（纯函数，check:boot 覆盖）：默认最近查看+智能
   去重在前、其余未完成按创建时间倒序；打字只按父标题过滤。 */
function parentPickerCandidates(list, recentIds, smartList, query){
  const alive = (list || []).filter(t => t && !t.done);
  const byId = new Map(alive.map(t => [t.id, t]));
  const ordered = [];
  const seen = new Set();
  const push = t => { if (t && byId.has(t.id) && !seen.has(t.id)){ seen.add(t.id); ordered.push(byId.get(t.id)); } };
  (recentIds || []).forEach(id => push(byId.get(id)));
  (smartList || []).forEach(push);
  alive.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).forEach(push);
  const q = String(query || '').replace(/^>/, '').trim().toLowerCase();
  if (!q) return ordered;
  return ordered.filter(t => t.title.toLowerCase().includes(q));
}
function pickerQuery(){
  return input.value.replace(/^>/, '').trim();
}
/* 候选/父选择器 DOM 封顶 50（CSS 只露 4 条滚动）：击键不再为全部
   匹配建按钮节点。父候选有序列表（最近+智能+创建时间倒序）在选择器
   打开期间缓存一份，逐键只做标题过滤，不再重跑 smartTasks+全量排序；
   打开时失效重算，任务在选择器开着时被改的极端情况不追。 */
const CAND_CAP = 50;
let _parentOrderedCache = null;
const _titleLowerCache = new WeakMap(); /* task -> {title, lower}，标题变了自动失效 */
function titleLower(t){
  const hit = _titleLowerCache.get(t);
  if (hit && hit.title === t.title) return hit.lower;
  const lower = t.title.toLowerCase();
  _titleLowerCache.set(t, { title: t.title, lower });
  return lower;
}
function parentPickerList(){
  if (!_parentOrderedCache)
    _parentOrderedCache = parentPickerCandidates(tasks, recentViewed, smartTasks(), '');
  const q = pickerQuery().toLowerCase();
  const out = [];
  for (const t of _parentOrderedCache){
    if (t.done) continue;
    if (!q || titleLower(t).includes(q)){ out.push(t); if (out.length >= CAND_CAP) break; }
  }
  return out;
}
function renderParentPicker(){
  if (!parentPickerOpen) return;
  const list = parentPickerList();
  pickerIndex = Math.max(0, Math.min(pickerIndex, list.length - 1));
  setCandHTML(list.length
    ? list.map((t, i) =>
      `<button data-parent-pick="${t.id}" class="${i === pickerIndex ? 'picker-active' : ''}"><span class="cand-title">${esc(t.title)}</span><span class="cand-meta">${esc(candMeta(t))}</span></button>`).join('')
    : '<div class="cand-empty">没有匹配的父任务</div>');
}
function openParentPicker(draft){
  _parentOrderedCache = null;
  parentPickerOpen = true;
  pickerDraft = draft || '';
  pickerIndex = 0;
  input.placeholder = '选择父任务';
  closeGmenu();
  renderCaptureChips();
  renderParentPicker();
  input.focus({ preventScroll: true });
}
function closeParentPicker(restoreDraft){
  _parentOrderedCache = null;
  parentPickerOpen = false;
  if (restoreDraft != null) input.value = restoreDraft;
  pickerDraft = '';
  closeCandPop();
  renderComposerTarget();
  syncComposer();
  renderCaptureChips();
}
function selectParentForSubtask(parent){
  if (!parent) return;
  const draft = pickerDraft;
  _parentOrderedCache = null;
  parentPickerOpen = false;
  pickerDraft = '';
  input.value = draft;
  setComposerSubParent(parent);
  closeCandPop();
  syncComposer();
  renderCaptureChips();
  input.focus({ preventScroll: true });
}
composerTargetEl.addEventListener('click', e => {
  if (e.target.closest('[data-target-clear]')){
    setComposerSubParent(null);
    closeCandPop();
    input.focus({ preventScroll: true });
    return;
  }
  if (e.target.closest('[data-target-pick]')){
    const draft = input.value;
    input.value = '';
    openParentPicker(draft);
  }
});


/* FLIP morph（2026-12-12）：点击先小幅竖压 120ms
   （.pressing scale(.94,.88)），再切 .open，三件套
   transform/opacity 同步 360ms 弹性 ease-out 展开；
   收起同样先压再吸回。保留上下文子任务等定稿逻辑。 */
let composerPressTimer = null;
let composerOpeningTimer = null;
let composerClosingTimer = null;
function setComposerOpen(v, opts){
  const wasOpen = composerEl.classList.contains('open');
  clearTimeout(composerClosingTimer);
  if (v) composerEl.classList.remove('closing');
  else if (wasOpen){
    /* 关闭瞬间先无过渡隐藏输入/目标标签，再切模式恢复普通占位；
       否则占位已变而输入仍在 90ms 淡出，会闪现“> 添加子待办”。 */
    composerEl.classList.add('closing');
    input.blur();
  }
  const apply = () => {
    composerEl.classList.remove('pressing');
    composerEl.classList.toggle('open', v);
    if (v){
      composerEl.classList.remove('closing');
      composerEl.classList.add('opening');
      syncComposer(); /* 重开按草稿恢复添加按钮显隐（关栏时CSS门已藏） */
      clearTimeout(composerOpeningTimer);
      composerOpeningTimer = setTimeout(() => composerEl.classList.remove('opening'), 380);
      if (!wasOpen && !(opts && opts.keepTarget) && !(opts && opts.context === false)){
        const ctx = contextSubParent();
        if (ctx) setComposerSubParent(ctx);
      }
      renderCaptureChips(); renderCandPop(); /* 重开按保留草稿恢复解析标签与搜索候选 */
      setTimeout(() => { if (composerEl.classList.contains('open')) input.focus({ preventScroll:true }); }, 380);
    } else {
      parentPickerOpen = false; pickerDraft = '';
      setComposerSubParent(null);
      closeCandPop(); renderCaptureChips(); input.blur();
      /* .closing 保持到收起 morph 结束才撤，期间内容恒不可见；
         提前重开会在上方清 timer 并移除 closing。 */
      composerClosingTimer = setTimeout(() => composerEl.classList.remove('closing'), 380);
    }
  };
  if (wasOpen === v){ apply(); return; }
  clearTimeout(composerPressTimer);
  composerEl.classList.add('pressing');
  composerPressTimer = setTimeout(apply, 120);
}
document.querySelector('.composer-plus').addEventListener('click', e => {
  e.stopPropagation();
  setComposerOpen(!composerEl.classList.contains('open'));
});
composerEl.addEventListener('click', () => {
  if (!composerEl.classList.contains('open')) setComposerOpen(true);
});

function syncComposer(){ composer.classList.toggle('active', !!input.value.trim()); }

/* ---------- 0.5.7 一句话捕获预览 ----------
   解析纯逻辑在 capture-parse.js。预览标签显示在添加栏上方
   （添加栏钉在面板底部，下方无空间）；点标签取消该项解析，
   片段回到标题。候选浮层逻辑不变，标签在时浮层上移避让。 */
let captureCancelled = new Set();
function currentCapture(){
  if (!window.NexyCapture) return null;
  const exclude = composerSubParent() ? new Set([...captureCancelled, 'group', 'repeat']) : captureCancelled;
  return window.NexyCapture.parseCapture(input.value, groups, Date.now(), exclude);
}
let _lastChipsHTML = null;
function renderCaptureChips(){
  const box = captureChipsEl;
  if (!box) return;
  const parsed = composerEl.classList.contains('open') && !parentPickerOpen && input.value.trim() ? currentCapture() : null;
  const chips = parsed ? parsed.chips : [];
  composerEl.classList.toggle('has-chips', chips.length > 0);
  if (!chips.length){
    box.hidden = true;
    if (_lastChipsHTML !== ''){ _lastChipsHTML = ''; box.innerHTML = ''; }
    return;
  }
  const html = chips.map(c =>
    `<button type="button" class="capture-chip" data-chip="${c.kind}" title="点一下取消这项解析">${esc(c.label)}<span aria-hidden="true">×</span></button>`).join('');
  if (html !== _lastChipsHTML){ _lastChipsHTML = html; box.innerHTML = html; }
  box.hidden = false;
}
captureChipsEl.addEventListener('click', e => {
  const b = e.target.closest('[data-chip]');
  if (!b) return;
  captureCancelled.add(b.dataset.chip);
  renderCaptureChips();
  input.focus({ preventScroll:true });
});
input.addEventListener('input', () => {
  if (!input.value.trim()) captureCancelled = new Set();
  if (parentPickerOpen){ pickerIndex = 0; syncComposer(); renderParentPicker(); return; }
  if (input.value.startsWith('>')){
    /* > 两段式第一段：> 后文字只过滤父任务标题 */
    openParentPicker('');
    syncComposer();
    return;
  }
  syncComposer(); renderCaptureChips(); renderCandPop();
});

/* ---------- 候选浮层：输入自然语言时在输入框上方弹出 ----------
   只做简单规则，不做语义理解、不加向量：
   关键词匹配（标题 + 备注，含整串子串）；“今天”= 今天全部待办；
   “11号”= 11 号全部待办。固定显示 4 条（CSS max-height），超出滚轮滚动。 */
const _hayCache = new WeakMap(); /* task -> {title, note, hay}，标题/备注变了自动失效 */
function candHay(t){
  const note = t.note || '';
  const hit = _hayCache.get(t);
  if (hit && hit.title === t.title && hit.note === note) return hit.hay;
  const hay = (t.title + ' ' + note).toLowerCase();
  _hayCache.set(t, { title: t.title, note, hay });
  return hay;
}
function candMatches(q){
  const s = (q || '').trim();
  if (s.length < 2) return []; /* 单字符不触发：打 n 不再因 token 弹候选 */
  const out = [];
  const push = t => { out.push(t); return out.length >= CAND_CAP; };
  if (s.includes('今天')){
    const todayStr = localISO(new Date());
    for (const t of tasks) if (!t.done && t.due === todayStr && push(t)) break;
    return out;
  }
  const mDay = s.match(/(\d{1,2})号/);
  if (mDay){
    const d = +mDay[1];
    for (const t of tasks) if (!t.done && t.due && +t.due.split('-')[2] === d && push(t)) break;
    return out;
  }
  const lower = s.toLowerCase();
  const keys = s.split(/[\s,，。；;]+/).filter(k => k.length >= 2).map(k => k.toLowerCase());
  for (const t of tasks){
    if (t.done) continue;
    const hay = candHay(t);
    if ((hay.includes(lower) || keys.some(k => hay.includes(k))) && push(t)) break;
  }
  return out;
}
function candMeta(t){
  const g = groupOf(t.gid);
  const def = typeof deferredUntil === 'function' ? deferredUntil(t) : '';
  if (def) return '暂缓至 ' + fmtDue(def);
  if (t.due) return fmtDue(t.due);
  return g ? g.name : '';
}
function renderCandPop(){
  if (parentPickerOpen){ renderParentPicker(); return; }
  if (!composerEl.classList.contains('open') || composerSubParent()){ closeCandPop(); return; }
  const list = candMatches(input.value);
  if (!list.length){ closeCandPop(); return; }
  setCandHTML(list.map(t =>
    `<button data-cand="${t.id}"><span class="cand-title">${esc(t.title)}</span><span class="cand-meta">${esc(candMeta(t))}</span></button>`).join(''));
}
function closeCandPop(){
  if (!candPopEl) return;
  candPopEl.classList.remove('show');
  /* 让 160ms 淡出播完再 hidden，否则关闭动画会被立刻截断；
     170ms 内若又打开（.show 回来了），不隐藏。 */
  setTimeout(() => { if (!candPopEl.classList.contains('show')) candPopEl.hidden = true; }, 170);
}
candPopEl.addEventListener('click', e => {
  const pb = e.target.closest('[data-parent-pick]');
  if (pb){
    selectParentForSubtask(tasks.find(x => x.id === pb.dataset.parentPick));
    return;
  }
  const b = e.target.closest('[data-cand]');
  if (!b) return;
  const t = tasks.find(x => x.id === b.dataset.cand);
  closeCandPop();
  if (t) jumpToTask(t);
});
document.addEventListener('pointerdown', e => {
  if (candPopEl && candPopEl.classList.contains('show')
      && !candPopEl.contains(e.target) && !composerEl.contains(e.target)) closeCandPop();
});
/* 跳转 + 高亮，不开详情：列表切到任务所在的组、滚动到那一行、标题短暂高亮约 600ms */
function jumpToTask(t){
  closeViewMenu();
  closeCandPop();
  if (t.done) archiveOpen = true;
  currentView = { type:'group', gid: t.gid };
  activeGid = t.gid; /* 与 switchView 保持一致：currentView 切组时 activeGid 必须同步 */
  render();
  requestAnimationFrame(() => {
    const el = listEl.querySelector(`.task[data-id="${t.id}"]`);
    if (!el) return;
    el.scrollIntoView({ block:'center', behavior:'smooth' });
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 650);
  });
}

function addTask(){
  const v = input.value.trim();
  if (!v){ composerEl.classList.remove('shake'); void composerEl.offsetWidth; composerEl.classList.add('shake'); setTimeout(()=>composerEl.classList.remove('shake'),320); return; }
  const subParent = composerSubParent();
  if (subParent){
    /* 子任务模式：日期/优先级解析作用于子任务，#分组已在解析时忽略 */
    const parsedSub = currentCapture() || { title: v, due: '', priority: null };
    recordHistory('添加子任务「' + (parsedSub.title || v) + '」');
    subtasksOf(subParent).push({
      id: nid(), title: parsedSub.title || v, done: false,
      due: parsedSub.due || '', priority: parsedSub.priority == null ? 2 : parsedSub.priority,
      completedAt: 0, completedBy: 'human',
    });
    expandedSubs.add(subParent.id);
    lastExpandedSubId = subParent.id;
    lastSendAt = Date.now();
    persist();
    input.value = '';
    captureCancelled = new Set();
    syncComposer(); renderCaptureChips(); closeCandPop();
    rerenderKeepScroll();
    input.focus({ preventScroll: true }); /* 保持目标标签，回车连续加 */
    return;
  }
  /* 0.5.7：一句话解析日期/时间/优先级/分组，解析不了原样进收件箱 */
  const parsed = currentCapture() || { title: v, due: '', remindAt: 0, priority: null, gid: null, repeat: '' };
  const now = Date.now();
  lastSendAt = now; /* 发送高亮期间挡自动收起（见 autoCollapseBlocked） */
  /* 0.4.1 新鲜度加成：看最近一个已有任务的 createdAt（最大值）。
     间隔 >7 天存 25，>48 小时存 15，没有已有任务不加；
     只在创建当天计入分数（scoreTask 里随“今天创建”一起过期）。 */
  const cfg = smartScoreCfg();
  const noveltyBonus = computeNoveltyBonus(tasks, cfg, now);
  const newId = nid();
  recordHistory('添加「' + (parsed.title || v) + '」');
  tasks.unshift({ startAt:'', snoozeUntil:'', tags:[], id:newId, title:parsed.title || v, note:'', status:'pending', done:false, files:[],
    gid: parsed.gid || targetGid(), createdAt: now, due:parsed.due || '',
    priority: parsed.priority == null ? 2 : parsed.priority, completedAt:0, completedBy:'human',
    source:'user', preview:'', agentSession:'', subtasks:[], sequential:false,
    views:0, noveltyBonus,
    remindAt: parsed.remindAt || 0, remindedAt: 0, repeat: parsed.repeat || '' });
  persist();
  input.value = '';
  captureCancelled = new Set();
  syncComposer();
  renderCaptureChips();
  closeCandPop();
  render();
  /* 聊天式发送动画：新任务从输入框升进列表顶部；栏保持打开。
     只闪新任务自己那一行：智能视图下新任务可能未进榜（分数 < 阈值），
     旧代码无条件闪列表第一行，会闪到别的任务身上。 */
  input.focus();
  requestAnimationFrame(() => {
    const row = listEl.querySelector(`.task[data-id="${newId}"]`);
    if (!row) return;
    row.scrollIntoView({ block:'nearest', behavior:'smooth' });
    /* 与 jumpToTask 同款高亮：CSS .task.flash（600ms，只动 opacity/transform，
       从下方升起），不用 WAAPI，动画结束由 timeout 去类（与 jumpToTask 一致）。 */
    row.classList.add('flash');
    setTimeout(() => row.classList.remove('flash'), 650);
  });
}
document.getElementById('addBtn').addEventListener('click', addTask);

/* ---------- 拆分按钮右半边：选择“添加到哪个组” ----------
   不选 = 进后台默认组 g0，智能规则决定它什么时候冒出来；选组是可选操作。 */
let addGid = null;        /* null = 默认组（后台） */
let gmenuEl = null;

function targetGid(){ return addGid || defaultGid(); }

function closeGmenu(){
  if (!gmenuEl) return;
  const el = gmenuEl; gmenuEl = null;
  el.classList.remove('show');
  /* 淡出（opacity 200ms）播完再移除，否则关闭是瞬消。 */
  setTimeout(() => el.remove(), 210);
}

document.getElementById('addGroupBtn').addEventListener('click', e => {
  e.stopPropagation();
  if (gmenuEl){ closeGmenu(); return; }

  const menu = document.createElement('div');
  menu.className = 'gmenu';
  const counts = groupOpenCounts();
  menu.innerHTML = `<div class="gmenu-hd">添加到</div>` +
    groups.map(g => {
      const n = counts.get(g.id) || 0;
      return `<button data-pickgid="${g.id}" aria-selected="${g.id===targetGid()}">
        <span class="dotmark"></span>${esc(g.name)}<span class="cnt">${n}</span></button>`;
    }).join('');

  const panel = document.getElementById('panel');
  panel.appendChild(menu);
  const br = e.currentTarget.getBoundingClientRect();
  const pr = panel.getBoundingClientRect();
  menu.style.right = (pr.right - br.right) + 'px';
  menu.style.bottom = (pr.bottom - br.top + 6) + 'px'; /* 添加栏在底部，菜单向上展开 */
  gmenuEl = menu;
  requestAnimationFrame(() => menu.classList.add('show'));

  menu.addEventListener('click', ev => {
    ev.stopPropagation();
    const b = ev.target.closest('[data-pickgid]');
    if (!b) return;
    addGid = b.dataset.pickgid;
    closeGmenu();
    document.getElementById('addInput').focus();
  });
});

document.addEventListener('pointerdown', e => {
  if (gmenuEl && !gmenuEl.contains(e.target) && !e.target.closest('#addGroupBtn') && !e.target.closest('#boardAddGroupBtn')) closeGmenu();
});
input.addEventListener('keydown', e => {
  if (e.key === 'Tab'){
    /* Tab 转换：当前文字保留为子任务草稿，浮层切父任务选择器 */
    e.preventDefault();
    if (parentPickerOpen) return;
    const draft = input.value;
    input.value = '';
    openParentPicker(draft);
    syncComposer();
    return;
  }
  if (parentPickerOpen && (e.key === 'ArrowDown' || e.key === 'ArrowUp')){
    e.preventDefault();
    const list = parentPickerList();
    if (list.length){
      pickerIndex = (pickerIndex + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length;
      renderParentPicker();
    }
    return;
  }
  if (e.key === 'Enter'){
    e.preventDefault();
    if (parentPickerOpen){
      const list = parentPickerList();
      if (list[pickerIndex]) selectParentForSubtask(list[pickerIndex]);
      return;
    }
    addTask();
  }
});


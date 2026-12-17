/* 全 GPU 内容切换编排（用户 2026-12-12 定）：只动 transform/opacity；
   旧内容在总时长前 35% 退场，新内容 50% 时入场淡入；中途再触发
   从当前计算值接续（读 computed opacity，不跳帧）。
   切换组整表文字闪一下的根因（2026-12-12 实测）：入场动画创建后
   有一帧 pending，fill:forwards 不覆盖 pending 期，旧动画又已
   cancel，新内容便以 opacity:1 裸奔一帧再淡入。修法三件套：
   ①退场/入场都 fill:'both'；②swap 前先把 inline opacity 钉到 0，
   入场播完再清，pending 帧也不可见；③去掉整表 scale——整表
   缩放会让全部文字重栅格化发虚、结束 cancel 时再锐化闪一下，
   只留 translateY 小位移。35%/50% 节奏不变。 */
function crossfadeSwap(el, swap, full){
  const dur = (typeof animDur === 'function') ? animDur(full || 280) : (full || 280);
  if (!el || !dur || !el.animate){ swap(); return; }
  if (el._xfTimer){ clearTimeout(el._xfTimer); el._xfTimer = 0; }
  const cur = parseFloat(getComputedStyle(el).opacity);
  /* 切换期禁 CSS transition：.d-body 有 opacity 160ms+150ms 延迟的
     入场过渡，inline opacity 被它拖住，swap 时旧内容还亮着先换新
     再淡 = 详情切换抖一下。WAAPI 独占 opacity/transform，播完恢复。 */
  el.style.transition = 'none';
  el.getAnimations().forEach(a => a.cancel());
  el.style.opacity = String(isNaN(cur) ? 1 : cur);
  const out = el.animate(
    [{ opacity: String(isNaN(cur) ? 1 : cur), transform: 'translateY(0)' },
     { opacity: '0', transform: 'translateY(3px)', offset: 0.35 },
     { opacity: '0', transform: 'translateY(3px)', offset: 0.5 }],
    { duration: dur, easing: 'cubic-bezier(.22,1,.36,1)', fill: 'both' });
  el._xfTimer = setTimeout(() => {
    el._xfTimer = 0;
    el.style.opacity = '0';
    swap();
    out.cancel();
    const inn = el.animate(
      [{ opacity: '0', transform: 'translateY(-3px)' },
       { opacity: '1', transform: 'translateY(0)' }],
      { duration: Math.round(dur / 2), easing: 'cubic-bezier(.22,1,.36,1)', fill: 'both' });
    inn.onfinish = () => { inn.cancel(); el.style.opacity = ''; el.style.transition = ''; };
  }, Math.round(dur / 2));
}
/* ============================================================
   State
   ============================================================ */
let uid = 0;
/* 唯一 id：时间戳(36进制)+随机后缀，重启也不撞号；不再依赖计数器 */
const nid = () => 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
/* 兜底：读库后把 uid 同步为旧式数字 id(t1..t6) 的最大值，旧代码路径仍安全 */
function syncUid(){
  let max = 0;
  for (const t of tasks){
    const m = /^t(\d+)$/.exec(t.id || '');
    if (m) max = Math.max(max, +m[1]);
  }
  uid = max;
}

/* 组：id + 名称。默认一个"收件箱"，不可删除 */
const seedGroups = () => ([
  { id:'g0', name:'收件箱' },
  { id:'g1', name:'设计' },
  { id:'g2', name:'开发' }
]);

const seed = () => ([
  { id:nid(), title:'重构贴边吸附的窗口约束', note:'收起时宽度只留 20px，展开要保证内容区不触发滚动条跳变。注意多屏 DPI 缩放。', status:'ongoing', done:false,
    files:[
      {name:'tauri.conf.json',size:'1.2 KB'},
      {name:'dock-design.sketch',size:'3.8 MB'}
    ] },
  { id:nid(), title:'写圆角与模糊的 token 表', note:'统一 24px 面板圆角、14px 卡片圆角，面板默认实心。', status:'pending', done:false,
    files:[{name:'tokens.css',size:'640 B'}] },
  { id:nid(), title:'确认「日 / 月」主题的色阶', note:'', status:'pending', done:false, files:[] },
  { id:nid(), title:'整理文件关联的字段结构', note:'路径只在真机上有效，原型阶段存文件名 + 大小即可。', status:'ongoing', done:false,
    files:[{name:'schema.sql',size:'2.1 KB'},{name:'附件规格.md',size:'8.4 KB'}] },
  { id:nid(), title:'核对图标在同尺寸下的视觉重量', note:'', status:'pending', done:true, files:[] },
  { id:nid(), title:'定稿收起态箭头的方向与尺寸', note:'', status:'pending', done:true,
    files:[{name:'rail-states.png',size:'412 KB'}] }
]);

let groups = seedGroups();
let tasks = seed();
/* 种子仅网页预览：桌面端初始只有默认组、零任务，boot 载入真库后替换；
   加载失败时内存里也不是种子数据，不会误写覆盖真库 */
if (window.Nexy && window.Nexy.IS_TAURI){
  groups = [{ id:'g0', name:'收件箱' }];
  tasks = [];
}
let archiveOpen = false;
let recentOpen = false;  /* “最近查看”折叠分区是否展开 */
let detailId = null;   /* 当前打开详情的任务 id（行内展开已移除） */
let activeGid = 'g0';   /* 当前筛选的组（group 视图时用；新任务默认进后台组 g0） */
/* 视图模型（0.4.0）：smart 智能 | group 某组 | all 全部 | today 今天 | overdue 逾期。
   默认 smart；收件箱 g0 不再是视图，只作为新任务的后台默认组。 */
let currentView = { type:'smart' };
let recentViewed = [];   /* 最近打开过详情的任务 id，最多 5 条，存 settings.recentViewed */
let expandedSubs = new Set(); /* 行内展开的子任务清单（任务 id） */
let lastTypingAt = 0;    /* 最近一次打字时间戳：3 秒内才挡自动收起，焦点本身不挡 */
let lastSendAt = 0;      /* 最近一次发送（回车/点添加）时间戳：700ms 内挡自动收起，别把 600ms 发送高亮截断 */

/* 给种子数据分配组，让筛选效果一眼可见 */
tasks.forEach((t, i) => { t.gid = ['g0','g1','g0','g2','g1','g0'][i] || 'g0'; });
/* 种子任务补齐与 store.js 对齐的字段；补真实 due / priority：
   第 1 条今天到期、高优先级；第 2 条明天到期、中优先级 */
const _seedDue = [localISO(new Date()), localISO(new Date(Date.now() + 86400000)), '', '', '', ''];
const _seedPrio = [1, 2, 2, 2, 3, 2];
tasks.forEach((t, i) => {
  t.createdAt = t.createdAt || (Date.now() - i * 1000);
  t.source = t.source || 'user';
  t.preview = t.preview || '';
  t.agentSession = t.agentSession || '';
  t.due = t.due || _seedDue[i] || '';
  t.priority = t.priority == null ? _seedPrio[i] : t.priority;
  t.subtasks = Array.isArray(t.subtasks) ? t.subtasks.map(x => ({
    id: x.id, title: x.title, done: !!x.done, due: x.due || '',
    priority: [1, 2, 3].includes(+x.priority) ? +x.priority : 2,
    completedAt: Number(x.completedAt) || 0,
    completedBy: x.completedBy === 'agent' ? 'agent' : 'human' })) : [];
  t.sequential = !!t.sequential;
  t.views = Number(t.views) || 0;              /* 0.4.1：详情查看次数，默认 0 */
  t.noveltyBonus = Number(t.noveltyBonus) || 0; /* 0.4.1：新鲜度加成，默认 0 */
  t.completedAt = t.done ? (t.createdAt || Date.now()) : 0;
  t.completedBy = t.completedBy === 'agent' ? 'agent' : 'human';
  t.remindAt = Number(t.remindAt) || 0;   /* 0.5.7 提醒时刻，0=无 */
  t.remindedAt = Number(t.remindedAt) || 0;
  t.repeat = (window.NexyCapture && window.NexyCapture.normalizeRepeat)
    ? window.NexyCapture.normalizeRepeat(t.repeat) : (typeof t.repeat === 'string' ? t.repeat : '');
  t.startAt = /^\d{4}-\d{2}-\d{2}$/.test(t.startAt || '') ? t.startAt : '';
  t.tags = (typeof window !== 'undefined' && window.__nexyNormTags) ? window.__nexyNormTags(t.tags) : (Array.isArray(t.tags) ? t.tags : []);
  t.snoozeUntil = /^\d{4}-\d{2}-\d{2}$/.test(t.snoozeUntil || '') ? t.snoozeUntil : '';
  t.files = t.files || [];
});

const groupOf = id => groups.find(g => g.id === id);
/* 开始日/暂缓：任一未来日期未到即暂不打扰（智能/今天/逾期退出） */
function deferredUntil(t){
  const today = localISO(new Date());
  const dates = [t && t.startAt, t && t.snoozeUntil].filter(d => d && d > today).sort();
  return dates.length ? dates[dates.length - 1] : '';
}
const isDeferred = t => !!deferredUntil(t);
/* 各组未完成计数单遍 O(n+g)：菜单不再每组 filter 全部任务。 */
function groupOpenCounts(){
  const counts = new Map();
  for (const t of tasks) if (!t.done) counts.set(t.gid, (counts.get(t.gid) || 0) + 1);
  return counts;
}
/* ---------- 组管理（新建 / 重命名 / 删除，入口在轻量面板左侧分组栏） ----------
   收件箱不再是特殊组（智能视图下它只是新任务的后台默认组），可改名可删除；
   删除组不删任务，任务迁入第一个剩余分组；仅剩一个组时禁止删除。
   默认组 = groups[0]，不再硬编码 'g0'。 */
const defaultGid = () => (groups[0] && groups[0].id) || 'g0';
function groupNameError(name, exceptId){
  const n = String(name == null ? '' : name).trim();
  if (!n) return '组名不能为空';
  if (n.length > 12) return '组名最多 12 个字';
  if (n.includes('#')) return '组名不能包含 #';
  if (groups.some(g => g.id !== exceptId && g.name === n)) return '已有同名分组';
  return '';
}
function createGroup(name){
  if (groupNameError(name, null)) return null;
  const g = { id: 'g' + Date.now(), name: String(name).trim() };
  recordHistory('新建分组「' + g.name + '」');
  groups.push(g);
  persist();
  render();
  return g;
}
function renameGroup(id, name){
  const g = groups.find(x => x.id === id);
  if (!g || groupNameError(name, id)) return false;
  recordHistory('分组「' + g.name + '」改名为「' + String(name).trim() + '」');
  g.name = String(name).trim();
  persist();
  render();
  return true;
}
function deleteGroup(id){
  if (groups.length <= 1){ toast('至少保留一个分组'); return false; }
  const g = groups.find(x => x.id === id);
  if (!g) return false;
  const fallback = groups.find(x => x.id !== id);
  recordHistory('删除分组「' + g.name + '」');
  let moved = 0;
  for (const t of tasks) if (t.gid === id){ t.gid = fallback.id; moved++; }
  groups = groups.filter(x => x.id !== id);
  if (activeGid === id) activeGid = fallback.id;
  if (typeof addGid !== 'undefined' && addGid === id) addGid = null;
  if (currentView.type === 'group' && currentView.gid === id) currentView = { type: 'smart' };
  if (typeof boardGid !== 'undefined' && boardGid === id) boardGid = 'all';
  if (typeof boardAddGid !== 'undefined' && boardAddGid === id) boardAddGid = null;
  persist();
  render();
  if (typeof boardOpen !== 'undefined' && boardOpen && typeof syncBoardComposer === 'function') syncBoardComposer();
  toast('已删除分组「' + g.name + '」' + (moved ? '，' + moved + ' 条任务移入「' + fallback.name + '」' : ''), '撤销', undoHistory);
  return true;
}

/* 子任务归一化：旧数据 / 外部写入缺字段时兜底 */
const subtasksOf = t => Array.isArray(t.subtasks) ? t.subtasks : [];
const subDoneCount = t => subtasksOf(t).filter(x => x.done).length;
const openSubtasksOf = t => subtasksOf(t).map((s, i) => ({ s, i })).filter(x => !x.s.done);
/* 已完成子任务归档项（纯函数，check:boot 覆盖）：旧数据 done 子任务
   同样只进归档、不进清单；index 是父任务 subtasks 原下标，恢复靠它。 */
function archivedSubItems(list){
  const out = [];
  (list || []).forEach(t => subtasksOf(t).forEach((s, i) => {
    if (s.done) out.push({ parent: t, sub: s, index: i, completedAt: Number(s.completedAt) || 0, completedBy: completedByOf(s) });
  }));
  return out.sort((a, b) => b.completedAt - a.completedAt);
}

/* ============================================================
   Icons（统一 24 网格、1.8~2.6 线宽、round 圆角）
   ============================================================ */
const I = {
  chev:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>',
  file:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><path d="M14 2v6h6"/></svg>',
  x:     '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M5 5l14 14M19 5L5 19"/></svg>',
  edit:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h4L19 9l-4-4L4 16v4z"/><path d="M13.5 6.5l4 4"/></svg>',
  plus:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
  inbox: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.4 5.8L2 12v6a2 2 0 002 2h16a2 2 0 002-2v-6l-3.4-6.2A2 2 0 0016.8 4H7.2a2 2 0 00-1.8 1.8z"/></svg>',
  checkSmall: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 12.5l5 5 10-11"/></svg>',
  copy:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 012-2h10"/></svg>',
  folder:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z"/></svg>',
};

const esc = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

/* 三态：done 优先于 status */
const stateClass = t => t.done ? 'done' : t.status;
/* 蓝绿勾：完成者 human=绿、agent=蓝（MCP 完成传 agent）；旧数据/非法值默认 human */
const completedByOf = x => (x && x.completedBy === 'agent') ? 'agent' : 'human';
const stateLabel = t => t.done ? '已完成' : (t.status === 'ongoing' ? '进行中' : '未开始');
/* 合并圆圈：圆心实心填充 = 优先级（高红/中蓝/低灰/无为空心），外环 = 状态。
   prioShow 关或已完成时圆心不显示优先级颜色（完成时以绿色对勾为主）。 */
const prioClass = t => (!settings.prioShow || t.done) ? 'no-prio' : ('p' + (t.priority || 0));
const dotClass = t => 'st-dot ' + stateClass(t) + ' ' + prioClass(t) + (t.done ? ' done-by-' + completedByOf(t) : '');

/* 本地日期 YYYY-MM-DD（不用 toISOString，避免时区把日期算到前一天） */
function localISO(d){
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
/* 优先级口径：0=无、1=高、2=中、3=低（与融合预览一致，1 最高） */
const PRIO_LABEL = { 1: '高', 2: '中', 3: '低' };
/* 排序键：优先级高→低（1→3），无优先级（0）排最后 */
const prioRank = t => (t.priority ? +t.priority : 4);
/* 手动排序关时的默认顺序：优先级高→低，再按截止日期早→晚（无 due 的排最后） */
function taskOrder(a, b){
  const pa = prioRank(a), pb = prioRank(b);
  if (pa !== pb) return pa - pb;
  if (a.due && b.due) return a.due < b.due ? -1 : a.due > b.due ? 1 : 0;
  if (a.due) return -1;
  if (b.due) return 1;
  return 0;
}
/* 智能列表打分 seam 已抽到 src/smart-score.js（主脚本前引入）：
   SMART_SCORE_DEFAULTS / scoreTask / smartTasks / smartCat /
   mergeSmartScore / computeNoveltyBonus 都在那边，权重不变。 */
/* 当前视图是否包含该任务（完成当前任务等用） */
function scopeIncludes(t){
  if (t.done) return false;
  if (currentView.type === 'smart') return !!smartCat(t);
  if (currentView.type === 'group') return t.gid === currentView.gid;
  if (isDeferred(t)) return currentView.type === 'all';
  if (currentView.type === 'today') return t.due === localISO(new Date());
  if (currentView.type === 'overdue') return t.due && t.due < localISO(new Date());
  return true; /* all */
}
function scopeTasks(){
  const todayStr = localISO(new Date());
  const sortIfManualOff = a => { if (!settings.manualSort) a.sort(taskOrder); return a; };
  if (currentView.type === 'smart'){
    return { active: smartTasks(), arch: tasks.filter(t => t.done) };
  }
  if (currentView.type === 'group'){
    const gid = currentView.gid;
    return {
      active: sortIfManualOff(tasks.filter(t => !t.done && t.gid === gid)),
      arch: tasks.filter(t => t.done && t.gid === gid)
    };
  }
  if (currentView.type === 'today'){
    return { active: sortIfManualOff(tasks.filter(t => !t.done && t.due === todayStr)),
             arch: tasks.filter(t => t.done && t.due === todayStr) };
  }
  if (currentView.type === 'overdue'){
    return { active: sortIfManualOff(tasks.filter(t => !t.done && t.due && t.due < todayStr)),
             arch: tasks.filter(t => t.done && t.due && t.due < todayStr) };
  }
  return { active: sortIfManualOff(tasks.filter(t => !t.done)),
           arch: tasks.filter(t => t.done) };
}

/* LeiBox 试验第一批：滑动指示块。指示块在按钮下层平移，按钮背景透明，
   只动 transform；hover 跟随、离开回选中项。 */
function attachSlideInd(container, btnSel){
  if (!container) return;
  /* 同容器只挂一对监听、只留一块指示块：状态存 container._slideInd，
     重复调用（菜单每次打开）只更新选择器并重新定位，不再叠监听/叠块。 */
  let st = container._slideInd;
  if (!st){
    const ind = document.createElement('div'); ind.className = 'slide-ind';
    st = container._slideInd = { ind, btnSel };
    st.sel = () => container.querySelector(st.btnSel + '[aria-selected="true"]');
    st.move = btn => { if (!btn) return; st.ind.style.height = btn.offsetHeight + 'px';
      st.ind.style.transform = `translateY(${btn.offsetTop}px)`; st.ind.style.opacity = '1'; };
    container.addEventListener('pointerover', e => { const b = e.target.closest(st.btnSel); if (b) st.move(b); });
    container.addEventListener('pointerleave', () => st.move(st.sel()));
  }
  st.btnSel = btnSel;
  if (st.ind.parentNode !== container) container.prepend(st.ind); /* 容器重建后补挂 */
  requestAnimationFrame(() => st.move(st.sel()));
}

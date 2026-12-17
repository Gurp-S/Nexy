/* ============================================================
   详情浮卡：#dock 的子元素，主面板左侧独立小卡（用户 2026-12-12 拍板，
   推翻等高拼接）。宽 232、间隙 8、总宽 500、高随内容上限 340。
   无遮罩，主面板不受影响；点行从该行位置展开（transform/opacity），
   点另一行浮卡平滑移位换内容，点同一行/×/Esc/点列表空白缩回该行。
   打开时窗口加宽到 panelW+240（232+8），关闭恢复；先加宽再显示，
   先缩回再恢复宽，避免鬼影。桌面间隙不透、填面板同色，见 styles-detail.css .dock.detail-open。
   ============================================================ */
const detailView = document.getElementById('detailView');
const detailBody = document.getElementById('detailBody');
/* 双缓冲两层：active 显示、inactive 预渲染新内容，切换时对调。
   事件委托仍挂 detailBody 容器，两层共用，不随对调丢失。 */
let detailActiveLayer = detailBody.querySelector('.d-layer:not(.is-back)');
let detailInactiveLayer = detailBody.querySelector('.d-layer.is-back');
let detailSwitching = false;
let detailSwitchSeq = 0;
let detailSwitchAnims = [];
function detailLayerCleanup(layer, back){
  layer.classList.toggle('is-back', !!back);
  layer.setAttribute('aria-hidden', back ? 'true' : 'false');
  layer.style.transition = ''; layer.style.opacity = '';
  layer.style.visibility = ''; layer.style.pointerEvents = ''; layer.style.transform = '';
}
function finishDetailSwitchSnap(){
  /* 快速连切/关闭时先把进行中的交叉淡入落定到新层，再继续，
     不让两套动画叠加。 */
  detailSwitchSeq++;
  detailSwitchAnims.forEach(a => { try { a.cancel(); } catch (_) {} });
  detailSwitchAnims = [];
  if (detailSwitching){
    const old = detailActiveLayer;
    detailActiveLayer = detailInactiveLayer;
    detailInactiveLayer = old;
  }
  detailSwitching = false;
  detailLayerCleanup(detailActiveLayer, false);
  detailLayerCleanup(detailInactiveLayer, true);
}
async function crossfadeDetailLayers(){
  const seq = ++detailSwitchSeq;
  const from = detailActiveLayer, to = detailInactiveLayer;
  const dur = (typeof animDur === 'function') ? animDur(180) : 180;
  detailSwitching = true;
  to.classList.remove('is-back');
  to.setAttribute('aria-hidden', 'false');
  to.style.transition = 'none'; from.style.transition = 'none';
  to.style.visibility = 'visible'; to.style.opacity = '0';
  to.style.pointerEvents = 'none'; from.style.pointerEvents = 'none';
  if (!dur || !from.animate || !to.animate){
    if (seq === detailSwitchSeq) finishDetailSwitchSnap();
    return;
  }
  /* 同一时钟：两层同 duration/同 easing 同时起步，卡片移位也是 180ms */
  const opts = { duration: dur, easing: 'cubic-bezier(.22,1,.36,1)', fill: 'both' };
  const a1 = from.animate(
    [{ opacity: '1', transform: 'translateY(0)' },
     { opacity: '0', transform: 'translateY(3px)' }], opts);
  const a2 = to.animate(
    [{ opacity: '0', transform: 'translateY(-3px)' },
     { opacity: '1', transform: 'translateY(0)' }], opts);
  detailSwitchAnims = [a1, a2];
  try { await Promise.all([a1.finished, a2.finished]); } catch (_) {}
  if (seq !== detailSwitchSeq) return; /* 已被连切/关闭接管并落定 */
  finishDetailSwitchSnap();
}
let detailPreviewOpen = false;   /* AI 步骤清单是否展开 */
let detailNoteEditing = false;   /* 备注编辑中：renderDetail 不覆盖 contenteditable */
let detailTitleEditing = false;  /* 标题编辑中：renderDetail 不覆盖 input */
let detailGen = 0;               /* 开关代际：关一半时又开了新任务，旧的 await 不再清 id */
let detailClosing = false;       /* 关闭动画进行中：期间再点父行是重新打开，不是再关一次 */
let prevPrioIdx = null;          /* 上次优先级指示条位置（滑动动画起点） */
let detailReturnFocus = null;    /* 打开前聚焦的元素，关闭后焦点回到它 */

function detailTask(){ return tasks.find(x => x.id === detailId) || null; }

/* 高亮即时切换：只摘/加两行 selected class，不等切换动画后的整表
   render（高亮曾陪绑 180ms 交叉淡入后的副作用，延迟肉眼可见）。
   其余副作用（最近查看/views/落盘/render）仍推迟防闪。 */
function syncSelectedHighlight(id){
  document.querySelectorAll('.task[data-id]').forEach(el => {
    el.classList.toggle('selected', !!id && el.dataset.id === id);
  });
}

/* 窗口宽度：详情开着 = 面板宽 + 240（浮卡 232 + 间隙 8）；恢复 = 面板宽 */
function expandForDetail(){
  if (typeof boardOpen !== 'undefined' && boardOpen) return Promise.resolve(); /* 看板大窗内详情浮层，不改几何 */
  if (window.Nexy && window.Nexy.IS_TAURI){
    return window.Nexy.win.setState('detail', window.innerHeight).catch(() => {});
  }
  return Promise.resolve();
}
function restorePanelWidth(){
  if (typeof boardOpen !== 'undefined' && boardOpen) return Promise.resolve();
  if (window.Nexy && window.Nexy.IS_TAURI){
    return window.Nexy.win.setState('expanded', window.innerHeight).catch(() => {});
  }
  return Promise.resolve();
}

/* 浮卡定位：顶与被点行对齐、钳制在面板高度内（上下留 8）；
   origin 对准行中心（靠主面板一侧），气泡从该行弹出（见 styles-detail.css
   12b）。instant=true 时无过渡（滚动跟随/首开设起始态）；已展开时
   的移位（切换任务/列表重绘跟随）加 .moving 走平滑曲线，不重新气泡。 */
let detailMoveTimer = 0;
let detailAnimTimer = 0;
function markDetailAnimating(ms){
  detailView.classList.add('animating');
  clearTimeout(detailAnimTimer);
  detailAnimTimer = setTimeout(() => detailView.classList.remove('animating'), ms);
}
function positionDetail(instant){
  if (typeof boardOpen !== 'undefined' && boardOpen) return; /* 大窗内详情固定右上浮层，CSS 定位 */
  const row = detailId ? document.querySelector('.task[data-id="' + detailId + '"]') : null;
  const dr = dock.getBoundingClientRect();
  const scale = (dock.offsetWidth && dr.width) ? dr.width / dock.offsetWidth : 1;
  const dockH = dock.offsetHeight || 400;
  const cardH = detailView.offsetHeight || 340;
  let rowTop = 40, rowH = 44;
  if (row){
    const rr = row.getBoundingClientRect();
    rowTop = (rr.top - dr.top) / scale;
    rowH = rr.height / scale || 44;
  }
  const maxTop = Math.max(8, dockH - cardH - 8);
  const top = Math.min(Math.max(rowTop, 8), maxTop);
  if (instant) detailView.classList.add('no-anim');
  else if (detailView.classList.contains('open')){
    detailView.classList.add('moving');
    clearTimeout(detailMoveTimer);
    detailMoveTimer = setTimeout(() => detailView.classList.remove('moving'), 280);
    markDetailAnimating(280);
  }
  detailView.style.setProperty('--detail-y', top + 'px');
  if (window.Nexy && window.Nexy.invoke) window.Nexy.invoke('glass_detail_y', { y: top }).catch(() => {});
  detailView.style.setProperty('--detail-origin-y', (rowTop + rowH / 2 - top) + 'px');
  if (instant){ void detailView.offsetWidth; detailView.classList.remove('no-anim'); }
}

async function openDetail(t){
  closeStatusPop();
  if (detailId === t.id){
    if (detailClosing){
      /* 关闭动画中连点父行：取消关闭、重新打开预览（快速连点竞态）。 */
      detailGen++;
      detailClosing = false;
      finishDetailSwitchSnap();
      dock.classList.add('detail-open'); fitWebPreview(); render();
      renderDetail();
      positionDetail(true);
      void detailView.offsetWidth;
      markDetailAnimating(380);
      detailView.classList.add('open');
      detailView.setAttribute('aria-hidden', 'false');
      return;
    }
    closeDetail(); return; /* 点同一行收起：不计查看 */
  }
  detailClosing = false; /* 切换到别的任务：取消未完成的关闭收尾 */
  const switching = !!detailId && detailView.classList.contains('open');
  detailGen++;
  const gen = detailGen;
  detailId = t.id;
  syncSelectedHighlight(t.id); /* 点击瞬间高亮跟手，不等动画后 render */
  detailPreviewOpen = false;
  detailReturnFocus = document.activeElement;
  /* 副作用（最近查看/views/落盘/整表 render/聚焦）统一推迟到
     切换动画结束后：同帧做这些正是旧版闪的根源之一。 */
  const commitSideEffects = () => {
    recentViewed = [t.id, ...recentViewed.filter(id => id !== t.id)].slice(0, 5);
    settings.recentViewed = recentViewed;
    t.views = (Number(t.views) || 0) + 1;
    saveSettings(); persist(); render();
    const title = detailActiveLayer.querySelector('[data-d-title]');
    if (title){ title.setAttribute('tabindex', '0'); title.focus({ preventScroll:true }); }
  };
  if (switching){
    if (detailSwitching) finishDetailSwitchSnap(); /* 连切先落定上一层 */
    positionDetail();                 /* 卡片移位 180ms 起步 */
    renderDetail(detailInactiveLayer);/* 新内容隐藏层预渲染 */
    await crossfadeDetailLayers();    /* 两层同一时钟 opacity 对调 */
    if (gen !== detailGen || detailId !== t.id) return;
    commitSideEffects();
    return;
  }
  renderDetail();
  /* 先把窗口一次加宽到 500 再加 detail-open：面板固定 260 贴右缘不动，
     左侧只是透明区扩出，浮卡随后纯 transform 气泡展开。 */
  await expandForDetail();
  if (detailId !== t.id) return;
  dock.classList.add('detail-open'); fitWebPreview(); /* 列表渲染统一在 commitSideEffects 一次完成 */
  positionDetail(true);
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  if (detailId !== t.id) return;
  markDetailAnimating(380);
  detailView.classList.add('open');
  detailView.setAttribute('aria-hidden', 'false');
  commitSideEffects();
}

async function closeDetail(){
  /* 清编辑标志（不清备注防抖定时器：未落盘备注仍要存），
     防标志残留让后续 renderDetail 永久早退、详情空白。 */
  detailNoteEditing = false; detailTitleEditing = false;
  if (!detailId && !detailView.classList.contains('open')) return;
  detailBody.classList.remove('fading'); /* 0.4.5：关闭即清淡入类，不给残留留机会 */
  finishDetailSwitchSnap(); /* 切换动画中关闭：先落定双缓冲再缩回 */
  syncSelectedHighlight(null); /* 关闭瞬间摘高亮，不等缩回后 render */
  detailClosing = true;
  const gen = detailGen;
  /* 收起卡顿的根因：旧顺序是“先改窗口宽（触发重排+重绘），
     详情还亮着”，resize 与淡出同时发生，软件渲染下尤其卡。
     新顺序：①先淡出/隐藏详情；②再恢复窗口宽度；③最后去类、清 id。
     面板已收起时（setOpen(false) 先去掉了 .open），详情已被
     .dock:not(.open) .detail-side{display:none} 藏起，不必等 280ms 缩回。 */
  positionDetail(true); /* 缩回当前行位置（行可能已滚动/重排） */
  void detailView.offsetWidth;
  markDetailAnimating(280);
  detailView.classList.remove('open');
  detailView.setAttribute('aria-hidden', 'true');
  if (dock.classList.contains('open')) await new Promise(r => setTimeout(r, 200));
  if (gen !== detailGen) return;
  /* 先去类/render 再一次缩窗：面板固定 260 贴右缘，缩窗只收透明区 */
  detailClosing = false;
  detailId = null;
  dock.classList.remove('detail-open'); fitWebPreview(); render();
  await restorePanelWidth();
  if (gen !== detailGen) return;
  if (detailReturnFocus && document.contains(detailReturnFocus)) detailReturnFocus.focus({ preventScroll:true });
  detailReturnFocus = null;
}

function deleteTask(t){
  recordHistory('删除「' + t.title + '」');
  closeConfirmPop();
  recentViewed = recentViewed.filter(id => id !== t.id);
  settings.recentViewed = recentViewed;
  saveSettings();
  tasks = tasks.filter(x => x.id !== t.id);
  if (detailId === t.id) closeDetail();
  persist();
  render();
  toast('已删除「' + t.title + '」', '撤销', undoHistory);
}

/* preview 字段解析：先试 JSON {steps:[...]}（store.js 的约定），
   解析失败再按预览的换行 split（兼容旧的纯文本 preview） */
function parsePreviewSteps(t){
  const raw = (t.preview || '').trim();
  if (!raw) return [];
  try {
    const obj = JSON.parse(raw);
    if (obj && Array.isArray(obj.steps)) return obj.steps.map(x => String(x).trim()).filter(Boolean);
  } catch (_) {}
  return raw.split('\n').map(x => x.trim()).filter(Boolean);
}

/* 详情滚轮选择纯函数（2026-12-12）：日期 MM/DD 显示（不显示年份）、
   滚轮逐日/Shift 逐月、优先级循环、提醒提前量预设步进。
   dir>0 = 向下滚 = 增大/下一档。已弹过的提醒改档后重置
   remindedAt，重新只弹一次。 */
function fmtDueShort(iso){
  if (!iso) return '无日期';
  const p = iso.split('-');
  return p[1] + '/' + p[2];
}
function wheelDueISO(iso, dir, shift, todayISO){
  const base = iso || todayISO;
  const p = base.split('-').map(Number);
  const d = new Date(p[0], p[1] - 1, p[2]);
  if (!iso){ if (dir < 0) d.setDate(d.getDate() - 1); return localISO(d); }
  if (shift){
    const day = d.getDate();
    d.setDate(1); d.setMonth(d.getMonth() + dir);
    const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    d.setDate(Math.min(day, last));
  } else d.setDate(d.getDate() + dir);
  return localISO(d);
}
const PRIO_CYCLE = [0, 3, 2, 1]; /* 无→低→中→高 */
function cyclePrio(p, dir){
  const i = PRIO_CYCLE.indexOf(p || 0);
  return PRIO_CYCLE[(i + dir + PRIO_CYCLE.length) % PRIO_CYCLE.length];
}
let detailRollDir = 0, detailRollKind = '';              /* 滚轮方向：重绘后给值加滚动动画 */

function fmtRemindAt(ms){
  if (!ms) return '';
  const d = new Date(ms), p = n => String(n).padStart(2, '0');
  return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
/* 提醒/重复共用同一 meta 段（用户定：不加新段会丑）：标签本身是滚轮，
   滚轮/点击标签在「提醒」「重复」间切换，值滚轮复用同一套步进+滚动动画
   改对应档位。切到新任务时默认提醒；有重复无提醒的任务默认露重复。 */
/* 标签滚轮四档（2026-12-14 用户定）：提醒→重复→开始日→暂缓，
   复用同一段不加新段；切到开始日/暂缓时右边值改为设日期
   （点击开日历、滚轮逐日、Shift+滚轮逐月，同截止日期）。 */
const DETAIL_META_MODES = ['remind', 'repeat', 'start', 'snooze'];
const DETAIL_META_LABEL = { remind: '提醒', repeat: '重复', start: '开始日', snooze: '暂缓' };
let detailMetaMode = 'remind', detailMetaTaskId = null;
function cycleMetaMode(dir){
  const i = DETAIL_META_MODES.indexOf(detailMetaMode);
  detailMetaMode = DETAIL_META_MODES[(i + dir + DETAIL_META_MODES.length) % DETAIL_META_MODES.length];
}
function remindMetaHTML(t){
  const cap = window.NexyCapture;
  if (detailMetaTaskId !== t.id){
    detailMetaTaskId = t.id;
    const today = localISO(new Date());
    detailMetaMode = (t.snoozeUntil && t.snoozeUntil > today) ? 'snooze'
      : (t.startAt && t.startAt > today) ? 'start'
      : (t.repeat && !t.remindAt) ? 'repeat' : 'remind';
  }
  const modeLabel = DETAIL_META_LABEL[detailMetaMode];
  let value, valueTitle;
  if (detailMetaMode === 'repeat'){
    value = cap ? cap.repeatLabel(t.repeat) : '无';
    valueTitle = '重复：滚轮/点击切换规则（工作日/完成后锚点等）';
  } else if (detailMetaMode === 'start' || detailMetaMode === 'snooze'){
    const iso = detailMetaMode === 'start' ? t.startAt : t.snoozeUntil;
    value = iso ? fmtDueShort(iso) : '无日期';
    valueTitle = modeLabel + '：滚轮逐日、Shift+滚轮逐月，点击打开日历；未来日期前不进智能列表';
  } else {
    const key = cap ? cap.remindPresetOf(t) : 'none';
    const preset = cap ? cap.REMIND_PRESETS.find(x => x.key === key) : null;
    value = preset ? preset.label : fmtRemindAt(t.remindAt);
    valueTitle = '提醒：滚轮增减提前量，点击下一档';
  }
  const dateAttr = (detailMetaMode === 'start' || detailMetaMode === 'snooze') ? ' data-d-due' : '';
  return `<span class="d-meta-item d-meta-toggle"><button type="button" data-d-wheel="meta-mode" title="滚轮/点击切换提醒/重复/开始日/暂缓"><span class="d-meta-label d-val-in">${modeLabel}</span></button><button type="button" data-d-wheel="${detailMetaMode}"${dateAttr} title="${valueTitle}"><span class="d-val-in">${value}</span></button></span>`;
}
function setTaskDateField(t, field, iso){
  const name = field === 'startAt' ? '开始日' : '暂缓至';
  recordHistory('「' + t.title + '」' + (iso ? name + '改为 ' + fmtDue(iso) : '清除' + name),
    { key: field + ':' + t.id });
  t[field] = iso;
  persist(); renderDetail(); render();
}
function setTaskRepeat(t, repeat){
  recordHistory('「' + t.title + '」重复改为' + window.NexyCapture.repeatLabel(repeat), { key: 'repeat:' + t.id });
  t.repeat = window.NexyCapture.normalizeRepeat(repeat);
  if (t.repeat && !t.due) t.due = localISO(new Date()); /* 无锚点以今天起算 */
  persist(); renderDetail(); render();
}
function setTaskRemind(t, remindAt){
  recordHistory('「' + t.title + '」' + (remindAt ? '设置提醒' : '清除提醒'), { key: 'remind:' + t.id });
  t.remindAt = Number(remindAt) || 0;
  t.remindedAt = 0;
  persist(); renderDetail(); render();
}

function renderDetail(layer){
  /* 先判任务不存在（被删/同步覆盖）：清编辑标志并关详情。
     若先判编辑中早退，任务没了标志还挂着，详情永远空白关不掉。 */
  const t = detailTask();
  if (!t){
    detailNoteEditing = false; detailTitleEditing = false;
    closeDetail();
    return;
  }
  if (detailNoteEditing || detailTitleEditing) return;  /* 编辑中的备注/标题不被重绘覆盖 */
  detailBody.classList.remove('fading'); /* 0.4.5：重绘即清掉可能残留的淡入类，
    防止内容已渲染却仍透明（切换任务后 120ms 内关闭详情、再打开时旧 .fading 可能残留）。 */
  const target = layer || (detailSwitching ? detailInactiveLayer : detailActiveLayer);
  const g = groupOf(t.gid);
  const steps = parsePreviewSteps(t);
  const prioDot = t.priority === 1 ? 'var(--c-pending)' : t.priority === 2 ? 'var(--c-ongoing)' : 'var(--c-ink-3)';
  const prioLabel = t.priority ? PRIO_LABEL[t.priority] : '无';
  const fileItems = t.files.map((f, i) => `
    <span class="afile${f.missing ? ' missing' : ''}" data-file="${i}"
          title="${esc(f.name)}${f.missing ? '（文件已丢失）' : ''}">
      ${I.file}<span class="nm">${esc(f.name)}</span>
      <span class="x" data-rmfile="${i}">${I.x}</span>
    </span>`).join('');

  /* 详情极简（2026-12-12 用户定）：固定高 340，标题 → 元信息一行
     纯文字（时间/提示/组/优先级，无盒子）→ 备注占满中部 → 文件底部最弱。 */
  /* 标题全显示（2026-12-13 用户定，删 AI 标识）：按加权长度降档字号，
     最多 3 行自然换行；备注 flex 弹性让位，关闭钮绝对定位不挤标题 */
  const _tw = [...t.title].reduce((a, c) => a + (c.charCodeAt(0) > 255 ? 1 : .55), 0);
  const _tCls = _tw <= 13 ? '' : _tw <= 26 ? ' d-title-m' : _tw <= 42 ? ' d-title-s' : ' d-title-xs';
  const _detailHTML = `
  <section class="d-sec d-sec-content">
    <div class="d-title-row">
      <span class="d-title${_tCls}" data-d-title title="双击编辑">${esc(t.title)}</span>
    </div>
    <div class="d-meta">
      <button type="button" class="d-meta-item" data-d-wheel="due" data-d-due title="日期：滚轮逐日、Shift+滚轮逐月，点击打开日历"><span class="d-val-in num">${fmtDueShort(t.due)}</span></button>
      ${remindMetaHTML(t)}
      <span class="d-meta-item d-meta-group" title="${esc(g ? g.name : '收件箱')}"><span class="d-val-in">${esc(g ? g.name : '收件箱')}</span></span>
      <button type="button" class="d-meta-item" data-d-wheel="prio" title="优先级：滚轮/点击切换"><span class="d-val-in"><span class="d-prio-dot" style="background:${prioDot}"></span>${prioLabel}</span></button>
    </div>
    <div class="d-note" data-d-note contenteditable="true" spellcheck="false" data-placeholder="添加备注">${esc(t.note || '')}</div>
  </section>
  <section class="d-sec d-sec-files">
    <div class="d-files-head"><span class="d-files-title">关联文件</span><button class="d-addfile" data-d-addfile>${I.plus}添加附件</button></div>
    ${t.files.length ? `<div class="d-files">${fileItems}</div>` : `<div class="d-files-empty"><span>暂无附件</span></div>`}
    ${t.source === 'agent' && steps.length ? `
    <button class="d-fold-sum${detailPreviewOpen ? ' open' : ''}" data-d-preview-toggle>
      <span>AI 步骤 · ${steps.length} 步</span>${I.chev}
    </button>
    ${detailPreviewOpen ? `<div class="d-preview">${steps.map(x => `<div class="d-step"><span class="d-step-dot"></span><span>${esc(x)}</span></div>`).join('')}</div>` : ''}` : ''}
  </section>
`;
  /* 原地 morph（2026-12-12）：整表 innerHTML 重建让所有文字重绘闪。
     同结构只换变了的 section，未变文字节点不动。 */
  if (target._lastHTML !== _detailHTML){
    const tpl = document.createElement('div'); tpl.innerHTML = _detailHTML;
    if (target.children.length === tpl.children.length && tpl.children.length){
      [...tpl.children].forEach((sec, i) => {
        if (target.children[i].innerHTML !== sec.innerHTML)
          target.children[i].innerHTML = sec.innerHTML;
      });
    } else target.innerHTML = _detailHTML;
    target._lastHTML = _detailHTML;
  }
  if (detailRollDir){
    const roll = target.querySelector('[data-d-wheel="' + detailRollKind + '"] .d-val-in');
    if (roll) roll.classList.add(detailRollDir > 0 ? 'roll-up' : 'roll-down');
    detailRollDir = 0;
  }
}

document.getElementById('detailClose').addEventListener('click', closeDetail);

/* 底部操作栏已删（0.4.0）：状态改列表圆圈，删除改行悬停；本委托随之删除。 */
detailBody.addEventListener('click', async e => {
  const t = detailTask(); if (!t) return;
  const wheelBtn = e.target.closest('[data-d-wheel]');
  if (wheelBtn){
    const kind = wheelBtn.dataset.dWheel;
    if (kind === 'due'){ openCalPop(wheelBtn, t); return; }
    if (kind === 'prio'){ recordHistory('「' + t.title + '」改优先级', { key: 'prio:' + t.id }); t.priority = cyclePrio(t.priority, 1); persist(); renderDetail(); render(); return; }
    if (kind === 'meta-mode'){ cycleMetaMode(1); detailRollDir = 1; detailRollKind = 'meta-mode'; renderDetail(); return; }
    if (kind === 'remind'){ applyRemindPreset(t, window.NexyCapture.stepRemindPreset(t, 1, true)); return; }
    if (kind === 'repeat'){ setTaskRepeat(t, window.NexyCapture.stepRepeat(t.repeat, 1, true)); return; }
    if (kind === 'start'){ openCalPop(wheelBtn, t, -1, 'startAt'); return; }
    if (kind === 'snooze'){ openCalPop(wheelBtn, t, -1, 'snoozeUntil'); return; }
  }
  if (e.target.closest('[data-d-preview-toggle]')){ detailPreviewOpen = !detailPreviewOpen; renderDetail(); return; }
  const rm = e.target.closest('[data-rmfile]');
  if (rm){ recordHistory('「' + t.title + '」移除关联文件'); t.files.splice(+rm.dataset.rmfile, 1); persist(); renderDetail(); render(); toast('已移除关联文件', '撤销', undoHistory); return; }
  if (e.target.closest('[data-d-addfile]')){
    await addFiles(t);   /* 真实文件选择器 + stat；addFiles 内已 render + renderDetail */
    return;
  }
  const pill = e.target.closest('[data-file]');
  if (pill){
    const f = t.files[+pill.dataset.file];
    if (f && !f.checked){
      const missing = await statOnce(t, f);
      pill.classList.toggle('missing', missing);
      pill.title = `${f.name}${missing ? '（文件已丢失）' : ''}`;
      if (missing) toast('文件已丢失');
      persist();
    }
    return;
  }
});


function applyRemindPreset(t, key){
  setTaskRemind(t, window.NexyCapture.presetRemindAt(t.due, key));
}
/* 滚轮选择：只在值上 preventDefault，累积阈值防触控板误触 */
let detailWheelAcc = 0;
detailBody.addEventListener('wheel', e => {
  const btn = e.target.closest('[data-d-wheel]');
  if (!btn) return;
  e.preventDefault();
  detailWheelAcc += e.deltaY;
  if (Math.abs(detailWheelAcc) < 40) return;
  const dir = detailWheelAcc > 0 ? 1 : -1;
  detailWheelAcc = 0;
  const t = detailTask(); if (!t) return;
  detailRollDir = dir; detailRollKind = btn.dataset.dWheel;
  if (detailRollKind === 'due'){
    calSubIdx = -1;
    setDue(t.id, wheelDueISO(t.due, dir, e.shiftKey, localISO(new Date())));
  } else if (detailRollKind === 'prio'){
    recordHistory('「' + t.title + '」改优先级', { key: 'prio:' + t.id }); t.priority = cyclePrio(t.priority, dir); persist(); renderDetail(); render();
  } else if (detailRollKind === 'meta-mode'){
    cycleMetaMode(dir); renderDetail();
  } else if (detailRollKind === 'start' || detailRollKind === 'snooze'){
    const field = detailRollKind === 'start' ? 'startAt' : 'snoozeUntil';
    setTaskDateField(t, field, wheelDueISO(t[field], dir, e.shiftKey, localISO(new Date())));
  } else if (detailRollKind === 'repeat'){
    setTaskRepeat(t, window.NexyCapture.stepRepeat(t.repeat, dir, false));
  } else {
    applyRemindPreset(t, window.NexyCapture.stepRemindPreset(t, dir, false));
  }
}, { passive: false });
/* 触屏：日期值左右滑增减日（提醒只走滚轮/点击预设，无长按自定义） */
let detailTouchX = null;
detailBody.addEventListener('pointerdown', e => {
  const btn = e.target.closest('[data-d-wheel]');
  detailTouchX = btn ? e.clientX : null;
});
detailBody.addEventListener('pointerup', e => {
  const btn = e.target.closest('[data-d-wheel="due"]');
  if (btn && detailTouchX !== null && Math.abs(e.clientX - detailTouchX) > 32){
    const t = detailTask();
    if (t){ calSubIdx = -1; detailRollDir = e.clientX > detailTouchX ? 1 : -1; detailRollKind = 'due';
      setDue(t.id, wheelDueISO(t.due, detailRollDir, false, localISO(new Date()))); }
  }
  detailTouchX = null;
});

/* 原生 date input 的 change 处理已删：截止日期改走自定义日历（openCalPop / setDue） */

detailBody.addEventListener('contextmenu', e => {
  const pill = e.target.closest('[data-file]');
  if (!pill) return;
  const t = detailTask(); if (!t) return;
  const f = t.files[+pill.dataset.file];
  if (f){ statOnce(t, f); pill.classList.toggle('missing', !!f.missing); openFileCtx(e, t, f); }
});

/* 标题双击就地编辑（详情页内） */
detailBody.addEventListener('dblclick', e => {
  const titleEl = e.target.closest('[data-d-title]');
  if (!titleEl) return;
  e.stopPropagation();
  const t = detailTask(); if (!t) return;
  detailTitleEditing = true;
  const inp = document.createElement('input');
  inp.className = 'd-title-edit';
  inp.value = t.title;
  titleEl.replaceWith(inp);
  inp.focus(); inp.select();
  let finished = false;
  const commit = () => {
    if (finished) return; finished = true;
    const v = inp.value.trim();
    if (v && v !== t.title){ recordHistory('任务改名为「' + v + '」'); t.title = v; }
    detailTitleEditing = false;
    renderDetail(); render(); persist();
  };
  inp.addEventListener('blur', commit, { once:true });
  inp.addEventListener('keydown', ev => {
    if (ev.key === 'Enter'){ ev.preventDefault(); inp.blur(); }
    if (ev.key === 'Escape'){ ev.preventDefault(); ev.stopPropagation(); inp.value = t.title; inp.blur(); }
  });
});

/* 备注无感编辑（2026-12-12）：contenteditable 原地编辑，点哪光标落哪，
   无边框无背景，编辑前后字号行高位置一致；失焦保存，Esc 还原，
   Ctrl/Cmd+Enter 完成，粘贴纯文本。保存不重绘详情，避免吞掉随后点击。 */
let detailNoteOriginal = '';
let detailNoteSaveTimer = 0;
detailBody.addEventListener('focusin', e => {
  const noteEl = e.target.closest('[data-d-note]');
  if (!noteEl) return;
  const t = detailTask(); if (!t) return;
  detailNoteEditing = true;
  detailNoteOriginal = t.note || '';
});
detailBody.addEventListener('input', e => {
  const noteEl = e.target.closest('[data-d-note]');
  if (!noteEl) return;
  const t = detailTask(); if (!t) return;
  if ((t.note || '') === detailNoteOriginal) recordHistory('编辑「' + t.title + '」备注', { key: 'note:' + t.id });
  t.note = noteEl.innerText.replace(/\u00a0/g, ' ');
  clearTimeout(detailNoteSaveTimer);
  detailNoteSaveTimer = setTimeout(persist, 400);
});
detailBody.addEventListener('focusout', e => {
  const noteEl = e.target.closest('[data-d-note]');
  if (!noteEl) return;
  const t = detailTask();
  detailNoteEditing = false;
  clearTimeout(detailNoteSaveTimer);
  if (t){
    t.note = noteEl.innerText.replace(/\u00a0/g, ' ').trim();
    if (!t.note) noteEl.textContent = '';
    persist();
  }
});
detailBody.addEventListener('keydown', e => {
  const noteEl = e.target.closest('[data-d-note]');
  if (!noteEl) return;
  if (e.key === 'Escape'){
    e.preventDefault(); e.stopPropagation();
    const t = detailTask();
    if (t) t.note = detailNoteOriginal;
    noteEl.textContent = detailNoteOriginal;
    noteEl.blur();
  }
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)){ e.preventDefault(); noteEl.blur(); }
});
detailBody.addEventListener('paste', e => {
  const noteEl = e.target.closest('[data-d-note]');
  if (!noteEl) return;
  e.preventDefault();
  const text = (e.clipboardData || window.clipboardData).getData('text');
  document.execCommand('insertText', false, text);
});

/* ---------- toast ---------- */
let toastEl = null, toastTimer = 0, toastActFn = null;
function hideToast(){
  clearTimeout(toastTimer);
  if (toastEl) toastEl.classList.remove('show');
  toastActFn = null;
}
/* msg + 可选动作按钮 { label, fn }（如“撤销”“稍后10分钟”）；
   兼容 (msg, label, fn) 三参调用（活动日志撤销等） */
function toast(msg, action, actionFn){
  if (typeof action === 'string') action = actionFn ? { label: action, fn: actionFn } : null;
  if (!toastEl){
    toastEl = document.createElement('div');
    toastEl.className = 'toast';
    toastEl.addEventListener('click', e => {
      if (!e.target.closest('[data-toast-act]') || !toastActFn) return;
      const fn = toastActFn;
      hideToast();
      fn();
    });
    document.body.appendChild(toastEl);
  }
  toastEl.textContent = '';
  const sp = document.createElement('span');
  sp.textContent = msg;
  toastEl.appendChild(sp);
  toastActFn = null;
  if (action && action.label && action.fn){
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'toast-act'; b.textContent = action.label; b.dataset.toastAct = '1';
    toastEl.appendChild(b);
    toastActFn = action.fn;
  }
  requestAnimationFrame(() => toastEl.classList.add('show'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, action ? 5200 : 1600);
}


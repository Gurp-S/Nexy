/* ============================================================
   Boot
   ============================================================ */

/* 设置 — SQLite settings 表为主，localStorage 兜底。
   设置页只留真实可用项；无对应功能的旧偏好键在 mergeSettings 里清掉。 */
/* ============================================================
   P0 构建标记 — 判断“新构建是否真的在跑”的唯一可靠依据。
   旧构建没有这行字；设置页底部看到它 = 新代码在跑。
   commit 在每次推送时更新为上一笔提交的短 SHA：标记值必须在推送
   前写死，无法自指当前提交，所以永远落后一笔，见 UNDERSTANDING.md。
   ============================================================ */
const BUILD = { version:'0.5.7', date:'2026-12-11', commit:'7d89c77' };
window.__BUILD = BUILD;
console.log('[Nexy build]', BUILD.version, BUILD.date, BUILD.commit);
function renderBuildMark(){
  const el = document.getElementById('buildMark');
  if (el) el.textContent = 'Nexy ' + BUILD.version + ' · 构建 ' + BUILD.date + ' · ' + BUILD.commit;
}

const SET_DEFAULTS = {
  theme:'day', grid:false, panelW:260, anim:'full', material:'glass',
  view:'smart', prioShow:true, subtasks:true, manualSort:true, archiveDays:30,
  recentViewed:[],
  /* 0.4.1 智能评分配置：默认值见 SMART_SCORE_DEFAULTS；threshold / maxShown
     在设置页可调，完整权重 JSON 存着（本轮不做完整权重编辑 UI） */
  smartScore: SMART_SCORE_DEFAULTS,
  remind:true, winNotify:true,
  globalHotkeyOn:true,
  hotkeys:{ global:'Ctrl+Alt+N', add:'Ctrl+K', complete:'Ctrl+Enter', search:'Ctrl+F' },
  autoBackup:true, syncDir:'', dataUpdatedAt:0, lastSyncSeenAt:0, lastBackupAt:0, agentBadge:true,
  /* 批次3 手势示意：false=首次展开弹一屏，关掉后 true 不再弹（设置可重看） */
  gestureGuideSeen:false,
  /* 自定义背景图（2026-12-13 用户定）：当前黑白主题不变，只加图片选项；
     存压缩后 data URL（选图时 canvas 缩到面板尺寸量级），空=无图恢复原样 */
  bgImage:'',
  bgBlurred:false
};
let settings = JSON.parse(JSON.stringify(SET_DEFAULTS));

function mergeSettings(saved){
  const m = Object.assign({}, SET_DEFAULTS, saved || {});
  m.hotkeys = Object.assign({}, SET_DEFAULTS.hotkeys, (saved && saved.hotkeys) || {});
  /* railW 已废弃（0.4.0 收起条固定 4px + 20px 命中区）：旧存值忽略，不再读 */
  delete m.railW;
  /* 已删的假设置（标签/重复/多提醒/提醒提前量/Agent-MCP 占位）：旧存值一并清掉，不再回写 */
  delete m.tags; delete m.recurring; delete m.multiRemind; delete m.remindLead;
  delete m.mcp; delete m.mcpTier; delete m.mcpConfirm;
  /* 面板宽固定 260（1类-11）：旧存值忽略，不再跟滑杆/拖拽走 */
  m.panelW = 260;
  /* 材质（2026-12-14 用户定 A+C，默认 A）：glass=原生亚克力优先、失败回落
     预烘焙毛玻璃；solid=实心黑白。旧存值（liquid/bogus/空）一律回默认 glass；
     旧一次性迁移标记清掉。 */
  m.material = (saved && saved.material === 'solid') ? 'solid' : 'glass';
  delete m._materialMigrated044;
  if (!Array.isArray(m.recentViewed)) m.recentViewed = [];
  m.recentViewed = m.recentViewed.filter(id => typeof id === 'string').slice(0, 5);
  /* 0.4.1 智能评分配置深合并：旧存值缺字段时补默认；非法值回退默认。
     weights 按子键合并，boostWindows 整数组替换，noveltyBoost/tieBreak 按键合并。 */
  m.smartScore = mergeSmartScore((saved && saved.smartScore) || null);
  /* 0.5.7 迁移（一次性）：旧全局唤出 Alt+Space 是假设置默认值，
     且与系统窗口菜单冲突，迁到 Ctrl+Alt+N；提醒/Windows 通知
     旧开关是假的，默认打开真功能。用户之后改的值不再动。 */
  if (!m._migrated057){
    if (!m.hotkeys.global || m.hotkeys.global === 'Alt+Space') m.hotkeys.global = 'Ctrl+Alt+N';
    m.remind = true;
    m.winNotify = true;
    if (typeof m.globalHotkeyOn !== 'boolean') m.globalHotkeyOn = true;
    m._migrated057 = true;
  }
  /* 0.5.6 数据安全：同步文件夹路径与时间戳兜底 */
  if (typeof m.syncDir !== 'string') m.syncDir = '';
  m.gestureGuideSeen = m.gestureGuideSeen === true;
  /* 自定义背景：只认 data:image/ 且限长，非法/超大存值回落无图，不崩不撑爆库 */
  if (typeof m.bgImage !== 'string' || !m.bgImage.startsWith('data:image/') || m.bgImage.length > 2500000) m.bgImage = '';
  m.bgBlurred = !!m.bgBlurred && !!m.bgImage;
  m.dataUpdatedAt = Number(m.dataUpdatedAt) || 0;
  m.lastSyncSeenAt = Number(m.lastSyncSeenAt) || 0;
  m.lastBackupAt = Number(m.lastBackupAt) || 0;
  return m;
}
/* 启动时先 loadSettings 再渲染；SQLite 为主，缺失读 localStorage 兜底并迁移 */
async function loadStoredSettings(){
  let stored = null;
  try {
    if (window.LiteStore && window.LiteStore.loadSettings) stored = await window.LiteStore.loadSettings();
  } catch (e) { console.warn('loadSettings failed', e); }
  if (stored && typeof stored === 'object'){
    settings = mergeSettings(stored);
    /* 旧材质存值已被 mergeSettings 规范为 glass/solid：回写一次，下次启动即干净 */
    if ((stored.material !== 'glass' && stored.material !== 'solid') || stored._materialMigrated044) saveSettings();
    if (!stored.theme){
      try { const t = localStorage.getItem('litenote-theme'); if (t === 'day' || t === 'night') settings.theme = t; } catch (_) {}
    }
    return;
  }
  try {
    const raw = localStorage.getItem('litenote-settings-v1');
    if (raw){ settings = mergeSettings(JSON.parse(raw)); saveSettings(); return; }
  } catch (_) {}
  try { const t = localStorage.getItem('litenote-theme'); if (t === 'day' || t === 'night') settings.theme = t; } catch (_) {}
}

let _savedTimer = 0;
function saveSettings(quiet){
  if (window.LiteStore && window.LiteStore.saveSettingsAll){
    window.LiteStore.saveSettingsAll(settings).catch(() => {
      try { localStorage.setItem('litenote-settings-v1', JSON.stringify(settings)); } catch (_) {}
    });
  } else {
    try { localStorage.setItem('litenote-settings-v1', JSON.stringify(settings)); } catch (_) {}
  }
  /* 主题双写：localStorage 存生效值（day/night），与旧键兼容 */
  try { localStorage.setItem('litenote-theme', effectiveTheme()); } catch (_) {}
  const tag = quiet ? null : document.getElementById('savedTag');
  if (tag){ tag.classList.add('show'); clearTimeout(_savedTimer); _savedTimer = setTimeout(() => tag.classList.remove('show'), 1200); }
}

function effectiveTheme(){
  if (settings.theme === 'system'){
    return (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) ? 'night' : 'day';
  }
  return settings.theme === 'night' ? 'night' : 'day';
}
/* 材质生效（A+C）：glass 先让 Rust 尝试原生亚克力，Rust 返回最终生效材质
   （acrylic / baked / solid），前端只挂 data-material 与 mat-* 类决定样式。
   网页预览无 Tauri：glass 直接走 baked。序号防主题快切时旧回执覆盖新结果。 */
let _materialSeq = 0;
async function applyMaterial(){
  const mode = settings.material === 'solid' ? 'solid' : 'glass';
  document.documentElement.dataset.material = mode;
  if (mode === 'solid'){
    document.body.classList.remove('mat-acrylic', 'mat-baked');
    if (window.LiteNote && window.LiteNote.IS_TAURI && window.LiteNote.setMaterial)
      window.LiteNote.setMaterial('solid', false).catch(() => {});
    return;
  }
  const seq = ++_materialSeq;
  let eff = 'baked';
  if (window.LiteNote && window.LiteNote.IS_TAURI && window.LiteNote.setMaterial){
    try { eff = await window.LiteNote.setMaterial('glass', effectiveTheme() === 'night') || 'baked'; }
    catch (_) { eff = 'baked'; }
  }
  if (seq !== _materialSeq || settings.material === 'solid') return;
  document.body.classList.toggle('mat-acrylic', eff === 'acrylic');
  document.body.classList.toggle('mat-baked', eff !== 'acrylic');
}
function applyThemeMode(){
  document.documentElement.dataset.theme = effectiveTheme();
  try { localStorage.setItem('litenote-theme', effectiveTheme()); } catch (_) {}
}
function applyPanelWidth(w){
  /* 详情开着时窗口总宽 = 面板宽 + 240（浮卡 232 + 间隙 8）；关着时总宽即面板宽。
     面板宽固定 260（1类-11）：传入值 w 只保留兼容调用，一律按 260 算。 */
  const pw = 260;
  const total = detailId ? pw + 240 : pw;
  if (window.LiteNote && window.LiteNote.IS_TAURI){
    window.LiteNote.win.setState(detailId ? 'detail' : 'expanded', window.innerHeight).catch(() => {});
  }
}
let bgBlurMigrating = false;
function applyBgImage(){
  const el = document.getElementById('panelBg');
  if (!el) return;
  document.body.classList.toggle('has-bg', !!settings.bgImage);
  if (settings.bgImage){
    el.style.backgroundImage = 'url("' + settings.bgImage + '")';
    el.classList.add('has-bg');
    /* 旧版存的是原图：一次性预模糊后回存，之后零实时采样 */
    if (!settings.bgBlurred && !bgBlurMigrating && typeof blurBgDataUrl === 'function'){
      bgBlurMigrating = true;
      blurBgDataUrl(settings.bgImage).then(d => {
        bgBlurMigrating = false;
        if (d && settings.bgImage && !settings.bgBlurred){
          settings.bgImage = d; settings.bgBlurred = true;
          saveSettings(); applyBgImage(); syncSettingsUI();
        }
      }).catch(() => { bgBlurMigrating = false; });
    }
  } else {
    el.classList.remove('has-bg');
    el.style.backgroundImage = '';
  }
}
function applySettings(){
  applyThemeMode();
  applyBgImage();
  document.body.classList.toggle('show-grid', !!settings.grid);
  document.body.classList.toggle('anim-reduced', settings.anim === 'reduced');
  document.body.classList.toggle('anim-off', settings.anim === 'off');
  document.body.classList.toggle('no-manual-sort', !settings.manualSort);
  applyMaterial();
  document.documentElement.style.setProperty('--panel-w', settings.panelW + 'px');
  renderBuildMark();
  syncSettingsUI();
}

function syncSettingsUI(){
  const view = document.getElementById('settingsView');
  if (!view) return;
  view.querySelectorAll('[data-set]').forEach(b => {
    b.setAttribute('aria-checked', String(!!settings[b.dataset.set]));
  });
  view.querySelectorAll('[data-seg]').forEach(g => {
    const key = g.dataset.seg;
    g.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.val === String(settings[key])));
  });
  /* 0.4.1 智能评分滑杆（嵌套在 settings.smartScore 里，不走 data-range） */
  view.querySelectorAll('[data-smart-range]').forEach(r => {
    const key = r.dataset.smartRange;
    const v = smartScoreCfg()[key];
    r.value = v;
    const lab = document.getElementById('smart' + key[0].toUpperCase() + key.slice(1) + 'Val');
    if (lab) lab.textContent = v;
  });
  view.querySelectorAll('[data-hotkey]').forEach(b => { b.textContent = settings.hotkeys[b.dataset.hotkey] || ''; });
  const syncInput = document.getElementById('syncDirInput');
  if (syncInput && document.activeElement !== syncInput) syncInput.value = settings.syncDir || '';
  const syncState = document.getElementById('syncState');
  if (syncState) syncState.textContent = settings.syncDir
    ? ('已启用 · ' + settings.syncDir) : '未启用（留空）';
  const backupState = document.getElementById('backupState');
  if (backupState) backupState.textContent = settings.lastBackupAt
    ? ('上次备份 ' + new Date(settings.lastBackupAt).toLocaleString('zh-CN')) : '尚未备份';
  const bgState = document.getElementById('bgState');
  if (bgState) bgState.textContent = settings.bgImage ? '已设置，移除恢复原样' : '未设置';
  const bgThumb = document.getElementById('bgThumb');
  if (bgThumb){
    bgThumb.hidden = !settings.bgImage;
    bgThumb.style.backgroundImage = settings.bgImage ? 'url("' + settings.bgImage + '")' : '';
  }
  const bgClear = document.getElementById('bgClearBtn');
  if (bgClear) bgClear.hidden = !settings.bgImage;
  const ghkState = document.getElementById('globalHotkeyState');
  if (ghkState) ghkState.textContent = !settings.globalHotkeyOn
    ? '已关闭'
    : (window.LiteNote && window.LiteNote.IS_TAURI
      ? ('当前：' + (settings.hotkeys.global || ''))
      : '网页预览不可用，桌面端生效');
}


/* 已归档清理：按完成时间算；旧任务无 completedAt 时回退 createdAt，
   两者都为 0（时间未知）的旧任务不清理 */
function pruneArchived(){
  const days = settings.archiveDays || 30;
  const cutoff = Date.now() - days * 86400000;
  const before = tasks.length;
  tasks = tasks.filter(t => {
    if (!t.done) return true;
    const doneAt = t.completedAt || t.createdAt || 0;
    if (!doneAt) return true;
    return doneAt >= cutoff;
  });
  if (tasks.length !== before){ persist(); return before - tasks.length; }
  return 0;
}

function openSettings(){
  document.getElementById('panel').classList.add('show-settings');
  syncSettingsUI();
  const b = document.getElementById('backBtn');
  if (b) b.focus({ preventScroll:true });
}
function closeSettings(){
  const panel = document.getElementById('panel');
  panel.classList.add('settings-returning');
  setTimeout(() => panel.classList.remove('settings-returning'), 300);
  panel.classList.remove('show-settings');
  const b = document.getElementById('settingsBtn');
  if (b) b.focus({ preventScroll:true });
}
document.getElementById('settingsBtn').addEventListener('click', () => {
  const p = document.getElementById('panel');
  if (p.classList.contains('show-settings')) closeSettings(); else openSettings();
});
document.getElementById('backBtn').addEventListener('click', closeSettings);
if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').addEventListener){
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (settings.theme === 'system'){ applyThemeMode(); applyMaterial(); }
  });
}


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
const BUILD = { version:'0.5.8', date:'2026-12-15', commit:'7d89c77' };
window.__BUILD = BUILD;
console.log('[Nexy build]', BUILD.version, BUILD.date, BUILD.commit);
function renderBuildMark(){
  const el = document.getElementById('buildMark');
  if (el) el.textContent = 'Nexy ' + BUILD.version + ' · 构建 ' + BUILD.date + ' · ' + BUILD.commit;
}

const SET_DEFAULTS = {
  theme:'day', grid:false, panelW:260, anim:'full', material:'glass', glassShot:'off',
  view:'smart', prioShow:true, subtasks:true, manualSort:true, archiveDays:30,
  recentViewed:[],
  /* 0.4.1 智能评分配置：默认值见 SMART_SCORE_DEFAULTS；threshold / maxShown
     在设置页可调，完整权重 JSON 存着（本轮不做完整权重编辑 UI） */
  smartScore: SMART_SCORE_DEFAULTS,
  remind:true, winNotify:true,
  globalHotkeyOn:true,
  hotkeys:{ global:'Ctrl+Alt+N', add:'Ctrl+K', complete:'Ctrl+Enter', search:'Ctrl+F' },
  autoBackup:true, syncDir:'', dataUpdatedAt:0, lastSyncSeenAt:0, lastBackupAt:0, agentBadge:true,
  /* 多设备同步传输：folder=同步文件夹 / webdav / git / lan（见 settings-data.js syncTransport） */
  syncKind:'folder', webdavUrl:'', webdavUser:'', webdavPass:'', gitDir:'',
  /* 局域网已配对设备：[{ name, addr, port, token }]（token 为对方 LAN 服务令牌） */
  lanPeers:[],
  /* 每日汇总（复盘用）：YYYY-MM-DD → { c:完成数, a:Agent 完成数, n:新建数 }，高水位保存，
     清理已归档后历史仍在（见 settings-data.js flushStatsDaily） */
  statsDaily:{},
  /* 多设备合并（记录级 LWW）：删除墓碑 { groups:{id:ts}, tasks:{id:ts} }，
     仅本机用户删除产生（store.js 保存 diff 时记），随快照与同步文件传播 */
  tombstones:{ groups:{}, tasks:{} },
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
  m.material = (saved && ['solid','liquid'].includes(saved.material)) ? saved.material : 'glass';
  m.glassShot = (saved && saved.glassShot === 'on') ? 'on' : 'off';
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
  /* 0.5.8 多设备同步传输配置兜底 */
  m.syncKind = ['webdav', 'git', 'lan'].includes(m.syncKind) ? m.syncKind : 'folder';
  for (const k of ['webdavUrl', 'webdavUser', 'webdavPass', 'gitDir']) if (typeof m[k] !== 'string') m[k] = '';
  m.lanPeers = Array.isArray(m.lanPeers) ? m.lanPeers.filter(p =>
    p && typeof p.addr === 'string' && typeof p.token === 'string' && Number(p.port) > 0
  ).map(p => ({
    name: typeof p.name === 'string' ? p.name : 'Nexy 设备',
    addr: p.addr, port: Number(p.port), token: p.token,
  })) : [];
  const sd = {};
  if (m.statsDaily && typeof m.statsDaily === 'object'){
    for (const d of Object.keys(m.statsDaily)){
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
      const r = m.statsDaily[d] || {};
      sd[d] = { c: Math.max(0, Math.floor(Number(r.c) || 0)), a: Math.max(0, Math.floor(Number(r.a) || 0)), n: Math.max(0, Math.floor(Number(r.n) || 0)) };
    }
  }
  m.statsDaily = sd;
  m.gestureGuideSeen = m.gestureGuideSeen === true;
  /* 自定义背景：只认 data:image/ 且限长，非法/超大存值回落无图，不崩不撑爆库 */
  if (typeof m.bgImage !== 'string' || !m.bgImage.startsWith('data:image/') || m.bgImage.length > 2500000) m.bgImage = '';
  m.bgBlurred = !!m.bgBlurred && !!m.bgImage;
  m.dataUpdatedAt = Number(m.dataUpdatedAt) || 0;
  m.lastSyncSeenAt = Number(m.lastSyncSeenAt) || 0;
  m.lastBackupAt = Number(m.lastBackupAt) || 0;
  m.tombstones = (window.NexyDataSafety && window.NexyDataSafety.pruneTombstones)
    ? window.NexyDataSafety.pruneTombstones(m.tombstones, Date.now(), 60)
    : { groups:{}, tasks:{} };
  return m;
}
/* 启动时先 loadSettings 再渲染；SQLite 为主，缺失读 localStorage 兜底并迁移 */
async function loadStoredSettings(){
  let stored = null;
  try {
    if (window.NexyStore && window.NexyStore.loadSettings) stored = await window.NexyStore.loadSettings();
  } catch (e) { console.warn('loadSettings failed', e); }
  if (stored && typeof stored === 'object'){
    settings = mergeSettings(stored);
    /* 旧材质存值已被 mergeSettings 规范为 glass/solid：回写一次，下次启动即干净 */
    if ((stored.material !== 'glass' && stored.material !== 'solid' && stored.material !== 'liquid') || stored._materialMigrated044) saveSettings();
    if (!stored.theme){
      try { const t = (localStorage.getItem('nexy-theme') || localStorage.getItem('litenote-theme')); if (t === 'day' || t === 'night') settings.theme = t; } catch (_) {}
    }
    return;
  }
  try {
    const raw = (localStorage.getItem('nexy-settings-v1') || localStorage.getItem('litenote-settings-v1'));
    if (raw){ settings = mergeSettings(JSON.parse(raw)); saveSettings(); return; }
  } catch (_) {}
  try { const t = (localStorage.getItem('nexy-theme') || localStorage.getItem('litenote-theme')); if (t === 'day' || t === 'night') settings.theme = t; } catch (_) {}
}

let _savedTimer = 0;
function saveSettings(quiet){
  if (window.NexyStore && window.NexyStore.saveSettingsAll){
    window.NexyStore.saveSettingsAll(settings).catch(() => {
      try { localStorage.setItem('nexy-settings-v1', JSON.stringify(settings)); } catch (_) {}
    });
  } else {
    try { localStorage.setItem('nexy-settings-v1', JSON.stringify(settings)); } catch (_) {}
  }
  /* 主题双写：localStorage 存生效值（day/night），与旧键兼容 */
  try { localStorage.setItem('nexy-theme', effectiveTheme()); } catch (_) {}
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
  const mode = ['solid','liquid'].includes(settings.material) ? settings.material : 'glass';
  document.documentElement.dataset.material = mode === 'solid' ? 'solid' : 'glass';
  if (mode === 'solid'){
    document.body.classList.remove('mat-acrylic', 'mat-baked', 'mat-liquid');
    if (window.Nexy && window.Nexy.IS_TAURI && window.Nexy.setMaterial)
      window.Nexy.setMaterial('solid', false, false).catch(() => {});
    return;
  }
  const seq = ++_materialSeq;
  let eff = 'baked';
  if (window.Nexy && window.Nexy.IS_TAURI && window.Nexy.setMaterial){
    try { eff = await window.Nexy.setMaterial(mode, effectiveTheme() === 'night', settings.glassShot === 'on') || 'baked'; }
    catch (_) { eff = 'baked'; }
  }
  if (seq !== _materialSeq || settings.material === 'solid') return;
  document.body.classList.toggle('mat-liquid', eff === 'liquid');
  document.body.classList.toggle('mat-acrylic', eff === 'acrylic');
  document.body.classList.toggle('mat-baked', eff !== 'acrylic' && eff !== 'liquid');
}
/* 液体玻璃引擎降级/恢复广播：refract 失败时前端必须切回 baked，
   否则面板只剩薄色罩、看起来整块消失；恢复时切回 liquid。 */
/* 切液体玻璃防锁死：整窗排除捕获后远程/截图看不见界面、点不到确认，
   12 秒未确认自动回退切换前材质并落盘（远程必然自救，物理屏点保留）。 */
let _liquidConfirmTimer = 0;
function guardLiquidSwitch(prev){
  clearTimeout(_liquidConfirmTimer);
  if (settings.material !== 'liquid' || settings.glassShot === 'on') return;
  const revert = () => {
    if (settings.material !== 'liquid') return;
    settings.material = prev === 'solid' ? 'solid' : 'glass';
    saveSettings(); applySettings(); syncSettingsUI();
    if (typeof toast === 'function') toast('未确认，已切回原材质');
  };
  _liquidConfirmTimer = setTimeout(revert, 12000);
  if (typeof openConfirmPop === 'function'){
    openConfirmPop({
      title: '能看见界面吗？远程/截图下整个窗口不可见，12 秒后自动切回',
      confirmText: '能看见，保留',
      container: document.getElementById('settingsView') || document.body,
      onConfirm: () => clearTimeout(_liquidConfirmTimer),
    });
  }
}
if (window.Nexy && window.Nexy.listen){
  /* 托盘「关闭液体玻璃」：同步前端设置落盘 */
  window.Nexy.listen('glass-force-off', () => {
    clearTimeout(_liquidConfirmTimer);
    if (settings.material === 'liquid'){
      settings.material = 'glass';
      saveSettings(); applySettings(); syncSettingsUI();
    }
  }).catch(() => {});
  window.Nexy.listen('glass-mode', e => {
    if (settings.material !== 'liquid' || settings.glassShot === 'on') return;
    const refract = e && e.payload === 'refract';
    document.body.classList.toggle('mat-liquid', refract);
    document.body.classList.toggle('mat-baked', !refract);
  }).catch(() => {});
}
function applyThemeMode(){
  document.documentElement.dataset.theme = effectiveTheme();
  try { localStorage.setItem('nexy-theme', effectiveTheme()); } catch (_) {}
}
function applyPanelWidth(w){
  /* 详情开着时窗口总宽 = 面板宽 + 240（浮卡 232 + 间隙 8）；关着时总宽即面板宽。
     面板宽固定 260（1类-11）：传入值 w 只保留兼容调用，一律按 260 算。 */
  const pw = 260;
  const total = detailId ? pw + 240 : pw;
  if (window.Nexy && window.Nexy.IS_TAURI){
    window.Nexy.win.setState(detailId ? 'detail' : 'expanded', window.innerHeight).catch(() => {});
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
  const setSyncVal = (id, v) => {
    const el = document.getElementById(id);
    if (el && document.activeElement !== el) el.value = v || '';
  };
  setSyncVal('syncDirInput', settings.syncDir);
  setSyncVal('webdavUrlInput', settings.webdavUrl);
  setSyncVal('webdavUserInput', settings.webdavUser);
  setSyncVal('webdavPassInput', settings.webdavPass);
  setSyncVal('gitDirInput', settings.gitDir);
  const sk = ['webdav', 'git', 'lan'].includes(settings.syncKind) ? settings.syncKind : 'folder';
  view.querySelectorAll('[data-sync-pane]').forEach(p => { p.hidden = p.dataset.syncPane !== sk; });
  const syncState = document.getElementById('syncState');
  const lanPeers = Array.isArray(settings.lanPeers) ? settings.lanPeers : [];
  if (syncState){
    const where = sk === 'webdav' ? (settings.webdavUrl || '').trim()
      : sk === 'git' ? (settings.gitDir || '').trim()
      : sk === 'lan' ? lanPeers.map(p => p.name || p.addr).join('、')
      : (settings.syncDir || '').trim();
    syncState.textContent = sk === 'lan'
      ? (lanPeers.length ? ('已启用 · ' + where) : '未配对设备')
      : (where ? ('已启用 · ' + where) : '未启用（留空）');
  }
  const lanPeersEl = document.getElementById('lanPeers');
  if (lanPeersEl) lanPeersEl.textContent = lanPeers.length
    ? ('已配对：' + lanPeers.map(p => (p.name || 'Nexy 设备') + '（' + p.addr + ':' + p.port + '）').join('、'))
    : '尚未配对任何设备';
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
  if (ghkState){
    const failed = typeof globalHotkeyFail !== 'undefined' ? globalHotkeyFail : '';
    const cur = settings.hotkeys.global || '';
    if (!settings.globalHotkeyOn){
      ghkState.textContent = '已关闭';
      ghkState.style.color = '';
    } else if (!(window.Nexy && window.Nexy.IS_TAURI)){
      ghkState.textContent = '网页预览不可用，桌面端生效';
      ghkState.style.color = '';
    } else if (failed){
      ghkState.textContent = failed === cur
        ? ('注册失败：' + cur + ' 可能被其他软件占用，可换个组合')
        : ('当前：' + cur + '（' + failed + ' 注册失败，可能被其他软件占用）');
      ghkState.style.color = 'var(--c-pending)';
    } else {
      ghkState.textContent = '当前：' + cur;
      ghkState.style.color = '';
    }
  }
}


/* 已归档清理：按完成时间算；旧任务无 completedAt 时回退 createdAt，
   两者都为 0（时间未知）的旧任务不清理 */
function pruneArchived(){
  const days = settings.archiveDays || 30;
  const cutoff = Date.now() - days * 86400000;
  const before = tasks.length;
  if (typeof flushStatsDaily === 'function') flushStatsDaily(); /* 清理前先固化每日统计，历史不随归档删除丢失 */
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


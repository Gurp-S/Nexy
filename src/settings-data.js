/* ============================================================
   0.5.6 数据安全：自动备份 / 真实导出导入 / 通用同步文件夹。
   纯逻辑在 src/data-safety.js（快照格式、冲突判断、Markdown），
   文件读写走 Rust 命令（tauri-bridge.js 的 file.*），无新依赖。
   同步不绑定任何网盘：用户填任意文件夹，网盘负责搬文件，
   Nexy 只读写其中的 nexy-sync.json。冲突以 updatedAt 为准，
   较新覆盖较旧，覆盖前先留本地备份；两边都改过则不覆盖、提示。
   ============================================================ */
const DS = () => window.NexyDataSafety;
const fileBridge = () => (window.Nexy && window.Nexy.file) || null;
function currentSnapshotText(compact){
  return DS().snapshotText(groups, tasks, settings.dataUpdatedAt || Date.now(), null, compact, settings.tombstones);
}
/* 删除墓碑记账：store.js 增量保存发现行被删时调用（仅本机用户删除；
   导入/恢复/同步拉取的整表替换走 full 批次不记）。写进 settings 并
   防抖落盘，随下一次快照/同步文件一起传播。 */
/* 数据加载失败（store loadFailed）：暂停备份/同步，防空数据参与合并或覆盖备份轮换 */
function dataLoadFailed(){
  return !!(window.NexyStore && window.NexyStore.isLoadFailed && window.NexyStore.isLoadFailed());
}
/* 全量替换对账（撤销/导入/恢复）：diff bump、在场清墓碑、消失记墓碑
   （纯逻辑 data-safety reconcileFullReplace），结果写回 settings.tombstones */
function reconcileFullReplaceData(newGroups, newTasks){
  const D = DS();
  if (!D || !D.reconcileFullReplace) return { groups: newGroups, tasks: newTasks };
  const r = D.reconcileFullReplace(
    { groups, tasks }, { groups: newGroups, tasks: newTasks },
    settings.tombstones, Date.now());
  settings.tombstones = r.tombstones;
  queueSaveSettings();
  return r;
}
/* 在场清墓碑（MCP 重载后）：库里存在的记录不该再背着墓碑，
   否则下次合并可能被自己的墓碑删掉 */
function clearPresentTombstones(presentGroups, presentTasks){
  const D = DS();
  if (!D || typeof settings === 'undefined' || !settings) return false;
  const tb = D.pruneTombstones(settings.tombstones, Date.now(), 60);
  let changed = false;
  for (const g of (presentGroups || []))
    if (tb.groups[String(g.id)]){ delete tb.groups[String(g.id)]; changed = true; }
  for (const t of (presentTasks || []))
    if (tb.tasks[String(t.id)]){ delete tb.tasks[String(t.id)]; changed = true; }
  if (changed){ settings.tombstones = tb; queueSaveSettings(); }
  return changed;
}
function mergeTombstonesForApply(a, b){
  const out = { groups: {}, tasks: {} };
  for (const kind of ['groups', 'tasks']){
    for (const src of [a, b]){
      const m = src && src[kind];
      if (!m || typeof m !== 'object') continue;
      for (const id of Object.keys(m)){
        const ts = Number(m[id]) || 0;
        if (ts > 0 && !(out[kind][id] >= ts)) out[kind][id] = ts;
      }
    }
  }
  return out;
}
function recordDeletedIds(groupIds, taskIds){
  const D = window.NexyDataSafety;
  if (!D || typeof settings === 'undefined' || !settings) return;
  const now = Date.now();
  const tb = D.pruneTombstones(settings.tombstones, now, 60);
  for (const id of (taskIds || [])) tb.tasks[String(id)] = now;
  for (const id of (groupIds || [])) tb.groups[String(id)] = now;
  settings.tombstones = tb;
  queueSaveSettings();
}
/* 设置落盘防抖合并：一次数据变更链里备份/同步/时间戳多次改 settings，
   合并成一次 saveSettings（300ms），不再每步一次 IPC。 */
let _queueSaveSettingsTimer = 0;
function queueSaveSettings(){
  clearTimeout(_queueSaveSettingsTimer);
  _queueSaveSettingsTimer = setTimeout(() => saveSettings(true), 300);
}
/* 备份与同步共用同一份紧凑快照字符串（scheduleDataSafety 传入）：
   一次变更只序列化一次，备份文件也小约 40%（恢复解析口径不变；
   手动导出 JSON 仍带缩进可读）。deferSave=true 时落盘走防抖合并。 */
async function writeBackupNow(text, deferSave){
  if (dataLoadFailed()) return null; /* 加载失败不备份空数据 */
  const f = fileBridge();
  if (!f || !window.Nexy.IS_TAURI) return null;
  const name = DS().backupFileName(Date.now());
  await f.writeBackup(name, text || currentSnapshotText(true), 7);
  settings.lastBackupAt = Date.now();
  if (deferSave) queueSaveSettings(); else saveSettings(true);
  syncSettingsUI();
  return name;
}
function syncFilePath(){
  const dir = (settings.syncDir || '').trim().replace(/[\\/]+$/, '');
  if (!dir) return '';
  const sep = dir.includes('\\') ? '\\' : '/';
  return dir + sep + DS().NEXY_SYNC_FILE;
}
/* ---------- 同步传输：合并逻辑与通道分离 ----------
   通道统一接口 pull() → 快照文本|null / push(text) / label（lan 走独立多设备循环）：
   - folder：同步文件夹（任意网盘本地目录），Rust 读写 nexy-sync.json
   - webdav：Rust reqwest 发 GET/PUT（WebView 直连会被 CORS 拦），Basic 认证
   - git：本地仓库目录 + 系统 git 命令；pull 先硬重置到上游再读文件，
     push 写文件后 add+commit+push（内容冲突由前端合并解决，不靠 git 合并）
   - lan：局域网已配对设备点对点互传（Rust lan.rs + 下方 lanTick） */
function syncKind(){ const k = settings.syncKind; return ['webdav', 'git', 'lan'].includes(k) ? k : 'folder'; }
function lanPeers(){ return Array.isArray(settings.lanPeers) ? settings.lanPeers : []; }
function syncTransport(){
  const kind = syncKind();
  if (kind === 'lan') return null; /* 局域网走 lanPeers/lanTick，不落到文件夹通道 */
  const f = fileBridge();
  if (kind === 'webdav'){
    const base = (settings.webdavUrl || '').trim().replace(/\/+$/, '');
    if (!base) return null;
    const url = base + '/' + DS().NEXY_SYNC_FILE;
    const call = (method, body) => window.Nexy.invoke('webdav_request',
      { url, method, user: settings.webdavUser || '', pass: settings.webdavPass || '', body: body == null ? null : body });
    return { label: 'WebDAV', pull: () => call('GET', null), push: text => call('PUT', text) };
  }
  if (kind === 'git'){
    const dir = (settings.gitDir || '').trim().replace(/[\\/]+$/, '');
    if (!dir) return null;
    const path = dir + (dir.includes('\\') ? '\\' : '/') + DS().NEXY_SYNC_FILE;
    return {
      label: 'Git',
      pull: async () => {
        await window.Nexy.invoke('git_sync', { dir, op: 'pull' });
        return f.readText(path);
      },
      push: async text => {
        await f.writeText(path, text);
        await window.Nexy.invoke('git_sync', { dir, op: 'push' });
      },
    };
  }
  const path = syncFilePath();
  if (!path) return null;
  return { label: '文件夹', pull: () => f.readText(path), push: text => f.writeText(path, text) };
}
function syncConfigured(){
  return syncKind() === 'lan' ? lanPeers().length > 0 : !!syncTransport();
}
/* 同步前先把 400ms 防抖里未落盘的本机编辑存掉：buildRows 只在保存时刷新
   updatedAt，不先存就合并会让刚改的任务带着旧时间戳输给远端旧版本 */
async function flushPendingSave(){
  const S = window.NexyStore;
  if (S && S.isSavePending && S.isSavePending() && S.saveAll){
    try { await S.saveAll(groups, tasks); } catch (_) {}
  }
}
/* 把快照应用为当前数据（同步拉取/导入/恢复共用）。
   opts.reconcile（导入/恢复）：先与当前数据对账——diff bump、在场清墓碑、
   消失记墓碑（快照自带墓碑先并入），导入结果才不会被同步合并打回。
   同步合并结果本身已对账，不再 reconcile（避免把远端记录 bump 成新版本空转）。 */
function applySnapshot(snap, label, doneMsg, opts){
  recordHistory(label + '覆盖当前数据');
  if (opts && opts.reconcile){
    const D = DS();
    if (snap.tombstones && D)
      settings.tombstones = D.pruneTombstones(
        mergeTombstonesForApply(settings.tombstones, snap.tombstones), Date.now(), 60);
    const r = reconcileFullReplaceData(snap.groups, snap.tasks);
    groups = r.groups;
    tasks = r.tasks;
  } else {
    groups = snap.groups;
    tasks = snap.tasks;
    settings.tombstones = snap.tombstones || { groups: {}, tasks: {} };
  }
  if (!groups.some(g => g.id === activeGid)) activeGid = groups[0].id;
  /* 当前分组视图指向已不存在的组（导入/恢复/拉取后）：回落智能视图 */
  if (currentView.type === 'group' && !groups.some(g => g.id === currentView.gid))
    currentView = { type: 'smart' };
  recentViewed = recentViewed.filter(id => tasks.some(t => t.id === id));
  settings.recentViewed = recentViewed;
  closeDetail();
  syncUid();
  /* 全量覆盖路径（导入/恢复/同步拉取）：下一次保存走 full
     批次清表重插，不依赖增量快照与库是否一致。 */
  if (window.NexyStore && window.NexyStore.markFullReplace) window.NexyStore.markFullReplace();
  _applyingSnapshotAt = snap.updatedAt || Date.now();
  persist();
  _applyingSnapshotAt = 0;
  render();
  toast(doneMsg || (label + '完成，共 ' + tasks.length + ' 条任务'), { label: '撤销', fn: undoHistory });
}
/* 与一份远端快照文本合并（所有通道共用）：
   同 id 取 updatedAt 较新者，删除墓碑压过更旧的版本；两边各自的新增/
   修改都保留，不再有“整份二选一 / 冲突不覆盖”。
   manual=false 且正在看详情/输入/保存未落盘时本机先不改，只返回待写回
   远端的文本，等下一次再合并进本机，避免打断编辑。
   返回 { state:'same' } 或 { state:'changed', m, deferApply, out }。 */
async function mergeRemoteText(text, manual, deferSave){
  const remote = text ? DS().parseSnapshot(text) : null;
  if (text && !remote) throw new Error('同步数据已损坏，未做任何覆盖');
  const local = {
    updatedAt: settings.dataUpdatedAt || 0, groups, tasks,
    tombstones: settings.tombstones,
  };
  const m = DS().mergeSnapshots(local, remote, Date.now());
  if (!m.localChanged && !m.remoteChanged) return { state: 'same', m };
  const deferApply = !manual && m.localChanged && syncEditingGuard();
  if (m.localChanged && !deferApply){
    await writeBackupNow(null, deferSave).catch(() => {}); /* 合并覆盖本地前留备份 */
    applySnapshot({ updatedAt: m.updatedAt, groups: m.groups, tasks: m.tasks, tombstones: m.tombstones },
      '同步合并', '已合并远程改动，共 ' + m.tasks.length + ' 条任务');
  }
  settings.lastSyncSeenAt = m.updatedAt;
  if (deferSave) queueSaveSettings(); else saveSettings(true);
  return {
    state: 'changed', m, deferApply,
    out: m.remoteChanged ? DS().snapshotText(m.groups, m.tasks, m.updatedAt, Date.now(), true, m.tombstones) : null,
  };
}
let _syncBusy = false;
function syncEditingGuard(){
  const ae = document.activeElement;
  return !!detailId
    || !!(window.NexyStore && window.NexyStore.isSavePending && window.NexyStore.isSavePending())
    || !!(ae && (ae.tagName === 'TEXTAREA' || ae.isContentEditable
      || (ae.tagName === 'INPUT' && ae.value && ae.value.trim())));
}
/* 返回 { state } 供同步轮询决定重试间隔：busy 5s / defer 10s / 其余 45s */
async function syncNow(manual, quiet, deferSave){
  if (_syncBusy) return { state: 'busy' };
  if (dataLoadFailed()){
    if (manual) toast('数据加载失败，同步已暂停');
    return { state: 'loadFailed' };
  }
  if (!window.Nexy || !window.Nexy.IS_TAURI){
    if (manual) toast('同步需要在桌面版里使用');
    return { state: 'unconfigured' };
  }
  const kind = syncKind();
  _syncBusy = true;
  try {
    await flushPendingSave();
    if (kind === 'lan'){
      const peers = lanPeers();
      if (!peers.length){ if (manual) toast('还没有配对的设备'); return { state: 'unconfigured' }; }
      const invoke = window.Nexy.invoke;
      await invoke('lan_server_start');
      /* 手动同步前刷新本机缓存快照，对方随时 GET 到的都是最新合并结果 */
      try { await invoke('lan_set_local_snapshot', { text: currentSnapshotText(true) }); } catch (_) {}
      let changedAny = false, failed = 0, deferred = false;
      for (const peer of peers){
        try {
          const remoteText = await invoke('lan_fetch', { addr: peer.addr, port: peer.port, token: peer.token });
          const res = await mergeRemoteText(remoteText || '', manual, deferSave);
          if (res.state === 'changed'){
            changedAny = true;
            if (res.deferApply) deferred = true;
            if (res.out) await invoke('lan_push', { addr: peer.addr, port: peer.port, token: peer.token, text: res.out });
          }
        } catch (e) {
          failed++;
          console.warn('lan sync failed', peer.name, e);
          if (manual) toast('与「' + (peer.name || peer.addr) + '」同步失败：' + (e && e.message ? e.message : e));
        }
      }
      if (manual && !quiet && failed === 0 && !changedAny) toast('已经是最新，无需同步');
      return { state: deferred ? 'defer' : (changedAny ? 'changed' : 'same') };
    }
    const tr = syncTransport();
    if (!tr){ if (manual) toast('同步地址为空，未启用'); return { state: 'unconfigured' }; }
    const res = await mergeRemoteText(await tr.pull(), manual, deferSave);
    if (res.state === 'same'){ if (manual && !quiet) toast('已经是最新，无需同步'); return { state: 'same' }; }
    if (res.out) await tr.push(res.out);
    if (manual && !quiet && !res.deferApply) toast(res.m.localChanged ? '已合并并同步' : ('已同步到' + tr.label));
    return { state: res.deferApply ? 'defer' : 'changed' };
  } catch (e) {
    console.warn('sync failed', e);
    if (manual) toast('同步失败：' + (e && e.message ? e.message : e));
    return { state: 'error' };
  } finally { _syncBusy = false; }
}
/* 同步轮询：45s 对一次远端（别台改动不用等本机变更才拉取）；
   正忙 5s 重试、编辑中 defer 10s 重试；单 timer，重复 start 不叠。
   加载失败时 syncNow 直接暂停返回，轮询按 45s 空转等恢复。 */
let _syncWatchTimer = 0, _syncWatchStarted = false;
function _scheduleSyncWatch(delay){
  clearTimeout(_syncWatchTimer);
  _syncWatchTimer = setTimeout(_syncWatchTick, delay);
}
async function _syncWatchTick(){
  _syncWatchTimer = 0;
  let delay = 45000;
  try {
    if (_syncBusy) delay = 5000;
    else if (syncConfigured()){
      const r = await syncNow(false, true, true);
      if (r && r.state === 'busy') delay = 5000;
      else if (r && r.state === 'defer') delay = 10000;
    }
  } catch (_) { /* syncNow 已吞错，这里兜底不让轮询死掉 */ }
  _scheduleSyncWatch(delay);
}
function startSyncWatch(){
  if (_syncWatchStarted) return;
  _syncWatchStarted = true;
  _scheduleSyncWatch(45000); /* boot 已立即同步一次，首轮 45s 后 */
}
/* 局域网轮询（2s）：收配对事件 / 收对方推送的合并快照并入本机；
   有已配对设备时确保本机 LAN 服务已启动（对方才能拉取/推送） */
let _lanTimer = 0, _lanServerUp = false, _lanDeferred = [];
async function lanTick(){
  if (!window.Nexy || !window.Nexy.IS_TAURI || !window.Nexy.invoke) return;
  if (dataLoadFailed()) return; /* 加载失败暂停同步（含 LAN 合并） */
  if (syncKind() !== 'lan') return;
  /* 窗口隐藏（最小化/收起）时不做 IPC 轮询，等下一次可见再续；
     _lanDeferred 里的待并入快照留在内存，不会丢。 */
  if (document.hidden) return;
  const invoke = window.Nexy.invoke;
  try {
    if (!_lanServerUp && lanPeers().length){
      try { await invoke('lan_server_start'); _lanServerUp = true; } catch (_) {}
    }
    const res = await invoke('lan_poll');
    if (res && res.paired && res.paired.length){
      let added = false;
      for (const p of res.paired){
        if (!lanPeers().some(x => x.addr === p.addr && x.port === p.port)){
          settings.lanPeers = lanPeers().concat([{ name: p.name, addr: p.addr, port: p.port, token: p.token }]);
          added = true;
          toast('已与「' + (p.name || p.addr) + '」配对');
        }
      }
      if (added){ saveSettings(); syncSettingsUI(); scheduleDataSafety(); }
    }
    if (res && res.incoming && res.incoming.length){
      _lanDeferred = _lanDeferred.concat(res.incoming);
    }
    if (_lanDeferred.length && !syncEditingGuard()){
      await flushPendingSave();
      const list = _lanDeferred;
      _lanDeferred = [];
      for (const text of list){
        try { await mergeRemoteText(text, false, true); } catch (e) { console.warn('lan merge failed', e); }
      }
      queueSaveSettings();
    }
  } catch (_) { /* 服务未启动/网络抖动：下一轮重试 */ }
}
function startLanWatch(){
  if (_lanTimer) return;
  _lanTimer = setInterval(lanTick, 2000);
}
/* 每日统计落账（settings.statsDaily，键 YYYY-MM-DD → { c:完成数, a:Agent 完成数, n:新建数 }）：
   从现存任务按完成日/创建日重算，与已存值取较大值（高水位）。归档清理/
   单条删除后已存值不回退，历史不丢；撤销完成不回扣，仅作复盘趋势参考。 */
function flushStatsDaily(){
  if (typeof settings === 'undefined' || !settings || typeof tasks === 'undefined' || !tasks) return;
  const stats = Object.assign({}, settings.statsDaily || {});
  const per = {};
  const add = (d, k) => { if (!d) return; const o = per[d] || (per[d] = { c: 0, a: 0, n: 0 }); o[k]++; };
  for (const t of tasks){
    if (t.done && t.completedAt){
      const d = localISO(new Date(t.completedAt));
      add(d, 'c');
      if (t.completedBy === 'agent') add(d, 'a');
    }
    if (t.createdAt) add(localISO(new Date(t.createdAt)), 'n');
  }
  let dirty = false;
  for (const d of Object.keys(per)){
    const p = per[d], cur = stats[d] || { c: 0, a: 0, n: 0 };
    const next = { c: Math.max(cur.c || 0, p.c), a: Math.max(cur.a || 0, p.a), n: Math.max(cur.n || 0, p.n) };
    if (next.c !== cur.c || next.a !== cur.a || next.n !== cur.n){ stats[d] = next; dirty = true; }
  }
  if (dirty) settings.statsDaily = stats;
}
/* 数据变更后防抖：自动备份 + 同步（2 秒） */
let _dataSafetyTimer = 0;
function scheduleDataSafety(){
  clearTimeout(_dataSafetyTimer);
  _dataSafetyTimer = setTimeout(async () => {
    /* 回调时再判：加载失败不备份/不同步空数据；导入恢复（full 保存清
       loadFailed）后同一轮 persist 排的备份/同步能正常跑 */
    if (dataLoadFailed()) return;
    const configured = syncConfigured();
    const text = (settings.autoBackup || configured) ? currentSnapshotText(true) : null;
    if (settings.autoBackup){
      try { await writeBackupNow(text, true); } catch (e) { console.warn('backup failed', e); }
    }
    if (configured){
      /* 局域网：先刷新本机快照缓存（对方 GET 拉取用），再逐设备合并 */
      if (syncKind() === 'lan' && window.Nexy.invoke){
        try { await window.Nexy.invoke('lan_set_local_snapshot', { text: text || currentSnapshotText(true) }); } catch (_) {}
      }
      syncNow(false, false, true);
    }
    queueSaveSettings(); /* 落盘 dataUpdatedAt，重启后冲突判断才有依据 */
  }, 2000);
}

/* ---------- 导出：保存对话框选路径 + Rust 写文件；非 Tauri 回退下载 ---------- */
function downloadFile(name, text, mime){
  const blob = new Blob([text], { type: mime + ';charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}
async function exportFile(kind){
  const isJson = kind === 'json';
  const name = isJson ? 'nexy-export.json' : 'nexy-export.md';
  const text = isJson ? currentSnapshotText() : DS().buildMarkdown(groups, tasks, Date.now());
  const f = fileBridge();
  if (f && window.Nexy.IS_TAURI){
    try {
      const picked = await f.pickSave(name, isJson ? 'JSON' : 'Markdown', isJson ? 'json' : 'md');
      if (!picked){ toast('已取消导出'); return; }
      await f.writeText(picked, text);
      toast('已导出到 ' + picked);
      return;
    } catch (e) {
      console.warn('export failed', e);
      toast('导出失败：' + (e && e.message ? e.message : e));
      return;
    }
  }
  downloadFile(name, text, isJson ? 'application/json' : 'text/markdown');
  toast('已改为浏览器下载');
}
/* 导入 JSON / 从最近备份恢复：两步确认（armed），覆盖前先备份当前数据 */
async function importJSON(){
  const f = fileBridge();
  if (!f || !window.Nexy.IS_TAURI){ toast('导入需要在桌面版里使用'); return; }
  const picked = await f.pickOne('JSON', 'json').catch(() => null);
  if (!picked){ toast('已取消导入'); return; }
  const text = await f.readText(picked).catch(() => null);
  const snap = text ? DS().parseSnapshot(text) : null;
  if (!snap){ toast('文件不是有效的 Nexy JSON，未覆盖'); return; }
  await writeBackupNow().catch(() => {});
  applySnapshot(snap, '导入', null, { reconcile: true });
}
async function restoreLatestBackup(){
  const f = fileBridge();
  if (!f || !window.Nexy.IS_TAURI){ toast('恢复需要在桌面版里使用'); return; }
  const names = await f.listBackups();
  if (!names.length){ toast('还没有备份'); return; }
  const text = await f.readBackup(names[names.length - 1]).catch(() => null);
  const snap = text ? DS().parseSnapshot(text) : null;
  if (!snap){ toast('最近备份已损坏，未覆盖'); return; }
  await writeBackupNow().catch(() => {}); /* 恢复前把当前数据也留一份 */
  applySnapshot(snap, '恢复备份', null, { reconcile: true });
}

/* ---------- 设置页事件委托：开关 / 分段 / 按键行 / 操作行 ---------- */
const settingsView = document.getElementById('settingsView');
settingsView.addEventListener('click', e => {
  const sw = e.target.closest('[data-set]');
  if (sw){
    const key = sw.dataset.set;
    settings[key] = !settings[key];
    saveSettings();
    applySettings();
    syncSettingsUI();
    if (key === 'manualSort' || key === 'prioShow') render();
    if (key === 'subtasks') render(); /* 子任务开关控制行上标记/详情子任务区的显示 */
    if (key === 'autoBackup' && settings.autoBackup){
      writeBackupNow().then(n => toast(n ? '已备份一份快照' : '备份需要在桌面版里使用'))
        .catch(e => toast('备份失败：' + (e && e.message ? e.message : e)));
    }
    if (key === 'remind'){
      toast(settings.remind ? '任务提醒已开启' : '任务提醒已关闭');
      if (settings.remind) checkReminders();
    }
    if (key === 'winNotify') toast(settings.winNotify ? '提醒走 Windows 通知' : '提醒改面板内提示');
    if (key === 'globalHotkeyOn') applyGlobalHotkey(true);
    return;
  }
  const segBtn = e.target.closest('[data-seg] button');
  if (segBtn){
    const g = segBtn.closest('[data-seg]');
    const key = g.dataset.seg;
    const prevMat = settings.material;
    settings[key] = key === 'archiveDays' ? +segBtn.dataset.val : segBtn.dataset.val;
    saveSettings();
    applySettings();
    syncSettingsUI();
    if (key === 'material' && settings.material === 'liquid' && prevMat !== 'liquid')
      guardLiquidSwitch(prevMat);
    if (key === 'view'){
      /* 默认视图改的是“打开面板时的视图”：同时切当前视图 */
      currentView = { type: settings.view };
      closeDetail();
      render();
    }
    if (key === 'archiveDays'){
      const n = pruneArchived();
      if (detailId && !detailTask()) closeDetail();
      if (n){ render(); toast('已清理 ' + n + ' 条超期已归档'); }
    }
    return;
  }
  const hk = e.target.closest('[data-hotkey]');
  if (hk){
    if (capturing) return;
    capturing = hk;
    hk.classList.add('capturing');
    hk.textContent = '按下按键…';
    return;
  }
  const act = e.target.closest('[data-act]');
  if (act){
    const a = act.dataset.act;
    if (a === 'export-json'){ exportFile('json'); }
    else if (a === 'export-md'){ exportFile('md'); }
    else if (a === 'import-json' || a === 'restore-backup'){
      /* 覆盖类操作两步确认，与清空已归档同一模式 */
      if (!act.classList.contains('armed')){
        act.classList.add('armed');
        act.dataset.orig = act.textContent;
        act.textContent = '确认覆盖？';
        setTimeout(() => { act.classList.remove('armed'); act.textContent = act.dataset.orig; }, 3000);
        return;
      }
      act.classList.remove('armed'); act.textContent = act.dataset.orig;
      if (a === 'import-json') importJSON(); else restoreLatestBackup();
    }
    else if (a === 'pick-sync-dir'){
      const f = fileBridge();
      if (!f || !window.Nexy.IS_TAURI){ toast('选择文件夹需要在桌面版里使用，可直接粘贴路径'); return; }
      f.pickDir().then(dir => {
        if (!dir) return;
        const input = document.getElementById('syncDirInput');
        if (input) input.value = dir;
        settings.syncDir = dir;
        saveSettings(); syncSettingsUI();
        syncNow(true);
      }).catch(() => toast('选择文件夹失败'));
    }
    else if (a === 'pick-git-dir'){
      const f = fileBridge();
      if (!f || !window.Nexy.IS_TAURI){ toast('选择文件夹需要在桌面版里使用，可直接粘贴路径'); return; }
      f.pickDir().then(dir => {
        if (!dir) return;
        const input = document.getElementById('gitDirInput');
        if (input) input.value = dir;
        settings.gitDir = dir;
        saveSettings(); syncSettingsUI();
        syncNow(true);
      }).catch(() => toast('选择文件夹失败'));
    }
    else if (a === 'sync-now'){
      const val = id => { const el = document.getElementById(id); return el ? el.value.trim() : ''; };
      const kind = syncKind();
      if (kind === 'webdav'){
        settings.webdavUrl = val('webdavUrlInput');
        settings.webdavUser = val('webdavUserInput');
        const p = document.getElementById('webdavPassInput');
        if (p) settings.webdavPass = p.value;
      } else if (kind === 'git'){
        settings.gitDir = val('gitDirInput');
      } else if (kind === 'folder'){
        const input = document.getElementById('syncDirInput');
        settings.syncDir = input ? input.value.trim() : settings.syncDir;
      }
      saveSettings(); syncSettingsUI();
      syncNow(true);
    }
    else if (a === 'lan-host'){
      const note = document.getElementById('lanCode');
      if (!window.Nexy || !window.Nexy.IS_TAURI){ toast('局域网同步需要在桌面版里使用'); return; }
      const invoke = window.Nexy.invoke;
      (async () => {
        try {
          await invoke('lan_server_start'); _lanServerUp = true;
          await invoke('lan_set_local_snapshot', { text: currentSnapshotText(true) });
          const h = await invoke('lan_host_begin');
          if (note) note.textContent = '配对码 ' + h.code + '（5 分钟内有效）；让对方连到：'
            + (h.addrs.length ? h.addrs.map(x => x + ':' + h.port).join(' / ') : '本机局域网 IP:' + h.port);
        } catch (e) { toast('开启配对失败：' + (e && e.message ? e.message : e)); }
      })();
    }
    else if (a === 'lan-find'){
      const box = document.getElementById('lanFound');
      if (!window.Nexy || !window.Nexy.IS_TAURI){ toast('局域网同步需要在桌面版里使用'); return; }
      if (box) box.textContent = '正在查找…';
      window.Nexy.invoke('lan_find_hosts', { timeoutMs: 900 }).then(list => {
        if (!box) return;
        box.textContent = '';
        if (!list || !list.length){ box.textContent = '没找到设备：确认对方已点“开启配对”、同一 Wi-Fi/网段且防火墙放行'; return; }
        for (const h of list){
          const b = document.createElement('button');
          b.className = 'mini-btn';
          b.dataset.act = 'lan-pick';
          b.dataset.addr = h.addr + ':' + h.port;
          b.textContent = h.name + '（' + h.addr + ':' + h.port + '）';
          box.appendChild(b);
        }
      }).catch(e => { if (box) box.textContent = '查找失败：' + (e && e.message ? e.message : e); });
    }
    else if (a === 'lan-pick'){
      const input = document.getElementById('lanAddrInput');
      if (input) input.value = act.dataset.addr || '';
    }
    else if (a === 'lan-pair'){
      const target = (document.getElementById('lanAddrInput') || {}).value || '';
      const code = ((document.getElementById('lanCodeInput') || {}).value || '').trim();
      if (!target.trim() || !/^\d{6}$/.test(code)){ toast('先填对方地址和 6 位配对码'); return; }
      if (!window.Nexy || !window.Nexy.IS_TAURI){ toast('局域网同步需要在桌面版里使用'); return; }
      window.Nexy.invoke('lan_pair', { target: target.trim(), code }).then(peer => {
        _lanServerUp = true;
        if (!lanPeers().some(x => x.addr === peer.addr && x.port === peer.port)){
          settings.lanPeers = lanPeers().concat([{ name: peer.name, addr: peer.addr, port: peer.port, token: peer.token }]);
        }
        saveSettings(); syncSettingsUI();
        toast('已与「' + (peer.name || peer.addr) + '」配对');
        scheduleDataSafety();
      }).catch(e => toast('配对失败：' + (e && e.message ? e.message : e)));
    }
    else if (a === 'pick-bg'){
      const input = document.getElementById('bgFileInput');
      if (input) input.click();
    }
    else if (a === 'clear-bg'){
      settings.bgImage = ''; settings.bgBlurred = false;
      saveSettings(); applyBgImage(); syncSettingsUI();
      toast('背景已移除，恢复原样');
    }
    else if (a === 'clear-archive'){
      if (!act.classList.contains('armed')){
        act.classList.add('armed'); act.textContent = '确认清空？';
        setTimeout(() => { act.classList.remove('armed'); act.textContent = '清空'; }, 3000);
        return;
      }
      const n = tasks.filter(t => t.done).length;
      if (typeof flushStatsDaily === 'function') flushStatsDaily(); /* 清理前固化统计 */
      if (n) recordHistory('清空 ' + n + ' 条已归档');
      tasks = tasks.filter(t => !t.done);
      closeDetail(); archiveOpen = false;
      persist(); render();
      act.classList.remove('armed'); act.textContent = '清空';
      toast(n ? ('已清空 ' + n + ' 条已归档') : '没有已归档任务', n ? '撤销' : null, n ? undoHistory : null);
    } else if (a === 'copy-mcp-config'){
      /* MCP 接入配置：Rust 给当前 exe 路径，复制后粘到 Agent 客户端 */
      if (!window.Nexy || !window.Nexy.IS_TAURI){ toast('MCP 配置需要在桌面版里复制'); return; }
      window.Nexy.invoke('mcp_config_text').then(async text => {
        let ok = false;
        try { await navigator.clipboard.writeText(text); ok = true; } catch (_) {}
        if (!ok){
          const ta = document.createElement('textarea');
          ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
          document.body.appendChild(ta); ta.select();
          try { ok = document.execCommand('copy'); } catch (_) {}
          ta.remove();
        }
        toast(ok ? 'MCP 配置已复制，粘到 Agent 客户端即可' : '复制失败，请重试');
      }).catch(() => toast('复制失败，请重试'));
    } else if (a === 'mcp-install-clients'){
      /* 一键写入已安装客户端（Claude Desktop / Cursor / Windsurf）的 MCP 配置：
         Rust 只合并 mcpServers.nexy，写前备份，非法 JSON 拒写 */
      if (!window.Nexy || !window.Nexy.IS_TAURI){ toast('写入客户端需要在桌面版里使用'); return; }
      window.Nexy.invoke('mcp_install_clients').then(list => {
        const st = document.getElementById('mcpInstallState');
        const pick = s => list.filter(x => x.status === s);
        const parts = [];
        if (pick('written').length) parts.push('已写入：' + pick('written').map(x => x.name).join('、'));
        if (pick('unchanged').length) parts.push('已是最新：' + pick('unchanged').map(x => x.name).join('、'));
        for (const e of pick('error')) parts.push(e.name + '：' + e.detail);
        const note = parts.length ? parts.join('；') : '未检测到 Claude Desktop / Cursor / Windsurf';
        if (st) st.textContent = note + (pick('written').length ? '（重启客户端后生效）' : '');
        toast(pick('written').length ? ('已写入 ' + pick('written').length + ' 个客户端配置')
          : (pick('error').length ? '写入失败：' + pick('error')[0].detail : '没有可写入的客户端'));
      }).catch(e => toast('写入失败：' + (e && e.message ? e.message : e)));
    } else if (a === 'mcp-install-cli'){
      if (!window.Nexy || !window.Nexy.IS_TAURI){ toast('安装命令需要在桌面版里使用'); return; }
      window.Nexy.invoke('mcp_install_cli').then(p => {
        const st = document.getElementById('mcpCliState');
        if (st) st.textContent = '已安装：' + p;
        toast('已安装 nexy 命令，终端可运行 nexy --mcp');
      }).catch(e => toast('安装失败：' + (e && e.message ? e.message : e)));
    } else if (a === 'reset-smart-score'){
      /* 0.4.1：智能评分配置恢复默认（threshold 20 / maxShown 10 / 全部权重与窗口） */
      settings.smartScore = cloneSmartScore();
      saveSettings();
      syncSettingsUI();
      render();
      toast('智能评分已恢复默认');
    }
    return;
  }
});
/* 滑杆：拖动实时生效，松手落盘 */
settingsView.addEventListener('input', e => {
  const sr = e.target.closest('[data-smart-range]');
  if (sr){
    /* 0.4.1 智能评分滑杆：拖动即改配置并重排智能列表，松手落盘；
       当前配置已由 mergeSmartScore 规范化，只改标量，不再每次 input 深拷贝+全量消毒 */
    const key = sr.dataset.smartRange;
    settings.smartScore = Object.assign({}, smartScoreCfg(), { [key]: +sr.value });
    const lab = document.getElementById('smart' + key[0].toUpperCase() + key.slice(1) + 'Val');
    if (lab) lab.textContent = sr.value;
    scheduleRender(); /* 滑杆 input 高频：一帧合并一次，change 时再同步 render 落定 */
    return;
  }
});
settingsView.addEventListener('change', e => {
  const sr = e.target.closest('[data-smart-range]');
  if (sr){ saveSettings(); render(); return; }
});
/* 预模糊：先缩到约 1/12 再放大回面板量级，细节全糊成色块；
   放大时外扩绘制防边缘透底。存的即模糊图，运行时零 backdrop 采样
   （毛玻璃试验的 bug 正是实时采样，预模糊绕开）。 */
async function blurBgDataUrl(src){
  const img = new Image();
  await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = src; });
  const scale = Math.min(1, 780 / img.naturalWidth, 1400 / img.naturalHeight);
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));
  const tiny = document.createElement('canvas');
  tiny.width = Math.max(1, Math.round(w / 12));
  tiny.height = Math.max(1, Math.round(h / 12));
  const tctx = tiny.getContext('2d');
  tctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--c-surface-solid').trim() || '#fff';
  tctx.fillRect(0, 0, tiny.width, tiny.height);
  tctx.drawImage(img, 0, 0, tiny.width, tiny.height);
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  try { ctx.filter = 'blur(6px) saturate(1.15)'; } catch (_) {}
  const pad = Math.round(Math.max(w, h) * .04);
  ctx.drawImage(tiny, -pad, -pad, w + pad * 2, h + pad * 2);
  return canvas.toDataURL('image/jpeg', .85);
}
/* 自定义背景选图：canvas 预模糊+压缩到面板量级（宽≤780、高≤1400，JPEG .85）
   再存 settings.bgImage 持久化；原图不入库，几 MB 照片也不会撑爆设置。
   透明图先垫主题底色再转 JPEG。失败明说，不假装成功。 */
document.getElementById('bgFileInput').addEventListener('change', async e => {
  const file = e.target.files && e.target.files[0];
  e.target.value = ''; /* 清空，重选同一张也触发 change */
  if (!file) return;
  if (!file.type.startsWith('image/')){ toast('请选择图片文件'); return; }
  if (file.size > 20 * 1024 * 1024){ toast('图片太大了，换一张 20MB 以内的'); return; }
  try {
    const url = URL.createObjectURL(file);
    let dataUrl;
    try { dataUrl = await blurBgDataUrl(url); } finally { URL.revokeObjectURL(url); }
    if (dataUrl.length > 2500000){ toast('图片压缩后仍太大，换一张试试'); return; }
    settings.bgImage = dataUrl; settings.bgBlurred = true;
    saveSettings(); applyBgImage(); syncSettingsUI();
    toast('背景已设置，返回即可看到');
  } catch (_) {
    toast('图片读取失败，换一张试试');
  }
});

/* ---------- 改键捕获：只收 Ctrl/Alt/Shift + 单键，Esc 取消，冲突不保存 ---------- */
let capturing = null;
const HK_NAMES = { global:'全局唤出', add:'快速添加', complete:'完成当前任务', search:'搜索' };
const BLOCKED_COMBOS = new Set([
  'Ctrl+C', 'Ctrl+V', 'Ctrl+X', 'Ctrl+Z', 'Ctrl+A', 'Ctrl+S',
  'Ctrl+W', 'Ctrl+T', 'Ctrl+N', 'Ctrl+R', 'Alt+Tab', 'Alt+F4', 'Ctrl+Alt+Delete'
]);
document.addEventListener('keydown', e => {
  if (!capturing) return;
  e.preventDefault(); e.stopPropagation();
  if (e.key === 'Escape'){ capturing.classList.remove('capturing'); syncSettingsUI(); capturing = null; return; }
  if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return;
  const parts = [];
  if (e.ctrlKey || e.metaKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  if (!parts.length) return;
  if (e.key === 'Tab') return;
  const k = e.key.length === 1 ? e.key.toUpperCase() : e.key;
  const combo = parts.join('+') + '+' + k;
  const key = capturing.dataset.hotkey;
  capturing.classList.remove('capturing');
  if (BLOCKED_COMBOS.has(combo)){
    toast('系统组合不可用，未保存');
    syncSettingsUI();
  } else {
    const conflict = Object.entries(settings.hotkeys).find(([kk, vv]) => kk !== key && vv === combo);
    if (conflict){
      toast('与「' + HK_NAMES[conflict[0]] + '」冲突，未保存');
      syncSettingsUI();
    } else if (key === 'global') {
      /* 全局键改完即时注册；失败回退旧组合并明确提示 */
      const prev = settings.hotkeys.global;
      settings.hotkeys.global = combo;
      applyGlobalHotkey(true, prev).then(ok => {
        if (ok){ saveSettings(); toast('全局快捷键已改为 ' + combo); }
        else { settings.hotkeys.global = prev; }
        syncSettingsUI();
      });
    } else {
      settings.hotkeys[key] = combo;
      saveSettings();
      syncSettingsUI();
    }
  }
  capturing = null;
}, true);

/* ---------- 快捷键真实生效（页内部分）：快速添加 / 完成当前 / 搜索提示 ----------
   全局唤出捕获走官方 global-shortcut 插件（见 applyGlobalHotkey），
   不在页内拦截。 ---------- */
function comboMatches(e, combo){
  if (!combo) return false;
  const parts = combo.split('+');
  const key = parts.pop();
  const wantCtrl = parts.includes('Ctrl'), wantAlt = parts.includes('Alt'), wantShift = parts.includes('Shift');
  if (wantCtrl !== (e.ctrlKey || e.metaKey)) return false;
  if (wantAlt !== e.altKey) return false;
  if (wantShift !== e.shiftKey) return false;
  if (key === 'Space') return e.key === ' ' || e.code === 'Space';
  if (key === 'Enter') return e.key === 'Enter';
  const k = e.key.length === 1 ? e.key.toUpperCase() : e.key;
  return k === key;
}
function completeCurrent(){
  const t = (detailId && tasks.find(x => x.id === detailId && !x.done))
    || (currentView.type === 'smart' ? smartTasks()[0] : tasks.find(x => scopeIncludes(x)));
  if (!t){ toast('没有可完成的任务'); return; }
  const title = t.title;
  setState(t, 'done');
  toast('已完成「' + title.slice(0, 12) + '」');
}
document.addEventListener('keydown', e => {
  if (capturing) return;
  if (e.target && e.target.tagName === 'TEXTAREA') return; /* 备注编辑里 Ctrl+Enter 是保存备注 */
  const hk = settings.hotkeys || {};
  if (comboMatches(e, hk.add)){
    e.preventDefault();
    setOpen(true);
    requestAnimationFrame(() => document.getElementById('addInput').focus({ preventScroll:true }));
  } else if (comboMatches(e, hk.complete)){
    if (e.target && e.target.tagName === 'INPUT') return; /* 添加框里 Ctrl+Enter 不抢 */
    e.preventDefault();
    completeCurrent();
  } else if (comboMatches(e, hk.search)){
    e.preventDefault();
    setOpen(true);
    setComposerSubParent(null); setComposerOpen(true, { context: false }); /* 搜索 = 添加栏候选浮层：输入即出候选 */
  }
});


/* ============================================================
   MCP 外部变更自动刷新（2026-12-13）：Agent 经 MCP 写库时事务内
   bump settings.mcp_rev，面板每 2 秒轮询一次，变化就重载数据重渲染，
   不用重启。本机有未落盘编辑或正在输入（添加栏/备注）时先等，
   下一轮再重载，不覆盖刚敲的字。loadAll 会重播种增量保存快照，
   之后本机保存的 diff 以库里最新状态为基准，不会删掉 Agent 加的任务。
   ============================================================ */
let _mcpRevApplied = null;
let _mcpWatchBusy = false;
let _mcpDeferSince = 0; /* 首次因编辑被推迟的时刻：超 30s 不再等，防永远不刷新 */
function startMcpWatch(){
  if (!window.Nexy || !window.Nexy.IS_TAURI) return;
  if (!window.NexyStore || !window.NexyStore.getMcpRev) return;
  const tick = async () => {
    if (_mcpWatchBusy || document.hidden) return; /* 窗口隐藏不做无效轮询 */

    _mcpWatchBusy = true;
    try {
      const rev = await window.NexyStore.getMcpRev();
      if (rev == null) return;
      if (_mcpRevApplied === null){ _mcpRevApplied = rev; return; } /* 首轮只记基准 */
      if (rev === _mcpRevApplied){ _mcpDeferSince = 0; return; }
      if (window.NexyStore.isSavePending && window.NexyStore.isSavePending()) return;
      /* 只有真有未提交草稿/在编辑备注标题才等：添加栏发完仍保持焦点但输入框已空，
         不能再拿「焦点在 INPUT」当挡箭牌（否则 MCP 写入永远不刷新）。 */
      const ae = document.activeElement;
      const hasDraft = ae && (ae.tagName === 'TEXTAREA' || ae.isContentEditable
        || (ae.tagName === 'INPUT' && ae.value && ae.value.trim()));
      const editingDetail = typeof detailNoteEditing !== 'undefined'
        && (detailNoteEditing || detailTitleEditing);
      if (hasDraft || editingDetail){
        if (!_mcpDeferSince) _mcpDeferSince = Date.now();
        if (Date.now() - _mcpDeferSince < 30000) return;
      }
      _mcpDeferSince = 0;
      const data = await window.NexyStore.loadAll();
      if (!data || !data.groups.length) return;
      /* 库里消失的行（外部删除）记墓碑，防其它设备合并时复活 */
      const newT = new Set(data.tasks.map(t => t.id));
      const newG = new Set(data.groups.map(g => g.id));
      const goneT = tasks.filter(t => !newT.has(t.id)).map(t => t.id);
      const goneG = groups.filter(g => !newG.has(g.id)).map(g => g.id);
      if (goneT.length || goneG.length) recordDeletedIds(goneG, goneT);
      /* 在场清墓碑：Agent 写回/复活的记录不再背墓碑，防合并时被自己删掉 */
      clearPresentTombstones(data.groups, data.tasks);
      recordHistory('Agent 更新待办', { log: false, actor: 'agent' });
      groups = data.groups;
      tasks = data.tasks;
      if (!groups.some(g => g.id === activeGid)) activeGid = groups[0].id;
      if (currentView.type === 'group' && !groups.some(g => g.id === currentView.gid))
        currentView = { type: 'smart' };
      recentViewed = recentViewed.filter(id => tasks.some(t => t.id === id));
      settings.recentViewed = recentViewed;
      syncUid();
      _mcpRevApplied = rev;
      settings.dataUpdatedAt = Date.now();
      scheduleDataSafety();
      if (typeof scheduleReminders === 'function') scheduleReminders();
      render();
      if (detailId){
        if (detailTask()) renderDetail(); else closeDetail();
      }
      loadActivityLog();
      toast('Agent 已更新待办', '撤销', undoHistory);
    } catch (e) { console.warn('mcp watch failed', e); }
    finally { _mcpWatchBusy = false; }
  };
  tick();
  setInterval(tick, 2000);
}

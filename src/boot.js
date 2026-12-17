/* ============================================================
   启动：先载入数据，再处理调试参数并渲染
   ============================================================ */
(async function boot(){
  /* 0. 设置与数据并行加载（store.open 备忘防重复 load/迁移）；
     设置先生效再渲染（SQLite 为主，localStorage 兜底） */
  const isDesktop = !!(window.Nexy && window.Nexy.IS_TAURI);
  let loadError = null;
  const dataPromise = (async () => {
    try { return window.NexyStore ? await window.NexyStore.loadAll() : null; }
    catch (e) { loadError = e; console.warn('load failed', e); return null; }
  })();
  await loadStoredSettings();
  applySettings();
  /* 默认视图与最近查看从设置恢复 */
  currentView = { type: ['smart', 'all', 'today', 'overdue'].includes(settings.view) ? settings.view : 'smart' };
  recentViewed = Array.isArray(settings.recentViewed) ? settings.recentViewed.slice(0, 5) : [];
  if (window.Nexy && window.Nexy.IS_TAURI) applyPanelWidth(settings.panelW);

  /* 1. 数据：加载失败 ≠ 空库。
     - 失败（桌面 loadAll 抛错）：不 persist、不备份、不同步，toast 报错；
       内存只留默认组空列表，普通保存已被 store 拦截，导入备份可恢复。
     - 桌面空库：只建默认组增量落盘（孤儿任务归入默认组），不播种子。
     - 网页预览无数据：种子数据落盘（localStorage），刷新不丢。 */
  const data = await dataPromise;
  if (loadError){
    groups = [{ id: 'g0', name: '收件箱' }];
    tasks = [];
    activeGid = 'g0';
  } else if (data && (data.groups.length || data.tasks.length)){
    groups = data.groups;
    tasks = data.tasks;
    if (!groups.length){
      groups = [{ id: 'g0', name: '收件箱' }];
      for (const t of tasks) t.gid = 'g0';
      persist(); /* 增量：只写默认组 + 孤儿任务 gid 变更 */
    }
    if (!groups.some(g => g.id === activeGid)) activeGid = groups[0].id;
  } else if (isDesktop){
    /* 桌面空库（data 为空结构）：只建默认组，增量落盘，不播种子任务 */
    groups = [{ id: 'g0', name: '收件箱' }];
    tasks = [];
    activeGid = 'g0';
    persist();
  } else {
    /* 网页预览首次打开：app-state 种子已在内存，落盘一次避免退出即丢 */
    persist();
  }
  syncUid();
  if (!loadError){
    seedPreviewSubtasks(); /* 仅网页预览补示例子任务，桌面无-op */
    /* 超期已归档清理（按保留天数，以完成时间为准） */
    pruneArchived();
    /* 0.5.6 防抖备份：保证本机至少有一份快照。启动同步不在这里等——
       同步文件夹在网盘目录时读文件延迟会直接推迟首帧，改到首次渲染
       后异步对一次（远程更新则拉取并二次渲染，覆盖前留备份）。 */
    scheduleDataSafety();
  }

  /* 2. 调试 / 主题参数 */
  const QP = new URLSearchParams(location.search);
  const STILL = QP.get('still') === '1';
  if (QP.get('demo') === '1') document.documentElement.style.setProperty('--dock-right', '12px');
  /* 主题：设置已在步骤 0 按 SQLite/localStorage 生效；
     这里只处理 URL 参数覆盖（URL 参数优先，不落盘） */
  if (QP.get('theme') === 'night' || QP.get('theme') === 'day') document.documentElement.dataset.theme = QP.get('theme');
  if (QP.get('grid') === '1') document.body.classList.add('show-grid');
  if (QP.has('gid')){ activeGid = QP.get('gid'); currentView = { type:'group', gid: QP.get('gid') }; }
  let qpTask = null;
  if (QP.has('task')){
    qpTask = tasks.filter(x => !x.done)[+QP.get('task')] || null;
  }
  if (QP.get('fill') === '1'){
    const ai = document.getElementById('addInput');
    ai.value = '写一下拖放分组的交互说明';
    composer.classList.add('active');
    composer.classList.add('open');
  }

  /* 3. 首次渲染 */
  render();
  syncComposer();
  /* 0.5.7：注册全局快捷键（失败 toast 明说）+ 启动查一次提醒（补弹规则见引擎） */
  applyGlobalHotkey(false);
  checkReminders();
  if (loadError)
    toast('数据加载失败，已暂停保存与同步；请重启，或在设置里导入备份恢复');
  /* MCP 外部变更轮询：Agent 写库后面板自动重载（settings-data.js） */
  if (typeof startMcpWatch === 'function') startMcpWatch();
  /* 局域网配对：轮询配对事件与对方推送（settings-data.js） */
  if (typeof startLanWatch === 'function') startLanWatch();
  /* 同步轮询 45s（busy 5s/defer 10s 重试，settings-data.js）；
     加载失败时 syncNow 内部暂停，轮询只空转等恢复 */
  if (typeof startSyncWatch === 'function') startSyncWatch();
  /* 首帧已出，再异步与同步通道对一次（文件夹/WebDAV/Git/局域网）；失败不阻塞、不报错。
     加载失败不做启动同步，避免空数据参与合并。 */
  if (!loadError && typeof syncConfigured === 'function' && syncConfigured())
    syncNow(true, true).catch(() => {});

  /* 4. 通知 Rust 侧完成托盘/置顶/贴边（因为 setup 在本机不触发） */
  if (window.Nexy && window.Nexy.IS_TAURI){
    window.Nexy.invoke('init_dock').catch(err => {
      /* 不静默：失败要能看到 */
      window.__err.push('init_dock failed: ' + (err && err.message ? err.message : err));
      document.title = 'ERR: init_dock ' + String(err && err.message ? err.message : err).slice(0, 60);
    });
  } else {
    /* 网页预览模式：无 Tauri 桥是正常降级，不是错误。
       数据走 localStorage，桌面能力（全局键/通知/同步写文件）toast 降级。 */
    console.log('[Nexy] web preview mode');
  }

  /* 5. 展开状态 */
  if (QP.get('open') === '1'){
    if (STILL){ dock.classList.add('open'); openState = true; }
    else setOpen(true);
  } else if (window.Nexy && window.Nexy.IS_TAURI){
    /* 真机启动为收起态，窗口由 Rust 摆到屏幕右边缘 */
  } else {
    /* 网页预览默认展开，方便直接验证前端；?open=0 可看收起态 */
    if (QP.get('open') !== '0') setOpen(true);
  }

  /* QP 指定任务：先展开面板，再打开同级详情 */
  if (qpTask){ setOpen(true); currentView = { type:'group', gid: qpTask.gid }; render(); openDetail(qpTask); }
})();


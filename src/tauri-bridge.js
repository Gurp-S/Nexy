/* ============================================================
   Tauri 桥接层
    - 检测是否在 Tauri 环境
     - 统一封装 invoke / 对话框 / 剪贴板
     - SQLite 持久化
   ============================================================ */
(function () {
  const T = window.__TAURI__;
  const IS_TAURI = !!(T && T.core && T.core.invoke);

  const invoke = (cmd, args) =>
    IS_TAURI ? T.core.invoke(cmd, args) : Promise.reject(new Error('not in tauri'));

  /* ---------- 窗口控制 ---------- */
  /* 几何状态机：前端只发状态（collapsed 20 / expanded 260 / detail 500），
     宽度由 Rust 状态表定；height 仅用户拖高时传，Rust 钳制。 */
  /* 几何命令合并：拖高时 rAF 逐帧发 IPC，旧命令未回时只保留最新目标，
     不排队逐个执行（排队 = 松手后窗口还追赶 = 延迟/闪烁）。所有等待者
     在最终几何落定后一起 resolve，展开/详情的 await 时序不变。 */
  let _geoBusy = false, _geoQueued = null;
  function setWindowState(state, height){
    return new Promise((resolve, reject) => {
      const job = { state, height: height == null ? null : Math.round(height), waiters: [[resolve, reject]] };
      if (_geoBusy){ if (_geoQueued) job.waiters.push(..._geoQueued.waiters); _geoQueued = job; return; }
      _geoBusy = true;
      (async () => {
        let cur = job;
        while (cur){
          try { await invoke('set_window_state', { state: cur.state, height: cur.height }); cur.waiters.forEach(w => w[0]()); }
          catch (e) { cur.waiters.forEach(w => w[1](e)); }
          cur = _geoQueued; _geoQueued = null;
        }
        _geoBusy = false;
      })();
    });
  }
  const win = {
    setState: setWindowState,
    expand: () => setWindowState('expanded', null),
    collapse: () => setWindowState('collapsed', null),
    /* 规范6：玻璃遮蔽层复用面板同一动画 token（--d-5/--d-collapse，
       anim-reduced 自动减半），不新增一套时长。 */
    glassSlide: open => {
      const cs = getComputedStyle(document.body);
      const ms = parseFloat(cs.getPropertyValue(open ? '--d-5' : '--d-collapse')) || (open ? 450 : 250);
      const opMs = parseFloat(cs.getPropertyValue(open ? '--d-2' : '--d-collapse')) || (open ? 200 : 250);
      return invoke('glass_slide', { open: !!open, ms: Math.round(ms), opMs: Math.round(opMs) }).catch(() => {});
    },
  };

  /* ---------- 文件系统 ---------- */
  const file = {
    /** 只 stat 一次，返回 { exists, size, missing } */
    async stat(path) {
      if (!IS_TAURI) return { exists: true, size: 0, missing: false };
      try { return await invoke('stat_file', { path }); }
      catch { return { exists: false, size: 0, missing: true }; }
    },
    async reveal(path) {
      if (!IS_TAURI) return false;
      try { await invoke('reveal_in_folder', { path }); return true; }
      catch { return false; }
    },
    async openParent(path) {
      if (!IS_TAURI) return false;
      try { await invoke('open_parent_folder', { path }); return true; }
      catch { return false; }
    },
    /** 打开系统文件选择器，返回绝对路径数组 */
    async pick() {
      if (!IS_TAURI) return [];
      try {
        const sel = await T.dialog.open({ multiple: true, directory: false });
        if (!sel) return [];
        return Array.isArray(sel) ? sel : [sel];
      } catch { return []; }
    },
    /** 0.5.6 数据安全：文本文件读写（导出/同步）、自动备份。
        非 Tauri 环境一律抛错，调用方回退浏览器下载或提示。 */
    async writeText(path, contents) {
      if (!IS_TAURI) throw new Error('not in tauri');
      await invoke('write_text_file', { path, contents });
      return true;
    },
    async readText(path) {
      if (!IS_TAURI) throw new Error('not in tauri');
      return invoke('read_text_file', { path }); /* 不存在返回 null */
    },
    async writeBackup(name, contents, keep) {
      if (!IS_TAURI) throw new Error('not in tauri');
      return invoke('write_backup', { name, contents, keep: keep || 7 });
    },
    async listBackups() {
      if (!IS_TAURI) return [];
      try { return await invoke('list_backups', {}); } catch { return []; }
    },
    async readBackup(name) {
      if (!IS_TAURI) throw new Error('not in tauri');
      return invoke('read_backup', { name });
    },
    /** 保存对话框选路径（导出用），取消返回 null */
    async pickSave(defaultPath, filterName, ext) {
      if (!IS_TAURI || !T.dialog || typeof T.dialog.save !== 'function') return null;
      return T.dialog.save({
        defaultPath,
        filters: [{ name: filterName, extensions: [ext] }],
      });
    },
    /** 打开对话框选单个文件（导入 JSON 用），取消返回 null */
    async pickOne(filterName, ext) {
      if (!IS_TAURI || !T.dialog || typeof T.dialog.open !== 'function') return null;
      const sel = await T.dialog.open({
        multiple: false, directory: false,
        filters: [{ name: filterName, extensions: [ext] }],
      });
      if (!sel) return null;
      return Array.isArray(sel) ? sel[0] : sel;
    },
    /** 选文件夹（同步文件夹入口），取消返回 null */
    async pickDir() {
      if (!IS_TAURI || !T.dialog || typeof T.dialog.open !== 'function') return null;
      const sel = await T.dialog.open({ multiple: false, directory: true });
      if (!sel) return null;
      return Array.isArray(sel) ? sel[0] : sel;
    },
    async copy(path) {
      try {
        await navigator.clipboard.writeText(path);
        return true;
      } catch { return false; }
    },
    /** 材质（A 原生亚克力）：返回实际生效 'acrylic' | 'baked' | 'solid' */
    async setMaterial(mode, dark, shot) {
      try { return await invoke('set_material', { mode, dark: !!dark, shot: !!shot }); }
      catch { return mode === 'solid' ? 'solid' : 'baked'; }
    },
  };

  /* ---------- 全局快捷键（0.5.7，官方 tauri-plugin-global-shortcut） ----------
     存储格式 Ctrl+Alt+N，插件加速器格式 CommandOrControl+Alt+N。
     注册失败（被占用）抛错，调用方在设置页“全局唤出”一行显示状态，不冒充成功。 */
  const toAccelerator = combo => String(combo || '')
    .split('+').map(p => p === 'Ctrl' ? 'CommandOrControl' : p).join('+');
  const hotkey = {
    available: () => !!(IS_TAURI && T.globalShortcut && typeof T.globalShortcut.register === 'function'),
    async register(combo, handler) {
      if (!hotkey.available()) throw new Error('global shortcut unavailable');
      await T.globalShortcut.register(toAccelerator(combo), handler);
      return true;
    },
    async unregister(combo) {
      if (!hotkey.available() || !combo) return;
      try { await T.globalShortcut.unregister(toAccelerator(combo)); } catch (_) {}
    },
  };

  /* ---------- 系统通知（0.5.7，官方 tauri-plugin-notification） ----------
     返回 true=系统通知已发；false=不可用/无权限，调用方走 toast 兜底。 */
  const notify = {
    available: () => !!(IS_TAURI && T.notification && typeof T.notification.sendNotification === 'function'),
    async send(title, body) {
      if (!notify.available()) return false;
      try {
        let granted = await T.notification.isPermissionGranted();
        if (!granted) {
          const perm = await T.notification.requestPermission();
          granted = perm === 'granted';
        }
        if (!granted) return false;
        T.notification.sendNotification({ title, body });
        return true;
      } catch (_) { return false; }
    },
  };

  const listen = (name, handler) =>
    (IS_TAURI && T.event && typeof T.event.listen === 'function')
      ? T.event.listen(name, handler) : Promise.reject(new Error('no event'));
  window.Nexy = { IS_TAURI, invoke, win, file, hotkey, notify, listen, setMaterial: file.setMaterial };
})();

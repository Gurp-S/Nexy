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
  const win = {
    expand: () => invoke('set_collapsed', { state: { collapsed: false } }),
    collapse: () => invoke('set_collapsed', { state: { collapsed: true } }),
    slideCollapse: () => invoke('collapse_slide', {}), /* 收起滑出动画：窗口 250ms 滑到收起位，与面板收起曲线同步 */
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
    async copy(path) {
      try {
        await navigator.clipboard.writeText(path);
        return true;
      } catch { return false; }
    },
  };

  window.LiteNote = { IS_TAURI, invoke, win, file };
})();

/* ============================================================
   0.5.7 全局快捷键捕获 + 提醒引擎
   全局键默认 Ctrl+Alt+N：不占 Alt+Space（系统窗口菜单）、
   不占 Ctrl+K/Ctrl+F（页内已用），N=Nexy 好记。
   提醒按最近 remindAt 设单次定时器 + 启动查一次（不再 30 秒轮询
   全扫）；只弹一次，过期 24 小时
   内补弹、超过静默（判断纯逻辑在 capture-parse.js）。
   网页预览：全局键/系统通知不可用，降级为 toast，不报错。
   ============================================================ */
let _registeredGlobalCombo = '';
async function applyGlobalHotkey(notifyUser, prevCombo){
  const combo = settings.hotkeys && settings.hotkeys.global;
  const hk = window.LiteNote && window.LiteNote.hotkey;
  if (!window.LiteNote || !window.LiteNote.IS_TAURI || !hk || !hk.available()){
    if (notifyUser) toast('全局快捷键需在桌面版生效，网页预览不可用');
    return false;
  }
  if (_registeredGlobalCombo && _registeredGlobalCombo !== combo){
    await hk.unregister(_registeredGlobalCombo);
    _registeredGlobalCombo = '';
  }
  if (!settings.globalHotkeyOn){
    if (_registeredGlobalCombo) await hk.unregister(_registeredGlobalCombo);
    _registeredGlobalCombo = '';
    if (notifyUser) toast('全局快捷键已关闭');
    return true;
  }
  if (!combo) return false;
  if (_registeredGlobalCombo === combo) return true;
  try {
    await hk.register(combo, e => {
      if (e && e.state && e.state !== 'Pressed') return;
      wakeForCapture();
    });
    _registeredGlobalCombo = combo;
    return true;
  } catch (err) {
    console.warn('global shortcut register failed', err);
    toast('全局快捷键 ' + combo + ' 注册失败，可能被其他软件占用');
    /* 改键失败时尝试恢复旧组合 */
    if (prevCombo && prevCombo !== combo){
      try {
        await hk.register(prevCombo, e => {
          if (e && e.state && e.state !== 'Pressed') return;
          wakeForCapture();
        });
        _registeredGlobalCombo = prevCombo;
      } catch (_) {}
    }
    return false;
  }
}
async function wakeForCapture(){
  if (typeof boardOpen !== 'undefined' && boardOpen) await closeBoard();
  /* 收起/隐藏状态也能唤起：先让 Rust 显示窗口，再同步前端状态 */
  if (window.LiteNote && window.LiteNote.IS_TAURI){
    try { await window.LiteNote.invoke('show_panel'); } catch (_) {}
  }
  closeSettings();
  await setOpen(true);
  setComposerOpen(true);
}

let _remindBusy = false;
let _remindTimer = 0;
/* 按最近一个未弹提醒设单次定时器：idle 不再每 30 秒唤醒全扫。
   任务/设置变更后由 persist 与 checkReminders 末尾重排；
   系统休眠/时钟变化靠 focus/visibility 回来时补查（24h 补弹兜底）。 */
function scheduleReminders(){
  clearTimeout(_remindTimer);
  if (!settings.remind) return;
  const now = Date.now();
  let next = Infinity;
  for (const t of tasks){
    if (t.done || !t.remindAt || t.remindedAt) continue;
    if (typeof isDeferred === 'function' && isDeferred(t)) continue; /* 暂缓中不打扰 */
    if (t.remindAt <= now){ next = now; break; } /* 已到期未弹：尽快查 */
    if (t.remindAt < next) next = t.remindAt;
  }
  if (next === Infinity) return;
  const delay = Math.min(Math.max(0, next - now), 2147483647);
  _remindTimer = setTimeout(checkReminders, delay);
}
async function checkReminders(){
  if (_remindBusy) return;
  if (!settings.remind || !window.NexyCapture){ scheduleReminders(); return; }
  _remindBusy = true;
  try {
    const now = Date.now();
    let changed = false;
    for (const t of tasks){
      if (typeof isDeferred === 'function' && isDeferred(t)) continue;
      const decision = window.NexyCapture.reminderDecision(t, now);
      if (decision === 'expire'){
        t.remindedAt = now; /* 静默过期，只标记不再弹 */
        changed = true;
      } else if (decision === 'fire'){
        t.remindedAt = now; /* 先标记，只弹一次 */
        changed = true;
        const title = 'Nexy 提醒';
        const body = t.title + (t.due ? '（截止 ' + fmtDue(t.due) + '）' : '');
        let sent = false;
        if (settings.winNotify && window.LiteNote && window.LiteNote.notify){
          sent = await window.LiteNote.notify.send(title, body);
        }
        if (!sent){
          /* 通知不可用/关闭：只弹独立 toast。详情开着时用户正在编辑，
             不滚动列表、不给行加 flash 动画——旧版 scrollIntoView+flash
             与 toast 同帧发生，整表文字像闪一下。详情关着才定位高亮。 */
          toast('提醒：' + t.title);
          const row = !detailId && listEl.querySelector(`.task[data-id="${t.id}"]`);
          if (row){
            row.scrollIntoView({ block:'nearest', behavior:'smooth' });
            row.classList.add('flash');
            setTimeout(() => row.classList.remove('flash'), 1200);
          }
        }
      }
    }
    if (changed) persist();
  } finally { _remindBusy = false; scheduleReminders(); }
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) checkReminders(); /* 休眠唤醒/切回前台补查 */
});
window.addEventListener('focus', checkReminders);


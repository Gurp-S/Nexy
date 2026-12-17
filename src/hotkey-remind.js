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
let globalHotkeyFail = ''; /* 最近一次注册失败的组合；空串=正常。失败不在启动时弹 toast，只在设置页显示 */
async function applyGlobalHotkey(notifyUser, prevCombo){
  const combo = settings.hotkeys && settings.hotkeys.global;
  const hk = window.Nexy && window.Nexy.hotkey;
  if (!window.Nexy || !window.Nexy.IS_TAURI || !hk || !hk.available()){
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
    globalHotkeyFail = '';
    if (typeof syncSettingsUI === 'function') syncSettingsUI();
    if (notifyUser) toast('全局快捷键已关闭');
    return true;
  }
  if (!combo) return false;
  if (_registeredGlobalCombo === combo){ globalHotkeyFail = ''; return true; }
  try {
    await hk.register(combo, e => {
      if (e && e.state && e.state !== 'Pressed') return;
      wakeForCapture();
    });
    _registeredGlobalCombo = combo;
    globalHotkeyFail = '';
    if (typeof syncSettingsUI === 'function') syncSettingsUI();
    return true;
  } catch (err) {
    console.warn('global shortcut register failed', err);
    /* 不弹 toast（启动时用户并未操作）：状态记录给设置页“全局唤出”一行显示 */
    globalHotkeyFail = combo;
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
    if (typeof syncSettingsUI === 'function') syncSettingsUI();
    return false;
  }
}
async function wakeForCapture(){
  if (typeof boardOpen !== 'undefined' && boardOpen) await closeBoard();
  /* 收起/隐藏状态也能唤起：先让 Rust 显示窗口，再同步前端状态 */
  if (window.Nexy && window.Nexy.IS_TAURI){
    try { await window.Nexy.invoke('show_panel'); } catch (_) {}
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
  const today = localISO(new Date(now));
  let next = Infinity;
  for (const t of tasks){
    if (t.done || !t.remindAt || t.remindedAt) continue;
    /* 有效触发含暂缓：暂缓中排到暂缓结束日 9:00，不再整条跳过等下次 persist */
    let at = (window.NexyCapture && window.NexyCapture.effectiveRemindAt)
      ? window.NexyCapture.effectiveRemindAt(t) : Number(t.remindAt) || 0;
    if (!at) continue;
    /* 开始日未到仍不打扰：排到开始日 9:00 再查（checkReminders 同口径跳过） */
    if (t.startAt && t.startAt > today){
      const p = t.startAt.split('-').map(Number);
      at = Math.max(at, new Date(p[0], p[1] - 1, p[2], 9, 0).getTime());
    }
    if (at <= now){ next = now; break; } /* 已到期未弹：尽快查 */
    if (at < next) next = at;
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
    const today = localISO(new Date(now));
    let changed = false;
    const fired = [];
    for (const t of tasks){
      /* 开始日未到不弹；暂缓不靠跳过——reminderDecision 的有效触发
         已推到暂缓结束日 9:00，宽限也从暂缓结束起算 */
      if (t.startAt && t.startAt > today) continue;
      const decision = window.NexyCapture.reminderDecision(t, now);
      if (decision === 'expire'){
        t.remindedAt = now; /* 静默过期，只标记不再弹 */
        changed = true;
      } else if (decision === 'fire'){
        t.remindedAt = now; /* 先标记，只弹一次 */
        changed = true;
        fired.push(t);
      }
    }
    if (fired.length){
      const title = 'Nexy 提醒';
      const body = fired.length === 1
        ? fired[0].title + (fired[0].due ? '（截止 ' + fmtDue(fired[0].due) + '）' : '')
        : ('有 ' + fired.length + ' 条提醒：' + fired.slice(0, 3).map(x => x.title).join('、')
           + (fired.length > 3 ? ' 等' : ''));
      let sent = false;
      if (settings.winNotify && window.Nexy && window.Nexy.notify){
        sent = await window.Nexy.notify.send(title, body);
      }
      /* 面板内合并成一条提示（一次错过多条也不刷屏），带“稍后10分钟”：
         把本批任务推到 10 分钟后重新提醒；到点后再走同一套判断 */
      const SNOOZE_MS = 10 * 60 * 1000;
      toast(fired.length === 1 ? ('提醒：' + body) : body, {
        label: '稍后10分钟',
        fn: () => {
          const at = Date.now() + SNOOZE_MS;
          for (const t of fired){ if (!t.done){ t.remindAt = at; t.remindedAt = 0; } }
          persist();
          toast('已推迟 10 分钟');
        },
      });
      if (!sent){
        /* 通知不可用/关闭：定位第一条。详情开着时用户正在编辑，
           不滚动列表、不给行加 flash 动画——旧版 scrollIntoView+flash
           与 toast 同帧发生，整表文字像闪一下。详情关着才定位高亮。 */
        const t0 = fired[0];
        const row = !detailId && listEl.querySelector(`.task[data-id="${t0.id}"]`);
        if (row){
          row.scrollIntoView({ block:'nearest', behavior:'smooth' });
          row.classList.add('flash');
          setTimeout(() => row.classList.remove('flash'), 1200);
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


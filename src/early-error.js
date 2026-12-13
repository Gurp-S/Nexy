/* 早期错误捕获：任何脚本错误都尝试写入本地日志，便于在真机排查白屏 */
window.__err = [];
/* 网页预览模式（前端先网页端验证流程）：无 Tauri 时给 html 打标记，
   CSS 把 dock 约束成桌面窗口尺寸 260×400（详情开 500=浮卡232+间隙8+260），不撑满浏览器。 */
if (!window.__TAURI__) document.documentElement.classList.add('web-preview');
window.addEventListener('error', e => {
  const m = (e.message || '') + ' @' + (e.filename || '') + ':' + (e.lineno || 0);
  window.__err.push(m);
  try { document.title = 'ERR: ' + m.slice(0, 80); } catch (_) {}
}, true);
window.addEventListener('unhandledrejection', e => {
  const m = 'promise: ' + (e.reason && e.reason.message ? e.reason.message : String(e.reason));
  window.__err.push(m);
  try { document.title = 'ERR: ' + m.slice(0, 80); } catch (_) {}
});

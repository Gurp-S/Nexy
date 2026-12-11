use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, PhysicalPosition, WebviewWindow,
};

/// 诊断日志：立即 flush 写入 exe 同目录，不受 stdout 缓冲影响
fn log_line(msg: &str) {
    use std::io::Write;
    let path = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.join("dock.log")))
        .unwrap_or_else(|| std::path::PathBuf::from("dock.log"));
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true).append(true)
        .open(&path)
    {
        let _ = writeln!(f, "{}", msg);
        let _ = f.flush();
    }
}

/* ============================================================
   窗口几何常量 —— 与前端 DOM 尺寸一一对应
   ============================================================ */
const RAIL_W: u32 = 20;                      // 收起态宽度 = 不可见命中区 20px（可见条另为窗口内 4px 实心条）
const PANEL_W: u32 = 260;                    // 展开态宽度（0.4.0：260）
const PANEL_H: u32 = 400;                    // 展开态高度（与前端面板总高一致：40+列表+36）

/* ============================================================
   文件系统命令
   ============================================================ */

#[derive(Serialize)]
pub struct StatResult {
    exists: bool,
    size: u64,
    missing: bool,
}

/// 检测单个文件是否存在。前端只在用户点击附件时调用一次，
/// 结果缓存在 files.checked_at，不做定时扫描。
#[tauri::command]
fn stat_file(path: String) -> StatResult {
    match fs::metadata(&path) {
        Ok(m) => StatResult {
            exists: m.is_file(),
            size: m.len(),
            missing: !m.is_file(),
        },
        Err(_) => StatResult {
            exists: false,
            size: 0,
            missing: true,
        },
    }
}

/// 在资源管理器中定位并选中该文件
#[tauri::command]
fn reveal_in_folder(path: String) -> Result<(), String> {
    let p = Path::new(&path);

    if !p.exists() {
        return Err("文件已丢失".into());
    }

    #[cfg(target_os = "windows")]
    {
        // /select 需要一个已存在的路径作为参数
        std::process::Command::new("explorer")
            .arg(format!("/select,\"{}\"", path))
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    #[cfg(not(target_os = "windows"))]
    {
        return Err("仅支持 Windows".into());
    }

    Ok(())
}

/// 打开文件所在目录（文件丢失时退回打开父目录）
#[tauri::command]
fn open_parent_folder(path: String) -> Result<(), String> {
    let p = Path::new(&path);
    // 文件存在取其父目录；文件已丢失也取路径本身的父目录（退回打开父目录）。
    // 先判 parent 是否存在，不存在再报错，避免对不存在的路径调 explorer。
    let parent = p.parent().ok_or("无法定位所在目录")?;

    if !parent.exists() {
        return Err("所在目录不存在".into());
    }

    #[cfg(not(target_os = "windows"))]
    {
        return Err("仅支持 Windows".into());
    }

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(parent.as_os_str())
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    Ok(())
}

/* ============================================================
   贴边与展开/收起 —— 定尺寸 + 位移模型
   窗口始终 PANEL_W x PANEL_H，收起时整体右移出屏，只露 RAIL_W
   ============================================================ */

/// 取窗口所在显示器的物理边界 (x, y, w, h)
fn monitor_rect(window: &WebviewWindow) -> (i32, i32, i32, i32) {
    let m = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    match m {
        Some(m) => {
            let p = m.position();
            let s = m.size();
            (p.x, p.y, s.width as i32, s.height as i32)
        }
        None => (0, 0, 1920, 1080),
    }
}

/// 计算贴边位置。collapsed=true 时窗口右移出屏，只留 RAIL_W 可见。
fn dock_position(window: &WebviewWindow, collapsed: bool) -> PhysicalPosition<i32> {
    let scale = window.scale_factor().unwrap_or(1.0);
    let (mx, my, mw, mh) = monitor_rect(window);

    let pw = (PANEL_W as f64 * scale).round() as i32;
    let ph = (PANEL_H as f64 * scale).round() as i32;
    let rail = (RAIL_W as f64 * scale).round() as i32;

    // 右边缘对齐；收起时再向右推 (pw - rail)
    let x = if collapsed {
        mx + mw - rail
    } else {
        mx + mw - pw
    };
    // 首次定位垂直居中；之后保留用户拖过的纵向位置（标题栏拖动）
    let y = if POSITIONED.load(Ordering::SeqCst) {
        window.outer_position().map(|p| p.y).unwrap_or(my + (mh - ph) / 2)
    } else {
        my + (mh - ph) / 2
    };

    log_line(&format!(
        "[geom] scale={} monitor=({},{}) {}x{} panel={}x{} collapsed={} -> ({},{})",
        scale, mx, my, mw, mh, pw, ph, collapsed, x, y
    ));
    PhysicalPosition::new(x, y)
}

/// 用 Win32 SetWindowPos 直接移动窗口。
/// Tauri 的 set_position 走异步消息队列，在窗口刚创建时会被丢弃
/// （实测日志显示已定位，实际仍在 114,114）。
fn move_to(window: &WebviewWindow, x: i32, y: i32) {
    #[cfg(target_os = "windows")]
    unsafe {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            SetWindowPos, SWP_NOACTIVATE, SWP_NOZORDER, SWP_NOSIZE,
        };
        match window.hwnd() {
            Ok(hwnd) => {
                let h = hwnd.0 as *mut core::ffi::c_void;
                let ok = SetWindowPos(
                    h, std::ptr::null_mut(), x, y, 0, 0,
                    SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOSIZE,
                );
                log_line(&format!(
                    "[move] hwnd={:?} -> ({},{}) ok={} err={}",
                    hwnd.0, x, y, ok, std::io::Error::last_os_error()
                ));
            }
            Err(e) => log_line(&format!("[move] hwnd err: {}", e)),
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = window.set_position(tauri::Position::Physical(
            PhysicalPosition::new(x, y),
        ));
    }
}

fn apply_collapsed(window: &WebviewWindow) {
    /* 只移位置，不设尺寸：设尺寸会触发 Resized 事件，
       与前端 setOpen 形成"设尺寸→事件→再设尺寸"的振荡循环（实测死循环）。 */
    let pos = dock_position(window, true);
    move_to(window, pos.x, pos.y);
    POSITIONED.store(true, Ordering::SeqCst);
}

fn apply_expanded(window: &WebviewWindow) {
    // 不能用 PANEL_W 常量算 x：前端启动后会把窗口改成
    // settings.panelW（默认 260），用常量算 x 会让窗口右缘
    // 离屏幕右缘。改用窗口当前实际宽度贴右缘（不用 dock_position，
    // 避免它按常量打一条错的 x 日志）。
    // y 首次居中、之后保留用户拖过的纵向位置，不再每次居中。
    let scale = window.scale_factor().unwrap_or(1.0);
    let (mx, my, mw, mh) = monitor_rect(window);
    let pw = window
        .inner_size()
        .map(|s| s.width as i32)
        .unwrap_or((PANEL_W as f64 * scale).round() as i32);
    let ph = (PANEL_H as f64 * scale).round() as i32;
    let x = mx + mw - pw;
    let y = if POSITIONED.load(Ordering::SeqCst) {
        window.outer_position().map(|p| p.y).unwrap_or(my + (mh - ph) / 2)
    } else {
        my + (mh - ph) / 2
    };
    log_line(&format!("[geom] expand cur_w={} -> ({},{})", pw, x, y));
    move_to(window, x, y);
    POSITIONED.store(true, Ordering::SeqCst);
    // 不抢焦点：贴边工具展开不应打断用户正在打字的窗口
}


/// cubic-bezier(.4,0,1,1) 求值：与前端 .panel 收起曲线完全一致。
/// 旧代码用 p^3（easeInCubic），实测与 CSS 曲线差很多：
/// 进度 50% 时 CSS 已到 0.325，p^3 只有 0.125（240px 行程差 48px），
/// 面板内容相对窗口边缘中途滞后、收尾才赶上，看着像脱节/橡皮筋。
/// 牛顿迭代解 x(t)=p 再算 y(t)，10 次内收敛到 1e-7（node 复核过数值表）。
fn bezier_ease_in(p: f64) -> f64 {
    // 控制点 P1=(0.4,0)，P2=(1,1)
    let (x1, y1, x2, y2) = (0.4f64, 0.0f64, 1.0f64, 1.0f64);
    let mut t = p;
    for _ in 0..10 {
        let mt = 1.0 - t;
        let x = 3.0 * mt * mt * t * x1 + 3.0 * mt * t * t * x2 + t * t * t;
        // dx/dt = 3(1-t)^2 x1 + 6(1-t)t (x2-x1) + 3t^2 (1-x2)
        let dx = 3.0 * mt * mt * x1 + 6.0 * mt * t * (x2 - x1) + 3.0 * t * t * (1.0 - x2);
        let err = x - p;
        if err.abs() < 1e-7 {
            break;
        }
        if dx.abs() < 1e-7 {
            break;
        }
        t = (t - err / dx).clamp(0.0, 1.0);
    }
    let mt = 1.0 - t;
    3.0 * mt * mt * t * y1 + 3.0 * mt * t * t * y2 + t * t * t
}

/// 原子改尺寸+移位：一次 SetWindowPos 同时改尺寸与位置（TaskX 配方）。
/// resize_panel 用它替代 set_size + move_to 两步，避免右缘错位闪烁。
/// 非 Windows 回退到 Tauri set_size + set_position。
fn move_resize_to(window: &WebviewWindow, x: i32, y: i32, w: u32, h: u32) {
    #[cfg(target_os = "windows")]
    unsafe {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            SetWindowPos, SWP_NOACTIVATE, SWP_NOZORDER,
        };
        if let Ok(hwnd) = window.hwnd() {
            let h_w = hwnd.0 as *mut core::ffi::c_void;
            let ok = SetWindowPos(
                h_w,
                std::ptr::null_mut(),
                x,
                y,
                w as i32,
                h as i32,
                SWP_NOACTIVATE | SWP_NOZORDER,
            );
            log_line(&format!(
                "[move_resize] -> ({},{}) {}x{} ok={} err={}",
                x,
                y,
                w,
                h,
                ok,
                std::io::Error::last_os_error()
            ));
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = window.set_size(tauri::PhysicalSize::new(w, h));
        let _ = window.set_position(tauri::Position::Physical(PhysicalPosition::new(x, y)));
    }
}

/* 收起滑出动画：窗口在 250ms 内从当前位置水平滑到收起位，
   与前端 .panel 的收起曲线（250ms ease-in，无过冲）同步。
   窗口尺寸不变、只移 X。TaskX 配方复核（报告 §3.4）：
   每帧一次原子 SetWindowPos（move_to 内单次调用，位移+尺寸一起，
   本命令只移位所以是 SWP_NOSIZE 的单次调用）；SLIDE_GEN 代际计数器
   取消旧补间；结束后 apply_collapsed 重申最终 bounds；展开/再收起
   会递增 SLIDE_GEN，旧滑块立即退出。缩放期间的光标判断不在 Rust 做
   轮询，前端在滑块结束后 600ms 用 mouseenter 时间戳复核一次。 */
#[tauri::command]
fn collapse_slide(window: WebviewWindow) -> Result<(), String> {
    let gen = SLIDE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let start = window.outer_position().map_err(|e| e.to_string())?;
    let target = dock_position(&window, true);
    if start.x == target.x && start.y == target.y {
        return Ok(());
    }
    let w = window.clone();
    std::thread::spawn(move || {
        let dur_ms: u128 = 250;
        let t0 = std::time::Instant::now();
        loop {
            if SLIDE_GEN.load(Ordering::SeqCst) != gen {
                return;
            }
            let p = (t0.elapsed().as_millis() as f64 / dur_ms as f64).min(1.0);
            let e = bezier_ease_in(p); // 与 CSS 收起曲线 cubic-bezier(.4,0,1,1) 完全一致，无过冲
            let x = start.x + ((target.x - start.x) as f64 * e).round() as i32;
            let y = start.y + ((target.y - start.y) as f64 * e).round() as i32;
            move_to(&w, x, y);
            if p >= 1.0 {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(16));
        }
        if SLIDE_GEN.load(Ordering::SeqCst) == gen {
            apply_collapsed(&w);
        }
    });
    Ok(())
}

/* 展开 / 收起统一走 set_collapsed 命令；expand / collapse 已删除（前端从未调用）。 */

/* 移出收起已由产品决策取消：改用托盘隐藏。
   原 schedule_collapse 命令前端从未调用，删除以免误导。 */

/* ---------- 窗口缩放：固定最小/最大，右边缘锁定 ---------- */

const MIN_W: u32 = 240; // 必须 ≤260，否则 260 宽的窗口会被截住
const MAX_W: u32 = 600; // 详情面板打开时总宽可达 panelW(≤320)+8+240=568，默认 260+248=508
const MIN_H: u32 = 260;
const MAX_H: u32 = 900;

/// 调整窗口大小。窗口贴右边缘，所以左边和上边拖动时要反向补偿位置，
/// 保证右边缘始终贴住屏幕。
#[tauri::command]
fn resize_panel(window: WebviewWindow, width: u32, height: u32) -> Result<(), String> {
    let scale = window.scale_factor().unwrap_or(1.0);
    let w = width.clamp(MIN_W, MAX_W);
    let h = height.clamp(MIN_H, MAX_H);

    let (mx, _my, mw, _mh) = monitor_rect(&window);
    let pw = (w as f64 * scale).round() as i32;

    // 右边缘对齐：x = 屏幕右边界 - 窗口宽
    let x = mx + mw - pw;

    let pw2 = (w as f64 * scale).round() as u32;
    let ph2 = (h as f64 * scale).round() as u32;

    // 只改 X，保留当前 Y（用户可能拖过纵向位置）。
    // 尺寸+位置一次 SetWindowPos（原子）：旧代码是 Tauri set_size（异步排队）
    // + 直接 move_to（同步），两步之间窗口先以新宽停在旧 x（右缘出屏）
    // 或先移到新 x 仍是旧宽（右缘留缝），拖拽缩放与详情加宽/恢复时每帧都闪。
    let y = window.outer_position().map(|p| p.y).unwrap_or(0);
    move_resize_to(&window, x, y, pw2, ph2);
    Ok(())
}

/// 读取当前窗口逻辑尺寸，前端初始化用
#[tauri::command]
fn get_panel_size(window: WebviewWindow) -> Result<(u32, u32), String> {
    let scale = window.scale_factor().unwrap_or(1.0);
    let s = window.inner_size().map_err(|e| e.to_string())?;
    Ok((
        (s.width as f64 / scale).round() as u32,
        (s.height as f64 / scale).round() as u32,
    ))
}

/// 切换窗口的显示/隐藏（托盘菜单用，前端也可调用）
#[tauri::command]
fn toggle_visible(window: WebviewWindow) -> Result<bool, String> {
    match window.is_visible() {
        Ok(true) => {
            let _ = window.hide();
            Ok(false)
        }
        _ => {
            let _ = window.show();
            Ok(true)
        }
    }
}

#[derive(Deserialize)]
struct WindowState {
    collapsed: bool,
}

#[tauri::command]
fn set_collapsed(window: WebviewWindow, state: WindowState) -> Result<(), String> {
    // 展开或瞬间收起时取消正在跑的收起滑块
    SLIDE_GEN.fetch_add(1, Ordering::SeqCst);
    if state.collapsed {
        apply_collapsed(&window);
    } else {
        apply_expanded(&window);
    }
    Ok(())
}

/* ============================================================
   托盘
   ============================================================ */
fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "显示 / 隐藏", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quit])?;

    TrayIconBuilder::new()
        .tooltip("贴边待办")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, ev| match ev.id().as_ref() {
            "show" => {
                if let Some(w) = app.get_webview_window("main") {
                    if w.is_visible().unwrap_or(false) {
                        let _ = w.hide();
                    } else {
                        let _ = w.show();
                        let _ = w.set_focus();
                    }
                }
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, ev| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = ev
            {
                let app = tray.app_handle();
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.set_focus();
                }
            }
        })
        .build(app)?;

    Ok(())
}

static DOCK_READY: AtomicBool = AtomicBool::new(false);
static POSITIONED: AtomicBool = AtomicBool::new(false); /* 首次定位后保留用户拖过的纵向位置 */
static SLIDE_GEN: AtomicU64 = AtomicU64::new(0); /* 收起滑块的代际：展开/再收起会递增，旧滑块立即退出 */

/// 单一初始化路径：置顶 + 去标题栏（WS_POPUP）+ 贴边 + 建托盘。
/// app.run 循环“首次拿到窗口”时和前端 init_dock 都走这里，
/// AtomicBool 保证托盘只建一次、样式只改一次。
/// 注意：直接改窗口样式是因为配置里的 decorations:false 在本机没有生效，
/// 窗口仍带 WS_CAPTION，导致被系统强制最小宽度 135px；
/// 样式改完再贴边，此时不再受最小宽度限制。
fn ensure_dock_ready(app: &AppHandle, window: &WebviewWindow) {
    if DOCK_READY.swap(true, Ordering::SeqCst) {
        log_line("[dock] already ready, skip");
        return;
    }
    log_line("[dock] first init");

    let _ = window.set_always_on_top(true);

    #[cfg(target_os = "windows")]
    unsafe {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetWindowLongW, SetWindowLongW, SetWindowPos, GWL_STYLE,
            SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOZORDER, SWP_NOMOVE, SWP_NOSIZE,
            WS_POPUP,
        };
        if let Ok(hwnd) = window.hwnd() {
            let h = hwnd.0 as *mut core::ffi::c_void;
            let old = GetWindowLongW(h, GWL_STYLE);
            /* 不能整体覆盖：WS_VISIBLE 等位必须保留，否则窗口会被隐藏。
               只清掉标题栏/边框位，并确保 WS_POPUP 存在。 */
            let new_style = (old & !(0x00C00000 | 0x00040000 | 0x00080000))
                | (WS_POPUP as i32);
            SetWindowLongW(h, GWL_STYLE, new_style);
            SetWindowPos(
                h, std::ptr::null_mut(), 0, 0, 0, 0,
                SWP_FRAMECHANGED
                    | SWP_NOACTIVATE
                    | SWP_NOZORDER
                    | SWP_NOMOVE
                    | SWP_NOSIZE,
            );
            log_line(&format!("[dock] style 0x{:08X} -> WS_POPUP", old));
        }
    }

    apply_collapsed(window);
    log_line("[dock] positioned");

    if let Err(e) = build_tray(app) {
        log_line(&format!("[dock] tray failed: {}", e));
    }
    log_line("[dock] done");
}

/* ============================================================
   入口
   ============================================================ */
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    log_line("[run] start");

    /* 这台机器上 setup 回调未被执行（实测 8 轮，含最小配置），
       所以不依赖 setup：初始位置/尺寸交给 tauri.conf.json，
       托盘通过 on_window_event 首次就绪时创建。 */
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_sql::Builder::default().build())
        .invoke_handler(tauri::generate_handler![
            stat_file,
            reveal_in_folder,
            open_parent_folder,
            set_collapsed,
            collapse_slide,
            toggle_visible,
            resize_panel,
            get_panel_size,
            init_dock
        ])
        .on_window_event(|window, event| {
            match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    let _ = window.hide();
                }
                tauri::WindowEvent::Focused(false) => {
                    let _ = window.emit("dock:blur", ());
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("build failed");

    log_line("[run] built, entering loop");

    /* setup 回调在本机始终未触发，.build() 返回时窗口也还未创建
       （实测 webview_windows() 为空）。所以改为在事件循环里
       首次拿到窗口时做一次性初始化。 */
    app.run(move |app_handle, event| {
        /* 不依赖具体事件类型：只要回调进来且窗口已创建，就做一次初始化。
           RunEvent::Ready 在本机未触发（实测），所以用“首次拿到窗口”作为条件。
           具体初始化走 ensure_dock_ready，内部用 AtomicBool 去重。 */
        let _ = event;
        if let Some(w) = app_handle.get_webview_window("main") {
            ensure_dock_ready(app_handle, &w);
        }
    });
    log_line("[run] loop exited");
}

/// 前端就绪后调用：补齐 setup 里本该做的事（置顶、托盘、初始贴边）。
/// 幂等入口：实际工作走 ensure_dock_ready，重复调用不会重建托盘、不会重复改样式。
#[tauri::command]
fn init_dock(app: AppHandle) -> Result<(), String> {
    log_line("[init_dock] called");
    let window = app
        .get_webview_window("main")
        .ok_or("main window not found")?;

    ensure_dock_ready(&app, &window);
    log_line("[init_dock] done");

    Ok(())
}

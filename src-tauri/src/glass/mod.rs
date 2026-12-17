//! Nexy 液体玻璃试验模块（默认关，整模块可删）。
//! 路线移植自 ly61zybaydl/glassgauge（MIT License）：DXGI Desktop
//! Duplication 捕获下层真实画面 → D2D 高斯模糊 → 位移贴图折射 →
//! 饱和度 → DirectComposition 合成在 WebView 下。删除方法：删本目录、
//! lib.rs 的 `pub mod glass;` 与 set_material 里的 liquid 分支、
//! Cargo.toml 的 windows/windows-numerics、前端 liquid 选项即可。
pub mod capture;
pub mod dispmap;
pub mod geometry;
pub mod render;

use geometry::Rect;
use serde_json::Value;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, TryRecvError};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

/// 玻璃参数（CSS 像素语义，spec §9：三种模式共用一套）。
#[derive(Clone, Copy, Debug)]
pub struct GlassCfg {
    pub blur: f32,
    pub displacement: f32,
    pub band: f32,
    pub radius: f32,
    pub margin: f32,
    pub saturate: f32,
}

impl Default for GlassCfg {
    fn default() -> Self {
        Self {
            blur: 14.0,
            displacement: 24.0,
            band: 16.0,
            radius: 20.0,
            margin: 24.0,
            saturate: 1.12,
        }
    }
}

impl GlassCfg {
    pub fn from_config(cfg: &Value) -> Self {
        let d = Self::default();
        let g = cfg.get("glass");
        let f = |k: &str, dv: f32| {
            g.and_then(|g| g.get(k))
                .and_then(Value::as_f64)
                .map(|v| v as f32)
                .unwrap_or(dv)
        };
        Self {
            blur: f("blur", d.blur),
            displacement: f("displacement", d.displacement),
            band: f("band", d.band),
            radius: f("radiusCollapsed", d.radius),
            margin: d.margin,
            saturate: f("saturate", d.saturate),
        }
    }
}

fn params_for(cfg: GlassCfg, dpr: f64) -> render::GlassParams {
    let d = dpr as f32;
    render::GlassParams {
        sigma: cfg.blur / 2.0 * d, // 约定：σ = blur/2
        displacement: cfg.displacement * d,
        band: cfg.band * d,
        radius: cfg.radius * d,
        margin: (cfg.margin * d).round() as i32,
        saturate: cfg.saturate,
    }
}

pub enum Cmd {
    /// 窗口几何变化（桌面物理坐标 + 该窗口的 DPI 缩放）
    Geometry { win: Rect, dpr: f64, offset: (i32, i32), detail_y: Option<i32> },
    /// 强制重渲染（托盘刷新）
    Refresh,
    /// 玻璃参数热更（面板滑杆）：同尺寸重建效果链，立即重渲染
    SetCfg(GlassCfg),
    /// 截图模式：停止抓取渲染、退回壁纸兜底（调用方随后解除捕获剔除）
    Pause,
    /// 退出截图模式：重建抓取渲染（调用方须先恢复捕获剔除）
    Resume,
    /// 与面板 CSS 展开/收起绑定同一动画：dx 物理 px、opacity、时长、延迟
    Slide { from_dx: i32, to_dx: i32, from_op: f32, to_op: f32, ms: u64, delay_ms: u64 },
    Stop,
}

/// 主线程持有的引擎句柄（tauri 状态）。
pub struct EngineHandle(pub Mutex<Sender<Cmd>>);

/// 生效玻璃模式（tauri 状态，前端 get_glass_mode 读）。
pub struct GlassMode(pub Mutex<String>);

fn set_mode(app: &AppHandle, mode: &str) {
    if let Some(st) = app.try_state::<GlassMode>() {
        let mut m = st.0.lock().unwrap();
        if *m == mode {
            return; // 不重复广播
        }
        *m = mode.to_string();
    }
    let _ = app.emit("glass-mode", mode.to_string());
}

/// 挂件对屏幕捕获隐形（spec §8：refract 渲染期间必须）。
pub fn exclude_from_capture(hwnd: isize) {
    set_capture_visibility(hwnd, false);
}

/// visible=true：挂件可被截图（引擎必须已暂停，否则玻璃会拍到自己）。
pub fn set_capture_visibility(hwnd: isize, visible: bool) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE, WDA_NONE,
    };
    unsafe {
        let affinity = if visible { WDA_NONE } else { WDA_EXCLUDEFROMCAPTURE };
        let _ = SetWindowDisplayAffinity(HWND(hwnd as *mut _), affinity);
    }
}

pub fn start(app: AppHandle, hwnd: isize, cfg: GlassCfg) -> EngineHandle {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || run(app, hwnd, cfg, rx));
    EngineHandle(Mutex::new(tx))
}

struct Stack {
    ch: capture::Channel,
    rend: render::Renderer,
    dpr: f64,
    win: Rect,
    offset: (i32, i32),
    detail_y: Option<i32>,
}

fn run(app: AppHandle, hwnd: isize, mut cfg: GlassCfg, rx: Receiver<Cmd>) {
    unsafe {
        use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
    let mut geo: Option<(Rect, f64, (i32, i32), Option<i32>)> = None;
    let mut backoff = Duration::from_millis(500);
    let mut paused = false;
    // 引擎未建栈时收到的 Slide 暂存，建栈后补放，防玻璃停在 opacity 0
    let mut pending_slide: Option<(i32, i32, f32, f32, u64, u64)> = None;

    'outer: loop {
        // 截图模式：挂起到 Resume，期间只消化几何/参数更新
        while paused {
            match rx.recv() {
                Ok(Cmd::Resume) => {
                    paused = false;
                    backoff = Duration::from_millis(500);
                }
                Ok(Cmd::Geometry { win, dpr, offset, detail_y }) => geo = Some((win, dpr, offset, detail_y)),
                Ok(Cmd::SetCfg(c)) => cfg = c,
                Ok(Cmd::Slide { from_dx, to_dx, from_op, to_op, ms, delay_ms }) =>
                    pending_slide = Some((from_dx, to_dx, from_op, to_op, ms, delay_ms)),
                Ok(Cmd::Stop) | Err(_) => return,
                Ok(_) => {}
            }
        }
        // 没有几何就干等命令
        while geo.is_none() {
            match rx.recv() {
                Ok(Cmd::Geometry { win, dpr, offset, detail_y }) => geo = Some((win, dpr, offset, detail_y)),
                Ok(Cmd::SetCfg(c)) => cfg = c,
                Ok(Cmd::Pause) => {
                    paused = true;
                    continue 'outer;
                }
                Ok(Cmd::Slide { from_dx, to_dx, from_op, to_op, ms, delay_ms }) =>
                    pending_slide = Some((from_dx, to_dx, from_op, to_op, ms, delay_ms)),
                Ok(Cmd::Stop) | Err(_) => return,
                Ok(_) => {}
            }
        }
        let (win, dpr, offset, detail_y) = geo.unwrap();
        match build(hwnd, cfg, win, dpr, offset, detail_y) {
            Err(err) => {
                eprintln!("engine: build failed, degraded: {err}");
                set_mode(&app, "wallpaper");
                // 退避期间继续消化命令
                let deadline = Instant::now() + backoff;
                loop {
                    let now = Instant::now();
                    if now >= deadline {
                        break;
                    }
                    match rx.recv_timeout(deadline - now) {
                        Ok(Cmd::Geometry { win, dpr, offset, detail_y }) => geo = Some((win, dpr, offset, detail_y)),
                        Ok(Cmd::SetCfg(c)) => cfg = c,
                        Ok(Cmd::Pause) => {
                            paused = true;
                            continue 'outer;
                        }
                        Ok(Cmd::Slide { from_dx, to_dx, from_op, to_op, ms, delay_ms }) =>
                            pending_slide = Some((from_dx, to_dx, from_op, to_op, ms, delay_ms)),
                        Ok(Cmd::Stop) | Err(RecvTimeoutError::Disconnected) => return,
                        Ok(_) => {}
                        Err(RecvTimeoutError::Timeout) => break,
                    }
                }
                backoff = (backoff * 2).min(Duration::from_secs(30));
                continue 'outer;
            }
            Ok(mut stack) => {
                set_mode(&app, "refract");
                backoff = Duration::from_millis(500);
                let mut force = true;
                let mut anim: Option<(Instant, u64, i32, i32, f32, f32)> = pending_slide.take()
                    .map(|(fdx, tdx, fop, top, ms, delay)|
                        (Instant::now() + Duration::from_millis(delay), ms, fdx, tdx, fop, top));
                loop {
                    // 先清空命令队列
                    loop {
                        match rx.try_recv() {
                            Ok(Cmd::Geometry { win, dpr, offset, detail_y }) => {
                                geo = Some((win, dpr, offset, detail_y));
                                match apply_geometry(&mut stack, cfg, win, dpr, offset, detail_y) {
                                    Ok(changed) => force |= changed,
                                    Err(GeoOutcome::OutputChanged) => {
                                        // 换屏：整栈重建（先 drop，DComp 目标每窗唯一）
                                        drop(stack);
                                        backoff = Duration::from_millis(500);
                                        continue 'outer;
                                    }
                                    Err(GeoOutcome::Fatal(e)) => {
                                        eprintln!("engine: geometry failed: {e}");
                                        set_mode(&app, "wallpaper");
                                        drop(stack);
                                        continue 'outer;
                                    }
                                }
                            }
                            Ok(Cmd::Refresh) => force = true,
                            Ok(Cmd::SetCfg(c)) => {
                                // 同尺寸重建效果链（σ/位移/圆角随新参数），下轮立即重渲染
                                cfg = c;
                                let p = params_for(cfg, stack.dpr);
                                if let Err(e) = stack.rend.set_geometry(
                                    stack.win.width() as u32,
                                    stack.win.height() as u32,
                                    p, stack.detail_y,
                                ) {
                                    eprintln!("engine: set cfg failed: {e}");
                                    set_mode(&app, "wallpaper");
                                    drop(stack);
                                    continue 'outer;
                                }
                                force = true;
                            }
                            
                            Ok(Cmd::Pause) => {
                                // 截图模式：卸掉抓取/渲染栈，前端切壁纸兜底
                                set_mode(&app, "wallpaper");
                                drop(stack);
                                paused = true;
                                continue 'outer;
                            }
                            Ok(Cmd::Slide { from_dx, to_dx, from_op, to_op, ms, delay_ms }) => {
                                anim = Some((Instant::now() + Duration::from_millis(delay_ms), ms, from_dx, to_dx, from_op, to_op));
                            }
                            Ok(Cmd::Resume) => {} // 已在运行
                            Ok(Cmd::Stop) => return,
                            Err(TryRecvError::Empty) => break,
                            Err(TryRecvError::Disconnected) => return,
                        }
                    }
                    // 玻璃层与面板同一动画：逐帧插值 offset+opacity
                    if let Some((start, ms, from_dx, to_dx, from_op, to_op)) = anim {
                        let now = Instant::now();
                        if now >= start {
                            let t = ((now - start).as_secs_f32() * 1000.0 / ms.max(1) as f32).clamp(0.0, 1.0);
                            // 展开 easeOutBack 近似 jelly；收起 easeInCubic
                            let e = if to_dx < from_dx {
                                let c = 1.2f32; 1.0 + (c + 1.0) * (t - 1.0).powi(3) + c * (t - 1.0).powi(2)
                            } else { t * t * t };
                            let dx = from_dx as f32 + (to_dx - from_dx) as f32 * e;
                            let op = from_op + (to_op - from_op) * t;
                            let _ = stack.rend.set_offset(stack.offset.0 + dx.round() as i32, stack.offset.1);
                            let _ = stack.rend.set_opacity(op);
                            if t >= 1.0 {
                                let _ = stack.rend.set_offset(stack.offset.0 + to_dx, stack.offset.1);
                                let _ = stack.rend.set_opacity(to_op);
                                anim = None;
                            }
                        }
                    }
                    let polled = stack.ch.poll(if anim.is_some() { 8 } else { 100 }, force);
                    let render_now = match &polled {
                        capture::Poll::Updated => true,
                        capture::Poll::NoChange => force, // 拖动后底下没变：用常驻纹理重渲染
                        capture::Poll::Lost(e) => {
                            eprintln!("engine: capture lost: {e}");
                            set_mode(&app, "wallpaper");
                            drop(stack);
                            continue 'outer;
                        }
                    };
                    if render_now {
                        if let Some(tex) = stack.ch.region_texture() {
                            let tex = tex.clone();
                            if let Err(e) = stack.rend.render(&tex, stack.ch.generation()) {
                                eprintln!("engine: render failed: {e}");
                                set_mode(&app, "wallpaper");
                                drop(stack);
                                continue 'outer;
                            }
                            force = false;
                        }
                        // 还没有内容（首帧未到）：保持 force，下轮再试
                    }
                }
            }
        }
    }
}

fn build(hwnd: isize, cfg: GlassCfg, win: Rect, dpr: f64, offset: (i32, i32), detail_y: Option<i32>) -> Result<Stack, String> {
    let outputs = capture::list_outputs()?;
    let rects: Vec<_> = outputs.iter().map(|o| o.rect).collect();
    let cx = win.left + win.width() / 2;
    let cy = win.top + win.height() / 2;
    let idx = geometry::pick_output(&rects, cx, cy).ok_or("no outputs")?;
    let mut ch = capture::Channel::new(outputs[idx])?;
    let p = params_for(cfg, dpr);
    let o = ch.output_rect;
    let win_local = Rect::new(
        win.left - o.left,
        win.top - o.top,
        win.right - o.left,
        win.bottom - o.top,
    );
    ch.set_geometry(win_local, p.margin)?;
    let mut rend = render::Renderer::new(ch.device(), hwnd)?;
    rend.set_geometry(win.width() as u32, win.height() as u32, p, detail_y)?;
    rend.set_offset(offset.0, offset.1)?;
    Ok(Stack { ch, rend, dpr, win, offset, detail_y })
}

enum GeoOutcome {
    OutputChanged,
    Fatal(String),
}

/// 同输出内的几何更新。返回 Ok(true) = 需要重渲染。
fn apply_geometry(
    stack: &mut Stack,
    cfg: GlassCfg,
    win: Rect,
    dpr: f64,
    offset: (i32, i32),
    detail_y: Option<i32>,
) -> Result<bool, GeoOutcome> {
    let cx = win.left + win.width() / 2;
    let cy = win.top + win.height() / 2;
    if !stack.ch.output_rect.contains(cx, cy) {
        return Err(GeoOutcome::OutputChanged);
    }
    if win == stack.win && dpr == stack.dpr && offset == stack.offset && detail_y == stack.detail_y {
        return Ok(false);
    }
    let p = params_for(cfg, dpr);
    let size_changed = win.width() != stack.win.width()
        || win.height() != stack.win.height()
        || dpr != stack.dpr || detail_y != stack.detail_y;
    let o = stack.ch.output_rect;
    let win_local = Rect::new(
        win.left - o.left,
        win.top - o.top,
        win.right - o.left,
        win.bottom - o.top,
    );
    stack
        .ch
        .set_geometry(win_local, p.margin)
        .map_err(GeoOutcome::Fatal)?;
    if size_changed {
        stack
            .rend
            .set_geometry(win.width() as u32, win.height() as u32, p, detail_y)
            .map_err(GeoOutcome::Fatal)?;
    }
    if offset != stack.offset {
        stack.rend.set_offset(offset.0, offset.1).map_err(GeoOutcome::Fatal)?;
    }
    stack.win = win;
    stack.dpr = dpr;
    stack.offset = offset;
    stack.detail_y = detail_y;
    Ok(true)
}


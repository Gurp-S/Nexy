pub mod mcp;
pub mod mcp_install;
pub mod lan;

/* ============================================================
   旧名迁移（LiteNote → Nexy）：identifier com.litenote.dock →
   com.nexy.dock、库文件 litenote.db → nexy.db。应用数据目录
   随 identifier 变，老用户数据在旧目录。新库不存在且旧库存在
   时复制迁移（db + wal/shm + backups/ + rail-pos.txt），旧
   目录原样保留不删，可回滚；新库已存在则什么都不做，绝不
   覆盖新数据。面板启动（run）与 MCP 直连（db_path）都先跑，
   保证谁先启动谁迁移、两边看同一份库。
   ============================================================ */
pub(crate) fn config_base_dir() -> Option<std::path::PathBuf> {
    #[cfg(windows)]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            return Some(std::path::PathBuf::from(appdata));
        }
    }
    let home = std::env::var("HOME").ok()?;
    Some(std::path::PathBuf::from(home).join(".config"))
}

pub(crate) fn migrate_legacy_data() {
    let Some(base) = config_base_dir() else { return };
    let old_dir = base.join("com.litenote.dock");
    let new_dir = base.join("com.nexy.dock");
    let old_db = old_dir.join("litenote.db");
    let new_db = new_dir.join("nexy.db");
    if new_db.exists() || !old_db.exists() {
        return;
    }
    if fs::create_dir_all(&new_dir).is_err() {
        return;
    }
    // 先复制 wal/shm 再复制主库：即使中途失败，新库缺失时下次
    // 启动会重试，不会留半份库被当成已迁移。
    for suffix in ["-wal", "-shm"] {
        let src = old_dir.join(format!("litenote.db{suffix}"));
        if src.exists() {
            let _ = fs::copy(&src, new_dir.join(format!("nexy.db{suffix}")));
        }
    }
    if fs::copy(&old_db, &new_db).is_err() {
        let _ = fs::remove_file(&new_db);
        return;
    }
    let rail = old_dir.join("rail-pos.txt");
    if rail.exists() && !new_dir.join("rail-pos.txt").exists() {
        let _ = fs::copy(&rail, new_dir.join("rail-pos.txt"));
    }
    let old_backups = old_dir.join("backups");
    if old_backups.is_dir() {
        let new_backups = new_dir.join("backups");
        if fs::create_dir_all(&new_backups).is_ok() {
            if let Ok(entries) = fs::read_dir(&old_backups) {
                for e in entries.flatten() {
                    let dst = new_backups.join(e.file_name());
                    if !dst.exists() {
                        let _ = fs::copy(e.path(), dst);
                    }
                }
            }
        }
    }
}

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, WebviewWindow,
};

/// 诊断日志：仅 debug 构建写 exe 同目录 dock.log（立即 flush）。
/// release 构建 log_line! 展开为空操作：调用点的 format! 也不求值，
/// 动画逐帧路径零文件 I/O，日志不再无轮转无限增长。
#[cfg(debug_assertions)]
fn log_line_impl(msg: &str) {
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

#[cfg(debug_assertions)]
macro_rules! log_line {
    ($msg:expr) => { log_line_impl($msg) };
}
#[cfg(not(debug_assertions))]
macro_rules! log_line {
    ($msg:expr) => {{}};
}

/* ============================================================
   窗口几何常量 —— 与前端 DOM 尺寸一一对应
   ============================================================ */
const RAIL_W: u32 = 20;                      // 收起态宽度 = 不可见命中区 20px（可见条另为窗口内 4px 实心条）
const PANEL_W: u32 = 260;                    // 展开态宽度（0.4.0：260）
const PANEL_H: u32 = 400;                    // 展开态默认高度（40+列表+48）；用户拖高后由状态命令 height 保留
const DETAIL_W: u32 = 232;                   // 详情浮卡宽
const DETAIL_GAP: u32 = 8;                   // 浮卡与主面板间隙（不透桌面，填面板同色，见 styles.css .dock.detail-open）
const DETAIL_TOTAL_W: u32 = DETAIL_W + DETAIL_GAP + PANEL_W; // 500
const MIN_H: u32 = 260;
const MAX_H: u32 = 900;
const BOARD_W: u32 = 1120;                   // 看板大窗目标宽（工作区不够时钳制）
const BOARD_H: u32 = 720;                    // 看板大窗目标高（225% 缩放下按工作区钳制）

/// 几何状态机（桌面定稿）：窗口宽度只由状态表决定，前端只发状态不发宽度。
/// collapsed=20（实际窗口宽，只露 rail 命中区）/ expanded=260 / detail=500。
/// 几何只在动画前/后各改一次，动画期间窗口不动。
/// 高度默认 400，用户拖高时随状态命令传入并钳制 260..=900，展开/收起保留。
#[derive(Clone, Copy, PartialEq, Eq)]
enum WindowGeom { Collapsed, Expanded, Detail, Board }
impl WindowGeom {
    /// 命中区宽（region），窗口本身恒 DETAIL_TOTAL_W 常驻不 resize：
    /// resize 触发透明窗重绘+系统标题栏鬼影，是真机闪/卡主因（2026-12-12二轮）。
    fn hit_width(self) -> u32 {
        match self { Self::Collapsed => RAIL_W, Self::Expanded => PANEL_W, Self::Detail => DETAIL_TOTAL_W, Self::Board => BOARD_W }
    }
    fn parse(s: &str) -> Result<Self, String> {
        match s {
            "collapsed" => Ok(Self::Collapsed),
            "expanded" => Ok(Self::Expanded),
            "detail" => Ok(Self::Detail),
            "board" => Ok(Self::Board),
            other => Err(format!("未知窗口状态: {other}")),
        }
    }
    fn code(self) -> u64 { match self { Self::Collapsed => 0, Self::Expanded => 1, Self::Detail => 2, Self::Board => 3 } }
    fn from_code(c: u64) -> Self { match c { 3 => Self::Board, 2 => Self::Detail, 1 => Self::Expanded, _ => Self::Collapsed } }
}
static CURRENT_GEOM: AtomicU64 = AtomicU64::new(0);
static LOGICAL_H: AtomicU64 = AtomicU64::new(PANEL_H as u64); /* 显示变化重贴边时保留逻辑高 */
static RAIL_RATIO_BITS: AtomicU64 = AtomicU64::new(0);        /* 窄条纵向位置比例 0..1（f64 bits） */
static RAIL_RATIO_LOADED: AtomicBool = AtomicBool::new(false);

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
   数据安全文件命令（0.5.6）：备份 / 导出 / 同步文件夹共用。
   只做文本文件读写，不引入新插件。写文件走临时文件 + rename，
   网盘同步到一半被读到也不会读到半截 JSON。
   ============================================================ */

fn write_text_atomic(path: &Path, contents: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
    }
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, contents).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        e.to_string()
    })
}

/// 写文本文件到任意路径（导出选定路径、同步文件夹固定文件名）。
#[tauri::command]
fn write_text_file(path: String, contents: String) -> Result<(), String> {
    write_text_atomic(Path::new(&path), &contents)
}

/// 读文本文件；不存在返回 None（同步首次启用时还没有文件）。
#[tauri::command]
fn read_text_file(path: String) -> Result<Option<String>, String> {
    match fs::read_to_string(&path) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/* ============================================================
   多设备同步传输（0.5.8）：WebDAV 与 Git。
   只提供最小 pull/push 通道，快照合并逻辑全在 JS（data-safety.js）。
   ============================================================ */

/// WebDAV 单文件读写：GET 取 nexy-sync.json（404 → None），PUT 覆盖写。
/// 只接受 http/https；Basic 认证；15s 超时。错误带 HTTP 状态码/原因。
#[tauri::command]
async fn webdav_request(
    url: String,
    method: String,
    user: String,
    pass: String,
    body: Option<String>,
) -> Result<Option<String>, String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("WebDAV 地址需以 http:// 或 https:// 开头".into());
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())?;
    let mut req = match method.as_str() {
        "GET" => client.get(&url),
        "PUT" => client.put(&url).body(body.unwrap_or_default()),
        _ => return Err("不支持的 WebDAV 方法".into()),
    };
    if !user.is_empty() || !pass.is_empty() {
        req = req.basic_auth(&user, Some(&pass));
    }
    let resp = req.send().await.map_err(|e| format!("WebDAV 请求失败：{e}"))?;
    let status = resp.status();
    if method == "GET" {
        if status.as_u16() == 404 {
            return Ok(None);
        }
        if !status.is_success() {
            return Err(format!("WebDAV 读取失败：HTTP {}", status.as_u16()));
        }
        return Ok(Some(resp.text().await.map_err(|e| e.to_string())?));
    }
    if !status.is_success() {
        return Err(format!("WebDAV 写入失败：HTTP {}", status.as_u16()));
    }
    Ok(None)
}

/// Git 同步传输：dir 是本地仓库目录（已配置远端与上游分支）。
/// 只调系统 git，只动 nexy-sync.json；失败信息透传 git stderr。
/// pull：fetch 后硬重置到上游（工作目录只是同步缓冲，真数据在 SQLite，
/// 内容合并由前端完成）；push：add + commit + push，供前端写文件后调用。
#[tauri::command]
fn git_sync(dir: String, op: String) -> Result<(), String> {
    let run = |args: &[&str]| -> Result<std::process::Output, String> {
        std::process::Command::new("git")
            .arg("-C")
            .arg(&dir)
            .args(args)
            .output()
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::NotFound {
                    "未找到 git，请先安装 Git 或改用其它同步方式".to_string()
                } else {
                    e.to_string()
                }
            })
    };
    let check = |out: std::process::Output, what: &str| -> Result<(), String> {
        if out.status.success() {
            return Ok(());
        }
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(format!("{what}失败：{}", if err.is_empty() { "git 返回非零退出码".to_string() } else { err }))
    };
    match op.as_str() {
        "pull" => {
            check(run(&["fetch", "--quiet"])?, "git fetch ")?;
            check(run(&["reset", "--hard", "--quiet", "@{u}"])?, "git 重置到上游")?;
            Ok(())
        }
        "push" => {
            check(run(&["add", "--", "nexy-sync.json"])?, "git add ")?;
            let commit = run(&["commit", "-m", "nexy sync", "--quiet", "--", "nexy-sync.json"])?;
            if !commit.status.success() {
                let out = format!(
                    "{}{}",
                    String::from_utf8_lossy(&commit.stdout),
                    String::from_utf8_lossy(&commit.stderr)
                );
                if !out.contains("nothing to commit") && !out.contains("没有要提交") && !out.contains("無需提交") {
                    return Err(format!("git commit 失败：{}", out.trim()));
                }
            }
            check(run(&["push", "--quiet"])?, "git push ")?;
            Ok(())
        }
        _ => Err("不支持的 git 同步操作".into()),
    }
}

fn backup_dir(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("backups");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn valid_backup_name(name: &str) -> bool {
    name.starts_with("nexy-backup-")
        && name.ends_with(".json")
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains("..")
}

/// 写一份自动备份到 app 数据目录 backups/，只保留最近 keep 份
/// （文件名带时间戳，字典序即时间序）。返回备份文件名。
#[tauri::command]
fn write_backup(app: AppHandle, name: String, contents: String, keep: usize) -> Result<String, String> {
    if !valid_backup_name(&name) {
        return Err("备份文件名不合法".into());
    }
    let dir = backup_dir(&app)?;
    write_text_atomic(&dir.join(&name), &contents)?;
    let mut names: Vec<String> = fs::read_dir(&dir)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok())
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| valid_backup_name(n))
        .collect();
    names.sort();
    let keep = keep.max(1);
    if names.len() > keep {
        for old in &names[..names.len() - keep] {
            let _ = fs::remove_file(dir.join(old));
        }
    }
    Ok(name)
}

/// 列出已有备份文件名（旧→新）。
#[tauri::command]
fn list_backups(app: AppHandle) -> Result<Vec<String>, String> {
    let dir = backup_dir(&app)?;
    let mut names: Vec<String> = fs::read_dir(&dir)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok())
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| valid_backup_name(n))
        .collect();
    names.sort();
    Ok(names)
}

/// 读一份备份（恢复用）；不存在返回 None。
#[tauri::command]
fn read_backup(app: AppHandle, name: String) -> Result<Option<String>, String> {
    if !valid_backup_name(&name) {
        return Err("备份文件名不合法".into());
    }
    let path = backup_dir(&app)?.join(&name);
    match fs::read_to_string(&path) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/* ============================================================
   增量保存（批次1）：一次 IPC + 单连接单事务批量写。
   前端 store.js 做脏行 diff，只发变更行与删除 id；本命令在
   一个事务里 upsert + delete，原子提交/回滚。full=true 是
   全量覆盖路径（导入/恢复/同步拉取/无快照首存）：事务内
   先删三表再全量插入，与旧全量语义等价。
   DB 文件与 tauri-plugin-sql 同一个：插件把 sqlite:nexy.db
   解析到 app_config_dir（wrapper.rs path_mapper），这里开
   同路径文件。建表/迁移仍由前端 open() 经插件完成，本命令
   调用前前端已 await open()，故 create_if_missing=false：
   文件不在说明路径对不上，宁可报错让前端回退旧逐行写，
   也不在错误位置新建空库悄悄丢数据。
   sqlx 为 plugin-sql 的既有传递依赖（0.8 + runtime-tokio +
   sqlite），直接声明复用同一套 crate，不新增下载/体积。
   ============================================================ */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GroupRow {
    id: String,
    name: String,
    sort: i64,
    fixed: i64,
    #[serde(default)]
    updated_at: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskRow {
    id: String,
    gid: String,
    title: String,
    note: String,
    status: String,
    done: i64,
    sort: i64,
    created_at: i64,
    due: String,
    priority: i64,
    completed_at: i64,
    source: String,
    preview: String,
    agent_session: String,
    subtasks: String,
    sequential: i64,
    views: i64,
    novelty_bonus: i64,
    remind_at: i64,
    reminded_at: i64,
    completed_by: String,
    #[serde(default)]
    repeat: String,
    #[serde(default)]
    updated_at: i64,
    #[serde(default)]
    start_at: String,
    #[serde(default)]
    snooze_until: String,
    #[serde(default)]
    tags: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileRow {
    id: String,
    task_id: String,
    name: String,
    size: String,
    abs_path: String,
    checked_at: i64,
    missing: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveBatch {
    full: bool,
    groups: Vec<GroupRow>,
    tasks: Vec<TaskRow>,
    files: Vec<FileRow>,
    delete_group_ids: Vec<String>,
    delete_task_ids: Vec<String>,
    delete_file_ids: Vec<String>,
}

#[tauri::command]
async fn save_batch(app: AppHandle, batch: SaveBatch) -> Result<(), String> {
    use sqlx::sqlite::{SqliteConnectOptions, SqliteConnection};
    use sqlx::Connection;

    // 空 id 是前端 bug：事务开始前就拒绝，不写半截。
    let has_empty_id = batch.groups.iter().any(|r| r.id.is_empty())
        || batch.tasks.iter().any(|r| r.id.is_empty())
        || batch.files.iter().any(|r| r.id.is_empty());
    if has_empty_id {
        return Err("save_batch: 行 id 为空".into());
    }

    let db_path = app
        .path()
        .app_config_dir()
        .map_err(|e| e.to_string())?
        .join("nexy.db");
    let opts = SqliteConnectOptions::new()
        .filename(&db_path)
        .create_if_missing(false)
        .busy_timeout(std::time::Duration::from_secs(5));
    let mut conn = SqliteConnection::connect_with(&opts)
        .await
        .map_err(|e| format!("save_batch 打开数据库失败: {e}"))?;
    let mut tx = conn
        .begin()
        .await
        .map_err(|e| format!("save_batch 开事务失败: {e}"))?;

    // 事务内任一步失败：tx drop 自动回滚，库保持保存前状态。
    macro_rules! exec {
        ($q:expr) => {
            $q.execute(&mut *tx)
                .await
                .map_err(|e| format!("save_batch 写库失败: {e}"))?
        };
    }

    if batch.full {
        // 子表在先，与旧 prune 顺序一致（无外键约束，纯习惯）。
        exec!(sqlx::query("DELETE FROM files"));
        exec!(sqlx::query("DELETE FROM tasks"));
        exec!(sqlx::query("DELETE FROM groups"));
    } else {
        for id in &batch.delete_file_ids {
            exec!(sqlx::query("DELETE FROM files WHERE id = ?").bind(id));
        }
        for id in &batch.delete_task_ids {
            exec!(sqlx::query("DELETE FROM tasks WHERE id = ?").bind(id));
        }
        for id in &batch.delete_group_ids {
            exec!(sqlx::query("DELETE FROM groups WHERE id = ?").bind(id));
        }
    }

    for g in &batch.groups {
        exec!(sqlx::query(
            "INSERT OR REPLACE INTO groups(id,name,sort,fixed,updated_at) VALUES(?,?,?,?,?)"
        )
        .bind(&g.id)
        .bind(&g.name)
        .bind(g.sort)
        .bind(g.fixed)
        .bind(g.updated_at));
    }
    for t in &batch.tasks {
        exec!(sqlx::query(
            "INSERT OR REPLACE INTO tasks(id,gid,title,note,status,done,sort,created_at,due,priority,completed_at,source,preview,agent_session,subtasks,sequential,views,novelty_bonus,remind_at,reminded_at,completed_by,repeat,start_at,snooze_until,tags,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
        )
        .bind(&t.id)
        .bind(&t.gid)
        .bind(&t.title)
        .bind(&t.note)
        .bind(&t.status)
        .bind(t.done)
        .bind(t.sort)
        .bind(t.created_at)
        .bind(&t.due)
        .bind(t.priority)
        .bind(t.completed_at)
        .bind(&t.source)
        .bind(&t.preview)
        .bind(&t.agent_session)
        .bind(&t.subtasks)
        .bind(t.sequential)
        .bind(t.views)
        .bind(t.novelty_bonus)
        .bind(t.remind_at)
        .bind(t.reminded_at)
        .bind(&t.completed_by)
        .bind(&t.repeat)
        .bind(&t.start_at)
        .bind(&t.snooze_until)
        .bind(&t.tags)
        .bind(t.updated_at));
    }
    for f in &batch.files {
        exec!(sqlx::query(
            "INSERT OR REPLACE INTO files(id,task_id,name,size,abs_path,checked_at,missing) VALUES(?,?,?,?,?,?,?)"
        )
        .bind(&f.id)
        .bind(&f.task_id)
        .bind(&f.name)
        .bind(&f.size)
        .bind(&f.abs_path)
        .bind(f.checked_at)
        .bind(f.missing));
    }

    tx.commit()
        .await
        .map_err(|e| format!("save_batch 提交事务失败: {e}"))?;
    Ok(())
}

/* ============================================================
   贴边与展开/收起 —— 几何状态机三状态
   collapsed 实际宽 20 / expanded 260 / detail 500，高度默认 400 可拖高保留。
   收起滑块期间窗口暂为 260 右移，结束原子缩到 20。
   ============================================================ */

/// 窗口所在显示器的工作区物理边界 (left, top, right, bottom) 与缩放。
/// 贴边按工作区右缘（rcWork），不按整屏：任务栏在右/下时旧版按整屏算，
/// 面板会被任务栏盖住或离边一截（“有时不靠边”）。缩放取窗口 DPI，
/// 多屏不同缩放时不借用主屏比例。Win32 失败才回退 Tauri monitor。
fn work_area(window: &WebviewWindow) -> (i32, i32, i32, i32, f64) {
    #[cfg(target_os = "windows")]
    unsafe {
        use windows_sys::Win32::Graphics::Gdi::{
            GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
        };
        use windows_sys::Win32::UI::HiDpi::{GetDpiForMonitor, GetDpiForWindow, MDT_EFFECTIVE_DPI};
        if let Ok(hwnd) = window.hwnd() {
            let h = hwnd.0 as *mut core::ffi::c_void;
            let mon = MonitorFromWindow(h, MONITOR_DEFAULTTONEAREST);
            let mut info: MONITORINFO = std::mem::zeroed();
            info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
            if !mon.is_null() && GetMonitorInfoW(mon, &mut info) != 0 {
                // 显示器有效 DPI 为准：远程切换后窗口 DPI 可能残留旧值
                let (mut dx, mut dy) = (0u32, 0u32);
                let _ = GetDpiForMonitor(mon, MDT_EFFECTIVE_DPI, &mut dx, &mut dy);
                let dpi = if dx > 0 { dx } else { GetDpiForWindow(h) };
                let scale = if dpi > 0 { dpi as f64 / 96.0 } else { window.scale_factor().unwrap_or(1.0) };
                let r = info.rcWork;
                return (r.left, r.top, r.right, r.bottom, scale);
            }
        }
    }
    let scale = window.scale_factor().unwrap_or(1.0);
    let m = window.current_monitor().ok().flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    match m {
        Some(m) => {
            let pos = m.position(); let s = m.size();
            (pos.x, pos.y, pos.x + s.width as i32, pos.y + s.height as i32, m.scale_factor())
        }
        None => (0, 0, 1920, 1080, scale),
    }
}

/// 窄条纵向位置持久化：app_data_dir/rail-pos.txt 存 0..1 比例（可移动区间内，
/// 0.5 = 居中默认）。存比例而非绝对 y：工作区高度/分辨率/任务栏变化后重新映射不丢位。
fn rail_ratio_path(window: &WebviewWindow) -> Option<std::path::PathBuf> {
    window.app_handle().path().app_data_dir().ok().map(|d| d.join("rail-pos.txt"))
}
fn rail_ratio(window: &WebviewWindow) -> f64 {
    if !RAIL_RATIO_LOADED.load(Ordering::SeqCst) {
        let r = rail_ratio_path(window)
            .and_then(|p| fs::read_to_string(p).ok())
            .and_then(|s| s.trim().parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v >= 0.0 && *v <= 1.0)
            .unwrap_or(0.5);
        RAIL_RATIO_BITS.store(r.to_bits(), Ordering::SeqCst);
        RAIL_RATIO_LOADED.store(true, Ordering::SeqCst);
    }
    f64::from_bits(RAIL_RATIO_BITS.load(Ordering::SeqCst))
}
fn save_rail_ratio(window: &WebviewWindow, ratio: f64) {
    let r = ratio.clamp(0.0, 1.0);
    RAIL_RATIO_BITS.store(r.to_bits(), Ordering::SeqCst);
    RAIL_RATIO_LOADED.store(true, Ordering::SeqCst);
    if let Some(p) = rail_ratio_path(window) {
        if let Some(dir) = p.parent() { let _ = fs::create_dir_all(dir); }
        let _ = fs::write(p, format!("{:.4}", r));
    }
}

/// 当前逻辑高度只认 LOGICAL_H（默认 400、仅用户拖高时更新）。
/// 禁止用 inner_size/scale_factor 反推：远程分辨率/DPI 跳变时两者
/// 曾不一致，反推把 400 压到下限 260 并写回，面板变近方形、
/// 340 高详情卡底边被窗口截成直角（2026-12-13 真机截图）。
fn current_logical_height() -> u32 {
    (LOGICAL_H.load(Ordering::SeqCst) as u32).clamp(MIN_H, MAX_H)
}

/// 看板大窗：居中于工作区，目标 1120×720，工作区不够（高缩放）
/// 时留 16px 边距钳制；region 全窗。不动 LOGICAL_H，关闭回贴边
/// 几何时面板高度原样恢复。前端只发 "board" 状态不发尺寸。
fn apply_board_state(window: &WebviewWindow) {
    let (wl, wt, wr, wb, scale) = work_area(window);
    let work_w = ((wr - wl) as f64 / scale).floor() as i32;
    let work_h = ((wb - wt) as f64 / scale).floor() as i32;
    let w = (BOARD_W as i32).min((work_w - 32).max(640));
    let h = (BOARD_H as i32).min((work_h - 32).max(420));
    let pw = (w as f64 * scale).round() as i32;
    let ph = (h as f64 * scale).round() as i32;
    let x = wl + ((wr - wl) - pw) / 2;
    let y = wt + ((wb - wt) - ph) / 2;
    let already = window.outer_position().map(|p| (p.x - x).abs() <= 1 && (p.y - y).abs() <= 1).unwrap_or(false)
        && window.inner_size().map(|s| (s.width as i32 - pw).abs() <= 1 && (s.height as i32 - ph).abs() <= 1).unwrap_or(false);
    if !already {
        move_resize_to(window, x, y, pw as u32, ph as u32);
    }
    apply_hit_region(window, BOARD_W, scale, pw, ph);
    assert_no_caption(window);
    refresh_material(window, WindowGeom::Board);
    CURRENT_GEOM.store(WindowGeom::Board.code(), Ordering::SeqCst);
    POSITIONED.store(true, Ordering::SeqCst);
}

/// 状态表唯一入口：按状态定宽、右缘贴屏、原子改尺寸+移位。
/// height=None 保留当前高度；Some 为用户拖高目标（钳制）。
fn apply_window_state(window: &WebviewWindow, geom: WindowGeom, height: Option<u32>) {
    if geom == WindowGeom::Board {
        /* 看板与贴边面板是同一个窗口：dock 常驻置顶，切到看板大窗时
           取消置顶，否则看板会盖在所有窗口之上；切回贴边状态再恢复。 */
        let _ = window.set_always_on_top(false);
        apply_board_state(window);
        return;
    }
    let _ = window.set_always_on_top(true);
    let (wl, wt, wr, wb, scale) = work_area(window);
    let w = DETAIL_TOTAL_W; // 窗口恒500，状态只改region命中区
    let max_h = (((wb - wt) as f64 / scale).floor() as u32).clamp(MIN_H, MAX_H);
    // 显式拖高才更新保存值；工作区临时变矮只钳制本次显示高，
    // 不写回 LOGICAL_H，显示恢复后自动回到原高（防 400→260 永久丢失）。
    let wanted_h = match height {
        Some(h) => { let h = h.clamp(MIN_H, MAX_H); LOGICAL_H.store(h as u64, Ordering::SeqCst); h }
        None => current_logical_height(),
    };
    let h = wanted_h.clamp(MIN_H, max_h);
    let pw = (w as f64 * scale).round() as i32;
    let ph = (h as f64 * scale).round() as i32;
    let free_x = FREE_X.load(Ordering::SeqCst);
    let x = if free_x > 0 && geom != WindowGeom::Collapsed {
        ((free_x - 1) as i32).clamp(wl - pw + 60, wr - 60)
    } else { wr - pw }; // 默认工作区右缘贴边，自由拖过后保留位置
    let lo = wt;
    let hi = (wb - ph).max(wt);
    /* 首次定位、或从看板回贴边：按保存的纵向比例落位（默认 0.5 居中）；
       其余保持当前 y（标题栏拖窗、窄条上下拖动都直接移动了窗口）。 */
    let from_board = WindowGeom::from_code(CURRENT_GEOM.load(Ordering::SeqCst)) == WindowGeom::Board;
    let free_y = FREE_Y.load(Ordering::SeqCst);
    let y = if free_y > 0 && geom != WindowGeom::Collapsed && !from_board {
        ((free_y - 1) as i32).clamp(lo, hi)
    } else if POSITIONED.load(Ordering::SeqCst) && !from_board {
        window.outer_position().map(|p| p.y).unwrap_or(lo + (hi - lo) / 2).clamp(lo, hi)
    } else {
        (lo as f64 + (hi - lo) as f64 * rail_ratio(window)).round() as i32
    };
    // 几何已到位就不重复 SetWindowPos：重复 resize 会让透明窗重绘闪一帧
    // （设置页 applyPanelWidth、详情切换等都会发同状态命令）。
    let already = window.outer_position().map(|p| (p.x - x).abs() <= 1 && (p.y - y).abs() <= 1).unwrap_or(false)
        && window.inner_size().map(|s| (s.width as i32 - pw).abs() <= 1 && (s.height as i32 - ph).abs() <= 1).unwrap_or(false);
    if !already {
        move_resize_to(window, x, y, pw as u32, ph as u32);
        // 回读校验：跨屏 DPI 变化时首帧可能按旧缩放落位，偏了就按新工作区重试一次
        let off = window.outer_position().map(|p| (p.x - x).abs() > 1 || (p.y - y).abs() > 1).unwrap_or(false);
        if off {
            let (wl2, wt2, wr2, wb2, scale2) = work_area(window);
            let _ = (wl2, wb2);
            let pw2 = (w as f64 * scale2).round() as i32;
            let ph2 = (h as f64 * scale2).round() as i32;
            move_resize_to(window, wr2 - pw2, y.clamp(wt2, (wb2 - ph2).max(wt2)), pw2 as u32, ph2 as u32);
        }
    }
    let _ = wl;
    apply_hit_region(window, geom.hit_width(), scale, pw, ph);
    assert_no_caption(window);
    refresh_material(window, geom);
    CURRENT_GEOM.store(geom.code(), Ordering::SeqCst);
    POSITIONED.store(true, Ordering::SeqCst);
}

/// 命中区 region：窗口恒500透明，region外点击穿透到桌面/下层窗口。
/// collapsed只留右20、expanded右260、detail全500。改region不resize不重绘。
fn apply_hit_region(window: &WebviewWindow, hit_w: u32, scale: f64, pw: i32, ph: i32) {
    #[cfg(target_os = "windows")]
    unsafe {
        use windows_sys::Win32::Graphics::Gdi::{CreateRectRgn, SetWindowRgn};
        if let Ok(hwnd) = window.hwnd() {
            let hw = hwnd.0 as *mut core::ffi::c_void;
            let hit_pw = ((hit_w as f64 * scale).round() as i32).clamp(1, pw);
            let rgn = CreateRectRgn(pw - hit_pw, 0, pw, ph);
            if !rgn.is_null() { SetWindowRgn(hw, rgn, 1); }
        }
    }
    #[cfg(not(target_os = "windows"))]
    { let _ = (window, hit_w, scale, pw, ph); }
}

/// 显示/DPI/工作区变化后按当前状态重新贴边（2026-12-13 真机：远程
/// 分辨率/DPI 变化后窗口停在旧物理坐标，面板滑出屏外只剩详情一条、
/// 或整窗不可见；此前无人监听变化）。纯 Win32 按 HWND 重算：
/// 工作区右缘 - 500*scale，逻辑高保留，region 按当前状态重设。
#[cfg(target_os = "windows")]
fn reapply_from_hwnd(hwnd: *mut core::ffi::c_void) {
    unsafe {
        use windows_sys::Win32::Graphics::Gdi::{
            CreateRectRgn, GetMonitorInfoW, MonitorFromWindow, SetWindowRgn, MONITORINFO,
            MONITOR_DEFAULTTONEAREST,
        };
        use windows_sys::Win32::UI::HiDpi::{GetDpiForMonitor, GetDpiForWindow, MDT_EFFECTIVE_DPI};
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetWindowRect, SetWindowPos, SWP_NOACTIVATE, SWP_NOCOPYBITS, SWP_NOZORDER,
        };
        let mon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        let mut info: MONITORINFO = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        if mon.is_null() || GetMonitorInfoW(mon, &mut info) == 0 { return; }
        let (mut dx, mut dy) = (0u32, 0u32);
        let _ = GetDpiForMonitor(mon, MDT_EFFECTIVE_DPI, &mut dx, &mut dy);
        let dpi = if dx > 0 { dx } else { GetDpiForWindow(hwnd) };
        let scale = if dpi > 0 { dpi as f64 / 96.0 } else { 1.0 };
        let work = info.rcWork;
        if WindowGeom::from_code(CURRENT_GEOM.load(Ordering::SeqCst)) == WindowGeom::Board {
            // 看板大窗：显示变化后按新工作区重新居中钳制，不贴右缘
            let work_w = ((work.right - work.left) as f64 / scale).floor() as i32;
            let work_h = ((work.bottom - work.top) as f64 / scale).floor() as i32;
            let bw = (BOARD_W as i32).min((work_w - 32).max(640));
            let bh = (BOARD_H as i32).min((work_h - 32).max(420));
            let bpw = (bw as f64 * scale).round() as i32;
            let bph = (bh as f64 * scale).round() as i32;
            SetWindowPos(hwnd, std::ptr::null_mut(),
                work.left + ((work.right - work.left) - bpw) / 2,
                work.top + ((work.bottom - work.top) - bph) / 2,
                bpw, bph, SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOCOPYBITS);
            let rgn = CreateRectRgn(0, 0, bpw, bph);
            if !rgn.is_null() { SetWindowRgn(hwnd, rgn, 1); }
            return;
        }
        let pw = (DETAIL_TOTAL_W as f64 * scale).round() as i32;
        let max_ph = (work.bottom - work.top).max(1);
        let ph = ((LOGICAL_H.load(Ordering::SeqCst) as f64 * scale).round() as i32)
            .clamp((MIN_H as f64 * scale).round() as i32, max_ph);
        let mut cur: windows_sys::Win32::Foundation::RECT = std::mem::zeroed();
        let y = if GetWindowRect(hwnd, &mut cur) != 0 {
            cur.top.clamp(work.top, (work.bottom - ph).max(work.top))
        } else { work.top + ((work.bottom - work.top) - ph) / 2 };
        SetWindowPos(hwnd, std::ptr::null_mut(), work.right - pw, y, pw, ph,
            SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOCOPYBITS);
        let geom = WindowGeom::from_code(CURRENT_GEOM.load(Ordering::SeqCst));
        let hit_pw = ((geom.hit_width() as f64 * scale).round() as i32).clamp(1, pw);
        let rgn = CreateRectRgn(pw - hit_pw, 0, pw, ph);
        if !rgn.is_null() { SetWindowRgn(hwnd, rgn, 1); }
        log_line!(&format!("[dock] reapply display change -> x={} {}x{} scale={}", work.right - pw, pw, ph, scale));
    }
}

fn apply_collapsed(window: &WebviewWindow) {
    apply_window_state(window, WindowGeom::Collapsed, None);
}

fn apply_expanded(window: &WebviewWindow) {
    // 快捷键/托盘唤出时若详情开着，保持 detail 宽，不把浮卡挤掉。
    let cur = WindowGeom::from_code(CURRENT_GEOM.load(Ordering::SeqCst));
    let geom = if cur == WindowGeom::Detail || cur == WindowGeom::Board {
        cur
    } else { WindowGeom::Expanded };
    apply_window_state(window, geom, None);
}


/// 原子改尺寸+移位：一次 SetWindowPos 同时改尺寸与位置。
/// SWP_NOCOPYBITS 丢弃旧客户区位图，防 resize 时 Windows 搬移旧像素
/// 造成残影/闪烁；透明窗靠 WebView2 重绘新帧。
fn move_resize_to(window: &WebviewWindow, x: i32, y: i32, w: u32, h: u32) {
    #[cfg(target_os = "windows")]
    unsafe {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            SetWindowPos, SWP_NOACTIVATE, SWP_NOCOPYBITS, SWP_NOZORDER,
        };
        if let Ok(hwnd) = window.hwnd() {
            let hw = hwnd.0 as *mut core::ffi::c_void;
            let ok = SetWindowPos(hw, std::ptr::null_mut(), x, y, w as i32, h as i32,
                SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOCOPYBITS);
            log_line!(&format!("[move_resize] -> ({},{}) {}x{} ok={}", x, y, w, h, ok));
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = window.set_size(tauri::PhysicalSize::new(w, h));
        let _ = window.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(x, y)));
    }
}

/* 收起不再逐帧移窗：前端面板纯 transform 滑出后，一次 set_window_state
   缩到 20（2026-12-12 真机修复，旧 collapse_slide 线程 sleep(16) 移窗
   与 CSS 位移双重运动且不对齐 vsync，是卡顿/闪烁主因，已删除）。 */

/* 展开 / 收起 / 详情统一走 set_window_state 状态命令。 */

/* 移出收起已由产品决策取消：改用托盘隐藏。
   原 schedule_collapse 命令前端从未调用，删除以免误导。 */

/* ---------- 窗口状态命令：前端只发状态，宽度查状态表 ---------- */

/// 前端唯一几何入口。state: "collapsed" | "expanded" | "detail" | "board"；
/// height 仅用户拖高时传，Rust 钳制 260..=900。宽度不接受前端数值，
/// 杜绝 JS/Rust 两边各算尺寸的漂移（旧 resize_panel 已删）。
#[tauri::command]
fn set_window_state(window: WebviewWindow, state: String, height: Option<u32>) -> Result<(), String> {
    apply_window_state(&window, WindowGeom::parse(&state)?, height);
    Ok(())
}

/// 窄条拖动（收起态）：dy 为本次指针移动量（CSS px，正向下）。
/// 只改纵向位置（尺寸不变、右缘仍贴屏），夹在当前显示器工作区内；
/// commit=true 时把当前位置换算成比例落盘。不改命中区、不触发重绘 resize。
#[tauri::command]
fn move_rail(window: WebviewWindow, dy: f64, commit: bool) -> Result<(), String> {
    let (_wl, wt, _wr, wb, scale) = work_area(&window);
    let ph = window.inner_size().map(|s| s.height as i32).unwrap_or(0);
    let lo = wt;
    let hi = (wb - ph).max(wt);
    let cur = window.outer_position().map(|p| p.y).unwrap_or(lo);
    let step = if dy.is_finite() { (dy * scale).round() as i32 } else { 0 };
    let y = (cur + step).clamp(lo, hi);
    if y != cur {
        #[cfg(target_os = "windows")]
        unsafe {
            use windows_sys::Win32::UI::WindowsAndMessaging::{
                SetWindowPos, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER,
            };
            if let Ok(hwnd) = window.hwnd() {
                let h = hwnd.0 as *mut core::ffi::c_void;
                let x = window.outer_position().map(|p| p.x).unwrap_or(0);
                SetWindowPos(h, std::ptr::null_mut(), x, y, 0, 0,
                    SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            let x = window.outer_position().map(|p| p.x).unwrap_or(0);
            let _ = window.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(x, y)));
        }
        POSITIONED.store(true, Ordering::SeqCst);
    }
    if commit && CURRENT_GEOM.load(Ordering::SeqCst) == WindowGeom::Collapsed.code() {
        let ratio = if hi > lo { (y - lo) as f64 / (hi - lo) as f64 } else { 0.5 };
        save_rail_ratio(&window, ratio);
    }
    Ok(())
}

/// 全屏任意拖动：面板/看板空白区拖动整窗到屏幕任意位置（dx/dy CSS px）。
/// 位置保留在 FREE_X/FREE_Y，后续状态切换不弹回右缘；收起态仍贴边。
#[tauri::command]
fn move_window_free(window: WebviewWindow, dx: f64, dy: f64) -> Result<(), String> {
    let (wl, wt, wr, wb, scale) = work_area(&window);
    let size = window.inner_size().map_err(|e| e.to_string())?;
    let pos = window.outer_position().map_err(|e| e.to_string())?;
    let nx = (pos.x + (dx * scale).round() as i32).clamp(wl - size.width as i32 + 60, wr - 60);
    let ny = (pos.y + (dy * scale).round() as i32).clamp(wt, (wb - 40).max(wt));
    FREE_X.store((nx + 1).max(1) as u64, Ordering::SeqCst);
    FREE_Y.store((ny + 1).max(1) as u64, Ordering::SeqCst);
    window.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(nx, ny)))
        .map_err(|e| e.to_string())?;
    POSITIONED.store(true, Ordering::SeqCst);
    Ok(())
}

/// 切换窗口的显示/隐藏（托盘菜单用，前端也可调用）
#[tauri::command]
fn toggle_visible(window: WebviewWindow) -> Result<bool, String> {
    match window.is_visible() {
        Ok(true) => { let _ = window.hide(); Ok(false) }
        _ => {
            let _ = window.show();
            let geom = WindowGeom::from_code(CURRENT_GEOM.load(Ordering::SeqCst));
            apply_window_state(&window, geom, None);
            Ok(true)
        }
    }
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
                        apply_expanded(&w);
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
                    apply_expanded(&w);
                    let _ = w.set_focus();
                }
            }
        })
        .build(app)?;

    Ok(())
}


/// 标题白条根治（2026-12-12 真机偶闪「贴边待办」caption 条）：
/// 单清 WS_CAPTION 不够——tao/DWM 在 show/focus/region 变化时会
/// 重绘非客户区。四层一起锁：①样式位清 CAPTION 等并保 WS_POPUP
/// （被重加时在每次几何命令后复检）；②DWM 禁 NC 渲染
/// （DWMWA_NCRENDERING_POLICY=DISABLED）+ 禁 DWM 过渡动画；
/// ③子类吞 WM_NCCALCSIZE/WM_NCPAINT/WM_NCACTIVATE，客户区=整窗；
/// ④窗口创建时 visible:false，样式落定后才 show，首帧无白条。
#[cfg(target_os = "windows")]
unsafe extern "system" fn nc_kill_proc(
    hwnd: *mut core::ffi::c_void, msg: u32, wparam: usize, lparam: isize,
    _id: usize, _data: usize,
) -> isize {
    use windows_sys::Win32::UI::Shell::DefSubclassProc;
    match msg {
        // WM_DISPLAYCHANGE / WM_DPICHANGED / WM_SETTINGCHANGE(SPI_SETWORKAREA)：
        // 立即重贴边一次，350ms 后再补一次（变化刚发生时工作区/DPI 可能未落定）
        0x007E | 0x02E0 => {
            reapply_from_hwnd(hwnd);
            let h = hwnd as usize;
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(350));
                reapply_from_hwnd(h as *mut core::ffi::c_void);
            });
            DefSubclassProc(hwnd, msg, wparam, lparam)
        }
        0x001A if wparam == 0x002F => {
            reapply_from_hwnd(hwnd);
            DefSubclassProc(hwnd, msg, wparam, lparam)
        }
        0x0083 => 0, /* WM_NCCALCSIZE：客户区占满整窗，无标题区 */
        0x0085 => 0, /* WM_NCPAINT：不画非客户区 */
        0x0086 => 1, /* WM_NCACTIVATE：允许激活但不重绘标题 */
        _ => DefSubclassProc(hwnd, msg, wparam, lparam),
    }
}

fn assert_no_caption(window: &WebviewWindow) {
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
            let caption_bits = 0x00C00000 | 0x00040000 | 0x00080000 | 0x00020000 | 0x00010000;
            if old & caption_bits != 0 || old & (WS_POPUP as i32) == 0 {
                let new_style = (old & !caption_bits) | (WS_POPUP as i32);
                SetWindowLongW(h, GWL_STYLE, new_style);
                SetWindowPos(h, std::ptr::null_mut(), 0, 0, 0, 0,
                    SWP_FRAMECHANGED | SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOMOVE | SWP_NOSIZE);
                log_line!(&format!("[dock] caption bits re-cleared 0x{:08X}", old));
            }
        }
    }
}

fn install_nc_kill(window: &WebviewWindow) {
    #[cfg(target_os = "windows")]
    unsafe {
        use windows_sys::Win32::Graphics::Dwm::DwmSetWindowAttribute;
        use windows_sys::Win32::UI::Shell::SetWindowSubclass;
        if let Ok(hwnd) = window.hwnd() {
            let h = hwnd.0 as *mut core::ffi::c_void;
            // DWMWA_NCRENDERING_POLICY(2) = DWMNCRP_DISABLED(1)
            let disabled: i32 = 1;
            let _ = DwmSetWindowAttribute(h, 2, &disabled as *const i32 as *const core::ffi::c_void, 4);
            // DWMWA_TRANSITIONS_FORCEDISABLED(3) = TRUE：show/hide 无 DWM 淡入闪帧
            let no_trans: i32 = 1;
            let _ = DwmSetWindowAttribute(h, 3, &no_trans as *const i32 as *const core::ffi::c_void, 4);
            let _ = SetWindowSubclass(h, Some(nc_kill_proc), 1, 0);
        }
    }
}

static DOCK_READY: AtomicBool = AtomicBool::new(false);
static POSITIONED: AtomicBool = AtomicBool::new(false); /* 首次定位后保留用户拖过的纵向位置 */
static MATERIAL_GLASS: AtomicBool = AtomicBool::new(true);
static MATERIAL_DARK: AtomicBool = AtomicBool::new(false);
static FREE_X: AtomicU64 = AtomicU64::new(0); /* 自由拖动位置（物理坐标+1编码，0=未拖过贴右缘） */
static FREE_Y: AtomicU64 = AtomicU64::new(0);

/// 单一初始化路径：置顶 + 去标题栏（WS_POPUP）+ 贴边 + 建托盘。
/// app.run 循环“首次拿到窗口”时和前端 init_dock 都走这里，
/// AtomicBool 保证托盘只建一次、样式只改一次。
/// 注意：直接改窗口样式是因为配置里的 decorations:false 在本机没有生效，
/// 窗口仍带 WS_CAPTION，导致被系统强制最小宽度 135px；
/// 样式改完再贴边，此时不再受最小宽度限制。
fn ensure_dock_ready(app: &AppHandle, window: &WebviewWindow) {
    if DOCK_READY.swap(true, Ordering::SeqCst) {
        log_line!("[dock] already ready, skip");
        return;
    }
    log_line!("[dock] first init");

    let _ = window.set_always_on_top(true);
    assert_no_caption(window);
    install_nc_kill(window);

    apply_collapsed(window);
    /* 创建时 visible:false 防首帧标题白条；样式/region 落定后才 show */
    let _ = window.show();
    log_line!("[dock] positioned");

    if let Err(e) = build_tray(app) {
        log_line!(&format!("[dock] tray failed: {}", e));
    }
    log_line!("[dock] done");
}

/* ============================================================
   入口
   ============================================================ */
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    migrate_legacy_data();
    log_line!("[run] start");

    /* 这台机器上 setup 回调未被执行（实测 8 轮，含最小配置），
       所以不依赖 setup：初始位置/尺寸交给 tauri.conf.json，
       托盘通过 on_window_event 首次就绪时创建。 */
    let app = tauri::Builder::default()
        /* 单实例：第二个进程启动时唤起已有主窗口后退出，防多开重叠。
           --mcp/--install-cli 在 main.rs 已提前返回，不进这里，不被拦截。 */
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_sql::Builder::default().build())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![
            stat_file,
            write_text_file,
            read_text_file,
            webdav_request,
            git_sync,
            lan::lan_server_start,
            lan::lan_set_local_snapshot,
            lan::lan_host_begin,
            lan::lan_find_hosts,
            lan::lan_pair,
            lan::lan_poll,
            lan::lan_fetch,
            lan::lan_push,
            write_backup,
            list_backups,
            read_backup,
            save_batch,
            reveal_in_folder,
            open_parent_folder,
            set_window_state,
            move_rail,
            move_window_free,
            set_material,
            toggle_visible,
            show_panel,
            init_dock,
            mcp_config_text,
            mcp_install::mcp_install_clients,
            mcp_install::mcp_install_cli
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
                tauri::WindowEvent::ScaleFactorChanged { .. } => {
                    if let Some(w) = window.app_handle().get_webview_window("main") {
                        let geom = WindowGeom::from_code(CURRENT_GEOM.load(Ordering::SeqCst));
                        apply_window_state(&w, geom, None);
                    }
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("build failed");

    log_line!("[run] built, entering loop");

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
    log_line!("[run] loop exited");
}

/// 显示并聚焦主窗口（全局快捷键唤出用）：窗口可能被托盘隐藏，
/// 先 show + set_focus，再贴右缘展开位；前端收到快捷键事件后
/// 同步 openState 并打开添加栏聚焦输入框。
#[tauri::command]
fn show_panel(window: WebviewWindow) -> Result<(), String> {
    assert_no_caption(&window);
    let _ = window.set_always_on_top(true);
    let _ = window.show();
    apply_expanded(&window);
    let _ = window.set_focus();
    Ok(())
}

/// 设置页「复制 MCP 接入配置」：当前 exe 路径 + --mcp 的 JSON。
#[tauri::command]
fn mcp_config_text() -> String {
    mcp::config_text()
}

/// Windows 真实系统 build 号（RtlGetVersion 不受 GetVersionExW 的兼容性垫片影响）。
#[cfg(target_os = "windows")]
fn windows_build_number() -> u32 {
    #[repr(C)]
    struct OsVersionInfoW {
        size: u32,
        major: u32,
        minor: u32,
        build: u32,
        platform: u32,
        csd: [u16; 128],
    }
    #[link(name = "ntdll")]
    extern "system" {
        fn RtlGetVersion(info: *mut OsVersionInfoW) -> i32;
    }
    let mut v = OsVersionInfoW {
        size: std::mem::size_of::<OsVersionInfoW>() as u32,
        major: 0,
        minor: 0,
        build: 0,
        platform: 0,
        csd: [0; 128],
    };
    unsafe { RtlGetVersion(&mut v); }
    v.build
}

/// 材质切换（用户 2026-12-14 定：A+C，默认 A 原生亚克力，失败回落 C 预烘焙）。
/// mode = "glass" | "solid"；dark 仅影响亚克力着色。
/// 返回实际生效材质："acrylic" | "baked" | "solid"，前端据此挂 mat-* 类。
/// 仅 Windows 11（build >= 22000，DWM 系统 backdrop）尝试亚克力：Windows 10 的
/// SWCA 亚克力叠在 transparent WebView2 上会把整窗画成死灰（2026-12-15 实机卡死），
/// 因此 Win10 一律回落 baked（预烘焙玻璃）。远程桌面会话（SM_REMOTESESSION）同理。
/// apply_acrylic 报错同样回落 baked。
/// Win11 灰块修复：整窗亚克力与 SetWindowRgn 裁剪不合时，DWM 会把
/// 面板外/看板边距区域画成大灰块。故亚克力只在展开/详情态生效
/// （面板占满命中区），收起窄条与看板大窗一律清除、回落预烘焙玻璃。
fn refresh_material(window: &WebviewWindow, geom: WindowGeom) {
    #[cfg(target_os = "windows")]
    {
        if !MATERIAL_GLASS.load(Ordering::SeqCst) { return; }
        match geom {
            WindowGeom::Expanded | WindowGeom::Detail => {
                use windows_sys::Win32::UI::WindowsAndMessaging::GetSystemMetrics;
                let remote = unsafe { GetSystemMetrics(0x1000) } != 0;
                if !remote && windows_build_number() >= 22000 {
                    let tint: (u8, u8, u8, u8) = if MATERIAL_DARK.load(Ordering::SeqCst) {
                        (22, 22, 26, 168)
                    } else { (246, 247, 250, 158) };
                    let _ = window_vibrancy::apply_acrylic(window, Some(tint));
                    return;
                }
                let _ = window_vibrancy::clear_acrylic(window);
            }
            WindowGeom::Collapsed | WindowGeom::Board => {
                let _ = window_vibrancy::clear_acrylic(window);
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    { let _ = (window, geom); }
}

#[tauri::command]
fn set_material(window: WebviewWindow, mode: String, dark: bool) -> String {
    MATERIAL_GLASS.store(mode != "solid", Ordering::SeqCst);
    MATERIAL_DARK.store(dark, Ordering::SeqCst);
    if mode == "solid" {
        #[cfg(target_os = "windows")]
        {
            let _ = window_vibrancy::clear_acrylic(&window);
        }
        return "solid".into();
    }
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::GetSystemMetrics;
        const SM_REMOTESESSION: i32 = 0x1000;
        let remote = unsafe { GetSystemMetrics(SM_REMOTESESSION) } != 0;
        if !remote && windows_build_number() >= 22000 {
            // 日间浅白罩 / 夜间深灰罩（ARGB，alpha 越低越透）
            let tint: (u8, u8, u8, u8) = if dark { (22, 22, 26, 168) } else { (246, 247, 250, 158) };
            if window_vibrancy::apply_acrylic(&window, Some(tint)).is_ok() {
                return "acrylic".into();
            }
        }
        let _ = window_vibrancy::clear_acrylic(&window);
        return "baked".into();
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, dark);
        "baked".into()
    }
}

/// 前端就绪后调用：补齐 setup 里本该做的事（置顶、托盘、初始贴边）。
/// 幂等入口：实际工作走 ensure_dock_ready，重复调用不会重建托盘、不会重复改样式。
#[tauri::command]
fn init_dock(app: AppHandle) -> Result<(), String> {
    log_line!("[init_dock] called");
    let window = app
        .get_webview_window("main")
        .ok_or("main window not found")?;

    ensure_dock_ready(&app, &window);
    log_line!("[init_dock] done");

    Ok(())
}

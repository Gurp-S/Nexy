/* ============================================================
   Nexy MCP（2026-12-13 用户拍板）：单工具 nexy，action 区分
   list/add/complete/update。同一个 exe 加 --mcp 即 stdio 服务，
   直连面板同一份 SQLite（app_config_dir/nexy.db），不另装
   任何东西。完成写 completed_by='agent'（蓝勾），重复任务完成
   同样生成下一条；无删除，防 Agent 误删。
   写库事务内同步 bump settings.mcp_rev，面板轮询到变化自动
   重载（settings-data.js startMcpWatch），不用重启。
   协议：MCP stdio = 逐行 JSON-RPC 2.0（NDJSON）。
   stdout 只出协议帧，诊断一律走 stderr。
   ============================================================ */

use serde_json::{json, Value};
use sqlx::sqlite::{SqliteConnectOptions, SqliteConnection};
use sqlx::{Connection, Row};
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

pub const TOOL_DESCRIPTION: &str = "用户的 Nexy 待办。改任务前先 list 拿 id，不要猜 id；只有真正做完才 complete。无删除。update 只传要改的字段，note 是追加不是覆盖。";

pub fn tool_json() -> Value {
    json!({
        "name": "nexy",
        "description": TOOL_DESCRIPTION,
        "inputSchema": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "action": {"type": "string", "enum": ["list", "add", "complete", "update"]},
                "id": {"type": "string", "description": "complete/update 必填，来自 list"},
                "title": {"type": "string", "description": "add 必填；update 改标题"},
                "query": {"type": "string", "description": "list 按标题/备注搜索"},
                "group": {"type": "string", "description": "分组名；list 过滤，add/update 归组。不存在时报错并列出现有分组，不自动建组"},
                "due": {"type": ["string", "null"], "description": "YYYY-MM-DD；null 清除日期"},
                "start": {"type": ["string", "null"], "description": "开始日 YYYY-MM-DD；未来日期前不进智能列表，null 清除"},
                "snooze": {"type": ["string", "null"], "description": "暂缓至 YYYY-MM-DD；未来日期前不打扰，null 清除"},
                "priority": {"type": "string", "enum": ["high", "medium", "low"]},
                "repeat": {"type": "string", "description": "none | daily | weekly | weekly:1,2,3,4,5（ISO 周一=1..周日=7，工作日）| monthly | monthly:31（锚日 29/30/31）；可带 done: 前缀表示按完成日锚定，如 done:weekly"},
                "status": {"type": "string", "enum": ["pending", "ongoing"], "description": "完成只能走 complete"},
                "note": {"type": "string", "description": "add 初始备注；update 追加一行，不覆盖"},
                "include_done": {"type": "boolean", "default": false},
                "limit": {"type": "integer", "minimum": 1, "maximum": 50, "default": 20}
            },
            "required": ["action"]
        }
    })
}

/// 设置页「复制接入配置」：当前 exe 路径 + --mcp，粘到 MCP 客户端即可。
pub fn config_text() -> String {
    let exe = std::env::current_exe()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| "nexy.exe".into());
    serde_json::to_string_pretty(&json!({
        "mcpServers": { "nexy": { "command": exe, "args": ["--mcp"] } }
    }))
    .unwrap_or_default()
}

/* ---------------- 日期（无 chrono，手写 civil 换算） ---------------- */

type Date = (i64, u32, u32); // (年, 月, 日)

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = ((m + 9) % 12) as i64;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

fn civil_from_days(z: i64) -> Date {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn parse_date(s: &str) -> Option<Date> {
    let p: Vec<&str> = s.split('-').collect();
    if p.len() != 3 {
        return None;
    }
    let y: i64 = p[0].parse().ok()?;
    let m: u32 = p[1].parse().ok()?;
    let d: u32 = p[2].parse().ok()?;
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    // 往返校验挡住 2026-02-31 这类不存在的日期
    if civil_from_days(days_from_civil(y, m, d)) != (y, m, d) {
        return None;
    }
    Some((y, m, d))
}

fn fmt_date((y, m, d): Date) -> String {
    format!("{y:04}-{m:02}-{d:02}")
}

fn add_days(date: Date, n: i64) -> Date {
    civil_from_days(days_from_civil(date.0, date.1, date.2) + n)
}

fn add_months_day((y, m, _): Date, months: i64, day: u32) -> Date {
    let total = y * 12 + (m as i64 - 1) + months;
    let ny = total.div_euclid(12);
    let nm = (total.rem_euclid(12) + 1) as u32;
    // 下月 1 号减一天 = 本月最后一天，月末钳制（1/31 -> 2/28）
    let last = add_days((ny, nm, 1), 32);
    let last_day = add_days((last.0, last.1, 1), -1).2;
    (ny, nm, day.min(last_day))
}

/// repeat 编码（与前端 capture-parse.js repeatParts 同口径）：
/// '' 不重复；daily | weekly | weekly:1,3,5（ISO 周一=1..周日=7）
/// | monthly | monthly:29/30/31（锚日，仅 ≥29 编码，防月末钳制
/// 后锚日丢失：1/31 -> 2/28 -> 3/31）；done: 前缀 = 按完成日锚定。
#[derive(Clone, PartialEq, Eq, Debug)]
struct RepeatParts {
    done: bool,
    base: &'static str,
    days: Option<Vec<u32>>,
    anchor: u32,
}

fn repeat_parts(v: &str) -> Option<RepeatParts> {
    let s = v.trim();
    let (done, s) = match s.strip_prefix("done:") {
        Some(rest) => (true, rest),
        None => (false, s),
    };
    let (base, suffix) = match s.split_once(':') {
        Some((b, rest)) => (b, Some(rest)),
        None => (s, None),
    };
    let base: &'static str = match base {
        "daily" => "daily",
        "weekly" => "weekly",
        "monthly" => "monthly",
        _ => return None,
    };
    let mut days = None;
    let mut anchor = 0;
    if let Some(suffix) = suffix {
        match base {
            "weekly" => {
                let mut ds: Vec<u32> = Vec::new();
                for part in suffix.split(',') {
                    let d: u32 = part.parse().ok()?;
                    if !(1..=7).contains(&d) {
                        return None;
                    }
                    if !ds.contains(&d) {
                        ds.push(d);
                    }
                }
                if ds.is_empty() {
                    return None;
                }
                ds.sort_unstable();
                days = Some(ds);
            }
            "monthly" => {
                let n: u32 = suffix.parse().ok()?;
                if !(1..=31).contains(&n) {
                    return None;
                }
                if n >= 29 {
                    anchor = n;
                }
            }
            _ => return None,
        }
    }
    Some(RepeatParts { done, base, days, anchor })
}

fn encode_repeat(p: &RepeatParts) -> String {
    let mut out = String::new();
    if p.done {
        out.push_str("done:");
    }
    out.push_str(p.base);
    if let Some(days) = &p.days {
        out.push(':');
        out.push_str(&days.iter().map(|d| d.to_string()).collect::<Vec<_>>().join(","));
    }
    if p.anchor > 0 {
        out.push_str(&format!(":{}", p.anchor));
    }
    out
}

/// 规范化：合法编码返回规范串（周几去重排序、monthly 小锚日归
/// plain），非法返回空串。入参校验走 repeat_value（非法报错），
/// 这里给库里已有值/生成下一条用。
fn normalize_repeat(v: &str) -> String {
    repeat_parts(v).map(|p| encode_repeat(&p)).unwrap_or_default()
}

/// 按锚日编码 monthly：anchor_day≥29 编 monthly:29/30/31，否则
/// plain monthly；非 monthly 原样规范化（与前端 encodeMonthlyRepeat
/// 同口径，生成下一条/改 due/新增共用）。
fn encode_monthly_repeat(repeat: &str, anchor_day: u32) -> String {
    let Some(p) = repeat_parts(repeat) else { return String::new() };
    if p.base != "monthly" {
        return encode_repeat(&p);
    }
    let anchor = if (29..=31).contains(&anchor_day) { anchor_day } else { 0 };
    encode_repeat(&RepeatParts { anchor, ..p })
}

/// ISO 星期：周一=1..周日=7（1970-01-01 是周四）
fn weekday_iso(date: Date) -> u32 {
    let z = days_from_civil(date.0, date.1, date.2);
    ((z + 3).rem_euclid(7) + 1) as u32
}

fn repeat_advance(date: Date, p: &RepeatParts) -> Date {
    match p.base {
        "daily" => add_days(date, 1),
        "weekly" => match &p.days {
            Some(days) => {
                for i in 1..=7 {
                    let cand = add_days(date, i);
                    if days.contains(&weekday_iso(cand)) {
                        return cand;
                    }
                }
                add_days(date, 7)
            }
            None => add_days(date, 7),
        },
        // 编码锚日优先：2/28 仍记得锚 31，下月回 3/31
        _ => add_months_day(date, 1, if p.anchor > 0 { p.anchor } else { date.2 }),
    }
}

/// 与前端 capture-parse.js nextRepeatDue 同口径：按锚点推一档，
/// 默认锚定逾期多轮跳到下一个未来日期（>今天）不补账且不丢锚日，
/// done: 锚定从今天起算，无 due 以今天为锚。
fn next_repeat_due(due: &str, repeat: &str, today: Date) -> String {
    let Some(p) = repeat_parts(repeat) else { return String::new() };
    let anchor = if p.done { today } else { parse_date(due).unwrap_or(today) };
    let mut cand = repeat_advance(anchor, &p);
    while cand <= today {
        cand = repeat_advance(cand, &p);
    }
    fmt_date(cand)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn today_local() -> Date {
    civil_from_days((now_ms() + local_offset_ms()).div_euclid(86_400_000))
}

/// 本地时区相对 UTC 的偏移毫秒（提醒基准 = 到期日本地 9:00，与前端一致）
#[cfg(windows)]
fn local_offset_ms() -> i64 {
    unsafe {
        let mut tzi: windows_sys::Win32::System::Time::TIME_ZONE_INFORMATION =
            std::mem::zeroed();
        let kind = windows_sys::Win32::System::Time::GetTimeZoneInformation(&mut tzi);
        // UTC = local + Bias；夏令时再叠 DaylightBias，标准时叠 StandardBias
        let extra = if kind == 2 {
            tzi.DaylightBias
        } else {
            tzi.StandardBias
        };
        -((tzi.Bias + extra) as i64) * 60_000
    }
}

#[cfg(not(windows))]
fn local_offset_ms() -> i64 {
    0
}

fn remind_base_ms(due: &str) -> i64 {
    let date = parse_date(due).unwrap_or_else(today_local);
    days_from_civil(date.0, date.1, date.2) * 86_400_000 + 9 * 3_600_000 - local_offset_ms()
}

/* ---------------- 数据库 ---------------- */

fn db_path() -> PathBuf {
    if let Ok(p) = std::env::var("NEXY_DB") {
        if !p.trim().is_empty() {
            return PathBuf::from(p);
        }
    }
    // 与 tauri-plugin-sql / save_batch 同一文件：app_config_dir/nexy.db
    // Windows app_config_dir = %APPDATA%\com.nexy.dock
    // MCP 可能比面板先启动：先跑旧名迁移，保证直连的是迁移后的库。
    crate::migrate_legacy_data();
    if let Some(base) = crate::config_base_dir() {
        return base.join("com.nexy.dock").join("nexy.db");
    }
    PathBuf::from(".").join("com.nexy.dock").join("nexy.db")
}

const SCHEMA: &[&str] = &[
    "CREATE TABLE IF NOT EXISTS groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, sort INTEGER NOT NULL DEFAULT 0, fixed INTEGER NOT NULL DEFAULT 0)",
    "CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, gid TEXT NOT NULL, title TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', done INTEGER NOT NULL DEFAULT 0, sort INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0, due TEXT NOT NULL DEFAULT '', priority INTEGER NOT NULL DEFAULT 2, completed_at INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL DEFAULT 'user', preview TEXT NOT NULL DEFAULT '', agent_session TEXT NOT NULL DEFAULT '', subtasks TEXT NOT NULL DEFAULT '[]', sequential INTEGER NOT NULL DEFAULT 0, views INTEGER NOT NULL DEFAULT 0, novelty_bonus INTEGER NOT NULL DEFAULT 0, remind_at INTEGER NOT NULL DEFAULT 0, reminded_at INTEGER NOT NULL DEFAULT 0, completed_by TEXT NOT NULL DEFAULT 'human', repeat TEXT NOT NULL DEFAULT '', start_at TEXT NOT NULL DEFAULT '', snooze_until TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '[]', updated_at INTEGER NOT NULL DEFAULT 0)",
    "CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, name TEXT NOT NULL, size TEXT NOT NULL DEFAULT '', abs_path TEXT NOT NULL DEFAULT '', checked_at INTEGER NOT NULL DEFAULT 0, missing INTEGER NOT NULL DEFAULT 0)",
    "CREATE INDEX IF NOT EXISTS idx_tasks_gid ON tasks(gid)",
    "CREATE INDEX IF NOT EXISTS idx_files_task ON files(task_id)",
    "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '')",
];

/// 旧库补列（与前端 store.js migrateTasks 同口径，幂等）
const TASK_COLUMNS: &[(&str, &str)] = &[
    ("due", "ALTER TABLE tasks ADD COLUMN due TEXT NOT NULL DEFAULT ''"),
    ("priority", "ALTER TABLE tasks ADD COLUMN priority INTEGER NOT NULL DEFAULT 2"),
    ("completed_at", "ALTER TABLE tasks ADD COLUMN completed_at INTEGER NOT NULL DEFAULT 0"),
    ("subtasks", "ALTER TABLE tasks ADD COLUMN subtasks TEXT NOT NULL DEFAULT '[]'"),
    ("sequential", "ALTER TABLE tasks ADD COLUMN sequential INTEGER NOT NULL DEFAULT 0"),
    ("views", "ALTER TABLE tasks ADD COLUMN views INTEGER NOT NULL DEFAULT 0"),
    ("novelty_bonus", "ALTER TABLE tasks ADD COLUMN novelty_bonus INTEGER NOT NULL DEFAULT 0"),
    ("remind_at", "ALTER TABLE tasks ADD COLUMN remind_at INTEGER NOT NULL DEFAULT 0"),
    ("reminded_at", "ALTER TABLE tasks ADD COLUMN reminded_at INTEGER NOT NULL DEFAULT 0"),
    ("completed_by", "ALTER TABLE tasks ADD COLUMN completed_by TEXT NOT NULL DEFAULT 'human'"),
    ("repeat", "ALTER TABLE tasks ADD COLUMN repeat TEXT NOT NULL DEFAULT ''"),
    ("updated_at", "ALTER TABLE tasks ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0"),
    ("start_at", "ALTER TABLE tasks ADD COLUMN start_at TEXT NOT NULL DEFAULT ''"),
    ("tags", "ALTER TABLE tasks ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'"),
    ("snooze_until", "ALTER TABLE tasks ADD COLUMN snooze_until TEXT NOT NULL DEFAULT ''"),
];

async fn connect() -> Result<SqliteConnection, String> {
    let path = db_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let opts = SqliteConnectOptions::new()
        .filename(&path)
        .create_if_missing(true)
        .busy_timeout(std::time::Duration::from_secs(5));
    let mut conn = SqliteConnection::connect_with(&opts)
        .await
        .map_err(|e| format!("打开 Nexy 数据库失败（{}）：{e}", path.display()))?;
    for stmt in SCHEMA {
        sqlx::query(stmt)
            .execute(&mut conn)
            .await
            .map_err(|e| format!("建表失败：{e}"))?;
    }
    let cols = sqlx::query("PRAGMA table_info(tasks)")
        .fetch_all(&mut conn)
        .await
        .map_err(|e| e.to_string())?;
    let names: Vec<String> = cols
        .iter()
        .map(|r| r.try_get::<String, _>("name").map_err(|e| e.to_string()))
        .collect::<Result<_, _>>()?;
    for (name, ddl) in TASK_COLUMNS {
        if !names.iter().any(|n| n == name) {
            sqlx::query(ddl)
                .execute(&mut conn)
                .await
                .map_err(|e| format!("补列 {name} 失败：{e}"))?;
        }
    }
    Ok(conn)
}

struct Group {
    id: String,
    name: String,
}

async fn fetch_groups(conn: &mut SqliteConnection) -> Result<Vec<Group>, String> {
    let rows = sqlx::query("SELECT id, name FROM groups ORDER BY sort")
        .fetch_all(&mut *conn)
        .await
        .map_err(|e| e.to_string())?;
    rows.iter()
        .map(|r| {
            Ok(Group {
                id: r.try_get("id").map_err(|e| e.to_string())?,
                name: r.try_get("name").map_err(|e| e.to_string())?,
            })
        })
        .collect()
}

fn group_names(groups: &[Group]) -> String {
    groups
        .iter()
        .map(|g| g.name.as_str())
        .collect::<Vec<_>>()
        .join("、")
}

/// 分组名 -> id；不存在报错并列出现有分组，不自动建组（设计定稿）
fn resolve_group(groups: &[Group], name: &str) -> Result<String, String> {
    groups
        .iter()
        .find(|g| g.name == name)
        .map(|g| g.id.clone())
        .ok_or_else(|| format!("分组「{name}」不存在。现有分组：{}", group_names(groups)))
}

/// add 未给分组：默认组 g0，没有就第一个组，再没有就建 g0 收件箱
async fn default_group_id(conn: &mut SqliteConnection, groups: &[Group]) -> Result<String, String> {
    if let Some(g) = groups.iter().find(|g| g.id == "g0") {
        return Ok(g.id.clone());
    }
    if let Some(g) = groups.first() {
        return Ok(g.id.clone());
    }
    sqlx::query("INSERT INTO groups(id,name,sort,fixed) VALUES('g0','收件箱',0,1)")
        .execute(&mut *conn)
        .await
        .map_err(|e| e.to_string())?;
    Ok("g0".into())
}

#[derive(Clone)]
struct Task {
    id: String,
    gid: String,
    title: String,
    note: String,
    status: String,
    done: bool,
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
    remind_at: i64,
    completed_by: String,
    repeat: String,
    start_at: String,
    snooze_until: String,
    tags: String,
}

const TASK_COLS: &str = "id,gid,title,note,status,done,sort,created_at,due,priority,completed_at,source,preview,agent_session,subtasks,sequential,remind_at,completed_by,repeat,start_at,snooze_until,tags";

/// 行 -> Task：try_get 逐列取，脏数据（NULL/类型不对）返回 Err
/// 走 MCP isError 让 Agent 看见，绝不 r.get panic 崩掉 stdio 服务。
fn row_to_task(r: &sqlx::sqlite::SqliteRow) -> Result<Task, String> {
    // sqlx 对 NULL 解 String/i64 会给默认值（空串/0）不报错，
    // 套 Option 才能把 NULL 脏行变成明确错误。
    macro_rules! col {
        ($name:literal) => {{
            let v: Option<_> = r
                .try_get($name)
                .map_err(|e| format!("任务行读取失败（{}）：{e}", $name))?;
            v.ok_or_else(|| format!("任务行读取失败（{}）：NULL", $name))?
        }};
    }
    Ok(Task {
        id: col!("id"),
        gid: col!("gid"),
        title: col!("title"),
        note: col!("note"),
        status: col!("status"),
        done: {
            let v: i64 = col!("done");
            v != 0
        },
        sort: col!("sort"),
        created_at: col!("created_at"),
        due: col!("due"),
        priority: col!("priority"),
        completed_at: col!("completed_at"),
        source: col!("source"),
        preview: col!("preview"),
        agent_session: col!("agent_session"),
        subtasks: col!("subtasks"),
        sequential: col!("sequential"),
        remind_at: col!("remind_at"),
        completed_by: col!("completed_by"),
        repeat: col!("repeat"),
        start_at: col!("start_at"),
        snooze_until: col!("snooze_until"),
        tags: col!("tags"),
    })
}

async fn fetch_task(conn: &mut SqliteConnection, id: &str) -> Result<Option<Task>, String> {
    let row = sqlx::query(&format!("SELECT {TASK_COLS} FROM tasks WHERE id = ?"))
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|e| e.to_string())?;
    row.as_ref().map(row_to_task).transpose()
}

fn priority_name(p: i64) -> &'static str {
    match p {
        1 => "high",
        3 => "low",
        _ => "medium",
    }
}

/// 紧凑任务 JSON：空字段不出现，省 token；id/status/title 必有
fn task_json(t: &Task, groups: &[Group]) -> Value {
    let mut o = serde_json::Map::new();
    o.insert("id".into(), json!(t.id));
    o.insert("title".into(), json!(t.title));
    o.insert(
        "status".into(),
        json!(if t.done { "done" } else { t.status.as_str() }),
    );
    if let Some(g) = groups.iter().find(|g| g.id == t.gid) {
        o.insert("group".into(), json!(g.name));
    }
    if !t.due.is_empty() {
        o.insert("due".into(), json!(t.due));
    }
    o.insert("priority".into(), json!(priority_name(t.priority)));
    if !t.repeat.is_empty() {
        o.insert("repeat".into(), json!(t.repeat));
    }
    if !t.start_at.is_empty() { o.insert("start".into(), json!(t.start_at)); }
    if !t.snooze_until.is_empty() { o.insert("snooze".into(), json!(t.snooze_until)); }
    if !t.note.is_empty() {
        o.insert("note".into(), json!(t.note));
    }
    if t.done {
        o.insert("completed_by".into(), json!(t.completed_by));
    }
    if let Ok(subs) = serde_json::from_str::<Vec<Value>>(&t.subtasks) {
        if !subs.is_empty() {
            let compact: Vec<Value> = subs
                .iter()
                .map(|s| {
                    let mut so = serde_json::Map::new();
                    so.insert("title".into(), s.get("title").cloned().unwrap_or(json!("")));
                    so.insert("done".into(), s.get("done").cloned().unwrap_or(json!(false)));
                    if let Some(due) = s.get("due").and_then(|v| v.as_str()) {
                        if !due.is_empty() {
                            so.insert("due".into(), json!(due));
                        }
                    }
                    Value::Object(so)
                })
                .collect();
            o.insert("subtasks".into(), json!(compact));
        }
    }
    Value::Object(o)
}

static ID_COUNTER: AtomicU64 = AtomicU64::new(0);

fn base36(mut n: u64) -> String {
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if n == 0 {
        return "0".into();
    }
    let mut out = Vec::new();
    while n > 0 {
        out.push(DIGITS[(n % 36) as usize]);
        n /= 36;
    }
    out.reverse();
    String::from_utf8(out).unwrap_or_default()
}

/// 与前端 nid() 同形：t + 毫秒 base36 + 5 位随机 base36
fn nid() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let mix = nanos
        ^ ((std::process::id() as u64) << 32)
        ^ ID_COUNTER.fetch_add(1, Ordering::SeqCst).wrapping_mul(0x9E3779B97F4A7C15);
    let rand: String = base36(mix % 36u64.pow(5));
    format!("t{}{:0>5}", base36(now_ms() as u64), rand)
}

/// 写事务收尾：bump mcp_rev 通知面板重载 + 同步 settings.dataUpdatedAt
/// （备份/同步冲突判断以它为准，MCP 写也算一次数据变更）
async fn bump_rev(tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>) -> Result<(), String> {
    let prev: Option<String> =
        sqlx::query_scalar("SELECT value FROM settings WHERE key = 'mcp_rev'")
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| e.to_string())?;
    let next = prev
        .and_then(|v| v.parse::<i64>().ok())
        .map(|p| (p + 1).max(now_ms()))
        .unwrap_or_else(now_ms);
    sqlx::query("INSERT OR REPLACE INTO settings(key,value) VALUES('mcp_rev',?)")
        .bind(next.to_string())
        .execute(&mut **tx)
        .await
        .map_err(|e| e.to_string())?;
    let all: Option<String> =
        sqlx::query_scalar("SELECT value FROM settings WHERE key = 'all'")
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| e.to_string())?;
    if let Some(text) = all {
        if let Ok(mut obj) = serde_json::from_str::<Value>(&text) {
            if let Some(map) = obj.as_object_mut() {
                map.insert("dataUpdatedAt".into(), json!(now_ms()));
                sqlx::query("UPDATE settings SET value = ? WHERE key = 'all'")
                    .bind(obj.to_string())
                    .execute(&mut **tx)
                    .await
                    .map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(())
}

/// 活动日志与面板共写 settings.activity_log（JSON 数组，cap 200）：
/// Agent 每笔写都留痕，面板设置页可查、Ctrl+Z 可撤。
async fn log_activity(tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>, text: &str) -> Result<(), String> {
    let prev: Option<String> = sqlx::query_scalar("SELECT value FROM settings WHERE key='activity_log'")
        .fetch_optional(&mut **tx).await.map_err(|e| e.to_string())?;
    let mut list: Vec<Value> = prev.and_then(|v| serde_json::from_str(&v).ok()).unwrap_or_default();
    list.push(json!({"at": now_ms(), "actor": "agent", "text": text}));
    if list.len() > 200 { list.drain(0..list.len() - 200); }
    sqlx::query("INSERT OR REPLACE INTO settings(key,value) VALUES('activity_log',?)")
        .bind(serde_json::to_string(&list).unwrap_or_else(|_| "[]".into()))
        .execute(&mut **tx).await.map_err(|e| e.to_string())?;
    Ok(())
}

/* ---------------- 参数校验 ---------------- */

const ALLOWED_FIELDS: &[&str] = &[
    "action", "id", "title", "query", "group", "due", "start", "snooze", "priority", "repeat", "status", "note",
    "include_done", "limit",
];

fn get_str<'a>(args: &'a Value, key: &str) -> Result<Option<&'a str>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.as_str())),
        Some(_) => Err(format!("参数 {key} 必须是字符串")),
    }
}

fn req_str<'a>(args: &'a Value, key: &str, action: &str) -> Result<&'a str, String> {
    get_str(args, key)?
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| format!("action={action} 需要非空参数 {key}"))
}

fn enum_str<'a>(
    args: &'a Value,
    key: &str,
    allowed: &[&str],
) -> Result<Option<&'a str>, String> {
    match get_str(args, key)? {
        None => Ok(None),
        Some(v) if allowed.contains(&v) => Ok(Some(v)),
        Some(v) => Err(format!(
            "参数 {key}=\"{v}\" 不合法，只能是 {}",
            allowed.join("/")
        )),
    }
}

fn priority_value(args: &Value) -> Result<Option<i64>, String> {
    Ok(match enum_str(args, "priority", &["high", "medium", "low"])? {
        Some("high") => Some(1),
        Some("medium") => Some(2),
        Some("low") => Some(3),
        _ => None,
    })
}

/// due 三态：未传=None（不动），null=Some("") 清除，字符串校验后 Some(日期)
fn due_value(args: &Value) -> Result<Option<String>, String> { date_value(args, "due") }
fn date_value(args: &Value, key: &str) -> Result<Option<String>, String> {
    match args.get(key) {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(String::new())),
        Some(Value::String(s)) => {
            if parse_date(s).is_none() {
                return Err(format!("参数 {key}=\"{s}\" 不是合法日期，格式 YYYY-MM-DD"));
            }
            Ok(Some(s.clone()))
        }
        Some(_) => Err(format!("参数 {key} 必须是 YYYY-MM-DD 字符串或 null")),
    }
}

/// repeat 入参：none 清除；合法编码规范化后存（weekly:5,1,3 ->
/// weekly:1,3,5，monthly:28 -> monthly）；非法直接报错，不静默
/// 吞成不重复让 Agent 以为设上了。
fn repeat_value(args: &Value) -> Result<Option<String>, String> {
    match get_str(args, "repeat")? {
        None => Ok(None),
        Some("none") => Ok(Some(String::new())),
        Some(v) => match repeat_parts(v) {
            Some(_) => Ok(Some(normalize_repeat(v))),
            None => Err(format!(
                "参数 repeat=\"{v}\" 不合法，只能是 none/daily/weekly/weekly:1,2,3,4,5（ISO 周一=1..周日=7）/monthly/monthly:29|30|31，可带 done: 前缀"
            )),
        },
    }
}

/* ---------------- 四个 action ---------------- */

async fn action_list(conn: &mut SqliteConnection, args: &Value) -> Result<Value, String> {
    let groups = fetch_groups(conn).await?;
    let include_done = match args.get("include_done") {
        None => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => return Err("参数 include_done 必须是布尔".into()),
    };
    let limit = match args.get("limit") {
        None => 20i64,
        Some(v) => v
            .as_i64()
            .filter(|n| (1..=50).contains(n))
            .ok_or("参数 limit 必须是 1..50 的整数")?,
    };
    let mut sql = format!("SELECT {TASK_COLS} FROM tasks WHERE 1=1");
    let mut binds: Vec<String> = Vec::new();
    if !include_done {
        sql.push_str(" AND done = 0");
    }
    if let Some(name) = get_str(args, "group")? {
        let gid = resolve_group(&groups, name)?;
        sql.push_str(" AND gid = ?");
        binds.push(gid);
    }
    if let Some(q) = get_str(args, "query")? {
        if !q.trim().is_empty() {
            let esc = q.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
            sql.push_str(" AND (title LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\')");
            binds.push(format!("%{esc}%"));
            binds.push(format!("%{esc}%"));
        }
    }
    sql.push_str(" ORDER BY done, sort, created_at LIMIT ?");
    let mut query = sqlx::query(&sql);
    for b in &binds {
        query = query.bind(b);
    }
    let rows = query
        .bind(limit)
        .fetch_all(&mut *conn)
        .await
        .map_err(|e| e.to_string())?;
    let tasks: Vec<Value> = rows
        .iter()
        .map(|r| row_to_task(r).map(|t| task_json(&t, &groups)))
        .collect::<Result<_, _>>()?;
    Ok(json!({
        "count": tasks.len(),
        "groups": groups.iter().map(|g| g.name.clone()).collect::<Vec<_>>(),
        "tasks": tasks,
    }))
}

async fn action_add(conn: &mut SqliteConnection, args: &Value) -> Result<Value, String> {
    let title = req_str(args, "title", "add")?.trim().to_string();
    let groups = fetch_groups(conn).await?;
    let gid = match get_str(args, "group")? {
        Some(name) => resolve_group(&groups, name)?,
        None => default_group_id(conn, &groups).await?,
    };
    let mut repeat = repeat_value(args)?.unwrap_or_default();
    let mut due = due_value(args)?.unwrap_or_default();
    if !repeat.is_empty() && due.is_empty() {
        due = fmt_date(today_local()); // 重复无锚点：今天起算（与前端一致）
    }
    if !repeat.is_empty() {
        // plain monthly 锚日跟随 due 编码（与前端捕获解析一致）：
        // due 29/30/31 编 monthly:29/30/31，月末钳制后不丢锚；
        // 显式传的 monthly:29/30/31 锚日不被 due 日冲掉。
        let explicit_anchor = repeat_parts(&repeat).map(|p| p.anchor).unwrap_or(0);
        if explicit_anchor == 0 {
            if let Some(d) = parse_date(&due) {
                repeat = encode_monthly_repeat(&repeat, d.2);
            }
        }
    }
    let start = date_value(args, "start")?.unwrap_or_default();
    let snooze = date_value(args, "snooze")?.unwrap_or_default();
    let priority = priority_value(args)?.unwrap_or(2);
    let status = enum_str(args, "status", &["pending", "ongoing"])?.unwrap_or("pending");
    let note = get_str(args, "note")?.unwrap_or("").to_string();
    let id = nid();
    let now = now_ms();

    let mut tx = conn.begin().await.map_err(|e| e.to_string())?;
    let sort: i64 = sqlx::query_scalar("SELECT COALESCE(MIN(sort),0)-1 FROM tasks")
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
    sqlx::query(
        "INSERT INTO tasks(id,gid,title,note,status,done,sort,created_at,due,priority,completed_at,source,preview,agent_session,subtasks,sequential,views,novelty_bonus,remind_at,reminded_at,completed_by,repeat,start_at,snooze_until,updated_at) VALUES(?,?,?,?,?,0,?,?,?,?,0,'agent','','','[]',0,0,0,0,0,'human',?,?,?,?)",
    )
    .bind(&id)
    .bind(&gid)
    .bind(&title)
    .bind(&note)
    .bind(status)
    .bind(sort)
    .bind(now)
    .bind(&due)
    .bind(priority)
    .bind(&repeat)
    .bind(&start)
    .bind(&snooze)
    .bind(now)
    .execute(&mut *tx)
    .await
    .map_err(|e| e.to_string())?;
    log_activity(&mut tx, &format!("Agent 添加「{title}」")).await?;
    bump_rev(&mut tx).await?;
    tx.commit().await.map_err(|e| e.to_string())?;

    let task = fetch_task(conn, &id)
        .await?
        .ok_or("add 后回读失败")?;
    let groups = fetch_groups(conn).await?;
    Ok(json!({ "ok": true, "task": task_json(&task, &groups) }))
}

async fn action_complete(conn: &mut SqliteConnection, args: &Value) -> Result<Value, String> {
    let id = req_str(args, "id", "complete")?.to_string();
    let task = fetch_task(conn, &id)
        .await?
        .ok_or_else(|| format!("任务 id=\"{id}\" 不存在，先 list 拿 id"))?;
    let groups = fetch_groups(conn).await?;
    if task.done {
        // 已完成直接返回，不重复生成下一条（设计定稿）
        return Ok(json!({ "ok": true, "already_done": true, "task": task_json(&task, &groups) }));
    }
    let now = now_ms();
    let mut tx = conn.begin().await.map_err(|e| e.to_string())?;
    // AND done=0 + rows_affected 判跃迁：fetch 后面板/Agent 可能
    // 已抢先完成（或删除），只有真正把未完成改成完成的那次才
    // 生成下一条，重复 complete 回 already_done 不重复生成。
    let updated = sqlx::query(
        "UPDATE tasks SET done=1, completed_at=?, completed_by='agent', updated_at=? WHERE id=? AND done=0",
    )
    .bind(now)
    .bind(now)
    .bind(&id)
    .execute(&mut *tx)
    .await
    .map_err(|e| e.to_string())?;
    if updated.rows_affected() == 0 {
        tx.rollback().await.map_err(|e| e.to_string())?;
        let cur = fetch_task(conn, &id)
            .await?
            .ok_or_else(|| format!("任务 id=\"{id}\" 不存在，先 list 拿 id"))?;
        return Ok(json!({ "ok": true, "already_done": true, "task": task_json(&cur, &groups) }));
    }

    // 重复任务：原条归档保留蓝勾，生成下一条（与前端 spawnNextRepeat 同口径）
    let mut next_json: Option<Value> = None;
    if let Some(parts) = repeat_parts(&task.repeat) {
        let next_due = next_repeat_due(&task.due, &task.repeat, today_local());
        let shift_days = match (parse_date(&task.due), parse_date(&next_due)) {
            (Some(a), Some(b)) => {
                days_from_civil(b.0, b.1, b.2) - days_from_civil(a.0, a.1, a.2)
            }
            _ => 0,
        };
        let subs: Vec<Value> =
            serde_json::from_str(&task.subtasks).unwrap_or_default();
        let next_subs: Vec<Value> = subs
            .iter()
            .map(|s| {
                let sub_due = s.get("due").and_then(|v| v.as_str()).unwrap_or("");
                let shifted = match parse_date(sub_due) {
                    Some(d) if shift_days != 0 => fmt_date(add_days(d, shift_days)),
                    _ => sub_due.to_string(),
                };
                json!({
                    "id": nid(),
                    "title": s.get("title").cloned().unwrap_or(json!("")),
                    "done": false,
                    "due": shifted,
                    "priority": s.get("priority").cloned().unwrap_or(json!(2)),
                    "completedAt": 0,
                    "completedBy": "human",
                })
            })
            .collect();
        let remind_at = if task.remind_at > 0 {
            let lead = remind_base_ms(&task.due) - task.remind_at;
            remind_base_ms(&next_due) - lead
        } else {
            0
        };
        // monthly 锚日编码写回下一条：已有锚日保留，plain monthly
        // 按锚定日编码（due 锚定取原 due 日，done: 取今天），
        // 1/31 -> 2/28 -> 3/31 不丢锚（与前端 spawnNextRepeat 一致）
        let today = today_local();
        let anchor_day = if parts.anchor > 0 {
            parts.anchor
        } else if parts.done {
            today.2
        } else {
            parse_date(&task.due).map(|d| d.2).unwrap_or(today.2)
        };
        let next_repeat = encode_monthly_repeat(&task.repeat, anchor_day);
        let next_id = nid();
        sqlx::query("UPDATE tasks SET sort = sort + 1 WHERE sort > ?")
            .bind(task.sort)
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
        sqlx::query(
            "INSERT INTO tasks(id,gid,title,note,status,done,sort,created_at,due,priority,completed_at,source,preview,agent_session,subtasks,sequential,views,novelty_bonus,remind_at,reminded_at,completed_by,repeat,start_at,snooze_until,tags,updated_at) VALUES(?,?,?,?,'pending',0,?,?,?,?,0,?,?,?,?,?,0,0,?,0,'human',?,?,'',?,?)",
        )
        .bind(&next_id)
        .bind(&task.gid)
        .bind(&task.title)
        .bind(&task.note)
        .bind(task.sort + 1)
        .bind(now)
        .bind(&next_due)
        .bind(task.priority)
        .bind(&task.source)
        .bind(&task.preview)
        .bind(&task.agent_session)
        .bind(serde_json::to_string(&next_subs).unwrap_or_else(|_| "[]".into()))
        .bind(task.sequential)
        .bind(remind_at)
        .bind(&next_repeat)
        .bind(match parse_date(&task.start_at) { Some(d) if shift_days != 0 => fmt_date(add_days(d, shift_days)), _ => task.start_at.clone() })
        .bind(&task.tags)
        .bind(now)
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
        // 附件复制（id 格式与前端一致：taskId:name:path:下标）
        let files = sqlx::query(
            "SELECT name,size,abs_path,checked_at,missing FROM files WHERE task_id=?",
        )
        .bind(&id)
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
        for (i, f) in files.iter().enumerate() {
            let name: String = f.try_get("name").map_err(|e| e.to_string())?;
            let abs_path: String = f.try_get("abs_path").map_err(|e| e.to_string())?;
            sqlx::query(
                "INSERT OR REPLACE INTO files(id,task_id,name,size,abs_path,checked_at,missing) VALUES(?,?,?,?,?,?,?)",
            )
            .bind(format!("{next_id}:{name}:{abs_path}:{i}"))
            .bind(&next_id)
            .bind(&name)
            .bind(f.try_get::<String, _>("size").map_err(|e| e.to_string())?)
            .bind(&abs_path)
            .bind(f.try_get::<i64, _>("checked_at").map_err(|e| e.to_string())?)
            .bind(f.try_get::<i64, _>("missing").map_err(|e| e.to_string())?)
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
        }
        next_json = Some(json!({ "id": next_id, "due": next_due }));
    }
    log_activity(&mut tx, &format!("Agent 完成「{}」", task.title)).await?;
    bump_rev(&mut tx).await?;
    tx.commit().await.map_err(|e| e.to_string())?;

    let done_task = fetch_task(conn, &id).await?.ok_or("complete 后回读失败")?;
    let mut out = json!({ "ok": true, "task": task_json(&done_task, &groups) });
    if let Some(next) = next_json {
        out["next"] = next;
    }
    Ok(out)
}

async fn action_update(conn: &mut SqliteConnection, args: &Value) -> Result<Value, String> {
    let id = req_str(args, "id", "update")?.to_string();
    let task = fetch_task(conn, &id)
        .await?
        .ok_or_else(|| format!("任务 id=\"{id}\" 不存在，先 list 拿 id"))?;
    let groups = fetch_groups(conn).await?;

    let mut sets: Vec<&str> = Vec::new();
    let mut binds: Vec<Value> = Vec::new();
    if let Some(title) = get_str(args, "title")? {
        if title.trim().is_empty() {
            return Err("参数 title 不能为空".into());
        }
        sets.push("title=?");
        binds.push(json!(title.trim()));
    }
    if let Some(name) = get_str(args, "group")? {
        sets.push("gid=?");
        binds.push(json!(resolve_group(&groups, name)?));
    }
    let mut new_repeat = repeat_value(args)?;
    let mut new_due = due_value(args)?;
    // 改成重复且最终无 due：以今天为锚（与前端 setTaskRepeat 一致）
    let final_repeat = new_repeat.clone().unwrap_or_else(|| task.repeat.clone());
    let final_due = new_due.clone().unwrap_or_else(|| task.due.clone());
    if !final_repeat.is_empty() && final_due.is_empty() {
        new_due = Some(fmt_date(today_local()));
    }
    if let Some(due) = &new_due {
        sets.push("due=?");
        binds.push(json!(due));
        // 改 due 同步两件事（与前端 setDue 一致）：
        // ①提醒保持提前量平移同等天数并清 reminded_at 重新武装；
        //   清除 due 不清提醒（绝对时刻保留），due 没变不动。
        // ②monthly 锚日跟随新 due 重新编码（改到 29/30/31 编锚，
        //   改回小日期归 plain），没显式传 repeat 也要写回。
        if !due.is_empty() && *due != task.due {
            if task.remind_at > 0 {
                if let (Some(old_d), Some(new_d)) = (parse_date(&task.due), parse_date(due)) {
                    let shift_ms = (days_from_civil(new_d.0, new_d.1, new_d.2)
                        - days_from_civil(old_d.0, old_d.1, old_d.2))
                        * 86_400_000;
                    sets.push("remind_at=?");
                    binds.push(json!(task.remind_at + shift_ms));
                    sets.push("reminded_at=0");
                }
            }
            // 本次显式传了带锚日的 repeat 时不冲掉锚日
            let explicit_anchor = new_repeat
                .as_deref()
                .and_then(repeat_parts)
                .map(|p| p.anchor)
                .unwrap_or(0);
            if !final_repeat.is_empty() && explicit_anchor == 0 {
                if let Some(d) = parse_date(due) {
                    let encoded = encode_monthly_repeat(&final_repeat, d.2);
                    if encoded != final_repeat {
                        new_repeat = Some(encoded);
                    }
                }
            }
        }
    }
    if let Some(v) = date_value(args, "start")? { sets.push("start_at=?"); binds.push(json!(v)); }
    if let Some(v) = date_value(args, "snooze")? { sets.push("snooze_until=?"); binds.push(json!(v)); }
    if let Some(p) = priority_value(args)? {
        sets.push("priority=?");
        binds.push(json!(p));
    }
    if let Some(r) = new_repeat {
        sets.push("repeat=?");
        binds.push(json!(r));
    }
    if let Some(status) = enum_str(args, "status", &["pending", "ongoing"])? {
        if task.done {
            return Err("任务已完成，不能改 status；重开请在 Nexy 面板里操作".into());
        }
        sets.push("status=?");
        binds.push(json!(status));
    }
    if let Some(note) = get_str(args, "note")? {
        if note.is_empty() {
            return Err("参数 note 不能为空（update 是追加一行）".into());
        }
        // 追加不覆盖（设计定稿）：SQL CASE 按库里当前 note 拼接，
        // 不用 fetch 到的旧值覆盖——面板刚追加的备注不会被吃掉。
        sets.push(
            "note=CASE WHEN note='' THEN ? WHEN substr(note,-1)=char(10) THEN note || ? ELSE note || char(10) || ? END",
        );
        binds.push(json!(note));
        binds.push(json!(note));
        binds.push(json!(note));
    }
    if sets.is_empty() {
        return Err(
            "action=update 至少传一个要改的字段：title/group/due/start/snooze/priority/repeat/status/note"
                .into(),
        );
    }
    let sql = format!("UPDATE tasks SET {}, updated_at=? WHERE id=?", sets.join(","));
    let now = now_ms();
    let mut tx = conn.begin().await.map_err(|e| e.to_string())?;
    let mut query = sqlx::query(&sql);
    for b in &binds {
        query = match b {
            Value::String(s) => query.bind(s.clone()),
            Value::Number(n) => query.bind(n.as_i64().unwrap_or(0)),
            _ => query,
        };
    }
    query
        .bind(now)
        .bind(&id)
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
    log_activity(&mut tx, &format!("Agent 修改「{}」", task.title)).await?;
    bump_rev(&mut tx).await?;
    tx.commit().await.map_err(|e| e.to_string())?;

    let updated = fetch_task(conn, &id).await?.ok_or("update 后回读失败")?;
    Ok(json!({ "ok": true, "task": task_json(&updated, &groups) }))
}

async fn call_tool(args: &Value) -> Result<Value, String> {
    let obj = args
        .as_object()
        .ok_or("工具参数必须是 JSON 对象")?;
    for key in obj.keys() {
        if !ALLOWED_FIELDS.contains(&key.as_str()) {
            return Err(format!(
                "未知参数 {key}，只能传 {}",
                ALLOWED_FIELDS.join("/")
            ));
        }
    }
    let action = enum_str(args, "action", &["list", "add", "complete", "update"])?
        .ok_or("缺参数 action，只能是 list/add/complete/update")?;
    let mut conn = connect().await?;
    match action {
        "list" => action_list(&mut conn, args).await,
        "add" => action_add(&mut conn, args).await,
        "complete" => action_complete(&mut conn, args).await,
        _ => action_update(&mut conn, args).await,
    }
}

/* ---------------- MCP stdio 协议 ---------------- */

fn handle_message(msg: &Value) -> Option<Value> {
    let id = msg.get("id").cloned();
    let method = msg.get("method").and_then(|m| m.as_str()).unwrap_or("");
    // 通知（无 id）不回帧
    let id = id?;
    let params = msg.get("params").cloned().unwrap_or(json!({}));
    let result: Result<Value, (i64, String)> = match method {
        "initialize" => Ok(json!({
            "protocolVersion": params.get("protocolVersion").and_then(|v| v.as_str()).unwrap_or("2024-11-05"),
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "nexy", "version": env!("CARGO_PKG_VERSION") },
        })),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": [tool_json()] })),
        "tools/call" => {
            let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            if name != "nexy" {
                Ok(json!({
                    "content": [{ "type": "text", "text": format!("未知工具 {name}，这里只有一个工具 nexy") }],
                    "isError": true,
                }))
            } else {
                let args = params.get("arguments").cloned().unwrap_or(json!({}));
                // 每请求独立连接+运行时：stdio 串行处理，无并发写冲突
                let outcome = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .map_err(|e| (-32603i64, e.to_string()))
                    .and_then(|rt| Ok(rt.block_on(call_tool(&args))));
                match outcome {
                    Ok(Ok(value)) => Ok(json!({
                        "content": [{ "type": "text", "text": value.to_string() }],
                        "isError": false,
                    })),
                    // 校验/不存在等业务错误走 isError，Agent 能自己纠正
                    Ok(Err(e)) => Ok(json!({
                        "content": [{ "type": "text", "text": e }],
                        "isError": true,
                    })),
                    Err(e) => Err(e),
                }
            }
        }
        _ => Err((-32601, format!("未知方法 {method}"))),
    };
    Some(match result {
        Ok(r) => json!({ "jsonrpc": "2.0", "id": id, "result": r }),
        Err((code, message)) => json!({
            "jsonrpc": "2.0", "id": id,
            "error": { "code": code, "message": message },
        }),
    })
}

pub fn run_stdio() {
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let line = match line {
            Ok(l) => l,
            Err(_) => break,
        };
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let response = match serde_json::from_str::<Value>(line) {
            Ok(msg) => handle_message(&msg),
            Err(e) => Some(json!({
                "jsonrpc": "2.0", "id": null,
                "error": { "code": -32700, "message": format!("JSON 解析失败：{e}") },
            })),
        };
        if let Some(resp) = response {
            let _ = writeln!(stdout, "{resp}");
            let _ = stdout.flush();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn date_roundtrip_and_invalid() {
        assert_eq!(parse_date("2026-12-13"), Some((2026, 12, 13)));
        assert_eq!(parse_date("2026-02-31"), None);
        assert_eq!(parse_date("13/12/2026"), None);
        assert_eq!(fmt_date(add_days((2026, 12, 31), 1)), "2027-01-01");
    }

    #[test]
    fn monthly_clamp() {
        assert_eq!(fmt_date(add_months_day((2026, 1, 31), 1, 31)), "2026-02-28");
        assert_eq!(fmt_date(add_months_day((2024, 1, 31), 1, 31)), "2024-02-29");
        assert_eq!(fmt_date(add_months_day((2026, 2, 28), 1, 31)), "2026-03-31");
    }

    #[test]
    fn next_repeat_skips_overdue() {
        // 每天重复、due 3 天前：跳到明天，不补账
        assert_eq!(
            next_repeat_due("2026-12-10", "daily", (2026, 12, 13)),
            "2026-12-14"
        );
        // 每周、due 今天：下周同一天
        assert_eq!(
            next_repeat_due("2026-12-13", "weekly", (2026, 12, 13)),
            "2026-12-20"
        );
        // 每月 1/31 完成：2/28
        assert_eq!(
            next_repeat_due("2026-01-31", "monthly", (2026, 1, 31)),
            "2026-02-28"
        );
        // 无 due 以今天为锚
        assert_eq!(next_repeat_due("", "daily", (2026, 12, 13)), "2026-12-14");
        assert_eq!(next_repeat_due("2026-12-13", "", (2026, 12, 13)), "");
    }

    #[test]
    fn repeat_normalize_and_illegal() {
        // 工作日与任意周几子集：去重排序规范化
        assert_eq!(normalize_repeat("weekly:1,2,3,4,5"), "weekly:1,2,3,4,5");
        assert_eq!(normalize_repeat("weekly:5,1,3,1"), "weekly:1,3,5");
        assert_eq!(normalize_repeat("done:weekly:1,2,3,4,5"), "done:weekly:1,2,3,4,5");
        assert_eq!(normalize_repeat("done:daily"), "done:daily");
        // monthly 锚日仅 ≥29 编码
        assert_eq!(normalize_repeat("monthly:29"), "monthly:29");
        assert_eq!(normalize_repeat("monthly:30"), "monthly:30");
        assert_eq!(normalize_repeat("monthly:31"), "monthly:31");
        assert_eq!(normalize_repeat("monthly:28"), "monthly");
        assert_eq!(normalize_repeat("done:monthly:31"), "done:monthly:31");
        // 非法一律空串（入参层再报错）
        for bad in ["", "weekly:0", "weekly:8", "weekly:", "weekly:1,,2", "monthly:32",
                    "monthly:0", "daily:1", "yearly", "done:", "done:done:daily", "weekly:1:2"] {
            assert_eq!(normalize_repeat(bad), "", "{bad}");
        }
        // 入参：none 清除、合法规范化、非法报错
        assert_eq!(repeat_value(&json!({"repeat": "none"})).unwrap(), Some(String::new()));
        assert_eq!(
            repeat_value(&json!({"repeat": "weekly:3,1"})).unwrap(),
            Some("weekly:1,3".to_string())
        );
        assert_eq!(
            repeat_value(&json!({"repeat": "done:monthly"})).unwrap(),
            Some("done:monthly".to_string())
        );
        assert!(repeat_value(&json!({"repeat": "weekly:9"})).is_err());
        assert!(repeat_value(&json!({"repeat": "fortnightly"})).is_err());
        assert_eq!(repeat_value(&json!({})).unwrap(), None);
    }

    #[test]
    fn repeat_encode_monthly_anchor() {
        assert_eq!(encode_monthly_repeat("monthly", 31), "monthly:31");
        assert_eq!(encode_monthly_repeat("monthly", 29), "monthly:29");
        assert_eq!(encode_monthly_repeat("monthly", 28), "monthly");
        assert_eq!(encode_monthly_repeat("done:monthly", 30), "done:monthly:30");
        assert_eq!(encode_monthly_repeat("monthly:31", 28), "monthly", "改回小日期归 plain");
        assert_eq!(encode_monthly_repeat("weekly:1,3", 31), "weekly:1,3", "非 monthly 不动");
        assert_eq!(encode_monthly_repeat("done:daily", 31), "done:daily");
    }

    #[test]
    fn next_repeat_weekly_days_and_done_anchor() {
        // 2024-01-01 周一，01-05 周五，01-06 周六，01-08 周一
        assert_eq!(weekday_iso((2024, 1, 1)), 1);
        assert_eq!(weekday_iso((2024, 1, 7)), 7);
        // 工作日：周五完成 -> 下周一
        assert_eq!(
            next_repeat_due("2024-01-05", "weekly:1,2,3,4,5", (2024, 1, 5)),
            "2024-01-08"
        );
        // 工作日逾期跳轮：due 周一、今天周三(01-10) -> 周四(01-11)，不补账
        assert_eq!(
            next_repeat_due("2024-01-01", "weekly:1,2,3,4,5", (2024, 1, 10)),
            "2024-01-11"
        );
        // 每周一/三/五：周三 -> 周五
        assert_eq!(
            next_repeat_due("2024-01-03", "weekly:1,3,5", (2024, 1, 3)),
            "2024-01-05"
        );
        // done: 按完成日锚定，与原 due 无关：周六完成工作日任务 -> 周一
        assert_eq!(
            next_repeat_due("2023-12-01", "done:weekly:1,2,3,4,5", (2024, 1, 6)),
            "2024-01-08"
        );
        assert_eq!(next_repeat_due("2023-12-01", "done:daily", (2024, 1, 6)), "2024-01-07");
        assert_eq!(next_repeat_due("2023-12-01", "done:weekly", (2024, 1, 6)), "2024-01-13");
        assert_eq!(next_repeat_due("", "done:monthly", (2024, 1, 31)), "2024-02-29");
    }

    #[test]
    fn next_repeat_monthly_anchor_survives_clamp_and_overdue() {
        // 锚 31：1/31 -> 2/28 -> 3/31，不丢锚
        assert_eq!(next_repeat_due("2026-01-31", "monthly:31", (2026, 1, 31)), "2026-02-28");
        assert_eq!(next_repeat_due("2026-02-28", "monthly:31", (2026, 2, 28)), "2026-03-31");
        assert_eq!(next_repeat_due("2026-03-31", "monthly:31", (2026, 3, 31)), "2026-04-30");
        assert_eq!(next_repeat_due("2026-04-30", "monthly:31", (2026, 4, 30)), "2026-05-31");
        // 逾期多轮跳过且锚日不丢：due 1/31、今天 4/15 -> 4/30（下一轮 5/31）
        assert_eq!(next_repeat_due("2026-01-31", "monthly:31", (2026, 4, 15)), "2026-04-30");
        // 锚 29/30
        assert_eq!(next_repeat_due("2026-01-29", "monthly:29", (2026, 1, 29)), "2026-02-28");
        assert_eq!(next_repeat_due("2026-02-28", "monthly:29", (2026, 2, 28)), "2026-03-29");
        assert_eq!(next_repeat_due("2026-01-30", "monthly:30", (2026, 1, 30)), "2026-02-28");
        assert_eq!(next_repeat_due("2026-02-28", "monthly:30", (2026, 2, 28)), "2026-03-30");
        // plain monthly 按当前日推进（锚日编码由生成时写回）
        assert_eq!(next_repeat_due("2026-02-28", "monthly", (2026, 2, 28)), "2026-03-28");
    }

    #[test]
    fn tool_schema_shape() {
        let t = tool_json();
        assert_eq!(t["name"], "nexy");
        assert_eq!(t["inputSchema"]["required"][0], "action");
        assert_eq!(
            t["inputSchema"]["properties"]["status"]["enum"],
            json!(["pending", "ongoing"])
        );
    }

    /// DB 全流程（单测试串行：NEXY_DB 环境变量全局一份，不能并行）。
    /// 覆盖 complete 幂等不重复生成、下一条复制 tags + repeat 编码
    /// 写回、update 改 due 平移 remind/清 reminded、note CASE 追加、
    /// 脏行 try_get 报错不 panic。
    #[test]
    fn mcp_db_flow() {
        let dir = std::env::temp_dir().join(format!("nexy-mcp-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("nexy.db");
        std::env::set_var("NEXY_DB", &db);
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            // 非法 repeat 报错，不静默吞
            let err = call_tool(&json!({"action": "add", "title": "x", "repeat": "weekly:9"}))
                .await.unwrap_err();
            assert!(err.contains("repeat"), "{err}");

            // 工作日重复：入参规范化存入
            let added = call_tool(&json!({
                "action": "add", "title": "工作日任务", "due": "2024-01-05",
                "repeat": "weekly:5,4,3,2,1", "note": "第一行"
            })).await.unwrap();
            let id = added["task"]["id"].as_str().unwrap().to_string();
            assert_eq!(added["task"]["repeat"], "weekly:1,2,3,4,5");

            // 给任务打 tags（MCP 无 tags 入参，模拟面板写入）
            {
                let mut conn = connect().await.unwrap();
                sqlx::query("UPDATE tasks SET tags=? WHERE id=?")
                    .bind(r#"["工作","重要"]"#).bind(&id)
                    .execute(&mut conn).await.unwrap();
            }

            // complete 生成下一条：repeat 保留、due 在未来且是工作日
            let done = call_tool(&json!({"action": "complete", "id": id})).await.unwrap();
            assert_eq!(done["ok"], true);
            let next_id = done["next"]["id"].as_str().unwrap().to_string();
            let next_due = done["next"]["due"].as_str().unwrap().to_string();
            assert!(parse_date(&next_due).unwrap() > today_local());
            assert!(weekday_iso(parse_date(&next_due).unwrap()) <= 5);
            {
                let mut conn = connect().await.unwrap();
                let next = fetch_task(&mut conn, &next_id).await.unwrap().unwrap();
                assert_eq!(next.repeat, "weekly:1,2,3,4,5");
                assert_eq!(next.tags, r#"["工作","重要"]"#, "下一条复制 tags");
                assert!(!next.done);
            }

            // 重复 complete：already_done，不再生成
            let again = call_tool(&json!({"action": "complete", "id": id})).await.unwrap();
            assert_eq!(again["already_done"], true);
            assert!(again.get("next").is_none());
            let list = call_tool(&json!({"action": "list", "include_done": true, "limit": 50}))
                .await.unwrap();
            assert_eq!(list["count"], 2, "重复 complete 不重复生成");

            // monthly 锚日：add 时 due 31 编码，complete 写回下一条
            let m = call_tool(&json!({
                "action": "add", "title": "月末任务", "due": "2026-01-31", "repeat": "monthly"
            })).await.unwrap();
            assert_eq!(m["task"]["repeat"], "monthly:31", "add 编码锚日");
            let mid = m["task"]["id"].as_str().unwrap().to_string();
            let mdone = call_tool(&json!({"action": "complete", "id": mid})).await.unwrap();
            let mnext = mdone["next"]["id"].as_str().unwrap().to_string();
            {
                let mut conn = connect().await.unwrap();
                let next = fetch_task(&mut conn, &mnext).await.unwrap().unwrap();
                assert_eq!(next.repeat, "monthly:31", "生成写回锚日编码");
            }

            // 显式锚日不被 due 日冲掉
            let anchored = call_tool(&json!({
                "action": "add", "title": "锚日任务", "due": "2026-01-15", "repeat": "monthly:29"
            })).await.unwrap();
            assert_eq!(anchored["task"]["repeat"], "monthly:29");

            // update 改 due：remind_at 平移、reminded_at 清零、锚日跟随
            let u = call_tool(&json!({
                "action": "add", "title": "提醒任务", "due": "2026-12-20", "repeat": "monthly"
            })).await.unwrap();
            let uid = u["task"]["id"].as_str().unwrap().to_string();
            let remind0 = remind_base_ms("2026-12-20") - 3_600_000;
            {
                let mut conn = connect().await.unwrap();
                sqlx::query("UPDATE tasks SET remind_at=?, reminded_at=12345 WHERE id=?")
                    .bind(remind0).bind(&uid)
                    .execute(&mut conn).await.unwrap();
            }
            call_tool(&json!({"action": "update", "id": uid, "due": "2026-12-31"})).await.unwrap();
            {
                let mut conn = connect().await.unwrap();
                let t = fetch_task(&mut conn, &uid).await.unwrap().unwrap();
                assert_eq!(t.remind_at, remind0 + 11 * 86_400_000, "remind 随 due 平移 11 天");
                assert_eq!(t.repeat, "monthly:31", "改 due 到 31 编码锚日");
                let reminded: i64 = sqlx::query_scalar("SELECT reminded_at FROM tasks WHERE id=?")
                    .bind(&uid).fetch_one(&mut conn).await.unwrap();
                assert_eq!(reminded, 0, "reminded_at 清零重新武装");
            }

            // note CASE 追加：连续两次不覆盖
            call_tool(&json!({"action": "update", "id": uid, "note": "第二行"})).await.unwrap();
            let noted = call_tool(&json!({"action": "update", "id": uid, "note": "第三行"}))
                .await.unwrap();
            assert_eq!(noted["task"]["note"], "第二行\n第三行");

            // 脏行：title NULL 时 list 报错（isError 路径）而非 panic
            let dirty_db = dir.join("dirty.db");
            {
                let opts = SqliteConnectOptions::new().filename(&dirty_db).create_if_missing(true);
                let mut conn = SqliteConnection::connect_with(&opts).await.unwrap();
                sqlx::query("CREATE TABLE tasks (id TEXT PRIMARY KEY, gid TEXT, title TEXT, note TEXT, status TEXT, done INTEGER, sort INTEGER, created_at INTEGER, due TEXT, priority INTEGER, completed_at INTEGER, source TEXT, preview TEXT, agent_session TEXT, subtasks TEXT, sequential INTEGER, remind_at INTEGER, completed_by TEXT, repeat TEXT, start_at TEXT, snooze_until TEXT, tags TEXT)")
                    .execute(&mut conn).await.unwrap();
                sqlx::query("INSERT INTO tasks(id,gid,title,note,status,done,sort,created_at,due,priority,completed_at,source,preview,agent_session,subtasks,sequential,remind_at,completed_by,repeat,start_at,snooze_until,tags) VALUES('bad','g0',NULL,'','pending',0,0,0,'',2,0,'user','','','[]',0,0,'human','','','','[]')")
                    .execute(&mut conn).await.unwrap();
            }
            std::env::set_var("NEXY_DB", &dirty_db);
            let err = call_tool(&json!({"action": "list"})).await.unwrap_err();
            assert!(err.contains("title"), "{err}");
        });
        std::env::remove_var("NEXY_DB");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

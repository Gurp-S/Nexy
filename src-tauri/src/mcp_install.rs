/// MCP 一键接入（0.5.8）：不发布 npm 包，改由应用自己把 nexy 接入本机 MCP 客户端。
///
/// 两条路：
/// 1. 写入客户端配置：Claude Desktop / Cursor / Windsurf 已安装（其配置目录存在）时，
///    只合并 mcpServers.nexy 一个键，其它键与其它 MCP 服务器原样保留；写前留
///    `<文件>.nexy-bak` 备份；现有文件不是合法 JSON 对象时拒写，绝不覆盖。
///    客户端需重启后才重新读取配置（前端提示）。
/// 2. 命令行 nexy：`--install-cli` 在 %LOCALAPPDATA%\Microsoft\WindowsApps 放
///    nexy.cmd 转发器（该目录默认在用户 PATH，免管理员），终端可直接 `nexy --mcp`。
use serde::Serialize;
use serde_json::{json, Value};
use std::path::PathBuf;

#[derive(Serialize, Clone)]
pub struct ClientResult {
    pub id: &'static str,
    pub name: &'static str,
    pub path: String,
    /// written | unchanged | missing | error
    pub status: &'static str,
    pub detail: String,
}

struct Target {
    id: &'static str,
    name: &'static str,
    path: PathBuf,
    installed: bool,
}

fn env_dir(key: &str) -> Option<PathBuf> {
    std::env::var_os(key).filter(|v| !v.is_empty()).map(PathBuf::from)
}

fn client_targets() -> Vec<Target> {
    let mut out = Vec::new();
    if cfg!(target_os = "windows") {
        if let Some(a) = env_dir("APPDATA") {
            let dir = a.join("Claude");
            out.push(Target {
                id: "claude", name: "Claude Desktop",
                path: dir.join("claude_desktop_config.json"), installed: dir.is_dir(),
            });
        }
        if let Some(h) = env_dir("USERPROFILE").or_else(|| env_dir("HOME")) {
            let cur = h.join(".cursor");
            out.push(Target {
                id: "cursor", name: "Cursor",
                path: cur.join("mcp.json"), installed: cur.is_dir(),
            });
            let ws = h.join(".codeium").join("windsurf");
            out.push(Target {
                id: "windsurf", name: "Windsurf",
                path: ws.join("mcp_config.json"), installed: ws.is_dir(),
            });
        }
    }
    out
}

/// 原子写：临时名带进程号+随机，多进程同时接入同一客户端配置
/// 时各写各的 tmp，rename 互不踩踏（固定 .nexy-tmp 会互相覆盖）。
fn atomic_write(path: &PathBuf, contents: &str) -> Result<(), String> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let mix = nanos
        ^ ((std::process::id() as u64) << 32)
        ^ COUNTER.fetch_add(1, Ordering::SeqCst).wrapping_mul(0x9E3779B97F4A7C15);
    let tmp = PathBuf::from(format!(
        "{}.nexy-tmp-{}-{:x}",
        path.display(),
        std::process::id(),
        mix
    ));
    std::fs::write(&tmp, contents).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })
}

fn nexy_entry() -> Value {
    let exe = std::env::current_exe()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| "nexy.exe".into());
    json!({ "command": exe, "args": ["--mcp"] })
}

/* 纯函数：把 nexy 合并进已有配置文本，返回新文本；不合法/结构不对返回 Err（调用方不改文件） */
fn merge_nexy(existing: &str, entry: &Value) -> Result<String, String> {
    let mut root: Value = if existing.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(existing).map_err(|e| format!("现有配置不是合法 JSON（{e}），未改动"))?
    };
    let obj = root.as_object_mut().ok_or_else(|| "现有配置顶层不是对象，未改动".to_string())?;
    let servers = obj.entry("mcpServers").or_insert_with(|| json!({}));
    let map = servers.as_object_mut().ok_or_else(|| "mcpServers 字段不是对象，未改动".to_string())?;
    map.insert("nexy".into(), entry.clone());
    serde_json::to_string_pretty(&root).map_err(|e| e.to_string())
}

fn write_one(target: &Target, entry: &Value) -> ClientResult {
    let path_text = target.path.to_string_lossy().into_owned();
    let mk = |status: &'static str, detail: String| ClientResult {
        id: target.id, name: target.name, path: path_text.clone(), status, detail,
    };
    if !target.installed {
        return mk("missing", String::new());
    }
    let existing = match std::fs::read_to_string(&target.path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return mk("error", format!("读取失败：{e}")),
    };
    let merged = match merge_nexy(&existing, entry) {
        Ok(t) => t,
        Err(e) => return mk("error", e),
    };
    if !existing.is_empty() && existing == merged {
        return mk("unchanged", "已是最新".to_string());
    }
    if !existing.is_empty() {
        let bak = PathBuf::from(format!("{}.nexy-bak", target.path.display()));
        if let Err(e) = std::fs::copy(&target.path, &bak) {
            return mk("error", format!("备份失败，未改动：{e}"));
        }
    }
    if let Err(e) = atomic_write(&target.path, &merged) {
        return mk("error", format!("写入失败：{e}"));
    }
    mk("written", String::new())
}

#[tauri::command]
pub fn mcp_install_clients() -> Vec<ClientResult> {
    let entry = nexy_entry();
    client_targets().iter().map(|t| write_one(t, &entry)).collect()
}

/// 写 nexy.cmd 转发器到 WindowsApps，返回写入路径。
pub fn install_cli() -> Result<String, String> {
    #[cfg(target_os = "windows")]
    {
        let local = env_dir("LOCALAPPDATA").ok_or_else(|| "找不到 LOCALAPPDATA".to_string())?;
        let dir = local.join("Microsoft").join("WindowsApps");
        std::fs::create_dir_all(&dir).map_err(|e| format!("创建目录失败：{e}"))?;
        let exe = std::env::current_exe().map_err(|e| format!("找不到当前程序路径：{e}"))?;
        let exe_text = exe.to_string_lossy().into_owned();
        let shim = dir.join("nexy.cmd");
        let body = format!("@echo off\r\n\"{}\" %*\r\n", exe_text);
        atomic_write(&shim, &body).map_err(|e| format!("写入失败：{e}"))?;
        Ok(shim.to_string_lossy().into_owned())
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("命令行转发器目前只支持 Windows".to_string())
    }
}

#[tauri::command]
pub fn mcp_install_cli() -> Result<String, String> {
    install_cli()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("nexy-mcp-install-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn merge_and_write_rules() {
        let entry = json!({ "command": "C:\\Nexy\\nexy.exe", "args": ["--mcp"] });
        let dir = tmp_dir("merge");

        /* 1. 未安装（目录不存在）：missing，不创建任何文件 */
        let missing = Target {
            id: "cursor", name: "Cursor", path: dir.join("none").join("mcp.json"), installed: false,
        };
        let r = write_one(&missing, &entry);
        assert_eq!(r.status, "missing");
        assert!(!missing.path.exists());

        /* 2. 目录在、文件不在：新建，只含 mcpServers.nexy */
        let fresh_path = dir.join("mcp.json");
        let fresh = Target { id: "cursor", name: "Cursor", path: fresh_path.clone(), installed: true };
        let r = write_one(&fresh, &entry);
        assert_eq!(r.status, "written");
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&fresh_path).unwrap()).unwrap();
        assert_eq!(v["mcpServers"]["nexy"], entry);
        assert!(!PathBuf::from(format!("{}.nexy-bak", fresh_path.display())).exists(), "新建无需备份");

        /* 3. 再写一次：unchanged，不产生备份 */
        let r = write_one(&fresh, &entry);
        assert_eq!(r.status, "unchanged");

        /* 4. 已有其它键与其它 MCP 服务器：合并保留，并留 .nexy-bak 备份 */
        let other = json!({
            "theme": "dark",
            "mcpServers": { "other": { "command": "x", "args": [] }, "nexy": { "command": "old" } }
        });
        std::fs::write(&fresh_path, serde_json::to_string_pretty(&other).unwrap()).unwrap();
        let r = write_one(&fresh, &entry);
        assert_eq!(r.status, "written");
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&fresh_path).unwrap()).unwrap();
        assert_eq!(v["theme"], "dark");
        assert_eq!(v["mcpServers"]["other"]["command"], "x");
        assert_eq!(v["mcpServers"]["nexy"], entry, "同名旧条目被替换为新 exe 路径");
        let bak: Value = serde_json::from_str(
            &std::fs::read_to_string(format!("{}.nexy-bak", fresh_path.display())).unwrap()
        ).unwrap();
        assert_eq!(bak["mcpServers"]["nexy"]["command"], "old", "备份是改动前内容");

        /* 5. 非法 JSON / 顶层非对象 / mcpServers 非对象：error 且原文件一字不改 */
        for (bad, expect) in [
            ("{ not json", "合法 JSON"),
            ("[1,2]", "顶层不是对象"),
            ("{\"mcpServers\": 3}", "mcpServers 字段不是对象"),
        ] {
            std::fs::write(&fresh_path, bad).unwrap();
            let r = write_one(&fresh, &entry);
            assert_eq!(r.status, "error", "{bad}");
            assert!(r.detail.contains(expect), "detail={}", r.detail);
            assert_eq!(std::fs::read_to_string(&fresh_path).unwrap(), bad);
        }

        /* 6. 空文件按空对象处理，可正常写入 */
        std::fs::write(&fresh_path, "").unwrap();
        assert_eq!(write_one(&fresh, &entry).status, "written");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn target_list_shape() {
        for t in client_targets() {
            assert!(["claude", "cursor", "windsurf"].contains(&t.id));
            assert!(t.path.is_absolute());
        }
    }
}

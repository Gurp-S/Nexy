// 发布时不要弹出控制台窗口。
// debug 构建保留控制台便于看日志，release 隐藏。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // MCP 模式：同一个 exe 加 --mcp 就是 stdio 服务，不起窗口/托盘。
    // stdout 只出协议帧，所以这条分支在任何 eprintln 之前。
    if std::env::args().any(|a| a == "--mcp") {
        litenote_lib::mcp::run_stdio();
        return;
    }
    /* 命令行转发器安装：不发布 npm，改在用户 PATH（WindowsApps）放 nexy.cmd */
    if std::env::args().any(|a| a == "--install-cli") {
        match litenote_lib::mcp_install::install_cli() {
            Ok(p) => eprintln!("nexy 命令已安装：{p}"),
            Err(e) => { eprintln!("安装失败：{e}"); std::process::exit(1); }
        }
        return;
    }
    eprintln!("[main] start");
    litenote_lib::run();
    eprintln!("[main] run returned");
}

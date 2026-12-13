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
    eprintln!("[main] start");
    litenote_lib::run();
    eprintln!("[main] run returned");
}

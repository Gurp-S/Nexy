// 发布时不要弹出控制台窗口。
// debug 构建保留控制台便于看日志，release 隐藏。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    eprintln!("[main] start");
    litenote_lib::run();
    eprintln!("[main] run returned");
}

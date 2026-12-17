/// 局域网配对同步（0.5.8）：同一局域网两台 Nexy 直接互传快照，不经过任何账号/云服务。
///
/// 拓扑：每个实例有一个极简 HTTP 服务（TcpListener，0.0.0.0 随机端口，只接受私网来源），
/// 用 X-Nexy-Token 校验已配对的设备；UDP 47321 广播只用于发现主机。
///   POST /pair?      body JSON {code,name,port,token}  6 位一次性配对码（5 分钟）换对方信息
///   GET  /snapshot?token=...                           返回我方缓存的快照文本
///   POST /snapshot?token=... body=对方合并后的快照     放入 incoming 队列，JS 轮询后合并入库
/// 合并逻辑全在 JS（data-safety.js mergeSnapshots），Rust 只做通道与配对。
use serde::Serialize;
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

const UDP_PORT: u16 = 47321;
/// TCP 固定优先端口：配对地址长期稳定（防火墙规则/手动填地址不用
/// 每次改）；被占则用上次成功端口（lan-port.txt），再不行随机。
const FIXED_PORT: u16 = 47322;
const DISCOVER_MSG: &[u8] = b"NEXY_DISCOVER_V1";
const PAIR_TTL_SECS: u64 = 300;
/// 配对码连续失败上限：达到即作废当前码，防局域网内暴力枚举 6 位码
const PAIR_MAX_FAILS: u32 = 5;
/// 配对失败后下一次尝试的最小间隔（限速，同样防枚举）
const PAIR_FAIL_DELAY: Duration = Duration::from_millis(500);
/// 请求 body 上限：超限回 413，不截断后当坏快照处理
const MAX_BODY_BYTES: usize = 8 * 1024 * 1024;
/// incoming 队列上限：只留最近几份快照，超限丢最旧，防对方狂推撑爆内存
const INCOMING_CAP: usize = 8;

struct Paired {
    addr: String,
    port: u16,
    name: String,
    token: String,
}

struct State {
    token: String,
    name: String,
    port: u16,
    started: bool,
    code: Option<String>,
    code_exp: u64,
    code_fails: u32,
    last_pair_fail: Option<Instant>,
    paired: Vec<Paired>,
    incoming: Vec<String>,
    snapshot: String,
}

/// 取状态锁：poison（持锁线程 panic）时恢复内部数据继续用，
/// 不让一次 panic 把局域网同步永久打死（旧版 lock().unwrap()
/// 会连环 panic、map_err 的命令则永远报错）。
fn lock_state() -> std::sync::MutexGuard<'static, State> {
    st().lock().unwrap_or_else(|e| e.into_inner())
}

fn st() -> &'static Mutex<State> {
    static S: OnceLock<Mutex<State>> = OnceLock::new();
    S.get_or_init(|| {
        Mutex::new(State {
            token: String::new(),
            name: String::new(),
            port: 0,
            started: false,
            code: None,
            code_exp: 0,
            code_fails: 0,
            last_pair_fail: None,
            paired: Vec::new(),
            incoming: Vec::new(),
            snapshot: String::new(),
        })
    })
}

#[derive(Serialize, Clone)]
pub struct ServerInfo {
    pub port: u16,
    pub token: String,
    pub name: String,
}

#[derive(Serialize, Clone)]
pub struct HostInfo {
    pub code: String,
    pub port: u16,
    pub addrs: Vec<String>,
    pub name: String,
}

#[derive(Serialize, Clone)]
pub struct FoundHost {
    pub addr: String,
    pub name: String,
    pub port: u16,
}

#[derive(Serialize, Clone)]
pub struct PeerInfo {
    pub addr: String,
    pub port: u16,
    pub name: String,
    pub token: String,
}

#[derive(Serialize)]
pub struct PollResult {
    pub paired: Vec<PeerInfo>,
    pub incoming: Vec<String>,
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/* 随机数：std 无 RNG，用 OS 种子的 RandomState（SipHash 密钥来自系统随机源）拼够位数 */
fn rand_hex(nbytes: usize) -> String {
    use std::hash::{BuildHasher, Hasher};
    let mut out = String::new();
    while out.len() < nbytes * 2 {
        let h = std::collections::hash_map::RandomState::new().build_hasher().finish();
        out.push_str(&format!("{:016x}", h));
    }
    out.truncate(nbytes * 2);
    out
}

fn device_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "Nexy 设备".to_string())
}

fn is_lan_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback() || v4.is_private() || v4.is_link_local(),
        IpAddr::V6(v6) => v6.is_loopback(),
    }
}

/* 出站网卡 IPv4（UDP connect 不发包，只让系统选路） */
fn local_ipv4() -> Option<Ipv4Addr> {
    let s = UdpSocket::bind("0.0.0.0:0").ok()?;
    s.connect("8.8.8.8:80").ok()?;
    match s.local_addr().ok()?.ip() {
        IpAddr::V4(v4) => Some(v4),
        _ => None,
    }
}

/// 按候选顺序绑端口：固定优先 -> 上次成功 -> 随机（0）。
fn bind_preferred(candidates: &[u16]) -> std::io::Result<TcpListener> {
    let mut last_err: Option<std::io::Error> = None;
    for &port in candidates {
        match TcpListener::bind(("0.0.0.0", port)) {
            Ok(lis) => return Ok(lis),
            Err(e) => last_err = Some(e),
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::new(std::io::ErrorKind::AddrInUse, "无可用端口")))
}

fn ensure_started(app: &AppHandle) -> Result<ServerInfo, String> {
    let mut s = lock_state();
    if s.started {
        return Ok(ServerInfo { port: s.port, token: s.token.clone(), name: s.name.clone() });
    }
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    if s.token.is_empty() {
        let path = dir.join("lan-token.txt");
        let token = match std::fs::read_to_string(&path) {
            Ok(t) if t.trim().len() >= 16 => t.trim().to_string(),
            _ => {
                let t = rand_hex(16);
                let _ = std::fs::create_dir_all(&dir);
                let _ = std::fs::write(&path, &t);
                t
            }
        };
        s.token = token;
    }
    if s.name.is_empty() {
        s.name = device_name();
    }
    let saved_port = std::fs::read_to_string(dir.join("lan-port.txt"))
        .ok()
        .and_then(|t| t.trim().parse::<u16>().ok())
        .filter(|&p| p > 0 && p != FIXED_PORT);
    let mut candidates = vec![FIXED_PORT];
    if let Some(p) = saved_port {
        candidates.push(p);
    }
    candidates.push(0);
    let lis = bind_preferred(&candidates).map_err(|e| format!("局域网端口监听失败：{e}"))?;
    let port = lis.local_addr().map_err(|e| e.to_string())?.port();
    // 记住本次成功端口：固定端口被占时下次优先回这个端口，地址稳定
    let _ = std::fs::create_dir_all(&dir);
    let _ = std::fs::write(dir.join("lan-port.txt"), port.to_string());
    s.port = port;
    s.started = true;
    let name = s.name.clone();
    let info = ServerInfo { port, token: s.token.clone(), name: s.name.clone() };
    drop(s);
    std::thread::spawn(move || accept_loop(lis));
    let _ = std::thread::Builder::new()
        .name("nexy-udp".into())
        .spawn(move || udp_loop(name, port));
    Ok(info)
}

fn accept_loop(lis: TcpListener) {
    for conn in lis.incoming() {
        if let Ok(stream) = conn {
            std::thread::spawn(move || {
                let _ = handle_conn(stream);
            });
        }
    }
}

fn udp_loop(name: String, port: u16) {
    let sock = match UdpSocket::bind(("0.0.0.0", UDP_PORT)) {
        Ok(s) => s,
        Err(_) => return, /* 端口被占（同机多开/其它程序）：发现不可用，手动填地址仍可用 */
    };
    let reply = format!("{{\"name\":{},\"port\":{}}}", serde_json::to_string(&name).unwrap_or_else(|_| "\"Nexy\"".into()), port);
    let mut buf = [0u8; 256];
    loop {
        let Ok((n, src)) = sock.recv_from(&mut buf) else { continue };
        if buf[..n].starts_with(DISCOVER_MSG) {
            let _ = sock.send_to(reply.as_bytes(), src);
        }
    }
}

fn find_bytes(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

fn respond(mut s: &TcpStream, status: u16, reason: &str, ctype: &str, body: &str) {
    let head = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        status, reason, ctype, body.len()
    );
    let _ = s.write_all(head.as_bytes());
    let _ = s.write_all(body.as_bytes());
    let _ = s.flush();
}

fn query_param(query: &str, key: &str) -> Option<String> {
    for part in query.split('&') {
        if let Some(v) = part.strip_prefix(&format!("{}=", key)) {
            return Some(v.to_string());
        }
    }
    None
}

fn handle_conn(mut s: TcpStream) -> std::io::Result<()> {
    let _ = s.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = s.set_write_timeout(Some(Duration::from_secs(5)));
    let ip = s.peer_addr().map(|a| a.ip()).unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED));
    if !is_lan_ip(ip) {
        respond(&s, 403, "Forbidden", "text/plain", "forbidden");
        return Ok(());
    }
    let mut buf: Vec<u8> = Vec::new();
    let mut tmp = [0u8; 4096];
    let head_end = loop {
        let n = s.read(&mut tmp)?;
        if n == 0 {
            return Ok(());
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = find_bytes(&buf, b"\r\n\r\n") {
            break pos;
        }
        if buf.len() > 64 * 1024 {
            respond(&s, 400, "Bad Request", "text/plain", "too large");
            return Ok(());
        }
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
    let mut lines = head.split("\r\n");
    let first = lines.next().unwrap_or("");
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let target = parts.next().unwrap_or("").to_string();
    let content_len_raw: Option<String> = lines.find_map(|l| {
        let (k, v) = l.split_once(':')?;
        if k.eq_ignore_ascii_case("content-length") { Some(v.trim().to_string()) } else { None }
    });
    // 解析不了（溢出/非数字）按超限处理，不当 0 放行
    let content_len: usize = match &content_len_raw {
        None => 0,
        Some(raw) => raw.parse().unwrap_or(usize::MAX),
    };
    // body 超 8MB 直接 413（不读完、不截断）：快照正常远小于此，
    // 超限要么是坏客户端要么是攻击，截断入队只会污染合并。
    if content_len > MAX_BODY_BYTES {
        respond(&s, 413, "Payload Too Large", "text/plain", "payload too large");
        return Ok(());
    }
    let mut body = buf[head_end + 4..].to_vec();
    while body.len() < content_len {
        let n = s.read(&mut tmp)?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&tmp[..n]);
    }
    body.truncate(content_len);
    let body = String::from_utf8_lossy(&body).to_string();
    let (path, query) = match target.split_once('?') {
        Some((p, q)) => (p, q),
        None => (target.as_str(), ""),
    };
    match (method.as_str(), path) {
        ("GET", "/ping") => {
            let (name, port) = {
                let g = lock_state();
                (g.name.clone(), g.port)
            };
            let body = format!("{{\"name\":{},\"port\":{}}}", serde_json::to_string(&name).unwrap_or_else(|_| "\"Nexy\"".into()), port);
            respond(&s, 200, "OK", "application/json", &body);
        }
        ("POST", "/pair") => {
            respond(&s, 200, "OK", "application/json", &pair_handle(&body, &ip));
        }
        ("GET", "/snapshot") => {
            let g = lock_state();
            if query_param(query, "token").as_deref() != Some(g.token.as_str()) || g.token.is_empty() {
                drop(g);
                respond(&s, 401, "Unauthorized", "text/plain", "unauthorized");
            } else {
                let snap = g.snapshot.clone();
                drop(g);
                respond(&s, 200, "OK", "text/plain; charset=utf-8", &snap);
            }
        }
        ("POST", "/snapshot") => {
            let mut g = lock_state();
            if query_param(query, "token").as_deref() != Some(g.token.as_str()) || g.token.is_empty() {
                drop(g);
                respond(&s, 401, "Unauthorized", "text/plain", "unauthorized");
            } else {
                g.incoming.push(body);
                while g.incoming.len() > INCOMING_CAP {
                    g.incoming.remove(0); // 丢最旧，只留最近几份
                }
                drop(g);
                respond(&s, 200, "OK", "text/plain", "ok");
            }
        }
        _ => respond(&s, 404, "Not Found", "text/plain", "not found"),
    }
    Ok(())
}

/* 配对请求处理：校验一次性配对码，成功就把对方加入 paired 队列（等前端轮询取走）。
   防枚举：失败后 500ms 内下一次尝试先等满间隔；连续失败 5 次作废
   当前码（主机需重新开启配对拿新码）。 */
fn pair_handle(body: &str, ip: &IpAddr) -> String {
    let v: serde_json::Value = serde_json::from_str(body).unwrap_or(serde_json::Value::Null);
    let code = v["code"].as_str().unwrap_or("");
    let name = v["name"].as_str().unwrap_or("Nexy 设备").to_string();
    let port = v["port"].as_u64().unwrap_or(0) as u16;
    let token = v["token"].as_str().unwrap_or("").to_string();
    // 限速等待不持锁：算出还要等多久就放锁 sleep，免得堵住其它请求
    let wait = {
        let g = lock_state();
        g.last_pair_fail.and_then(|t| PAIR_FAIL_DELAY.checked_sub(t.elapsed()))
    };
    if let Some(wait) = wait {
        std::thread::sleep(wait);
    }
    let mut g = lock_state();
    let ok = port > 0 && token.len() >= 16 && g.code.as_deref() == Some(code)
        && !code.is_empty() && now_secs() <= g.code_exp;
    if !ok {
        g.code_fails += 1;
        g.last_pair_fail = Some(Instant::now());
        if g.code_fails >= PAIR_MAX_FAILS {
            g.code = None;
            g.code_exp = 0;
            g.code_fails = 0;
        }
        return "{\"ok\":false,\"error\":\"配对码错误或已过期\"}".to_string();
    }
    g.code = None;
    g.code_exp = 0;
    g.code_fails = 0;
    g.last_pair_fail = None;
    g.paired.push(Paired { addr: ip.to_string(), port, name, token });
    let reply = serde_json::json!({ "ok": true, "name": g.name, "port": g.port, "token": g.token });
    reply.to_string()
}

/* 极简 HTTP 客户端：单请求单响应，Connection: close */
fn http_call(addr: &str, port: u16, method: &str, target: &str, body: Option<&str>) -> Result<(u16, String), String> {
    let sa: SocketAddr = format!("{}:{}", addr, port)
        .parse()
        .map_err(|_| "地址格式应为 IP:端口".to_string())?;
    let mut s = TcpStream::connect_timeout(&sa, Duration::from_secs(4))
        .map_err(|e| format!("连接失败：{e}"))?;
    let _ = s.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = s.set_write_timeout(Some(Duration::from_secs(10)));
    let b = body.unwrap_or("");
    let mut req = format!(
        "{} {} HTTP/1.1\r\nHost: {}:{}\r\nConnection: close\r\n",
        method, target, addr, port
    );
    if body.is_some() {
        req.push_str(&format!("Content-Type: application/json\r\nContent-Length: {}\r\n", b.len()));
    }
    req.push_str("\r\n");
    s.write_all(req.as_bytes()).map_err(|e| e.to_string())?;
    if body.is_some() {
        s.write_all(b.as_bytes()).map_err(|e| e.to_string())?;
    }
    let _ = s.flush();
    let mut raw = Vec::new();
    s.read_to_end(&mut raw).map_err(|e| format!("读取响应失败：{e}"))?;
    let pos = find_bytes(&raw, b"\r\n\r\n").ok_or_else(|| "对方响应格式不正确".to_string())?;
    let head = String::from_utf8_lossy(&raw[..pos]);
    let status: u16 = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|c| c.parse().ok())
        .ok_or_else(|| "对方响应格式不正确".to_string())?;
    Ok((status, String::from_utf8_lossy(&raw[pos + 4..]).to_string()))
}

/* ---------------- Tauri 命令 ---------------- */

#[tauri::command]
pub fn lan_server_start(app: AppHandle) -> Result<ServerInfo, String> {
    ensure_started(&app)
}

#[tauri::command]
pub fn lan_set_local_snapshot(text: String) {
    lock_state().snapshot = text;
}

#[tauri::command]
pub fn lan_host_begin(app: AppHandle) -> Result<HostInfo, String> {
    let info = ensure_started(&app)?;
    let code = format!("{:06}", rand_hex(8).chars().take(8).fold(0u64, |a, c| a.wrapping_mul(31).wrapping_add(c as u64)) % 1_000_000);
    {
        let mut g = lock_state();
        g.code = Some(code.clone());
        g.code_exp = now_secs() + PAIR_TTL_SECS;
        g.code_fails = 0; // 新码重新计数；last_pair_fail 保留，限速不断档
    }
    let addrs = local_ipv4().map(|v| vec![v.to_string()]).unwrap_or_default();
    Ok(HostInfo { code, port: info.port, addrs, name: info.name })
}

#[tauri::command]
pub fn lan_find_hosts(timeout_ms: Option<u64>) -> Vec<FoundHost> {
    let sock = match UdpSocket::bind("0.0.0.0:0") {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };
    let _ = sock.set_broadcast(true);
    let _ = sock.set_read_timeout(Some(Duration::from_millis(250)));
    let _ = sock.send_to(DISCOVER_MSG, format!("255.255.255.255:{}", UDP_PORT));
    /* Windows 上 255.255.255.255 有时不出网卡：再按本机 IP 的 /24 广播地址发一份 */
    if let Some(v4) = local_ipv4() {
        let mut o = v4.octets();
        o[3] = 255;
        let _ = sock.send_to(DISCOVER_MSG, format!("{}.{}.{}.{}:{}", o[0], o[1], o[2], o[3], UDP_PORT));
    }
    let deadline = Instant::now() + Duration::from_millis(timeout_ms.unwrap_or(900).clamp(200, 3000));
    let mut seen = std::collections::HashSet::new();
    let mut out: Vec<FoundHost> = Vec::new();
    let mut buf = [0u8; 512];
    loop {
        if Instant::now() >= deadline {
            break;
        }
        let Ok((n, src)) = sock.recv_from(&mut buf) else { continue };
        let Ok(v) = serde_json::from_slice::<serde_json::Value>(&buf[..n]) else { continue };
        let addr = src.ip().to_string();
        let port = v["port"].as_u64().unwrap_or(0) as u16;
        if port == 0 || !seen.insert((addr.clone(), port)) {
            continue;
        }
        out.push(FoundHost {
            addr,
            name: v["name"].as_str().unwrap_or("Nexy 设备").to_string(),
            port,
        });
    }
    out
}

#[tauri::command]
pub fn lan_pair(app: AppHandle, target: String, code: String) -> Result<PeerInfo, String> {
    let info = ensure_started(&app)?;
    let sa: SocketAddr = target.trim().parse().map_err(|_| "地址格式应为 IP:端口，例如 192.168.1.5:51234".to_string())?;
    let body = serde_json::json!({ "code": code.trim(), "name": info.name, "port": info.port, "token": info.token }).to_string();
    let (status, resp) = http_call(&sa.ip().to_string(), sa.port(), "POST", "/pair", Some(&body))?;
    let v: serde_json::Value = serde_json::from_str(&resp).unwrap_or(serde_json::Value::Null);
    if status != 200 || v["ok"].as_bool() != Some(true) {
        let msg = v["error"].as_str().unwrap_or("配对失败（对方未开启配对或地址不对）");
        return Err(msg.to_string());
    }
    Ok(PeerInfo {
        addr: sa.ip().to_string(),
        port: v["port"].as_u64().unwrap_or(0) as u16,
        name: v["name"].as_str().unwrap_or("Nexy 设备").to_string(),
        token: v["token"].as_str().unwrap_or("").to_string(),
    })
}

#[tauri::command]
pub fn lan_poll() -> PollResult {
    let mut g = lock_state();
    let paired = g.paired.drain(..).map(|p| PeerInfo { addr: p.addr, port: p.port, name: p.name, token: p.token }).collect();
    let incoming = g.incoming.drain(..).collect();
    PollResult { paired, incoming }
}

#[tauri::command]
pub fn lan_fetch(addr: String, port: u16, token: String) -> Result<String, String> {
    let (status, body) = http_call(&addr, port, "GET", &format!("/snapshot?token={}", token), None)?;
    match status {
        200 => Ok(body),
        401 | 403 => Err("对方已不再信任此设备，请重新配对".to_string()),
        _ => Err(format!("对方返回 HTTP {}", status)),
    }
}

#[tauri::command]
pub fn lan_push(addr: String, port: u16, token: String, text: String) -> Result<(), String> {
    let (status, _) = http_call(&addr, port, "POST", &format!("/snapshot?token={}", token), Some(&text))?;
    match status {
        200 => Ok(()),
        401 | 403 => Err("对方已不再信任此设备，请重新配对".to_string()),
        413 => Err("快照超过 8MB 上限，对方已拒绝".to_string()),
        _ => Err(format!("对方返回 HTTP {}", status)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /* 单测试串行覆盖协议全流程（全局 State 每进程一份，不能并行：
       用真实 TCP 回环 + 与前端相同的 http_call 客户端模拟“对方设备”）。
       需要 AppHandle 的 lan_server_start/lan_host_begin 不在此覆盖。 */
    #[test]
    fn lan_pair_and_sync_protocol() {
        let lis = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = lis.local_addr().unwrap().port();
        std::thread::spawn(move || accept_loop(lis));

        let host_token = "hosttoken0123456789abcdef";
        let snap = "{\"updatedAt\":1,\"groups\":[],\"tasks\":[]}";
        {
            let mut g = lock_state();
            g.token = host_token.into();
            g.name = "HostPC".into();
            g.port = port;
            g.code = Some("123456".into());
            g.code_exp = now_secs() + PAIR_TTL_SECS;
            g.code_fails = 0;
            g.last_pair_fail = None;
            g.paired.clear();
            g.incoming.clear();
            g.snapshot = snap.into();
        }

        /* 1. 正确配对码：返回主机信息，并把对方放进 paired 队列 */
        let join_token = "jointoken0123456789abcdef";
        let body = serde_json::json!({
            "code": "123456", "name": "JoinPC", "port": 55001, "token": join_token
        }).to_string();
        let (status, resp) = http_call("127.0.0.1", port, "POST", "/pair", Some(&body)).unwrap();
        let v: serde_json::Value = serde_json::from_str(&resp).unwrap();
        assert_eq!(status, 200);
        assert_eq!(v["ok"].as_bool(), Some(true));
        assert_eq!(v["name"].as_str(), Some("HostPC"));
        assert_eq!(v["port"].as_u64(), Some(port as u64));
        assert_eq!(v["token"].as_str(), Some(host_token));
        {
            let g = lock_state();
            assert_eq!(g.paired.len(), 1);
            assert_eq!(g.paired[0].addr, "127.0.0.1");
            assert_eq!(g.paired[0].port, 55001);
            assert_eq!(g.paired[0].name, "JoinPC");
            assert_eq!(g.paired[0].token, join_token);
            assert!(g.code.is_none(), "配对码应一次性用完即废");
        }

        /* 2. 同一配对码第二次使用失败 */
        let (_, resp) = http_call("127.0.0.1", port, "POST", "/pair", Some(&body)).unwrap();
        let v: serde_json::Value = serde_json::from_str(&resp).unwrap();
        assert_eq!(v["ok"].as_bool(), Some(false));
        assert_eq!(lock_state().paired.len(), 1);

        /* 3. 快照拉取：错令牌 401，对令牌拿到缓存快照 */
        let (status, _) = http_call("127.0.0.1", port, "GET", "/snapshot?token=wrong", None).unwrap();
        assert_eq!(status, 401);
        let (status, got) = http_call("127.0.0.1", port, "GET", &format!("/snapshot?token={}", host_token), None).unwrap();
        assert_eq!(status, 200);
        assert_eq!(got, snap);

        /* 4. 推送快照：错令牌 401 不入队，对令牌入队并由 poll 取走 */
        let pushed = "{\"updatedAt\":2,\"groups\":[],\"tasks\":[{\"id\":\"x\"}]}";
        let (status, _) = http_call("127.0.0.1", port, "POST", "/snapshot?token=wrong", Some(pushed)).unwrap();
        assert_eq!(status, 401);
        let (status, _) = http_call("127.0.0.1", port, "POST", &format!("/snapshot?token={}", host_token), Some(pushed)).unwrap();
        assert_eq!(status, 200);
        let polled = lan_poll();
        assert_eq!(polled.paired.len(), 1);
        assert_eq!(polled.incoming, vec![pushed.to_string()]);
        assert!(lan_poll().incoming.is_empty(), "incoming 取走后应清空");

        /* 5. 过期码 / 错误码 / 未开启配对 均拒绝 */
        {
            let mut g = lock_state();
            g.code = Some("654321".into());
            g.code_exp = now_secs() - 1;
            g.code_fails = 0;
            g.last_pair_fail = None;
        }
        let expired = serde_json::json!({
            "code": "654321", "name": "X", "port": 1, "token": join_token
        }).to_string();
        let (_, resp) = http_call("127.0.0.1", port, "POST", "/pair", Some(&expired)).unwrap();
        assert_eq!(serde_json::from_str::<serde_json::Value>(&resp).unwrap()["ok"].as_bool(), Some(false));
        {
            let mut g = lock_state();
            g.code = None;
            g.code_exp = 0;
        }
        let (_, resp) = http_call("127.0.0.1", port, "POST", "/pair", Some(&body)).unwrap();
        assert_eq!(serde_json::from_str::<serde_json::Value>(&resp).unwrap()["ok"].as_bool(), Some(false));
        assert_eq!(lock_state().paired.len(), 0);

        /* 6. 未知路径 404、/ping 可用 */
        let (status, _) = http_call("127.0.0.1", port, "GET", "/nope", None).unwrap();
        assert_eq!(status, 404);
        let (status, pong) = http_call("127.0.0.1", port, "GET", "/ping", None).unwrap();
        assert_eq!(status, 200);
        assert_eq!(serde_json::from_str::<serde_json::Value>(&pong).unwrap()["name"].as_str(), Some("HostPC"));

        /* 7. 配对限速 + 失败 5 次作废码：
           先错 1 次，紧接着的正确尝试被限速约 500ms 后仍成功；
           再开新码连错 5 次，之后正确码也被拒（码已作废）。 */
        let pair_body = |code: &str| serde_json::json!({
            "code": code, "name": "JoinPC", "port": 55001, "token": join_token
        }).to_string();
        {
            let mut g = lock_state();
            g.code = Some("111111".into());
            g.code_exp = now_secs() + PAIR_TTL_SECS;
            g.code_fails = 0;
            g.last_pair_fail = None;
            g.paired.clear();
        }
        let (_, resp) = http_call("127.0.0.1", port, "POST", "/pair", Some(&pair_body("000000"))).unwrap();
        assert_eq!(serde_json::from_str::<serde_json::Value>(&resp).unwrap()["ok"].as_bool(), Some(false));
        let t0 = Instant::now();
        let (_, resp) = http_call("127.0.0.1", port, "POST", "/pair", Some(&pair_body("111111"))).unwrap();
        assert_eq!(serde_json::from_str::<serde_json::Value>(&resp).unwrap()["ok"].as_bool(), Some(true),
            "错 1 次不作废，限速后正确码仍可配对");
        assert!(t0.elapsed() >= Duration::from_millis(400),
            "失败后下一次尝试应被限速约 500ms，实际 {:?}", t0.elapsed());
        {
            let mut g = lock_state();
            g.code = Some("222222".into());
            g.code_exp = now_secs() + PAIR_TTL_SECS;
            g.code_fails = 0;
            g.last_pair_fail = None;
            g.paired.clear();
        }
        for i in 0..PAIR_MAX_FAILS {
            let (_, resp) = http_call("127.0.0.1", port, "POST", "/pair", Some(&pair_body("999999"))).unwrap();
            assert_eq!(serde_json::from_str::<serde_json::Value>(&resp).unwrap()["ok"].as_bool(), Some(false), "第 {} 次错码", i + 1);
        }
        assert!(lock_state().code.is_none(), "连续失败 5 次作废配对码");
        let (_, resp) = http_call("127.0.0.1", port, "POST", "/pair", Some(&pair_body("222222"))).unwrap();
        assert_eq!(serde_json::from_str::<serde_json::Value>(&resp).unwrap()["ok"].as_bool(), Some(false),
            "作废后正确码也拒绝");
        assert_eq!(lock_state().paired.len(), 0);

        /* 8. body 超 8MB 回 413（只发头不发 body，服务端应直接拒） */
        {
            use std::io::{Read as _, Write as _};
            let mut raw = TcpStream::connect(("127.0.0.1", port)).unwrap();
            raw.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let head = format!(
                "POST /snapshot?token={} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                host_token, MAX_BODY_BYTES + 1
            );
            raw.write_all(head.as_bytes()).unwrap();
            let mut resp = String::new();
            let _ = raw.read_to_string(&mut resp);
            assert!(resp.starts_with("HTTP/1.1 413"), "超限应回 413，实际：{}", resp.lines().next().unwrap_or(""));
            assert!(lan_poll().incoming.is_empty(), "超限 body 不入队");
        }

        /* 9. incoming 队列限 8 丢最旧 */
        for i in 0..(INCOMING_CAP + 2) {
            let (status, _) = http_call(
                "127.0.0.1", port, "POST",
                &format!("/snapshot?token={}", host_token),
                Some(&format!("snap-{i}")),
            ).unwrap();
            assert_eq!(status, 200);
        }
        let polled = lan_poll();
        assert_eq!(polled.incoming.len(), INCOMING_CAP);
        assert_eq!(polled.incoming.first().map(|x| x.as_str()), Some("snap-2"), "最旧两份被丢");
        assert_eq!(polled.incoming.last().map(|x| x.as_str()), Some("snap-9"));

        /* 10. 端口偏好：首选被占回落随机，首选可用就用首选 */
        let occupied = TcpListener::bind("127.0.0.1:0").unwrap();
        let occupied_port = occupied.local_addr().unwrap().port();
        let lis = bind_preferred(&[occupied_port, 0]).unwrap();
        assert_ne!(lis.local_addr().unwrap().port(), occupied_port, "首选被占应回落");
        drop(lis);
        drop(occupied);
        let free_port = {
            let l = TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        let lis = bind_preferred(&[free_port, 0]).unwrap();
        assert_eq!(lis.local_addr().unwrap().port(), free_port, "首选可用应绑定首选");
        drop(lis);

        /* 11. lock poison 恢复：持锁 panic 后状态仍可读写 */
        let poisoner = std::thread::spawn(|| {
            let _g = st().lock().unwrap();
            panic!("模拟持锁 panic");
        });
        assert!(poisoner.join().is_err());
        lan_set_local_snapshot("after-poison".into());
        assert_eq!(lock_state().snapshot, "after-poison", "poison 后 lock_state 恢复");
        let (status, got) = http_call("127.0.0.1", port, "GET", &format!("/snapshot?token={}", host_token), None).unwrap();
        assert_eq!(status, 200);
        assert_eq!(got, "after-poison", "poison 后协议仍可用");
    }
}

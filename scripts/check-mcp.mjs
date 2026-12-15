/* MCP 接线检查：单工具 schema、--mcp 入口、设置复制、面板轮询、SQL 桥。
   真机协议实测在 F 机跑 exe --mcp 发 JSON-RPC（见 NEXY.md 记录）。 */
import { readFileSync } from 'node:fs';

const read = p => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
let pass = 0, fail = 0;
const ok = (cond, name) => { if (cond) pass++; else { fail++; console.error('FAIL', name); } };

const mcp = read('src-tauri/src/mcp.rs');
const main = read('src-tauri/src/main.rs');
const lib = read('src-tauri/src/lib.rs');
const store = read('src/store.js');
const index = read('src/index.html');
const settingsData = read('src/settings-data.js');
const boot = read('src/boot.js');

ok(mcp.includes('"name": "nexy"'), '单工具名 nexy');
ok(mcp.includes('"enum": ["list", "add", "complete", "update"]'), 'action 四值');
ok(mcp.includes('"enum": ["pending", "ongoing"]'), 'status 无 done（完成走 complete）');
ok(mcp.includes('"enum": ["high", "medium", "low"]'), 'priority 三档无 none');
ok(mcp.includes('include_done') && mcp.includes('"maximum": 50'), 'list 防噪声参数');
ok(mcp.includes("completed_by='agent'"), 'complete 写 agent 蓝勾');
ok(mcp.includes('already_done'), '重复 complete 不重复生成');
ok(mcp.includes('next_repeat_due'), '重复任务生成下一条');
ok(mcp.includes('mcp_rev'), '写库 bump mcp_rev 通知面板');
ok(!/DELETE FROM tasks/.test(mcp), '无删除任务路径');
ok(main.includes('"--mcp"') && main.includes('run_stdio'), '同 exe --mcp 入口');
ok(lib.includes('pub mod mcp') && lib.includes('mcp_config_text'), 'lib 注册 mcp 与配置命令');
ok(store.includes("plugin:sql|load") && store.includes("plugin:sql|execute") && store.includes("plugin:sql|select"),
  'SQL 手动桥（全局 Tauri 不注入 plugin-sql JS）');
ok(store.includes('legacy') && store.includes('webData()'), 'localStorage 旧数据迁移');
ok(store.includes('getMcpRev') && store.includes('isSavePending'), '面板轮询接口');
ok(index.includes('copy-mcp-config') && index.includes('Agent / MCP'), '设置页 MCP 入口');
ok(settingsData.includes('copy-mcp-config') && settingsData.includes('startMcpWatch'), '复制配置 + 外部变更重载');
ok(boot.includes('startMcpWatch()'), '启动开启 MCP 轮询');
/* 0.5.8 不发布 npm：应用内一键接入（写客户端配置 / WindowsApps 转发器） */
const mi = read('src-tauri/src/mcp_install.rs');
ok(lib.includes('pub mod mcp_install') && lib.includes('mcp_install_clients') && lib.includes('mcp_install_cli'),
  'lib 注册 mcp_install 命令');
ok(main.includes('"--install-cli"') && main.includes('install_cli'), '同 exe --install-cli 入口');
ok(mi.includes('entry("mcpServers")') && mi.includes('.nexy-bak'), '写客户端配置只合并 nexy 且先备份');
ok(mi.includes('未改动') && !mi.includes('remove_file(&target.path)'), '非法 JSON 拒写且不删原文件');
ok(index.includes('data-act="mcp-install-clients"') && index.includes('data-act="mcp-install-cli"'), '设置页两个接入按钮');
ok(settingsData.includes("'mcp-install-clients'") && settingsData.includes("'mcp-install-cli'"), '前端两个接入动作');


ok(mcp.includes('"start"') && mcp.includes('"snooze"') && mcp.includes('start_at') && mcp.includes('snooze_until'), 'MCP 开始日/暂缓参数与列');
ok(mcp.includes('log_activity') && mcp.includes('activity_log'), 'MCP 写活动日志');
console.log(`check-mcp: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);

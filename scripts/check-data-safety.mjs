#!/usr/bin/env node
// Nexy 数据安全纯逻辑检查（零依赖）：快照序列化/解析归一化/
// 同步冲突判断/Markdown 导出/备份文件名。
// 用法：npm run check:data
//       node scripts/check-data-safety.mjs --root DIR  # 注入验证
import { createRequire } from 'node:module';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const rootIdx = args.indexOf('--root');
const ROOT = rootIdx >= 0
  ? resolve(args[rootIdx + 1])
  : resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const D = require(join(ROOT, 'src/data-safety.js'));

let checks = 0;
const failures = [];
function eq(actual, want, label) {
  checks++;
  if (actual !== want) failures.push(`${label}：期望 ${want}，实际 ${actual}`);
}
function ok(cond, label) { checks++; if (!cond) failures.push(label); }

const groups = [{ id: 'g0', name: '收件箱', fixed: true }, { id: 'g1', name: '开发' }];
const tasks = [
  { id: 't1', gid: 'g1', title: '写周报', note: '附上数据', status: 'ongoing', done: false,
    createdAt: 1000, due: '2026-12-12', priority: 1, completedAt: 0, source: 'user',
    preview: '', agentSession: '', sequential: false, views: 3, noveltyBonus: 0,
    remindAt: 1797000000000, remindedAt: 0, repeat: 'weekly',
    subtasks: [{ id: 's1', title: '收集数据', done: true, due: '', priority: 2, completedAt: 2500, completedBy: 'agent' }],
    files: [{ name: 'a.txt', size: '1 KB', path: 'D:\\a.txt', checked: true, missing: false }] },
  { id: 't2', gid: 'g0', title: '买牛奶', note: '', status: 'pending', done: true,
    createdAt: 2000, due: '', priority: 3, completedAt: 3000, completedBy: 'agent', source: 'user',
    preview: '', agentSession: '', sequential: false, views: 0, noveltyBonus: 0,
    subtasks: [], files: [] },
];

// 快照往返：updatedAt/groups/tasks 原样回来
const text = D.snapshotText(groups, tasks, 123456789, 123456789);
const snap = D.parseSnapshot(text);
ok(!!snap, '快照可解析');
eq(snap.updatedAt, 123456789, '快照 updatedAt 往返');
eq(snap.groups.length, 2, '快照 groups 往返');
eq(snap.tasks.length, 2, '快照 tasks 往返');
eq(snap.tasks[0].title, '写周报', '任务标题往返');
eq(snap.tasks[0].remindAt, 1797000000000, '0.5.7 提醒时刻快照往返');
eq(snap.tasks[1].remindAt, 0, '旧任务无提醒字段归一化为 0');
eq(snap.tasks[0].repeat, 'weekly', '重复档快照往返');
eq(snap.tasks[1].repeat, '', '旧任务无 repeat 归一化为空');
eq(snap.tasks[0].subtasks[0].done, true, '子任务往返');
eq(snap.tasks[1].completedBy, 'agent', '蓝绿勾：任务 completedBy=agent 快照往返');
eq(snap.tasks[0].subtasks[0].completedBy, 'agent', '蓝绿勾：子任务 completedBy=agent 快照往返');
eq(snap.tasks[0].subtasks[0].completedAt, 2500, '子任务 completedAt 快照往返');
eq(snap.tasks[0].completedBy, 'human', '蓝绿勾：旧任务无 completedBy 默认 human');
eq(snap.tasks[0].files[0].path, 'D:\\a.txt', '附件路径往返');
eq(JSON.parse(text).kind, 'nexy-snapshot', '快照 kind 标记');
eq(D.NEXY_SYNC_FILE, 'nexy-sync.json', '同步固定文件名');
// 同步紧凑版：无缩进、更小、往返等价；备份/导出默认版仍带缩进
const compactText = D.snapshotText(groups, tasks, 123456789, 123456789, true);
ok(compactText.length < text.length && !compactText.includes('\n'),
   '同步紧凑快照更小且无换行缩进');
eq(D.parseSnapshot(compactText).tasks.length, 2, '紧凑快照往返等价');
ok(text.includes('\n  '), '默认快照保留缩进可读');

// 旧导出格式兼容：无 updatedAt 时用 exportedAt
const legacy = D.parseSnapshot(JSON.stringify({
  app: 'LiteNote', exportedAt: '2026-12-11T00:00:00.000Z', groups, tasks,
}));
ok(!!legacy, '旧 LiteNote 导出可解析');
eq(legacy.updatedAt, Date.parse('2026-12-11T00:00:00.000Z'), '旧格式 updatedAt 取 exportedAt');

// 坏数据不覆盖：返回 null
eq(D.parseSnapshot(''), null, '空文本返回 null');
eq(D.parseSnapshot('不是JSON'), null, '坏 JSON 返回 null');
eq(D.parseSnapshot('{"groups":[]}'), null, '缺 tasks 返回 null');
eq(D.parseSnapshot('null'), null, 'null 返回 null');

// 归一化兜底：不再强制补回收件箱、坏 gid 归首个分组、坏优先级回中、坏任务过滤
const norm = D.normalizeSnapshot({
  updatedAt: 5,
  groups: [{ id: 'g9', name: '项目' }, { name: '无 id' }],
  tasks: [
    { id: 'a', gid: '不存在', title: 'x', priority: 99, status: 'weird' },
    { gid: 'g9', title: '无 id 任务' },
    { id: 'b', gid: 'g9', title: 'y', subtasks: '坏的', files: null },
  ],
});
eq(norm.groups.length, 1, '无 id 分组被过滤，且不自动补收件箱');
eq(norm.groups[0].id, 'g9', '保留原有首个分组');
eq(norm.tasks.length, 2, '无 id 任务被过滤');
eq(norm.tasks[0].gid, 'g9', '坏 gid 归首个分组');
eq(norm.tasks[0].priority, 2, '坏优先级回中');
eq(norm.tasks[0].status, 'pending', '坏状态回 pending');
eq(norm.tasks[1].subtasks.length, 0, '坏 subtasks 回空数组');
eq(norm.tasks[1].files.length, 0, '坏 files 回空数组');

// 同步冲突判断：较新覆盖较旧、两边都改过不覆盖
eq(D.decideSync(100, null, 0), 'push', '无远程文件首次 push');
eq(D.decideSync(100, 200, 0), 'pull', '远程较新 pull');
eq(D.decideSync(200, 100, 100), 'push', '本机较新且远程是见过的 push');
eq(D.decideSync(200, 150, 100), 'conflict', '两边都改过 conflict 不覆盖');
eq(D.decideSync(200, 100, 0), 'push', '首次启用本机较新 push');
eq(D.decideSync(100, 100, 100), 'none', '相等 none');
eq(D.decideSync(0, 100, 0), 'pull', '本机无时间戳远程拉取');

// Markdown：分组、勾选、截止/优先级、子任务、备注
const md = D.buildMarkdown(groups, tasks, new Date(2026, 11, 11, 10).getTime());
ok(md.includes('# Nexy 任务导出'), 'Markdown 标题');
ok(md.includes('## 开发'), 'Markdown 分组标题');
ok(md.includes('- [ ] 写周报（截止 2026-12-12 · 提醒 ') && md.includes('高优先级 · 进行中）'), 'Markdown 任务行含截止/提醒/优先级');
ok(md.includes('  - [x] 收集数据'), 'Markdown 子任务勾选');
ok(md.includes('  > 附上数据'), 'Markdown 备注引用');
ok(md.includes('- [x] 买牛奶'), 'Markdown 已完成勾选');

// 备份文件名：格式与字典序即时间序
const n1 = D.backupFileName(new Date(2026, 11, 11, 9, 5, 3).getTime());
eq(n1, 'nexy-backup-20261211-090503.json', '备份文件名格式');
const n2 = D.backupFileName(new Date(2026, 11, 11, 10, 0, 0).getTime());
ok(n1 < n2, '备份文件名字典序即时间序');

if (failures.length) {
  for (const f of failures) console.error(`错误：${f}`);
  console.error(`\n数据安全检查失败：${failures.length} 个错误（共 ${checks} 项检查）`);
  process.exit(1);
}
console.log(`数据安全检查通过：${checks} 项检查，0 错误`);

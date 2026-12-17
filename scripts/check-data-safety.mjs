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

// 记录级合并（多设备）：墓碑往返 / 裁剪 / LWW / 删除压过旧版本 / 幂等
const tbText = D.snapshotText(groups, tasks, 100, 100, true, { groups: {}, tasks: { t9: 99 } });
ok(tbText.includes('"tombstones"'), '带墓碑快照含 tombstones 字段');
eq(D.parseSnapshot(tbText).tombstones.tasks.t9, 99, '墓碑快照往返');
eq(Object.keys(D.parseSnapshot(text).tombstones.tasks).length, 0, '无墓碑快照归一化为空');
eq(Object.keys(D.pruneTombstones({ groups: {}, tasks: { old: 1, keep: 50 * 86400000 } }, 100 * 86400000, 60).tasks).join(','), 'keep', '超 60 天墓碑被裁剪');

const mkT = (id, title, updatedAt, gid = 'g0') => ({
  id, gid, title, note: '', status: 'pending', done: false, createdAt: 1, due: '', priority: 2,
  completedAt: 0, completedBy: 'human', source: 'user', preview: '', agentSession: '',
  subtasks: [], sequential: false, views: 0, noveltyBonus: 0, remindAt: 0, remindedAt: 0,
  repeat: '', updatedAt, files: [],
});
const g0 = { id: 'g0', name: '收件箱', fixed: false, updatedAt: 0 };
const mLocal = {
  updatedAt: 200, groups: [g0],
  tasks: [mkT('a', '本地改', 200), mkT('b', '本地旧', 100)],
  tombstones: { groups: {}, tasks: {} },
};
const mRemote = {
  updatedAt: 180,
  groups: [g0, { id: 'g1', name: '远端组', fixed: false, updatedAt: 160 }],
  tasks: [mkT('a', '远程旧', 100), mkT('b', '远程新', 210), mkT('c', '远程独有', 170, 'g1')],
  tombstones: { groups: {}, tasks: { x: 90 } },
};
const m = D.mergeSnapshots(mLocal, mRemote, 1000);
eq(m.tasks.length, 3, '合并：两边任务取并集');
eq(m.tasks.find(t => t.id === 'a').title, '本地改', 'LWW：本地 updatedAt 较新胜出');
eq(m.tasks.find(t => t.id === 'b').title, '远程新', 'LWW：远端 updatedAt 较新胜出');
eq(m.tasks.find(t => t.id === 'c').title, '远程独有', '远端独有任务并入');
eq(m.groups.length, 2, '远端的组并入');
ok(!!m.tombstones.tasks.x, '墓碑合并保留');
eq(m.localChanged, true, '远端有本机缺的内容 → localChanged');
eq(m.remoteChanged, true, '本机有远端缺的内容 → remoteChanged');
const again = D.mergeSnapshots(
  { updatedAt: m.updatedAt, groups: m.groups, tasks: m.tasks, tombstones: m.tombstones }, mRemote, 1000);
eq(again.localChanged, false, '合并结果再合并：幂等，本机不再变更');
eq(again.remoteChanged, true, '合并结果再合并：远端仍需写入');

const delLocal = {
  updatedAt: 300, groups: [g0], tasks: [mkT('t', '旧', 200)],
  tombstones: { groups: {}, tasks: { t: 300 } },
};
const dm = D.mergeSnapshots(delLocal, { updatedAt: 300, groups: [g0], tasks: [mkT('t', '旧', 200)], tombstones: {} }, 1000);
eq(dm.tasks.length, 0, '墓碑 >= 记录 updatedAt：任务被删且不复活');
ok(dm.tombstones.tasks.t === 300, '删除后墓碑保留');
eq(dm.remoteChanged, true, '删除结果需要同步到远端');
const dr = D.mergeSnapshots(delLocal, {
  updatedAt: 400, groups: [g0], tasks: [mkT('t', '编辑更晚', 400)], tombstones: {},
}, 1000);
eq(dr.tasks.length, 1, '记录 updatedAt 晚于墓碑：编辑胜出（复活）');
eq(dr.tasks[0].title, '编辑更晚', '复活保留新内容');

const orphan = [mkT('z', '孤儿', 1, 'gX')];
const og = D.mergeSnapshots({ updatedAt: 1, groups: [g0], tasks: orphan, tombstones: {} }, null, 1000);
eq(og.tasks[0].gid, 'g0', '合并后悬空 gid 回退首组');
eq(orphan[0].gid, 'gX', '合并改写 gid 不污染调用方对象');
const m0 = D.mergeSnapshots(mLocal, null, 1000);
eq(m0.localChanged, false, '无远端文件：本机数据不变');
eq(m0.remoteChanged, true, '无远端文件：需要写入');

// Markdown：分组、勾选、截止/优先级、子任务、备注
const md = D.buildMarkdown(groups, tasks, new Date(2026, 11, 11, 10).getTime());
ok(md.includes('# Nexy 任务导出'), 'Markdown 标题');
ok(md.includes('## 开发'), 'Markdown 分组标题');
ok(md.includes('- [ ] 写周报（截止 2026-12-12 · 提醒 ') && md.includes('高优先级 · 进行中）'), 'Markdown 任务行含截止/提醒/优先级');
ok(md.includes('  - [x] 收集数据'), 'Markdown 子任务勾选');
ok(md.includes('  > 附上数据'), 'Markdown 备注引用');
ok(md.includes('- [x] 买牛奶'), 'Markdown 已完成勾选');

// 备份文件名：格式（含毫秒）与字典序即时间序，同秒多次备份不覆盖
const n1 = D.backupFileName(new Date(2026, 11, 11, 9, 5, 3, 7).getTime());
eq(n1, 'nexy-backup-20261211-090503007.json', '备份文件名格式含毫秒');
const n1b = D.backupFileName(new Date(2026, 11, 11, 9, 5, 3, 250).getTime());
ok(n1 < n1b, '同秒备份靠毫秒分先后、不互相覆盖');
const n2 = D.backupFileName(new Date(2026, 11, 11, 10, 0, 0).getTime());
ok(n1 < n2, '备份文件名字典序即时间序');

// normalize 校验：空标题丢弃 / 空组名回退 / id 去重留 ts 大者 / 日期 repeat 校验 / 负数归 0
const norm2 = D.normalizeSnapshot({
  updatedAt: -5,
  groups: [
    { id: 'g1', name: '', updatedAt: -5 },
    { id: 'g1', name: '新名', updatedAt: 100 },
    { id: 'g2', name: '  ' },
  ],
  tasks: [
    { id: 'a', gid: 'g1', title: '' },
    { id: 'b', gid: 'g1', title: '   ' },
    { id: 'c', gid: 'g1', title: '留', due: '2026-02-30', startAt: '2026-13-01',
      snoozeUntil: '2026-12-01', repeat: 'monthly:31', views: -3, remindAt: -1,
      createdAt: -9, updatedAt: 50 },
    { id: 'c', gid: 'g1', title: '旧版本', updatedAt: 10 },
    { id: 'd', gid: 'g2', title: 'x', repeat: 'bogus' },
    { id: 'e', gid: 'g2', title: 'y', repeat: 'monthly:28' },
    { id: 'f', gid: 'g2', title: 'z', repeat: 'done:monthly:30', due: '2026-01-31' },
  ],
});
eq(norm2.updatedAt, 0, 'normalize：顶层负 updatedAt 归 0');
eq(norm2.groups.length, 2, 'normalize：组 id 去重');
eq(norm2.groups.find(g => g.id === 'g1').name, '新名', 'normalize：组去重留 ts 大者');
eq(norm2.groups.find(g => g.id === 'g2').name, '未命名分组', 'normalize：空组名回退未命名分组');
eq(norm2.tasks.map(t => t.id).join(','), 'c,d,e,f', 'normalize：空标题任务丢弃、id 去重');
const nc = norm2.tasks.find(t => t.id === 'c');
eq(nc.title, '留', 'normalize：任务去重留 ts 大者');
eq(nc.due, '', 'normalize：2月30日坏日期丢弃');
eq(nc.startAt, '', 'normalize：13月坏日期丢弃');
eq(nc.snoozeUntil, '2026-12-01', 'normalize：合法日期保留');
eq(nc.repeat, 'monthly:31', 'normalize：monthly:31 锚日保留');
eq(nc.views, 0, 'normalize：负 views 归 0');
eq(nc.remindAt, 0, 'normalize：负 remindAt 归 0');
eq(nc.createdAt, 0, 'normalize：负 createdAt 归 0');
eq(norm2.tasks.find(t => t.id === 'd').repeat, '', 'normalize：非法 repeat 归空');
eq(norm2.tasks.find(t => t.id === 'e').repeat, 'monthly', 'normalize：monthly:28 锚日<29 归 plain');
eq(norm2.tasks.find(t => t.id === 'f').repeat, 'done:monthly:30', 'normalize：done:monthly:30 保留');

// merge 判等忽略顺序与顶层 updatedAt：只差这两样不算变更
const ordA = {
  updatedAt: 999, groups: [g0, { id: 'g1', name: '开发', fixed: false, updatedAt: 5 }],
  tasks: [mkT('a', '甲', 100), mkT('b', '乙', 100, 'g1')], tombstones: {},
};
const ordB = {
  updatedAt: 1, groups: [{ id: 'g1', name: '开发', fixed: false, updatedAt: 5 }, g0],
  tasks: [mkT('b', '乙', 100, 'g1'), mkT('a', '甲', 100)], tombstones: {},
};
const ordM = D.mergeSnapshots(ordA, ordB, 1000);
eq(ordM.localChanged, false, 'merge 判等：顺序/顶层 ts 不同本机不算变更');
eq(ordM.remoteChanged, false, 'merge 判等：顺序/顶层 ts 不同远端不算变更');

// equal-ts 内容不同：规范串字典序 tie-break，两边合并收敛到同一份
const tieA = { updatedAt: 100, groups: [g0], tasks: [mkT('a', '甲', 100)], tombstones: {} };
const tieB = { updatedAt: 100, groups: [g0], tasks: [mkT('a', '乙', 100)], tombstones: {} };
const tieAB = D.mergeSnapshots(tieA, tieB, 1000);
const tieBA = D.mergeSnapshots(tieB, tieA, 1000);
eq(tieAB.tasks[0].title, tieBA.tasks[0].title, 'equal-ts tie-break：双向合并结果一致（收敛）');
eq(tieAB.tasks[0].title, '甲', 'equal-ts tie-break：规范串字典序大者胜出');
const tieAgain = D.mergeSnapshots(
  { updatedAt: tieAB.updatedAt, groups: tieAB.groups, tasks: tieAB.tasks, tombstones: tieAB.tombstones },
  tieB, 1000);
eq(tieAgain.localChanged, false, 'equal-ts tie-break：收敛后再合并本机不变');

// reconcileFullReplace：撤销/导入 diff bump、在场清墓碑、消失记墓碑
const recOld = {
  groups: [{ id: 'g0', name: '收件箱', fixed: false, updatedAt: 100 }],
  tasks: [mkT('a', '旧标题', 100), mkT('b', '将被删', 100)],
};
const recNew = {
  groups: [{ id: 'g0', name: '收件箱', fixed: false, updatedAt: 100 }],
  tasks: [mkT('a', '新标题', 100), mkT('c', '复活的', 10)],
};
const rec = D.reconcileFullReplace(recOld, recNew, { groups: {}, tasks: { c: 500 } }, 1000);
eq(rec.tasks.find(t => t.id === 'a').updatedAt, 1000, 'reconcile：diff 记录 bump 到 now');
eq(rec.tasks.find(t => t.id === 'c').updatedAt, 1000, 'reconcile：复活记录 bump 过墓碑');
eq(rec.tombstones.tasks.c, undefined, 'reconcile：在场清墓碑');
eq(rec.tombstones.tasks.b, 1000, 'reconcile：消失记录记墓碑');
eq(rec.groups[0].updatedAt, 100, 'reconcile：内容相同不 bump');
const recSame = D.reconcileFullReplace(recOld, JSON.parse(JSON.stringify(recOld)), {}, 1000);
eq(recSame.tasks[0].updatedAt, 100, 'reconcile：整份相同不 bump');
eq(Object.keys(recSame.tombstones.tasks).length, 0, 'reconcile：整份相同不记墓碑');
const recRes = D.reconcileFullReplace(
  { groups: [g0], tasks: [] }, { groups: [g0], tasks: [mkT('a', 'x', 100)] },
  { groups: {}, tasks: { a: 500 } }, 400);
eq(recRes.tasks[0].updatedAt, 501, 'reconcile：now 小于墓碑时 bump 到墓碑+1');
eq(recOld.tasks[0].title, '旧标题', 'reconcile：不污染入参');

// 活动日志集合并：id 键 / 旧条目 at|actor|text / 清空防复活
const actA = [
  { id: '1', at: 100, actor: 'human', text: '旧文案' },
  { at: 50, actor: 'agent', text: '旧条目' },
];
const actB = [
  { id: '1', at: 120, actor: 'human', text: '新文案' },
  { at: 50, actor: 'agent', text: '旧条目' },
  { id: '2', at: 130, actor: 'agent', text: 'Agent 写的' },
];
const actM = D.mergeActivityLogs(actA, actB, 0);
eq(actM.length, 3, '活动日志合并：id 与旧条目键去重取并集');
eq(actM.find(e => e.id === '1').text, '新文案', '活动日志合并：同 id 留 at 大者');
eq(D.mergeActivityLogs(actA, actB, 110).length, 2, '活动日志合并：清空水位前的条目丢弃');
eq(D.mergeActivityLogs(actM, actA, 200).length, 0, '活动日志合并：清空后旧条目不复活');

if (failures.length) {
  for (const f of failures) console.error(`错误：${f}`);
  console.error(`\n数据安全检查失败：${failures.length} 个错误（共 ${checks} 项检查）`);
  process.exit(1);
}
console.log(`数据安全检查通过：${checks} 项检查，0 错误`);

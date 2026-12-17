#!/usr/bin/env node
// Nexy 增量保存检查（批次1）：脏行检测 + 一次 IPC + Rust 单事务批量写。
// 假 Tauri 环境驱动真实 src/store.js：
// - plugin-sql 假 DB（select/execute 计数，execute 即旧路径一次 IPC）
// - core.invoke('save_batch') 假 Rust（计数 + 按 lib.rs 语义应用 batch：
//   full 清表重插 / 增量 upsert+delete）
// 断言每次保存的 IPC 次数与 batch 内容，并核对落库结果与内存一致。
// 用法：npm run check:store
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const storeJs = readFileSync(join(ROOT, 'src/store.js'), 'utf8');
const dataSafetyJs = readFileSync(join(ROOT, 'src/data-safety.js'), 'utf8');

let checks = 0;
const errors = [];
function ok(cond, msg) { checks++; if (!cond) errors.push(msg); return cond; }
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* ---------- 假 DB：三表 Map，行是 snake_case 原始列 ---------- */
function makeEnv(seed) {
  const tables = {
    groups: new Map(), tasks: new Map(), files: new Map(), settings: new Map(),
  };
  for (const [t, rows] of Object.entries(seed || {})) {
    for (const r of rows) tables[t].set(r.id || r.key, { ...r });
  }
  const stats = { invoke: 0, execute: 0, select: 0, batches: [] };
  const flags = { failBatch: false, failExecute: false, failLoad: false, failSelect: false };

  const db = {
    async select(sql) {
      stats.select++;
      if (flags.failSelect && /FROM tasks/.test(sql)) throw new Error('fake select fail');
      if (sql.startsWith('PRAGMA')) {
        if (/table_info\(groups\)/.test(sql)) {
          return ['id', 'name', 'sort', 'fixed', 'updated_at'].map(name => ({ name }));
        }
        return ['due', 'priority', 'completed_at', 'subtasks', 'sequential',
          'views', 'novelty_bonus', 'remind_at', 'reminded_at', 'completed_by', 'repeat', 'start_at', 'snooze_until', 'tags', 'updated_at']
          .map(name => ({ name }));
      }
      const m = /FROM (\w+)/.exec(sql);
      const rows = [...tables[m[1]].values()];
      if (m[1] === 'settings') return rows;
      return rows.sort((a, b) => (a.sort || 0) - (b.sort || 0));
    },
    async execute(sql, params) {
      stats.execute++;
      if (flags.failExecute && sql.startsWith('INSERT')) throw new Error('fake execute fail');
      if (/^\s*(CREATE|ALTER)/.test(sql)) return;
      if (/^UPDATE tasks SET updated_at = created_at/.test(sql)) {
        for (const r of tables.tasks.values()) if (!r.updated_at && r.created_at > 0) r.updated_at = r.created_at;
        return;
      }
      if (/^UPDATE groups SET updated_at = \$1/.test(sql)) {
        for (const r of tables.groups.values()) if (!r.updated_at) r.updated_at = params[0];
        return;
      }
      let m = /INSERT OR REPLACE INTO (\w+)\(([^)]+)\)/.exec(sql);
      if (m) {
        const cols = m[2].split(',');
        const row = {};
        cols.forEach((c, i) => { row[c] = params[i]; });
        tables[m[1]].set(row.id || row.key, row);
        return;
      }
      m = /DELETE FROM (\w+)(?: WHERE id NOT IN \(([^)]*)\))?/.exec(sql);
      if (m) {
        if (!m[2]) { tables[m[1]].clear(); return; }
        const keep = new Set(params);
        for (const id of [...tables[m[1]].keys()]) if (!keep.has(id)) tables[m[1]].delete(id);
        return;
      }
      throw new Error('fake db 不认识的 SQL: ' + sql);
    },
  };

  /* 假 Rust save_batch：与 lib.rs 同语义（full 清表 / 增量 upsert+delete） */
  function applyBatch(b) {
    if (b.full) { tables.files.clear(); tables.tasks.clear(); tables.groups.clear(); }
    else {
      for (const id of b.deleteFileIds) tables.files.delete(id);
      for (const id of b.deleteTaskIds) tables.tasks.delete(id);
      for (const id of b.deleteGroupIds) tables.groups.delete(id);
    }
    for (const g of b.groups) tables.groups.set(g.id, { ...g });
    for (const t of b.tasks) tables.tasks.set(t.id, {
      id: t.id, gid: t.gid, title: t.title, note: t.note, status: t.status,
      done: t.done, sort: t.sort, created_at: t.createdAt, due: t.due,
      priority: t.priority, completed_at: t.completedAt, source: t.source,
      preview: t.preview, agent_session: t.agentSession, subtasks: t.subtasks,
      sequential: t.sequential, views: t.views, novelty_bonus: t.noveltyBonus,
      remind_at: t.remindAt, reminded_at: t.remindedAt, completed_by: t.completedBy, repeat: t.repeat,
      updated_at: t.updatedAt,
      start_at: t.startAt, snooze_until: t.snoozeUntil, tags: t.tags,
    });
    for (const f of b.files) tables.files.set(f.id, {
      id: f.id, task_id: f.taskId, name: f.name, size: f.size,
      abs_path: f.absPath, checked_at: f.checkedAt, missing: f.missing,
    });
  }

  const fakeTauri = {
    sql: { load: async () => { if (flags.failLoad) throw new Error('fake load fail'); return db; } },
    core: {
      invoke: async (cmd, args) => {
        stats.invoke++;
        if (cmd !== 'save_batch') throw new Error('未知命令 ' + cmd);
        if (flags.failBatch) throw new Error('fake save_batch fail');
        stats.batches.push(args.batch);
        applyBatch(args.batch);
      },
    },
  };

  // warn 静音：回退场景的预期告警不刷屏，断言本身守行为
  const sandbox = { window: { __TAURI__: fakeTauri }, console: { ...console, warn: () => {} } };
  vm.createContext(sandbox);
  vm.runInContext(dataSafetyJs, sandbox, { filename: 'data-safety.js' });
  vm.runInContext(storeJs, sandbox, { filename: 'store.js' });
  return { store: sandbox.window.NexyStore, tables, stats, flags };
}

/* 保存一次并量 IPC：invoke + execute 增量（旧路径每行一次 execute） */
async function measure(env, fn) {
  const i0 = env.stats.invoke, e0 = env.stats.execute, b0 = env.stats.batches.length;
  await fn();
  return {
    ipc: (env.stats.invoke - i0) + (env.stats.execute - e0),
    invoke: env.stats.invoke - i0,
    execute: env.stats.execute - e0,
    batch: env.stats.batches[b0] || null,
  };
}

/* ---------- 种子：3 组 / 50 任务 / 20 附件 + 1 孤儿附件行 ---------- */
function seedRows() {
  const groups = [
    { id: 'g0', name: '收件箱', sort: 0, fixed: 1, updated_at: 500 },
    { id: 'g1', name: '开发', sort: 1, fixed: 0, updated_at: 500 },
    { id: 'g2', name: '设计', sort: 2, fixed: 0, updated_at: 500 },
  ];
  const tasks = [], files = [];
  for (let i = 0; i < 50; i++) {
    tasks.push({
      id: 't' + i, gid: i % 2 ? 'g1' : 'g0', title: '任务' + i, note: '',
      status: 'pending', done: 0, sort: i, created_at: 1000 + i, due: '',
      priority: 2, completed_at: 0, source: 'user', preview: '',
      agent_session: '', subtasks: '[]', sequential: 0, views: 0,
      novelty_bonus: 0, remind_at: 0, reminded_at: 0, completed_by: 'human',
      updated_at: 1000 + i,
    });
    if (i < 19) files.push({
      id: `t${i}:a${i}.txt:/x/a${i}.txt:0`, task_id: 't' + i,
      name: `a${i}.txt`, size: '1 KB', abs_path: `/x/a${i}.txt`,
      checked_at: i === 2 ? 111 : 0, missing: 0,
    });
  }
  files.push({ // t0 第二个附件
    id: 't0:b.txt:/x/b.txt:1', task_id: 't0', name: 'b.txt', size: '2 KB',
    abs_path: '/x/b.txt', checked_at: 0, missing: 0,
  });
  files.push({ // 孤儿行：task 不存在，首次保存应被 diff 删除
    id: 'ghost:old.txt:/x/old.txt', task_id: 'ghost', name: 'old.txt',
    size: '', abs_path: '/x/old.txt', checked_at: 0, missing: 0,
  });
  return { groups, tasks, files };
}
const OLD_IPC = 3 + 50 + 20 + 3; // 旧路径：组+任务+附件逐行 + 3 次 prune

async function main() {
  /* ===== 主场景：load 播种后增量保存 ===== */
  const env = makeEnv(seedRows());
  const { groups, tasks } = await env.store.loadAll();
  ok(groups.length === 3 && tasks.length === 50, 'loadAll 应读回 3 组 50 任务');

  // 1. 改一条标题：1 次 IPC、batch 只有该行；孤儿附件行被删
  tasks[7].title = '改过的标题';
  let r = await measure(env, () => env.store.saveAll(groups, tasks));
  ok(r.ipc === 1 && r.invoke === 1 && r.execute === 0,
    `改一条标题应 1 次 IPC（旧 ${OLD_IPC} 次），实际 invoke=${r.invoke} execute=${r.execute}`);
  ok(r.batch && !r.batch.full && r.batch.tasks.length === 1 && r.batch.tasks[0].id === 't7'
    && r.batch.groups.length === 0 && r.batch.files.length === 0,
    '改一条标题 batch 应只有 t7 一行');
  ok(r.batch.deleteFileIds.includes('ghost:old.txt:/x/old.txt'),
    '孤儿附件行应在首次保存被删除');
  ok(env.tables.tasks.get('t7').title === '改过的标题', 't7 标题应落库');
  ok(!env.tables.files.has('ghost:old.txt:/x/old.txt'), '孤儿附件行应已删');
  // batch 行字段与 Rust serde 结构对齐（camelCase 全字段）
  ok(eq(Object.keys(r.batch.tasks[0]).sort(), ['agentSession', 'completedAt',
    'completedBy', 'createdAt', 'done', 'due', 'gid', 'id', 'note',
    'noveltyBonus', 'preview', 'priority', 'remindAt', 'remindedAt', 'repeat',
    'sequential', 'snoozeUntil', 'sort', 'source', 'startAt', 'status', 'subtasks', 'tags', 'title', 'updatedAt', 'views'].sort()),
    'task 行字段应与 Rust TaskRow 26 字段一致');
  ok(r.batch.tasks[0].updatedAt > 1000, '内容变更应刷新记录级 updatedAt（LWW）');

  // 2. 无变更保存：0 次 IPC
  r = await measure(env, () => env.store.saveAll(groups, tasks));
  ok(r.ipc === 0, `无变更保存应 0 次 IPC，实际 ${r.ipc}`);

  // 3. 完成一条：1 行，completedAt 自动补
  tasks[3].done = true;
  r = await measure(env, () => env.store.saveAll(groups, tasks));
  ok(r.ipc === 1 && r.batch.tasks.length === 1 && r.batch.tasks[0].done === 1
    && r.batch.tasks[0].completedAt > 0, '完成任务应 1 行且补 completedAt');

  // 4. 子任务编辑只脏父行
  tasks[5].subtasks.push({ id: 's1', title: '子', done: false, due: '', priority: 2, completedAt: 0, completedBy: 'human' });
  r = await measure(env, () => env.store.saveAll(groups, tasks));
  ok(r.ipc === 1 && r.batch.tasks.length === 1 && r.batch.tasks[0].id === 't5'
    && r.batch.tasks[0].subtasks.includes('s1'), '子任务编辑应只发父任务行');

  // 5. 新增组+任务+附件：各 1 行
  groups.push({ id: 'g9', name: '新组', fixed: false });
  tasks.push({
    id: 'tnew', gid: 'g9', title: '新任务', note: '', status: 'pending',
    done: false, createdAt: 0, due: '', priority: 1, completedAt: 0,
    completedBy: 'human', source: 'user', preview: '', agentSession: '',
    subtasks: [], sequential: false, views: 0, noveltyBonus: 0,
    remindAt: 0, remindedAt: 0,
    files: [{ name: 'n.txt', size: '1 KB', path: '/x/n.txt', checked: true, missing: false }],
  });
  r = await measure(env, () => env.store.saveAll(groups, tasks));
  ok(r.ipc === 1 && r.batch.groups.length === 1 && r.batch.tasks.length === 1
    && r.batch.files.length === 1 && r.batch.files[0].checkedAt > 0,
    '新增组/任务/附件应各发 1 行');
  ok(eq(Object.keys(r.batch.groups[0]).sort(), ['fixed', 'id', 'name', 'sort', 'updatedAt']),
    'group 行字段应与 Rust GroupRow 一致');
  ok(eq(Object.keys(r.batch.files[0]).sort(),
    ['absPath', 'checkedAt', 'id', 'missing', 'name', 'size', 'taskId']),
    'file 行字段应与 Rust FileRow 一致');

  // 6. 删末尾任务+删末尾组：纯删除，无 sort 连带
  tasks.splice(tasks.findIndex(t => t.id === 'tnew'), 1);
  groups.splice(groups.findIndex(g => g.id === 'g9'), 1);
  r = await measure(env, () => env.store.saveAll(groups, tasks));
  ok(r.ipc === 1 && eq(r.batch.deleteTaskIds, ['tnew'])
    && eq(r.batch.deleteGroupIds, ['g9'])
    && r.batch.deleteFileIds.length === 1 && r.batch.tasks.length === 0,
    '删任务/组/其附件应只发删除 id');
  ok(!env.tables.tasks.has('tnew') && !env.tables.groups.has('g9'), '删除应落库');

  // 7. 删附件（t0 第一个）：剩余附件下标变化，旧两 id 删、新 id 写
  tasks[0].files.splice(0, 1);
  r = await measure(env, () => env.store.saveAll(groups, tasks));
  ok(r.ipc === 1 && r.batch.deleteFileIds.length === 2
    && r.batch.files.length === 1 && r.batch.files[0].id === 't0:b.txt:/x/b.txt:0',
    '删附件应删旧 id 并以新下标重写剩余附件');
  ok(env.tables.files.has('t0:b.txt:/x/b.txt:0')
    && !env.tables.files.has('t0:a0.txt:/x/a0.txt:0'), '附件删除应落库');

  // 8. 组改名只脏组行
  groups[1].name = '开发改';
  r = await measure(env, () => env.store.saveAll(groups, tasks));
  ok(r.ipc === 1 && r.batch.groups.length === 1 && r.batch.tasks.length === 0,
    '组改名应只发组行');

  // 9. 相邻排序交换：只有 2 行 sort 变
  [tasks[10], tasks[11]] = [tasks[11], tasks[10]];
  r = await measure(env, () => env.store.saveAll(groups, tasks));
  ok(r.ipc === 1 && r.batch.tasks.length === 2, '相邻交换应只发 2 行（sort 变化）');

  // 10. 附件 checked 变化：checked_at 原值播种不误判、变化才发
  const f2 = tasks.find(t => t.id === 't2').files[0];
  ok(f2.checked === true, 't2 附件应为已检测（checked_at=111 播种）');
  f2.checked = false;
  r = await measure(env, () => env.store.saveAll(groups, tasks));
  ok(r.ipc === 1 && r.batch.files.length === 1 && r.batch.files[0].checkedAt === 0,
    '附件取消已检测应发 1 行 checkedAt=0');

  // 11. 导入全量覆盖：markFullReplace 后 full 批次，库与快照严格一致
  const impGroups = [{ id: 'g0', name: '收件箱', fixed: true }];
  const impTasks = [{
    id: 'imp1', gid: 'g0', title: '导入的', note: '', status: 'pending',
    done: false, createdAt: 5000, due: '', priority: 2, completedAt: 0,
    completedBy: 'human', source: 'user', preview: '', agentSession: '',
    subtasks: [], sequential: false, views: 0, noveltyBonus: 0,
    remindAt: 0, remindedAt: 0, files: [],
  }];
  env.store.markFullReplace();
  r = await measure(env, () => env.store.saveAll(impGroups, impTasks));
  ok(r.ipc === 1 && r.batch.full === true && r.batch.tasks.length === 1,
    '导入应走 full 批次 1 次 IPC');
  ok(env.tables.tasks.size === 1 && env.tables.groups.size === 1
    && env.tables.files.size === 0, 'full 后库应与导入快照严格一致（旧行全清）');
  // full 后回到增量
  impTasks[0].title = '导入后改';
  r = await measure(env, () => env.store.saveAll(impGroups, impTasks));
  ok(r.ipc === 1 && !r.batch.full && r.batch.tasks.length === 1,
    'full 后应回到增量 diff');

  /* ===== 无播种首存（loadAll 失败/未调用）：自动 full ===== */
  const env2 = makeEnv(seedRows());
  r = await measure(env2, () => env2.store.saveAll(
    [{ id: 'g0', name: '收件箱', fixed: true }], []));
  ok(r.batch && r.batch.full === true && env2.tables.tasks.size === 0
    && env2.tables.groups.size === 1, '无快照首存应 full 且清掉旧任务');

  /* ===== save_batch 失败回退旧逐行写，之后增量恢复 ===== */
  const env3 = makeEnv(seedRows());
  const d3 = await env3.store.loadAll();
  env3.flags.failBatch = true;
  d3.tasks[1].title = '回退写的';
  r = await measure(env3, () => env3.store.saveAll(d3.groups, d3.tasks));
  ok(r.execute === OLD_IPC, `回退应走旧逐行 ${OLD_IPC} 次 execute，实际 ${r.execute}`);
  ok(env3.tables.tasks.get('t1').title === '回退写的', '回退写应落库');
  env3.flags.failBatch = false;
  d3.tasks[2].title = '恢复增量';
  r = await measure(env3, () => env3.store.saveAll(d3.groups, d3.tasks));
  ok(r.ipc === 1 && r.batch.tasks.length === 1 && r.batch.tasks[0].id === 't2',
    '回退成功后快照应已更新，下次回到 1 次 IPC 增量');

  /* ===== batch 与回退都失败：抛错且快照不更新，重试重发脏行 ===== */
  const env4 = makeEnv(seedRows());
  const d4 = await env4.store.loadAll();
  env4.flags.failBatch = true;
  env4.flags.failExecute = true;
  d4.tasks[4].title = '失败重试';
  let threw = false;
  try { await env4.store.saveAll(d4.groups, d4.tasks); } catch (_) { threw = true; }
  ok(threw, 'batch 与回退都失败时 saveAll 应抛错（不静默吞）');
  env4.flags.failBatch = false;
  env4.flags.failExecute = false;
  r = await measure(env4, () => env4.store.saveAll(d4.groups, d4.tasks));
  ok(r.ipc === 1 && r.batch.tasks.length === 1 && r.batch.tasks[0].id === 't4'
    && env4.tables.tasks.get('t4').title === '失败重试',
    '失败后重试应重发同一脏行并落库');

  /* ===== 加载失败 ≠ 空库：抛错置 loadFailed，普通 save 拦截，full 放行 ===== */
  const env5 = makeEnv(seedRows());
  env5.flags.failLoad = true;
  let loadThrew = false;
  try { await env5.store.loadAll(); } catch (_) { loadThrew = true; }
  ok(loadThrew, '桌面 loadAll 失败应抛错（不回落种子/空库）');
  ok(env5.store.isLoadFailed() === true, 'loadAll 失败应置 loadFailed');
  let saveThrew = false;
  try { await env5.store.saveAll([{ id: 'g0', name: '收件箱' }], []); } catch (_) { saveThrew = true; }
  ok(saveThrew && env5.stats.batches.length === 0 && env5.tables.tasks.size === 50,
    'loadFailed 时普通 saveAll 应拦截且不写库（真库 50 条还在）');
  env5.flags.failLoad = false;
  env5.store.markFullReplace();
  r = await measure(env5, () => env5.store.saveAll(
    [{ id: 'g0', name: '收件箱', fixed: true }],
    [{ id: 'imp', gid: 'g0', title: '导入恢复', status: 'pending', done: false,
       createdAt: 5000, priority: 2, subtasks: [], files: [] }]));
  ok(r.batch && r.batch.full === true && env5.tables.tasks.size === 1,
    'loadFailed 时 markFullReplace 全量覆盖应放行（导入恢复）');
  ok(env5.store.isLoadFailed() === false, 'full 覆盖成功后应清 loadFailed');

  const env5b = makeEnv(seedRows());
  env5b.flags.failSelect = true;
  loadThrew = false;
  try { await env5b.store.loadAll(); } catch (_) { loadThrew = true; }
  ok(loadThrew && env5b.store.isLoadFailed() === true,
    '桌面 select 失败同样抛错置 loadFailed');

  /* ===== 桌面空库：返回空结构，默认组增量落盘（非 full） ===== */
  const env6 = makeEnv({});
  const empty = await env6.store.loadAll();
  ok(empty && empty.groups.length === 0 && empty.tasks.length === 0
    && env6.store.isLoadFailed() === false, '桌面空库应返回空结构且不算加载失败');
  r = await measure(env6, () => env6.store.saveAll([{ id: 'g0', name: '收件箱' }], []));
  ok(r.batch && r.batch.full === false && r.batch.groups.length === 1
    && r.batch.tasks.length === 0 && env6.tables.groups.size === 1,
    '空库建默认组应增量落盘（非 full 清表）');

  /* ===== updatedAt 比较排除 sort/views/remindedAt；附件摘要 _fd 进比较 ===== */
  const env7 = makeEnv(seedRows());
  const d7 = await env7.store.loadAll();
  const t2 = d7.tasks.find(t => t.id === 't2');
  // 附件 checked 变化：只发 files 行，任务 updatedAt 不 bump、任务行不发
  t2.files[0].checked = false;
  r = await measure(env7, () => env7.store.saveAll(d7.groups, d7.tasks));
  ok(r.batch.files.length === 1 && r.batch.tasks.length === 0,
    '附件 checked 变化只发附件行，任务不 bump');
  // views/remindedAt 变化：任务行照发（落库），updatedAt 不 bump
  t2.views = 5; t2.remindedAt = 123456;
  r = await measure(env7, () => env7.store.saveAll(d7.groups, d7.tasks));
  ok(r.batch.tasks.length === 1 && r.batch.tasks[0].views === 5
    && r.batch.tasks[0].updatedAt === 1002,
    'views/remindedAt 变化落库但不 bump updatedAt');
  // 任务重排：sort 落库，updatedAt 不 bump
  [d7.tasks[10], d7.tasks[11]] = [d7.tasks[11], d7.tasks[10]];
  r = await measure(env7, () => env7.store.saveAll(d7.groups, d7.tasks));
  ok(r.batch.tasks.length === 2
    && r.batch.tasks.every(x => x.updatedAt === 1000 + Number(x.id.slice(1))),
    '任务重排（sort）不 bump updatedAt');
  // 组重排：updatedAt 不 bump
  [d7.groups[0], d7.groups[1]] = [d7.groups[1], d7.groups[0]];
  r = await measure(env7, () => env7.store.saveAll(d7.groups, d7.tasks));
  ok(r.batch.groups.length === 2 && r.batch.groups.every(x => x.updatedAt === 500),
    '组重排（sort）不 bump updatedAt');
  // 附件新增：任务 updatedAt bump（_fd 进比较）
  const t1 = d7.tasks.find(t => t.id === 't1');
  const t1Before = t1.updatedAt;
  t1.files.push({ name: 'new.txt', size: '1 KB', path: '/x/new.txt', checked: false, missing: false });
  r = await measure(env7, () => env7.store.saveAll(d7.groups, d7.tasks));
  const t1Row = r.batch.tasks.find(x => x.id === 't1');
  ok(!!t1Row && t1Row.updatedAt > t1Before && !('_fd' in t1Row),
    '附件新增应 bump 任务 updatedAt，且 _fd 不进 batch 行');
  // 附件删除：再 bump
  const t1Mid = t1.updatedAt;
  t1.files.splice(t1.files.length - 1, 1);
  r = await measure(env7, () => env7.store.saveAll(d7.groups, d7.tasks));
  const t1Row2 = r.batch.tasks.find(x => x.id === 't1');
  ok(!!t1Row2 && t1Row2.updatedAt > t1Mid, '附件删除应 bump 任务 updatedAt');

  /* ===== 活动日志：写前重读集合并 + 清空防复活 ===== */
  const env8 = makeEnv({
    settings: [
      { key: 'activity_log', value: JSON.stringify([
        { id: 'agent1', at: 100, actor: 'agent', text: 'Agent 写的' },
        { at: 50, actor: 'human', text: '旧条目' },
      ]) },
    ],
  });
  const mergedAct = await env8.store.saveActivity([
    { id: 'mine1', at: 200, actor: 'human', text: '面板写的' },
    { at: 50, actor: 'human', text: '旧条目' },
  ]);
  ok(mergedAct.length === 3 && mergedAct.some(e => e.id === 'agent1')
    && mergedAct.some(e => e.id === 'mine1'),
    '活动日志写前重读合并：Agent 条目不被面板覆盖，旧条目去重');
  const clearedAct = await env8.store.saveActivity([], { clear: true, clearedAt: 300 });
  ok(clearedAct.length === 0, '活动日志清空后为空');
  const resurrect = await env8.store.saveActivity([
    { id: 'agent1', at: 100, actor: 'agent', text: 'Agent 写的' },
    { id: 'new1', at: 400, actor: 'human', text: '清空后新记' },
  ]);
  ok(resurrect.length === 1 && resurrect[0].id === 'new1',
    '活动日志清空防复活：水位前条目合并回来也丢弃，新条目保留');
  const actState = await env8.store.loadActivityState();
  ok(actState.clearedAt === 300 && actState.list.length === 1,
    '活动日志状态含清空水位');

  console.log(`IPC 对比（3 组/50 任务/20 附件）：旧全量 ${OLD_IPC} 次/保存 -> `
    + '增量改一条 1 次、无变更 0 次、导入 full 1 次');
  if (errors.length) {
    for (const e of errors) console.error('错误：' + e);
    console.error(`\ncheck:store 失败：${errors.length} 个错误（共 ${checks} 项检查）`);
    process.exit(1);
  }
  console.log(`check:store 通过：${checks} 项检查，0 错误`);
}

main().catch(e => { console.error(e); process.exit(1); });

/* ============================================================
   SQLite 持久化层
   表结构：
     groups(id, name, sort, fixed)
     tasks(id, gid, title, note, status, done, sort, created_at,
           due, priority, completed_at, source, preview, agent_session,
           subtasks, sequential, views, novelty_bonus, remind_at, reminded_at, completed_by, repeat, start_at, snooze_until, tags)
   remind_at：提醒时刻毫秒戳，0=无提醒；reminded_at：已弹时刻，0=未弹（只弹一次）。
   子任务只做一层：subtasks TEXT 存 JSON 数组 [{id,title,done,due,priority,completedAt,completedBy}]，
   completed_by/completedBy：完成者 'human'（绿勾）| 'agent'（蓝勾，MCP 完成时传），旧数据默认 human。
   repeat：重复档 ''|daily|weekly|monthly，旧数据默认 ''。
   priority 1=高/2=中/3=低，缺省 2（中）；sequential INTEGER 0/1（“按顺序做”，默认关）。
   views：打开详情的累计次数（智能评分用，免费 2 次）；novelty_bonus：
   创建时按与上一个任务的间隔算出的新鲜度加成（>48h 得 15，>7d 得 25），
   只在创建当天计入评分，值本身保留。
     files(id, task_id, name, size, abs_path, checked_at, missing)
   优先级口径：0=无、1=高、2=中、3=低（与融合预览一致，1 最高）；
   due 为本地日期 YYYY-MM-DD 或 ''；completed_at 为完成时刻毫秒戳。
   ============================================================ */
(function () {
  const T = window.__TAURI__;
  let db = null;
  /* SQL 桥（2026-12-13 MCP 落地时查实）：withGlobalTauri 不注入
     plugin-sql 的 JS（window.__TAURI__.sql 一直是 undefined），
     桌面端此前实际走 localStorage 兜底、SQLite 是空库，MCP 直连
     会连到空数据。改手动 invoke 插件命令（plugin:sql|load/execute/
     select，参数与 @tauri-apps/plugin-sql 一致），不引 npm 包。
     invoke 不可用（网页预览）或 load 失败才回落 localStorage。 */
  const invoke = T && T.core && T.core.invoke;
  const sqlBridge = (T && T.sql) ? T.sql : (invoke ? {
    load: async path => {
      await invoke('plugin:sql|load', { db: path });
      return {
        execute: (query, values) => invoke('plugin:sql|execute', { db: path, query, values: values || [] }),
        select: (query, values) => invoke('plugin:sql|select', { db: path, query, values: values || [] }),
      };
    },
  } : null);
  let sqlFailed = false;
  /* 网页预览兜底（2026-12-11 流程：前端先网页端验证）：
     无 Tauri/SQLite 时数据与设置存 localStorage，刷新不丢；
     桌面端走 SQLite。旧 localStorage 数据首次进 SQLite 时迁移
     （见 loadAll/loadSettingsInner），不丢用户已有任务与设置。 */
  const WEB_KEY = 'nexy-web-data-v1';
  const isWeb = () => !sqlBridge || sqlFailed;
  function webRead(){
    try { return JSON.parse(localStorage.getItem(WEB_KEY) || 'null'); } catch (_) { return null; }
  }
  function webWrite(patch){
    try {
      const cur = webRead() || {};
      localStorage.setItem(WEB_KEY, JSON.stringify(Object.assign(cur, patch)));
    } catch (_) {}
  }

  const SCHEMA = `
    CREATE TABLE IF NOT EXISTS groups (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      sort INTEGER NOT NULL DEFAULT 0,
      fixed INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      gid TEXT NOT NULL,
      title TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      done INTEGER NOT NULL DEFAULT 0,
      sort INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT 0,
      due TEXT NOT NULL DEFAULT '',
      priority INTEGER NOT NULL DEFAULT 2,
      completed_at INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'user',
      preview TEXT NOT NULL DEFAULT '',
      agent_session TEXT NOT NULL DEFAULT '',
      subtasks TEXT NOT NULL DEFAULT '[]',
      sequential INTEGER NOT NULL DEFAULT 0,
      views INTEGER NOT NULL DEFAULT 0,
      novelty_bonus INTEGER NOT NULL DEFAULT 0,
      remind_at INTEGER NOT NULL DEFAULT 0,
      reminded_at INTEGER NOT NULL DEFAULT 0,
      completed_by TEXT NOT NULL DEFAULT 'human',
      repeat TEXT NOT NULL DEFAULT '',
      start_at TEXT NOT NULL DEFAULT '',
      snooze_until TEXT NOT NULL DEFAULT '',
      tags TEXT NOT NULL DEFAULT '[]',
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS files (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      name TEXT NOT NULL,
      size TEXT NOT NULL DEFAULT '',
      abs_path TEXT NOT NULL DEFAULT '',
      checked_at INTEGER NOT NULL DEFAULT 0,
      missing INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_gid ON tasks(gid);
    CREATE INDEX IF NOT EXISTS idx_files_task ON files(task_id);
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT ''
    );
  `;

  /* open 备忘：设置与数据启动并行加载时只真正 load+建表+迁移一次，
     并发调用共用同一 Promise；失败清备忘，下次调用可重试。 */
  let openPromise = null;
  function open() {
    if (!sqlBridge || sqlFailed) return Promise.resolve(null);
    if (db) return Promise.resolve(db);
    if (!openPromise){
      openPromise = (async () => {
        const d = await sqlBridge.load('sqlite:litenote.db');
        await d.execute(SCHEMA);
        await migrateTasks(d);
        db = d;
        return d;
      })().catch(e => {
        /* SQL 桥不可用：回落 localStorage 兜底，不让桌面端丢数据/白屏 */
        console.warn('sqlite open failed, falling back to localStorage', e);
        sqlFailed = true;
        openPromise = null;
        return null;
      });
    }
    return openPromise;
  }

  /* 幂等迁移：旧库建表时没有 due / priority / completed_at，
     每次 open 后查 PRAGMA table_info 按需补列；重复跑不报错、
     不丢数据（ALTER TABLE ADD COLUMN 只加列、不动已有行）。 */
  async function migrateTasks(d) {
    const cols = await d.select('PRAGMA table_info(tasks)');
    const names = new Set(cols.map(c => c.name));
    if (!names.has('due')) await d.execute("ALTER TABLE tasks ADD COLUMN due TEXT NOT NULL DEFAULT ''");
    if (!names.has('priority')) await d.execute('ALTER TABLE tasks ADD COLUMN priority INTEGER NOT NULL DEFAULT 2');
    if (!names.has('completed_at')) await d.execute('ALTER TABLE tasks ADD COLUMN completed_at INTEGER NOT NULL DEFAULT 0');
    /* 0.4.0 子任务：照抄 due/priority 的迁移方式，PRAGMA 查列后 ALTER TABLE，幂等 */
    if (!names.has('subtasks')) await d.execute("ALTER TABLE tasks ADD COLUMN subtasks TEXT NOT NULL DEFAULT '[]'");
    if (!names.has('sequential')) await d.execute('ALTER TABLE tasks ADD COLUMN sequential INTEGER NOT NULL DEFAULT 0');
    /* 0.4.1 智能评分：views（详情查看次数，默认 0）、novelty_bonus（创建时新鲜度加成，默认 0） */
    if (!names.has('views')) await d.execute('ALTER TABLE tasks ADD COLUMN views INTEGER NOT NULL DEFAULT 0');
    if (!names.has('novelty_bonus')) await d.execute('ALTER TABLE tasks ADD COLUMN novelty_bonus INTEGER NOT NULL DEFAULT 0');
    /* 0.5.7 提醒：remind_at / reminded_at，旧库补列默认 0（无提醒/未弹） */
    if (!names.has('remind_at')) await d.execute('ALTER TABLE tasks ADD COLUMN remind_at INTEGER NOT NULL DEFAULT 0');
    if (!names.has('reminded_at')) await d.execute('ALTER TABLE tasks ADD COLUMN reminded_at INTEGER NOT NULL DEFAULT 0');
    /* 蓝绿勾：completed_by 完成者，旧库补列默认 human（绿勾） */
    if (!names.has('completed_by')) await d.execute("ALTER TABLE tasks ADD COLUMN completed_by TEXT NOT NULL DEFAULT 'human'");
    /* 重复任务：repeat 档位，旧库补列默认 ''（不重复） */
    if (!names.has('repeat')) await d.execute("ALTER TABLE tasks ADD COLUMN repeat TEXT NOT NULL DEFAULT ''");
    /* 0.5.8 同步：记录级更新时间，旧库补列并用 created_at 回填 */
    if (!names.has('updated_at')) await d.execute('ALTER TABLE tasks ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0');
    await d.execute('UPDATE tasks SET updated_at = created_at WHERE updated_at = 0 AND created_at > 0');
    const gcols = await d.select('PRAGMA table_info(groups)');
    if (!gcols.some(c => c.name === 'updated_at')) await d.execute('ALTER TABLE groups ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0');
    await d.execute('UPDATE groups SET updated_at = $1 WHERE updated_at = 0', [Date.now()]);
    /* 开始日/暂缓：未来日期前不进智能/今天/逾期，组与看板仍可见 */
    if (!names.has('start_at')) await d.execute("ALTER TABLE tasks ADD COLUMN start_at TEXT NOT NULL DEFAULT ''");
    if (!names.has('snooze_until')) await d.execute("ALTER TABLE tasks ADD COLUMN snooze_until TEXT NOT NULL DEFAULT ''");
    /* 标签：只在轻量看板显示/编辑（主面板详情不露防噪音），JSON 数组存 tags 列 */
    if (!names.has('tags')) await d.execute("ALTER TABLE tasks ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'");
  }

  function webData(){
    const data = webRead();
    return data && Array.isArray(data.groups) && Array.isArray(data.tasks)
      ? { groups: data.groups, tasks: data.tasks } : null;
  }

  function normTags(v){
    let arr = v;
    if (typeof v === 'string'){ try { arr = JSON.parse(v || '[]'); } catch (_) { arr = []; } }
    if (!Array.isArray(arr)) return [];
    const out = [];
    for (const x of arr){
      const s = String(x || '').trim().replace(/^[@#]/, '').slice(0, 12);
      if (s && !out.includes(s)) out.push(s);
      if (out.length >= 6) break;
    }
    return out;
  }
  window.__nexyNormTags = normTags;

  async function loadAll() {
    if (isWeb()) return webData();
    const d = await open();
    if (!d) return webData(); /* SQL 桥失败回落 localStorage */

    /* 三表并行 select：启动不再串行等三次往返。 */
    const [groupRows, rows, frows] = await Promise.all([
      d.select('SELECT * FROM groups ORDER BY sort'),
      d.select('SELECT * FROM tasks ORDER BY sort'),
      d.select('SELECT * FROM files'),
    ]);
    /* 旧 localStorage 数据迁移（2026-12-13 SQL 桥修复）：库里还没有
       分组、localStorage 有旧数据时，把旧数据全量写进 SQLite 再返回，
       MCP 与面板从此同一份数据；只迁一次（迁完库里有分组不再触发）。 */
    if (!groupRows.length){
      const legacy = webData();
      if (legacy && legacy.groups.length){
        markFullReplace();
        try { await saveAll(legacy.groups, legacy.tasks); }
        catch (e) { console.warn('legacy localStorage migration failed', e); }
        return legacy;
      }
    }
    const groups = groupRows.map(g => ({
      id: g.id, name: g.name, fixed: !!g.fixed, updatedAt: Number(g.updated_at) || 0,
    }));
    /* 文件按 task_id 先建 Map 分组：O(n+f)，不再每任务全扫 frows。 */
    const filesByTask = new Map();
    for (const f of frows){
      if (!filesByTask.has(f.task_id)) filesByTask.set(f.task_id, []);
      filesByTask.get(f.task_id).push(f);
    }

    const tasks = rows.map(t => ({
      id: t.id,
      gid: t.gid,
      title: t.title,
      note: t.note || '',
      status: t.status,
      done: !!t.done,
      // 保留创建时间：没有它 saveAll 只能每次都写 Date.now()。
      // 旧库里 created_at 可能为 0（历史数据），此时用 0 表示“未知”，
      // saveAll 会在第一次保存时补一个时间戳，此后不再改写。
      createdAt: t.created_at ? Number(t.created_at) : 0,
      // 截止日期 / 优先级 / 完成时间：旧库行缺列时由迁移补默认值，
      // 这里再兜底一次，保证内存对象三列永远有值。
      // 优先级 0=无、1=高、2=中、3=低，缺值默认 2（中）。
      due: t.due || '',
      priority: t.priority == null ? 2 : +t.priority,
      completedAt: Number(t.completed_at) || 0,
      completedBy: t.completed_by === 'agent' ? 'agent' : 'human',
      source: t.source || 'user',
      preview: t.preview || '',          // JSON 字符串：{ steps: [...] }
      agentSession: t.agent_session || '',
      // 子任务：JSON 数组往返；坏 JSON 兜底为空数组，字段缺失兜底齐全。
      // 0.4.1：子任务加 priority（1=高/2=中/3=低），旧子任务缺字段默认 2（中），非法值回退 2。
      subtasks: (() => {
        try {
          const arr = JSON.parse(t.subtasks || '[]');
          return Array.isArray(arr) ? arr.map(x => ({
            id: String(x.id || ''),
            title: String(x.title || ''),
            done: !!x.done,
            due: x.due || '',
            priority: [1, 2, 3].includes(+x.priority) ? +x.priority : 2,
            completedAt: Number(x.completedAt) || 0,
            completedBy: x.completedBy === 'agent' ? 'agent' : 'human',
          })).filter(x => x.id && x.title) : [];
        } catch (_) { return []; }
      })(),
      sequential: !!t.sequential,
      views: Number(t.views) || 0,
      noveltyBonus: Number(t.novelty_bonus) || 0,
      remindAt: Number(t.remind_at) || 0,
      remindedAt: Number(t.reminded_at) || 0,
      repeat: t.repeat || '',
      updatedAt: Number(t.updated_at) || 0,
      startAt: /^\d{4}-\d{2}-\d{2}$/.test(t.start_at || '') ? t.start_at : '',
      snoozeUntil: /^\d{4}-\d{2}-\d{2}$/.test(t.snooze_until || '') ? t.snooze_until : '',
      tags: normTags(t.tags),
      files: (filesByTask.get(t.id) || [])
        .map(f => ({
          name: f.name,
          size: f.size,
          path: f.abs_path,
          checked: !!f.checked_at,
          missing: !!f.missing,
        })),
    }));

    /* 播种脏行检测快照：以本次读到的库内状态为基准，
       之后 saveAll 只发与基准不同的行（见 buildBatch）。
       files 表里不在当前任务附件中的行（孤儿 / 旧格式 id）
       以哨兵值登记，首次保存时会被 diff 出删除，口径与旧
       全量 prune 一致，不会永久残留。 */
    seedSavedRows(groups, tasks, frows);

    return { groups, tasks };
  }

  /* ============================================================
     增量保存（批次1）：脏行检测 + 一次 IPC + Rust 单事务批量写。
     ------------------------------------------------------------
     旧路径每次保存 = groups+tasks+files 行数 + 3 次 prune，
     每行一次 plugin-sql execute IPC（50 任务约 76 次）。
     新路径：JS 把当前状态规范化成行对象，与上次成功落盘的
     快照逐行比对，只把脏行（新增/变更）与删除 id 打成一个
     batch，一次 invoke('save_batch') 发给 Rust；Rust 在单连接
     单事务里 upsert + delete，原子提交（见 lib.rs save_batch）。
     无变更时连 IPC 都不发（0 次）。

     不变量：savedRows 恒等于「库里已知状态」。
     - loadAll 成功时播种；保存成功后才更新为当前行集；
     - 保存失败不更新，下次保存重新 diff 出同一批脏行重试；
     - 从未播种（loadAll 失败/未调用）或 markFullReplace()
       （导入/恢复/同步拉取等全量覆盖路径）时走 full 批次：
       Rust 事务内先删三表再全量插入，与旧全量语义等价，
       不依赖快照是否与库一致。
     - batch IPC 失败时回退旧逐行全量写（saveAllLegacy）兜底
       数据安全：事务要么全成要么全不成，回退重写幂等；
       回退成功同样更新快照。正常路径不触发回退。
     sort = 数组下标：拖拽排序会让受影响区间的行 sort 变化，
     那些行本来就该写，仍只是一次 IPC。
     ============================================================ */
  let savedRows = null;      // { groups:Map, tasks:Map, files:Map } id -> 行 JSON 串（哨兵 null=待删残留行）
  let forceFullSave = false; // 导入/同步等全量覆盖：下一次保存走 full 批次

  function markFullReplace() { forceFullSave = true; }

  /* 任务字段归一化（原 saveAllInner 的补值逻辑，口径不变）：
     补 createdAt/completedAt、钳 priority/views 等，并写回
     任务对象本身，下次保存沿用同一值不再改写。 */
  function normalizeTasks(tasks, now) {
    for (const t of tasks) {
      if (!t.createdAt) t.createdAt = now;
      if (t.done && !t.completedAt) t.completedAt = now;
      if (!t.done) t.completedAt = 0;
      if (![0, 1, 2, 3].includes(+t.priority)) t.priority = 2;
      if (!(Number(t.views) >= 0)) t.views = 0;
      if (!(Number(t.noveltyBonus) >= 0)) t.noveltyBonus = 0;
      t.completedBy = t.completedBy === 'agent' ? 'agent' : 'human';
      t.repeat = typeof t.repeat === 'string' ? t.repeat : '';
      t.startAt = /^\d{4}-\d{2}-\d{2}$/.test(t.startAt || '') ? t.startAt : '';
      t.snoozeUntil = /^\d{4}-\d{2}-\d{2}$/.test(t.snoozeUntil || '') ? t.snoozeUntil : '';
      t.tags = normTags(t.tags);
      if (Array.isArray(t.subtasks)) t.subtasks.forEach(s => {
        if (![1, 2, 3].includes(+s.priority)) s.priority = 2;
        s.completedBy = s.completedBy === 'agent' ? 'agent' : 'human';
      });
    }
  }

  /* 规范行：字段名/类型与 Rust SaveBatch 的 serde 结构一一对应
     （camelCase），数值列一律整数，布尔列 0/1。
     files.checkedAt：已检测附件沿用快照里的原 checked_at
     （不因无关保存被刷成新时间、也不误判脏行）；新检测的
     才写 now。prevFiles 为快照 files Map（id -> 行 JSON 串）。 */
  function buildRows(groups, tasks, now, prevFiles, seeding) {
    const gRows = new Map(), tRows = new Map(), fRows = new Map();
    (groups || []).forEach((g, i) => {
      const id = String(g.id);
      const base = {
        id, name: String(g.name == null ? '' : g.name),
        sort: i, fixed: g.fixed ? 1 : 0,
      };
      let updatedAt = Number(g.updatedAt) || 0;
      if (!seeding){
        if (forceFullSave || !savedRows){
          if (!updatedAt) updatedAt = now;
        } else {
          const prevStr = savedRows.groups.get(id);
          let changed = !prevStr;
          if (prevStr){
            try { const p = JSON.parse(prevStr); delete p.updatedAt;
              changed = JSON.stringify(p) !== JSON.stringify(base);
            } catch (_) { changed = true; }
          }
          if (changed) updatedAt = now;
        }
        g.updatedAt = updatedAt;
      }
      gRows.set(id, Object.assign(base, { updatedAt }));
    });
    (tasks || []).forEach((t, i) => {
      const base = {
        id: String(t.id), gid: String(t.gid), title: String(t.title == null ? '' : t.title),
        note: t.note || '', status: t.status || 'pending', done: t.done ? 1 : 0, sort: i,
        createdAt: Number(t.createdAt) || now,
        due: t.due || '', priority: +t.priority, completedAt: Number(t.completedAt) || 0,
        source: t.source || 'user', preview: t.preview || '',
        agentSession: t.agentSession || '',
        subtasks: JSON.stringify(Array.isArray(t.subtasks) ? t.subtasks : []),
        sequential: t.sequential ? 1 : 0,
        views: Number(t.views) || 0, noveltyBonus: Number(t.noveltyBonus) || 0,
        remindAt: Number(t.remindAt) || 0, remindedAt: Number(t.remindedAt) || 0,
        completedBy: t.completedBy, repeat: t.repeat || '', startAt: t.startAt || '', snoozeUntil: t.snoozeUntil || '', tags: JSON.stringify(normTags(t.tags)),
      };
      /* 记录级更新时间：内容有变才刷新（内容比较剔除 updatedAt），
         供多设备合并 LWW；未变行保留原 updatedAt，不制造无意义的新版本 */
      const tid = String(t.id);
      let tUpdated = Number(t.updatedAt) || 0;
      if (!seeding && !forceFullSave){
        const prevStr = savedRows && savedRows.tasks.get(tid);
        if (prevStr){
          try { const p = JSON.parse(prevStr); delete p.updatedAt;
            if (JSON.stringify(p) !== JSON.stringify(base)) tUpdated = now;
          } catch (_) { tUpdated = now; }
        } else if (!tUpdated) tUpdated = now;
        t.updatedAt = tUpdated;
      } else if (!seeding && !tUpdated){
        tUpdated = now; t.updatedAt = tUpdated;
      }
      tRows.set(tid, Object.assign(base, { updatedAt: tUpdated }));
      (t.files || []).forEach((f, fi) => {
        // 文件 id 带下标：同任务重复添加同名同路径也不撞主键（旧口径）。
        const fid = t.id + ':' + f.name + ':' + (f.path || '') + ':' + fi;
        let checkedAt = 0;
        if (f.checked) {
          checkedAt = now;
          const prev = prevFiles && prevFiles.get(fid);
          if (prev) {
            try {
              const p = JSON.parse(prev);
              if (Number(p.checkedAt) > 0) checkedAt = Number(p.checkedAt);
            } catch (_) {}
          }
        }
        fRows.set(fid, {
          id: fid, taskId: String(t.id), name: f.name, size: f.size || '',
          absPath: f.path || '', checkedAt, missing: f.missing ? 1 : 0,
        });
      });
    });
    // 重复 id 后者覆盖前者（Map.set），与旧 INSERT OR REPLACE 口径一致。
    return { groups: gRows, tasks: tRows, files: fRows };
  }

  const rowStrings = rows => ({
    groups: new Map([...rows.groups].map(([id, r]) => [id, JSON.stringify(r)])),
    tasks: new Map([...rows.tasks].map(([id, r]) => [id, JSON.stringify(r)])),
    files: new Map([...rows.files].map(([id, r]) => [id, JSON.stringify(r)])),
  });

  function seedSavedRows(groups, tasks, frows) {
    const rows = buildRows(groups, tasks, Date.now(), null, true);
    // 附件 checkedAt 用库内原值播种（buildRows 无 prev 时写 now，
    // 不校正的话首次保存会把全部已检测附件误判为脏行）。
    const rawCheckedAt = new Map((frows || []).map(f => [f.id, Number(f.checked_at) || 0]));
    for (const [fid, row] of rows.files) {
      if (rawCheckedAt.has(fid)) row.checkedAt = rawCheckedAt.get(fid);
    }
    savedRows = rowStrings(rows);
    for (const f of frows || []) {
      if (!savedRows.files.has(f.id)) savedRows.files.set(f.id, null); // 残留行哨兵：待删
    }
    forceFullSave = false;
  }

  /* 当前行集 vs 快照 -> batch。full 时发全部行、删除列表为空
     （Rust 事务内清表重插）；增量时只发脏行 + 删除 id。 */
  function buildBatch(rows, full) {
    const cur = rowStrings(rows);
    if (full || !savedRows) {
      return {
        batch: {
          full: true,
          groups: [...rows.groups.values()], tasks: [...rows.tasks.values()],
          files: [...rows.files.values()],
          deleteGroupIds: [], deleteTaskIds: [], deleteFileIds: [],
        },
        cur,
      };
    }
    const diff = (curMap, prevMap, rowMap) => {
      const upserts = [], deletes = [];
      for (const [id, s] of curMap) if (prevMap.get(id) !== s) upserts.push(rowMap.get(id));
      for (const id of prevMap.keys()) if (!curMap.has(id)) deletes.push(id);
      return { upserts, deletes };
    };
    const g = diff(cur.groups, savedRows.groups, rows.groups);
    const t = diff(cur.tasks, savedRows.tasks, rows.tasks);
    const f = diff(cur.files, savedRows.files, rows.files);
    return {
      batch: {
        full: false,
        groups: g.upserts, tasks: t.upserts, files: f.upserts,
        deleteGroupIds: g.deletes, deleteTaskIds: t.deletes, deleteFileIds: f.deletes,
      },
      cur,
    };
  }

  const batchIsEmpty = b => !b.full
    && !b.groups.length && !b.tasks.length && !b.files.length
    && !b.deleteGroupIds.length && !b.deleteTaskIds.length && !b.deleteFileIds.length;

  /* 删除已不在内存中的旧行（仅回退路径用）。表名是内部常量，
     不是用户输入，所以可以直接拼进 SQL；id 走参数化占位符。 */
  async function pruneNotIn(d, table, ids) {
    if (!ids.length) {
      await d.execute('DELETE FROM ' + table);
      return;
    }
    const placeholders = ids.map((_, i) => '$' + (i + 1)).join(',');
    await d.execute(
      'DELETE FROM ' + table + ' WHERE id NOT IN (' + placeholders + ')',
      ids
    );
  }

  /* 回退路径（仅 save_batch IPC 失败时）：旧逐行全量写。
     plugin-sql 是 sqlx 连接池、JS 侧无事务 API，BEGIN/COMMIT
     拆多次 execute 可能落不同连接持锁不放，所以旧路径只能
     先 INSERT OR REPLACE、最后 prune：失败时旧数据还在，
     最坏新旧混合、每行完整，不丢整库。新路径的真事务在
     Rust 单连接里做（lib.rs save_batch），本函数只兜底。 */
  async function saveAllLegacy(d, groups, tasks) {
    const now = Date.now();
    normalizeTasks(tasks, now);

    // 1. 先写新数据（INSERT OR REPLACE：内存里若有重复 id，
    //    如历史 nid 撞号，也只会以后者覆盖前者，不会主键冲突
    //    导致整次保存中途失败）。
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      await d.execute(
        'INSERT OR REPLACE INTO groups(id,name,sort,fixed,updated_at) VALUES($1,$2,$3,$4,$5)',
        [g.id, g.name, i, g.fixed ? 1 : 0, Number(g.updatedAt) || 0]
      );
    }

    const taskIds = [];
    const fileIds = [];
    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i];
      taskIds.push(t.id);
      await d.execute(
        `INSERT OR REPLACE INTO tasks(id,gid,title,note,status,done,sort,created_at,due,priority,completed_at,source,preview,agent_session,subtasks,sequential,views,novelty_bonus,remind_at,reminded_at,completed_by,repeat,start_at,snooze_until,tags,updated_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26)`,
        [t.id, t.gid, t.title, t.note || '', t.status, t.done ? 1 : 0, i,
         Number(t.createdAt) || now,
         t.due || '', +t.priority, Number(t.completedAt) || 0,
         t.source || 'user', t.preview || '', t.agentSession || '',
         JSON.stringify(Array.isArray(t.subtasks) ? t.subtasks : []),
         t.sequential ? 1 : 0, Number(t.views) || 0, Number(t.noveltyBonus) || 0,
         Number(t.remindAt) || 0, Number(t.remindedAt) || 0, t.completedBy, t.repeat || '', t.startAt || '', t.snoozeUntil || '', JSON.stringify(normTags(t.tags)),
         Number(t.updatedAt) || 0]
      );
      const files = t.files || [];
      for (let fi = 0; fi < files.length; fi++) {
        const f = files[fi];
        // 文件 id 带上它在该任务附件数组里的下标：同一任务重复
        // 添加同名同路径的文件也不会主键冲突。旧格式的 id
        //（t.id:name:path，无下标）会在下面的 prune 里被删掉，
        // 下次保存即自动迁移到新格式。
        const fid = t.id + ':' + f.name + ':' + (f.path || '') + ':' + fi;
        fileIds.push(fid);
        await d.execute(
          'INSERT OR REPLACE INTO files(id,task_id,name,size,abs_path,checked_at,missing) VALUES($1,$2,$3,$4,$5,$6,$7)',
          [
            fid,
            t.id, f.name, f.size || '', f.path || '',
            f.checked ? Date.now() : 0, f.missing ? 1 : 0,
          ]
        );
      }
    }

    // 2. 所有 INSERT 成功后，才删内存里已不存在的旧行（子表在先）。
    await pruneNotIn(d, 'files', fileIds);
    await pruneNotIn(d, 'tasks', taskIds);
    await pruneNotIn(d, 'groups', groups.map(g => g.id));
  }

  /* 主路径：脏行 diff -> 一次 invoke('save_batch') -> Rust 单事务。
     先 await open()：保证建表/迁移已完成、DB 文件已在
     app_config_dir 就位，Rust 只管开同一文件写事务；
     open 有备忘，首次之后零 IPC。 */
  async function saveAllInner(groups, tasks) {
    if (isWeb()){ webWrite({ groups: groups || [], tasks: tasks || [] }); return; }
    const d = await open();
    if (!d){ webWrite({ groups: groups || [], tasks: tasks || [] }); return; }
    groups = groups || [];
    tasks = tasks || [];

    const now = Date.now();
    normalizeTasks(tasks, now);
    const rows = buildRows(groups, tasks, now, savedRows && savedRows.files);
    const { batch, cur } = buildBatch(rows, forceFullSave);
    if (batchIsEmpty(batch)) return; // 无变更：0 次 IPC
    /* 记录级删除墓碑（多设备合并用）：仅增量路径，全量覆盖（导入/
       恢复/同步拉取）不是用户删除，不记。settings-data 的 recordDeletedIds 落进 settings */
    if (!batch.full && typeof recordDeletedIds === 'function'
        && (batch.deleteTaskIds.length || batch.deleteGroupIds.length)){
      try { recordDeletedIds(batch.deleteGroupIds, batch.deleteTaskIds); } catch (_) {}
    }

    try {
      await T.core.invoke('save_batch', { batch });
    } catch (e) {
      /* batch 失败（旧二进制无此命令 / Rust 写库报错）：事务
         未提交或已提交但回执丢失，两种情况逐行全量重写都
         幂等。回退也失败则抛错，快照不更新，下次重试。 */
      console.warn('save_batch failed, falling back to legacy save', e);
      await saveAllLegacy(d, groups, tasks);
      /* 回退把已检测附件 checked_at 刷成新时间，快照按当前
         行集记账即可：checkedAt 差异只会让该附件下次多写
         一行，不影响正确性。 */
    }
    savedRows = cur;
    forceFullSave = false;
  }

  /* 串行化保存：scheduleSave 是 400ms 防抖，保存与设置写共用
     一条链，保证同一时刻只有一次写在跑：脏行 diff 的快照
     不会被并发保存交错更新，Rust 事务与 plugin-sql 设置写
     也不会同时抢 SQLite 写锁。 */
  let saveChain = Promise.resolve();
  async function saveAll(groups, tasks) {
    const run = saveChain.then(() => saveAllInner(groups, tasks));
    // 链本身永不挂起：失败由调用方（saveAll 的返回 Promise）看到，
    // 链条继续走下一个排队的保存。
    saveChain = run.catch(() => {});
    return run;
  }

  /* 防抖保存：连续操作只落盘一次。
     savePending 供 MCP 外部变更重载判断：本机还有未落盘编辑时
     先等它落盘再重载，不拿库里版本覆盖刚敲的字。 */
  let timer = 0;
  let savePending = false;
  let saveSeq = 0;
  function scheduleSave(getState) {
    savePending = true;
    const seq = ++saveSeq;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      try {
        const { groups, tasks } = getState();
        await saveAll(groups, tasks);
      } catch (e) { console.warn('save failed', e); }
      if (seq === saveSeq) savePending = false;
    }, 400);
  }
  const isSavePending = () => savePending;

  /* MCP 外部写版本号：MCP 每次写库事务内 bump settings.mcp_rev，
     面板轮询它判断要不要重载（settings-data.js startMcpWatch）。
     网页预览/SQL 不可用返回 null（不轮询）。 */
  async function getMcpRev() {
    if (isWeb()) return null;
    const d = await open();
    if (!d) return null;
    const rows = await d.select("SELECT value FROM settings WHERE key='mcp_rev'");
    return rows.length ? String(rows[0].value) : '';
  }

  /* ============================================================
     设置：整份 JSON 存在 settings 表的单行（key='all'）。
     与 saveAll 共用同一条 saveChain 串行化，不另起并发写：
     读-改-写（saveSetting）也在链里排队执行，不会交错。
     ============================================================ */
  async function loadSettingsInner() {
    if (isWeb()){
      const data = webRead();
      return data && data.settings && typeof data.settings === 'object' ? data.settings : null;
    }
    const d = await open();
    if (!d){
      const data = webRead();
      return data && data.settings && typeof data.settings === 'object' ? data.settings : null;
    }
    const rows = await d.select("SELECT value FROM settings WHERE key='all'");
    if (!rows.length){
      /* 旧 localStorage 设置迁移（与 loadAll 同批）：写进 SQLite 后返回，
         只迁一次，之后以库为准。 */
      const data = webRead();
      if (data && data.settings && typeof data.settings === 'object'){
        try { await saveSettingsInner(data.settings); } catch (_) {}
        return data.settings;
      }
      return null;
    }
    try { return JSON.parse(rows[0].value); } catch (_) { return null; }
  }
  async function saveSettingsInner(obj) {
    if (isWeb()){ webWrite({ settings: obj || {} }); return; }
    const d = await open();
    if (!d){ webWrite({ settings: obj || {} }); return; }
    await d.execute(
      "INSERT OR REPLACE INTO settings(key,value) VALUES('all',$1)",
      [JSON.stringify(obj || {})]
    );
  }
  function queueSettings(fn) {
    const run = saveChain.then(fn);
    saveChain = run.catch(() => {});
    return run;
  }
  /* 活动日志独立 settings 键：面板与 MCP 共写同一份，cap 在 history/mcp 侧；
     不塞进 settings.all，避免整份设置保存覆盖 Agent 刚写的日志。 */
  async function loadActivityInner(){
    if (isWeb()){ const d=webRead(); return d && Array.isArray(d.activityLog) ? d.activityLog : []; }
    const d=await open(); if(!d){ const w=webRead(); return w && Array.isArray(w.activityLog) ? w.activityLog : []; }
    const rows=await d.select("SELECT value FROM settings WHERE key='activity_log'");
    try { const v=rows.length?JSON.parse(rows[0].value):[]; return Array.isArray(v)?v:[]; } catch(_){ return []; }
  }
  async function saveActivityInner(list){
    const v=Array.isArray(list)?list.slice(-200):[];
    if (isWeb()){ webWrite({activityLog:v}); return; }
    const d=await open(); if(!d){ webWrite({activityLog:v}); return; }
    await d.execute("INSERT OR REPLACE INTO settings(key,value) VALUES('activity_log',$1)",[JSON.stringify(v)]);
  }
  function loadActivity(){ return queueSettings(loadActivityInner); }
  function saveActivity(list){ return queueSettings(()=>saveActivityInner(list)); }
  function loadSettings() { return queueSettings(loadSettingsInner); }
  function saveSetting(key, value) {
    return queueSettings(async () => {
      const cur = (await loadSettingsInner()) || {};
      cur[key] = value;
      await saveSettingsInner(cur);
      return cur;
    });
  }
  function saveSettingsAll(obj) {
    return queueSettings(() => saveSettingsInner(obj));
  }

  window.LiteStore = { open, loadAll, saveAll, scheduleSave, markFullReplace, loadSettings, saveSetting, saveSettingsAll, getMcpRev, isSavePending, loadActivity, saveActivity };
})();

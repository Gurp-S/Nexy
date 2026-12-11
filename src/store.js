/* ============================================================
   SQLite 持久化层
   表结构：
     groups(id, name, sort, fixed)
     tasks(id, gid, title, note, status, done, sort, created_at,
           due, priority, completed_at, source, preview, agent_session,
           subtasks, sequential, views, novelty_bonus)
   子任务只做一层：subtasks TEXT 存 JSON 数组 [{id,title,done,due,priority}]，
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

  const SCHEMA = `
    CREATE TABLE IF NOT EXISTS groups (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      sort INTEGER NOT NULL DEFAULT 0,
      fixed INTEGER NOT NULL DEFAULT 0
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
      novelty_bonus INTEGER NOT NULL DEFAULT 0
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

  async function open() {
    if (!T || !T.sql) return null;
    if (db) return db;
    db = await T.sql.load('sqlite:litenote.db');
    await db.execute(SCHEMA);
    await migrateTasks(db);
    return db;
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
  }

  async function loadAll() {
    const d = await open();
    if (!d) return null;

    const groups = (await d.select('SELECT * FROM groups ORDER BY sort')).map(g => ({
      id: g.id, name: g.name, fixed: !!g.fixed,
    }));
    const rows = await d.select('SELECT * FROM tasks ORDER BY sort');
    const frows = await d.select('SELECT * FROM files');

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
          })).filter(x => x.id && x.title) : [];
        } catch (_) { return []; }
      })(),
      sequential: !!t.sequential,
      views: Number(t.views) || 0,
      noveltyBonus: Number(t.novelty_bonus) || 0,
      files: frows
        .filter(f => f.task_id === t.id)
        .map(f => ({
          name: f.name,
          size: f.size,
          path: f.abs_path,
          checked: !!f.checked_at,
          missing: !!f.missing,
        })),
    }));

    return { groups, tasks };
  }

  /* 删除已不在内存中的旧行。表名是内部常量，不是用户输入，
     所以可以直接拼进 SQL；id 列表一律走参数化占位符。 */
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

  /* 全量写回：本地任务量小（几十到几百条），
     全量覆盖比增量 diff 更简单，且不可能出现状态不一致
     ------------------------------------------------------------
     为什么不用 BEGIN / COMMIT 包起来？
     tauri-plugin-sql v2 底层是 sqlx 连接池（默认最多 10 个连接），
     JS 侧没有事务 API，每次 db.execute() 都是独立地从池里取一个
     连接。把 BEGIN、写操作、COMMIT 拆成多次 execute() 发出去，
     它们可能落在不同的连接上：跑了 BEGIN 的那个连接会一直持有
     SQLite 写锁、等一个永远到不了的 COMMIT，之后所有写操作都
     报 "database is locked"。想真正用事务，得在 Rust 侧用单连接
     跑完整段 SQL，那是 lib.rs 的事，不在本文件里做。
     同理也不把整段 SQL 拼成一个多语句字符串一次 execute()：
     各行 INSERT 需要逐行绑定参数，拼字符串就得把用户输入拼进
     SQL，有注入风险，且插件是否执行多语句字符串未验证，不依赖它。

     折中方案（本函数采用）：先 INSERT OR REPLACE、最后再删旧行。
     - 任何一步失败时，旧数据都还在（DELETE 只发生在所有
       INSERT 成功之后），绝不会出现“先删光、再写一半失败、
       库被清空”的情况；scheduleSave 会把错误打到 console.warn。
     - 失败时可能留下“新旧混合”（如 groups 已是新的、tasks
       还是旧的），但每行本身都是完整的，不会丢整库。
     - 连续两次 saveAll 不会交错执行：见下面的 saveChain 串行化。
     ------------------------------------------------------------ */
  async function saveAllInner(groups, tasks) {
    const d = await open();
    if (!d) return;

    groups = groups || [];
    tasks = tasks || [];

    // 补创建时间：有就保留，没有（种子数据 / index.html 尚未补
    // createdAt 的旧任务）才用当前时间，且写回任务对象本身，
    // 这样下一次保存就会沿用同一个值，不再改写。
    const now = Date.now();
    for (const t of tasks) {
      if (!t.createdAt) t.createdAt = now;
      // 完成态补完成时间（仅 done 为真时补一次），重开的任务清零；
      // 优先级钳到 0–3，非法值回退 2（中）。
      if (t.done && !t.completedAt) t.completedAt = now;
      if (!t.done) t.completedAt = 0;
      if (![0, 1, 2, 3].includes(+t.priority)) t.priority = 2;
      // 0.4.1：views / noveltyBonus 只做数值兜底；子任务 priority 钳到 1–3，缺值默认 2。
      if (!(Number(t.views) >= 0)) t.views = 0;
      if (!(Number(t.noveltyBonus) >= 0)) t.noveltyBonus = 0;
      if (Array.isArray(t.subtasks)) t.subtasks.forEach(s => {
        if (![1, 2, 3].includes(+s.priority)) s.priority = 2;
      });
    }

    // 1. 先写新数据（INSERT OR REPLACE：内存里若有重复 id，
    //    如历史 nid 撞号，也只会以后者覆盖前者，不会主键冲突
    //    导致整次保存中途失败）。
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      await d.execute(
        'INSERT OR REPLACE INTO groups(id,name,sort,fixed) VALUES($1,$2,$3,$4)',
        [g.id, g.name, i, g.fixed ? 1 : 0]
      );
    }

    const taskIds = [];
    const fileIds = [];
    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i];
      taskIds.push(t.id);
      await d.execute(
        `INSERT OR REPLACE INTO tasks(id,gid,title,note,status,done,sort,created_at,due,priority,completed_at,source,preview,agent_session,subtasks,sequential,views,novelty_bonus)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
        [t.id, t.gid, t.title, t.note || '', t.status, t.done ? 1 : 0, i,
         Number(t.createdAt) || now,
         t.due || '', +t.priority, Number(t.completedAt) || 0,
         t.source || 'user', t.preview || '', t.agentSession || '',
         JSON.stringify(Array.isArray(t.subtasks) ? t.subtasks : []),
         t.sequential ? 1 : 0, Number(t.views) || 0, Number(t.noveltyBonus) || 0]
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

  /* 串行化保存：scheduleSave 是 400ms 防抖，但一次保存（每行都
     是一次 IPC）可能超过 400ms；两次保存交错执行会让后一次的
     prune 删掉前一次刚写入的行。用一条 Promise 链保证同一时刻
     只有一次 saveAllInner 在跑，后来的排队等它完成。 */
  let saveChain = Promise.resolve();
  async function saveAll(groups, tasks) {
    const run = saveChain.then(() => saveAllInner(groups, tasks));
    // 链本身永不挂起：失败由调用方（saveAll 的返回 Promise）看到，
    // 链条继续走下一个排队的保存。
    saveChain = run.catch(() => {});
    return run;
  }

  /* 防抖保存：连续操作只落盘一次 */
  let timer = 0;
  function scheduleSave(getState) {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      try {
        const { groups, tasks } = getState();
        await saveAll(groups, tasks);
      } catch (e) { console.warn('save failed', e); }
    }, 400);
  }

  /* ============================================================
     设置：整份 JSON 存在 settings 表的单行（key='all'）。
     与 saveAll 共用同一条 saveChain 串行化，不另起并发写：
     读-改-写（saveSetting）也在链里排队执行，不会交错。
     ============================================================ */
  async function loadSettingsInner() {
    const d = await open();
    if (!d) return null;
    const rows = await d.select("SELECT value FROM settings WHERE key='all'");
    if (!rows.length) return null;
    try { return JSON.parse(rows[0].value); } catch (_) { return null; }
  }
  async function saveSettingsInner(obj) {
    const d = await open();
    if (!d) return;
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

  window.LiteStore = { open, loadAll, saveAll, scheduleSave, loadSettings, saveSetting, saveSettingsAll };
})();

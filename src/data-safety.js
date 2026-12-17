/* ============================================================
   Nexy 数据安全纯逻辑（0.5.6）：快照序列化 / 解析归一化 /
   同步冲突判断 / Markdown 导出。零依赖、不碰 DOM、不碰文件，
   文件读写走 Rust 命令（见 tauri-bridge.js 的 file.*）。
   快照格式（备份、导出 JSON、同步文件共用一份）：
     { app:'Nexy', kind:'nexy-snapshot', version:1,
       updatedAt: <毫秒戳>, exportedAt: <ISO>, groups:[], tasks:[] }
   updatedAt 是冲突判断的唯一依据：较新覆盖较旧。
   旧导出格式 { app:'LiteNote', exportedAt, groups, tasks } 也能读，
   updatedAt 缺失时用 exportedAt 解析，再缺失为 0（最旧，永不覆盖）。
   ============================================================ */
const NEXY_SYNC_FILE = 'nexy-sync.json';
const NEXY_SNAPSHOT_VERSION = 1;

/* 数值兜底：负数/非有限一律归 0（时间戳、计数都不该是负的） */
function _nonNeg(v){
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
/* 真实日历日期校验：格式对但 2 月 30 日之类也算坏日期 */
function _validISODate(v){
  if (typeof v !== 'string') return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return '';
  const y = +m[1], mo = +m[2], d = +m[3];
  const dt = new Date(y, mo - 1, d);
  return (dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d) ? v : '';
}
/* repeat 校验（与 capture-parse.js normalizeRepeat 同口径，本文件零依赖故复制一份）：
   daily | weekly[:1-7 子集] | monthly[:29/30/31 锚日]，可带 done: 前缀；
   monthly 锚日 <29 不编码（归 plain monthly），>31 或其它非法串归空。 */
function _normRepeat(v){
  let s = typeof v === 'string' ? v.trim() : '';
  let done = false;
  if (s.startsWith('done:')){ done = true; s = s.slice(5); }
  const m = /^(daily|weekly|monthly)(?::([0-9,]+))?$/.exec(s);
  if (!m) return '';
  const base = m[1];
  let suffix = '';
  if (m[2] != null){
    if (base === 'weekly'){
      const days = [...new Set(m[2].split(',').map(Number))].sort((a, b) => a - b);
      if (!days.length || days.some(d => !(d >= 1 && d <= 7))) return '';
      suffix = ':' + days.join(',');
    } else if (base === 'monthly'){
      const anchor = Number(m[2]);
      if (!Number.isInteger(anchor) || anchor < 1 || anchor > 31) return '';
      if (anchor >= 29) suffix = ':' + anchor; /* ≥29 才编码锚日 */
    } else return '';
  }
  return (done ? 'done:' : '') + base + suffix;
}
/* 稳定串：键排序递归序列化，内容相同则串相同（判等/tie-break 用） */
function _stableStringify(v){
  if (v == null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(_stableStringify).join(',') + ']';
  return '{' + Object.keys(v).sort()
    .map(k => JSON.stringify(k) + ':' + _stableStringify(v[k])).join(',') + '}';
}
/* id 去重：留 updatedAt 大者；ts 相等留规范串字典序大者（与合并 tie-break 同向，
   输入顺序不同结果也一致）。保留首次出现的位置。 */
function _dedupById(list){
  const map = new Map();
  for (const rec of list){
    const cur = map.get(rec.id);
    if (!cur){ map.set(rec.id, rec); continue; }
    const a = _nonNeg(rec.updatedAt), b = _nonNeg(cur.updatedAt);
    if (a > b || (a === b && _stableStringify(rec) > _stableStringify(cur)))
      map.set(rec.id, rec);
  }
  return [...map.values()];
}

/* 删除墓碑归一化：{ groups:{id:ts}, tasks:{id:ts} }，非数值丢弃；
   键按字典序输出，保证相同内容 JSON 串一致（合并判等依赖） */
function _normTombstones(t){
  const out = { groups: {}, tasks: {} };
  if (!t || typeof t !== 'object') return out;
  for (const kind of ['groups', 'tasks']){
    const src = t[kind];
    if (!src || typeof src !== 'object') continue;
    for (const id of Object.keys(src).sort()){
      const ts = Number(src[id]) || 0;
      if (ts > 0 && id) out[kind][String(id)] = ts;
    }
  }
  return out;
}
/* 墓碑裁剪：超过 keepDays 天的条目丢弃（设备超过该时长未同步才会误复活） */
function pruneTombstones(t, nowMs, keepDays){
  const now = nowMs == null ? Date.now() : nowMs;
  const cut = now - (keepDays == null ? 60 : keepDays) * 86400000;
  const out = { groups: {}, tasks: {} };
  const src = _normTombstones(t);
  for (const kind of ['groups', 'tasks'])
    for (const id of Object.keys(src[kind])) if (src[kind][id] >= cut) out[kind][id] = src[kind][id];
  return out;
}
function buildSnapshot(groups, tasks, updatedAt, nowMs, tombstones){
  const now = nowMs == null ? Date.now() : nowMs;
  const snap = {
    app: 'Nexy',
    kind: 'nexy-snapshot',
    version: NEXY_SNAPSHOT_VERSION,
    updatedAt: Number(updatedAt) || now,
    exportedAt: new Date(now).toISOString(),
    groups: Array.isArray(groups) ? groups : [],
    tasks: Array.isArray(tasks) ? tasks : [],
  };
  const tb = _normTombstones(tombstones);
  if (Object.keys(tb.groups).length || Object.keys(tb.tasks).length) snap.tombstones = tb;
  return snap;
}
/* compact=true 给同步文件与自动备份（两者共用同一份字符串）：
   无缩进，文件小约 40%、网盘搬运快，解析口径不变；
   手动导出默认带 2 空格缩进，人能直接看。 */
function snapshotText(groups, tasks, updatedAt, nowMs, compact, tombstones){
  const snap = buildSnapshot(groups, tasks, updatedAt, nowMs, tombstones);
  return compact ? JSON.stringify(snap) : JSON.stringify(snap, null, 2);
}

/* 归一化：外部文件（同步/导入/恢复）不可信，字段逐个兜底，
   与 store.js loadAll 的口径一致。坏数据返回 null，调用方不覆盖。 */
function normalizeSnapshot(raw){
  if (!raw || typeof raw !== 'object') return null;
  if (!Array.isArray(raw.groups) || !Array.isArray(raw.tasks)) return null;
  let updatedAt = _nonNeg(raw.updatedAt);
  if (!updatedAt && raw.exportedAt){
    const t = Date.parse(raw.exportedAt);
    if (Number.isFinite(t) && t > 0) updatedAt = t;
  }
  /* 空组名回退「未命名分组」（组本身保留，任务不丢）；无 id 的组丢弃；同 id 去重 */
  const groups = _dedupById(raw.groups
    .filter(g => g && g.id != null && String(g.id) !== '')
    .map(g => ({
      id: String(g.id),
      name: (typeof g.name === 'string' && g.name.trim()) ? g.name : '未命名分组',
      fixed: !!g.fixed, updatedAt: _nonNeg(g.updatedAt),
    })));
  /* 分组不再强制补回收件箱（用户可删除）：仅在分组为空时兜底建一个默认组 */
  if (!groups.length) groups.push({ id: 'g0', name: '收件箱', fixed: false, updatedAt: 0 });
  const gids = new Set(groups.map(g => g.id));
  const fallbackGid = groups[0].id;
  /* 空标题任务丢弃（纯空白也算空）；同 id 去重留 ts 大者 */
  const tasks = _dedupById(raw.tasks
    .filter(t => t && t.id != null && String(t.id) !== ''
      && typeof t.title === 'string' && t.title.trim())
    .map(t => ({
      id: String(t.id),
      gid: gids.has(String(t.gid)) ? String(t.gid) : fallbackGid,
      title: t.title,
      note: typeof t.note === 'string' ? t.note : '',
      status: ['pending', 'ongoing', 'done'].includes(t.status) ? t.status : 'pending',
      done: !!t.done,
      createdAt: _nonNeg(t.createdAt),
      due: _validISODate(t.due),
      priority: [0, 1, 2, 3].includes(+t.priority) ? +t.priority : 2,
      completedAt: _nonNeg(t.completedAt),
      completedBy: t.completedBy === 'agent' ? 'agent' : 'human',
      source: typeof t.source === 'string' && t.source ? t.source : 'user',
      preview: typeof t.preview === 'string' ? t.preview : '',
      agentSession: typeof t.agentSession === 'string' ? t.agentSession : '',
      subtasks: Array.isArray(t.subtasks) ? _dedupById(t.subtasks
        .filter(s => s && s.id != null && String(s.id) !== ''
          && typeof s.title === 'string' && s.title.trim())
        .map(s => ({
          id: String(s.id), title: s.title, done: !!s.done,
          due: _validISODate(s.due),
          priority: [1, 2, 3].includes(+s.priority) ? +s.priority : 2,
          completedAt: _nonNeg(s.completedAt),
          completedBy: s.completedBy === 'agent' ? 'agent' : 'human',
          updatedAt: _nonNeg(s.completedAt), /* 仅供去重比较，下行删掉不外泄 */
        }))).map(s => { delete s.updatedAt; return s; }) : [],
      sequential: !!t.sequential,
      views: _nonNeg(t.views),
      noveltyBonus: _nonNeg(t.noveltyBonus),
      remindAt: _nonNeg(t.remindAt),
      remindedAt: _nonNeg(t.remindedAt),
      repeat: _normRepeat(t.repeat),
      updatedAt: _nonNeg(t.updatedAt),
      startAt: _validISODate(t.startAt),
      tags: (typeof window !== 'undefined' && window.__nexyNormTags) ? window.__nexyNormTags(t.tags) : [],
      snoozeUntil: _validISODate(t.snoozeUntil),
      files: Array.isArray(t.files) ? t.files
        .filter(f => f && typeof f.name === 'string' && f.name)
        .map(f => ({
          name: f.name, size: typeof f.size === 'string' ? f.size : (f.size || ''),
          path: typeof f.path === 'string' ? f.path : '',
          checked: !!f.checked, missing: !!f.missing,
        })) : [],
    })));
  const tombstones = _normTombstones(raw.tombstones);
  return { updatedAt, groups, tasks, tombstones };
}
function parseSnapshot(text){
  if (typeof text !== 'string' || !text.trim()) return null;
  try { return normalizeSnapshot(JSON.parse(text)); } catch (_) { return null; }
}

/* 同步判断（纯函数）：localAt 本机数据更新时间，remoteAt 同步文件
   更新时间（无文件传 null），lastSeenAt 上次已知的同步文件时间。
   - 无远程文件 → push（首次写入）
   - 远程比本机新 → pull（覆盖前调用方先留本地备份）
   - 本机比远程新 → push，但若远程是没见过的新版本（lastSeenAt
     之后别人改的），说明两边都改过 → conflict，不覆盖、提示用户
   - 相等 → none */
function decideSync(localAt, remoteAt, lastSeenAt){
  const local = Number(localAt) || 0;
  if (remoteAt == null) return 'push';
  const remote = Number(remoteAt) || 0;
  const seen = Number(lastSeenAt) || 0;
  if (remote > local) return 'pull';
  if (local > remote){
    if (remote > seen && seen > 0) return 'conflict';
    return 'push';
  }
  return 'none';
}

/* 记录规范串表：先 normalizeSnapshot 统一字段口径，再逐条稳定序列化。
   附件 checked 是本机 stat 状态，不进规范串（不制造同步差异）；
   excludeLocal=true 时再剔 views/remindedAt（不算内容变更，见 store.js
   updatedAt 比较口径），reconcile diff 用；合并 tie-break/判等不剔，
   靠规范串字典序收敛（remindedAt 大者胜出防重复弹）。 */
function _canonMaps(snap, excludeLocal){
  const n = normalizeSnapshot({
    updatedAt: 0, groups: (snap && snap.groups) || [], tasks: (snap && snap.tasks) || [],
    tombstones: snap && snap.tombstones,
  }) || { groups: [], tasks: [], tombstones: { groups: {}, tasks: {} } };
  const build = list => {
    const map = new Map();
    for (const rec of list){
      const c = Object.assign({}, rec);
      if (Array.isArray(c.files))
        c.files = c.files.map(f => ({ name: f.name, size: f.size, path: f.path, missing: !!f.missing }));
      if (excludeLocal){ delete c.views; delete c.remindedAt; }
      map.set(c.id, _stableStringify(c));
    }
    return map;
  };
  return { norm: n, groups: build(n.groups), tasks: build(n.tasks) };
}
/* 整份快照规范串（判等用）：忽略记录顺序（按 id 排序）与顶层 updatedAt，
   只比记录内容 + 墓碑。顺序是本机偏好、顶层时间戳只是水位，都不算变更。 */
function _snapshotCanon(snap){
  const { norm, groups, tasks } = _canonMaps(snap, false);
  const byId = map => [...map.keys()].sort().map(id => id + '=' + map.get(id)).join('\n');
  return byId(groups) + '\n--\n' + byId(tasks)
    + '\n--\n' + _stableStringify(_normTombstones(norm.tombstones));
}

/* 记录级合并（多设备同步核心，纯函数）：
   - 同 id 取 updatedAt 较大者（相等保留本机 local）；
   - 删除墓碑时间戳 >= 记录 updatedAt 时删除该记录；记录之后又被改则胜出（复活）；
   - 分组/任务先保留本机顺序，远端独有追加在后；
   - 返回 merged 快照及 localChanged / remoteChanged 两个布尔（调用方据此写回/落盘）。
   local/remote 为 normalizeSnapshot 结构（或 null）。 */
function mergeSnapshots(localArg, remoteArg, nowMs){
  const now = nowMs == null ? Date.now() : nowMs;
  const L = localArg || { updatedAt: 0, groups: [], tasks: [], tombstones: { groups: {}, tasks: {} } };
  const R = remoteArg || { updatedAt: 0, groups: [], tasks: [], tombstones: { groups: {}, tasks: {} } };
  const lt = _normTombstones(L.tombstones), rt = _normTombstones(R.tombstones);
  const tombs = pruneTombstones(mergeTombstonesRaw(lt, rt), now, 60);
  const alive = (rec, kind) => {
    const ts = tombs[kind][rec.id];
    return !(ts && ts >= (Number(rec.updatedAt) || 0));
  };
  /* equal-ts 内容不同：规范串字典序大者胜出。两边各自合并都选同一份，
     不依赖谁是 local，合并结果收敛（旧版相等保留本机，两边永远不一致）。 */
  const canonL = _canonMaps(L, false), canonR = _canonMaps(R, false);
  const canonOf = (side, kind, rec) =>
    (side === 'L' ? canonL : canonR)[kind].get(String(rec.id))
    || _stableStringify(rec);
  /* 记录浅拷贝：后续回退 gid 只改合并结果，不污染调用方 local/remote 对象
     （判等与落盘都依赖入参保持不变） */
  const mergeList = (a, b, kind) => {
    const map = new Map();
    for (const x of (a || [])){
      if (x && x.id && alive(x, kind)) map.set(String(x.id), Object.assign({}, x));
    }
    for (const x of (b || [])){
      if (!x || !x.id || !alive(x, kind)) continue;
      const cur = map.get(String(x.id));
      if (!cur){ map.set(String(x.id), Object.assign({}, x)); continue; }
      const tx = _nonNeg(x.updatedAt), tc = _nonNeg(cur.updatedAt);
      if (tx > tc || (tx === tc && canonOf('R', kind, x) > canonOf('L', kind, cur)))
        map.set(String(x.id), Object.assign({}, x));
    }
    return [...map.values()];
  };
  let groups = mergeList(L.groups, R.groups, 'groups');
  const tasks = mergeList(L.tasks, R.tasks, 'tasks');
  if (!groups.length) groups = [{ id: 'g0', name: '收件箱', fixed: false, updatedAt: 0 }];
  const gids = new Set(groups.map(g => g.id));
  const fallbackGid = groups[0].id;
  for (const t of tasks) if (!gids.has(t.gid)) t.gid = fallbackGid;
  let maxRec = 0;
  for (const x of groups) if ((Number(x.updatedAt) || 0) > maxRec) maxRec = Number(x.updatedAt);
  for (const x of tasks) if ((Number(x.updatedAt) || 0) > maxRec) maxRec = Number(x.updatedAt);
  const updatedAt = Math.max(Number(L.updatedAt) || 0, Number(R.updatedAt) || 0, maxRec);
  const merged = { updatedAt, groups, tasks, tombstones: tombs };
  /* 判等走规范串：忽略记录顺序与顶层 updatedAt（_snapshotCanon），
     只剩顺序/水位差异时两边都判无变更，不再每轮同步空转全量覆盖 */
  const mergedCanon = _snapshotCanon(merged);
  return {
    updatedAt, groups, tasks, tombstones: tombs,
    localChanged: mergedCanon !== _snapshotCanon(L),
    remoteChanged: mergedCanon !== _snapshotCanon(R),
  };
}
function mergeTombstonesRaw(a, b){
  const out = { groups: Object.assign({}, a.groups), tasks: Object.assign({}, a.tasks) };
  for (const kind of ['groups', 'tasks']){
    for (const id of Object.keys(b[kind])){
      if (!(out[kind][id] >= b[kind][id])) out[kind][id] = b[kind][id];
    }
  }
  return out;
}

/* 全量替换对账（撤销/重做/导入/恢复，纯函数）：
   旧版整表覆盖不碰 updatedAt/墓碑，同步一合并就被远端旧版本打回、
   被删记录复活。对账规则：
   - 在场记录：清掉它的墓碑；内容与旧版不同（或旧版没有、或带墓碑复活）
     时 bump updatedAt = max(now, 旧+1, 墓碑+1, 自身)，保证赢过远端旧版与墓碑；
     内容相同且无墓碑则保留原 ts，不制造无意义新版本。
   - 消失记录（旧版有、新版没有）：记墓碑 max(now, 旧+1, 已有墓碑)，
     远端合并时删掉而不是复活回来。
   diff 口径与 store.js 一致：忽略顺序/views/remindedAt/附件 checked。
   返回新 groups/tasks（浅拷贝，不污染入参）与对账后墓碑。 */
function reconcileFullReplace(oldData, newData, tombstones, nowMs){
  const now = nowMs == null ? Date.now() : nowMs;
  const oldD = oldData || { groups: [], tasks: [] };
  const newD = newData || { groups: [], tasks: [] };
  const tombs = _normTombstones(tombstones);
  const canonOld = _canonMaps(oldD, true), canonNew = _canonMaps(newD, true);
  const out = {};
  for (const kind of ['groups', 'tasks']){
    const oldMap = new Map();
    for (const r of (oldD[kind] || [])) if (r && r.id) oldMap.set(String(r.id), r);
    const newIds = new Set();
    out[kind] = (newD[kind] || []).filter(r => r && r.id).map(r => {
      const rec = Object.assign({}, r);
      const id = String(rec.id);
      newIds.add(id);
      const old = oldMap.get(id);
      const tombTs = tombs[kind][id] || 0;
      const diff = !old || canonOld[kind].get(id) !== canonNew[kind].get(id);
      if (diff || tombTs){
        rec.updatedAt = Math.max(now,
          old ? _nonNeg(old.updatedAt) + 1 : 0,
          tombTs ? tombTs + 1 : 0,
          _nonNeg(rec.updatedAt));
      }
      if (tombTs) delete tombs[kind][id]; /* 在场清墓碑 */
      return rec;
    });
    for (const [id, old] of oldMap){
      if (newIds.has(id)) continue;
      tombs[kind][id] = Math.max(now, _nonNeg(old.updatedAt) + 1, tombs[kind][id] || 0);
    }
  }
  return { groups: out.groups, tasks: out.tasks, tombstones: pruneTombstones(tombs, now, 60) };
}

/* 活动日志集合并（面板与 MCP 共写同一键，纯函数）：
   条目 id 优先作键；旧条目无 id 用 at|actor|text。同键留 at 大者
   （连改合并更新同一条），at 相等留 text 字典序大者保证收敛。
   clearedAt>0 时 at<=clearedAt 的条目一律丢弃（清空防复活：
   清空前并发写入的旧条目合并回来也不再出现）。按 at 升序，cap 200。 */
function mergeActivityLogs(a, b, clearedAt){
  const cut = _nonNeg(clearedAt);
  const map = new Map();
  const put = e => {
    if (!e || typeof e.text !== 'string' || !e.text) return;
    const at = _nonNeg(e.at);
    if (cut && at <= cut) return;
    const entry = { at, actor: e.actor === 'agent' ? 'agent' : 'human', text: e.text };
    if (e.id) entry.id = String(e.id);
    const key = entry.id ? 'id:' + entry.id
      : 'legacy:' + at + '|' + entry.actor + '|' + entry.text;
    const cur = map.get(key);
    if (!cur || at > cur.at || (at === cur.at && entry.text > cur.text)) map.set(key, entry);
  };
  (Array.isArray(a) ? a : []).forEach(put);
  (Array.isArray(b) ? b : []).forEach(put);
  return [...map.values()]
    .sort((x, y) => (x.at - y.at) || (x.text < y.text ? -1 : x.text > y.text ? 1 : 0))
    .slice(-200);
}

/* 备份文件名：时间戳可字典序排序，Rust 侧按名字保留最近 N 份。
   带毫秒（HHMMSSmmm 无分隔）：同一秒多次备份不互相覆盖，
   与旧无毫秒名同秒比较时旧名 '.' < 数字，字典序仍不乱。 */
function backupFileName(nowMs){
  const d = new Date(nowMs == null ? Date.now() : nowMs);
  const p = n => String(n).padStart(2, '0');
  return 'nexy-backup-' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate())
    + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds())
    + String(d.getMilliseconds()).padStart(3, '0') + '.json';
}

/* Markdown 导出：人能看，按分组列任务，含截止/优先级/子任务/备注 */
function buildMarkdown(groups, tasks, nowMs){
  const now = new Date(nowMs == null ? Date.now() : nowMs);
  const prio = { 1: '高', 2: '中', 3: '低' };
  const lines = ['# Nexy 任务导出', '', '导出时间：' + now.toLocaleString('zh-CN'), ''];
  const byGid = new Map();
  for (const t of (tasks || [])){
    if (!byGid.has(t.gid)) byGid.set(t.gid, []);
    byGid.get(t.gid).push(t);
  }
  const seen = new Set();
  const emit = (name, list) => {
    lines.push('## ' + name, '');
    if (!list.length) lines.push('（无任务）', '');
    for (const t of list){
      const meta = [];
      if (t.due) meta.push('截止 ' + t.due);
      if (Number(t.remindAt) > 0) meta.push('提醒 ' + new Date(Number(t.remindAt)).toLocaleString('zh-CN'));
      if (t.repeat){
        const done = typeof t.repeat === 'string' && t.repeat.startsWith('done:');
        const p = String(t.repeat).replace(/^done:/, '').split(':');
        let base;
        if (p[0] === 'weekly' && p[1]){
          const ds = p[1].split(',').map(Number).sort((a, b) => a - b);
          base = ds.join(',') === '1,2,3,4,5' ? '工作日' : '每周' + ds.map(d => '一二三四五六日'[d - 1] || '').join('/');
        } else base = { daily: '每天', weekly: '每周', monthly: '每月' }[p[0]] || '';
        if (base) meta.push(base + '重复' + (done ? '（按完成日）' : ''));
      }
      if (t.startAt) meta.push('开始 ' + t.startAt);
      if (Array.isArray(t.tags) && t.tags.length) meta.push(t.tags.map(x => '@' + x).join(' '));
      if (t.snoozeUntil) meta.push('暂缓至 ' + t.snoozeUntil);
      if (prio[t.priority]) meta.push(prio[t.priority] + '优先级');
      if (t.status === 'ongoing' && !t.done) meta.push('进行中');
      if (t.done && t.completedBy === 'agent') meta.push('Agent 完成');
      lines.push('- [' + (t.done ? 'x' : ' ') + '] ' + t.title
        + (meta.length ? '（' + meta.join(' · ') + '）' : ''));
      for (const s of (Array.isArray(t.subtasks) ? t.subtasks : [])){
        lines.push('  - [' + (s.done ? 'x' : ' ') + '] ' + s.title + (s.due ? '（截止 ' + s.due + '）' : '') + (s.done && s.completedBy === 'agent' ? '（Agent 完成）' : ''));
      }
      if (t.note) lines.push('  > ' + String(t.note).replace(/\n/g, '\n  > '));
    }
    lines.push('');
  };
  for (const g of (groups || [])){
    seen.add(g.id);
    emit(g.name, byGid.get(g.id) || []);
  }
  for (const [gid, list] of byGid){
    if (!seen.has(gid)) emit('未分组', list);
  }
  return lines.join('\n');
}

const NexyDataSafety = {
  NEXY_SYNC_FILE, NEXY_SNAPSHOT_VERSION,
  buildSnapshot, snapshotText, normalizeSnapshot, parseSnapshot,
  decideSync, backupFileName, buildMarkdown,
  pruneTombstones, mergeSnapshots, reconcileFullReplace, mergeActivityLogs,
};
if (typeof window !== 'undefined') window.NexyDataSafety = NexyDataSafety;
if (typeof module !== 'undefined' && module.exports) module.exports = NexyDataSafety;

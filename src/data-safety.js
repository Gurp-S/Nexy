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
  let updatedAt = Number(raw.updatedAt) || 0;
  if (!updatedAt && raw.exportedAt){
    const t = Date.parse(raw.exportedAt);
    if (Number.isFinite(t)) updatedAt = t;
  }
  const groups = raw.groups
    .filter(g => g && g.id && typeof g.name === 'string')
    .map(g => ({ id: String(g.id), name: g.name, fixed: !!g.fixed, updatedAt: Number(g.updatedAt) || 0 }));
  /* 分组不再强制补回收件箱（用户可删除）：仅在分组为空时兜底建一个默认组 */
  if (!groups.length) groups.push({ id: 'g0', name: '收件箱', fixed: false });
  const gids = new Set(groups.map(g => g.id));
  const fallbackGid = groups[0].id;
  const tasks = raw.tasks
    .filter(t => t && t.id && typeof t.title === 'string')
    .map(t => ({
      id: String(t.id),
      gid: gids.has(t.gid) ? t.gid : fallbackGid,
      title: t.title,
      note: typeof t.note === 'string' ? t.note : '',
      status: ['pending', 'ongoing', 'done'].includes(t.status) ? t.status : 'pending',
      done: !!t.done,
      createdAt: Number(t.createdAt) || 0,
      due: typeof t.due === 'string' ? t.due : '',
      priority: [0, 1, 2, 3].includes(+t.priority) ? +t.priority : 2,
      completedAt: Number(t.completedAt) || 0,
      completedBy: t.completedBy === 'agent' ? 'agent' : 'human',
      source: typeof t.source === 'string' ? t.source : 'user',
      preview: typeof t.preview === 'string' ? t.preview : '',
      agentSession: typeof t.agentSession === 'string' ? t.agentSession : '',
      subtasks: Array.isArray(t.subtasks) ? t.subtasks
        .filter(s => s && s.id && typeof s.title === 'string')
        .map(s => ({
          id: String(s.id), title: s.title, done: !!s.done,
          due: typeof s.due === 'string' ? s.due : '',
          priority: [1, 2, 3].includes(+s.priority) ? +s.priority : 2,
          completedAt: Number(s.completedAt) || 0,
          completedBy: s.completedBy === 'agent' ? 'agent' : 'human',
        })) : [],
      sequential: !!t.sequential,
      views: Number(t.views) || 0,
      noveltyBonus: Number(t.noveltyBonus) || 0,
      remindAt: Number(t.remindAt) || 0,
      remindedAt: Number(t.remindedAt) || 0,
      repeat: typeof t.repeat === 'string' ? t.repeat : '',
      updatedAt: Number(t.updatedAt) || 0,
      startAt: /^\d{4}-\d{2}-\d{2}$/.test(t.startAt || '') ? t.startAt : '',
      tags: (typeof window !== 'undefined' && window.__nexyNormTags) ? window.__nexyNormTags(t.tags) : [],
      snoozeUntil: /^\d{4}-\d{2}-\d{2}$/.test(t.snoozeUntil || '') ? t.snoozeUntil : '',
      files: Array.isArray(t.files) ? t.files
        .filter(f => f && typeof f.name === 'string')
        .map(f => ({
          name: f.name, size: f.size || '', path: f.path || '',
          checked: !!f.checked, missing: !!f.missing,
        })) : [],
    }));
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
  /* 记录浅拷贝：后续回退 gid 只改合并结果，不污染调用方 local/remote 对象
     （判等与落盘都依赖入参保持不变） */
  const mergeList = (a, b, kind) => {
    const map = new Map();
    for (const x of (a || [])){
      if (x && x.id && alive(x, kind)) map.set(x.id, Object.assign({}, x));
    }
    for (const x of (b || [])){
      if (!x || !x.id || !alive(x, kind)) continue;
      const cur = map.get(x.id);
      if (!cur || (Number(x.updatedAt) || 0) > (Number(cur.updatedAt) || 0)) map.set(x.id, Object.assign({}, x));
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
  /* 判等走 normalizeSnapshot 归一化口径：内存对象与磁盘/远端解析对象的
     字段顺序、缺省字段可能不同，直接 JSON.stringify 会把“内容相同”误判为
     有变更（导致每次都全量覆盖落盘） */
  const canon = s => JSON.stringify(normalizeSnapshot({
    updatedAt: s.updatedAt, groups: s.groups || [], tasks: s.tasks || [],
    tombstones: s.tombstones,
  }));
  const mergedCanon = canon(merged);
  return {
    updatedAt, groups, tasks, tombstones: tombs,
    localChanged: mergedCanon !== canon(L),
    remoteChanged: mergedCanon !== canon(R),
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

/* 备份文件名：时间戳可字典序排序，Rust 侧按名字保留最近 N 份 */
function backupFileName(nowMs){
  const d = new Date(nowMs == null ? Date.now() : nowMs);
  const p = n => String(n).padStart(2, '0');
  return 'nexy-backup-' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate())
    + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '.json';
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
  pruneTombstones, mergeSnapshots,
};
if (typeof window !== 'undefined') window.NexyDataSafety = NexyDataSafety;
if (typeof module !== 'undefined' && module.exports) module.exports = NexyDataSafety;

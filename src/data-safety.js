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

function buildSnapshot(groups, tasks, updatedAt, nowMs){
  const now = nowMs == null ? Date.now() : nowMs;
  return {
    app: 'Nexy',
    kind: 'nexy-snapshot',
    version: NEXY_SNAPSHOT_VERSION,
    updatedAt: Number(updatedAt) || now,
    exportedAt: new Date(now).toISOString(),
    groups: Array.isArray(groups) ? groups : [],
    tasks: Array.isArray(tasks) ? tasks : [],
  };
}
/* compact=true 给同步文件与自动备份（两者共用同一份字符串）：
   无缩进，文件小约 40%、网盘搬运快，解析口径不变；
   手动导出默认带 2 空格缩进，人能直接看。 */
function snapshotText(groups, tasks, updatedAt, nowMs, compact){
  const snap = buildSnapshot(groups, tasks, updatedAt, nowMs);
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
    .map(g => ({ id: String(g.id), name: g.name, fixed: !!g.fixed }));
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
      repeat: ['daily','weekly','monthly'].includes(t.repeat) ? t.repeat : '',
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
  return { updatedAt, groups, tasks };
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
      if (t.repeat) meta.push({ daily:'每天', weekly:'每周', monthly:'每月' }[t.repeat] + '重复');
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
};
if (typeof window !== 'undefined') window.NexyDataSafety = NexyDataSafety;
if (typeof module !== 'undefined' && module.exports) module.exports = NexyDataSafety;

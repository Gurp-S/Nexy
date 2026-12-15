/* ============================================================
   Nexy 智能列表打分 seam（improve-codebase-architecture 第二步拆分）
   从 src/index.html 原样抽出，权重/窗口/阈值逐字不变。
   index.html 在主脚本之前以相对路径 <script src="smart-score.js">
   引入（与 store.js 等同一机制，frontendDist = src/）。
   接口：显式传参为正路 —— smartTasks(tasks, cfg, nowMs)、
   scoreTask(t, cfg, nowMs)、smartScoreCfg(settings)、
   smartCat(t, cfg, nowMs)、computeNoveltyBonus(tasks, cfg, nowMs)。
   无参调用保留为页面薄适配层，读页面全局 tasks/settings，
   旧调用点行为不变。Node 检查走文件尾的 module.exports，
   不依赖 DOM。lint 护栏守本文件的打分常量与 seam 引入。
   ============================================================ */
/* 本文件内部小工具：与 index.html 的 localISO/subtasksOf 同义，
   用独立名字避免与主脚本的 const/function 重名冲突。 */
function _scoreLocalISO(d){
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
const _scoreSubtasksOf = t => Array.isArray(t.subtasks) ? t.subtasks : [];

/* ============================================================
   智能列表（0.4.1）：加权评分，不再是固定四类顺序。
   分数 = 各分量之和（实时计算，不存分数本身）；分数 >= threshold
   才进智能列表，最多 maxShown 条，按分数降序。4 类变成主要分量。
   配置在 settings.smartScore（见 SET_DEFAULTS / SMART_SCORE_DEFAULTS），
   用户可在设置页调 threshold / maxShown，完整权重 JSON 存着待以后编辑。
   平局决胜：(createdAt % 1000) / 1000（0–0.99），不用 Math.random()，
   多次渲染顺序稳定。
   时段加成只给“有到期分量”的任务（逾期/今天/明天），3 天内那档不享受。
   晚间窗口 cap 20 已由用户于 2026-12-11 10:04 确认（中午 cap 10、下午 cap 15、
   晚间 cap 20）。三个窗口是开源默认值（不写死某一个人的作息），可在设置里改 JSON。
   ============================================================ */
const SMART_SCORE_DEFAULTS = {
  version: 1,
  threshold: 20,
  maxShown: 10,
  weights: {
    priority: { high: 40, medium: 15, low: 0, none: 0 },
    due: { overdueBase: 35, overduePerDay: 5, overdueCap: 60, today: 30, tomorrow: 20, within3Days: 5, none: 0 },
    status: { ongoing: 20, pending: 0 },
    views: { perView: 5, freeViews: 2, cap: 25 },
    createdToday: 20,
    agentAwaitingReview: 25,
    urgentSubtask: 20
  },
  boostWindows: [
    { start: '11:30', end: '12:00', cap: 10, floor: 6 },
    { start: '17:00', end: '18:00', cap: 15, floor: 11 },
    { start: '20:00', end: '21:00', cap: 20, floor: 16 }
  ],
  noveltyBoost: { enabled: true, gap48hBonus: 15, gap7dBonus: 25 },
  tieBreak: { type: 'createdAtFraction', max: 0.99 }
};
/* 深拷贝一份默认配置（JSON 往返即可，配置里只有 plain 数据） */
const cloneSmartScore = () => JSON.parse(JSON.stringify(SMART_SCORE_DEFAULTS));
/* 当前生效的评分配置：settings.smartScore，缺失/损坏时回退默认 */
function smartScoreCfg(settingsArg){
  let s = settingsArg;
  if (s === undefined){ try { s = settings; } catch (_) { s = undefined; } }
  const c = (s && s.smartScore) || null;
  return c && typeof c === 'object' ? c : SMART_SCORE_DEFAULTS;
}
function _winMinutes(hhmm){
  const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})$/);
  return m ? (+m[1]) * 60 + (+m[2]) : null;
}
/* 到期分量的档位：'overdue' | 'today' | 'tomorrow' | 'within3' | 'none'，
   overdueDays 仅逾期时有意义 */
function _ymdDays(str){ /* YYYY-MM-DD -> 天数（UTC 无夏令时），免逐任务 new Date 解析 */
  const y = +str.slice(0, 4), m = +str.slice(5, 7), d = +str.slice(8, 10);
  return (y && m && d) ? Date.UTC(y, m - 1, d) / 86400000 : null;
}
function dueBucket(t, todayStr, todayDaysArg){
  if (!t.due) return { kind: 'none', overdueDays: 0 };
  const dueDays = _ymdDays(t.due), todayDays = todayDaysArg == null ? _ymdDays(todayStr) : todayDaysArg;
  const diff = (dueDays != null && todayDays != null) ? dueDays - todayDays
    : Math.floor((new Date(t.due + 'T00:00:00') - new Date(todayStr + 'T00:00:00')) / 86400000);
  if (diff < 0) return { kind: 'overdue', overdueDays: -diff };
  if (diff === 0) return { kind: 'today', overdueDays: 0 };
  if (diff === 1) return { kind: 'tomorrow', overdueDays: 0 };
  if (diff <= 3) return { kind: 'within3', overdueDays: 0 };
  return { kind: 'none', overdueDays: 0 };
}
/* 紧急子任务：未完成，且高优先级、或已逾期、或今天到期。
   返回第一个最紧急的（逾期 > 今天 > 高优先级无日期），供行上小标记用。 */
function urgentSub(t, nowMs, todayStrArg){
  const todayStr = todayStrArg || _scoreLocalISO(new Date(nowMs == null ? Date.now() : nowMs));
  const subs = _scoreSubtasksOf(t).filter(x => !x.done &&
    (+x.priority === 1 || (x.due && x.due <= todayStr)));
  if (!subs.length) return null;
  const rank = s => (s.due && s.due < todayStr) ? 0 : (s.due === todayStr ? 1 : 2);
  subs.sort((a, b) => rank(a) - rank(b) || (a.due < b.due ? -1 : a.due > b.due ? 1 : 0));
  const s = subs[0];
  return { sub: s, dueLabel: s.due && s.due < todayStr ? '已逾期' : s.due === todayStr ? '今天到期' : '高优先级' };
}
/* 紧急子任务存在性（打分只需有无）：O(s) 无分配扫描，不 filter+sort；
   需要具体子任务标签时仍走上面的 urgentSub。 */
function hasUrgentSub(t, todayStr){
  for (const x of _scoreSubtasksOf(t)){
    if (!x.done && (+x.priority === 1 || (x.due && x.due <= todayStr))) return true;
  }
  return false;
}
/* 纯函数：算一个任务的智能分数。cfg 传配置对象，nowMs 传“现在”（默认 Date.now()，
   传参是为了测试能固定时间）。返回 { score, parts }，parts 是各分量贡献。 */
/* 批量打分共享上下文：now/todayStr/时段加成只算一次，不逐任务 new Date/解析窗口。 */
function _scoreCtx(c, nowMs){
  const now = new Date(nowMs == null ? Date.now() : nowMs);
  const nowMin = now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60;
  let boost = 0;
  for (const win of (c.boostWindows || [])){
    const s = _winMinutes(win.start), e = _winMinutes(win.end);
    if (s == null || e == null || e <= s) continue;
    if (nowMin >= s && nowMin < e){
      boost = Math.max(boost, win.floor + (win.cap - win.floor) * (nowMin - s) / (e - s));
    }
  }
  const todayStr = _scoreLocalISO(now);
  /* 今天零点/明天零点时间戳 + 今天天数：逐任务整数比较，
     不再每任务 new Date(createdAt) 格式化、重算 _ymdDays(today)。 */
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const tomorrowStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  return { now, todayStr, boost, todayDays: _ymdDays(todayStr), todayStart, tomorrowStart };
}
function scoreTask(t, cfg, nowMs, ctxArg){
  const c = cfg || SMART_SCORE_DEFAULTS;
  const w = c.weights || SMART_SCORE_DEFAULTS.weights;
  const ctx = ctxArg || _scoreCtx(c, nowMs);
  const todayStr = ctx.todayStr;
  const parts = { priority: 0, due: 0, status: 0, views: 0, createdToday: 0, agent: 0, urgentSubtask: 0, boost: 0, novelty: 0, tieBreak: 0 };
  if (t.done) return { score: 0, parts };
  /* 开始日/暂缓未到：整条退出智能列表（组/看板仍可见），到日自动回来 */
  if ((t.startAt && t.startAt > todayStr) || (t.snoozeUntil && t.snoozeUntil > todayStr)) return { score: 0, parts };
  /* 优先级：1=高 2=中 3=低 0=无 */
  parts.priority = t.priority === 1 ? w.priority.high : t.priority === 2 ? w.priority.medium
    : t.priority === 3 ? w.priority.low : w.priority.none;
  /* 到期：逾期 = base + 超出第一天后每天 perDay，封顶 cap（逾期 1 天=35，2 天=40…） */
  const bucket = dueBucket(t, todayStr, ctx.todayDays);
  if (bucket.kind === 'overdue') parts.due = Math.min(w.due.overdueBase + (bucket.overdueDays - 1) * w.due.overduePerDay, w.due.overdueCap);
  else if (bucket.kind === 'today') parts.due = w.due.today;
  else if (bucket.kind === 'tomorrow') parts.due = w.due.tomorrow;
  else if (bucket.kind === 'within3') parts.due = w.due.within3Days;
  else parts.due = w.due.none;
  /* 状态：进行中才加分 */
  parts.status = t.status === 'ongoing' ? w.status.ongoing : w.status.pending;
  /* 查看次数：超出 freeViews 后的每次 +perView，封顶 cap（3 次=5，4 次=10…） */
  const views = Math.max(0, (Number(t.views) || 0) - (w.views.freeViews || 0));
  parts.views = Math.min(views * w.views.perView, w.views.cap);
  /* 今天创建 */
  const createdToday = t.createdAt >= ctx.todayStart && t.createdAt < ctx.tomorrowStart;
  parts.createdToday = createdToday ? w.createdToday : 0;
  /* Agent 待审：agent 建的、未完成、待办/进行中 */
  parts.agent = (t.source === 'agent' && (t.status === 'pending' || t.status === 'ongoing')) ? w.agentAwaitingReview : 0;
  /* 紧急子任务 */
  parts.urgentSubtask = hasUrgentSub(t, todayStr) ? w.urgentSubtask : 0;
  /* 时段加成（浮动）：窗口内从 floor 线性爬升到 cap；只给逾期/今天/明天三档 */
  if (bucket.kind === 'overdue' || bucket.kind === 'today' || bucket.kind === 'tomorrow'){
    parts.boost = ctx.boost;
  }
  /* 新鲜度：只在创建当天计入（随“今天创建”一起过期；存下来的值保留） */
  parts.novelty = (createdToday && c.noveltyBoost && c.noveltyBoost.enabled) ? (Number(t.noveltyBonus) || 0) : 0;
  /* 平局决胜：createdAt 派生的 0–0.99 小数，稳定不随机；
     按配置 tieBreak.max 钳住（(x%1000)/1000 本来能到 0.999） */
  const tbMax = (c.tieBreak && typeof c.tieBreak.max === 'number') ? c.tieBreak.max : 0.99;
  parts.tieBreak = Math.min(((Number(t.createdAt) || 0) % 1000) / 1000, tbMax);
  const score = parts.priority + parts.due + parts.status + parts.views + parts.createdToday
    + parts.agent + parts.urgentSubtask + parts.boost + parts.novelty + parts.tieBreak;
  return { score, parts };
}
function smartTasks(tasksArg, cfgArg, nowMs, options){
  const cfg = cfgArg || smartScoreCfg();
  let list = tasksArg;
  if (list === undefined){ try { list = tasks; } catch (_) { list = []; } }
  const threshold = (cfg.threshold == null ? 20 : +cfg.threshold);
  const maxShown = (cfg.maxShown == null ? 10 : +cfg.maxShown);
  const scored = [];
  const ctx = _scoreCtx(cfg, nowMs);
  for (const t of list){
    if (t.done) continue;
    const r = scoreTask(t, cfg, nowMs, ctx);
    if (r.score >= threshold) scored.push({ t, score: r.score, parts: r.parts });
  }
  scored.sort((a, b) => b.score - a.score);
  /* 不逐条 console.log 分数（每次 render 都跑，纯热路径开销；options.log 忽略）。
     入选者的原因小字用已算好的 parts 直接生成，挂在返回数组 .reasons 上，
     渲染行不再逐条 smartReasonInfo 重算一遍分。 */
  const top = scored.slice(0, maxShown);
  const out = top.map(x => x.t);
  out.reasons = new Map(top.map(x => [x.t.id, _reasonInfoFromParts(x.t, cfg, x, nowMs, ctx)]));
  return out;
}
/* 兼容入口：旧 smartCat 被评分取代；调用方（scopeIncludes / 行标记）改走 scoreTask。
   保留一个同名薄壳只为行标记：返回 { cat:0, boost } 或 null。 */
function smartCat(t, cfgArg, nowMs){
  if (t.done) return null;
  const cfg = cfgArg || smartScoreCfg();
  const r = scoreTask(t, cfg, nowMs);
  if (r.score < (cfg.threshold == null ? 20 : +cfg.threshold)) return null;
  const u = urgentSub(t, nowMs);
  return { cat: 0, boost: u || null };
}

/* 智能列表原因标签（0.5.6）：取贡献最大的分量给一个合理原因，
   不显示分数。时段加成/平局决胜不算原因（用户无法理解）；
   今天新建把新鲜度并入一起比。并列时按 due > agent > 紧急子任务
   > 优先级 > 状态 > 新建 > 多次查看 的顺序取靠前者。
   已完成或未达阈值返回 null（只在智能列表显示，不污染其他视图）。 */
function smartReason(t, cfgArg, nowMs){
  if (t.done) return null;
  const cfg = cfgArg || smartScoreCfg();
  const r = scoreTask(t, cfg, nowMs);
  if (r.score < (cfg.threshold == null ? 20 : +cfg.threshold)) return null;
  const now = new Date(nowMs == null ? Date.now() : nowMs);
  const bucket = dueBucket(t, _scoreLocalISO(now));
  /* 标签文案从短：260px 行宽里不和标题抢地方 */
  const dueLabel = bucket.kind === 'overdue' ? '逾期' + bucket.overdueDays + '天'
    : bucket.kind === 'today' ? '今天'
    : bucket.kind === 'tomorrow' ? '明天'
    : bucket.kind === 'within3' ? '3天内' : null;
  /* 高优先不进理由文字（2026-12-13 用户定）：状态圈圆心点 +
     原因行红点已表达，再写“高优先”是重复信息。打分不变。 */
  const cands = [
    { v: r.parts.due, label: dueLabel },
    { v: r.parts.agent, label: '待确认' },
    { v: r.parts.urgentSubtask, label: '子任务' },
    { v: r.parts.status, label: '进行中' },
    /* 弱原因（今天新建/多次查看）不显示：解释力低还挤标题 */
  ].filter(c => c.v > 0 && c.label);
  if (!cands.length) return null;
  cands.sort((a, b) => b.v - a.v); /* 稳定排序：并列保留上面的顺序 */
  return cands[0].label;
}

/* 智能原因小字信息（2026-12-12 用户拍板：标题下第二行、无胶囊）：
   在 smartReason 取最大分量的基础上，把到期信息一句话合并，
   并给出类别 kind 供 UI 圆点配色。权重/阈值不变，弱原因仍不显示。 */
function smartReasonInfo(t, cfgArg, nowMs){
  if (t.done) return null;
  const cfg = cfgArg || smartScoreCfg();
  const ctx = _scoreCtx(cfg, nowMs);
  const r = scoreTask(t, cfg, nowMs, ctx);
  if (r.score < (cfg.threshold == null ? 20 : +cfg.threshold)) return null;
  return _reasonInfoFromParts(t, cfg, r, nowMs, ctx);
}
/* 原因小字核心：吃已算好的 {score, parts}，smartTasks 批量复用不重算。 */
function _reasonInfoFromParts(t, cfg, r, nowMs, ctxArg){
  const ctx = ctxArg || _scoreCtx(cfg, nowMs);
  const bucket = dueBucket(t, ctx.todayStr, ctx.todayDays);
  const dueText = bucket.kind === 'overdue' ? '逾期 ' + bucket.overdueDays + ' 天'
    : bucket.kind === 'today' ? '今天到期'
    : bucket.kind === 'tomorrow' ? '明天到期'
    : bucket.kind === 'within3' ? '3 天内到期' : null;
  /* 噪声治理（2026-12-13 用户定）：小字最多两段、同义去重。
     重复与非逾期到期同属时间族，只留重复（“每天重复”已含下一次
     节奏，再叠“明天到期”是重复信息）；逾期是异常信号不被吞，
     与重复并列两段后不再加第三段。紧急子任务仍只参与打分，
     仅剩它时才显示。
     高优先不占文字段（同日用户定）：状态圈圆心点已表达优先级，
     原因行只保留红点（kind='priority'）+ 其他理由文字；腾出的
     一段由次要理由（进行中/待确认等）补位，仍上限两段。
     只有高优先、无其他理由时整行不显示。打分权重/阈值不变。 */
  const highPri = r.parts.priority > 0 && t.priority === 1;
  const repeatLabel = (function(v){
    if (!v) return '';
    const done = v.startsWith('done:');
    const p = (done ? v.slice(5) : v).split(':');
    let base;
    if (p[0] === 'weekly' && p[1]){
      const ds = p[1].split(',').map(Number).sort((a, b) => a - b);
      base = ds.join(',') === '1,2,3,4,5' ? '工作日' : '每周' + ds.map(d => '一二三四五六日'[d - 1] || '').join('/');
    } else base = { daily: '每天', weekly: '每周', monthly: '每月' }[p[0]] || '';
    return base ? (done ? base + '·完成后' : base) : '';
  })(t.repeat);
  const repeatSeg = repeatLabel ? { v: 0, kind: 'due', text: repeatLabel + '重复' } : null;
  const overdueSeg = bucket.kind === 'overdue'
    ? { v: r.parts.due, kind: 'overdue', text: dueText } : null;
  const dueSeg = (!repeatSeg && dueText && bucket.kind !== 'overdue')
    ? { v: r.parts.due, kind: 'due', text: dueText } : null;
  const agentSeg = r.parts.agent > 0 ? { v: r.parts.agent, kind: 'agent', text: '待确认' } : null;
  const statusSeg = r.parts.status > 0 ? { v: r.parts.status, kind: 'ongoing', text: '进行中' } : null;
  let segs;
  if (overdueSeg){
    segs = [overdueSeg, repeatSeg || agentSeg || statusSeg].filter(Boolean);
  } else if (repeatSeg){
    const first = agentSeg || statusSeg;
    segs = first ? [first, repeatSeg] : [repeatSeg];
  } else {
    const ranked = [dueSeg, agentSeg, statusSeg].filter(Boolean).sort((a, b) => b.v - a.v);
    if (!ranked.length){
      return r.parts.urgentSubtask > 0
        ? { text: '子任务紧急', kind: highPri ? 'priority' : 'subtask' } : null;
    }
    if (highPri){
      /* 高优先腾出的一段给次要理由；属性段在前、到期段在后 */
      segs = ranked.slice(0, 2);
      if (segs.length === 2 && segs[0].kind === 'due') segs.reverse();
    } else {
      const top = ranked[0];
      segs = (top.kind !== 'due' && dueSeg) ? [top, dueSeg] : [top];
    }
  }
  segs = segs.slice(0, 2);
  const kindSeg = segs.slice().sort((a, b) => b.v - a.v)[0];
  const kind = overdueSeg ? 'overdue' : highPri ? 'priority' : kindSeg.kind;
  return { text: segs.map(s => s.text).join(' · '), kind };
}

/* 智能评分配置合并（纯函数，可单测）：saved 为 null/损坏时返回默认深拷贝 */
function mergeSmartScore(saved){
  const d = cloneSmartScore();
  if (!saved || typeof saved !== 'object') return d;
  const num = (v, fb, lo, hi) => {
    const n = +v;
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fb;
  };
  d.threshold = num(saved.threshold, d.threshold, 0, 100);
  d.maxShown = Math.round(num(saved.maxShown, d.maxShown, 1, 20));
  if (saved.weights && typeof saved.weights === 'object'){
    for (const k of Object.keys(d.weights)){
      if (saved.weights[k] && typeof saved.weights[k] === 'object'){
        d.weights[k] = Object.assign({}, d.weights[k], saved.weights[k]);
      }
    }
    /* 顶层单值权重（createdToday / agentAwaitingReview / urgentSubtask） */
    for (const k of ['createdToday', 'agentAwaitingReview', 'urgentSubtask']){
      if (typeof saved.weights[k] === 'number') d.weights[k] = saved.weights[k];
    }
  }
  /* 权重数值消毒：旧代码只合并、不校验——存里一旦混进字符串/NaN，
     scoreTask 算出 NaN，`NaN >= threshold` 为 false，该任务会无声地
     从智能列表消失。非法值回落默认，并钳到 0–200。 */
  for (const k of Object.keys(d.weights)){
    const w = d.weights[k];
    if (w && typeof w === 'object'){
      for (const sk of Object.keys(w)){
        w[sk] = num(w[sk], SMART_SCORE_DEFAULTS.weights[k][sk], 0, 200);
      }
    }
  }
  for (const k of ['createdToday', 'agentAwaitingReview', 'urgentSubtask']){
    d.weights[k] = num(d.weights[k], SMART_SCORE_DEFAULTS.weights[k], 0, 200);
  }
  if (Array.isArray(saved.boostWindows) && saved.boostWindows.length){
    d.boostWindows = saved.boostWindows.filter(w => w && _winMinutes(w.start) != null && _winMinutes(w.end) != null)
      .map(w => ({ start: w.start, end: w.end, cap: num(w.cap, 0, 0, 100), floor: num(w.floor, 0, 0, 100) }));
    if (!d.boostWindows.length) d.boostWindows = cloneSmartScore().boostWindows;
  }
  if (saved.noveltyBoost && typeof saved.noveltyBoost === 'object'){
    d.noveltyBoost = Object.assign({}, d.noveltyBoost, saved.noveltyBoost);
  }
  if (saved.tieBreak && typeof saved.tieBreak === 'object'){
    d.tieBreak = Object.assign({}, d.tieBreak, saved.tieBreak);
    d.tieBreak.max = num(d.tieBreak.max, 0.99, 0, 1);
  }
  return d;
}

/* 新鲜度加成（纯函数）：看最近一个已有任务的 createdAt（最大值）。
   间隔 >7 天存 gap7dBonus（默认 25），>48 小时存 gap48hBonus（默认 15），
   没有已有任务不加；只在创建当天计入分数（scoreTask 里随“今天创建”过期）。
   原逻辑在 index.html 的 addTask 里，抽到这里与打分同 owner，行为不变。 */
function computeNoveltyBonus(tasksArg, cfg, nowMs){
  const c = cfg || SMART_SCORE_DEFAULTS;
  const now = nowMs == null ? Date.now() : nowMs;
  if (!(c.noveltyBoost && c.noveltyBoost.enabled && tasksArg && tasksArg.length)) return 0;
  let lastCreated = 0;
  for (const t of tasksArg){
    const c = Number(t.createdAt) || 0;
    if (c > lastCreated) lastCreated = c;
  }
  if (!(lastCreated > 0)) return 0;
  const gap = now - lastCreated;
  if (gap > 7 * 86400000) return c.noveltyBoost.gap7dBonus || 25;
  if (gap > 48 * 3600000) return c.noveltyBoost.gap48hBonus || 15;
  return 0;
}

/* Node 检查入口（scripts/check-smart-score.mjs）：浏览器里无 module，
   只挂 window.NexySmartScore；页面旧调用仍走上面的全局函数名。 */
const NexySmartScore = {
  SMART_SCORE_DEFAULTS, cloneSmartScore, smartScoreCfg, mergeSmartScore,
  scoreTask, smartTasks, smartCat, smartReason, smartReasonInfo, urgentSub, dueBucket,
  computeNoveltyBonus, _winMinutes
};
if (typeof window !== 'undefined') window.NexySmartScore = NexySmartScore;
if (typeof module !== 'undefined' && module.exports) module.exports = NexySmartScore;

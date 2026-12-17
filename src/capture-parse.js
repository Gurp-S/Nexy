/* ============================================================
   Nexy 一句话捕获解析 + 提醒判断纯逻辑（0.5.7）
   零依赖、不碰 DOM。规则解析，不做语义/AI：
   日期 今天/明天/后天/大后天/周X/下周X/X号/X月X号；
   时间 下午3点/15:00/晚上8点半/中午12点；
   优先级 高优先级/紧急/重要/中优先级/低优先级/不急；
   分组 #分组名（匹配已有分组才算，匹配不上原样留在标题）；
   重复 每天/每日/每周/每月（可与周X/X号组合定锚点日）。
   解析不了就原样进收件箱，绝不惩罚：标题去掉已解析片段，
   若去掉后标题为空，整句按原样作标题、不应用任何解析。
   解析出时间时，remindAt 默认 = 该时刻（详情可改/关）；
   只解析出日期不设提醒（可在详情选“到期当天9点”等）。
   ============================================================ */

function _capISO(d){
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
function _capAddDays(base, days){
  const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + days);
  return d;
}
function _capFmtTime(h, m){
  const p = n => String(n).padStart(2, '0');
  return p(h) + ':' + p(m);
}

/* 解析一句话。groups: [{id,name}]；nowMs 固定时间便于测试；
   exclude: Set/array of kinds ('date'|'time'|'priority'|'group')
   —— 用户点掉预览标签后，该类不再解析、片段留在标题里。 */
function parseCapture(text, groups, nowMs, exclude){
  const raw = String(text == null ? '' : text);
  const now = new Date(nowMs == null ? Date.now() : nowMs);
  const skip = new Set(exclude || []);
  const spans = []; /* {start,end,kind} 已解析片段，标题里去掉 */
  const chips = [];
  let dueDate = null;      /* Date（本地零点） */
  let time = null;         /* {h,m} */
  let priority = null;     /* 1高 2中 3低 */
  let gid = null;
  let repeat = '';         /* '' | daily | weekly | monthly */

  const claim = (m, kind) => { spans.push({ start: m.index, end: m.index + m[0].length, kind }); };

  /* ---------- 分组 #分组名 ---------- */
  if (!skip.has('group') && Array.isArray(groups)){
    const re = /#([^\s#，。；;]+)/g;
    let m;
    while ((m = re.exec(raw)) !== null){
      const token = m[1];
      const g = groups.find(x => x && x.name === token)
        || groups.find(x => x && x.name && (x.name.startsWith(token) || token.startsWith(x.name)));
      if (g){
        gid = g.id;
        claim(m, 'group');
        chips.push({ kind: 'group', label: '#' + g.name });
        break;
      }
      /* 匹配不上：不 claim，原样留在标题，继续找下一个 # */
    }
  }

  /* ---------- 重复（先于日期 claim：每周一/每月1号里重复词与锚点日重叠，
     标题组装的片段合并会一并去掉；锚点日仍由下面日期规则解析） ---------- */
  if (!skip.has('repeat')){
    const m = raw.match(/每天|每日|每周|每月/);
    if (m){
      repeat = m[0] === '每周' ? 'weekly' : m[0] === '每月' ? 'monthly' : 'daily';
      claim(m, 'repeat');
      chips.push({ kind: 'repeat', label: repeatLabel(repeat) });
    }
  }

  /* ---------- 日期 ---------- */
  if (!skip.has('date')){
    let m;
    if ((m = raw.match(/大后天|后天|明天|明晚|今天|今晚/))){
      const word = m[0];
      const add = word === '大后天' ? 3 : word === '后天' ? 2
        : (word === '明天' || word === '明晚') ? 1 : 0;
      dueDate = _capAddDays(now, add);
      claim(m, 'date');
      chips.push({ kind: 'date', label: word === '明晚' ? '明天' : word === '今晚' ? '今天' : word });
      /* 今晚/明晚自带晚间语义：没写具体时间时不擅自定点，只定日期 */
    } else if ((m = raw.match(/(下周|下星期|下礼拜|本周|这周|周|星期|礼拜)([一二三四五六日天])/))){
      const target = '日一二三四五六'.indexOf(m[2] === '天' ? '日' : m[2]); /* 0=周日 */
      const todayDow = now.getDay();
      let add;
      if (m[1].startsWith('下')){
        /* 下周X：先到下周一，再偏移到目标日 */
        const toNextMonday = ((8 - ((todayDow + 6) % 7 + 1)) % 7) || 7;
        const targetFromMonday = (target + 6) % 7; /* 周一=0 */
        add = toNextMonday + targetFromMonday;
      } else {
        add = (target - todayDow + 7) % 7; /* 本周X：含今天的最近一次 */
      }
      dueDate = _capAddDays(now, add);
      claim(m, 'date');
      chips.push({ kind: 'date', label: (m[1].startsWith('下') ? '下周' : '周') + m[2] });
    } else if ((m = raw.match(/(\d{1,2})月(\d{1,2})[号日]/))){
      const mo = +m[1], day = +m[2];
      if (mo >= 1 && mo <= 12 && day >= 1 && day <= 31){
        let d = new Date(now.getFullYear(), mo - 1, day);
        if (d.getMonth() !== mo - 1) d = null; /* 2月30号之类无效日期不解析 */
        if (d){
          if (_capISO(d) < _capISO(now)) d = new Date(now.getFullYear() + 1, mo - 1, day);
          dueDate = d;
          claim(m, 'date');
          chips.push({ kind: 'date', label: mo + '月' + day + '号' });
        }
      }
    } else if ((m = raw.match(/(?:下个月|下月)(\d{1,2})[号日]/))){
      const day = +m[1];
      const d = new Date(now.getFullYear(), now.getMonth() + 1, day);
      if (day >= 1 && day <= 31 && d.getDate() === day){
        dueDate = d;
        claim(m, 'date');
        chips.push({ kind: 'date', label: '下月' + day + '号' });
      }
    } else if ((m = raw.match(/(?<!\d)(\d{1,2})号(?!\d)/))){
      const day = +m[1];
      if (day >= 1 && day <= 31){
        let d = new Date(now.getFullYear(), now.getMonth(), day);
        if (d.getDate() !== day || _capISO(d) < _capISO(now)){
          d = new Date(now.getFullYear(), now.getMonth() + 1, day);
        }
        if (d.getDate() === day){
          dueDate = d;
          claim(m, 'date');
          chips.push({ kind: 'date', label: day + '号' });
        }
      }
    }
  }

  /* ---------- 时间 ---------- */
  if (!skip.has('time')){
    let m;
    const periodAdjust = (period, h) => {
      if (!period) return h;
      if (/下午|晚上|傍晚|今晚|明晚/.test(period)) return h < 12 ? h + 12 : h;
      if (/中午/.test(period)) return h < 11 ? h + 12 : h; /* 中午1点=13，中午12点=12 */
      if (/凌晨/.test(period)) return h === 12 ? 0 : h;
      return h; /* 上午/早上原样 */
    };
    if ((m = raw.match(/(上午|早上|中午|下午|傍晚|晚上|今晚|明晚|凌晨)?\s*(\d{1,2})[:：](\d{2})/))){
      const h = periodAdjust(m[1], +m[2]), mi = +m[3];
      if (h <= 23 && mi <= 59){
        time = { h, m: mi };
        claim(m, 'time');
        chips.push({ kind: 'time', label: _capFmtTime(h, mi) });
      }
    } else if ((m = raw.match(/(上午|早上|中午|下午|傍晚|晚上|今晚|明晚|凌晨)\s*(\d{1,2})点(半|(\d{1,2})分?)?/))
      || (m = raw.match(/(?<!\d)(\d{1,2})点(半|(\d{1,2})分)/))){
      /* 带时段词的“3点”可解析；裸“3点”太歧义（凌晨还是下午），
         只认裸“3点半/3点20分”这种明确写了分钟的，原样取小时，
         预览标签会显示出来，错了点掉即可。 */
      const period = m.length > 4 ? m[1] : null;
      const hourRaw = +(m.length > 4 ? m[2] : m[1]);
      const minPart = m.length > 4 ? m[3] : m[2];
      const minNum = m.length > 4 ? m[4] : m[3];
      const h = periodAdjust(period, hourRaw);
      const mi = minPart === '半' ? 30 : (minNum ? +minNum : 0);
      if (h <= 23 && mi <= 59){
        time = { h, m: mi };
        claim(m, 'time');
        chips.push({ kind: 'time', label: _capFmtTime(h, mi) });
      }
    }
  }

  /* ---------- 优先级（克制词表，先低后高，避免“不紧急”命中“紧急”） ---------- */
  if (!skip.has('priority')){
    let m;
    if ((m = raw.match(/低优先级|优先级低|低优先|不紧急|不急/))){
      priority = 3; claim(m, 'priority');
      chips.push({ kind: 'priority', label: '低优先级' });
    } else if ((m = raw.match(/高优先级|优先级高|高优先|紧急|很急|重要/))){
      priority = 1; claim(m, 'priority');
      chips.push({ kind: 'priority', label: '高优先级' });
    } else if ((m = raw.match(/中优先级|优先级中|中优先/))){
      priority = 2; claim(m, 'priority');
      chips.push({ kind: 'priority', label: '中优先级' });
    }
  }

  /* ---------- 组装标题：去掉已解析片段 ---------- */
  let title = raw;
  if (spans.length){
    spans.sort((a, b) => a.start - b.start);
    let out = '', last = 0;
    for (const s of spans){
      if (s.start < last){ last = Math.max(last, s.end); continue; } /* 重叠片段合并（如“今晚8点”日期与时间重叠） */
      out += raw.slice(last, s.start) + ' ';
      last = s.end;
    }
    out += raw.slice(last);
    title = out.replace(/\s+/g, ' ').replace(/^[\s,，。；;、]+|[\s,，。；;、]+$/g, '').trim();
  }
  if (!title){
    /* 整句都是解析片段（如只打“明天”）：原样作标题，不应用解析 */
    return { title: raw.trim(), due: '', time: '', remindAt: 0, priority: null, gid: null, repeat: '', chips: [] };
  }

  /* ---------- due / remindAt ---------- */
  let due = '', remindAt = 0;
  if (time && !dueDate){
    /* 只写时间：今天还没过就今天，过了算明天 */
    const cand = new Date(now.getFullYear(), now.getMonth(), now.getDate(), time.h, time.m);
    dueDate = cand.getTime() > now.getTime() ? _capAddDays(now, 0) : _capAddDays(now, 1);
    if (!chips.some(c => c.kind === 'date')){
      chips.unshift({ kind: 'date', label: _capISO(dueDate) === _capISO(now) ? '今天' : '明天' });
    }
  }
  if (repeat && !dueDate) dueDate = _capAddDays(now, 0); /* 重复无锚点：今天起算 */
  if (repeat && dueDate) repeat = encodeMonthlyRepeat(repeat, dueDate.getDate());
  if (dueDate){
    due = _capISO(dueDate);
    if (time){
      remindAt = new Date(dueDate.getFullYear(), dueDate.getMonth(), dueDate.getDate(), time.h, time.m).getTime();
    }
  }
  /* chip 顺序固定：日期、时间、优先级、分组 */
  const order = { date: 0, time: 1, priority: 2, repeat: 3, group: 4 };
  chips.sort((a, b) => order[a.kind] - order[b.kind]);

  return {
    title, due,
    time: time ? _capFmtTime(time.h, time.m) : '',
    remindAt, priority, gid, repeat, chips,
  };
}

/* ---------- 重复任务（RRULE 子集） ----------
   repeat 取值：'' 不重复；base = daily | weekly | weekly:1,3,5（ISO 周一=1..周日=7）
   | monthly | monthly:29/30/31（锚日，仅 ≥29 编码，防月末钳制后锚日丢失：
   1/31 -> 2/28 -> 3/31，而不是 3/28）；
   前缀 done: 表示按“完成日”锚定（默认按原截止日 due 锚定）。
   完成当前条进归档、生成下一条：下次日期按锚点推一档；
   默认锚定逾期多轮直接跳到下一个未来日期（>今天）不补账；完成后锚定从今天起算。
   无 due 以今天为锚。 */
const REPEAT_OPTIONS = [
  { key: '', label: '无' },
  { key: 'daily', label: '每天' },
  { key: 'weekly:1,2,3,4,5', label: '工作日' },
  { key: 'weekly', label: '每周' },
  { key: 'monthly', label: '每月' },
  { key: 'done:daily', label: '每天·完成后' },
  { key: 'done:weekly', label: '每周·完成后' },
  { key: 'done:monthly', label: '每月·完成后' },
];
const _WD_CN = '一二三四五六日';
function repeatParts(v){
  let s = typeof v === 'string' ? v.trim() : '';
  let done = false;
  if (s.startsWith('done:')){ done = true; s = s.slice(5); }
  const m = /^(daily|weekly|monthly)(?::([0-9,]+))?$/.exec(s);
  if (!m) return null;
  const base = m[1];
  let days = null, anchor = 0;
  if (m[2] != null){
    if (base === 'weekly'){
      days = [...new Set(m[2].split(',').map(Number))].sort((a, b) => a - b);
      if (!days.length || days.some(d => !(d >= 1 && d <= 7))) return null;
    } else if (base === 'monthly'){
      anchor = Number(m[2]);
      if (!Number.isInteger(anchor) || anchor < 1 || anchor > 31) return null;
      if (anchor < 29) anchor = 0; /* ≥29 才编码：小锚日归 plain monthly */
    } else return null;
  }
  return { done, base, days, anchor };
}
function normalizeRepeat(v){
  const p = repeatParts(v);
  if (!p) return '';
  return (p.done ? 'done:' : '') + p.base
    + (p.days ? ':' + p.days.join(',') : '')
    + (p.anchor ? ':' + p.anchor : '');
}
/* 按锚日编码 monthly：anchorDay≥29 编 monthly:29/30/31，否则 plain monthly；
   非 monthly 原样规范化。生成下一条/改 due/捕获解析共用。 */
function encodeMonthlyRepeat(repeat, anchorDay){
  const p = repeatParts(repeat);
  if (!p) return '';
  if (p.base !== 'monthly') return normalizeRepeat(repeat);
  const anchor = Math.floor(Number(anchorDay)) || 0;
  return (p.done ? 'done:' : '') + 'monthly' + (anchor >= 29 && anchor <= 31 ? ':' + anchor : '');
}
function repeatLabel(v){
  if (!v) return '无';
  const p = repeatParts(v);
  if (!p) return '无';
  let base;
  if (p.base === 'daily') base = '每天';
  else if (p.base === 'monthly') base = '每月';
  else if (!p.days) base = '每周';
  else if (p.days.join(',') === '1,2,3,4,5') base = '工作日';
  else if (p.days.length === 1) base = '每周' + _WD_CN[p.days[0] - 1];
  else base = '每周' + p.days.map(d => _WD_CN[d - 1]).join('/');
  return p.done ? base + '·完成后' : base;
}
function stepRepeat(v, dir, wrap){
  const cur = normalizeRepeat(v);
  /* monthly:29/30/31 不在选项表里：按 monthly 档步进，不跳回无 */
  const p = repeatParts(cur);
  const optKey = p && p.base === 'monthly' ? (p.done ? 'done:monthly' : 'monthly') : cur;
  const i = REPEAT_OPTIONS.findIndex(x => x.key === optKey);
  let j = i + (dir > 0 ? 1 : -1);
  if (j >= REPEAT_OPTIONS.length) j = wrap ? 0 : REPEAT_OPTIONS.length - 1;
  if (j < 0) j = wrap ? REPEAT_OPTIONS.length - 1 : 0;
  return REPEAT_OPTIONS[j].key;
}
function _repeatAdvance(d, p){
  const n = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  if (p.base === 'daily'){ n.setDate(n.getDate() + 1); return n; }
  if (p.base === 'weekly'){
    if (p.days){
      for (let i = 1; i <= 7; i++){
        const t = new Date(n.getFullYear(), n.getMonth(), n.getDate() + i);
        const iso = t.getDay() === 0 ? 7 : t.getDay();
        if (p.days.includes(iso)) return t;
      }
    }
    n.setDate(n.getDate() + 7); return n;
  }
  const day = p.anchor || n.getDate(); /* 编码锚日优先：2/28 仍记得锚 31 */
  n.setDate(1); n.setMonth(n.getMonth() + 1);
  const last = new Date(n.getFullYear(), n.getMonth() + 1, 0).getDate();
  n.setDate(Math.min(day, last)); /* 月末钳制：1/31 -> 2/28 -> 3/31 */
  return n;
}
function nextRepeatDue(due, repeat, todayISO){
  const p = repeatParts(repeat);
  if (!p) return '';
  const parse = iso => {
    const a = String(iso || '').split('-').map(Number);
    return a.length === 3 && a.every(Number.isFinite) ? new Date(a[0], a[1] - 1, a[2]) : null;
  };
  const today = parse(todayISO) || _capAddDays(new Date(), 0);
  let cand = _repeatAdvance(p.done ? today : (parse(due) || today), p);
  while (_capISO(cand) <= _capISO(today)) cand = _repeatAdvance(cand, p);
  return _capISO(cand);
}

/* ---------- 提醒判断 ---------- */
/* 过期规则：到点弹一次；重启/关机错过后，过期 24 小时内补弹，
   超过 24 小时静默过期（标记已处理，不再弹）。完成/删除不弹。
   暂缓（snoozeUntil）：有效触发 = max(remindAt, 暂缓结束日 9:00)，
   暂缓期间不弹，24 小时宽限从暂缓结束（有效触发）起算，
   不再因暂缓跨过原提醒时刻而被静默过期吞掉。 */
const REMIND_GRACE_MS = 24 * 3600 * 1000;
function snoozeEndAt(task){
  const v = task && task.snoozeUntil;
  if (!v || typeof v !== 'string') return 0;
  const p = v.split('-').map(Number);
  if (p.length !== 3 || !p.every(Number.isFinite)) return 0;
  const d = new Date(p[0], p[1] - 1, p[2], 9, 0);
  return (d.getFullYear() === p[0] && d.getMonth() === p[1] - 1 && d.getDate() === p[2])
    ? d.getTime() : 0;
}
function effectiveRemindAt(task){
  const at = Number(task && task.remindAt) || 0;
  if (!(at > 0)) return 0; /* 无提醒不因暂缓凭空生成提醒 */
  return Math.max(at, snoozeEndAt(task));
}
function reminderDecision(task, nowMs){
  if (!task || task.done) return 'none';
  const at = effectiveRemindAt(task);
  if (!at) return 'none';
  if (Number(task.remindedAt) > 0) return 'none'; /* 已弹过，只弹一次 */
  const now = nowMs == null ? Date.now() : nowMs;
  if (at > now) return 'wait';
  if (now - at <= REMIND_GRACE_MS) return 'fire';
  return 'expire';
}
/* 重复生成下一条的提醒时刻：保留原提前量（相对 due 当天 9:00）；
   提前量 ≥ 周期时下一次提醒会算到过去（生成即弹/即过期），
   clamp 到未来：钳到下次到期当天 9:00（提前量钳为距到期时长）。 */
function nextRemindAt(task, nextDue, nowMs){
  const at = Number(task && task.remindAt) || 0;
  if (!(at > 0) || !nextDue) return 0;
  const now = nowMs == null ? Date.now() : nowMs;
  const lead = remindBaseAt(task.due, now) - at;
  const base = remindBaseAt(nextDue, now);
  const cand = base - lead;
  return cand > now ? cand : Math.max(base, now + 1);
}

/* 详情提醒预设（2026-12-12 用户定）：提前量档位，相对截止时刻；
   due 是日期（无时刻），约定“截止时刻”= 到期当天 9:00，
   无 due 时相对当天 9:00。1月按日历月回退（月末钳制）。
   不再有自定义时间输入；旧的自定义/捕获具体时刻 remindAt
   识别为 'custom' 仅作显示与步进起点，不丢数据。 */
const REMIND_PRESETS = [
  { key: 'none', label: '无', ms: 0 },
  { key: '10m', label: '10分钟', ms: 10 * 60 * 1000 },
  { key: '30m', label: '30分钟', ms: 30 * 60 * 1000 },
  { key: '1h', label: '1小时', ms: 3600 * 1000 },
  { key: '2h', label: '2小时', ms: 2 * 3600 * 1000 },
  { key: '4h', label: '4小时', ms: 4 * 3600 * 1000 },
  { key: '8h', label: '8小时', ms: 8 * 3600 * 1000 },
  { key: '1d', label: '1天', ms: 24 * 3600 * 1000 },
  { key: '2d', label: '2天', ms: 2 * 24 * 3600 * 1000 },
  { key: '3d', label: '3天', ms: 3 * 24 * 3600 * 1000 },
  { key: '4d', label: '4天', ms: 4 * 24 * 3600 * 1000 },
  { key: '5d', label: '5天', ms: 5 * 24 * 3600 * 1000 },
  { key: '6d', label: '6天', ms: 6 * 24 * 3600 * 1000 },
  { key: '1w', label: '1周', ms: 7 * 24 * 3600 * 1000 },
  { key: '2w', label: '2周', ms: 14 * 24 * 3600 * 1000 },
  { key: '3w', label: '3周', ms: 21 * 24 * 3600 * 1000 },
  { key: '1mo', label: '1月', months: 1 },
];
function remindBaseAt(due, nowMs){
  if (due && typeof due === 'string'){
    const p = due.split('-').map(Number);
    if (p.length === 3 && p.every(n => Number.isFinite(n))){
      return new Date(p[0], p[1] - 1, p[2], 9, 0).getTime();
    }
  }
  const now = new Date(nowMs == null ? Date.now() : nowMs);
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 0).getTime();
}
function presetRemindAt(due, key, nowMs){
  const preset = REMIND_PRESETS.find(x => x.key === key);
  if (!preset || preset.key === 'none') return 0;
  const base = remindBaseAt(due, nowMs);
  if (preset.months){
    const d = new Date(base), day = d.getDate();
    d.setDate(1); d.setMonth(d.getMonth() - preset.months);
    const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    d.setDate(Math.min(day, last));
    return d.getTime();
  }
  return base - preset.ms;
}
/* 当前 remindAt 对应哪个预设档（精确匹配）；对不上 = 'custom'（旧数据） */
function remindPresetOf(task, nowMs){
  const at = Number(task && task.remindAt) || 0;
  if (!at) return 'none';
  for (const preset of REMIND_PRESETS){
    if (preset.key !== 'none' && at === presetRemindAt(task.due, preset.key, nowMs)){
      return preset.key;
    }
  }
  return 'custom';
}
/* 步进一档：dir>0 提前量变大（下一档），dir<0 变小。
   滚轮不回绕（到头钳制，避免从 1月 跳回无）；点击 wrap 时末档回无。
   custom 起点按当前提前量找相邻档。 */
function stepRemindPreset(task, dir, wrap, nowMs){
  const cur = remindPresetOf(task, nowMs);
  if (cur !== 'custom'){
    const i = REMIND_PRESETS.findIndex(x => x.key === cur);
    let j = i + (dir > 0 ? 1 : -1);
    if (j >= REMIND_PRESETS.length) j = wrap ? 0 : REMIND_PRESETS.length - 1;
    if (j < 0) j = wrap ? REMIND_PRESETS.length - 1 : 0;
    return REMIND_PRESETS[j].key;
  }
  const lead = remindBaseAt(task.due, nowMs) - (Number(task.remindAt) || 0);
  const leads = REMIND_PRESETS.map(x => x.key === 'none' ? 0
    : remindBaseAt(task.due, nowMs) - presetRemindAt(task.due, x.key, nowMs));
  if (dir > 0){
    const j = leads.findIndex(ms => ms > lead);
    return REMIND_PRESETS[j < 0 ? (wrap ? 0 : REMIND_PRESETS.length - 1) : j].key;
  }
  let j = -1;
  leads.forEach((ms, i) => { if (ms < lead) j = i; });
  return REMIND_PRESETS[j < 0 ? 0 : j].key;
}

const NexyCapture = { parseCapture, reminderDecision, presetRemindAt, remindPresetOf, stepRemindPreset, remindBaseAt, REMIND_PRESETS, REMIND_GRACE_MS, REPEAT_OPTIONS, normalizeRepeat, repeatLabel, stepRepeat, nextRepeatDue, repeatParts, encodeMonthlyRepeat, effectiveRemindAt, snoozeEndAt, nextRemindAt };
if (typeof window !== 'undefined') window.NexyCapture = NexyCapture;
if (typeof module !== 'undefined' && module.exports) module.exports = NexyCapture;

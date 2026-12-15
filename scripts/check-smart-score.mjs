#!/usr/bin/env node
// Nexy 智能打分纯函数检查（零依赖，固定时间，不依赖真实时钟）。
// 用法：npm run check:smart
//       node scripts/check-smart-score.mjs --root DIR  # 检查另一份副本（注入验证）
import { createRequire } from 'node:module';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const rootIdx = args.indexOf('--root');
const ROOT = rootIdx >= 0
  ? resolve(args[rootIdx + 1])
  : resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const S = require(join(ROOT, 'src/smart-score.js'));

let checks = 0;
const failures = [];
function eq(actual, want, label) {
  checks++;
  if (actual !== want) failures.push(`${label}：期望 ${want}，实际 ${actual}`);
}
function near(actual, want, label) {
  checks++;
  if (!(Math.abs(actual - want) < 1e-9)) failures.push(`${label}：期望 ${want}，实际 ${actual}`);
}
function ok(cond, label) { checks++; if (!cond) failures.push(label); }

// 固定“现在”：本地时间构造，避免时区把日期算偏。
const at = (h, min = 0, s = 0, ms = 0) => new Date(2026, 11, 11, h, min, s, ms).getTime();
const NOW = at(10);                       // 2026-12-11 10:00，无时段加成
const OLD = new Date(2026, 10, 1, 9, 0, 0, 0).getTime(); // 非今天创建
const base = over => Object.assign({
  id: 't', title: 'x', status: 'pending', done: false, priority: 0,
  due: '', views: 0, createdAt: OLD, source: 'user', subtasks: [], noveltyBonus: 0,
}, over);
const cfg = S.cloneSmartScore();

// 默认值与晚间 cap（用户 2026-12-11 10:04 已确认 cap 20）
eq(cfg.threshold, 20, '默认 threshold');
eq(cfg.maxShown, 10, '默认 maxShown');
eq(cfg.boostWindows[2].start, '20:00', '晚间窗口 start');
eq(cfg.boostWindows[2].cap, 20, '晚间窗口 cap');

// 已完成 0 分（哪怕高优先级 + 今天到期）
eq(S.scoreTask(base({ done: true, priority: 1, due: '2026-12-11' }), cfg, NOW).score, 0,
  '已完成应 0 分');

// 优先级 / 到期分量（10:00 无时段加成）
eq(S.scoreTask(base({ priority: 1 }), cfg, NOW).parts.priority, 40, '高优先级 40');
eq(S.scoreTask(base({ priority: 2 }), cfg, NOW).parts.priority, 15, '中优先级 15');
eq(S.scoreTask(base({ priority: 3 }), cfg, NOW).parts.priority, 0, '低优先级 0');
eq(S.scoreTask(base({ due: '2026-12-09' }), cfg, NOW).parts.due, 40, '逾期 2 天 35+5');
eq(S.scoreTask(base({ due: '2026-11-01' }), cfg, NOW).parts.due, 60, '逾期封顶 60');
eq(S.scoreTask(base({ due: '2026-12-11' }), cfg, NOW).parts.due, 30, '今天到期 30');
eq(S.scoreTask(base({ due: '2026-12-12' }), cfg, NOW).parts.due, 20, '明天到期 20');
eq(S.scoreTask(base({ due: '2026-12-14' }), cfg, NOW).parts.due, 5, '3 天内 5');
eq(S.scoreTask(base({ status: 'ongoing' }), cfg, NOW).parts.status, 20, '进行中 20');
eq(S.scoreTask(base({ views: 4 }), cfg, NOW).parts.views, 10, 'views 超 2 次后每次 +5');
eq(S.scoreTask(base({ views: 99 }), cfg, NOW).parts.views, 25, 'views 封顶 25');
eq(S.scoreTask(base({ source: 'agent' }), cfg, NOW).parts.agent, 25, 'Agent 待审 25');
eq(S.scoreTask(base({
  subtasks: [{ id: 's', title: 's', done: false, due: '2026-12-11', priority: 2 }],
}), cfg, NOW).parts.urgentSubtask, 20, '紧急子任务 20');

// 晚间窗口：20:30 在 floor 16 → cap 20 的中点 = 18，且不超 cap；
// 3 天内那档不享受时段加成。
const evening = S.scoreTask(base({ due: '2026-12-11' }), cfg, at(20, 30));
near(evening.parts.boost, 18, '晚间 20:30 加成中点 18');
ok(evening.parts.boost <= 20, '晚间加成不超 cap 20');
eq(S.scoreTask(base({ due: '2026-12-14' }), cfg, at(20, 30)).parts.boost, 0,
  '3 天内不享受时段加成');

// 阈值过滤 + 最多 10 条 + 降序
const many = Array.from({ length: 15 }, (_, i) =>
  base({ id: 'h' + i, title: 'h' + i, priority: 1, createdAt: OLD + i }));
const top = S.smartTasks(many, cfg, NOW, { log: false });
eq(top.length, 10, 'smartTasks 最多 10 条');
const below = S.smartTasks([base({ priority: 2 }), base({ priority: 3 })], cfg, NOW, { log: false });
eq(below.length, 0, '低于阈值 20 不进智能列表');
const mixed = S.smartTasks([
  base({ id: 'a', title: 'a', priority: 2, due: '2026-12-12' }), // 15+20=35
  base({ id: 'b', title: 'b', priority: 1 }),                      // 40
], cfg, NOW, { log: false });
eq(mixed.map(t => t.id).join(','), 'b,a', 'smartTasks 按分数降序');

// 新鲜度：间隔计算 + 只在创建当天计入
eq(S.computeNoveltyBonus([base({ createdAt: NOW - 49 * 3600000 })], cfg, NOW), 15,
  '间隔 >48h 新鲜度 15');
eq(S.computeNoveltyBonus([base({ createdAt: NOW - 8 * 86400000 })], cfg, NOW), 25,
  '间隔 >7d 新鲜度 25');
eq(S.computeNoveltyBonus([base({ createdAt: NOW - 3600000 })], cfg, NOW), 0,
  '间隔 1h 无新鲜度');
eq(S.computeNoveltyBonus([], cfg, NOW), 0, '无已有任务无新鲜度');
const todayCreated = new Date(2026, 11, 11, 9, 0, 0, 123).getTime();
eq(S.scoreTask(base({ createdAt: todayCreated, noveltyBonus: 25 }), cfg, NOW).parts.novelty, 25,
  '创建当天计入新鲜度');
eq(S.scoreTask(base({ createdAt: todayCreated, noveltyBonus: 25 }), cfg, NOW).parts.createdToday, 20,
  '今天创建 20');
eq(S.scoreTask(base({
  createdAt: new Date(2026, 11, 10, 9).getTime(), noveltyBonus: 25,
}), cfg, NOW).parts.novelty, 0, '非创建当天不计新鲜度');

// 平局决胜：createdAt 派生、稳定、钳到 0.99
const tie = base({ priority: 1, createdAt: todayCreated });
near(S.scoreTask(tie, cfg, NOW).parts.tieBreak, 0.123, '平局决胜 (createdAt%1000)/1000');
eq(S.scoreTask(tie, cfg, NOW).score, S.scoreTask(tie, cfg, NOW).score, '平局决胜多次计算稳定');
near(S.scoreTask(base({ createdAt: new Date(2026, 11, 11, 9, 0, 0, 999).getTime() }), cfg, NOW)
  .parts.tieBreak, 0.99, '平局决胜钳到 0.99');

// 配置合并与显式 settings 入口
eq(S.smartScoreCfg({ smartScore: cfg }), cfg, 'smartScoreCfg 显式传 settings');
eq(S.smartScoreCfg({}), S.SMART_SCORE_DEFAULTS, 'smartScoreCfg 缺失回退默认');
const merged = S.mergeSmartScore({ threshold: 'x', weights: { priority: { high: NaN } } });
eq(merged.threshold, 20, 'mergeSmartScore 非法 threshold 回退默认');
eq(merged.weights.priority.high, 40, 'mergeSmartScore 非法权重回退默认');
eq(merged.boostWindows[2].cap, 20, 'mergeSmartScore 保留晚间 cap 20');
const clone = S.cloneSmartScore();
clone.threshold = 99;
eq(S.SMART_SCORE_DEFAULTS.threshold, 20, 'cloneSmartScore 深拷贝不污染默认');

// 0.5.6 原因标签：贡献最大项、并列顺序、未达阈值/已完成为 null
eq(S.smartReason(base({ due: '2026-12-09', priority: 2 }), cfg, NOW), '逾期2天',
  '原因：逾期贡献最大');
eq(S.smartReason(base({ due: '2026-12-11' }), cfg, NOW), '今天', '原因：今天到期');
eq(S.smartReason(base({ due: '2026-12-12', priority: 2 }), cfg, NOW), '明天',
  '原因：明天到期 20 > 中优先级 15');
eq(S.smartReason(base({ priority: 1, due: '2026-12-11' }), cfg, NOW), '今天',
  '原因：高优先不进文字（点已表达），只留今天到期');
eq(S.smartReason(base({ priority: 1 }), cfg, NOW), null,
  '原因：只有高优先无其他理由不显示');
eq(S.smartReason(base({ status: 'ongoing', priority: 2 }), cfg, NOW), '进行中',
  '原因：进行中 20 > 中优先级 15');
eq(S.smartReason(base({ source: 'agent', priority: 2 }), cfg, NOW), '待确认',
  '原因：Agent 待确认 25 最大');
eq(S.smartReason(base({ priority: 2, subtasks: [{ id: 's', title: 's', done: false, due: '2026-12-11', priority: 2 }] }), cfg, NOW),
  '子任务', '原因：紧急子任务 20 > 中优先级 15');
eq(S.smartReason(base({ createdAt: todayCreated, noveltyBonus: 25 }), cfg, NOW), null,
  '原因：弱原因（今天新建）不显示');
eq(S.smartReason(base({ priority: 2 }), cfg, NOW), null, '原因：未达阈值 null');
eq(S.smartReason(base({ done: true, priority: 1 }), cfg, NOW), null, '原因：已完成 null');
eq(S.smartReason(base({ due: '2026-12-12', status: 'ongoing' }), cfg, NOW), '明天',
  '原因：并列 20 时 due 优先于状态');
// 原因小字信息：合并到期 + 类别（标题下第二行，无胶囊）
eq(S.smartReasonInfo(base({ due: '2026-12-09', priority: 2 }), cfg, NOW).text, '逾期 2 天', '小字：逾期文案');
eq(S.smartReasonInfo(base({ due: '2026-12-09', priority: 2 }), cfg, NOW).kind, 'overdue', '小字：逾期类别');
eq(S.smartReasonInfo(base({ priority: 1, due: '2026-12-12' }), cfg, NOW).text, '明天到期', '小字：高优先去字只留到期');
eq(S.smartReasonInfo(base({ priority: 1, due: '2026-12-12' }), cfg, NOW).kind, 'priority', '小字：高优先保留红点类别');
eq(S.smartReasonInfo(base({ priority: 1 }), cfg, NOW), null, '小字：只有高优先整行不显示');
eq(S.smartReasonInfo(base({ status: 'ongoing', priority: 2 }), cfg, NOW).text, '进行中', '小字：进行中');
eq(S.smartReasonInfo(base({ createdAt: todayCreated, noveltyBonus: 25 }), cfg, NOW), null, '小字：弱原因不显示');
// 紧急子任务只参与打分：有父任务主原因时不覆盖小字行
const urgentSub = [{ id:'s', title:'确认边界情况', done:false, due:'2026-12-11', priority:1 }];
eq(S.smartReasonInfo(base({ priority:1, due:'2026-12-10', subtasks:urgentSub }), cfg, NOW).text,
  '逾期 1 天', '小字：紧急子任务不覆盖逾期主原因、高优先去字');
eq(S.smartReasonInfo(base({ status:'ongoing', priority:2, subtasks:urgentSub }), cfg, NOW).text,
  '进行中', '小字：紧急子任务不覆盖进行中主原因');
eq(S.smartReasonInfo(base({ priority:2, subtasks:urgentSub }), cfg, NOW).text,
  '子任务紧急', '小字：仅紧急子任务原因时才显示子任务紧急');
// 噪声治理：最多两段、同义去重（2026-12-13 用户定）
eq(S.smartReasonInfo(base({ due:'2026-12-12', repeat:'daily' }), cfg, NOW).text,
  '每天重复', '小字：重复吞掉明天到期，不叠两段同义时间');
eq(S.smartReasonInfo(base({ due:'2026-12-11', repeat:'weekly' }), cfg, NOW).text,
  '每周重复', '小字：重复吞掉今天到期');
eq(S.smartReasonInfo(base({ priority:1, status:'ongoing', due:'2026-12-12', repeat:'daily' }), cfg, NOW).text,
  '进行中 · 每天重复', '小字：高优先去字腾段给进行中 + 重复，上限两段');
eq(S.smartReasonInfo(base({ status:'ongoing', due:'2026-12-12', repeat:'monthly' }), cfg, NOW).text,
  '进行中 · 每月重复', '小字：状态 + 重复两段');
eq(S.smartReasonInfo(base({ priority:1, due:'2026-12-09', repeat:'daily' }), cfg, NOW).text,
  '逾期 2 天 · 每天重复', '小字：逾期不被重复吞，且不再加第三段');
eq(S.smartReasonInfo(base({ source:'agent', priority:1, due:'2026-12-12', repeat:'daily' }), cfg, NOW).text,
  '待确认 · 每天重复', '小字：待确认 + 重复两段，优先级让位');
eq(S.smartReasonInfo(base({ priority:1, status:'ongoing', due:'2026-12-12' }), cfg, NOW).text,
  '进行中 · 明天到期', '小字：无重复时高优先去字腾段给进行中 + 到期');


// 开始日/暂缓未到退出智能列表，到日回来
eq(S.scoreTask(base({ priority:1, due:'2026-12-11', startAt:'2026-12-20' }), cfg, NOW).score, 0, '开始日未到不进智能');
eq(S.scoreTask(base({ priority:1, due:'2026-12-11', snoozeUntil:'2026-12-20' }), cfg, NOW).score, 0, '暂缓未到不进智能');
ok(S.scoreTask(base({ priority:1, due:'2026-12-11', snoozeUntil:'2026-12-11' }), cfg, NOW).score > 0, '暂缓到日回来');

if (failures.length) {
  for (const f of failures) console.error(`错误：${f}`);
  console.error(`\nsmart-score 检查失败：${failures.length} 个错误（共 ${checks} 项检查）`);
  process.exit(1);
}
console.log(`smart-score 检查通过：${checks} 项检查，0 错误`);

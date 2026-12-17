#!/usr/bin/env node
// Nexy 一句话捕获解析 + 提醒判断检查（零依赖 Node）。
// 固定时间：2026-12-11 是周五（本地时间构造，不依赖时区日期漂移）。
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { parseCapture, reminderDecision, presetRemindAt, remindPresetOf, stepRemindPreset, REMIND_PRESETS, nextRepeatDue, stepRepeat, normalizeRepeat, repeatLabel, encodeMonthlyRepeat, effectiveRemindAt, nextRemindAt } = require('../src/capture-parse.js');

let checks = 0; const errors = [];
function ok(cond, msg){ checks++; if (!cond) errors.push(msg); }
function eq(actual, expected, msg){
  checks++;
  if (actual !== expected) errors.push(`${msg}：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}

const groups = [{ id: 'g0', name: '收件箱' }, { id: 'g1', name: '设计' }, { id: 'g2', name: '开发' }];
const NOW = new Date(2026, 11, 11, 10, 0).getTime(); /* 2026-12-11 周五 10:00 */
const P = (s, exclude) => parseCapture(s, groups, NOW, exclude);

/* 日期 */
eq(P('明天交周报').due, '2026-12-12', '明天');
eq(P('明天交周报').title, '交周报', '标题去掉日期片段');
eq(P('后天开会').due, '2026-12-13', '后天');
eq(P('今天买菜').due, '2026-12-11', '今天');
eq(P('周六去爬山').due, '2026-12-12', '周六（本周最近一次）');
eq(P('周五复盘').due, '2026-12-11', '周五就是今天');
eq(P('周一晨会').due, '2026-12-14', '周一滚到下周一');
eq(P('下周一晨会').due, '2026-12-14', '下周一');
eq(P('下周五交稿').due, '2026-12-18', '下周五');
eq(P('20号发工资').due, '2026-12-20', '20号本月');
eq(P('5号交房租').due, '2027-01-05', '5号已过滚下月');
eq(P('1月5号体检').due, '2027-01-05', '1月5号滚下一年');
eq(P('12月25号圣诞').due, '2026-12-25', '12月25号');
eq(P('2月30号开会').due, '', '无效日期不解析');
eq(P('2月30号开会').title, '2月30号开会', '无效日期原样留标题');

/* 时间 */
let r = P('明天下午3点交周报');
eq(r.due, '2026-12-12', '明天下午3点 due');
eq(r.time, '15:00', '下午3点=15:00');
eq(r.title, '交周报', '明天下午3点标题');
eq(r.remindAt, new Date(2026, 11, 12, 15, 0).getTime(), '解析时间默认作提醒');
r = P('晚上8点半打电话');
eq(r.time, '20:30', '晚上8点半');
eq(r.due, '2026-12-11', '只写时间且未过=今天');
r = P('早上8点晨跑');
eq(r.due, '2026-12-12', '只写时间已过=明天');
eq(r.time, '08:00', '早上8点');
r = P('15:00开会');
eq(r.time, '15:00', '15:00');
eq(r.due, '2026-12-11', '15:00今天未过');
r = P('中午12点吃饭');
eq(r.time, '12:00', '中午12点');
r = P('明天开会');
eq(r.remindAt, 0, '只解析日期不设提醒');
r = P('下午3点20分出发');
eq(r.time, '15:20', '下午3点20分');

/* 优先级 */
eq(P('紧急修复线上问题').priority, 1, '紧急=高');
eq(P('紧急修复线上问题').title, '修复线上问题', '紧急片段去掉');
eq(P('高优先级 交报告').priority, 1, '高优先级');
eq(P('这个不急，慢慢来').priority, 3, '不急=低');
eq(P('不紧急的文档整理').priority, 3, '不紧急不命中紧急');
eq(P('中优先级 买键盘').priority, 2, '中优先级');
eq(P('普通任务').priority, null, '无优先级词=null');

/* 分组 */
r = P('#开发 修登录bug');
eq(r.gid, 'g2', '#开发 匹配分组');
eq(r.title, '修登录bug', '#片段去掉');
r = P('#不存在的组 买牛奶');
eq(r.gid, null, '#匹配不上不设组');
eq(r.title, '#不存在的组 买牛奶', '#匹配不上原样留标题');

/* 组合与兜底 */
r = P('明天下午3点 #开发 紧急 交周报');
eq(r.title, '交周报', '组合标题');
eq(r.due, '2026-12-12', '组合 due');
eq(r.priority, 1, '组合优先级');
eq(r.gid, 'g2', '组合分组');
eq(r.chips.map(c => c.kind).join(','), 'date,time,priority,group', 'chip 顺序');
r = P('买牛奶');
eq(r.title, '买牛奶', '纯标题原样');
eq(r.chips.length, 0, '纯标题无 chip');
r = P('明天');
eq(r.title, '明天', '整句是日期片段时原样作标题');
eq(r.due, '', '整句是日期片段时不应用解析');
r = P('明天下午3点交周报', ['time']);
eq(r.time, '', '点掉时间标签后不解析时间');
eq(r.due, '2026-12-12', '点掉时间后日期仍解析');
ok(r.title.includes('下午3点'), '点掉时间后片段留标题');
r = P('明天交周报', ['date']);
eq(r.due, '', '点掉日期标签后不解析日期');
eq(r.title, '明天交周报', '点掉日期后整句留标题');

/* 重复解析 */
r = P('每天跑步');
eq(r.repeat, 'daily', '每天=daily'); eq(r.due, '2026-12-11', '重复无锚点今天起算'); eq(r.title, '跑步', '重复片段去掉');
ok(r.chips.some(c => c.kind === 'repeat' && c.label === '每天'), '重复 chip');
r = P('每周一晨会');
eq(r.repeat, 'weekly', '每周一=weekly'); eq(r.due, '2026-12-14', '每周一锚点下周一'); eq(r.title, '晨会', '每周一标题干净');
r = P('每月1号交房租');
eq(r.repeat, 'monthly', '每月=monthly'); eq(r.due, '2027-01-01', '每月1号锚点滚下月'); eq(r.title, '交房租', '每月1号标题干净');
r = P('每天晚上8点吃药');
eq(r.repeat, 'daily', '每天晚上 repeat'); eq(r.remindAt, new Date(2026, 11, 11, 20, 0).getTime(), '每天晚上8点提醒');
r = P('每天跑步', ['repeat']);
eq(r.repeat, '', '点掉重复标签不解析'); ok(r.title.includes('每天'), '点掉重复后片段留标题');
eq(P('普通任务').repeat, '', '无重复词为空');
/* 下次日期：按原到期推、逾期跳未来不补账、月末钳制 */
eq(nextRepeatDue('2026-12-11', 'daily', '2026-12-11'), '2026-12-12', 'daily 今天完成->明天');
eq(nextRepeatDue('2026-12-01', 'daily', '2026-12-11'), '2026-12-12', 'daily 逾期多轮跳明天不补账');
eq(nextRepeatDue('2026-12-20', 'weekly', '2026-12-11'), '2026-12-27', 'weekly 提前完成按原到期推');
eq(nextRepeatDue('2026-11-20', 'weekly', '2026-12-11'), '2026-12-18', 'weekly 逾期跳下一个未来');
eq(nextRepeatDue('2026-01-31', 'monthly', '2026-01-31'), '2026-02-28', 'monthly 月末钳制');
eq(nextRepeatDue('', 'monthly', '2026-12-11'), '2027-01-11', '无 due 以今天为锚');
eq(nextRepeatDue('2026-12-11', '', '2026-12-11'), '', '无重复不生成');
eq(stepRepeat('', 1, false), 'daily', '重复步进 无->每天');
eq(stepRepeat('monthly', 1, false), 'done:daily', '重复步进 每月->每天·完成后');
eq(stepRepeat('done:monthly', 1, false), 'done:monthly', '重复滚轮到头钳制');
eq(stepRepeat('done:monthly', 1, true), '', '重复点击末档回无');
// RRULE 子集：weekday 子集 / 完成日锚点 / 规范化与标签
eq(normalizeRepeat('weekly:3,1,3'), 'weekly:1,3', 'weekday 子集排序去重');
eq(normalizeRepeat('daily:1'), '', '非 weekly 带子集归空');
eq(normalizeRepeat('bogus'), '', '非法重复串归空');
eq(normalizeRepeat('done:weekly:1,2,3,4,5'), 'done:weekly:1,2,3,4,5', '完成后锚点环绕');
eq(repeatLabel('weekly:1,2,3,4,5'), '工作日', '工作日标签');
eq(repeatLabel('weekly:1,3,5'), '每周一/三/五', '多 weekday 标签');
eq(repeatLabel('done:daily'), '每天·完成后', '完成后锚点标签');
eq(nextRepeatDue('2026-12-11', 'weekly:1,2,3,4,5', '2026-12-11'), '2026-12-14', '工作日：周五完成->下周一');
eq(nextRepeatDue('2026-12-11', 'weekly:1,3,5', '2026-12-14'), '2026-12-16', '周一/三/五：跳过已过期的周一');
eq(nextRepeatDue('2026-12-01', 'done:daily', '2026-12-11'), '2026-12-12', '完成后锚定：今天完成->明天');
eq(nextRepeatDue('2026-12-20', 'done:daily', '2026-12-11'), '2026-12-12', '完成后锚定：提前完成也按完成日起算');
eq(nextRepeatDue('2026-12-20', 'done:weekly', '2026-12-11'), '2026-12-18', '完成后锚定每周：完成日+7');
eq(nextRepeatDue('2026-12-11', 'done:weekly:1,3,5', '2026-12-12'), '2026-12-14', '完成后锚定工作日：周六完成->下周一');
/* monthly 锚日编码：≥29 才编码，1/31->2/28->3/31 不丢锚 */
eq(normalizeRepeat('monthly:31'), 'monthly:31', 'monthly:31 锚日保留');
eq(normalizeRepeat('monthly:29'), 'monthly:29', 'monthly:29 锚日保留');
eq(normalizeRepeat('monthly:28'), 'monthly', 'monthly:28 锚日<29 不编码');
eq(normalizeRepeat('monthly:32'), '', 'monthly:32 非法归空');
eq(normalizeRepeat('done:monthly:30'), 'done:monthly:30', 'done:monthly:30 保留');
eq(encodeMonthlyRepeat('monthly', 31), 'monthly:31', 'encode：31 编锚日');
eq(encodeMonthlyRepeat('monthly', 15), 'monthly', 'encode：15 不编码');
eq(encodeMonthlyRepeat('done:monthly', 30), 'done:monthly:30', 'encode：done 前缀保留');
eq(encodeMonthlyRepeat('weekly', 31), 'weekly', 'encode：非 monthly 不动');
eq(nextRepeatDue('2026-01-31', 'monthly:31', '2026-01-31'), '2026-02-28', '锚31：1/31->2/28');
eq(nextRepeatDue('2026-02-28', 'monthly:31', '2026-02-28'), '2026-03-31', '锚31：2/28->3/31 不丢锚');
eq(nextRepeatDue('2026-01-30', 'monthly:30', '2026-01-30'), '2026-02-28', '锚30：1/30->2/28');
eq(nextRepeatDue('2026-02-28', 'monthly:30', '2026-02-28'), '2026-03-30', '锚30：2/28->3/30');
eq(nextRepeatDue('2026-01-31', 'done:monthly:31', '2026-02-28'), '2026-03-31', 'done 锚31：完成日2/28->3/31');
eq(stepRepeat('monthly:31', 1, false), 'done:daily', 'monthly:31 步进按 monthly 档');
eq(stepRepeat('monthly:31', -1, false), 'weekly', 'monthly:31 反向步进按 monthly 档');
eq(repeatLabel('monthly:31'), '每月', 'monthly:31 标签仍每月');
r = P('每月31号交房租');
eq(r.repeat, 'monthly:31', '捕获每月31号编码锚日'); eq(r.due, '2026-12-31', '捕获每月31号 due');
r = P('每月15号交房租');
eq(r.repeat, 'monthly', '捕获每月15号不编码'); eq(r.due, '2026-12-15', '捕获每月15号本月');
/* nextRemindAt：提前量≥周期 clamp 到未来（下次到期当天9点），不生成即弹 */
eq(nextRemindAt({ due: '2026-12-12', remindAt: presetRemindAt('2026-12-12', '1w', NOW) },
    '2026-12-13', new Date(2026, 11, 12, 10, 0).getTime()),
  new Date(2026, 11, 13, 9, 0).getTime(), 'nextRemindAt：提前1周+daily clamp 到下次到期9点');
eq(nextRemindAt({ due: '2026-12-12', remindAt: presetRemindAt('2026-12-12', '1h', NOW) },
    '2026-12-13', new Date(2026, 11, 12, 10, 0).getTime()),
  new Date(2026, 11, 13, 8, 0).getTime(), 'nextRemindAt：小提前量原样平移');
eq(nextRemindAt({ due: '2026-12-12', remindAt: 0 }, '2026-12-13', NOW), 0, 'nextRemindAt：无提醒仍无');
/* 暂缓提醒：有效触发=暂缓结束日9点，宽限从暂缓结束算 */
const snoozed = { remindAt: new Date(2026, 11, 11, 9, 0).getTime(), remindedAt: 0, done: false, snoozeUntil: '2026-12-13' };
eq(effectiveRemindAt(snoozed), new Date(2026, 11, 13, 9, 0).getTime(), '暂缓有效触发=结束日9点');
eq(reminderDecision(snoozed, new Date(2026, 11, 12, 10, 0).getTime()), 'wait', '暂缓期间不弹');
eq(reminderDecision(snoozed, new Date(2026, 11, 13, 10, 0).getTime()), 'fire', '暂缓结束日补弹');
eq(reminderDecision(snoozed, new Date(2026, 11, 14, 10, 0).getTime()), 'expire', '宽限从暂缓结束算，超24h过期');
eq(effectiveRemindAt({ remindAt: new Date(2026, 11, 15, 9, 0).getTime(), snoozeUntil: '2026-12-13' }),
  new Date(2026, 11, 15, 9, 0).getTime(), '提醒晚于暂缓结束取提醒时刻');
eq(effectiveRemindAt({ remindAt: 0, snoozeUntil: '2026-12-13' }), 0, '无提醒不因暂缓生成提醒');

/* 提醒判断 */
const H = 3600 * 1000;
eq(reminderDecision({ remindAt: NOW + H, remindedAt: 0, done: false }, NOW), 'wait', '未来提醒等待');
eq(reminderDecision({ remindAt: NOW, remindedAt: 0, done: false }, NOW), 'fire', '到点弹');
eq(reminderDecision({ remindAt: NOW - 23 * H, remindedAt: 0, done: false }, NOW), 'fire', '过期23h补弹');
eq(reminderDecision({ remindAt: NOW - 25 * H, remindedAt: 0, done: false }, NOW), 'expire', '过期25h静默');
eq(reminderDecision({ remindAt: NOW - H, remindedAt: NOW, done: false }, NOW), 'none', '已弹过不再弹');
eq(reminderDecision({ remindAt: NOW - H, remindedAt: 0, done: true }, NOW), 'none', '已完成不弹');
eq(reminderDecision({ remindAt: 0, remindedAt: 0, done: false }, NOW), 'none', '无提醒不弹');
eq(reminderDecision(null, NOW), 'none', '空任务不弹');

/* 提醒预设：提前量相对截止当天 9:00，无 due 相对当天 9:00 */
eq(REMIND_PRESETS.map(x => x.label).join(','),
  '无,10分钟,30分钟,1小时,2小时,4小时,8小时,1天,2天,3天,4天,5天,6天,1周,2周,3周,1月',
  '预设表完整且顺序固定');
const DUE9 = new Date(2026, 11, 12, 9, 0).getTime();
eq(presetRemindAt('2026-12-12', 'none', NOW), 0, '无=清除');
eq(presetRemindAt('2026-12-12', '10m', NOW), DUE9 - 10 * 60 * 1000, '提前10分钟');
eq(presetRemindAt('2026-12-12', '1h', NOW), new Date(2026, 11, 12, 8, 0).getTime(), '提前1小时=当天8点');
eq(presetRemindAt('2026-12-12', '8h', NOW), new Date(2026, 11, 12, 1, 0).getTime(), '提前8小时');
eq(presetRemindAt('2026-12-12', '1d', NOW), new Date(2026, 11, 11, 9, 0).getTime(), '提前1天');
eq(presetRemindAt('2026-12-12', '1w', NOW), new Date(2026, 11, 5, 9, 0).getTime(), '提前1周');
eq(presetRemindAt('2026-12-12', '1mo', NOW), new Date(2026, 10, 12, 9, 0).getTime(), '提前1月（日历月）');
eq(presetRemindAt('2026-03-31', '1mo', NOW), new Date(2026, 1, 28, 9, 0).getTime(), '提前1月月末钳制');
eq(presetRemindAt('', '1h', NOW), new Date(2026, 11, 11, 8, 0).getTime(), '无 due 相对当天9点');
eq(remindPresetOf({ due: '2026-12-12', remindAt: presetRemindAt('2026-12-12', '1h', NOW) }, NOW), '1h', '档位识别 1h');
eq(remindPresetOf({ due: '2026-12-12', remindAt: new Date(2026, 11, 12, 15, 0).getTime() }, NOW), 'custom', '旧具体时刻识别 custom');
eq(remindPresetOf({ due: '', remindAt: 0 }, NOW), 'none', '档位识别 none');
/* 步进：滚轮钳制不回绕，点击末档回无 */
const taskAt = key => ({ due: '2026-12-12', remindAt: presetRemindAt('2026-12-12', key, NOW) });
eq(stepRemindPreset(taskAt('none'), 1, false, NOW), '10m', '无→10分钟');
eq(stepRemindPreset(taskAt('1h'), 1, false, NOW), '2h', '1小时→2小时');
eq(stepRemindPreset(taskAt('1h'), -1, false, NOW), '30m', '1小时→30分钟');
eq(stepRemindPreset(taskAt('1mo'), 1, false, NOW), '1mo', '滚轮到头钳制不回绕');
eq(stepRemindPreset(taskAt('none'), -1, false, NOW), 'none', '滚轮到头钳制（无）');
eq(stepRemindPreset(taskAt('1mo'), 1, true, NOW), 'none', '点击末档回无');
eq(stepRemindPreset({ due: '2026-12-12', remindAt: DUE9 - 45 * 60 * 1000 }, 1, false, NOW), '1h', 'custom 步进找相邻大档');
eq(stepRemindPreset({ due: '2026-12-12', remindAt: DUE9 - 45 * 60 * 1000 }, -1, false, NOW), '30m', 'custom 步进找相邻小档');

if (errors.length){
  for (const e of errors) console.error('错误：' + e);
  console.error(`\ncapture 检查失败：${errors.length} 个错误（共 ${checks} 项检查）`);
  process.exit(1);
}
console.log(`capture 检查通过：${checks} 项检查，0 错误`);

# Nexy 0.5.7 桌面端真机验证清单

前端已冻结（网页定稿原封不动），桌面壳只管窗口/托盘/快捷键/通知/文件。
几何状态机三状态：收起实际宽 20 / 展开 260×400（可拖高保留）/ 详情总宽 500，
前端只发状态、Rust 状态表定宽；详情 8px 间隙不透桌面、填面板同色。

## 代码结构（2026-12-12 巨石拆分，绝对等价）
`src/index.html` 只剩标记（3756 → 302 行），内联 JS 按原接缝逐字拆到 `src/` 普通
script 模块（不用 module，全局作用域与加载顺序不变）：early-error →（tauri-bridge /
store / smart-score / data-safety / capture-parse）→ app-state → task-template →
render → dock → composer → list-views → popups → detail → attachments-drag →
settings → settings-data → hotkey-remind → boot。拆分等价证据：模块按序拼接与原
内联脚本逐字一致（仅少 `<script>` 后一个换行），函数清单 135、addEventListener 88、
DOM id 41 拆前后一致；lint/boot 护栏已跟随 seam（禁内联 JS 回涨、锁 script 顺序、
index.html ≤320 行）。VM 未真实渲染，真机仍按下面清单逐项验。

## 本轮更新（2026-12-12 12:23 设置减重 + 性能优化）
设置页减重：标题「详细设置」→「设置」，删栅格参考线/面板宽度/标签等占位行与
长说明文案，各行只留短标签（index.html 302 → 246 行）；功能开关与存值不变。
性能优化：列表/候选浮层/捕获 chips 的 HTML 未变时跳过 innerHTML 重建（保滚动/
焦点/悬停），滑杆等高频触发用 rAF 合并 render/滚动条同步/详情定位，智能打分
批量共享 now/时段上下文，删常驻 will-change（只拖动中挂）、任务行加 contain
收窄重排。护栏计数：lint 279 / boot 134 / smart 60 / data 40 / capture 82，
全过（lint 3 条存量警告）。单文件预览 nexy-0.5.7-preview-20261212-1223.html，
桌面包 Nexy-desktop-0.5.7-20261212-1223.zip。

## 本轮更新（2026-12-12 12:41 低风险优化）
已归档/最近查看折叠懒渲染（折叠只出计数、展开才建条目 DOM）；删未用
tauri-plugin-opener 依赖与注册（前端无调用，文件打开走自有命令）；文件关联
loadAll 改 Map 分组 O(n+f)；分组计数单遍 O(n+g)；同步文件改紧凑 JSON
（200 任务实测 -40.9%，备份/导出仍带缩进）。发布压缩：`npm run minify`
零依赖保守压缩 src → dist-frontend（328070 → 219626 字节，-33.1%，源码不动），
`npm run build:release` 用压缩前端打包；压缩产物已过 boot harness 135 项。
保存增量未做（等真机过关后）。护栏：lint 279 / boot 135 / smart 60 /
data 43 / capture 82，全过。单文件预览 nexy-0.5.7-preview-20261212-1241.html，
桌面包 Nexy-desktop-0.5.7-20261212-1241.zip。

## 本轮更新（2026-12-12 12:50 性能五件 + 顺手三件）
1. Rust 诊断日志改 log_line! 宏：release 构建展开为空操作（调用点 format!
   也不求值），逐帧零文件 I/O、dock.log 不再无轮转增长；debug 保留。
   真机验证期用 dev/debug 构建仍有日志，release 包无日志属预期。
2. 候选/父选择器 DOM 封顶 50，父候选有序列表打开期间缓存、标题/haystack
   小写串 WeakMap 缓存，逐键不再重跑 smartTasks+全量排序/全扫分配。
3. 启动设置与数据并行加载（store.open 备忘）、三表并行 select；首帧先
   渲染，同步文件夹对账改渲染后异步（拉取到新数据会二次渲染+toast）。
4. 备份/同步共用一份紧凑快照字符串只序列化一次（备份文件小约 40%，
   手动导出 JSON 仍带缩进）；设置落盘 300ms 防抖合并。
5. 任务行 content-visibility:auto + contain-intrinsic-size，屏外行跳过
   布局/绘制（真机需看长列表滚动/详情定位/拖拽测量无异常）。
顺手：智能原因由 smartTasks 批量算好挂 .reasons 复用不逐行重算、
打分上下文预计算今天天数/零点、紧急子任务存在性 O(s) 无排序；
提醒改按最近 remindAt 单次定时（focus/visibility 补查，24h 补弹不变）；
任务拖拽 dragover 缓存悬停行/rect/半区。行为/视觉不变。
护栏：lint 285 / boot 135 / smart 60 / data 43 / capture 82，全过
（lint 3 条存量警告）。单文件预览 nexy-0.5.7-preview-20261212-1250.html，
桌面包 Nexy-desktop-0.5.7-20261212-1250.zip。Rust 未编译、真机未验。

## 本轮更新（2026-12-12 12:59 展开动画 + 拖动固定浮起）
子任务展开/收起改 FLIP 高度动画 280ms ease-out（WAAPI 动展开区 height，
第二个布局动画例外），下方任务被真实布局平滑推开/收回，子行错开淡入，
收起中再点取消收起弹回；详情浮卡动画期间逐帧跟随。主任务拖动弃 HTML5
幽灵图改指针拖动：整行固定浮起（scale 1.02+阴影+实心底）钉在指针上，
原位空隙占位，其他行平滑让位，边缘自动滚动，松手滑进空隙落位；
子任务排序拖动同款浮起（scale 1.03）+让位+落位，右拖完成不变。
护栏：lint 288 / boot 139 / smart 60 / data 43 / capture 82，全过。
单文件预览 nexy-0.5.7-preview-20261212-1259.html，桌面包
Nexy-desktop-0.5.7-20261212-1259.zip。Rust 未编译、真机未验，
真机需看拖动浮起手感与展开动画流畅度。

## 本轮更新（2026-12-12 13:19 子任务占位闪现 + 残影优化）
子任务添加模式关闭时先加 .closing 无过渡隐藏输入/拆分按钮/目标标签，
再恢复普通占位，收起 morph 结束才撤类，提前重开清 timer；不再短暂
闪现“> 添加子待办”。残影优化：添加栏 pressing/opening/closing、面板
展开收起、详情浮卡开关/移位、子任务展开期间摘阴影/filter/G2 clip
（corner-shape 临时回 round），挂 will-change 合成层，动画结束终态恢复；
拖动浮起/设置/浮层补 will-change。视觉终态不变。
护栏：lint 289 / boot 141 / smart 60 / data 43 / capture 82，全过
（lint 3 条存量警告）。单文件预览 nexy-0.5.7-preview-20261212-1319.html，
桌面包 Nexy-desktop-0.5.7-20261212-1319.zip。Rust 未编译、真机未验，
需手机 Chrome 确认残影是否减轻、关闭子任务添加框不再闪字。

## 本轮更新（2026-12-12 13:31 G2 定版）
用户看 A/B 后选原生 squircle 动画中不切。删除 .animating 切 round/clip
规则，动画全程原生 corner-shape:squircle；删除 SVG 超椭圆裁剪回落
（index.html defs + @supports not 块），旧浏览器回落普通圆角。
阴影/filter 动画期降级与 will-change 保留。护栏：lint 289 / boot 141 /
smart 60 / data 43 / capture 82，全过（lint 3 条存量警告）。
单文件预览 nexy-0.5.7-preview-20261212-1331.html，桌面包
Nexy-desktop-0.5.7-20261212-1331.zip。Rust 未编译、真机未验，
需 Chrome 确认动画中拐角不再切换、残影是否减轻。

## 本轮更新（2026-12-12 13:36 添加栏 FLIP 化）
添加栏展开收起弃 width/border-radius/background 过渡，改三件套
（左圆帽 36 + 中段 scaleX + 右圆帽 translateX 200px）只动
transform/opacity：进度 t 总宽 36+200t，t=0 真圆、t=1 为 236
胶囊、过冲弹性拉长，半圆端恒定无直角；白面内缩 1.5px opacity
交叉、plus 白/墨双层交叉，竖压蓄力/内容末段淡入不变，阴影改
drop-shadow 跟随轮廓、动画期摘除。全项目 width/border-radius
过渡清零，lint 护栏锁死。护栏：lint 293 / boot 141 / smart 60 /
data 43 / capture 82，全过（lint 3 条存量警告）。单文件预览
nexy-0.5.7-preview-20261212-1336.html，桌面包
Nexy-desktop-0.5.7-20261212-1336.zip。Rust 未编译、真机未验，
需 Chrome 确认展开收起形状与残影是否进一步减轻。

## 本轮更新（2026-12-12 14:51 蓝绿勾）
任务/子任务完成记录完成者 completedBy（human/agent，旧数据默认 human）：
人完成绿勾、Agent 完成蓝勾（--c-done-human/--c-done-agent token，
日夜两档），完成圆与归档子任务勾按完成者着色、悬停提示完成者。
SQLite tasks 新增 completed_by 列（PRAGMA 幂等迁移，默认 human），
子任务 JSON 同步 completedBy（顺带补回 store 读取时丢失的 completedAt）；
快照/同步/导出导入归一化兼容，Markdown 对 Agent 完成标注。
MCP 预留：setState(t,'done','agent') / toggleSub(..., 'agent')，
UI 调用默认 human。用户未要预览。护栏：lint 294 / boot 144 /
smart 60 / data 47 / capture 82，全过（lint 3 条存量警告）。
桌面包 Nexy-desktop-0.5.7-20261212-1451.zip。Rust 未编译、真机未验。

## 构建前
1. 图标不在仓库里：把旧项目 `src-tauri\icons\` 整个文件夹拷到本项目 `src-tauri\icons\`
   （需 32x32.png、128x128.png、icon.ico），否则打包/托盘图标会缺。
2. 首次构建会从 crates.io 下载 global-shortcut / notification 两个官方插件及依赖，需联网。
3. 先跑护栏（应全过）：`npm run lint`、`npm run check:boot`、`npm run check:smart`、
   `npm run check:data`、`npm run check:capture`。

## 构建与启动
```powershell
npm install
npm run dev        # 开发运行
# 或打包安装包：
npm run build      # NSIS 安装包在 src-tauri\target\release\bundle\nsis\
```
构建卡住超过 5 分钟无新输出就停下看报错，不要干等；把完整报错发回。

## 逐项验证（截图与网页定稿版对比）
- [ ] 首帧：启动先收起只露右侧 4px 条 + 20px 命中区，随后展开 260×400 实心，
      无白屏、无未样式闪烁、无灰蒙层。
- [ ] 展开/收起：悬停窄条 120ms 展开（弹簧一次过冲、右缘贴屏不脱开）；
      移出自动收起滑出 250ms 后只剩窄条；连点/快速进出不振荡、不卡半开。
- [ ] 详情：点任务窗口加宽到 500，浮卡 232 + 间隙 8（间隙为面板同色、不透壁纸）
      + 主面板 260；气泡 Q 弹展开、切换任务平滑移位、关闭缩回该行后窗口回 260；
      快速连点同一行能重新打开。
- [ ] 拖高：底部拖拽调高（260–900），收起再展开高度保留，宽度始终 260/500 不漂移。
- [ ] 添加栏动画：极简单客体——36px黑圆左靠齐、加号在圆心，点击小幅竖压120ms后单元素 width/border-radius/background 同步360ms弹性ease-out展开为236px白胶囊+1.5px黑边框泛光，中间无直角切断，内容末段淡入不抢跑；收起反向吸回黑圆，候选/目标标签纯黑不透字。
- [ ] 托盘：图标在、左键显示并聚焦、菜单显示/隐藏与退出可用；关窗口是隐藏不退出。
- [ ] 全局快捷键：默认 Ctrl+Alt+N，收起/托盘隐藏时都能唤出并聚焦添加栏；
      设置改键即时生效，被占用时明确提示注册失败。
- [ ] 通知：设一条 1 分钟后提醒，到点弹 Windows 系统通知（首次会要权限）；
      拒绝权限时面板内 toast 兜底；已完成任务不弹、只弹一次。
- [ ] 数据：重启后任务/设置还在（SQLite litenote.db）；自动备份在 app 数据目录
      backups\ 生成且只留最近 7 份；导出 JSON/Markdown 真写文件；导入/从备份恢复可用。
- [ ] 同步文件夹：设置里填一个文件夹路径保存同步，生成 nexy-sync.json；
      改一处再同步，冲突时不覆盖并提示。
- [ ] 附件：添加附件选文件、文件胶囊悬停叉移除、右键复制路径/文件名/在文件夹中打开。
- [ ] 材质/主题：只有实心材质（设置里无材质切换，旧玻璃存值启动后回落实心）；
      日间/夜间切换正常。
- [ ] 设置减重：标题为「设置」，无栅格/面板宽度/标签占位行、说明为短句；
      各开关/滑杆/快捷键/数据按钮仍可用且重启后存值不丢。
- [ ] 性能手感：长列表滚动、拖智能滑杆、打字出候选/chips、子任务拖动均不卡顿，
      滚动位置/输入焦点不因重渲染跳动。
- [ ] DPI：125%/150% 缩放下贴边无缝、右缘不留缝不切边（有条件时验）。

## 已知未验证（VM 阶段）
Rust 未编译（VM 无 Windows 工具链）、真机渲染/动画手感未验；
以上清单就是把这两项补上。发现问题截图 + 描述发回，桌面只修 bug 不改定稿前端。

## 本轮更新（2026-12-12 13:44 全 GPU transform 试版）
子任务展开/收起 height 改 FLIP（下方行 translateY 假推开）；内容切换旧 35% 退场、新 50% 入场；动画中再点 WAAPI reverse 从当前帧原路返回。颜色过渡保留 42 处小面积悬停/状态变色（只重绘不重排，棘轮守着）。未真实渲染，待 Chrome 肉眼确认。

## 本轮更新（2026-12-12 13:52 切换组文字闪烁修复）
crossfadeSwap 入场动画 pending 帧无 fill 覆盖、旧动画已 cancel，新内容
opacity:1 裸奔一帧；改为退场/入场 fill both + swap 前钉 inline opacity 0
+ 去整表 scale（文字重栅格化），35%/50% 编排不变。单文件预览
nexy-0.5.7-preview-20261212-1352.html，桌面包同步。未真实渲染，待 Chrome 确认。

## 本轮更新（2026-12-12 13:55 弹窗根治+阴影全程保留）
状态/删除弹窗挂 #panel 层定位并钳制面板内（不再被滚动列表裁剪，低优先级项完整显示），
阴影加深+1px 边框；子任务 FLIP cover 改矩形遮盖无白圆角块；
取消动画期摘阴影/filter 降级，阴影全程保留。预览
nexy-0.5.7-preview-20261212-1355.html，桌面包同步。未真实渲染，待 Chrome 确认。

## 本轮更新（2026-12-12 13:59 子任务灰块+详情闪烁根治）
子任务灰块改独立 ::before 层 scaleY 与下方行同步（圆角全程，删矩形
flip-cover、子行 CSS/WAAPI 双重动画、逐帧 follow 循环）；列表渲染改
按行复用节点 patchListHTML，详情改内容只替换变了的行，不再整表
innerHTML 重建闪文字。预览 nexy-0.5.7-preview-20261212-1359.html，
桌面包同步。未真实渲染，待 Chrome 确认。

## 本轮更新（2026-12-12 14:07 子任务双触发+提醒闪烁回归修复）
子任务标签 pointerdown 已翻转后，pointerup 旧判定不看 handled 又路由
一次，表现为闪一下立马收起；改为 handled 时 pointerup 只续抑制 click，
单次触发且按下即动。详情编辑触发到期提醒时，toast 的 backdrop blur
采样整页且列表 scrollIntoView+flash 同帧发生，整表文字闪；toast 改
独立实心层（无 blur、contain、translate3d），详情开着时提醒只弹
toast、不滚动不高亮。预览 nexy-0.5.7-preview-20261212-1407.html，
桌面包同步。未真实渲染，待 Chrome 确认。

## 本轮更新（2026-12-12 14:11 CSS 复用治理）
高亮/详情选中/子任务展开灰块/子行灰统一 token（--c-hl/--bg-hl/
--c-sub-row/--r-hl/--r-sub/--inset-hl）；子行不再 fill-2 叠 fill-2
双层变深，squircle 挂 .task 全状态+灰块顶/底帽，圆角曲率一致。
lint 新增护栏禁止硬编码分叉。预览
nexy-0.5.7-preview-20261212-1411.html，桌面包同步。未真实渲染，
待 Chrome 确认。

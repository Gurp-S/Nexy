# Nexy

Windows 桌面右侧贴边待办应用（Tauri 2）。小巧、快捷、方便、便宜。

## 网页端预览（前端先在这里验证）

前端迭代先在网页端验证定稿，再进桌面端；桌面端只修 bug。

在项目根目录起一个静态服务（任选其一）：

```bash
python -m http.server 8765 --directory src
# 或
npx serve src
```

浏览器打开 `http://127.0.0.1:8765/` 即可。网页端会自动进入预览模式：
面板约束为桌面窗口尺寸 260×400（详情打开 500=浮卡232+间隙8+260）贴右居中，默认展开；
数据与设置存浏览器 localStorage，刷新不丢。加 `?open=0` 可看收起态。

网页端验不了的桌面能力（会 toast 降级，不白屏、不报错）：
全局快捷键、Windows 系统通知、同步文件夹真写文件、自动备份写盘、
附件真实路径。导出 JSON/Markdown 在网页端走浏览器下载。

## 桌面端

```bash
npm install
npm run dev    # tauri dev
npm run build  # tauri build
```

## 检查

```bash
npm run lint          # 布局/动画/几何护栏
npm run check:smart   # 智能列表打分
npm run check:data    # 数据安全快照/同步
npm run check:capture # 一句话捕获解析/提醒判断
npm run check:boot    # 启动白屏回归
```

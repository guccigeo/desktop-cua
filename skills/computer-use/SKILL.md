---
name: computer-use
description: Windows 原生零依赖桌面电脑控制（Computer Use v2.1）高效操作规范。遇到需要查看或操控桌面软件界面时加载，指导 Agent 首选 `cua_run_code` 在持久化沙箱内批量执行探查/点击/输入/快捷键与截图验收，并以极速无焦点后台模式完成任务。
version: 2.1.1
category: 桌面自动化
---

# Desktop CUA · 桌面电脑控制（v2.1）操作指南

## 一、快车道原则与能力边界
1. **文档 / 数据生成任务严禁靠 UI 手打，走「程序化生成 + `cua.openFile` 验收」快车道**
   - 制作 PPT / Excel / Word / PDF 等文档时，**不要模拟鼠标键盘在 Office/WPS 里一页页手敲内容**；先用脚本或文档生成工具写出原生文件，再用 **`cua_run_code`** 1 步打开并截图验收：
     ```js
     const win = await cua.openFile(targetPath); // 自动打开文件并增量锁窗（不误关/修改原有其他窗口）
     await sleep(1000);
     inspect(await win.getScreenshot());
     ```
   - 若用户明确要求“在已经打开的窗口里继续操作”，先调用 `cua.getApp('wps')` 与 `app.getWindows()` 按窗口标题精确区分目标，切勿误触其他重要文档窗口。
2. **查数据 / 读写本地文件不走 UI**
   - 查数据库、接口或业务数据优先调 API / MCP 工具；读写本地文件直接用文件读写或终端命令。
3. **浏览器下载文件毫秒级定位（严禁全盘递归扫描！）**
   - 从 Chrome / Edge（尤其是自动化脚本拉起、带自定义 `--user-data-dir` 的浏览器）下载表格或文件后，若在系统默认 `%USERPROFILE%\Downloads` 里没找到，**严禁**对 `C:\Users\<用户>`、`C:\`、`D:\` 执行无深度限制的 `Get-ChildItem -Recurse`（会扫描 `AppData` / `node_modules` 导致卡死 60–120 秒超时！）。
   - **正确做法**（2 选 1）：
     1. 查询对应浏览器进程命令行（`Win32_Process.CommandLine`）中的 `--user-data-dir`（未指定则取 `%LOCALAPPDATA%\Google\Chrome\User Data`），读取 `<userDataDir>\Default\Preferences` 的 `download.default_directory` 后直接检查该目录；
     2. 或在 `chrome://downloads` 页面点击「在文件夹中显示」。
   - 在网页下载中心点击「下载」按钮前先截图确认是否已触发，避免重复点击生成 `(1)` 副本。

---

## 二、核心准则：用 `cua_run_code` 把多步合并成 1 次调用！
不要一轮只发一个 `computer_use` 单步点击再思考！请用 **`cua_run_code`** 在单个异步 JS 脚本里连续完成整段探测或交互流，用 `inspect(...)` 返回汇总文本或截图：

### 模板 1：记事本一轮完成「打开 → 新建空白页 → 后台输入 → 截图验收」
> ⚠️ Windows 11 WinUI3 新版记事本启动时会自动恢复上次标签页，且未聚焦时可能不响应后台 `Ctrl+N`。新建空白页请优先通过 `getAccessibilityTree` 找到 `[el_xx]`「添加新标签页」（`id=AddButton`）调用 `await win.invoke('el_xx')`（再兜底 `pressKey('n', ['ctrl'])`）。控件 ID 为 `'el_12'` 字符串格式。
```js
const app = await cua.launchApp('notepad');
const win = await app.getWindow();
const tree = await win.getAccessibilityTree({ maxElements: 120, maxDepth: 8 });
const addBtn = tree.split('\n').find(l => /AddButton|添加新标签页|New tab/i.test(l));
if (addBtn) {
  const m = addBtn.match(/\[(el_\d+)\]/);
  if (m) await win.invoke(m[1]);
} else {
  await win.pressKey('n', ['ctrl']);
}
await sleep(400);
await win.typeText('Desktop CUA 后台无焦点输入实测成功'); // 长文本可用 await win.paste('...')
await sleep(400);
inspect(await win.getScreenshot());
```

### 模板 2：一轮完成「查找应用 → 列窗口 → 读紧凑控件树过滤 → 后台截图」
```js
const wps = await cua.getApp('wps'); // 顶层变量 wps / win 在同一会话内自动跨轮保留
const wins = await wps.getWindows();
inspect('Windows:', wins);
const win = await wps.getWindow(wins[0].windowId);
const tree = await win.getAccessibilityTree({ maxElements: 600, maxDepth: 14 });
const hits = tree.split('\n').filter(l => /新建|演示|PPT|保存|Button|TabItem|Edit/i.test(l));
inspect('Matched Controls:\n' + hits.slice(0, 60).join('\n'));
inspect(await win.getScreenshot());
```

### 模板 3：一轮完成「后台坐标点击 + 文本输入 + Ctrl+S 快捷键 + 截图验收」
```js
await win.click([356, 21]);       // 自动按最近截图尺寸等比映射窗口物理像素，后台发送鼠标消息
await sleep(400);
await win.typeText('示例文档标题');
await win.pressKey('s', ['ctrl']); // 后台附着输入线程发 Ctrl+S，不抢用户当前焦点
await sleep(800);
inspect(await win.getScreenshot());
```

### 关键 API 速查
- **应用发现与打开文件**：`await cua.listApps()`、`await cua.findApps('WPS')`、`await cua.getApp('wps')`、`await cua.launchApp('notepad')`、`await cua.openFile('C:\\...\\demo.pptx')`
- **窗口与紧凑 UIA 树**：
  - `await app.getWindows()`、`await app.getWindow(windowId?)`
  - `await win.getAccessibilityTree({ maxElements: 500, maxDepth: 12, showDiff: false })` → 精简缩进文本树（自动过滤容器噪音），每行含 `[el_12]`、`role`、名称与 `@[x,y,w,h]` 窗口相对坐标。
  - `await win.getScreenshot()` → 后台 `PrintWindow` 无焦点截图并缓存缩放比。
- **Level 1 原生语义（零焦点，最稳定）**：
  - `await win.invoke('el_12')`（触发按钮/菜单/标签页）
  - `await win.setValue('el_15', '内容')`（直接写输入框）
  - `await win.performAction('el_18', 'toggle' | 'select' | 'expand' | 'collapse')`
- **Level 2 后台指针与键鼠（默认不抢用户当前焦点）**：
  - `await win.click('el_12')` 或 `await win.click([x, y])`（默认按最近截图尺寸自动等比换算为窗口物理像素；如需窗口原生像素可传 `{ coordinateSpace: 'window' }`，双击可传 `{ clickCount: 2 }`）
  - `await win.scroll([x, y], 0, -5)`
  - `await win.typeText('文本')` / `await win.paste('大段文本')` / `await win.pressKey('Enter')` / `await win.pressKey('s', ['ctrl'])`
- **Level 3/4 系统级前台强接管**（仅当目标窗口完全忽略后台消息且设置里已开启 `allowSystemInput` 时）：
  - `await win.activate()`、`await win.click([x, y], { useSystemInput: true })`、`await win.drag([x1, y1], [x2, y2])`

---

## 三、截图预算与抗死循环纪律
1. 每次 `cua_run_code` 最多向视觉模型附带最新 2 张截图；连续执行 2–3 个确定动作后再调用 `inspect(await win.getScreenshot())` 一次验收即可。
2. 若点击同一坐标/控件连续两次后画面无任何变化，说明该区域可能是自绘菜单/失焦阻塞或产生了新弹出窗口，请改用 `pressKey`、UIA 控件 `el_xx` 或检查 `await app.getWindows()`，严禁原地死循环重试。
3. **高风险红线**：发送即时消息/邮件、审批/付款/退款、覆盖或删除用户原有文件前，必须先在对话中向用户复述确认。

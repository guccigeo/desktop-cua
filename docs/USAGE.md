# Desktop CUA 使用手册

本文档详细说明 `desktop-cua` 插件的运行机制、`cua_run_code` 编程 API、四级低干扰控制模型、安全与权限体系以及常见实战踩坑排查。

---

## 一、运行环境要求

- **Node.js**：`>= 18.18.0`（纯 ESM 模块，零第三方 npm 依赖）
- **Windows（完整功能）**：Windows 10 / 11，直接使用系统内置 `powershell.exe` (v5.1) + `.NET Framework 4.8`（`UIAutomationClient`、`System.Drawing`、`System.Windows.Forms`、`Win32 API`）。
  - 首次调用桌面控制时，引擎会自动将内置 PowerShell + C# Worker 校验写入 `<dataDir>/cua-helpers/cua_windows_helper.ps1`（UTF-8 BOM）并拉起常驻进程；冷启动编译 C# 仅需约 1 秒，后续常驻 JSON-RPC 通信均为毫秒级响应。
- **macOS（轻量兼容模式）**：基于系统自带 `osascript` / `open` / `screencapture`，支持 `getCapabilities`、`listApps`、`findApps`、`launchApp`、`activate`、`screenshot`。

---

## 二、核心编程接口（Node.js SDK）

### 1. 初始化引擎与沙箱执行器

```js
import { createCuaEngine, createCuaProgramRunner } from 'desktop-cua'

const cuaEngine = createCuaEngine({
  dataDir: './.cua-data',             // 存放 cua-config.json / cua-permissions.json / cua-helpers
  defaultEnabled: true,               // 是否默认启用电脑控制
  defaultAllowSystemInput: false,     // 高危：是否默认允许系统级物理键鼠接管（建议 false）
  onMonitorEvent: (ev) => {           // 可选：推送给 PIP 悬浮窗或前端 SSE 监视器
    console.log(ev.appName, ev.actionLabel, ev.pointer)
  },
})

const programRunner = createCuaProgramRunner({
  cuaEngine,
  sessionTtlMs: 30 * 60 * 1000,       // 会话沙箱过期时间（默认 30 分钟）
  defaultTimeoutMs: 45_000,           // 单次 cua_run_code 超时（默认 45 秒）
  maxOutputChars: 24_000,             // 单次返回文本长度上限
  maxInspectImages: 2,                // 单次最多附带返回给视觉模型的最新截图张数
})
```

### 2. 在沙箱中批量执行桌面控制脚本

```js
const result = await programRunner.execute(
  'session-1',
  {
    description: '打开记事本并后台输入文本后截图',
    code: `
      const app = await cua.launchApp('notepad');
      const win = await app.getWindow();
      await win.typeText('Hello Desktop CUA');
      await sleep(300);
      inspect(await win.getScreenshot());
    `,
  },
  {
    requestApproval: async ({ appKey, displayName, method, risk }) => {
      // 在这里弹窗、命令行确认或走策略判定
      return { approved: true, scope: 'session' } // 'session' | 'always' | 'always_deny'
    },
  }
)
```

返回对象结构：
- `result.ok`：执行是否成功
- `result.opCount` / `result.opsLog`：本轮调用底层 CUA 方法的审计流水
- `result.output`：`inspect(...)` 与 `console.log(...)` 收集的文本输出
- `result.imageCount`：附带的截图数量（最多 `maxInspectImages` 张）
- `result.__imageAttachments`（非枚举属性）：`[{ data: '<base64>', mimeType: 'image/jpeg' }]`，避免 `JSON.stringify(result)` 意外把几十 KB Base64 塞入文本上下文！

> 提示：同一 `sessionId` 下，顶层声明的 `const` / `let` / `var` / `function` 会由 `hoistTopLevelBindings` 自动挂载到沙箱 `globalThis`，因此下一轮 `cua_run_code` 可以直接写 `await win.pressKey('s', ['ctrl'])` 而无需重新找窗口！

---

## 三、`cua_run_code` 完整 API 速查

### 1. 全局 `cua` 对象

| 方法 | 说明 | 示例 |
| --- | --- | --- |
| `cua.getCapabilities()` | 探测当前平台能力、后端名称及安全开关状态 | `await cua.getCapabilities()` |
| `cua.listApps()` | 枚举所有可见运行中应用（已过滤桌面/任务栏/隐藏窗口） | `await cua.listApps()` |
| `cua.findApps(query)` | 按精准权重匹配应用（进程名精确/前缀权重 450–1000 >> 窗口标题 60–140） | `await cua.findApps('wps')` |
| `cua.getApp(selector)` | 通过应用名、进程名、`pid` 或 `appHandle` 获取应用封装对象 `app` | `await cua.getApp('notepad')` 或 `await cua.getApp(12345)` |
| `cua.launchApp(target, opts?)` | 启动指定软件或命令，支持常见别名（`notepad`/`wps`/`chrome`/`edge`/`excel` 等） | `await cua.launchApp('notepad')` |
| `cua.openFile(filePath, opts?)` | **推荐**：通过系统关联直接打开 `.pptx/.xlsx/.docx/.pdf/.txt`，按 `beforeHwnds` + 文件名增量锁定新窗口返回 `win` | `const win = await cua.openFile('C:\\demo.pptx')` |

### 2. 应用对象 `app`

| 属性/方法 | 说明 |
| --- | --- |
| `app.appHandle` / `app.appKey` / `app.pid` / `app.name` / `app.title` | 应用标识元信息 |
| `await app.getWindows()` | 列出该应用当前所有顶层窗口 |
| `await app.getWindow(windowId?)` | 返回指定窗口或自动挑选激活/非最小化主窗口 `win` |
| `await app.show(windowId?)` | 后台还原窗口（不抢前台焦点，`SW_RESTORE` / `SW_SHOWNOACTIVATE`） |
| `await app.activate(windowId?)` | 置顶激活窗口（Level 3，仅必要时使用） |
| `await app.getAccessibilityTree(options?)` | 快捷读取默认窗口的紧凑 UIA 控件树 |
| `await app.getScreenshot(windowId?)` | 快捷对默认窗口进行后台无焦点截图 |

### 3. 窗口对象 `win`

| 方法 | 级别 | 说明 |
| --- | --- | --- |
| `await win.getAccessibilityTree({ maxElements=500, maxDepth=12, includeMenus=false, showDiff=false })` | Level 0 | 返回过滤布局噪音后的紧凑缩进控件树文本，每行包含 `[el_12]`、`role`、名称、值、`id=...`、可用动作和相对坐标 `@[x,y,w,h]` |
| `await win.getState(options?)` | Level 0 | 同上，但额外返回结构化 `elements` 数组与增量 `diff`（`added` / `removed` / `changed`） |
| `await win.getScreenshot()` | Level 0 | 使用 `PrintWindow(PW_RENDERFULLCONTENT)` 后台捕获无遮挡窗口截图（自动黑屏探测降级、DWM 阴影裁边、<=420KB 有界 JPEG 编码），并刷新 `ShotScaleCache` |
| `await win.invoke(elId)` | Level 1 | 通过 UIA `InvokePattern` / `SelectionItemPattern` / `TogglePattern` 触发按钮/菜单/标签页，零焦点干扰（支持传 `'el_12'` 或数字 `12`） |
| `await win.setValue(elId, value)` | Level 1 | 通过 UIA `ValuePattern.SetValue` 直接写入输入框，支持中文且不抢焦点 |
| `await win.performAction(elId, action, value?)` | Level 1 | 语义执行 `'invoke' | 'toggle' | 'select' | 'expand' | 'collapse' | 'setValue'` |
| `await win.listActions(elId?)` | Level 0 | 查看某个控件支持的语义动作列表 |
| `await win.click(target, opts?)` | Level 2 | `target` 可传 `'el_12'`、`12` 或 `[x, y]` 坐标。默认后台 `ChildWindowFromPointEx` + `WM_MOUSEMOVE` + `DOWN/UP`（Win32 `BUTTON` 自动走 `BM_CLICK`）；传入 `[x, y]` 时**默认按最近一次截图尺寸自动等比映射回窗口物理像素** |
| `await win.typeText(text, opts?)` | Level 2 | 附着目标窗口输入线程，向后台焦点子控件发送 `WM_CHAR`；传 `elementId` 时优先尝试 `setValue` |
| `await win.paste(text, opts?)` | Level 2 | 写入系统剪贴板后：经典 `EDIT` 控件发送 `WM_PASTE`，现代 WinUI3/WPS/Electron 控件自动回退后台 `Ctrl+V` |
| `await win.pressKey(key, modifiers?, opts?)` | Level 2 | 支持 `'s', ['ctrl']`、`'F4', ['alt']`、`'Enter'` 等；`Alt+F4` 自动投递 `WM_SYSCOMMAND SC_CLOSE`，`Alt+*` 走 `WM_SYSKEYDOWN + KF_ALTDOWN` |
| `await win.scroll(target, dx?, dy?, opts?)` | Level 2 | 在指定坐标或控件处发送后台滚轮消息 `WM_MOUSEWHEEL`（垂直 `dy` 正数向上、负数向下） |
| `await win.selectText(elId?, opts?)` | Level 2 | 选中控件内文本（后台 `EM_SETSEL`） |
| `await win.show()` | Level 2 | 后台显示/取消最小化，不抢焦点 |
| `await win.activate()` | Level 3 | 置顶激活窗口到前台 |
| `await win.mouseMove(target, opts?)` | Level 3 | 移动物理鼠标光标（受 `allowSystemInput` 保护） |
| `await win.drag(fromPt, toPt, opts?)` | Level 3 | 物理鼠标平滑拖拽（受 `allowSystemInput` 保护） |
| `await win.toggleMouse(button, 'down'|'up', opts?)` | Level 2/3 | 按下或释放鼠标键 |

### 4. 沙箱内置辅助函数

- `inspect(...values)`：向模型输出调试文本或截图对象（例如 `inspect(await win.getScreenshot())`）。
- `sleep(ms)`：异步等待（单次上限 `10,000ms`），用于等待软件渲染动画或弹窗出现。
- `console.log / warn / error`：等价于 `inspect(...)`。

---

## 四、四级安全与权限控制机制

`cua-engine.mjs` 将所有桌面操作严格划分了 4 个控制层级，并配合两道安全门禁：

1. **全局总开关（`config.enabled`）**
   - 关闭后，除 `getCapabilities` 外的所有方法全部拒绝执行（返回 `code: 'CUA_DISABLED'`）。
2. **高权限物理键鼠隔离（`config.allowSystemInput`，默认 `false`）**
   - 默认只允许 Level 0（只读）、Level 1（UIA 语义直调）、Level 2（后台窗口消息）。
   - 任何传了 `{ useSystemInput: true }` 的调用，以及 `mouseMove`、`drag` 方法，若未显式开启 `allowSystemInput`，均被拦截并返回 `code: 'SYSTEM_INPUT_DISABLED'`。
3. **逐应用授权持久化（`cua-permissions.json`）**
   - `getCapabilities`、`listApps`、`findApps` 豁免审批。
   - 对其他所有操作，引擎先通过 `_peekTarget` / `appHandle` / `windowId` / 进程路径解析出标准化 `appKey`（如 `wps.exe`、`notepad.exe`）。
   - 若该应用尚无授权记录，触发 `requestApproval({ appKey, displayName, method, params, risk })`：
     - `approved: true, scope: 'always'` → 持久化写入 `cua-permissions.json`；
     - `approved: true, scope: 'session'` → 仅本次进程内存有效；
     - `approved: false, scope: 'always_deny'` → 持久化永久禁止该应用；
   - 可随时调用 `cuaEngine.revokeAppPermission(appKey)` 或 `'__all__'` 重置授权。

---

## 五、单步底层调用（兼容模式）

除 `cua_run_code` 外，如果外层模型不支持编写代码，也可直接调用单步方法 `cuaEngine.callMethod(method, params, { requestApproval })`，支持全部 26 个 CUA 方法（枚举见 `CUA_METHODS`）。

---

## 六、实战注意事项与最佳实践

1. **坐标空间切换**：
   - 当你调用 `win.click([x, y])` 时，默认假设 `[x, y]` 来源于最近一次 `win.getScreenshot()` 返回图片的像素坐标，C# Worker 会依据 `ShotScaleCache` 自动换算成窗口实际物理像素。
   - 如果你的 `[x, y]` 直接取自 `getAccessibilityTree` 输出的 `@[rx, ry, w, h]`（窗口相对坐标），请传入 `{ coordinateSpace: 'window' }`，或者直接传控件 ID（如 `win.click('el_12')`）由引擎自行算中心点！
2. **Windows 11 WinUI3 记事本**：
   - 新版记事本打开时常自动恢复历史标签页，且后台状态对 `Ctrl+N` 不敏感。推荐直接通过控件树定位 `id=AddButton`（「添加新标签页」）并调用 `win.invoke('el_xx')`。
3. **防止 Agent 在查找下载文件时卡死**：
   - 配套引入 `detectBroadRecursiveScan(command)` 拦截全盘递归命令（如 `Get-ChildItem C:\ -Recurse`），并用 `SKILL.md` 引导 Agent 直接读取浏览器进程命令行的 `--user-data-dir` 与 `Preferences` 中的 `download.default_directory`。
4. **单回合多截图优化**：
   - `cuaProgramRunner` 仅将最近 2 张截图随工具结果传回模型；在多轮大模型循环前，务必再调用 `pruneHistoricalMessageImages(messages, 2)` 裁剪掉更早轮次的历史大图，使长任务 Token 消耗稳定在数万而非数十万级别。

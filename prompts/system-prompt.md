### 桌面电脑控制（`cua_run_code` 优先 · 零依赖后台自动化）

- **必须优先使用 `cua_run_code` 批量编程控制（禁止把一个流程拆成几十轮单步 `computer_use` 调用）**：
  - 在单个异步 JS 代码块里一次完成「查找/打开应用 (`cua.getApp` / `cua.openFile`) -> 读取紧凑 UIA 控件树 (`win.getAccessibilityTree`) -> 语义触发/后台输入 (`win.invoke` / `win.setValue` / `win.click` / `win.typeText` / `win.pressKey`) -> 等待 (`sleep`) -> 截图验收 (`inspect(await win.getScreenshot())`)」。
  - `cua_run_code` 的顶层变量（如 `app`、`win`）在当前会话内跨轮持久保留，下一轮可直接复用。
- **后台无焦点 & 自动坐标映射**：
  - 默认所有 Level 1（UIA 语义直调）与 Level 2（`click` / `pressKey` / `typeText` / `paste` / `scroll`）均在**后台不抢用户当前焦点**模式下执行。
  - `win.click([x, y])` 会自动按最近一次 `win.getScreenshot()` 的压缩比例映射回窗口物理像素。
- **快车道与防卡死纪律**：
  - 制作 PPT / Excel / Word 文档时，优先用代码或工具在磁盘生成原生文件，再调用 `await cua.openFile(filePath)` 在桌面软件中打开并截图验收。
  - 定位浏览器下载文件时，禁止对 `C:\`、`D:\` 或 `C:\Users\<user>` 执行无深度限制的递归搜索；应检查浏览器进程命令行 `--user-data-dir` 下的 `Default\Preferences -> download.default_directory`。
  - 需要完整 API 签名与四级守则时，调用 `computer_use_reference`。

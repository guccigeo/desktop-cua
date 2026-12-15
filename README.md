# Desktop CUA (`desktop-cua`)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/Node.js-%3E%3D18.18-green.svg)](package.json)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-Zero-brightgreen.svg)](package.json)

**零外部依赖、高性能后台无焦点桌面电脑控制（Computer Use）开源插件。**

本插件最初借鉴了 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 的 CUA 思想，并在真实 Windows 生产办公环境（WPS Office、Chrome/Edge、Windows 11 WinUI3 记事本等）中完成深度重构与实战优化。打包或部署时**无需 Python、无需 `pip` 包、无需 .NET SDK 编译原生 `.exe`，甚至无需 `npm install` 第三方运行时依赖**——只要系统是 Windows 10/11 + Node.js >= 18.18 即可开箱即用。

---

## 核心优势（相比原生 DSH 与传统截图点击方案）

| 能力维度 | 传统单步截图点击 | 原生 DSH `cua-windows` | **Desktop CUA（本插件）** |
| --- | --- | --- | --- |
| **运行依赖** | 需安装 Python + `uiautomation` / `pyautogui` / `Pillow` | 需 .NET SDK 编译原生 C# 工程 | **100% 零依赖**：Node 内置模块 + Windows 自带 PowerShell 5.1 / `.NET Framework 4.8` 常驻 JSON-RPC Worker |
| **调用范式** | 每点击一次思考 1 轮（10–25 轮） | `cua_run_code` 批处理沙箱 | **`cua_run_code` 持久化 `vm.Context` 沙箱**，顶层变量跨轮自动提升保留（`hoistTopLevelBindings`），1–3 轮完成整套流程 |
| **窗口与文件锁窗** | 容易点歪或串扰用户其他窗口 | 基础 `launchApp` / `getApp` | **`ScoreAppMatch` 进程名优先权重（450–1000 分远高于窗口标题 60–140 分）+ `cua.openFile` 增量 `beforeHwnds` / `fileStem` 排他锁窗**，打开新 PPT/表格绝不误伤用户原有文档 |
| **后台按键与关闭** | 必须抢前台焦点；`Alt+F4` 常在子控件失焦 | 线程附着基础实现 | **`Alt+F4` 向顶层 `hwnd` 投递 `WM_SYSCOMMAND SC_CLOSE`**；**`Alt+*` 走 `WM_SYSKEYDOWN` + `KF_ALTDOWN`**，彻底消除 Win11 记事本误输入 `'n'` 等串字问题 |
| **后台点击与粘贴** | 依赖前台鼠标移动 | 基础窗口消息 | **`ChildWindowFromPointEx` + `WM_MOUSEMOVE` + `DOWN/UP` + Win32 `BM_CLICK`**；`paste` 在非 `EDIT` 现代控件（WinUI3/WPS/Electron）自动回退后台 `Ctrl+V`；`ShotScaleCache` 自动等比还原截图物理坐标 |
| **多轮 Token 控制** | 历史大图堆积，迅速膨胀到 500K+ Tokens | 附件存储投影 | **双层防护**：单轮 `inspect()` 最多保留最新 2 张截图；内置 **`pruneHistoricalMessageImages`** 中间件对历史消息截图滑动窗口裁剪 |
| **可视化监控与安全** | 黑盒操作，或不断抢夺用户鼠标 | Electron `app-cast` | **可选无焦点 `360×248` 画中画（PIP）浮窗**（带红圈点击指示器）+ **总开关 / `allowSystemInput` 隔离 / 逐应用持久化权限管控** |

---

## 目录结构

```text
desktop-cua/
├── bin/
│   ├── desktop-cua-mcp.mjs           # 开箱即用的 MCP (stdio) 可执行入口
│   └── desktop-cua-server.mjs        # 开箱即用的本地 HTTP / REST / SSE 服务入口
├── src/
│   ├── index.mjs                     # 统一模块导出入口
│   ├── cua-engine.mjs                # 核心零依赖引擎（内嵌 .NET 4.8 + Win32/UIA Worker 与安全网关）
│   ├── cua-program-runner.mjs        # 持久化 JS 沙箱执行器（cua_run_code）
│   ├── adapters/
│   │   ├── mcp-server.mjs            # 零依赖 MCP stdio 服务器（支持 JSONL & Content-Length）
│   │   ├── openai-tools.mjs          # OpenAI / DeepSeek / Anthropic / Pi-Agent 工具适配器
│   │   └── http-server.mjs           # 跨语言 HTTP / REST / SSE 服务桥接
│   ├── middleware/
│   │   └── context-guard.mjs         # 历史截图滑动裁剪 & 全盘递归扫描防卡死拦截器
│   ├── monitor/
│   │   └── electron-pip-monitor.mjs  # Electron 无焦点画中画（PIP）实时监视窗控制器
│   └── ui/
│       └── trace-labels.mjs          # 前端工具调用步骤可读文案转换器
├── scripts/
│   └── cua_windows_helper.ps1        # 独立同步版 PowerShell + C# Worker 源码（方便审计与调试）
├── skills/
│   └── computer-use/SKILL.md         # 面向 AI Agent 的标准 Skill 规范文档
├── prompts/
│   └── system-prompt.md              # 可直接注入任意 Agent 的系统提示词片段
├── examples/
│   ├── openai-deepseek-loop.mjs      # DeepSeek / OpenAI 完整多轮视觉闭环示例
│   ├── python-agent-client.py        # Python Agent 通过 HTTP 桥接控制桌面示例
│   └── electron-integration.mjs      # Electron 应用集成引擎 + PIP 悬浮窗示例
├── docs/
│   ├── USAGE.md                      # 详细使用手册与完整 API 参考
│   └── INTEGRATION.md                # 对接其他 Agent 框架（MCP / OpenAI / LangGraph / Pi-Agent / Electron）指南
└── tests/
    ├── unit.test.mjs                 # 单元测试（零依赖 node --test）
    └── e2e-windows.test.mjs          # Windows 真机 WinForms 端到端回归测试
```

---

## 快速开始

### 方式 1：作为 MCP 工具直接接入 Claude Code / Cursor / Antigravity / Cline

无需安装任何依赖，直接在您的 MCP 客户端配置中加入：

```json
{
  "mcpServers": {
    "desktop-cua": {
      "command": "node",
      "args": ["/path/to/desktop-cua/bin/desktop-cua-mcp.mjs", "--consent=auto"]
    }
  }
}
```

### 方式 2：在 Node.js / DeepSeek / OpenAI Agent 中直接导入

```js
import {
  createCuaEngine,
  createCuaProgramRunner,
  createCuaToolKit,
  pruneHistoricalMessageImages,
} from './src/index.mjs'

const cuaEngine = createCuaEngine({ dataDir: './.cua-data' })
const programRunner = createCuaProgramRunner({ cuaEngine })
const toolkit = createCuaToolKit({
  cuaEngine,
  programRunner,
  requestApproval: async () => ({ approved: true, scope: 'session' }),
})

// 1. 直接把 toolkit.openAiTools 传给 OpenAI / DeepSeek Chat Completions
// 2. 执行工具：const outcome = await toolkit.executeToolCall(name, args)
// 3. 发送前用 pruneHistoricalMessageImages(messages, 2) 裁剪历史截图
```

### 方式 3：作为本地 HTTP 服务提供给 Python / LangGraph / Go / Rust

```bash
node ./bin/desktop-cua-server.mjs --port=4789
```

随后任意语言通过 `POST http://127.0.0.1:4789/api/cua/run-code` 即可控制本机桌面。

---

## 运行验证测试

```bash
# 运行核心单元测试（沙箱变量提升、历史图片裁剪、防全盘递归拦截、MCP & HTTP 协议）
npm test

# 在 Windows 本机运行真实桌面窗口（WinForms）全链路端到端验证
npm run test:e2e

# 运行全部测试
npm run test:all
```

---

## 详细文档

- **使用指南与完整 API 手册**：[docs/USAGE.md](docs/USAGE.md)
- **对接其他 Agent 的 5 种标准方式**：[docs/INTEGRATION.md](docs/INTEGRATION.md)
- **Agent 行为规范 Skill**：[skills/computer-use/SKILL.md](skills/computer-use/SKILL.md)

## 开源协议

基于 [MIT License](LICENSE) 开源。部分架构理念参考并致谢 DeepSeek Harness (`MIT`)。

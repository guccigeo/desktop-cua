# 对接其他 Agent 的方式（Integration Guide）

`desktop-cua` 采用**内核与协议适配器解耦**架构，无论目标 Agent 运行在什么语言或框架下，都可以用极低成本完成深度对接。本文档提供 **5 种开箱即用的标准接入方式**。

---

## 方式一：通过 MCP (`stdio`) 接入（零代码改动 · 推荐桌面/CLI Agent）

适合 **Claude Desktop、Claude Code、Cursor、Windsurf、Cline、Roo Code、Cherry Studio、Antigravity** 等支持 Model Context Protocol 的客户端。

### 1. 暴露的工具清单

启动 `bin/desktop-cua-mcp.mjs` 后，MCP Server 会自动暴露以下 4 个标准工具及 1 个 Prompt 模板：
- `computer_use_reference`：返回完整 API 指南与四级低干扰规范（只读）。
- `cua_run_code`：在持久化沙箱内批量执行桌面控制脚本，并自动将截图以原生 MCP `{ type: "image", data, mimeType }` 多模态块返回。
- `computer_use`：单步应急兜底工具（传 `--no-single-step` 可隐藏以强制模型走批处理）。
- `cua_reset`：重置当前连接的脚本沙箱变量而不丢失应用授权。

### 2. 客户端配置示例

```json
{
  "mcpServers": {
    "desktop-cua": {
      "command": "node",
      "args": [
        "D:/path/to/desktop-cua/bin/desktop-cua-mcp.mjs",
        "--consent=auto",
        "--data-dir=D:/path/to/.cua-data"
      ]
    }
  }
}
```

可用 CLI 参数：
- `--consent=auto|elicit|deny`：
  - `auto`（默认）：本地开发者使用免弹窗放行；
  - `elicit`：当 MCP 客户端声明支持 `capabilities.elicitation` 时，自动弹出原生 MCP 确认框询问「本次会话允许 / 永久允许 / 拒绝」；
  - `deny`：仅允许预先在 `cua-permissions.json` 中授权的应用。
- `--allow-system-input`：允许 Level 3 前台物理键鼠（默认关闭）。
- `--no-single-step`：隐藏 `computer_use` 单步工具，强迫大模型全部走 `cua_run_code` 批处理。
- `--data-dir=<path>`：指定配置与权限持久化目录。

---

## 方式二：接入 OpenAI / DeepSeek / OpenRouter / Anthropic 原生对话循环

适合**自研 Node.js / TypeScript Agent 循环**，可完整享受**历史截图滑动窗口裁剪（节省 80%+ Token）**与**全盘扫描防卡死保护**。

### 核心接线代码

```js
import fs from 'node:fs'
import {
  createCuaEngine,
  createCuaProgramRunner,
  createCuaToolKit,
  pruneHistoricalMessageImages,
  detectBroadRecursiveScan,
} from 'desktop-cua'

const cuaEngine = createCuaEngine({ dataDir: './.cua-data' })
const programRunner = createCuaProgramRunner({ cuaEngine })
const toolkit = createCuaToolKit({
  cuaEngine,
  programRunner,
  defaultSessionId: 'my-session',
  requestApproval: async ({ appKey, displayName, method, risk }) => {
    // 接入您的终端/WebSocket/前端审批逻辑
    return { approved: true, scope: 'always' }
  },
})

// 1. 工具定义（按所用模型 SDK 选择）：
// - OpenAI / DeepSeek Chat Completions: toolkit.openAiTools
// - OpenAI Responses API: toolkit.responsesTools
// - Anthropic Messages API: toolkit.anthropicTools

// 2. 每次请求大模型前，裁剪历史截图仅保留最近 2 张（防 Token 膨胀）：
const safeMessages = pruneHistoricalMessageImages(messages, 2, 1048576)

// 3. 模型返回 tool_calls 后执行并格式化回传：
const outcome = await toolkit.executeToolCall(tc.function.name, tc.function.arguments)

// OpenAI / DeepSeek Chat Completions 推荐 imageMode: 'user_followup'（绝大多数网关兼容性最好）
const toolMessages = toolkit.toOpenAiToolMessages(tc.id, outcome, {
  imageMode: 'user_followup', // 或 'tool_multipart'
})
messages.push(...toolMessages)

// 若使用 Anthropic Claude：
// const toolResultBlock = toolkit.toAnthropicToolResult(toolUse.id, outcome)
```

> 完整可运行多轮闭环源码见：[examples/openai-deepseek-loop.mjs](../examples/openai-deepseek-loop.mjs)。
> 如果你的 Agent 同时带有本地终端执行工具（如 `run_command`），请在执行前调用 `detectBroadRecursiveScan(command)`，拦截全盘递归命令防止找文件卡死。

---

## 方式三：接入 Pi-Agent（`@mariozechner/pi-coding-agent` / `@earendil-works/pi-coding-agent`）

如果您使用的是 Pi-Agent（`@mariozechner/pi-coding-agent` / `@earendil-works/pi-coding-agent`）架构，接入只需 **4 步**：

1. **直接注入工具数组**：
   ```js
   const toolkit = createCuaToolKit({ cuaEngine, programRunner })
   // 直接展开加入 AgentSession 的 customTools
   const customTools = [
     ...yourOtherTools,
     ...toolkit.piAgentTools,
   ]
   ```
   `toolkit.piAgentTools` 中的每个工具已实现标准 `{ name, label, description, parameters, execute(toolCallId, params, signal, onUpdate, ctx) }` 签名，并自动把图片转成 `{ type: 'image', data, mimeType }` 块。
2. **注入 Skill 或 System Prompt**：
   - 将 [skills/computer-use/SKILL.md](../skills/computer-use/SKILL.md) 放入您的 Skills 目录，或把 [prompts/system-prompt.md](../prompts/system-prompt.md) 拼入系统提示词。
3. **接入审批上下文**：
   在调用工具执行器时，可通过 `ctx.requestApproval` 传入您的交互式审批回调；或者将工具包装后注入逐应用授权弹窗。
4. **接入前端步骤中文美化**：
   在前端 UI 渲染工具调用日志时，调用 `describeCuaToolCall(toolName, args)`（来自 `desktop-cua/ui/trace-labels`）即可自动获得「操作电脑 · ...」等语义化标题。

---

## 方式四：通过 HTTP / REST / SSE 桥接接入 Python / Go / Rust / Web Agent

适合 **LangChain、LangGraph、CrewAI、AutoGen、OpenAI Agents SDK (Python)、Dify/Coze 本地插件、Go/Rust Agent** 等跨语言场景。

### 1. 启动 HTTP 服务

```bash
node ./bin/desktop-cua-server.mjs --port=4789 --token=my-secret-token
```

### 2. 核心接口列表

| 方法与路径 | 说明 | 请求体 / 参数示例 |
| --- | --- | --- |
| `GET /health` | 健康检查 | `200 { ok: true, platform: "win32" }` |
| `GET /api/cua/status` | 查看引擎就绪状态、配置开关、已保存应用权限列表 | - |
| `GET /api/cua/tools/openai` | 直接拉取 OpenAI Function Calling 格式 `tools` JSON | - |
| `GET /api/cua/guidance` | 拉取提示词指导与支持的方法列表 | - |
| `POST /api/cua/run-code` | 执行批量 JS 脚本，返回文本输出与 `images: [{ data, mimeType }]` | `{ "sessionId": "s1", "description": "...", "code": "..." }` |
| `POST /api/cua/call` | 调用单个底层 CUA 方法 | `{ "method": "listApps", "params": {} }` |
| `POST /api/cua/config` | 更新开关配置 | `{ "enabled": true, "allowSystemInput": false }` |
| `POST /api/cua/grant` | 预授权指定应用 | `{ "appKey": "wps.exe", "decision": "always_allow", "displayName": "WPS" }` |
| `POST /api/cua/revoke` | 撤销指定或全部应用授权 | `{ "appKey": "wps.exe" }` 或 `{ "all": true }` |
| `POST /api/cua/reset` | 清空指定会话的沙箱变量 | `{ "sessionId": "s1" }` |
| `GET /api/cua/events` | **SSE 实时事件流**（接收后台操作标签、点击坐标与预览图帧） | `text/event-stream` |

### 3. Python 接入示例

见完整可运行脚本：[examples/python-agent-client.py](../examples/python-agent-client.py)。在 LangGraph / OpenAI Python SDK 中，只需把 `GET /api/cua/tools/openai` 的返回传给模型，并在工具节点调用 `POST /api/cua/run-code` 即可。

---

## 方式五：在 Electron 桌面软件中深度集成（含无焦点 PIP 悬浮窗）

如果您正在开发自己的 Electron 桌面客户端，想复刻「Agent 在后台操控 WPS/浏览器，屏幕左上角弹出一个不抢焦点的实时小窗监控（带红圈点击位置 + 一键切过去/隐藏）」体验：

1. 在 Electron 主进程中创建 `createCuaMonitorController` 并接入 `createCuaEngine({ onMonitorEvent })`：
   - 完整示例代码见：[examples/electron-integration.mjs](../examples/electron-integration.mjs)。
2. 悬浮窗默认使用 `focusable: false` + `win.showInactive()`，用户继续在当前窗口打字/办公完全不会失去焦点。
3. 在前端「系统设置」页面调用 HTTP 桥接的 `/api/cua/status`、`/api/cua/config`、`/api/cua/revoke` 接口，即可提供完整的总开关、系统级物理键鼠高风险开关和逐应用「再次询问」管理能力。

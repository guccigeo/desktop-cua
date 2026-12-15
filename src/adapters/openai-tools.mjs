/**
 * desktop-cua — Universal OpenAI / DeepSeek / Anthropic / Pi-Agent Tool Adapter
 */
import { CUA_METHODS } from '../cua-engine.mjs'

export function extractImagesAndText(rawResult) {
  const images = []
  let cleanResult = rawResult
  if (rawResult && typeof rawResult === 'object') {
    if (Array.isArray(rawResult.__imageAttachments) && rawResult.__imageAttachments.length > 0) {
      for (const att of rawResult.__imageAttachments) {
        if (att && typeof att.data === 'string' && att.data.length > 0) {
          images.push({
            data: String(att.data),
            mimeType: String(att.mimeType || 'image/jpeg'),
          })
        }
      }
      const { __imageAttachments, ...rest } = rawResult
      cleanResult = rest
    } else if (
      rawResult.__imageAttachment &&
      typeof rawResult.__imageAttachment.data === 'string' &&
      rawResult.__imageAttachment.data.length > 0
    ) {
      images.push({
        data: String(rawResult.__imageAttachment.data),
        mimeType: String(rawResult.__imageAttachment.mimeType || 'image/jpeg'),
      })
      const { __imageAttachment, ...rest } = rawResult
      cleanResult = rest
    } else if (
      rawResult.ok &&
      typeof rawResult.base64 === 'string' &&
      rawResult.base64.length > 0
    ) {
      const { base64, ...rest } = rawResult
      images.push({
        data: String(base64),
        mimeType: String(rawResult.mimeType || 'image/jpeg'),
      })
      cleanResult = {
        ...rest,
        note: rest.note || '已完成窗口截图并附带给视觉模型识别。',
      }
    }
  }

  const rawText = typeof cleanResult === 'string' ? cleanResult : JSON.stringify(cleanResult, null, 2)
  const text = rawText.length > 36_000 ? `${rawText.slice(0, 36_000)}…(已截断)` : rawText
  return {
    ok: cleanResult?.ok !== false,
    text,
    images,
    raw: cleanResult,
  }
}

export function buildToolSchemas({
  includeSingleStep = true,
  includeReference = true,
  includeReset = false,
} = {}) {
  const schemas = [
    {
      name: 'cua_run_code',
      label: '批量控制桌面软件（首选）',
      description:
        '在持久化会话沙箱中批量执行多步桌面控制脚本（如一次性完成找应用/打开文件 -> 读取紧凑 UIA 控件树 -> 过滤点击 -> 输入/快捷键 -> 等待 -> 截图验收），顶层变量跨轮保留。' +
        '全局可用对象：cua.listApps() / cua.findApps(q) / cua.getApp(name) / cua.launchApp(name, opts?) / cua.openFile(filePath)，' +
        'app.getWindows() / app.getWindow(id?) / app.show() / app.activate()，' +
        'win.getAccessibilityTree({maxElements,maxDepth}) / win.getScreenshot() / win.click(elIdOrXY) / win.invoke(elId) / ' +
        'win.setValue(elId, val) / win.typeText(text) / win.paste(text) / win.pressKey(key, modifiers?) / win.scroll([x,y], dx, dy)，' +
        '以及 inspect(...values) 返回文字或截图，sleep(ms) 等待。',
      parameters: {
        type: 'object',
        properties: {
          code: {
            type: 'string',
            description:
              '要执行的异步 JS 代码块（支持顶层 await、数组坐标如 win.click([350, 210])、快捷键 win.pressKey("s", ["ctrl"]) 及 inspect(...)）',
          },
          description: {
            type: 'string',
            description: '简洁说明本批操作意图（例如“枚举窗口、读取控件树并后台截图”）',
          },
        },
        required: ['code'],
        additionalProperties: false,
      },
    },
  ]

  if (includeSingleStep) {
    schemas.push({
      name: 'computer_use',
      label: '电脑控制（单步兜底，优先用 cua_run_code）',
      description:
        '【仅单步应急兜底；日常请优先调用 cua_run_code 批量执行以免慢速多轮！】受控操作本机桌面应用窗口（Windows UIA 控件树/后台截图/语义触发/模拟输入）。',
      parameters: {
        type: 'object',
        properties: {
          method: {
            type: 'string',
            enum: CUA_METHODS,
            description:
              'CUA 协议方法名，如 getCapabilities / listApps / findApps / getApp / launchApp / listWindows / getState / getAccessibilityTree / invoke / setValue / click / typeText / paste / pressKey / scroll / screenshot 等',
          },
          params: {
            type: 'object',
            description: '传给该方法的参数对象（例如 { appHandle, windowId, elementId, value, x, y, useSystemInput }）',
          },
        },
        required: ['method'],
        additionalProperties: false,
      },
    })
  }

  if (includeReference) {
    schemas.push({
      name: 'computer_use_reference',
      label: '查看电脑控制规范',
      description: '返回电脑控制（Computer Use）的四级低干扰守则、常用方法参数速查及当前引擎授权状态。',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    })
  }

  if (includeReset) {
    schemas.push({
      name: 'cua_reset',
      label: '重置电脑控制脚本沙箱',
      description: '清空当前会话中 cua_run_code 缓存的顶层变量，不影响已授权的应用权限或桌面窗口本身。',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    })
  }

  return schemas
}

export function createCuaToolKit({
  cuaEngine,
  programRunner,
  defaultSessionId = 'default',
  requestApproval,
  includeSingleStep = true,
  includeReference = true,
  includeReset = false,
} = {}) {
  if (!cuaEngine) throw new Error('createCuaToolKit 需要传入 cuaEngine')
  if (!programRunner) throw new Error('createCuaToolKit 需要传入 programRunner')

  const schemas = buildToolSchemas({ includeSingleStep, includeReference, includeReset })

  const openAiTools = schemas.map((s) => ({
    type: 'function',
    function: {
      name: s.name,
      description: s.description,
      parameters: s.parameters,
    },
  }))

  const responsesTools = schemas.map((s) => ({
    type: 'function',
    name: s.name,
    description: s.description,
    parameters: s.parameters,
  }))

  const anthropicTools = schemas.map((s) => ({
    name: s.name,
    description: s.description,
    input_schema: s.parameters,
  }))

  async function executeToolCall(name, rawArgs = {}, execOpts = {}) {
    let args = rawArgs
    if (typeof args === 'string') {
      try {
        args = args.trim() ? JSON.parse(args) : {}
      } catch (err) {
        return extractImagesAndText({ ok: false, error: `工具参数 JSON 解析失败: ${err.message}` })
      }
    }
    args = args && typeof args === 'object' ? args : {}
    const sid = String(execOpts.sessionId || defaultSessionId)
    const approvalFn = execOpts.requestApproval ?? requestApproval

    if (name === 'cua_run_code') {
      const raw = await programRunner.execute(
        sid,
        {
          code: String(args.code || ''),
          description: String(args.description || ''),
          ...(args.timeoutMs ? { timeoutMs: Number(args.timeoutMs) } : {}),
        },
        { requestApproval: approvalFn }
      )
      return extractImagesAndText(raw)
    }

    if (name === 'computer_use') {
      const method = String(args.method || '').trim()
      const params = args.params && typeof args.params === 'object' ? args.params : {}
      const raw = await cuaEngine.callMethod(method, params, { requestApproval: approvalFn })
      return extractImagesAndText(raw)
    }

    if (name === 'computer_use_reference') {
      const status = await cuaEngine.getStatus()
      return extractImagesAndText({
        ok: true,
        ...cuaEngine.getGuidance(),
        status,
      })
    }

    if (name === 'cua_reset') {
      programRunner.clearSession(sid)
      return extractImagesAndText({
        ok: true,
        reset: true,
        sessionId: sid,
        message: '已重置本会话的 cua_run_code 沙箱变量环境（应用授权保持不变）。',
      })
    }

    return extractImagesAndText({ ok: false, error: `未知的 CUA 工具: ${name}` })
  }

  /**
   * Convert an execution outcome into OpenAI/DeepSeek Chat Completions messages.
   * When `imageMode === 'user_followup'` (default, most compatible across OpenAI/DeepSeek gateways),
   * images are appended as a follow-up `role: 'user'` multimodal message after the `role: 'tool'` text message.
   * When `imageMode === 'tool_multipart'`, images are embedded directly into `role: 'tool'` content parts.
   */
  function toOpenAiToolMessages(toolCallId, outcome, { imageMode = 'user_followup' } = {}) {
    if (outcome.images.length > 0 && imageMode === 'tool_multipart') {
      return [
        {
          role: 'tool',
          tool_call_id: toolCallId,
          content: [
            { type: 'text', text: outcome.text },
            ...outcome.images.map((img) => ({
              type: 'image_url',
              image_url: { url: `data:${img.mimeType};base64,${img.data}` },
            })),
          ],
        },
      ]
    }
    const msgs = [
      {
        role: 'tool',
        tool_call_id: toolCallId,
        content: outcome.text,
      },
    ]
    if (outcome.images.length > 0) {
      msgs.push({
        role: 'user',
        content: [
          { type: 'text', text: `[工具 ${toolCallId} 返回的桌面窗口截图，共 ${outcome.images.length} 张]` },
          ...outcome.images.map((img) => ({
            type: 'image_url',
            image_url: { url: `data:${img.mimeType};base64,${img.data}` },
          })),
        ],
      })
    }
    return msgs
  }

  function toAnthropicToolResult(toolUseId, outcome) {
    const content = [{ type: 'text', text: outcome.text }]
    for (const img of outcome.images) {
      content.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: img.mimeType || 'image/jpeg',
          data: img.data,
        },
      })
    }
    return {
      type: 'tool_result',
      tool_use_id: toolUseId,
      is_error: !outcome.ok,
      content,
    }
  }

  const piAgentTools = schemas.map((s) => ({
    name: s.name,
    label: s.label,
    description: s.description,
    parameters: s.parameters,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const outcome = await executeToolCall(s.name, params, {
        sessionId: ctx?.sessionId || defaultSessionId,
        requestApproval: ctx?.requestApproval,
      })
      const content = [{ type: 'text', text: outcome.text }]
      for (const img of outcome.images) {
        content.push({ type: 'image', data: img.data, mimeType: img.mimeType })
      }
      return {
        content,
        details: outcome.raw,
      }
    },
  }))

  return {
    schemas,
    openAiTools,
    responsesTools,
    anthropicTools,
    piAgentTools,
    executeToolCall,
    toOpenAiToolMessages,
    toAnthropicToolResult,
  }
}

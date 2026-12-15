/**
 * desktop-cua — Zero-Dependency MCP (Model Context Protocol) stdio Server
 *
 * Compatible with Claude Desktop, Claude Code, Cursor, Windsurf, Cline, Antigravity,
 * and any MCP host supporting stdio JSON-RPC 2.0 (newline-delimited or Content-Length framed).
 */
import { createRequire } from 'node:module'
import { createCuaEngine } from '../cua-engine.mjs'
import { createCuaProgramRunner } from '../cua-program-runner.mjs'
import { buildToolSchemas, extractImagesAndText } from './openai-tools.mjs'

const require = createRequire(import.meta.url)
const pkg = require('../../package.json')

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05']

const MCP_INSTRUCTIONS =
  'Desktop CUA (Zero-Dependency Windows UIA/Win32): observe and operate desktop applications safely. ' +
  'Call `computer_use_reference` before writing your first `cua_run_code` script to confirm the exact API signatures and 4-level rules. ' +
  'Prefer batching multi-step operations inside `cua_run_code` (whose top-level bindings persist across calls in the same session). ' +
  'Call `cua_reset` to clear retained variables without revoking permissions.'

export function createCuaMcpServer({
  cuaEngine,
  programRunner,
  consentMode = 'auto',
  sessionId = 'mcp-default',
  includeSingleStep = true,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  let ownedEngine = null
  if (!cuaEngine) {
    ownedEngine = createCuaEngine()
    cuaEngine = ownedEngine
  }
  if (!programRunner) {
    programRunner = createCuaProgramRunner({ cuaEngine })
  }

  let framingMode = 'jsonl' // auto-switches to 'content-length' if client sends Content-Length header
  let clientCapabilities = {}
  let rpcOutSeq = 0
  const pendingClientRequests = new Map()
  let callQueue = Promise.resolve()

  const schemas = buildToolSchemas({
    includeSingleStep,
    includeReference: true,
    includeReset: true,
  })

  const toolDefinitions = schemas.map((s) => {
    const isReadOnly = s.name === 'computer_use_reference'
    const isReset = s.name === 'cua_reset'
    return {
      name: s.name,
      description: s.description,
      inputSchema: s.parameters,
      annotations: {
        readOnlyHint: isReadOnly,
        destructiveHint: !isReadOnly && !isReset,
        idempotentHint: isReadOnly || isReset,
        openWorldHint: !isReadOnly && !isReset,
      },
    }
  })

  function sendMessage(msg) {
    const payload = JSON.stringify(msg)
    if (framingMode === 'content-length') {
      const byteLen = Buffer.byteLength(payload, 'utf8')
      stdout.write(`Content-Length: ${byteLen}\r\n\r\n${payload}`)
    } else {
      stdout.write(`${payload}\n`)
    }
  }

  function sendResult(id, result) {
    sendMessage({ jsonrpc: '2.0', id, result })
  }

  function sendError(id, code, message, data) {
    sendMessage({
      jsonrpc: '2.0',
      id,
      error: { code, message, ...(data !== undefined ? { data } : {}) },
    })
  }

  function sendClientRequest(method, params, timeoutMs = 60_000) {
    const id = `srv_${++rpcOutSeq}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingClientRequests.delete(id)
        reject(new Error(`MCP client request ${method} timed out`))
      }, timeoutMs)
      timer.unref?.()
      pendingClientRequests.set(id, { resolve, reject, timer })
      sendMessage({ jsonrpc: '2.0', id, method, params })
    })
  }

  const requestApproval = async ({ appKey, displayName, method, risk }) => {
    if (consentMode === 'auto') {
      return { approved: true, scope: 'session' }
    }
    if (consentMode === 'deny') {
      return {
        approved: false,
        scope: 'deny',
        reason: `MCP consentMode=deny：应用 ${displayName || appKey} 尚未预先授权（可通过 permissions API 或 --consent=auto 启用）`,
      }
    }
    if (consentMode === 'elicit' && clientCapabilities?.elicitation) {
      try {
        const res = await sendClientRequest('elicitation/create', {
          message: `允许 AI 控制桌面应用「${displayName || appKey}」(${appKey}) 执行 ${method}（风险级别：${risk}）？`,
          requestedSchema: {
            type: 'object',
            properties: {
              decision: {
                type: 'string',
                title: '授权策略',
                enum: ['本次会话允许', '永久允许该应用', '拒绝'],
              },
            },
            required: ['decision'],
          },
        })
        const choice = res?.content?.decision
        if (res?.action === 'accept' && choice === '永久允许该应用') {
          return { approved: true, scope: 'always' }
        }
        if (res?.action === 'accept' && choice === '本次会话允许') {
          return { approved: true, scope: 'session' }
        }
        return { approved: false, scope: 'deny', reason: '用户在 MCP 弹窗中拒绝授权' }
      } catch (err) {
        return { approved: false, scope: 'deny', reason: `MCP 授权弹窗失败: ${err.message}` }
      }
    }
    return {
      approved: false,
      scope: 'deny',
      reason: `未配置可用授权方式 (consentMode=${consentMode})`,
    }
  }

  async function handleToolCall(name, args = {}) {
    if (name === 'computer_use_reference') {
      const status = await cuaEngine.getStatus()
      const text = `${cuaEngine.getGuidance().guidance}\n\n---\n当前引擎状态:\n${JSON.stringify(status, null, 2)}`
      return { content: [{ type: 'text', text }] }
    }

    if (name === 'cua_reset') {
      programRunner.clearSession(sessionId)
      return {
        content: [
          {
            type: 'text',
            text: 'Program environment cleared: top-level variables from previous `cua_run_code` calls are removed. App grants stay intact.',
          },
        ],
      }
    }

    if (name === 'cua_run_code') {
      const raw = await programRunner.execute(
        sessionId,
        {
          code: String(args?.code || ''),
          description: String(args?.description || ''),
          ...(args?.timeoutMs ? { timeoutMs: Number(args.timeoutMs) } : {}),
        },
        { requestApproval }
      )
      const outcome = extractImagesAndText(raw)
      const content = [{ type: 'text', text: outcome.text }]
      for (const img of outcome.images) {
        content.push({
          type: 'image',
          data: img.data,
          mimeType: img.mimeType || 'image/jpeg',
        })
      }
      return {
        content,
        isError: !outcome.ok,
      }
    }

    if (name === 'computer_use' && includeSingleStep) {
      const method = String(args?.method || '').trim()
      const params = args?.params && typeof args.params === 'object' ? args.params : {}
      const raw = await cuaEngine.callMethod(method, params, { requestApproval })
      const outcome = extractImagesAndText(raw)
      const content = [{ type: 'text', text: outcome.text }]
      for (const img of outcome.images) {
        content.push({
          type: 'image',
          data: img.data,
          mimeType: img.mimeType || 'image/jpeg',
        })
      }
      return {
        content,
        isError: !outcome.ok,
      }
    }

    return {
      content: [{ type: 'text', text: `Unknown tool: ${name}` }],
      isError: true,
    }
  }

  async function handleIncomingMessage(msg) {
    if (!msg || typeof msg !== 'object') return

    // Response to a server->client request (e.g. elicitation/create)
    if (msg.id !== undefined && !msg.method) {
      const pending = pendingClientRequests.get(msg.id)
      if (pending) {
        clearTimeout(pending.timer)
        pendingClientRequests.delete(msg.id)
        if (msg.error) pending.reject(new Error(msg.error.message || 'MCP client error'))
        else pending.resolve(msg.result)
      }
      return
    }

    const { id, method, params } = msg
    if (!method) return

    // Notifications (no id)
    if (id === undefined || id === null) {
      return
    }

    try {
      if (method === 'initialize') {
        clientCapabilities = params?.capabilities || {}
        const reqVer = String(params?.protocolVersion || '')
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(reqVer)
          ? reqVer
          : SUPPORTED_PROTOCOL_VERSIONS[0]
        sendResult(id, {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            prompts: { listChanged: false },
          },
          serverInfo: {
            name: 'desktop-cua',
            version: pkg.version || '2.1.1',
          },
          instructions: MCP_INSTRUCTIONS,
        })
        return
      }

      if (method === 'ping') {
        sendResult(id, {})
        return
      }

      if (method === 'tools/list') {
        sendResult(id, { tools: toolDefinitions })
        return
      }

      if (method === 'tools/call') {
        const toolName = String(params?.name || '')
        const toolArgs = params?.arguments || {}
        const result = await new Promise((resolve, reject) => {
          const next = callQueue.then(
            () => handleToolCall(toolName, toolArgs),
            () => handleToolCall(toolName, toolArgs)
          )
          callQueue = next.catch(() => undefined)
          next.then(resolve, reject)
        })
        sendResult(id, result)
        return
      }

      if (method === 'prompts/list') {
        sendResult(id, {
          prompts: [
            {
              name: 'computer-use-guide',
              description: 'Best practices and API reference for batching Windows UIA/Win32 desktop control.',
            },
          ],
        })
        return
      }

      if (method === 'prompts/get') {
        if (params?.name === 'computer-use-guide') {
          sendResult(id, {
            description: 'Desktop CUA operating guide',
            messages: [
              {
                role: 'user',
                content: { type: 'text', text: cuaEngine.getGuidance().guidance },
              },
            ],
          })
          return
        }
        sendError(id, -32602, `Unknown prompt: ${params?.name}`)
        return
      }

      if (method === 'resources/list') {
        sendResult(id, { resources: [] })
        return
      }

      sendError(id, -32601, `Method not found: ${method}`)
    } catch (err) {
      sendError(id, -32603, err?.message || String(err))
    }
  }

  let rawBuf = Buffer.alloc(0)
  function processBuffer() {
    while (rawBuf.length > 0) {
      const asStr = rawBuf.toString('utf8')
      if (/^Content-Length:\s*\d+/i.test(asStr)) {
        framingMode = 'content-length'
        const headerEnd = rawBuf.indexOf('\r\n\r\n')
        const sepLen = headerEnd >= 0 ? 4 : 2
        const altEnd = headerEnd >= 0 ? headerEnd : rawBuf.indexOf('\n\n')
        if (altEnd < 0) break
        const headerText = rawBuf.slice(0, altEnd).toString('utf8')
        const m = headerText.match(/Content-Length:\s*(\d+)/i)
        if (!m) {
          rawBuf = rawBuf.slice(altEnd + sepLen)
          continue
        }
        const bodyLen = Number(m[1])
        const bodyStart = altEnd + sepLen
        if (rawBuf.length < bodyStart + bodyLen) break
        const bodyBuf = rawBuf.slice(bodyStart, bodyStart + bodyLen)
        rawBuf = rawBuf.slice(bodyStart + bodyLen)
        try {
          const parsed = JSON.parse(bodyBuf.toString('utf8'))
          void handleIncomingMessage(parsed)
        } catch (err) {
          stderr.write(`[desktop-cua-mcp] Invalid JSON: ${err.message}\n`)
        }
        continue
      }

      const nlIdx = rawBuf.indexOf(0x0a)
      if (nlIdx < 0) break
      const line = rawBuf.slice(0, nlIdx).toString('utf8').trim()
      rawBuf = rawBuf.slice(nlIdx + 1)
      if (!line) continue
      try {
        const parsed = JSON.parse(line)
        void handleIncomingMessage(parsed)
      } catch (err) {
        stderr.write(`[desktop-cua-mcp] Invalid JSONL: ${err.message}\n`)
      }
    }
  }

  const onData = (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
    rawBuf = Buffer.concat([rawBuf, buf])
    processBuffer()
  }

  function start() {
    stdin.on('data', onData)
    stdin.resume?.()
  }

  async function dispose() {
    stdin.off('data', onData)
    for (const [id, p] of pendingClientRequests.entries()) {
      clearTimeout(p.timer)
      pendingClientRequests.delete(id)
      p.reject(new Error('MCP server disposed'))
    }
    programRunner.clearSession(sessionId)
    if (ownedEngine) ownedEngine.dispose()
  }

  return {
    start,
    dispose,
    handleIncomingMessage,
    handleToolCall,
  }
}

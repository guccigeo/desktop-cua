import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  WINDOWS_HELPER_PS1,
  hoistTopLevelBindings,
  pruneHistoricalMessageImages,
  detectBroadRecursiveScan,
  describeCuaToolCall,
  createCuaToolKit,
  createCuaMcpServer,
  createCuaHttpServer,
} from '../src/index.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

test('scripts/cua_windows_helper.ps1 matches embedded WINDOWS_HELPER_PS1', () => {
  const disk = fs.readFileSync(path.join(ROOT, 'scripts', 'cua_windows_helper.ps1'), 'utf8')
  const cleanDisk = disk.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trimEnd()
  const cleanEmbedded = WINDOWS_HELPER_PS1.replace(/\r\n/g, '\n').trimEnd()
  assert.equal(cleanDisk, cleanEmbedded)
})

test('hoistTopLevelBindings hoists top-level bindings without breaking block scope', () => {
  const code = `
    const wps = await cua.getApp('wps');
    let count = 0;
    async function helper(x) {
      const inner = x + 1;
      if (inner > 0) { let nested = "const fake = 1"; return inner; }
    }
    const tpl = \`hello \${(() => { const inside = 2; return inside; })()}\`;
  `
  const out = hoistTopLevelBindings(code)
  assert.match(out, /globalThis\.wps\s*=/)
  assert.match(out, /globalThis\.count\s*=/)
  assert.match(out, /globalThis\.helper\s*=\s*async function\s*\(/)
  assert.match(out, /globalThis\.tpl\s*=/)
  assert.match(out, /const inner = x \+ 1;/)
  assert.match(out, /let nested = "const fake = 1"/)
  assert.match(out, /const inside = 2;/)
})

test('pruneHistoricalMessageImages keeps newest N screenshots within byte budget', () => {
  const mkImgMsg = (label, sizeBytes) => ({
    role: 'user',
    content: [
      { type: 'text', text: label },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + 'A'.repeat(Math.ceil((sizeBytes * 4) / 3)) } },
    ],
  })
  const msgs = [
    { role: 'system', content: 'sys' },
    mkImgMsg('shot1', 20_000),
    mkImgMsg('shot2', 20_000),
    mkImgMsg('shot3', 20_000),
    mkImgMsg('shot4', 20_000),
    mkImgMsg('shot5', 20_000),
  ]
  const pruned = pruneHistoricalMessageImages(msgs, 2, 1_000_000)
  const remainingImages = pruned.flatMap((m) =>
    Array.isArray(m.content) ? m.content.filter((p) => p.type === 'image_url') : []
  )
  assert.equal(remainingImages.length, 2)
  assert.equal(pruned[1].content[1].type, 'text')
  assert.equal(pruned[3].content[1].type, 'text')
  assert.equal(pruned[4].content[1].type, 'image_url')
  assert.equal(pruned[5].content[1].type, 'image_url')
})

test('detectBroadRecursiveScan blocks root/home recursive scans and allows safe commands', () => {
  const blockedCmds = [
    "Get-ChildItem -Path 'C:\\Users\\alice','D:\\' -Recurse -Filter 'test*'",
    'Get-ChildItem C:\\ -Recurse',
    'gci $env:USERPROFILE -r',
    'dir /s C:\\',
    'find / -name "*.xlsx"',
    'find ~ -name "*.csv"',
  ]
  for (const cmd of blockedCmds) {
    const res = detectBroadRecursiveScan(cmd)
    assert.equal(res?.blocked, true, `Expected blocked: ${cmd}`)
  }

  const allowedCmds = [
    "Get-ChildItem -Path 'D:\\workspace\\project\\download' -Recurse",
    'Get-ChildItem -Path C:\\Users\\alice -Recurse -Depth 2',
    'Get-CimInstance Win32_Process | Select-Object ProcessId, CommandLine',
    'find /tmp/my-job -name "*.csv"',
  ]
  for (const cmd of allowedCmds) {
    const res = detectBroadRecursiveScan(cmd)
    assert.equal(res, null, `Expected allowed: ${cmd}`)
  }
})

test('describeCuaToolCall formats readable trace labels', () => {
  const r1 = describeCuaToolCall('cua_run_code', { description: '在 WPS 中截图确认' })
  assert.equal(r1?.step, '操作电脑 · 在 WPS 中截图确认')
  const r2 = describeCuaToolCall('computer_use', { method: 'click', params: { elementId: 'el_12' } })
  assert.equal(r2?.step, '电脑控制 · 点击界面元素 · el_12')
  assert.equal(describeCuaToolCall('unknown_tool', {}), null)
})

test('createCuaToolKit formats OpenAI and Anthropic payloads properly', async () => {
  const fakeEngine = {
    async callMethod(method) {
      return { ok: true, method, base64: 'ZmFrZQ==', mimeType: 'image/jpeg', width: 100, height: 80 }
    },
    async getStatus() {
      return { helperReady: true }
    },
    getGuidance() {
      return { guidance: 'fake-guidance', levels: [] }
    },
  }
  const fakeRunner = {
    async execute(_sid, { code }) {
      const res = { ok: true, opCount: 1, opsLog: [{ method: 'screenshot', ok: true }], output: code }
      Object.defineProperty(res, '__imageAttachments', {
        value: [{ data: 'ZmFrZTI=', mimeType: 'image/jpeg' }],
        enumerable: false,
      })
      return res
    },
    clearSession() {},
  }
  const toolkit = createCuaToolKit({
    cuaEngine: fakeEngine,
    programRunner: fakeRunner,
    includeReset: true,
  })
  assert.equal(toolkit.openAiTools.length, 4)
  assert.equal(toolkit.anthropicTools.length, 4)
  assert.equal(toolkit.piAgentTools.length, 4)

  const out = await toolkit.executeToolCall('cua_run_code', JSON.stringify({ code: 'inspect(1)' }))
  assert.equal(out.ok, true)
  assert.equal(out.images.length, 1)

  const msgsFollowup = toolkit.toOpenAiToolMessages('tc_1', out, { imageMode: 'user_followup' })
  assert.equal(msgsFollowup.length, 2)
  assert.equal(msgsFollowup[0].role, 'tool')
  assert.equal(msgsFollowup[1].role, 'user')

  const msgsMultipart = toolkit.toOpenAiToolMessages('tc_1', out, { imageMode: 'tool_multipart' })
  assert.equal(msgsMultipart.length, 1)
  assert.equal(Array.isArray(msgsMultipart[0].content), true)

  const claudeBlock = toolkit.toAnthropicToolResult('tu_1', out)
  assert.equal(claudeBlock.type, 'tool_result')
  assert.equal(claudeBlock.content.length, 2)
})

test('createCuaMcpServer handles initialize, tools/list, and tools/call over JSONL and Content-Length', async () => {
  const outputs = []
  const fakeEngine = {
    async getStatus() { return { helperReady: true, platform: 'win32' } },
    getGuidance() { return { guidance: 'test-guidance', levels: [] } },
    async callMethod(method) { return { ok: true, method } },
    dispose() {},
  }
  const fakeRunner = {
    async execute() { return { ok: true, opCount: 0, opsLog: [], output: 'ran-ok' } },
    clearSession() {},
  }

  const fakeStdin = {
    handlers: new Set(),
    on(ev, fn) { if (ev === 'data') this.handlers.add(fn) },
    off(ev, fn) { if (ev === 'data') this.handlers.delete(fn) },
    resume() {},
    emitData(str) {
      const b = Buffer.from(str, 'utf8')
      for (const fn of this.handlers) fn(b)
    },
  }
  const fakeStdout = { write(chunk) { outputs.push(String(chunk)) } }
  const mcp = createCuaMcpServer({
    cuaEngine: fakeEngine,
    programRunner: fakeRunner,
    stdin: fakeStdin,
    stdout: fakeStdout,
  })
  mcp.start()

  await mcp.handleIncomingMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })
  await mcp.handleIncomingMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  await mcp.handleIncomingMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'cua_run_code', arguments: { code: 'inspect(1)' } } })
  await mcp.handleIncomingMessage({ jsonrpc: '2.0', id: 4, method: 'prompts/get', params: { name: 'computer-use-guide' } })

  const parsed = outputs.map((o) => JSON.parse(o.trim()))
  assert.equal(parsed[0].result.serverInfo.name, 'desktop-cua')
  assert.equal(parsed[1].result.tools.some((t) => t.name === 'cua_run_code'), true)
  assert.equal(parsed[2].result.content[0].text.includes('ran-ok'), true)
  assert.equal(parsed[3].result.messages[0].content.text, 'test-guidance')

  // Also test Content-Length framing on stdin
  outputs.length = 0
  const clPayload = JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping' })
  fakeStdin.emitData(`Content-Length: ${Buffer.byteLength(clPayload, 'utf8')}\r\n\r\n${clPayload}`)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(outputs.length, 1)
  assert.match(outputs[0], /^Content-Length: \d+\r\n\r\n/)
  await mcp.dispose()
})

test('createCuaHttpServer enforces auth and serves status/tools/config/permissions', async () => {
  const perms = {}
  let cfg = { enabled: true, allowSystemInput: false }
  const fakeEngine = {
    async getStatus() { return { platform: 'win32', config: cfg, permissions: Object.values(perms), helperReady: true } },
    getGuidance() { return { guidance: 'http-guide', levels: [] } },
    updateConfig(p) { cfg = { ...cfg, ...p }; return cfg },
    grantAppPermission(appKey, decision, displayName) {
      perms[appKey] = { appKey, decision, displayName }
      return perms[appKey]
    },
    revokeAppPermission(k) {
      if (k === '__all__') { for (const key of Object.keys(perms)) delete perms[key]; return true }
      delete perms[k]; return true
    },
    listPermissions() { return Object.values(perms) },
    async callMethod(m) { return { ok: true, method: m } },
    dispose() {},
  }
  const fakeRunner = {
    async execute() { return { ok: true, output: 'ok-http' } },
    clearSession() {},
  }

  const srv = createCuaHttpServer({
    cuaEngine: fakeEngine,
    programRunner: fakeRunner,
    port: 0,
    apiToken: 'secret-123',
  })
  const info = await srv.start()
  try {
    const h = await fetch(`${info.url}/health`)
    assert.equal(h.status, 200)

    const unauth = await fetch(`${info.url}/api/cua/status`)
    assert.equal(unauth.status, 401)

    const authHdr = { Authorization: 'Bearer secret-123', 'Content-Type': 'application/json' }
    const toolsRes = await (await fetch(`${info.url}/api/cua/tools/openai`, { headers: authHdr })).json()
    assert.equal(toolsRes.ok, true)
    assert.equal(toolsRes.tools.some((t) => t.function.name === 'cua_run_code'), true)

    const cfgRes = await (
      await fetch(`${info.url}/api/cua/config`, {
        method: 'POST',
        headers: authHdr,
        body: JSON.stringify({ allowSystemInput: true }),
      })
    ).json()
    assert.equal(cfgRes.config.allowSystemInput, true)

    const runRes = await (
      await fetch(`${info.url}/api/cua/run-code`, {
        method: 'POST',
        headers: authHdr,
        body: JSON.stringify({ sessionId: 's1', code: 'inspect(1)' }),
      })
    ).json()
    assert.equal(runRes.ok, true)
    assert.equal(runRes.output, 'ok-http')
  } finally {
    await srv.close()
  }
})

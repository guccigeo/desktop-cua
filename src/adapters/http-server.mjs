/**
 * desktop-cua — Zero-Dependency HTTP / REST / SSE Local Bridge
 *
 * Ideal for integrating Desktop CUA with Python (LangGraph / CrewAI / AutoGen / OpenAI SDK),
 * Go, Rust, Java, or Browser/Electron Admin Dashboards.
 */
import http from 'node:http'
import crypto from 'node:crypto'
import { createCuaEngine, CUA_METHODS } from '../cua-engine.mjs'
import { createCuaProgramRunner } from '../cua-program-runner.mjs'
import { buildToolSchemas, extractImagesAndText } from './openai-tools.mjs'

function resolveCorsHeaders(req, allowedOrigins) {
  const origin = String(req?.headers?.origin || '').trim()
  const base = {
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-CUA-Token',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    Vary: 'Origin',
  }
  if (!origin || !Array.isArray(allowedOrigins) || allowedOrigins.length === 0) return base
  if (allowedOrigins.includes(origin)) {
    base['Access-Control-Allow-Origin'] = origin
  }
  return base
}

function sendJson(res, status, data, corsHeaders = {}) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...corsHeaders,
  })
  res.end(body)
}

function readJsonBody(req, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) {
        reject(new Error('请求体超过大小限制'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch (err) {
        reject(new Error(`JSON 解析失败: ${err.message}`))
      }
    })
    req.on('error', reject)
  })
}

export function createCuaHttpServer({
  cuaEngine,
  programRunner,
  dataDir,
  host = '127.0.0.1',
  port = 4789,
  apiToken = '',
  allowNoAuth = false,
  corsOrigins = [],
  defaultAutoApprove = false,
  requestApproval,
  onMonitorEvent,
} = {}) {
  const effectiveToken = apiToken || (allowNoAuth ? '' : crypto.randomBytes(24).toString('hex'))
  const sseClients = new Set()
  const broadcastMonitor = (payload) => {
    onMonitorEvent?.(payload)
    if (sseClients.size === 0) return
    const frame = `data: ${JSON.stringify(payload)}\n\n`
    for (const res of sseClients) {
      try {
        res.write(frame)
      } catch {
        sseClients.delete(res)
      }
    }
  }

  let ownedEngine = null
  if (!cuaEngine) {
    ownedEngine = createCuaEngine({ dataDir, onMonitorEvent: broadcastMonitor })
    cuaEngine = ownedEngine
  }
  if (!programRunner) {
    programRunner = createCuaProgramRunner({ cuaEngine })
  }

  const approvalHandler =
    requestApproval ||
    (defaultAutoApprove ? async () => ({ approved: true, scope: 'session' }) : undefined)

  const checkAuth = (req) => {
    if (!effectiveToken) return true
    const hdr = String(req.headers['authorization'] || '')
    const xTok = String(req.headers['x-cua-token'] || '')
    const bearer = hdr.toLowerCase().startsWith('bearer ') ? hdr.slice(7).trim() : ''
    const candidate = bearer || xTok
    if (!candidate || candidate.length !== effectiveToken.length) return false
    try {
      return crypto.timingSafeEqual(Buffer.from(candidate, 'utf8'), Buffer.from(effectiveToken, 'utf8'))
    } catch {
      return false
    }
  }

  const server = http.createServer(async (req, res) => {
    const cors = resolveCorsHeaders(req, corsOrigins)
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors)
      res.end()
      return
    }

    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
    const pathname = reqUrl.pathname

    if (req.method === 'GET' && pathname === '/health') {
      return sendJson(res, 200, { ok: true, service: 'desktop-cua', platform: process.platform })
    }

    if (!checkAuth(req)) {
      return sendJson(res, 401, { ok: false, error: 'Unauthorized: invalid or missing API token' })
    }

    try {
      if (req.method === 'GET' && pathname === '/api/cua/status') {
        const st = await cuaEngine.getStatus()
        return sendJson(res, 200, { ok: true, ...st })
      }

      if (req.method === 'GET' && pathname === '/api/cua/guidance') {
        return sendJson(res, 200, { ok: true, ...cuaEngine.getGuidance(), methods: CUA_METHODS })
      }

      if (req.method === 'GET' && pathname === '/api/cua/tools/openai') {
        const schemas = buildToolSchemas({ includeSingleStep: true, includeReference: true, includeReset: true })
        return sendJson(res, 200, {
          ok: true,
          tools: schemas.map((s) => ({
            type: 'function',
            function: { name: s.name, description: s.description, parameters: s.parameters },
          })),
        })
      }

      if (req.method === 'GET' && pathname === '/api/cua/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          ...cors,
        })
        res.write(': connected\n\n')
        sseClients.add(res)
        req.on('close', () => sseClients.delete(res))
        return
      }

      if (req.method === 'POST' && pathname === '/api/cua/config') {
        const body = await readJsonBody(req)
        const patch = {}
        if (typeof body.enabled === 'boolean') patch.enabled = body.enabled
        if (typeof body.allowSystemInput === 'boolean') patch.allowSystemInput = body.allowSystemInput
        cuaEngine.updateConfig(patch)
        const st = await cuaEngine.getStatus()
        return sendJson(res, 200, { ok: true, ...st })
      }

      if (req.method === 'POST' && pathname === '/api/cua/grant') {
        const body = await readJsonBody(req)
        const appKey = String(body.appKey || '').trim()
        if (!appKey) return sendJson(res, 400, { ok: false, error: '请提供 appKey' })
        const entry = cuaEngine.grantAppPermission(
          appKey,
          body.decision || 'always_allow',
          body.displayName || ''
        )
        return sendJson(res, 200, { ok: true, entry, permissions: cuaEngine.listPermissions() })
      }

      if (req.method === 'POST' && pathname === '/api/cua/revoke') {
        const body = await readJsonBody(req)
        const key = body?.all ? '__all__' : String(body?.appKey || '').trim()
        if (!key) return sendJson(res, 400, { ok: false, error: '请提供 appKey 或 all=true' })
        const revoked = cuaEngine.revokeAppPermission(key)
        const st = await cuaEngine.getStatus()
        return sendJson(res, 200, { ok: true, revoked, ...st })
      }

      if (req.method === 'POST' && pathname === '/api/cua/run-code') {
        const body = await readJsonBody(req)
        const sessionId = String(body.sessionId || 'http-default')
        const raw = await programRunner.execute(
          sessionId,
          {
            code: String(body.code || ''),
            description: String(body.description || ''),
            ...(body.timeoutMs ? { timeoutMs: Number(body.timeoutMs) } : {}),
          },
          { requestApproval: approvalHandler }
        )
        const outcome = extractImagesAndText(raw)
        return sendJson(res, 200, {
          ...outcome.raw,
          ok: outcome.ok,
          images: outcome.images,
        })
      }

      if (req.method === 'POST' && pathname === '/api/cua/call') {
        const body = await readJsonBody(req)
        const method = String(body.method || '').trim()
        const params = body.params && typeof body.params === 'object' ? body.params : {}
        const raw = await cuaEngine.callMethod(method, params, { requestApproval: approvalHandler })
        const outcome = extractImagesAndText(raw)
        return sendJson(res, 200, {
          ...outcome.raw,
          ok: outcome.ok,
          ...(outcome.images.length > 0 ? { images: outcome.images } : {}),
        })
      }

      if (req.method === 'POST' && pathname === '/api/cua/reset') {
        const body = await readJsonBody(req)
        programRunner.clearSession(body.sessionId || undefined)
        return sendJson(res, 200, { ok: true, reset: true })
      }

      return sendJson(res, 404, { ok: false, error: `Not found: ${req.method} ${pathname}` })
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err?.message || String(err) })
    }
  })

  async function start() {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => resolve())
    })
    const addr = server.address()
    return {
      host: addr?.address || host,
      port: addr?.port || port,
      url: `http://${addr?.address || host}:${addr?.port || port}`,
      apiToken: effectiveToken,
    }
  }

  async function close() {
    for (const client of sseClients) {
      try { client.end() } catch {}
    }
    sseClients.clear()
    await new Promise((resolve) => server.close(() => resolve()))
    programRunner.clearSession()
    if (ownedEngine) ownedEngine.dispose()
  }

  return {
    server,
    cuaEngine,
    programRunner,
    start,
    close,
  }
}

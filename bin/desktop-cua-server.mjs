#!/usr/bin/env node
import { createCuaHttpServer } from '../src/adapters/http-server.mjs'

function parseArgs(argv) {
  const opts = {
    host: process.env.DESKTOP_CUA_HOST || '127.0.0.1',
    port: Number(process.env.DESKTOP_CUA_PORT || 4789),
    token: process.env.DESKTOP_CUA_TOKEN || '',
    dataDir: process.env.DESKTOP_CUA_DATA_DIR || '',
    allowSystemInput: false,
    requireApproval: false,
  }
  for (const arg of argv) {
    if (arg.startsWith('--host=')) opts.host = arg.slice('--host='.length)
    else if (arg.startsWith('--port=')) opts.port = Number(arg.slice('--port='.length))
    else if (arg.startsWith('--token=')) opts.token = arg.slice('--token='.length)
    else if (arg.startsWith('--data-dir=')) opts.dataDir = arg.slice('--data-dir='.length)
    else if (arg === '--allow-system-input') opts.allowSystemInput = true
    else if (arg === '--require-approval') opts.requireApproval = true
  }
  return opts
}

const opts = parseArgs(process.argv.slice(2))
const daemon = createCuaHttpServer({
  ...(opts.dataDir ? { dataDir: opts.dataDir } : {}),
  host: opts.host,
  port: opts.port,
  apiToken: opts.token,
  defaultAutoApprove: !opts.requireApproval,
})

if (opts.allowSystemInput) {
  daemon.cuaEngine.updateConfig({ allowSystemInput: true })
}

const info = await daemon.start()
console.log(`[desktop-cua-server] listening on ${info.url}`)

const shutdown = async () => {
  await daemon.close()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

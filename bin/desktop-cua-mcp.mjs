#!/usr/bin/env node
import { createCuaEngine } from '../src/cua-engine.mjs'
import { createCuaProgramRunner } from '../src/cua-program-runner.mjs'
import { createCuaMcpServer } from '../src/adapters/mcp-server.mjs'

function parseArgs(argv) {
  const opts = {
    consent: 'auto',
    dataDir: process.env.DESKTOP_CUA_DATA_DIR || '',
    allowSystemInput: false,
    noSingleStep: false,
    sessionId: 'mcp-default',
  }
  for (const arg of argv) {
    if (arg.startsWith('--consent=')) opts.consent = arg.slice('--consent='.length)
    else if (arg.startsWith('--data-dir=')) opts.dataDir = arg.slice('--data-dir='.length)
    else if (arg.startsWith('--session=')) opts.sessionId = arg.slice('--session='.length)
    else if (arg === '--allow-system-input') opts.allowSystemInput = true
    else if (arg === '--no-single-step') opts.noSingleStep = true
  }
  return opts
}

const opts = parseArgs(process.argv.slice(2))
const cuaEngine = createCuaEngine({
  ...(opts.dataDir ? { dataDir: opts.dataDir } : {}),
  defaultAllowSystemInput: opts.allowSystemInput,
})
if (opts.allowSystemInput) {
  cuaEngine.updateConfig({ allowSystemInput: true })
}
const programRunner = createCuaProgramRunner({ cuaEngine })

const mcp = createCuaMcpServer({
  cuaEngine,
  programRunner,
  consentMode: opts.consent,
  sessionId: opts.sessionId,
  includeSingleStep: !opts.noSingleStep,
})

mcp.start()

const shutdown = async () => {
  await mcp.dispose()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
process.stdin.on('end', shutdown)

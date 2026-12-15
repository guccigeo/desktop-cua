import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCuaEngine, createCuaProgramRunner } from '../src/index.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const IS_WIN = process.platform === 'win32'

test('Windows live WinForms E2E: zero-dep worker, gates, cross-turn persistence, Alt+N, PrintWindow click & Alt+F4 SC_CLOSE', { skip: !IS_WIN }, async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-cua-e2e-'))
  const monitorEvents = []
  const engine = createCuaEngine({
    dataDir: tmpDir,
    onMonitorEvent: (ev) => monitorEvents.push(ev),
  })
  const runner = createCuaProgramRunner({ cuaEngine: engine })

  const targetPs = `
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$form = New-Object System.Windows.Forms.Form
$form.Text = "DesktopCuaTargetWin"
$form.Size = New-Object System.Drawing.Size(520, 300)
$form.StartPosition = "Manual"
$form.Location = New-Object System.Drawing.Point(80, 120)
$tb = New-Object System.Windows.Forms.TextBox
$tb.Text = "INIT"
$tb.Width = 340
$tb.Location = New-Object System.Drawing.Point(24, 24)
$form.Controls.Add($tb)
$btn = New-Object System.Windows.Forms.Button
$btn.Text = "HitMeBtn"
$btn.Size = New-Object System.Drawing.Size(140, 36)
$btn.Location = New-Object System.Drawing.Point(24, 78)
$btn.Add_Click({ $tb.Text = $tb.Text + "_OK" })
$form.Controls.Add($btn)
[System.Windows.Forms.Application]::Run($form)
`
  const guardPs = `
Add-Type -AssemblyName System.Windows.Forms
$g = New-Object System.Windows.Forms.Form
$g.Text = "DesktopCuaGuardFG"
$g.Size = New-Object System.Drawing.Size(260, 140)
$g.StartPosition = "Manual"
$g.Location = New-Object System.Drawing.Point(700, 150)
[System.Windows.Forms.Application]::Run($g)
`

  let targetProc = null
  let guardProc = null

  try {
    // 1. Capabilities check
    const caps = await engine.callMethod('getCapabilities')
    assert.equal(caps.ok, true)
    assert.equal(caps.backend, 'windows-dotnet-uia-v2')
    assert.equal(caps.zeroDependency, true)
    assert.equal(caps.uiaAvailable, true)
    assert.equal(caps.allowSystemInput, false)

    // 2. allowSystemInput=false blocks system input calls
    const blockedSys = await engine.callMethod('mouseMove', { x: 10, y: 10 })
    assert.equal(blockedSys.ok, false)
    assert.equal(blockedSys.code, 'SYSTEM_INPUT_DISABLED')

    // 3. Launch target + foreground guard
    targetProc = spawn(
      'powershell.exe',
      ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(targetPs, 'utf16le').toString('base64')],
      { stdio: 'ignore', windowsHide: false }
    )
    let targetApp = null
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250))
      const found = await engine.callMethod('findApps', { query: 'DesktopCuaTargetWin' })
      if (found.ok && found.apps?.length > 0) {
        targetApp = found.apps[0]
        break
      }
    }
    assert.ok(targetApp, 'Target WinForms window did not appear')

    guardProc = spawn(
      'powershell.exe',
      ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(guardPs, 'utf16le').toString('base64')],
      { stdio: 'ignore', windowsHide: false }
    )
    await new Promise((r) => setTimeout(r, 1000))

    // 4. Approval denial blocks access
    const denied = await engine.callMethod(
      'getApp',
      { pid: targetApp.pid },
      { requestApproval: async () => ({ approved: false, scope: 'deny', reason: 'test deny' }) }
    )
    assert.equal(denied.ok, false)
    assert.equal(denied.code, 'APP_PERMISSION_DENIED')

    // 5. Turn 1: grant session approval, store top-level `win` variable, test numeric elId, setValue, diff, and PrintWindow screenshot
    const t1 = await runner.execute(
      'e2e_s1',
      {
        description: 'Turn 1: inspect tree, numeric invoke, setValue, screenshot',
        code: `
          const target = await cua.getApp(${targetApp.pid});
          const win = await target.getWindow();
          const tree = await win.getAccessibilityTree({ maxElements: 100, maxDepth: 8 });
          const btnM = tree.match(/\\[el_(\\d+)\\][^\\n]*HitMeBtn/);
          const tbM = tree.match(/\\[(el_\\d+)\\]\\s+Edit\\b/);
          if (!btnM || !tbM) throw new Error('Controls missing in tree: ' + tree);
          await win.setValue(tbM[1], 'V2');
          await win.invoke(Number(btnM[1])); // numeric ID normalization
          await sleep(150);
          const st = await win.getState({ showDiff: true });
          const shot = await win.getScreenshot();
          // Verify ShotScaleCache coordinate click: find HitMeBtn relative bounds & map to screenshot coords
          const btnLine = st.tree.split('\\n').find((l) => l.includes('HitMeBtn'));
          const coordsM = btnLine && btnLine.match(/@\\[(-?\\d+),(-?\\d+),(\\d+),(\\d+)\\]/);
          if (!coordsM) throw new Error('Missing bounds on HitMeBtn: ' + btnLine);
          const cxWin = Number(coordsM[1]) + Number(coordsM[3]) / 2;
          const cyWin = Number(coordsM[2]) + Number(coordsM[4]) / 2;
          const shotX = Math.round(cxWin / (shot.scaleX || 1));
          const shotY = Math.round(cyWin / (shot.scaleY || 1));
          await win.click([shotX, shotY]);
          await sleep(150);
          const treeAfterClick = await win.getAccessibilityTree({ maxElements: 100, maxDepth: 8 });
          if (!treeAfterClick.includes('V2_OK_OK')) {
            throw new Error('Background ShotScaleCache click did not trigger HitMeBtn: ' + treeAfterClick);
          }
          await win.click(tbM[1]);
          await sleep(100);
          await win.paste('_PASTE');
          await sleep(150);
          const st2 = await win.getState({ showDiff: true });
          inspect('TreeAfter:', st.tree);
          inspect('TreeAfterClickPaste:', st2.tree);
          inspect(shot);
        `,
      },
      { requestApproval: async () => ({ approved: true, scope: 'session' }) }
    )
    assert.equal(t1.ok, true, t1.error || t1.output)
    assert.ok(t1.output.includes('V2_OK_OK'), `Expected V2_OK_OK in output:\n${t1.output}`)
    assert.ok(t1.output.includes('_PASTE'), `Expected _PASTE in output:\n${t1.output}`)
    assert.equal(t1.__imageAttachments?.length, 1)

    // 6. Turn 2: reuse hoisted `win` across turns! Test Alt+N no stray char + background Alt+F4 SC_CLOSE
    const t2 = await runner.execute(
      'e2e_s1',
      {
        description: 'Turn 2: reuse win, Alt+N no stray char, Alt+F4 close',
        code: `
          await win.pressKey('n', ['alt']);
          await sleep(150);
          const treeMid = await win.getAccessibilityTree({ maxElements: 100, maxDepth: 8 });
          if (treeMid.includes('_PASTEn')) throw new Error('Stray char n leaked from Alt+N: ' + treeMid);
          await win.pressKey('F4', ['alt']);
          await sleep(700);
          const rem = await cua.findApps('DesktopCuaTargetWin');
          inspect('Remaining:', rem.length);
          if (rem.length !== 0) throw new Error('Alt+F4 SC_CLOSE did not close target window');
        `,
      },
      {}
    )
    assert.equal(t2.ok, true, t2.error || t2.output)
    assert.ok(monitorEvents.length > 0, 'Expected monitor events to fire')
  } finally {
    try { targetProc?.kill() } catch {}
    try { guardProc?.kill() } catch {}
    runner.clearSession()
    engine.dispose()
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
  }
})

test('CLI binaries: desktop-cua-mcp.mjs responds over live stdio', { skip: !IS_WIN }, async () => {
  const mcpBin = path.join(ROOT, 'bin', 'desktop-cua-mcp.mjs')
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-cua-mcp-'))
  const child = spawn(process.execPath, [mcpBin, '--consent=auto', `--data-dir=${tmpData}`], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  try {
    const responses = []
    let buf = ''
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8')
      let nl
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (line) responses.push(JSON.parse(line))
      }
    })

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) + '\n')
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'cua_run_code', arguments: { code: 'const apps = await cua.listApps(); inspect(apps.length);' } } }) + '\n')

    for (let i = 0; i < 60; i++) {
      if (responses.length >= 2) break
      await new Promise((r) => setTimeout(r, 250))
    }
    assert.equal(responses.length >= 2, true, `Expected 2 MCP responses, got ${responses.length}`)
    assert.equal(responses[0].result.serverInfo.name, 'desktop-cua')
    assert.equal(responses[1].result.isError, false)
    const toolPayload = JSON.parse(responses[1].result.content[0].text)
    assert.equal(toolPayload.ok, true)
    assert.ok(Number(toolPayload.output.trim()) >= 0)
  } finally {
    child.kill()
    try { fs.rmSync(tmpData, { recursive: true, force: true }) } catch {}
  }
})

test('CLI binaries: desktop-cua-server.mjs serves live Windows CUA over HTTP', { skip: !IS_WIN }, async () => {
  const srvBin = path.join(ROOT, 'bin', 'desktop-cua-server.mjs')
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-cua-srv-'))
  const child = spawn(process.execPath, [srvBin, '--port=0', `--data-dir=${tmpData}`], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  try {
    let baseUrl = ''
    child.stdout.on('data', (d) => {
      const m = String(d).match(/listening on (http:\/\/[^\s]+)/)
      if (m) baseUrl = m[1]
    })
    for (let i = 0; i < 40; i++) {
      if (baseUrl) break
      await new Promise((r) => setTimeout(r, 150))
    }
    assert.ok(baseUrl, 'HTTP server did not report listening URL')

    const status = await (await fetch(`${baseUrl}/api/cua/status`)).json()
    assert.equal(status.ok, true)
    assert.equal(status.helperReady, true)

    const runRes = await (
      await fetch(`${baseUrl}/api/cua/run-code`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: 'http-e2e',
          code: 'const apps = await cua.listApps(); inspect(apps.length);',
        }),
      })
    ).json()
    assert.equal(runRes.ok, true)
    assert.ok(Number(String(runRes.output).trim()) >= 0)
  } finally {
    child.kill()
    try { fs.rmSync(tmpData, { recursive: true, force: true }) } catch {}
  }
})

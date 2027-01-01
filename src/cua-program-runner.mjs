/**
 * desktop-cua — Persistent JS Sandbox Batch Executor (`cua_run_code`)
 *
 * Features:
 *  1. Maintains a persistent Node `vm.Context` per `sessionId`: top-level variables (e.g. `wps`, `win`)
 *     survive across multiple agent turns automatically via `hoistTopLevelBindings`.
 *  2. Exposes an ergonomic object-oriented `cua` API (`cua.getApp`, `cua.openFile`, `app.getWindows`,
 *     `win.getAccessibilityTree`, `win.getScreenshot`, `win.click`, `win.pressKey`, `win.typeText`,
 *     `win.setValue`, `win.invoke`), collapsing 10-15 slow LLM turns into 1-3 batched turns.
 *  3. Passes screenshots via non-enumerable `_rawBase64`; `inspect(...)` keeps at most the latest
 *     N screenshots (default 2) so raw base64 never floods the text context.
 */
import vm from 'node:vm'

const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000
const DEFAULT_RUN_TIMEOUT_MS = 45_000
const DEFAULT_MAX_OUTPUT_CHARS = 24_000
const DEFAULT_MAX_INSPECT_IMAGES = 2

/**
 * Rewrite top-level (braceDepth === 0 && parenDepth === 0) const/let/var and function declarations
 * onto `globalThis` so subsequent `cua_run_code` calls in the same session reuse variables seamlessly.
 */
export function hoistTopLevelBindings(code = '') {
  const src = String(code || '')
  let out = ''
  let i = 0
  let braceDepth = 0
  let parenDepth = 0
  let inSingle = false
  let inDouble = false
  let inLineComment = false
  let inBlockComment = false
  const templateBraceStack = []

  const isStmtStart = (idx) => {
    let j = idx - 1
    while (j >= 0 && (src[j] === ' ' || src[j] === '\t')) j--
    if (j < 0) return true
    const ch = src[j]
    return ch === '\n' || ch === '\r' || ch === ';' || ch === '}'
  }

  while (i < src.length) {
    const ch = src[i]
    const next = src[i + 1]

    if (inLineComment) {
      out += ch
      if (ch === '\n') inLineComment = false
      i++
      continue
    }
    if (inBlockComment) {
      out += ch
      if (ch === '*' && next === '/') {
        out += '/'
        inBlockComment = false
        i += 2
        continue
      }
      i++
      continue
    }
    if (inSingle) {
      out += ch
      if (ch === '\\' && i + 1 < src.length) {
        out += next
        i += 2
        continue
      }
      if (ch === "'") inSingle = false
      i++
      continue
    }
    if (inDouble) {
      out += ch
      if (ch === '\\' && i + 1 < src.length) {
        out += next
        i += 2
        continue
      }
      if (ch === '"') inDouble = false
      i++
      continue
    }
    if (templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === 'tpl') {
      out += ch
      if (ch === '\\' && i + 1 < src.length) {
        out += next
        i += 2
        continue
      }
      if (ch === '$' && next === '{') {
        out += '{'
        templateBraceStack.push('expr')
        braceDepth++
        i += 2
        continue
      }
      if (ch === '`') {
        templateBraceStack.pop()
      }
      i++
      continue
    }

    if (ch === '/' && next === '/') {
      inLineComment = true
      out += '//'
      i += 2
      continue
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true
      out += '/*'
      i += 2
      continue
    }
    if (ch === "'") {
      inSingle = true
      out += ch
      i++
      continue
    }
    if (ch === '"') {
      inDouble = true
      out += ch
      i++
      continue
    }
    if (ch === '`') {
      templateBraceStack.push('tpl')
      out += ch
      i++
      continue
    }

    if (ch === '{') {
      braceDepth++
      if (templateBraceStack.length > 0) templateBraceStack.push('brace')
      out += ch
      i++
      continue
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1)
      if (templateBraceStack.length > 0) {
        const top = templateBraceStack[templateBraceStack.length - 1]
        if (top === 'brace' || top === 'expr') templateBraceStack.pop()
      }
      out += ch
      i++
      continue
    }
    if (ch === '(') {
      parenDepth++
      out += ch
      i++
      continue
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1)
      out += ch
      i++
      continue
    }

    if (braceDepth === 0 && parenDepth === 0 && isStmtStart(i)) {
      const rest = src.slice(i)
      const declMatch = rest.match(/^(const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=/)
      if (declMatch) {
        out += `globalThis.${declMatch[2]} =`
        i += declMatch[0].length
        continue
      }
      const noInitMatch = rest.match(/^(let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)(?=\s*[;\r\n])/)
      if (noInitMatch) {
        out += `globalThis.${noInitMatch[2]} = undefined`
        i += noInitMatch[0].length
        continue
      }
      const fnMatch = rest.match(/^(async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/)
      if (fnMatch) {
        out += `globalThis.${fnMatch[2]} = ${fnMatch[1] ? 'async ' : ''}function (`
        i += fnMatch[0].length
        continue
      }
    }

    out += ch
    i++
  }
  return out
}

function formatInspectValue(val) {
  if (typeof val === 'string') {
    return val.length > 12_000 ? `${val.slice(0, 12_000)}\n...(truncated, total ${val.length} chars)` : val
  }
  if (val === undefined) return 'undefined'
  if (val === null || typeof val === 'number' || typeof val === 'boolean') return String(val)
  try {
    const s = JSON.stringify(val, null, 2)
    return s.length > 12_000 ? `${s.slice(0, 12_000)}\n...(truncated)` : s
  } catch {
    return String(val)
  }
}

export function createCuaProgramRunner({
  cuaEngine,
  sessionTtlMs = DEFAULT_SESSION_TTL_MS,
  defaultTimeoutMs = DEFAULT_RUN_TIMEOUT_MS,
  maxOutputChars = DEFAULT_MAX_OUTPUT_CHARS,
  maxInspectImages = DEFAULT_MAX_INSPECT_IMAGES,
} = {}) {
  const sessionStates = new Map()

  function getOrCreateSession(sessionId) {
    const sid = String(sessionId || 'default')
    const now = Date.now()
    for (const [k, v] of sessionStates.entries()) {
      if (now - v.lastUsedAt > sessionTtlMs) {
        sessionStates.delete(k)
      }
    }
    let st = sessionStates.get(sid)
    if (!st) {
      // Security hardening: null-prototype sandbox without host realm constructors
      // and codeGeneration disabled (blocks eval / Function constructor escape chains).
      const sandbox = Object.create(null)
      sandbox.globalThis = sandbox
      const context = vm.createContext(sandbox, {
        name: 'desktop-cua-sandbox',
        codeGeneration: { strings: false, wasm: false },
      })
      st = {
        sandbox,
        context,
        lastUsedAt: now,
        currentDispatch: async () => {
          throw new Error('没有处于活动状态的 CUA 执行轮次')
        },
      }
      sessionStates.set(sid, st)
    }
    st.lastUsedAt = now
    return st
  }

  async function execute(sessionId, { code, description = '', timeoutMs = defaultTimeoutMs } = {}, opts = {}) {
    const cleanCode = String(code || '').trim()
    if (!cleanCode) {
      return { ok: false, error: 'code 不能为空' }
    }

    const st = getOrCreateSession(sessionId)
    const opsLog = []
    const outputs = []
    const collectedImages = []
    let aborted = false

    const ensureActive = () => {
      if (aborted) throw new Error('cua_run_code 脚本执行已超时中止')
    }

    const dispatchCua = async (method, params = {}) => {
      ensureActive()
      const res = await cuaEngine.callMethod(method, params, {
        requestApproval: opts.requestApproval,
      })
      if (!res?.ok) {
        const err = new Error(res?.error || `CUA ${method} 执行失败`)
        err.code = res?.code || 'CUA_ERROR'
        opsLog.push({ method, ok: false, error: err.message })
        throw err
      }
      const brief =
        method === 'screenshot'
          ? `${res.width}x${res.height} (${res.bytes}B)`
          : method === 'getAccessibilityTree' || method === 'getState'
          ? `${res.elementCount ?? 0} elements`
          : res.appKey || res.windowId || ''
      opsLog.push({ method, ok: true, ...(brief ? { info: brief } : {}) })
      return res
    }
    st.currentDispatch = dispatchCua
    const callActiveCua = (method, params) => st.currentDispatch(method, params)

    const wrapWindow = (appHandle, winInfo) => {
      const wid = String(winInfo?.windowId || '')
      const baseScope = (extra = {}) => ({ appHandle, windowId: wid, ...extra })

      const normalizeElId = (id) => {
        if (typeof id === 'number' && Number.isFinite(id)) return `el_${Math.trunc(id)}`
        const s = String(id ?? '').trim()
        return /^\d+$/.test(s) ? `el_${s}` : s
      }

      const normalizePointParams = (target, extraOpts = {}) => {
        if (typeof target === 'number' && Number.isFinite(target)) {
          return { ...extraOpts, elementId: normalizeElId(target) }
        }
        if (typeof target === 'string') {
          return { ...extraOpts, elementId: normalizeElId(target) }
        }
        if (Array.isArray(target) && target.length >= 2) {
          return {
            ...(extraOpts.relative || extraOpts.coordinateSpace ? {} : { coordinateSpace: 'screenshot' }),
            ...extraOpts,
            x: Number(target[0]),
            y: Number(target[1]),
          }
        }
        if (target && typeof target === 'object' && target.x !== undefined && target.y !== undefined) {
          return {
            ...(extraOpts.relative || extraOpts.coordinateSpace ? {} : { coordinateSpace: 'screenshot' }),
            ...extraOpts,
            x: Number(target.x),
            y: Number(target.y),
          }
        }
        throw new Error('目标参数必须为 elementId 字符串或 [x, y] 坐标数组')
      }

      return {
        windowId: wid,
        appHandle,
        hwnd: winInfo?.hwnd,
        title: winInfo?.title || '',
        bounds: winInfo?.bounds || null,
        async show() {
          return await callActiveCua('show', baseScope())
        },
        async activate() {
          return await callActiveCua('activate', baseScope())
        },
        async getAccessibilityTree(options = {}) {
          const r = await callActiveCua('getAccessibilityTree', baseScope(options || {}))
          return r.tree || ''
        },
        async getState(options = {}) {
          return await callActiveCua('getState', baseScope(options || {}))
        },
        async getScreenshot() {
          const r = await callActiveCua('screenshot', baseScope())
          const imgObj = {
            kind: 'cua-screenshot',
            windowId: r.windowId,
            appHandle: r.appHandle,
            title: r.title || winInfo?.title || '',
            width: r.width,
            height: r.height,
            windowWidth: r.windowWidth,
            windowHeight: r.windowHeight,
            scaleX: r.scaleX,
            scaleY: r.scaleY,
            coordinateSpace: r.coordinateSpace,
            bytes: r.bytes,
            mimeType: r.mimeType || 'image/jpeg',
            captureMode: r.captureMode,
          }
          Object.defineProperty(imgObj, '_rawBase64', { value: r.base64, enumerable: false })
          return imgObj
        },
        async click(target, options = {}) {
          return await callActiveCua('click', baseScope(normalizePointParams(target, options || {})))
        },
        async mouseMove(target, options = {}) {
          return await callActiveCua('mouseMove', baseScope(normalizePointParams(target, options || {})))
        },
        async toggleMouse(mouseButton, direction, options = {}) {
          return await callActiveCua('toggleMouse', baseScope({ ...(options || {}), mouseButton, direction }))
        },
        async drag(fromPt, toPt, options = {}) {
          const [fx, fy] = Array.isArray(fromPt) ? fromPt : [fromPt?.x, fromPt?.y]
          const [tx, ty] = Array.isArray(toPt) ? toPt : [toPt?.x, toPt?.y]
          return await callActiveCua('drag', baseScope({
            ...(options?.relative || options?.coordinateSpace ? {} : { coordinateSpace: 'screenshot' }),
            ...(options || {}),
            fromX: Number(fx),
            fromY: Number(fy),
            toX: Number(tx),
            toY: Number(ty),
          }))
        },
        async scroll(target, dx = 0, dy = 0, options = {}) {
          if (target && !Array.isArray(target) && typeof target === 'object' && ('deltaLinesX' in target || 'deltaLinesY' in target)) {
            return await callActiveCua('scroll', baseScope(target))
          }
          const isExplicitTarget =
            typeof target === 'string' ||
            typeof target === 'number' ||
            Array.isArray(target) ||
            (target && typeof target === 'object' && target.x !== undefined && target.y !== undefined)
          const ptParams = isExplicitTarget
            ? normalizePointParams(target, {})
            : { x: 200, y: 200, coordinateSpace: 'window' }
          return await callActiveCua('scroll', baseScope({
            ...(options || {}),
            ...ptParams,
            deltaLinesX: Number(dx || 0),
            deltaLinesY: Number(dy || 0),
          }))
        },
        async invoke(elementId) {
          return await callActiveCua('invoke', baseScope({ elementId: normalizeElId(elementId) }))
        },
        async setValue(elementId, value) {
          return await callActiveCua('setValue', baseScope({ elementId: normalizeElId(elementId), value }))
        },
        async performAction(elementId, action, value) {
          return await callActiveCua('performAction', baseScope({ elementId: normalizeElId(elementId), action, ...(value !== undefined ? { value } : {}) }))
        },
        async selectText(elementId, options = {}) {
          return await callActiveCua('selectText', baseScope({ ...(options || {}), ...(elementId !== undefined && elementId !== null ? { elementId: normalizeElId(elementId) } : {}) }))
        },
        async listActions(elementId) {
          return await callActiveCua('listActions', baseScope(elementId !== undefined && elementId !== null ? { elementId: normalizeElId(elementId) } : {}))
        },
        async typeText(text, options = {}) {
          return await callActiveCua('typeText', baseScope({ ...(options || {}), text: String(text ?? '') }))
        },
        async paste(text, options = {}) {
          return await callActiveCua('paste', baseScope({ ...(options || {}), text: String(text ?? '') }))
        },
        async pressKey(key, modifiers = [], options = {}) {
          return await callActiveCua('pressKey', baseScope({ ...(options || {}), key, modifiers: Array.isArray(modifiers) ? modifiers : [] }))
        },
        async sendKeyEvent(key, direction = 'down', options = {}) {
          return await callActiveCua('sendKeyEvent', baseScope({ ...(options || {}), key, direction }))
        },
      }
    }

    const wrapApp = (appData) => {
      const appHandle = appData.appHandle
      const getWinObj = async (windowId) => {
        const res = await callActiveCua('listWindows', { appHandle })
        const wins = Array.isArray(res.windows) ? res.windows : []
        if (wins.length === 0) throw new Error(`应用 ${appData.name || appHandle} 当前无可见窗口`)
        let target = null
        if (windowId) {
          target = wins.find((w) => w.windowId === windowId || String(w.hwnd) === String(windowId))
          if (!target) throw new Error(`未找到窗口 ${windowId}`)
        } else {
          target = wins.find((w) => w.focused) || wins.find((w) => !w.minimized) || wins[0]
        }
        return wrapWindow(appHandle, target)
      }

      return {
        appHandle,
        appKey: appData.appKey,
        pid: appData.pid,
        name: appData.name,
        processName: appData.processName,
        title: appData.title,
        windows: appData.windows || [],
        async getWindows() {
          const r = await callActiveCua('listWindows', { appHandle })
          return r.windows || []
        },
        async getWindow(windowId) {
          return await getWinObj(windowId)
        },
        async show(windowId) {
          return await callActiveCua('show', { appHandle, ...(windowId ? { windowId } : {}) })
        },
        async activate(windowId) {
          return await callActiveCua('activate', { appHandle, ...(windowId ? { windowId } : {}) })
        },
        async getAccessibilityTree(options = {}) {
          const w = await getWinObj(options?.windowId)
          return await w.getAccessibilityTree(options)
        },
        async getScreenshot(windowId) {
          const w = await getWinObj(windowId)
          return await w.getScreenshot()
        },
      }
    }

    const cuaFacade = {
      async getCapabilities() {
        return await dispatchCua('getCapabilities', {})
      },
      async listApps() {
        const r = await dispatchCua('listApps', {})
        return r.apps || []
      },
      async findApps(query = '') {
        const q = typeof query === 'string' ? { query } : query || {}
        const r = await dispatchCua('findApps', q)
        return r.apps || []
      },
      async getApp(selector) {
        let params
        if (typeof selector === 'string') {
          const clean = selector.trim()
          params = /^app_\d+$/i.test(clean) ? { appHandle: clean } : { name: clean }
        } else if (typeof selector === 'number') {
          params = { pid: selector }
        } else {
          params = selector || {}
        }
        const appData = await callActiveCua('getApp', params)
        return wrapApp(appData)
      },
      async launchApp(target, options = {}) {
        const params =
          typeof target === 'string'
            ? { name: target, ...(options || {}) }
            : target || {}
        const launched = await dispatchCua('launchApp', params)
        if (launched?.appHandle) {
          return wrapApp(launched)
        }
        return launched
      },
      async openFile(filePath, options = {}) {
        const fp = String(filePath || '').trim()
        if (!fp) throw new Error('cua.openFile 需要传入有效文件路径')
        const launched = await dispatchCua('launchApp', { path: fp, waitSec: 7, ...(options || {}) })
        if (!launched?.appHandle) {
          throw new Error(launched?.note || `未能获取打开文件 ${fp} 的应用窗口句柄`)
        }
        const appObj = wrapApp(launched)
        const winObj = await appObj.getWindow(launched.windowId || undefined)
        winObj.app = appObj
        return winObj
      },
    }

    const inspectFn = (...args) => {
      for (const item of args) {
        if (item && typeof item === 'object' && item._rawBase64) {
          collectedImages.push({
            data: item._rawBase64,
            mimeType: item.mimeType || 'image/jpeg',
            width: item.width,
            height: item.height,
            bytes: item.bytes,
            windowId: item.windowId,
            title: item.title,
          })
          outputs.push(
            `[截图捕获: ${item.title || item.windowId || '窗口'} · ${item.width}x${item.height} (窗口物理 ${item.windowWidth || item.width}x${item.windowHeight || item.height}, scaleX=${item.scaleX || 1}, scaleY=${item.scaleY || 1}, ${Math.round((item.bytes || 0) / 1024)}KB)]`
          )
        } else {
          outputs.push(formatInspectValue(item))
        }
      }
    }

    const sleepFn = (ms) => {
      ensureActive()
      const bounded = Math.max(0, Math.min(10_000, Number(ms) || 0))
      return new Promise((resolve) => setTimeout(resolve, bounded))
    }

    // Bind run-scoped helpers onto persistent sandbox context
    st.sandbox.cua = cuaFacade
    st.sandbox.inspect = inspectFn
    st.sandbox.sleep = sleepFn
    st.sandbox.console = Object.freeze(
      Object.assign(Object.create(null), {
        log: (...args) => inspectFn(...args),
        warn: (...args) => inspectFn(...args),
        error: (...args) => inspectFn(...args),
      })
    )

    const hoistedCode = hoistTopLevelBindings(cleanCode)
    const wrappedSource = `(async () => {\n${hoistedCode}\n})()`

    let runErr = null
    try {
      const script = new vm.Script(wrappedSource, { filename: 'cua_run_code.js' })
      const syncTimeout = Math.min(Math.max(1000, Number(timeoutMs) || DEFAULT_RUN_TIMEOUT_MS), 30_000)
      const execPromise = script.runInContext(st.context, { timeout: syncTimeout })
      await Promise.race([
        execPromise,
        new Promise((_, reject) => {
          const t = setTimeout(() => {
            aborted = true
            reject(new Error(`cua_run_code 执行超时 (${timeoutMs}ms)`))
          }, timeoutMs)
          t.unref?.()
        }),
      ])
    } catch (err) {
      runErr = err?.message || String(err)
    }

    let combinedText = outputs.join('\n')
    if (combinedText.length > maxOutputChars) {
      combinedText = `${combinedText.slice(0, maxOutputChars)}\n...(输出总长 ${combinedText.length} 字符，已截断)`
    }

    // Keep at most the latest N screenshots to prevent ballooning context window
    const keptImages = collectedImages.slice(-maxInspectImages)
    const collapsedCount = collectedImages.length - keptImages.length
    if (collapsedCount > 0) {
      combinedText = `[提示：本轮脚本共截取 ${collectedImages.length} 张画面，已自动仅保留最新 ${keptImages.length} 张送入视觉模型]\n${combinedText}`
    }

    const resultPayload = {
      ok: !runErr,
      ...(description ? { description } : {}),
      opCount: opsLog.length,
      opsLog,
      output: combinedText || (runErr ? '' : '（脚本已执行完成；如需向模型返回文本或截图请使用 inspect(...)）'),
      ...(keptImages.length > 0 ? { imageCount: keptImages.length } : {}),
      ...(runErr ? { error: runErr } : {}),
    }

    if (keptImages.length > 0) {
      Object.defineProperty(resultPayload, '__imageAttachments', {
        value: keptImages.map((img) => ({ data: img.data, mimeType: img.mimeType || 'image/jpeg' })),
        enumerable: false,
      })
    }

    return resultPayload
  }

  function clearSession(sessionId) {
    if (sessionId) sessionStates.delete(String(sessionId))
    else sessionStates.clear()
  }

  return {
    execute,
    clearSession,
  }
}

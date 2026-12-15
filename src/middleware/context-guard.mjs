/**
 * desktop-cua — Agent Context & Safety Guard Middleware
 *
 * 1. `pruneHistoricalMessageImages`: Sliding-window image pruning on OpenAI Chat Completions
 *    `messages` before upstream LLM calls, preventing multi-turn screenshot bloat.
 * 2. `detectBroadRecursiveScan`: Blocks unbounded recursive disk scans (e.g. `Get-ChildItem C:\ -Recurse`)
 *    that hang shells for 60-120s when locating downloaded files.
 */

/**
 * Sliding-window image pruning on OpenAI Chat Completions `messages`.
 * Keeps at most the newest `maxKeep` images (within `maxBytes`), replacing older screenshots
 * with compact text placeholders so long CUA/vision sessions do not bloat token usage.
 */
export function pruneHistoricalMessageImages(messages = [], maxKeep = 2, maxBytes = 1048576) {
  if (!Array.isArray(messages) || messages.length === 0) return messages
  const locations = []
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (!m || !Array.isArray(m.content)) continue
    for (let j = 0; j < m.content.length; j++) {
      const part = m.content[j]
      if (part && (part.type === 'image_url' || part.type === 'image')) {
        const rawUrl = String(part.image_url?.url || part.data || '')
        const estBytes = Math.ceil((rawUrl.length * 3) / 4)
        locations.push({ i, j, estBytes })
      }
    }
  }
  if (locations.length <= maxKeep) {
    const totalBytes = locations.reduce((s, x) => s + x.estBytes, 0)
    if (totalBytes <= maxBytes) return messages
  }

  const keepSet = new Set()
  let usedBytes = 0
  for (let k = locations.length - 1; k >= 0; k--) {
    const loc = locations[k]
    if (keepSet.size >= maxKeep) break
    if (usedBytes + loc.estBytes > maxBytes && keepSet.size > 0) continue
    usedBytes += loc.estBytes
    keepSet.add(`${loc.i}:${loc.j}`)
  }

  return messages.map((m, i) => {
    if (!m || !Array.isArray(m.content)) return m
    let changed = false
    const nextContent = m.content.map((part, j) => {
      if (part && (part.type === 'image_url' || part.type === 'image') && !keepSet.has(`${i}:${j}`)) {
        changed = true
        return { type: 'text', text: '[历史窗口截图已归档，仅保留最新画面以提升推理速度]' }
      }
      return part
    })
    return changed ? { ...m, content: nextContent } : m
  })
}

/**
 * Intercepts unbounded recursive directory scans against drive roots or user profile roots
 * (e.g. `Get-ChildItem -Path 'C:\Users\name','D:\' -Recurse`) that commonly hang for 60-120s.
 */
export function detectBroadRecursiveScan(command) {
  const cmd = String(command || '')
  if (!cmd.trim()) return null

  const extractPathTokens = (text) => {
    const out = []
    for (const m of text.matchAll(/'([^']*)'/g)) out.push(m[1])
    for (const m of text.matchAll(/"((?:[^"\\]|\\.)*)"/g)) out.push(m[1].replace(/\\"/g, '"'))
    for (const m of text.matchAll(/[^\s,'";|&()]+/g)) out.push(m[0])
    return out
  }

  const findBroadRootToken = (text) => {
    for (const raw of extractPathTokens(text)) {
      const cleaned = raw
        .trim()
        .replace(/^[\\'"]+|[\\'"]+$/g, '')
        .replace(/\\\\/g, '\\')
        .replace(/\//g, '\\')
      if (!cleaned) continue
      if (cleaned === '\\' || cleaned === '~' || cleaned === '~\\') return raw.trim()
      const noTrail = cleaned.replace(/\\+$/, '')
      if (/^[A-Za-z]:$/.test(noTrail)) return noTrail + '\\'
      if (/^[A-Za-z]:\\Users(?:\\[^\\]+)?$/i.test(noTrail)) return noTrail
      if (/^(?:\$env:USERPROFILE|\$\{env:USERPROFILE\}|%USERPROFILE%)$/i.test(noTrail)) return noTrail
      if (/^[A-Za-z]:\\(?:Windows|Program Files(?: \(x86\))?|ProgramData)$/i.test(noTrail)) return noTrail
    }
    return ''
  }

  const segments = cmd.split(/[;\r\n|]+/).filter((s) => s.trim())
  for (const seg of segments) {
    const isPsRecurse =
      /\b(?:Get-ChildItem|gci|dir|ls)\b/i.test(seg) &&
      /(?:^|\s)-(?:Recurse|r)(?::\s*\$?true)?(?=$|\s)/i.test(seg) &&
      !/\s-Depth\s+[0-2]\b/i.test(seg)
    const isCmdRecurse =
      (/\bdir\b[^|&;\r\n]*\s\/s\b/i.test(seg) || /\b(?:where|for)\s+\/r\b/i.test(seg)) &&
      !/\s-Depth\s+[0-2]\b/i.test(seg)
    const isPosixFind =
      /\bfind\s+(?:['"]?(?:\/|~|\/[a-zA-Z]+)['"]?)(?:\s|$)/.test(seg) &&
      !/\s-maxdepth\s+[0-2]\b/.test(seg)

    if (!isPsRecurse && !isCmdRecurse && !isPosixFind) continue

    if (isPosixFind) {
      const pm = seg.match(/\bfind\s+(['"]?(?:\/|~|\/[a-zA-Z]+)['"]?)(?:\s|$)/)
      const rootPosix = (pm?.[1] || '/').replace(/['"]/g, '')
      if (/^(?:\/|~|\/Users|\/home|\/var|\/etc|\/usr)$/.test(rootPosix)) {
        return {
          blocked: true,
          matchedTarget: rootPosix,
          message:
            '已拦截对全盘或用户根目录执行无深度限制的递归扫描（极易卡死 60–120 秒直至超时）。请改用具体子目录或加 -maxdepth 2；若要定位浏览器刚下载的文件，请先读取目标浏览器进程命令行参数，再读取其配置中的下载目录（毫秒级定位）。',
        }
      }
    }

    const matchedTarget = findBroadRootToken(seg)
    if (matchedTarget) {
      return {
        blocked: true,
        matchedTarget,
        message:
          `已拦截对全盘或用户根目录（${matchedTarget}）执行无深度限制的递归扫描（极易卡死 60–120 秒直至超时）。请改用具体子目录或加 -Depth 2；若要定位 Chrome/Edge 刚下载的文件，请先用 Get-CimInstance Win32_Process 读取对应浏览器进程命令行的 --user-data-dir 参数，再读取其 Default\\Preferences 中的 download.default_directory（毫秒级定位），或直接在 chrome://downloads 页面点击「在文件夹中显示」。`,
      }
    }
  }
  return null
}

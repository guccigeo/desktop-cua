/**
 * desktop-cua — Zero-Focus PIP Floating Monitor for Electron Hosts
 *
 * Displays a compact always-on-top `360x248` preview overlay (`focusable: false`, `showInactive()`)
 * showing live background window frames, a pulsing click reticle mapped to `windowWidth/windowHeight`,
 * current action tag, and quick "Switch to Window" / "Hide" controls without stealing user focus.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const CUA_MONITOR_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 100%; height: 100%; overflow: hidden; background: #0e131c; color: #e5ecf6; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif; user-select: none; }
  .shell { width: 100%; height: 100%; display: flex; flex-direction: column; border: 1px solid rgba(255,255,255,0.14); border-radius: 10px; overflow: hidden; }
  .hdr { height: 32px; flex-shrink: 0; padding: 0 8px 0 10px; display: flex; align-items: center; justify-content: space-between; gap: 6px; background: linear-gradient(180deg, #171f2e 0%, #121824 100%); border-bottom: 1px solid rgba(255,255,255,0.08); -webkit-app-region: drag; }
  .hdr-left { display: flex; align-items: center; gap: 6px; min-width: 0; }
  .dot { width: 7px; height: 7px; border-radius: 99px; background: #22c55e; box-shadow: 0 0 8px #22c55e; flex-shrink: 0; }
  .app-name { font-size: 11px; font-weight: 600; color: #f8fafc; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 110px; }
  .action-tag { font-size: 10px; color: #facc15; background: rgba(250, 204, 21, 0.14); padding: 1px 6px; border-radius: 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 110px; }
  .hdr-btns { display: flex; align-items: center; gap: 4px; flex-shrink: 0; -webkit-app-region: no-drag; }
  .btn { border: 1px solid rgba(255,255,255,0.14); background: rgba(255,255,255,0.06); color: #cbd5e1; font-size: 10px; padding: 2px 7px; border-radius: 4px; cursor: pointer; line-height: 1.4; }
  .btn:hover { background: rgba(255,255,255,0.14); color: #fff; }
  .stage { position: relative; flex: 1; background: #090d14; display: flex; align-items: center; justify-content: center; overflow: hidden; }
  .stage img { width: 100%; height: 100%; object-fit: contain; display: none; }
  .empty { font-size: 11px; color: #64748b; }
  .reticle { position: absolute; width: 22px; height: 22px; margin-left: -11px; margin-top: -11px; border-radius: 99px; border: 2px solid #f43f5e; box-shadow: 0 0 0 2px rgba(244,63,94,0.28), 0 0 12px rgba(244,63,94,0.65); pointer-events: none; display: none; animation: pulse 0.8s ease-out; }
  @keyframes pulse { 0% { transform: scale(1.7); opacity: 0.35; } 100% { transform: scale(1); opacity: 1; } }
  .ftr { height: 22px; flex-shrink: 0; padding: 0 10px; display: flex; align-items: center; justify-content: space-between; font-size: 10px; color: #94a3b8; background: #0d121b; border-top: 1px solid rgba(255,255,255,0.06); }
  .win-title { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 240px; }
  .tag-bg { color: #38bdf8; flex-shrink: 0; }
</style>
</head>
<body>
<div class="shell">
  <div class="hdr">
    <div class="hdr-left">
      <span class="dot"></span>
      <span id="appName" class="app-name">电脑控制监视器</span>
      <span id="actionTag" class="action-tag">运行中</span>
    </div>
    <div class="hdr-btns">
      <button id="btnAct" class="btn" title="切换到目标应用窗口">切到窗口</button>
      <button id="btnHide" class="btn" title="暂时隐藏浮窗">隐藏</button>
    </div>
  </div>
  <div id="stage" class="stage">
    <span id="emptyTip" class="empty">正在捕获后台窗口画面…</span>
    <img id="shotImg" alt="window preview" />
    <div id="reticle" class="reticle"></div>
  </div>
  <div class="ftr">
    <span id="winTitle" class="win-title">-</span>
    <span class="tag-bg">后台无干扰执行中</span>
  </div>
</div>
<script>
  document.getElementById('btnAct').addEventListener('click', function () {
    location.hash = '#cua-cmd=activate&t=' + Date.now();
  });
  document.getElementById('btnHide').addEventListener('click', function () {
    location.hash = '#cua-cmd=hide&t=' + Date.now();
  });
  function positionReticle(pointer) {
    var r = document.getElementById('reticle');
    var img = document.getElementById('shotImg');
    var st = document.getElementById('stage');
    if (!pointer || !pointer.windowWidth || !pointer.windowHeight || img.style.display === 'none' || !img.naturalWidth || !img.naturalHeight) {
      r.style.display = 'none';
      return;
    }
    var sw = st.clientWidth, sh = st.clientHeight;
    var iw = img.naturalWidth, ih = img.naturalHeight;
    var scale = Math.min(sw / iw, sh / ih);
    var rw = iw * scale, rh = ih * scale;
    var ox = (sw - rw) / 2, oy = (sh - rh) / 2;
    var px = ox + (pointer.x / pointer.windowWidth) * rw;
    var py = oy + (pointer.y / pointer.windowHeight) * rh;
    r.style.left = Math.round(px) + 'px';
    r.style.top = Math.round(py) + 'px';
    r.style.display = 'block';
    r.style.animation = 'none';
    void r.offsetWidth;
    r.style.animation = 'pulse 0.7s ease-out';
  }
  window.__updateCuaMonitor = function (p) {
    if (!p) return;
    if (p.appName) document.getElementById('appName').textContent = p.appName;
    if (p.actionLabel) document.getElementById('actionTag').textContent = p.actionLabel;
    if (p.windowTitle) document.getElementById('winTitle').textContent = p.windowTitle;
    var img = document.getElementById('shotImg');
    var tip = document.getElementById('emptyTip');
    if (p.imageDataUrl) {
      img.onload = function () { positionReticle(p.pointer); };
      img.src = p.imageDataUrl;
      img.style.display = 'block';
      tip.style.display = 'none';
    } else {
      positionReticle(p.pointer);
    }
  };
</script>
</body>
</html>`

export function createCuaMonitorController({
  BrowserWindow,
  screen,
  htmlCacheDir,
  onActivateWindow,
  width = 360,
  height = 248,
  autoHideMs = 12_000,
  muteDurationMs = 30_000,
} = {}) {
  if (!BrowserWindow) {
    throw new Error('createCuaMonitorController 需要传入 Electron BrowserWindow 构造器')
  }

  let win = null
  let ready = false
  let hideTimer = null
  let lastPayload = null
  let mutedUntil = 0
  let lastMeta = { appHandle: '', windowId: '' }
  let disposed = false

  function ensureWindow() {
    if (win && !win.isDestroyed()) return win
    let x = 24
    let y = 24
    try {
      const wa = screen?.getPrimaryDisplay?.()?.workArea
      if (wa) {
        x = wa.x + 24
        y = wa.y + 24
      }
    } catch {}

    ready = false
    win = new BrowserWindow({
      width,
      height,
      minWidth: 280,
      minHeight: 190,
      x,
      y,
      alwaysOnTop: true,
      focusable: false,
      skipTaskbar: true,
      frame: false,
      transparent: false,
      backgroundColor: '#0e131c',
      resizable: true,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })
    try {
      win.setAlwaysOnTop(true, 'floating')
    } catch {}

    const baseDir = htmlCacheDir || os.tmpdir()
    fs.mkdirSync(baseDir, { recursive: true })
    const htmlFile = path.join(baseDir, 'desktop-cua-monitor.html')
    fs.writeFileSync(htmlFile, CUA_MONITOR_HTML, 'utf8')

    win.webContents.on('did-finish-load', () => {
      ready = true
      if (lastPayload && win && !win.isDestroyed()) {
        win.webContents
          .executeJavaScript(`window.__updateCuaMonitor?.(${JSON.stringify(lastPayload)})`)
          .catch(() => {})
      }
    })

    win.webContents.on('did-navigate-in-page', (_ev, navUrl) => {
      const u = String(navUrl || '')
      if (u.includes('#cua-cmd=hide')) {
        mutedUntil = Date.now() + muteDurationMs
        if (win && !win.isDestroyed()) win.hide()
      } else if (u.includes('#cua-cmd=activate')) {
        if (lastMeta.appHandle || lastMeta.windowId) {
          onActivateWindow?.(lastMeta)
        }
      }
    })

    win.on('closed', () => {
      win = null
      ready = false
    })

    win.loadFile(htmlFile).catch(() => {})
    return win
  }

  function handleEvent(payload) {
    if (disposed || !payload || typeof payload !== 'object') return
    if (payload.appHandle || payload.windowId) {
      lastMeta = {
        appHandle: payload.appHandle || lastMeta.appHandle,
        windowId: payload.windowId || lastMeta.windowId,
      }
    }
    if (Date.now() < mutedUntil) return

    lastPayload = payload
    const w = ensureWindow()
    if (w && !w.isDestroyed()) {
      if (!w.isVisible()) {
        try {
          w.showInactive()
        } catch {}
      }
      if (ready) {
        w.webContents
          .executeJavaScript(`window.__updateCuaMonitor?.(${JSON.stringify(payload)})`)
          .catch(() => {})
      }
    }

    if (hideTimer) clearTimeout(hideTimer)
    hideTimer = setTimeout(() => {
      if (win && !win.isDestroyed() && win.isVisible()) {
        try {
          win.hide()
        } catch {}
      }
    }, autoHideMs)
    hideTimer.unref?.()
  }

  function hide() {
    if (hideTimer) {
      clearTimeout(hideTimer)
      hideTimer = null
    }
    if (win && !win.isDestroyed() && win.isVisible()) {
      try { win.hide() } catch {}
    }
  }

  function destroy() {
    disposed = true
    if (hideTimer) {
      clearTimeout(hideTimer)
      hideTimer = null
    }
    if (win && !win.isDestroyed()) {
      try { win.destroy() } catch {}
    }
    win = null
    ready = false
  }

  return {
    handleEvent,
    hide,
    destroy,
  }
}

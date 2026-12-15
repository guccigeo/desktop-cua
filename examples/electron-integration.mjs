/**
 * 示例：在 Electron 桌面端应用中集成 desktop-cua + 无焦点画中画（PIP）实时悬浮监控窗
 * （此文件展示主进程接线方式，在 Electron 主进程中引入运行）
 */
import path from 'node:path'
import { app, BrowserWindow, screen } from 'electron'
import {
  createCuaEngine,
  createCuaProgramRunner,
  createCuaMonitorController,
  createCuaHttpServer,
} from '../src/index.mjs'

export async function mountCuaIntoElectronApp() {
  const userDataDir = app.getPath('userData')

  // 1. 创建无焦点 360x248 画中画悬浮窗控制器
  let cuaEngine = null
  const monitor = createCuaMonitorController({
    BrowserWindow,
    screen,
    htmlCacheDir: userDataDir,
    onActivateWindow: ({ appHandle, windowId }) => {
      cuaEngine?.callMethod('activate', { appHandle, windowId }).catch(() => {})
    },
  })

  // 2. 启动零依赖桌面控制引擎，并将后台操作/截图红圈推送到 PIP 悬浮窗
  cuaEngine = createCuaEngine({
    dataDir: userDataDir,
    onMonitorEvent: (payload) => monitor.handleEvent(payload),
  })
  const programRunner = createCuaProgramRunner({ cuaEngine })

  // 3. 可选：挂一个本机回环 HTTP API 给渲染层「系统设置」面板管理开关与逐应用授权
  const apiServer = createCuaHttpServer({
    cuaEngine,
    programRunner,
    host: '127.0.0.1',
    port: 0, // 自动分配空闲端口
  })
  const addr = await apiServer.start()

  app.on('will-quit', async () => {
    monitor.destroy()
    await apiServer.close()
    cuaEngine.dispose()
  })

  return {
    cuaEngine,
    programRunner,
    monitor,
    localApiUrl: addr.url,
    userDataPath: path.join(userDataDir, 'cua-permissions.json'),
  }
}

/**
 * desktop-cua — Human-Readable Tool Trace Labels for Agent UIs
 */

const METHOD_LABELS = {
  getCapabilities: '探测桌面控制能力',
  listApps: '枚举运行中的应用',
  findApps: '查找桌面应用',
  getApp: '定位目标应用',
  launchApp: '启动桌面应用',
  activate: '置顶激活窗口',
  show: '还原显示窗口',
  listWindows: '枚举应用窗口',
  getState: '读取界面控件树',
  getAccessibilityTree: '读取紧凑控件树',
  listActions: '查看控件可执行动作',
  getActionSchema: '查看动作参数说明',
  performAction: '执行控件语义动作',
  invoke: '触发控件默认动作',
  toggleMouse: '控制鼠标按键状态',
  mouseMove: '移动系统光标',
  click: '点击界面元素',
  setValue: '直接填写控件值',
  selectText: '全选控件文本',
  typeText: '输入文本内容',
  paste: '粘贴文本内容',
  pressKey: '发送按键组合',
  sendKeyEvent: '发送按键状态事件',
  scroll: '滚动窗口视图',
  drag: '拖拽界面区域',
  screenshot: '截取窗口画面',
}

function clip(str, maxLen = 40) {
  const s = String(str || '').replace(/\s+/g, ' ').trim()
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s
}

function firstStr(obj, keys) {
  if (!obj || typeof obj !== 'object') return ''
  for (const k of keys) {
    if (typeof obj[k] === 'string' && obj[k].trim()) return obj[k].trim()
  }
  return ''
}

export function describeCuaToolCall(tool, args = {}) {
  let a = args
  if (typeof a === 'string') {
    try { a = JSON.parse(a) } catch { a = {} }
  }
  a = a && typeof a === 'object' ? a : {}

  if (tool === 'cua_run_code') {
    const desc = firstStr(a, ['description'])
    const code = firstStr(a, ['code'])
    return {
      step: desc ? `操作电脑 · ${clip(desc, 42)}` : '操作电脑 · 批量执行桌面任务',
      groupKey: `${tool}:${desc || clip(code, 32)}`,
    }
  }

  if (tool === 'computer_use') {
    const method = firstStr(a, ['method'])
    const p = a.params && typeof a.params === 'object' ? a.params : {}
    const mLabel = METHOD_LABELS[method] || method || '操控桌面软件'
    const target = firstStr(p, ['name', 'processName', 'elementId', 'windowId', 'appHandle', 'key', 'query'])
    return {
      step: target ? `电脑控制 · ${mLabel} · ${clip(target, 28)}` : `电脑控制 · ${mLabel}`,
      groupKey: `${tool}:${method}:${target}`,
    }
  }

  if (tool === 'computer_use_reference') {
    return { step: '查阅电脑控制四级守则', groupKey: tool }
  }

  if (tool === 'cua_reset') {
    return { step: '重置电脑控制脚本沙箱', groupKey: tool }
  }

  return null
}

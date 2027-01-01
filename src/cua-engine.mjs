/**
 * desktop-cua — Zero-Dependency Native Desktop Computer Use Engine (v2.1)
 *
 * Evolved from DSH (`packages/computer-use/cua-windows`, MIT) concepts with major Windows optimizations:
 *  - Windows 后端：使用 Windows 10/11 系统内置 PowerShell 5.1 + .NET Framework 4.8 原生 UIA / Win32 / System.Drawing，零外部依赖；
 *  - 真正后台无焦点操作：`click` 通过 ChildWindowFromPointEx + WM_MOUSEMOVE + WM_LBUTTONDOWN/UP 精准投递，不偷转 invoke；
 *    `pressKey`/`sendKeyEvent`/`typeText` 通过 AttachThreadInput + GetGUIThreadInfo + SetKeyboardState + MapVirtualKeyEx 构造完整扫描码与修饰键位，
 *    支持在后台向 WPS/Qt/Win32/Electron 窗口发送 Ctrl+S、Ctrl+Z、Enter、Escape 而不抢占用户当前焦点；
 *  - 统一坐标空间：缓存每个窗口最近截图缩放比（scaleX = winW / shotW, scaleY = winH / shotH），点击截图坐标自动无偏还原物理像素；
 *  - 紧凑 UIA 文本树：`getAccessibilityTree` 过滤纯布局噪音节点（Group/Pane/Custom），缩进树结构单次可读 500+ 控件；
 *  - 实时画中画监控事件：支持 `onMonitorEvent` 向桌面端独立无焦点悬浮小窗推送缩略画面与点击红圈坐标。
 */
import crypto from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export const CUA_METHODS = [
  'getCapabilities',
  'listApps',
  'findApps',
  'getApp',
  'launchApp',
  'activate',
  'show',
  'listWindows',
  'getState',
  'getAccessibilityTree',
  'listActions',
  'getActionSchema',
  'performAction',
  'invoke',
  'toggleMouse',
  'mouseMove',
  'click',
  'setValue',
  'selectText',
  'typeText',
  'paste',
  'pressKey',
  'sendKeyEvent',
  'scroll',
  'drag',
  'screenshot',
]

const EXEMPT_METHODS = new Set(['getCapabilities', 'listApps', 'findApps'])
const SYSTEM_INPUT_REQUIRED_METHODS = new Set(['mouseMove', 'drag'])
const MONITOR_OBSERVABLE_METHODS = new Set([
  'show',
  'activate',
  'getState',
  'getAccessibilityTree',
  'performAction',
  'invoke',
  'click',
  'toggleMouse',
  'mouseMove',
  'setValue',
  'selectText',
  'typeText',
  'paste',
  'pressKey',
  'sendKeyEvent',
  'scroll',
  'drag',
  'screenshot',
])

const ACTION_LABEL_MAP = {
  show: '后台显示窗口',
  activate: '置顶激活窗口',
  getState: '读取控件状态',
  getAccessibilityTree: '读取紧凑控件树',
  performAction: '执行控件语义动作',
  invoke: '触发控件默认动作',
  click: '点击界面目标',
  toggleMouse: '切换鼠标按键',
  mouseMove: '移动指针',
  setValue: '直接写入控件值',
  selectText: '全选控件文本',
  typeText: '输入文本内容',
  paste: '粘贴剪贴板文本',
  pressKey: '发送按键/快捷键',
  sendKeyEvent: '发送按键事件',
  scroll: '滚动窗口内容',
  drag: '拖拽界面区域',
  screenshot: '截取窗口画面',
}

const CUA_GUIDANCE_TEXT = `### 桌面电脑控制（Computer Use v2.1）效率与安全守则

1. **【快车道原则】文档/数据任务优先走本地脚本或接口，再用 CUA 打开验收**
   - 制作 PPT / Excel / Word / PDF 等文档时，**严禁靠模拟鼠标在软件里一页页手打**；优先使用结构化文档生成工具或模板引擎生成原生文件，再用 **\`cua_run_code\`** 一步打开并截图验收：
     \`\`\`js
     const win = await cua.openFile(filePath); // 自动打开目标文档并增量锁窗（不误关/修改原有其他文件）
     await sleep(1000);
     inspect(await win.getScreenshot());
     \`\`\`
   - 查询业务/数据库/API 数据时，优先用 MCP 工具或后端接口，不走 UI 点击翻页查询。
   - 定位 Chrome / Edge 下载文件时，**严禁**对 \`C:\\Users\\<用户>\` 或 \`C:\\\`/\`D:\\\` 执行无深度限制的 \`Get-ChildItem -Recurse\`（极易扫描缓存导致卡死超时）；应查询浏览器 \`Win32_Process.CommandLine\` 中的 \`--user-data-dir\` 并读取其 \`Default\\Preferences\` -> \`download.default_directory\`，或在 \`chrome://downloads\` 点击「在文件夹中显示」。

2. **优先使用 \`cua_run_code\` 批量编排（严禁逐条慢速调用单步 \`computer_use\`）**
   - 把查找应用/打开文件、读取 \`getAccessibilityTree\` 过滤定位（控件 ID 为 \`'el_12'\` 字符串格式）、连续操作、\`sleep(600)\` 等待、最后 \`getScreenshot()\` 截图核查合并在一个 \`cua_run_code\` JS 代码块里一次执行完！
   - Windows 11 WinUI3 新版记事本启动时会自动恢复旧标签页且未聚焦时不响应 \`Ctrl+N\`，新建空白页优先在控件树找「添加新标签页」（\`id=AddButton\`）调用 \`win.invoke('el_xx')\`。
   - 会话内 \`cua_run_code\` 顶层变量（如 \`wps\`、\`win\`）跨轮持久保留，下一轮可直接复用。

3. **四级低干扰与后台精确控制原则**
   - **Level 0 只读探查**：\`win.getAccessibilityTree({ maxElements: 500, maxDepth: 12 })\` 紧凑文本树噪音极低，可正则过滤出按钮/输入框；搭配 \`win.getScreenshot()\` 确认自绘区域。
   - **Level 1 语义直调**：优先 \`win.invoke('el_12')\`、\`win.setValue('el_15', '...')\`，零焦点抢占。
   - **Level 2 后台窗口输入**：\`win.click([x, y])\` 默认按最近截图坐标系自动等比换算物理像素，且走后台窗口消息不抢前台；\`win.pressKey('s', ['ctrl'])\` / \`win.typeText('...')\` 通过线程输入队列附着直接发往目标窗口后台焦点控件。
   - **Level 3/4 前台接管**：只有窗口完全不响应后台消息时，才调用 \`win.activate()\` 或传 \`{ useSystemInput: true }\`（受安全开关 \`allowSystemInput\` 保护）。

4. **高风险红线**
   - 发送即时消息/邮件、转账付款/审批、永久删除现有文件或修改关键系统设置前，先向用户明确复述确认。`

export function getCuaGuidance(options = {}) {
  const extra = typeof options?.extra === 'string' && options.extra.trim() ? `

${options.extra.trim()}` : ''
  return {
    guidance: `${CUA_GUIDANCE_TEXT}${extra}`,
    levels: [
      { level: 0, name: '只读无感知', methods: ['getCapabilities', 'listApps', 'findApps', 'getApp', 'listWindows', 'getAccessibilityTree', 'getState', 'listActions', 'getActionSchema', 'screenshot'] },
      { level: 1, name: 'UIA语义直调', methods: ['invoke', 'setValue', 'performAction'] },
      { level: 2, name: '后台窗口级精准输入', methods: ['show', 'click', 'selectText', 'typeText', 'paste', 'pressKey', 'sendKeyEvent', 'scroll'] },
      { level: 3, name: '系统级前后台强接管(需开关授权)', methods: ['launchApp', 'activate', 'toggleMouse', 'mouseMove', 'drag'] },
    ],
  }
}

export const WINDOWS_HELPER_PS1 = String.raw`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [Console]::InputEncoding = $utf8NoBom
    [Console]::OutputEncoding = $utf8NoBom
} catch {}

$csharpSource = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Forms;

namespace DesktopCua
{
    internal sealed class ElementCacheEntry
    {
        public string ElementId;
        public IntPtr Hwnd;
        public string WindowId;
        public string AppHandle;
        public int[] RuntimeId;
        public Dictionary<string, object> Bounds;
        public string Role;
        public string Name;
        public List<string> Actions;
        public AutomationElement Control;
    }

    internal sealed class ShotScaleInfo
    {
        public int ShotWidth;
        public int ShotHeight;
        public int WindowWidth;
        public int WindowHeight;
    }

    public static class Worker
    {
        private const int PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        private const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
        private const int DWMWA_CLOAKED = 14;
        private const int SW_SHOWNOACTIVATE = 4;
        private const int SW_RESTORE = 9;
        private const uint PW_RENDERFULLCONTENT = 0x00000002;
        private const int GCL_STYLE = -26;
        private const long CS_DBLCLKS = 0x0008;
        private const int WindowMessageHoldMs = 50;

        private const uint WM_CLOSE = 0x0010;
        private const uint WM_KEYDOWN = 0x0100;
        private const uint WM_KEYUP = 0x0101;
        private const uint WM_CHAR = 0x0102;
        private const uint WM_SYSKEYDOWN = 0x0104;
        private const uint WM_SYSKEYUP = 0x0105;
        private const uint WM_SYSCOMMAND = 0x0112;
        private const uint SC_CLOSE = 0xF060;
        private const uint WM_MOUSEMOVE = 0x0200;
        private const uint WM_LBUTTONDOWN = 0x0201;
        private const uint WM_LBUTTONUP = 0x0202;
        private const uint WM_LBUTTONDBLCLK = 0x0203;
        private const uint WM_RBUTTONDOWN = 0x0204;
        private const uint WM_RBUTTONUP = 0x0205;
        private const uint WM_RBUTTONDBLCLK = 0x0206;
        private const uint WM_MBUTTONDOWN = 0x0207;
        private const uint WM_MBUTTONUP = 0x0208;
        private const uint WM_MBUTTONDBLCLK = 0x0209;
        private const uint WM_MOUSEWHEEL = 0x020A;
        private const uint WM_PASTE = 0x0302;
        private const uint EM_SETSEL = 0x00B1;

        private const uint MK_LBUTTON = 0x0001;
        private const uint MK_RBUTTON = 0x0002;
        private const uint MK_SHIFT = 0x0004;
        private const uint MK_CONTROL = 0x0008;
        private const uint MK_MBUTTON = 0x0010;

        private const uint CWP_SKIPINVISIBLE = 0x0001;
        private const uint CWP_SKIPDISABLED = 0x0002;
        private const uint CWP_SKIPTRANSPARENT = 0x0004;

        private const uint INPUT_MOUSE = 0;
        private const uint INPUT_KEYBOARD = 1;
        private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        private const uint MOUSEEVENTF_LEFTUP = 0x0004;
        private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
        private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
        private const uint MOUSEEVENTF_WHEEL = 0x0800;
        private const uint MOUSEEVENTF_HWHEEL = 0x1000;
        private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
        private const uint KEYEVENTF_KEYUP = 0x0002;
        private const uint KEYEVENTF_UNICODE = 0x0004;

        [StructLayout(LayoutKind.Sequential)]
        private struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct POINT
        {
            public int X;
            public int Y;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct GUITHREADINFO
        {
            public int cbSize;
            public uint flags;
            public IntPtr hwndActive;
            public IntPtr hwndFocus;
            public IntPtr hwndCapture;
            public IntPtr hwndMenuOwner;
            public IntPtr hwndMoveSize;
            public IntPtr hwndCaret;
            public RECT rcCaret;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MOUSEINPUT
        {
            public int dx;
            public int dy;
            public uint mouseData;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct KEYBDINPUT
        {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct HARDWAREINPUT
        {
            public uint uMsg;
            public ushort wParamL;
            public ushort wParamH;
        }

        [StructLayout(LayoutKind.Explicit)]
        private struct InputUnion
        {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
            [FieldOffset(0)] public HARDWAREINPUT hi;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct INPUT
        {
            public uint type;
            public InputUnion u;
        }

        private delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);

        [DllImport("shcore.dll")]
        private static extern int SetProcessDpiAwareness(int value);

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool IsWindow(IntPtr hwnd);

        [DllImport("user32.dll")]
        private static extern bool IsChild(IntPtr hWndParent, IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hwnd);

        [DllImport("user32.dll")]
        private static extern bool IsIconic(IntPtr hwnd);

        [DllImport("user32.dll")]
        private static extern bool IsZoomed(IntPtr hwnd);

        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hwnd, int nCmdShow);

        [DllImport("user32.dll")]
        private static extern bool BringWindowToTop(IntPtr hwnd);

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hwnd);

        [DllImport("user32.dll")]
        private static extern IntPtr SetFocus(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int processId);

        [DllImport("user32.dll")]
        private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

        [DllImport("user32.dll")]
        private static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO lpgui);

        [DllImport("user32.dll")]
        private static extern bool GetKeyboardState(byte[] lpKeyState);

        [DllImport("user32.dll")]
        private static extern bool SetKeyboardState(byte[] lpKeyState);

        [DllImport("user32.dll")]
        private static extern IntPtr GetKeyboardLayout(uint idThread);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern uint MapVirtualKeyExW(uint uCode, uint uMapType, IntPtr dwhkl);

        [DllImport("user32.dll", EntryPoint = "GetClassLongPtrW")]
        private static extern IntPtr GetClassLongPtr64(IntPtr hWnd, int nIndex);

        [DllImport("user32.dll", EntryPoint = "GetClassLongW")]
        private static extern uint GetClassLong32(IntPtr hWnd, int nIndex);

        [DllImport("kernel32.dll")]
        private static extern uint GetCurrentThreadId();

        [DllImport("user32.dll")]
        private static extern bool GetWindowRect(IntPtr hwnd, out RECT lpRect);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowTextLengthW(IntPtr hwnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowTextW(IntPtr hwnd, StringBuilder lpString, int nMaxCount);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetClassNameW(IntPtr hwnd, StringBuilder lpClassName, int nMaxCount);

        [DllImport("user32.dll")]
        private static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);

        [DllImport("user32.dll")]
        private static extern bool ScreenToClient(IntPtr hwnd, ref POINT lpPoint);

        [DllImport("user32.dll")]
        private static extern IntPtr WindowFromPoint(POINT point);

        [DllImport("user32.dll")]
        private static extern IntPtr ChildWindowFromPointEx(IntPtr hwndParent, POINT pt, uint flags);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern bool PostMessageW(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr SendMessageW(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool SetCursorPos(int x, int y);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern short VkKeyScanExW(char ch, IntPtr dwhkl);

        [DllImport("kernel32.dll")]
        private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);

        [DllImport("kernel32.dll")]
        private static extern bool CloseHandle(IntPtr hObject);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern bool QueryFullProcessImageNameW(IntPtr hProcess, int dwFlags, StringBuilder lpExeName, ref int lpdwSize);

        [DllImport("dwmapi.dll")]
        private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);

        [DllImport("dwmapi.dll")]
        private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);

        private static readonly JavaScriptSerializer Json = CreateSerializer();
        private static readonly Dictionary<string, Dictionary<string, object>> AppHandleMap = new Dictionary<string, Dictionary<string, object>>();
        private static readonly Dictionary<string, Dictionary<string, object>> WindowHandleMap = new Dictionary<string, Dictionary<string, object>>();
        private static readonly Dictionary<string, string> ElementKeyToId = new Dictionary<string, string>();
        private static readonly Dictionary<string, ElementCacheEntry> ElementCache = new Dictionary<string, ElementCacheEntry>();
        private static readonly Dictionary<long, Dictionary<string, Dictionary<string, object>>> PrevStates = new Dictionary<long, Dictionary<string, Dictionary<string, object>>>();
        private static readonly Dictionary<long, ShotScaleInfo> ShotScaleCache = new Dictionary<long, ShotScaleInfo>();
        private static int _elementSeq = 0;

        private static readonly Dictionary<string, ushort> VkMap = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase)
        {
            { "enter", 0x0D }, { "return", 0x0D },
            { "tab", 0x09 },
            { "escape", 0x1B }, { "esc", 0x1B },
            { "backspace", 0x08 }, { "back", 0x08 },
            { "delete", 0x2E }, { "del", 0x2E }, { "forwarddelete", 0x2E },
            { "space", 0x20 }, { " ", 0x20 },
            { "left", 0x25 }, { "arrowleft", 0x25 },
            { "up", 0x26 }, { "arrowup", 0x26 },
            { "right", 0x27 }, { "arrowright", 0x27 },
            { "down", 0x28 }, { "arrowdown", 0x28 },
            { "home", 0x24 }, { "end", 0x23 },
            { "pageup", 0x21 }, { "pgup", 0x21 }, { "pagedown", 0x22 }, { "pgdn", 0x22 },
            { "insert", 0x2D },
            { "capslock", 0x14 }, { "numlock", 0x90 }, { "scrolllock", 0x91 }, { "printscreen", 0x2C },
            { "shift", 0x10 }, { "ctrl", 0x11 }, { "control", 0x11 }, { "alt", 0x12 }, { "menu", 0x12 },
            { "win", 0x5B }, { "meta", 0x5B }, { "super", 0x5B }, { "cmd", 0x5B },
            { "kp_enter", 0x0D }, { "kp_add", 0x6B }, { "kp_plus", 0x6B },
            { "kp_subtract", 0x6D }, { "kp_minus", 0x6D },
            { "kp_multiply", 0x6A }, { "kp_divide", 0x6F },
            { "kp_decimal", 0x6E }, { "kp_period", 0x6E },
            { "plus", 0xBB },
            { "f1", 0x70 }, { "f2", 0x71 }, { "f3", 0x72 }, { "f4", 0x73 },
            { "f5", 0x74 }, { "f6", 0x75 }, { "f7", 0x76 }, { "f8", 0x77 },
            { "f9", 0x78 }, { "f10", 0x79 }, { "f11", 0x7A }, { "f12", 0x7B },
            { "f13", 0x7C }, { "f14", 0x7D }, { "f15", 0x7E }, { "f16", 0x7F },
            { "f17", 0x80 }, { "f18", 0x81 }, { "f19", 0x82 }, { "f20", 0x83 },
            { "f21", 0x84 }, { "f22", 0x85 }, { "f23", 0x86 }, { "f24", 0x87 }
        };

        private static JavaScriptSerializer CreateSerializer()
        {
            JavaScriptSerializer ser = new JavaScriptSerializer();
            ser.MaxJsonLength = int.MaxValue;
            ser.RecursionLimit = 64;
            return ser;
        }

        private static long GetWindowClassStyle(IntPtr hwnd)
        {
            try
            {
                if (IntPtr.Size == 8) return GetClassLongPtr64(hwnd, GCL_STYLE).ToInt64();
                return (long)GetClassLong32(hwnd, GCL_STYLE);
            }
            catch { return 0; }
        }

        public static void RunLoop()
        {
            try { SetProcessDpiAwareness(2); }
            catch { try { SetProcessDPIAware(); } catch {} }

            Encoding utf8NoBom = new UTF8Encoding(false);
            StreamReader reader = new StreamReader(Console.OpenStandardInput(), utf8NoBom);
            StreamWriter writer = new StreamWriter(Console.OpenStandardOutput(), utf8NoBom);
            writer.AutoFlush = true;

            string rawLine;
            bool firstLine = true;
            while ((rawLine = reader.ReadLine()) != null)
            {
                if (firstLine)
                {
                    firstLine = false;
                    if (rawLine.Length > 0 && rawLine[0] == '\uFEFF')
                    {
                        rawLine = rawLine.Substring(1);
                    }
                }
                string line = rawLine.Trim();
                if (line.Length == 0) continue;

                object reqId = null;
                Dictionary<string, object> resp = new Dictionary<string, object>();
                try
                {
                    Dictionary<string, object> req = Json.DeserializeObject(line) as Dictionary<string, object>;
                    if (req == null) throw new Exception("无效的 JSON 请求");
                    if (req.ContainsKey("id")) reqId = req["id"];
                    string method = StrVal(req, "method", "");
                    Dictionary<string, object> p = req.ContainsKey("params") ? (req["params"] as Dictionary<string, object>) : null;
                    if (p == null) p = new Dictionary<string, object>();

                    object result = Dispatch(method, p);
                    resp["id"] = reqId;
                    resp["result"] = result;
                }
                catch (Exception ex)
                {
                    resp["id"] = reqId;
                    resp["error"] = ex.Message;
                }

                try
                {
                    writer.Write(Json.Serialize(resp) + "\n");
                }
                catch (Exception serEx)
                {
                    Dictionary<string, object> errResp = new Dictionary<string, object>();
                    errResp["id"] = reqId;
                    errResp["error"] = "JSON 序列化失败: " + serEx.Message;
                    writer.Write(Json.Serialize(errResp) + "\n");
                }
            }
        }

        private static object Dispatch(string method, Dictionary<string, object> p)
        {
            if (method == "getCapabilities") return HandleGetCapabilities();
            if (method == "listApps") return HandleListApps();
            if (method == "findApps") return HandleFindApps(p);
            if (method == "getApp") return HandleGetApp(p);
            if (method == "launchApp") return HandleLaunchApp(p);
            if (method == "listWindows") return HandleListWindows(p);
            if (method == "show") return HandleShow(p);
            if (method == "activate") return HandleActivate(p);
            if (method == "getState") return HandleGetState(p, false);
            if (method == "getAccessibilityTree") return HandleGetState(p, true);
            if (method == "listActions") return HandleListActions(p);
            if (method == "getActionSchema") return HandleGetActionSchema(p);
            if (method == "performAction") return HandlePerformAction(p);
            if (method == "invoke") return HandleInvoke(p);
            if (method == "setValue") return HandleSetValue(p);
            if (method == "click") return HandleClick(p);
            if (method == "toggleMouse") return HandleToggleMouse(p);
            if (method == "mouseMove") return HandleMouseMove(p);
            if (method == "scroll") return HandleScroll(p);
            if (method == "drag") return HandleDrag(p);
            if (method == "selectText") return HandleSelectText(p);
            if (method == "typeText") return HandleTypeText(p);
            if (method == "paste") return HandlePaste(p);
            if (method == "pressKey") return HandlePressKey(p);
            if (method == "sendKeyEvent") return HandleSendKeyEvent(p);
            if (method == "screenshot") return HandleScreenshot(p);
            if (method == "_peekTarget") return HandlePeekTarget(p);
            throw new Exception("Unsupported CUA method: " + method);
        }

        private static string StrVal(Dictionary<string, object> d, string key, string fallback)
        {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return fallback;
            return Convert.ToString(d[key]).Trim();
        }

        private static bool BoolVal(Dictionary<string, object> d, string key, bool fallback)
        {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return fallback;
            try { return Convert.ToBoolean(d[key]); } catch { return fallback; }
        }

        private static int IntVal(Dictionary<string, object> d, string key, int fallback)
        {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return fallback;
            try { return Convert.ToInt32(d[key]); } catch { return fallback; }
        }

        private static double DoubleVal(Dictionary<string, object> d, string key, double fallback)
        {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return fallback;
            try { return Convert.ToDouble(d[key]); } catch { return fallback; }
        }

        private static string GetWindowTitle(IntPtr hwnd)
        {
            int len = GetWindowTextLengthW(hwnd);
            if (len <= 0) return "";
            StringBuilder sb = new StringBuilder(len + 1);
            GetWindowTextW(hwnd, sb, len + 1);
            return sb.ToString();
        }

        private static string GetWindowClass(IntPtr hwnd)
        {
            StringBuilder sb = new StringBuilder(256);
            GetClassNameW(hwnd, sb, 256);
            return sb.ToString();
        }

        private static bool IsWindowCloaked(IntPtr hwnd)
        {
            try
            {
                int cloaked = 0;
                int hr = DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, out cloaked, Marshal.SizeOf(typeof(int)));
                return hr == 0 && cloaked != 0;
            }
            catch { return false; }
        }

        private static Dictionary<string, object> GetWindowBounds(IntPtr hwnd, bool useDwm)
        {
            RECT rect = new RECT();
            bool ok = false;
            if (useDwm)
            {
                try
                {
                    if (DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, out rect, Marshal.SizeOf(typeof(RECT))) == 0)
                    {
                        ok = true;
                    }
                }
                catch {}
            }
            if (!ok) GetWindowRect(hwnd, out rect);
            int w = rect.Right - rect.Left;
            int h = rect.Bottom - rect.Top;
            if (w < 0) w = 0;
            if (h < 0) h = 0;
            Dictionary<string, object> b = new Dictionary<string, object>();
            b["x"] = rect.Left;
            b["y"] = rect.Top;
            b["width"] = w;
            b["height"] = h;
            return b;
        }

        private static void GetProcessInfo(int pid, out string procName, out string exePath, out string appKey)
        {
            exePath = "";
            procName = "pid_" + pid;
            IntPtr hProc = OpenProcess((uint)PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (hProc != IntPtr.Zero)
            {
                try
                {
                    int cap = 1024;
                    StringBuilder sb = new StringBuilder(cap);
                    if (QueryFullProcessImageNameW(hProc, 0, sb, ref cap))
                    {
                        exePath = sb.ToString();
                        string fn = Path.GetFileName(exePath);
                        if (!string.IsNullOrEmpty(fn)) procName = fn;
                    }
                }
                finally { CloseHandle(hProc); }
            }
            if (procName.StartsWith("pid_"))
            {
                try
                {
                    Process pr = Process.GetProcessById(pid);
                    if (pr != null && !string.IsNullOrEmpty(pr.ProcessName))
                    {
                        procName = pr.ProcessName + ".exe";
                    }
                }
                catch {}
            }
            appKey = procName.ToLowerInvariant();
        }

        private static List<Dictionary<string, object>> CollectApps()
        {
            IntPtr fgHwnd = GetForegroundWindow();
            int myPid = Process.GetCurrentProcess().Id;
            List<Dictionary<string, object>> rawWins = new List<Dictionary<string, object>>();

            EnumWindowsProc cb = delegate(IntPtr hwnd, IntPtr lParam)
            {
                if (!IsWindowVisible(hwnd)) return true;
                if (IsWindowCloaked(hwnd)) return true;
                string cls = GetWindowClass(hwnd);
                if (cls == "Progman" || cls == "WorkerW" || cls == "Shell_TrayWnd" || cls == "Shell_SecondaryTrayWnd" || cls == "Windows.UI.Core.CoreWindow")
                {
                    return true;
                }
                string title = GetWindowTitle(hwnd).Trim();
                if (title.Length == 0) return true;

                Dictionary<string, object> bounds = GetWindowBounds(hwnd, true);
                if ((int)bounds["width"] < 20 || (int)bounds["height"] < 20) return true;

                int pid = 0;
                GetWindowThreadProcessId(hwnd, out pid);
                if (pid <= 0 || pid == myPid) return true;

                Dictionary<string, object> w = new Dictionary<string, object>();
                w["hwndLong"] = hwnd.ToInt64();
                w["pid"] = pid;
                w["title"] = title;
                w["className"] = cls;
                w["bounds"] = bounds;
                w["minimized"] = IsIconic(hwnd);
                w["maximized"] = IsZoomed(hwnd);
                w["focused"] = (hwnd == fgHwnd);
                rawWins.Add(w);
                return true;
            };
            EnumWindows(cb, IntPtr.Zero);

            Dictionary<int, Dictionary<string, object>> byPid = new Dictionary<int, Dictionary<string, object>>();
            List<Dictionary<string, object>> apps = new List<Dictionary<string, object>>();

            for (int i = 0; i < rawWins.Count; i++)
            {
                Dictionary<string, object> w = rawWins[i];
                int pid = (int)w["pid"];
                long hwndLong = (long)w["hwndLong"];
                string appHandle = "app_" + pid;
                string wid = "win_" + hwndLong;

                Dictionary<string, object> app;
                if (!byPid.ContainsKey(pid))
                {
                    string procName, exePath, appKey;
                    GetProcessInfo(pid, out procName, out exePath, out appKey);
                    string shortName = procName.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)
                        ? procName.Substring(0, procName.Length - 4)
                        : procName;

                    app = new Dictionary<string, object>();
                    app["appHandle"] = appHandle;
                    app["appKey"] = appKey;
                    app["pid"] = pid;
                    app["processName"] = procName;
                    app["name"] = shortName;
                    app["exePath"] = exePath;
                    app["title"] = (string)w["title"];
                    app["focused"] = (bool)w["focused"];
                    app["windowCount"] = 0;
                    app["windows"] = new List<Dictionary<string, object>>();
                    byPid[pid] = app;
                    apps.Add(app);
                }
                else
                {
                    app = byPid[pid];
                }

                Dictionary<string, object> winObj = new Dictionary<string, object>();
                winObj["windowId"] = wid;
                winObj["hwnd"] = hwndLong;
                winObj["title"] = w["title"];
                winObj["className"] = w["className"];
                winObj["bounds"] = w["bounds"];
                winObj["minimized"] = w["minimized"];
                winObj["maximized"] = w["maximized"];
                winObj["focused"] = w["focused"];

                List<Dictionary<string, object>> winList = (List<Dictionary<string, object>>)app["windows"];
                winList.Add(winObj);
                app["windowCount"] = winList.Count;
                if ((bool)w["focused"])
                {
                    app["focused"] = true;
                    app["title"] = w["title"];
                }

                Dictionary<string, object> wm = new Dictionary<string, object>();
                wm["hwndLong"] = hwndLong;
                wm["pid"] = pid;
                wm["appHandle"] = appHandle;
                wm["appKey"] = app["appKey"];
                wm["processName"] = app["processName"];
                wm["displayName"] = app["name"];
                wm["title"] = w["title"];
                WindowHandleMap[wid] = wm;
            }

            for (int i = 0; i < apps.Count; i++)
            {
                AppHandleMap[(string)apps[i]["appHandle"]] = apps[i];
            }
            return apps;
        }

        private static Dictionary<string, object> SlimApp(Dictionary<string, object> a)
        {
            Dictionary<string, object> s = new Dictionary<string, object>();
            s["appHandle"] = a["appHandle"];
            s["appKey"] = a["appKey"];
            s["pid"] = a["pid"];
            s["processName"] = a["processName"];
            s["name"] = a["name"];
            s["title"] = a["title"];
            s["focused"] = a["focused"];
            s["windowCount"] = a["windowCount"];
            return s;
        }

        private static int ScoreAppMatch(Dictionary<string, object> app, string query)
        {
            if (string.IsNullOrEmpty(query)) return 10;
            string q = query.Trim().ToLowerInvariant();
            string ak = Convert.ToString(app["appKey"] ?? "").ToLowerInvariant();
            string nm = Convert.ToString(app["name"] ?? "").ToLowerInvariant();
            string pn = Convert.ToString(app["processName"] ?? "").ToLowerInvariant();
            int score = 0;

            if (ak == q || nm == q || pn == q) score = 1000;
            else if (nm.StartsWith(q) || ak.StartsWith(q) || pn.StartsWith(q)) score = 700;
            else if (nm.Contains(q) || ak.Contains(q) || pn.Contains(q)) score = 450;

            if (score == 0)
            {
                string topTitle = Convert.ToString(app["title"] ?? "").ToLowerInvariant();
                if (topTitle == q) score = 140;
                else if (topTitle.Contains(q)) score = 80;
                else
                {
                    List<Dictionary<string, object>> wins = (List<Dictionary<string, object>>)app["windows"];
                    for (int j = 0; j < wins.Count; j++)
                    {
                        string wt = Convert.ToString(wins[j]["title"] ?? "").ToLowerInvariant();
                        if (wt.Contains(q)) { score = 60; break; }
                    }
                }
            }
            if (score > 0)
            {
                if (Convert.ToBoolean(app["focused"])) score += 20;
                List<Dictionary<string, object>> wins = (List<Dictionary<string, object>>)app["windows"];
                bool anyVisibleNormal = false;
                for (int j = 0; j < wins.Count; j++)
                {
                    if (!Convert.ToBoolean(wins[j]["minimized"])) { anyVisibleNormal = true; break; }
                }
                if (anyVisibleNormal) score += 10;
            }
            return score;
        }

        private static Dictionary<string, object> ResolveApp(Dictionary<string, object> p)
        {
            List<Dictionary<string, object>> apps = CollectApps();
            string ah = StrVal(p, "appHandle", "");
            int pid = IntVal(p, "pid", -1);
            string procQ = StrVal(p, "processName", "").ToLowerInvariant();
            string nameQ = StrVal(p, "name", "");
            if (nameQ.Length == 0) nameQ = StrVal(p, "query", "");
            if (nameQ.Length == 0) nameQ = StrVal(p, "selector", "");
            if (nameQ.Length == 0) nameQ = StrVal(p, "title", "");
            nameQ = nameQ.ToLowerInvariant();
            if (ah.Length == 0 && nameQ.StartsWith("app_")) ah = nameQ;

            if (ah.Length > 0)
            {
                for (int i = 0; i < apps.Count; i++)
                {
                    if ((string)apps[i]["appHandle"] == ah) return apps[i];
                }
                if (AppHandleMap.ContainsKey(ah))
                {
                    int cPid = Convert.ToInt32(AppHandleMap[ah]["pid"]);
                    for (int i = 0; i < apps.Count; i++)
                    {
                        if (Convert.ToInt32(apps[i]["pid"]) == cPid) return apps[i];
                    }
                }
            }
            if (pid > 0)
            {
                for (int i = 0; i < apps.Count; i++)
                {
                    if (Convert.ToInt32(apps[i]["pid"]) == pid) return apps[i];
                }
            }
            if (procQ.Length > 0)
            {
                Dictionary<string, object> bestProc = null;
                int bestProcScore = 0;
                for (int i = 0; i < apps.Count; i++)
                {
                    string ak = (string)apps[i]["appKey"];
                    int sc = ak == procQ ? 1000 : (ak.Contains(procQ) ? 500 : 0);
                    if (sc > bestProcScore) { bestProcScore = sc; bestProc = apps[i]; }
                }
                if (bestProc != null) return bestProc;
            }
            if (nameQ.Length > 0)
            {
                Dictionary<string, object> bestApp = null;
                int bestScore = 0;
                for (int i = 0; i < apps.Count; i++)
                {
                    int sc = ScoreAppMatch(apps[i], nameQ);
                    if (sc > bestScore)
                    {
                        bestScore = sc;
                        bestApp = apps[i];
                    }
                }
                if (bestApp != null) return bestApp;
            }
            return null;
        }

        private static bool ResolveHwnd(Dictionary<string, object> p, out IntPtr hwnd, out string wid)
        {
            hwnd = IntPtr.Zero;
            wid = "";
            string reqWid = StrVal(p, "windowId", "");
            if (reqWid.Length > 0)
            {
                string numPart = reqWid.StartsWith("win_") ? reqWid.Substring(4) : reqWid;
                long val;
                if (long.TryParse(numPart, out val))
                {
                    IntPtr candidate = new IntPtr(val);
                    if (IsWindow(candidate))
                    {
                        hwnd = candidate;
                        wid = "win_" + val;
                        return true;
                    }
                }
                if (WindowHandleMap.ContainsKey(reqWid))
                {
                    IntPtr candidate = new IntPtr(Convert.ToInt64(WindowHandleMap[reqWid]["hwndLong"]));
                    if (IsWindow(candidate))
                    {
                        hwnd = candidate;
                        wid = reqWid;
                        return true;
                    }
                }
            }
            Dictionary<string, object> app = ResolveApp(p);
            if (app != null)
            {
                List<Dictionary<string, object>> wins = (List<Dictionary<string, object>>)app["windows"];
                for (int i = 0; i < wins.Count; i++)
                {
                    if ((bool)wins[i]["focused"])
                    {
                        hwnd = new IntPtr(Convert.ToInt64(wins[i]["hwnd"]));
                        wid = (string)wins[i]["windowId"];
                        return true;
                    }
                }
                for (int i = 0; i < wins.Count; i++)
                {
                    if (!(bool)wins[i]["minimized"])
                    {
                        hwnd = new IntPtr(Convert.ToInt64(wins[i]["hwnd"]));
                        wid = (string)wins[i]["windowId"];
                        return true;
                    }
                }
                if (wins.Count > 0)
                {
                    hwnd = new IntPtr(Convert.ToInt64(wins[0]["hwnd"]));
                    wid = (string)wins[0]["windowId"];
                    return true;
                }
            }
            return false;
        }

        private static Dictionary<string, object> HandleGetCapabilities()
        {
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["platform"] = "win32";
            res["backend"] = "windows-dotnet-uia-v2";
            res["uiaAvailable"] = true;
            res["zeroDependency"] = true;
            res["backgroundScreenshot"] = true;
            res["backgroundUia"] = true;
            res["keyboard"] = new string[] { "window", "system" };
            res["pointer"] = new string[] { "window", "system" };
            res["methods"] = new string[] {
                "getCapabilities", "listApps", "findApps", "getApp", "launchApp",
                "activate", "show", "listWindows", "getState", "getAccessibilityTree", "listActions",
                "getActionSchema", "performAction", "invoke", "toggleMouse",
                "mouseMove", "click", "setValue", "selectText", "typeText",
                "paste", "pressKey", "sendKeyEvent", "scroll", "drag", "screenshot"
            };
            return res;
        }

        private static Dictionary<string, object> HandleListApps()
        {
            List<Dictionary<string, object>> apps = CollectApps();
            List<Dictionary<string, object>> slim = new List<Dictionary<string, object>>();
            for (int i = 0; i < apps.Count; i++) slim.Add(SlimApp(apps[i]));
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["apps"] = slim;
            res["count"] = slim.Count;
            return res;
        }

        private static Dictionary<string, object> HandleFindApps(Dictionary<string, object> p)
        {
            string q = StrVal(p, "query", "");
            if (q.Length == 0) q = StrVal(p, "name", "");
            if (q.Length == 0) q = StrVal(p, "processName", "");
            q = q.ToLowerInvariant();

            List<Dictionary<string, object>> apps = CollectApps();
            List<KeyValuePair<int, Dictionary<string, object>>> scored = new List<KeyValuePair<int, Dictionary<string, object>>>();
            for (int i = 0; i < apps.Count; i++)
            {
                Dictionary<string, object> a = apps[i];
                int sc = ScoreAppMatch(a, q);
                if (sc > 0) scored.Add(new KeyValuePair<int, Dictionary<string, object>>(sc, SlimApp(a)));
            }
            scored.Sort(delegate(KeyValuePair<int, Dictionary<string, object>> x, KeyValuePair<int, Dictionary<string, object>> y)
            {
                return y.Key.CompareTo(x.Key);
            });
            List<Dictionary<string, object>> matched = new List<Dictionary<string, object>>();
            for (int i = 0; i < scored.Count; i++) matched.Add(scored[i].Value);

            Dictionary<string, object> res = new Dictionary<string, object>();
            res["apps"] = matched;
            res["count"] = matched.Count;
            return res;
        }

        private static Dictionary<string, object> HandleGetApp(Dictionary<string, object> p)
        {
            Dictionary<string, object> app = ResolveApp(p);
            if (app == null) throw new Exception("未找到匹配的运行中应用");
            return app;
        }

        private static Dictionary<string, object> HandleLaunchApp(Dictionary<string, object> p)
        {
            string target = StrVal(p, "path", "");
            if (target.Length == 0) target = StrVal(p, "command", "");
            if (target.Length == 0) target = StrVal(p, "name", "");
            if (target.Length == 0) throw new Exception("launchApp 需要提供 name / path / command 参数");

            Dictionary<string, string> aliases = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
            {
                { "notepad", "notepad.exe" }, { "记事本", "notepad.exe" },
                { "calc", "calc.exe" }, { "计算器", "calc.exe" },
                { "mspaint", "mspaint.exe" }, { "画图", "mspaint.exe" },
                { "explorer", "explorer.exe" }, { "资源管理器", "explorer.exe" },
                { "edge", "msedge.exe" }, { "msedge", "msedge.exe" },
                { "chrome", "chrome.exe" },
                { "wps", "wps.exe" }, { "wpp", "wpp.exe" }, { "et", "et.exe" },
                { "excel", "EXCEL.EXE" },
                { "word", "WINWORD.EXE" },
                { "powerpnt", "POWERPNT.EXE" }
            };
            string cmd = aliases.ContainsKey(target) ? aliases[target] : target;

            StringBuilder argBuf = new StringBuilder();
            string firstFileArg = "";
            if (File.Exists(cmd))
            {
                firstFileArg = cmd;
            }
            else if (p.ContainsKey("args") && p["args"] != null)
            {
                object rawArgs = p["args"];
                if (rawArgs is object[])
                {
                    object[] arr = (object[])rawArgs;
                    for (int i = 0; i < arr.Length; i++)
                    {
                        if (i > 0) argBuf.Append(" ");
                        string s = Convert.ToString(arr[i]);
                        if (firstFileArg.Length == 0 && File.Exists(s)) firstFileArg = s;
                        if (s.Contains(" ") && !s.StartsWith("\"")) argBuf.Append("\"" + s + "\"");
                        else argBuf.Append(s);
                    }
                }
                else
                {
                    string s = Convert.ToString(rawArgs);
                    if (File.Exists(s)) firstFileArg = s;
                    if (firstFileArg.Length > 0 && s.Contains(" ") && !s.StartsWith("\"")) argBuf.Append("\"" + s + "\"");
                    else argBuf.Append(s);
                }
            }
            if (firstFileArg.Length > 0 && !File.Exists(cmd))
            {
                // Opening a specific document: if target was generic app alias like "wps" and user gave a document path,
                // ShellExecute on the document path directly ensures OS/WPS opens a clean document window cleanly.
                string ext = Path.GetExtension(firstFileArg).ToLowerInvariant();
                if (ext == ".pptx" || ext == ".ppt" || ext == ".xlsx" || ext == ".xls" || ext == ".docx" || ext == ".doc" || ext == ".pdf" || ext == ".txt")
                {
                    cmd = firstFileArg;
                    argBuf.Clear();
                }
            }

            List<Dictionary<string, object>> before = CollectApps();
            HashSet<int> beforePids = new HashSet<int>();
            HashSet<long> beforeHwnds = new HashSet<long>();
            for (int i = 0; i < before.Count; i++)
            {
                beforePids.Add(Convert.ToInt32(before[i]["pid"]));
                List<Dictionary<string, object>> bWins = (List<Dictionary<string, object>>)before[i]["windows"];
                for (int j = 0; j < bWins.Count; j++) beforeHwnds.Add(Convert.ToInt64(bWins[j]["hwnd"]));
            }

            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = cmd;
            psi.Arguments = argBuf.ToString();
            psi.UseShellExecute = true;
            Process proc = Process.Start(psi);

            int waitMs = IntVal(p, "waitSec", firstFileArg.Length > 0 ? 7 : 4) * 1000;
            if (waitMs < 1500) waitMs = 1500;
            if (waitMs > 12000) waitMs = 12000;
            Stopwatch sw = Stopwatch.StartNew();
            string stem = Path.GetFileNameWithoutExtension(cmd).ToLowerInvariant();
            string fileStem = firstFileArg.Length > 0 ? Path.GetFileNameWithoutExtension(firstFileArg).ToLowerInvariant() : "";
            Dictionary<string, object> launched = null;
            string launchedWindowId = "";

            while (sw.ElapsedMilliseconds < waitMs)
            {
                Thread.Sleep(280);
                List<Dictionary<string, object>> cur = CollectApps();

                // 1) If opening a file, match by document title in ANY newly created window or visible tab first!
                if (fileStem.Length > 0)
                {
                    for (int i = 0; i < cur.Count; i++)
                    {
                        List<Dictionary<string, object>> cWins = (List<Dictionary<string, object>>)cur[i]["windows"];
                        for (int j = 0; j < cWins.Count; j++)
                        {
                            long ch = Convert.ToInt64(cWins[j]["hwnd"]);
                            string ct = Convert.ToString(cWins[j]["title"] ?? "").ToLowerInvariant();
                            if ((!beforeHwnds.Contains(ch) && ct.Contains(fileStem)) || (ct.Contains(fileStem) && !Convert.ToBoolean(cWins[j]["minimized"])))
                            {
                                launched = cur[i];
                                launchedWindowId = Convert.ToString(cWins[j]["windowId"] ?? "");
                                break;
                            }
                        }
                        if (launched != null) break;
                    }
                    if (launched != null) break;
                }

                if (proc != null)
                {
                    for (int i = 0; i < cur.Count; i++)
                    {
                        if (Convert.ToInt32(cur[i]["pid"]) == proc.Id)
                        {
                            launched = cur[i];
                            break;
                        }
                    }
                }
                if (launched != null) break;
                for (int i = 0; i < cur.Count; i++)
                {
                    List<Dictionary<string, object>> cWins = (List<Dictionary<string, object>>)cur[i]["windows"];
                    for (int j = 0; j < cWins.Count; j++)
                    {
                        if (!beforeHwnds.Contains(Convert.ToInt64(cWins[j]["hwnd"])))
                        {
                            int cPid = Convert.ToInt32(cur[i]["pid"]);
                            string ak = (string)cur[i]["appKey"];
                            string nm = ((string)cur[i]["name"]).ToLowerInvariant();
                            if (!beforePids.Contains(cPid) && (ak.Contains(stem) || nm == stem || fileStem.Length > 0))
                            {
                                launched = cur[i];
                                launchedWindowId = Convert.ToString(cWins[j]["windowId"] ?? "");
                                break;
                            }
                        }
                    }
                    if (launched != null) break;
                }
                if (launched != null) break;
            }

            if (launched == null)
            {
                Dictionary<string, object> noteRes = new Dictionary<string, object>();
                noteRes["launched"] = true;
                noteRes["pid"] = proc != null ? proc.Id : 0;
                noteRes["command"] = cmd;
                noteRes["appHandle"] = null;
                noteRes["note"] = "进程已启动，暂未检测到可见顶层窗口（可能仍在加载中，可稍后调用 findApps 查看）";
                return noteRes;
            }

            Dictionary<string, object> outRes = new Dictionary<string, object>(launched);
            outRes["launched"] = true;
            outRes["command"] = cmd;
            if (launchedWindowId.Length > 0) outRes["windowId"] = launchedWindowId;
            return outRes;
        }

        private static Dictionary<string, object> HandleListWindows(Dictionary<string, object> p)
        {
            Dictionary<string, object> app = ResolveApp(p);
            if (app == null) throw new Exception("listWindows 未找到目标应用");
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["appHandle"] = app["appHandle"];
            res["appKey"] = app["appKey"];
            res["windows"] = app["windows"];
            return res;
        }

        private static Dictionary<string, object> HandleShow(Dictionary<string, object> p)
        {
            IntPtr hwnd;
            string wid;
            if (!ResolveHwnd(p, out hwnd, out wid)) throw new Exception("show 未找到目标窗口");
            if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
            else ShowWindow(hwnd, SW_SHOWNOACTIVATE);

            Dictionary<string, object> res = new Dictionary<string, object>();
            res["ok"] = true;
            res["windowId"] = wid;
            res["bounds"] = GetWindowBounds(hwnd, true);
            return res;
        }

        private static Dictionary<string, object> HandleActivate(Dictionary<string, object> p)
        {
            IntPtr hwnd;
            string wid;
            if (!ResolveHwnd(p, out hwnd, out wid)) throw new Exception("activate 未找到目标窗口");
            if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);

            IntPtr fg = GetForegroundWindow();
            if (fg != hwnd)
            {
                int unusedPid;
                uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out unusedPid) : 0;
                uint curTid = GetCurrentThreadId();
                if (fgTid != 0 && fgTid != curTid)
                {
                    AttachThreadInput(curTid, fgTid, true);
                    try
                    {
                        BringWindowToTop(hwnd);
                        SetForegroundWindow(hwnd);
                    }
                    finally { AttachThreadInput(curTid, fgTid, false); }
                }
                else
                {
                    BringWindowToTop(hwnd);
                    SetForegroundWindow(hwnd);
                }
            }
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["ok"] = true;
            res["windowId"] = wid;
            res["focused"] = (GetForegroundWindow() == hwnd);
            return res;
        }

        private static string NextElementId(long hwndLong, string structKey)
        {
            string k = hwndLong.ToString() + "::" + structKey;
            if (ElementKeyToId.ContainsKey(k)) return ElementKeyToId[k];
            _elementSeq++;
            string eid = "el_" + _elementSeq;
            ElementKeyToId[k] = eid;
            return eid;
        }

        private static Dictionary<string, object> RectToDict(System.Windows.Rect rect)
        {
            if (rect.IsEmpty || double.IsInfinity(rect.Left) || double.IsInfinity(rect.Top)
                || double.IsInfinity(rect.Width) || double.IsInfinity(rect.Height)
                || double.IsNaN(rect.Left) || rect.Width <= 0 || rect.Height <= 0)
            {
                return null;
            }
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["x"] = (int)Math.Round(rect.Left);
            d["y"] = (int)Math.Round(rect.Top);
            d["width"] = (int)Math.Round(rect.Width);
            d["height"] = (int)Math.Round(rect.Height);
            return d;
        }

        private static string JoinInts(int[] arr)
        {
            if (arr == null || arr.Length == 0) return "";
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < arr.Length; i++)
            {
                if (i > 0) sb.Append('.');
                sb.Append(arr[i]);
            }
            return sb.ToString();
        }

        private static Dictionary<string, object> ExtractUiaNode(AutomationElement ctrl, int depth, string idxPath,
            out int[] runtimeId, out string structKey, out List<string> actions, out Dictionary<string, object> bounds,
            out string autoId, out string helpText)
        {
            string role = "Control";
            string name = "";
            autoId = "";
            helpText = "";
            bool enabled = true;
            bool focused = false;
            bounds = null;
            runtimeId = new int[0];

            try
            {
                string pn = ctrl.Current.ControlType != null ? ctrl.Current.ControlType.ProgrammaticName : "Control";
                role = pn.StartsWith("ControlType.") ? pn.Substring("ControlType.".Length) : pn;
            }
            catch {}
            try { name = (ctrl.Current.Name ?? "").Trim(); } catch {}
            try { autoId = (ctrl.Current.AutomationId ?? "").Trim(); } catch {}
            try { helpText = (ctrl.Current.HelpText ?? "").Trim(); } catch {}
            try { enabled = ctrl.Current.IsEnabled; } catch {}
            try { focused = ctrl.Current.HasKeyboardFocus; } catch {}
            try { bounds = RectToDict(ctrl.Current.BoundingRectangle); } catch {}
            try
            {
                int[] rid = ctrl.GetRuntimeId();
                if (rid != null) runtimeId = rid;
            }
            catch {}

            actions = new List<string>();
            string val = null;
            object checkedObj = null;
            object selectedObj = null;
            object expandedObj = null;

            object patObj;
            try
            {
                if (ctrl.TryGetCurrentPattern(ValuePattern.Pattern, out patObj))
                {
                    ValuePattern vp = (ValuePattern)patObj;
                    val = vp.Current.Value ?? "";
                    if (!vp.Current.IsReadOnly) actions.Add("setValue");
                }
            }
            catch {}

            try
            {
                if (ctrl.TryGetCurrentPattern(InvokePattern.Pattern, out patObj)) actions.Add("invoke");
            }
            catch {}

            try
            {
                if (ctrl.TryGetCurrentPattern(TogglePattern.Pattern, out patObj))
                {
                    TogglePattern tp = (TogglePattern)patObj;
                    actions.Add("toggle");
                    checkedObj = (tp.Current.ToggleState == ToggleState.On);
                }
            }
            catch {}

            try
            {
                if (ctrl.TryGetCurrentPattern(SelectionItemPattern.Pattern, out patObj))
                {
                    SelectionItemPattern sp = (SelectionItemPattern)patObj;
                    actions.Add("select");
                    selectedObj = sp.Current.IsSelected;
                }
            }
            catch {}

            try
            {
                if (ctrl.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out patObj))
                {
                    ExpandCollapsePattern ep = (ExpandCollapsePattern)patObj;
                    actions.Add("expandCollapse");
                    expandedObj = (ep.Current.ExpandCollapseState == ExpandCollapseState.Expanded);
                }
            }
            catch {}

            string shortName = name.Length > 160 ? name.Substring(0, 160) : name;
            string ridStr = runtimeId.Length > 0 ? JoinInts(runtimeId) : idxPath;
            string nameKey = shortName.Length > 60 ? shortName.Substring(0, 60) : shortName;
            structKey = role + "|" + nameKey + "|" + ridStr;

            Dictionary<string, object> node = new Dictionary<string, object>();
            node["role"] = role;
            node["name"] = shortName;
            node["enabled"] = enabled;
            node["depth"] = depth;
            if (val != null) node["value"] = val.Length > 240 ? val.Substring(0, 240) : val;
            if (focused) node["focused"] = true;
            if (checkedObj != null) node["checked"] = checkedObj;
            if (selectedObj != null) node["selected"] = selectedObj;
            if (expandedObj != null) node["expanded"] = expandedObj;
            if (actions.Count > 0) node["actions"] = new List<string>(actions);
            if (bounds != null) node["bounds"] = bounds;
            return node;
        }

        private sealed class WalkItem
        {
            public AutomationElement Ctrl;
            public int Depth;
            public int TreeIndent;
            public string IdxPath;
        }

        private static string FormatCompactTreeLine(string eid, Dictionary<string, object> node, string autoId, string helpText, int indentLevel, int winX, int winY, bool includeBounds)
        {
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < indentLevel; i++) sb.Append("  ");
            sb.Append("- [").Append(eid).Append("] ").Append((string)node["role"]);
            if (node.ContainsKey("enabled") && !(bool)node["enabled"]) sb.Append(" disabled");
            if (node.ContainsKey("focused") && (bool)node["focused"]) sb.Append(" focused");
            if (node.ContainsKey("selected")) sb.Append(" selected=").Append((bool)node["selected"] ? "true" : "false");
            if (node.ContainsKey("checked")) sb.Append(" checked=").Append((bool)node["checked"] ? "true" : "false");
            if (node.ContainsKey("expanded")) sb.Append(" expanded=").Append((bool)node["expanded"] ? "true" : "false");

            string nm = StrVal(node, "name", "");
            if (nm.Length > 0) sb.Append(" \"").Append(nm.Replace("\"", "\\\"").Replace("\r", " ").Replace("\n", " ")).Append("\"");
            if (node.ContainsKey("value"))
            {
                string val = Convert.ToString(node["value"] ?? "");
                sb.Append(" = \"").Append(val.Replace("\"", "\\\"").Replace("\r", " ").Replace("\n", " ")).Append("\"");
            }
            if (autoId.Length > 0) sb.Append(" id=").Append(autoId);
            if (helpText.Length > 0 && helpText != nm) sb.Append(" help=\"").Append(helpText.Replace("\"", "\\\"")).Append("\"");
            if (node.ContainsKey("actions"))
            {
                List<string> acts = node["actions"] as List<string>;
                if (acts != null && acts.Count > 0) sb.Append(" [").Append(string.Join(",", acts.ToArray())).Append("]");
            }
            if (includeBounds && node.ContainsKey("bounds"))
            {
                Dictionary<string, object> b = node["bounds"] as Dictionary<string, object>;
                if (b != null)
                {
                    int rx = (int)b["x"] - winX;
                    int ry = (int)b["y"] - winY;
                    sb.Append(" @[").Append(rx).Append(",").Append(ry).Append(",").Append((int)b["width"]).Append(",").Append((int)b["height"]).Append("]");
                }
            }
            return sb.ToString();
        }

        private static Dictionary<string, object> HandleGetState(Dictionary<string, object> p, bool compactTreeMode)
        {
            IntPtr hwnd;
            string wid;
            if (!ResolveHwnd(p, out hwnd, out wid)) throw new Exception("未找到目标窗口，请先确认 appHandle / windowId");

            int defMaxEl = compactTreeMode ? 500 : 120;
            int defDepth = compactTreeMode ? 12 : 8;
            int maxElements = IntVal(p, "maxElements", defMaxEl);
            if (maxElements < 10) maxElements = 10;
            if (maxElements > 2500) maxElements = 2500;
            int maxDepth = IntVal(p, "maxDepth", defDepth);
            if (maxDepth < 1) maxDepth = 1;
            if (maxDepth > 30) maxDepth = 30;
            bool includeMenus = BoolVal(p, "includeMenus", false);
            bool includeBounds = BoolVal(p, "details", true);
            string detailsMode = StrVal(p, "details", "compact");
            bool showDiff = BoolVal(p, "showDiff", false);

            string appHandle = StrVal(p, "appHandle", "");
            if (appHandle.Length == 0 && WindowHandleMap.ContainsKey(wid))
            {
                appHandle = StrVal(WindowHandleMap[wid], "appHandle", "");
            }

            Dictionary<string, object> wb = GetWindowBounds(hwnd, true);
            int winX = (int)wb["x"];
            int winY = (int)wb["y"];

            AutomationElement root = AutomationElement.FromHandle(hwnd);
            if (root == null) throw new Exception("无法为窗口 " + wid + " 获取 UIA Root Control");

            long hwndLong = hwnd.ToInt64();
            List<Dictionary<string, object>> elements = new List<Dictionary<string, object>>();
            List<string> treeLines = new List<string>();
            Dictionary<string, Dictionary<string, object>> curStateMap = new Dictionary<string, Dictionary<string, object>>();

            // DFS keeps tree hierarchy readable while honoring maxElements / maxDepth
            Stack<WalkItem> stack = new Stack<WalkItem>();
            stack.Push(new WalkItem { Ctrl = root, Depth = 0, TreeIndent = 0, IdxPath = "0" });

            TreeWalker walker = TreeWalker.ControlViewWalker;
            while (stack.Count > 0 && elements.Count < maxElements)
            {
                WalkItem cur = stack.Pop();
                int[] runtimeId;
                string structKey;
                List<string> actions;
                Dictionary<string, object> bounds;
                string autoId, helpText;
                Dictionary<string, object> node = ExtractUiaNode(
                    cur.Ctrl, cur.Depth, cur.IdxPath,
                    out runtimeId, out structKey, out actions, out bounds, out autoId, out helpText
                );

                string role = (string)node["role"];
                if (!includeMenus && cur.Depth > 0 && (role == "Menu" || role == "MenuBar" || role == "Popup"))
                {
                    continue;
                }

                string nameStr = (string)node["name"];
                bool hasValue = node.ContainsKey("value");
                bool isFocused = node.ContainsKey("focused") && (bool)node["focused"];
                bool hasInteractiveState = node.ContainsKey("checked") || node.ContainsKey("selected") || node.ContainsKey("expanded") || !(bool)node["enabled"];
                bool isContainerNoise = (role == "Group" || role == "Pane" || role == "Custom" || role == "Other");
                bool meaningful = (cur.Depth == 0
                    || !isContainerNoise
                    || nameStr.Length > 0
                    || autoId.Length > 0
                    || hasValue
                    || actions.Count > 0
                    || isFocused
                    || hasInteractiveState
                    || detailsMode == "full");

                int childIndent = cur.TreeIndent;
                if (meaningful)
                {
                    string eid = NextElementId(hwndLong, structKey);
                    ElementCacheEntry ce = new ElementCacheEntry();
                    ce.ElementId = eid;
                    ce.Hwnd = hwnd;
                    ce.WindowId = wid;
                    ce.AppHandle = appHandle;
                    ce.RuntimeId = runtimeId;
                    ce.Bounds = bounds;
                    ce.Role = role;
                    ce.Name = nameStr;
                    ce.Actions = actions;
                    ce.Control = cur.Ctrl;
                    ElementCache[eid] = ce;

                    node["elementId"] = eid;
                    if (!compactTreeMode) elements.Add(node);
                    else elements.Add(node); // keep count / state map accurate
                    treeLines.Add(FormatCompactTreeLine(eid, node, autoId, helpText, cur.TreeIndent, winX, winY, includeBounds));
                    curStateMap[eid] = node;
                    childIndent = cur.TreeIndent + 1;
                }

                if (cur.Depth < maxDepth)
                {
                    try
                    {
                        List<AutomationElement> children = new List<AutomationElement>();
                        AutomationElement ch = walker.GetFirstChild(cur.Ctrl);
                        int idx = 0;
                        while (ch != null && idx < 160)
                        {
                            children.Add(ch);
                            idx++;
                            ch = walker.GetNextSibling(ch);
                        }
                        for (int c = children.Count - 1; c >= 0; c--)
                        {
                            stack.Push(new WalkItem
                            {
                                Ctrl = children[c],
                                Depth = cur.Depth + 1,
                                TreeIndent = childIndent,
                                IdxPath = cur.IdxPath + "." + c
                            });
                        }
                    }
                    catch {}
                }
            }

            Dictionary<string, object> res = new Dictionary<string, object>();
            res["windowId"] = wid;
            res["appHandle"] = appHandle;
            res["title"] = GetWindowTitle(hwnd);
            res["bounds"] = wb;
            res["windowWidth"] = wb["width"];
            res["windowHeight"] = wb["height"];
            res["focused"] = (GetForegroundWindow() == hwnd);
            res["elementCount"] = treeLines.Count;
            res["tree"] = string.Join("\n", treeLines.ToArray());
            if (!compactTreeMode)
            {
                res["elements"] = elements;
            }

            if (showDiff && PrevStates.ContainsKey(hwndLong))
            {
                Dictionary<string, Dictionary<string, object>> prev = PrevStates[hwndLong];
                List<Dictionary<string, object>> added = new List<Dictionary<string, object>>();
                List<Dictionary<string, object>> removed = new List<Dictionary<string, object>>();
                List<Dictionary<string, object>> changed = new List<Dictionary<string, object>>();

                foreach (KeyValuePair<string, Dictionary<string, object>> kv in curStateMap)
                {
                    if (!prev.ContainsKey(kv.Key))
                    {
                        if (added.Count < 40) added.Add(kv.Value);
                    }
                    else
                    {
                        Dictionary<string, object> pNode = prev[kv.Key];
                        Dictionary<string, object> cNode = kv.Value;
                        if (StrVal(pNode, "value", "") != StrVal(cNode, "value", "")
                            || StrVal(pNode, "name", "") != StrVal(cNode, "name", "")
                            || BoolVal(pNode, "checked", false) != BoolVal(cNode, "checked", false)
                            || BoolVal(pNode, "selected", false) != BoolVal(cNode, "selected", false)
                            || BoolVal(pNode, "enabled", true) != BoolVal(cNode, "enabled", true)
                            || BoolVal(pNode, "focused", false) != BoolVal(cNode, "focused", false))
                        {
                            if (changed.Count < 40)
                            {
                                Dictionary<string, object> diffItem = new Dictionary<string, object>();
                                diffItem["elementId"] = kv.Key;
                                diffItem["before"] = pNode;
                                diffItem["after"] = cNode;
                                changed.Add(diffItem);
                            }
                        }
                    }
                }
                foreach (KeyValuePair<string, Dictionary<string, object>> kv in prev)
                {
                    if (!curStateMap.ContainsKey(kv.Key) && removed.Count < 40)
                    {
                        Dictionary<string, object> rem = new Dictionary<string, object>();
                        rem["elementId"] = kv.Key;
                        rem["role"] = StrVal(kv.Value, "role", "");
                        rem["name"] = StrVal(kv.Value, "name", "");
                        removed.Add(rem);
                    }
                }
                Dictionary<string, object> diffObj = new Dictionary<string, object>();
                diffObj["added"] = added;
                diffObj["removed"] = removed;
                diffObj["changed"] = changed;
                res["diff"] = diffObj;
            }
            PrevStates[hwndLong] = curStateMap;
            return res;
        }

        private static ElementCacheEntry GetElementEntry(string eid)
        {
            if (string.IsNullOrEmpty(eid) || !ElementCache.ContainsKey(eid))
            {
                throw new Exception("未找到控件 elementId=" + eid + "，请先调用 getAccessibilityTree / getState 刷新界面元素树");
            }
            ElementCacheEntry ce = ElementCache[eid];
            if (!IsWindow(ce.Hwnd))
            {
                throw new Exception("控件所属窗口已关闭 (elementId=" + eid + ")");
            }
            return ce;
        }

        private static AutomationElement RebindUiaControl(ElementCacheEntry ce)
        {
            if (ce.Control != null)
            {
                try
                {
                    int unused = ce.Control.Current.ProcessId;
                    return ce.Control;
                }
                catch {}
            }
            if (ce.RuntimeId != null && ce.RuntimeId.Length > 0)
            {
                try
                {
                    AutomationElement root = AutomationElement.FromHandle(ce.Hwnd);
                    if (root != null)
                    {
                        Queue<AutomationElement> q = new Queue<AutomationElement>();
                        q.Enqueue(root);
                        int visited = 0;
                        TreeWalker walker = TreeWalker.ControlViewWalker;
                        while (q.Count > 0 && visited < 400)
                        {
                            AutomationElement cur = q.Dequeue();
                            visited++;
                            try
                            {
                                int[] rid = cur.GetRuntimeId();
                                if (rid != null && JoinInts(rid) == JoinInts(ce.RuntimeId))
                                {
                                    ce.Control = cur;
                                    return cur;
                                }
                                AutomationElement ch = walker.GetFirstChild(cur);
                                while (ch != null)
                                {
                                    q.Enqueue(ch);
                                    ch = walker.GetNextSibling(ch);
                                }
                            }
                            catch {}
                        }
                    }
                }
                catch {}
            }
            return null;
        }

        private static Dictionary<string, object> HandleListActions(Dictionary<string, object> p)
        {
            string eid = StrVal(p, "elementId", "");
            if (eid.Length > 0)
            {
                ElementCacheEntry ce = GetElementEntry(eid);
                Dictionary<string, object> res = new Dictionary<string, object>();
                res["elementId"] = ce.ElementId;
                res["role"] = ce.Role;
                res["name"] = ce.Name;
                res["actions"] = ce.Actions;
                return res;
            }
            Dictionary<string, object> def = new Dictionary<string, object>();
            def["actions"] = new string[] { "invoke", "setValue", "toggle", "select", "expand", "collapse" };
            return def;
        }

        private static Dictionary<string, object> HandleGetActionSchema(Dictionary<string, object> p)
        {
            string action = StrVal(p, "action", "");
            Dictionary<string, string> descMap = new Dictionary<string, string>();
            descMap["invoke"] = "触发按钮/菜单项/链接等控件的默认点击动作";
            descMap["setValue"] = "直接设置输入框或可编辑控件的文本值";
            descMap["toggle"] = "切换复选框/开关状态";
            descMap["select"] = "选中列表项/单选框/标签页";
            descMap["expand"] = "展开下拉菜单或树节点";
            descMap["collapse"] = "折叠下拉菜单或树节点";

            Dictionary<string, object> schema = new Dictionary<string, object>();
            schema["params"] = action == "setValue" ? new string[] { "elementId", "value" } : new string[] { "elementId" };
            schema["description"] = descMap.ContainsKey(action) ? descMap[action] : "执行指定控件动作";

            Dictionary<string, object> res = new Dictionary<string, object>();
            res["action"] = action;
            res["schema"] = schema;
            return res;
        }

        private static Dictionary<string, object> HandlePerformAction(Dictionary<string, object> p)
        {
            string eid = StrVal(p, "elementId", "");
            string action = StrVal(p, "action", "invoke");
            ElementCacheEntry ce = GetElementEntry(eid);
            AutomationElement ctrl = RebindUiaControl(ce);
            if (ctrl == null) throw new Exception("无法重新绑定 UIA 控件 " + eid);

            object patObj;
            if (action == "invoke")
            {
                if (ctrl.TryGetCurrentPattern(InvokePattern.Pattern, out patObj))
                {
                    ((InvokePattern)patObj).Invoke();
                    return OkAction(eid, "invoke");
                }
                if (ctrl.TryGetCurrentPattern(SelectionItemPattern.Pattern, out patObj))
                {
                    ((SelectionItemPattern)patObj).Select();
                    return OkAction(eid, "select");
                }
                if (ctrl.TryGetCurrentPattern(TogglePattern.Pattern, out patObj))
                {
                    ((TogglePattern)patObj).Toggle();
                    return OkAction(eid, "toggle");
                }
                throw new Exception("控件 " + eid + " 不支持 invoke/select/toggle 动作");
            }
            if (action == "toggle")
            {
                if (!ctrl.TryGetCurrentPattern(TogglePattern.Pattern, out patObj)) throw new Exception("控件 " + eid + " 不支持 toggle");
                ((TogglePattern)patObj).Toggle();
                return OkAction(eid, "toggle");
            }
            if (action == "select")
            {
                if (!ctrl.TryGetCurrentPattern(SelectionItemPattern.Pattern, out patObj)) throw new Exception("控件 " + eid + " 不支持 select");
                ((SelectionItemPattern)patObj).Select();
                return OkAction(eid, "select");
            }
            if (action == "expand")
            {
                if (!ctrl.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out patObj)) throw new Exception("控件 " + eid + " 不支持 expand");
                ((ExpandCollapsePattern)patObj).Expand();
                return OkAction(eid, "expand");
            }
            if (action == "collapse")
            {
                if (!ctrl.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out patObj)) throw new Exception("控件 " + eid + " 不支持 collapse");
                ((ExpandCollapsePattern)patObj).Collapse();
                return OkAction(eid, "collapse");
            }
            if (action == "setValue")
            {
                return HandleSetValue(p);
            }
            throw new Exception("未知控件动作: " + action);
        }

        private static Dictionary<string, object> OkAction(string eid, string action)
        {
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["ok"] = true;
            res["elementId"] = eid;
            res["action"] = action;
            return res;
        }

        private static Dictionary<string, object> HandleInvoke(Dictionary<string, object> p)
        {
            Dictionary<string, object> copy = new Dictionary<string, object>(p);
            copy["action"] = "invoke";
            return HandlePerformAction(copy);
        }

        private static Dictionary<string, object> HandleSetValue(Dictionary<string, object> p)
        {
            string eid = StrVal(p, "elementId", "");
            string val = p.ContainsKey("value") && p["value"] != null
                ? Convert.ToString(p["value"])
                : (p.ContainsKey("text") && p["text"] != null ? Convert.ToString(p["text"]) : "");
            ElementCacheEntry ce = GetElementEntry(eid);
            AutomationElement ctrl = RebindUiaControl(ce);
            if (ctrl == null) throw new Exception("无法绑定控件 " + eid);

            object patObj;
            if (ctrl.TryGetCurrentPattern(ValuePattern.Pattern, out patObj))
            {
                ValuePattern vp = (ValuePattern)patObj;
                if (vp.Current.IsReadOnly) throw new Exception("控件 " + eid + " 为只读状态");
                vp.SetValue(val);
                Dictionary<string, object> res = new Dictionary<string, object>();
                res["ok"] = true;
                res["elementId"] = eid;
                res["length"] = val.Length;
                return res;
            }
            throw new Exception("控件 " + eid + " 不支持 ValuePattern.SetValue，请尝试先 click 聚焦再 typeText/paste");
        }

        private static void ResolveXY(Dictionary<string, object> p, out int screenX, out int screenY, out IntPtr hwnd,
            out int winRelX, out int winRelY, out int winW, out int winH)
        {
            winRelX = 0; winRelY = 0; winW = 0; winH = 0;
            string eid = StrVal(p, "elementId", "");
            if (eid.Length > 0)
            {
                ElementCacheEntry ce = GetElementEntry(eid);
                Dictionary<string, object> b = null;
                AutomationElement ctrl = RebindUiaControl(ce);
                if (ctrl != null)
                {
                    try { b = RectToDict(ctrl.Current.BoundingRectangle); } catch {}
                }
                if (b == null) b = ce.Bounds;
                if (b == null || (int)b["width"] <= 0 || (int)b["height"] <= 0)
                {
                    throw new Exception("控件 " + eid + " 没有有效坐标区域");
                }
                screenX = (int)b["x"] + ((int)b["width"] / 2);
                screenY = (int)b["y"] + ((int)b["height"] / 2);
                hwnd = ce.Hwnd;
                Dictionary<string, object> wbEl = GetWindowBounds(hwnd, true);
                winW = (int)wbEl["width"]; winH = (int)wbEl["height"];
                winRelX = screenX - (int)wbEl["x"];
                winRelY = screenY - (int)wbEl["y"];
                return;
            }

            string unusedWid;
            ResolveHwnd(p, out hwnd, out unusedWid);
            if (!p.ContainsKey("x") || !p.ContainsKey("y") || p["x"] == null || p["y"] == null)
            {
                throw new Exception("需要提供 elementId 或 (x, y) 坐标");
            }
            double rx = DoubleVal(p, "x", 0);
            double ry = DoubleVal(p, "y", 0);

            string coordSpace = StrVal(p, "coordinateSpace", "").ToLowerInvariant();
            bool hasRelativeFlag = p.ContainsKey("relative") && p["relative"] != null;
            bool relFlag = BoolVal(p, "relative", false);

            if (coordSpace == "screen" || (hasRelativeFlag && !relFlag && coordSpace.Length == 0))
            {
                screenX = (int)Math.Round(rx);
                screenY = (int)Math.Round(ry);
                if (hwnd != IntPtr.Zero)
                {
                    Dictionary<string, object> wbS = GetWindowBounds(hwnd, true);
                    winW = (int)wbS["width"]; winH = (int)wbS["height"];
                    winRelX = screenX - (int)wbS["x"];
                    winRelY = screenY - (int)wbS["y"];
                }
                return;
            }

            if (hwnd == IntPtr.Zero)
            {
                throw new Exception("窗口内坐标点击需指定 appHandle 或 windowId");
            }

            Dictionary<string, object> wb = GetWindowBounds(hwnd, true);
            winW = (int)wb["width"];
            winH = (int)wb["height"];
            long hwndLong = hwnd.ToInt64();

            bool useShotScale = false;
            if (coordSpace == "screenshot" || coordSpace == "screenshot-pixels")
            {
                useShotScale = ShotScaleCache.ContainsKey(hwndLong);
            }
            else if (coordSpace != "window" && !relFlag && ShotScaleCache.ContainsKey(hwndLong))
            {
                ShotScaleInfo sc = ShotScaleCache[hwndLong];
                if (rx >= 0 && ry >= 0 && rx <= sc.ShotWidth + 4 && ry <= sc.ShotHeight + 4)
                {
                    useShotScale = true;
                }
            }

            if (useShotScale)
            {
                ShotScaleInfo sc = ShotScaleCache[hwndLong];
                double sxRatio = sc.ShotWidth > 0 ? ((double)winW / sc.ShotWidth) : 1.0;
                double syRatio = sc.ShotHeight > 0 ? ((double)winH / sc.ShotHeight) : 1.0;
                winRelX = (int)Math.Round(rx * sxRatio);
                winRelY = (int)Math.Round(ry * syRatio);
            }
            else
            {
                winRelX = (int)Math.Round(rx);
                winRelY = (int)Math.Round(ry);
            }
            screenX = (int)wb["x"] + winRelX;
            screenY = (int)wb["y"] + winRelY;
        }

        private static IntPtr MouseRecipient(IntPtr topHwnd, int sx, int sy)
        {
            if (topHwnd == IntPtr.Zero)
            {
                POINT pPt = new POINT(); pPt.X = sx; pPt.Y = sy;
                IntPtr fp = WindowFromPoint(pPt);
                if (fp == IntPtr.Zero) throw new Exception("坐标处未找到有效窗口句柄");
                return fp;
            }
            IntPtr recipient = topHwnd;
            for (int depth = 0; depth < 16; depth++)
            {
                POINT pt = new POINT(); pt.X = sx; pt.Y = sy;
                if (!ScreenToClient(recipient, ref pt)) break;
                IntPtr child = ChildWindowFromPointEx(
                    recipient, pt,
                    CWP_SKIPINVISIBLE | CWP_SKIPDISABLED | CWP_SKIPTRANSPARENT
                );
                if (child == IntPtr.Zero || child == recipient) break;
                recipient = child;
            }
            return recipient;
        }

        private static uint ModifierWindowMouseFlags(List<string> mods)
        {
            uint m = 0;
            for (int i = 0; i < mods.Count; i++)
            {
                if (mods[i] == "shift") m |= MK_SHIFT;
                if (mods[i] == "ctrl" || mods[i] == "control") m |= MK_CONTROL;
            }
            return m;
        }

        private static void UpdateKeyboardStateForKey(byte[] state, ushort vk, bool down)
        {
            List<ushort> codes = new List<ushort>();
            if (vk == 0x10) { codes.Add(0x10); codes.Add(0xA0); }
            else if (vk == 0x11) { codes.Add(0x11); codes.Add(0xA2); }
            else if (vk == 0x12) { codes.Add(0x12); codes.Add(0xA4); }
            else codes.Add(vk);

            for (int i = 0; i < codes.Count; i++)
            {
                ushort c = codes[i];
                if (c < state.Length)
                {
                    state[c] = (byte)(down ? (state[c] | 0x80) : (state[c] & 0x7F));
                }
            }
        }

        private static void PostWindowMouseMessage(IntPtr topHwnd, IntPtr recipient, uint message, uint buttons, int sx, int sy, int delayMs, List<ushort> modVks)
        {
            if (!IsWindow(recipient) || (topHwnd != IntPtr.Zero && recipient != topHwnd && !IsChild(topHwnd, recipient)))
            {
                recipient = topHwnd != IntPtr.Zero ? topHwnd : recipient;
            }
            POINT pt = new POINT(); pt.X = sx; pt.Y = sy;
            if (!ScreenToClient(recipient, ref pt)) throw new Exception("窗口坐标转换失败");
            IntPtr lparam = new IntPtr(((pt.Y & 0xFFFF) << 16) | (pt.X & 0xFFFF));

            uint curTid = GetCurrentThreadId();
            int unusedPid;
            uint targetTid = GetWindowThreadProcessId(recipient, out unusedPid);
            uint attachedTid = 0;
            byte[] prevState = null;

            if (modVks != null && modVks.Count > 0 && targetTid != 0)
            {
                if (AttachThreadInput(curTid, targetTid, true))
                {
                    attachedTid = targetTid;
                    byte[] state = new byte[256];
                    if (GetKeyboardState(state))
                    {
                        prevState = (byte[])state.Clone();
                        for (int i = 0; i < modVks.Count; i++) UpdateKeyboardStateForKey(state, modVks[i], true);
                        SetKeyboardState(state);
                    }
                }
            }

            try
            {
                PostMessageW(recipient, message, new IntPtr((long)buttons), lparam);
                int settle = attachedTid != 0 ? Math.Max(delayMs, WindowMessageHoldMs) : delayMs;
                if (settle > 0) Thread.Sleep(settle);
            }
            finally
            {
                if (attachedTid != 0)
                {
                    if (prevState != null) { try { SetKeyboardState(prevState); } catch {} }
                    AttachThreadInput(curTid, attachedTid, false);
                }
            }
        }

        private static IntPtr ResolveWindowInputRecipient(IntPtr hwnd, out uint targetTid)
        {
            targetTid = 0;
            int unusedPid;
            targetTid = GetWindowThreadProcessId(hwnd, out unusedPid);
            if (targetTid == 0) return hwnd;

            GUITHREADINFO info = new GUITHREADINFO();
            info.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
            if (GetGUIThreadInfo(targetTid, ref info) && info.hwndFocus != IntPtr.Zero)
            {
                return info.hwndFocus;
            }
            SetFocus(hwnd);
            if (GetGUIThreadInfo(targetTid, ref info) && info.hwndFocus != IntPtr.Zero)
            {
                return info.hwndFocus;
            }
            return hwnd;
        }

        private static bool IsExtendedVk(ushort vk)
        {
            return (vk >= 0x21 && vk <= 0x2E) || vk == 0x5B || vk == 0x5C || vk == 0x90 || vk == 0x6F;
        }

        private static void SendWindowKeySequence(IntPtr hwnd, ushort baseVk, List<ushort> modVks)
        {
            bool hasAlt = modVks != null && (modVks.Contains(0x12) || modVks.Contains(0xA4) || modVks.Contains(0xA5));
            if (hasAlt && baseVk == 0x73)
            {
                // Background Alt+F4: post WM_SYSCOMMAND SC_CLOSE to top-level window reliably triggers native close / save prompt
                PostMessageW(hwnd, WM_SYSCOMMAND, new IntPtr((int)SC_CLOSE), IntPtr.Zero);
                Thread.Sleep(WindowMessageHoldMs);
                return;
            }

            int unusedPid;
            uint targetTid = GetWindowThreadProcessId(hwnd, out unusedPid);
            if (targetTid == 0) throw new Exception("目标窗口句柄已失效");
            uint curTid = GetCurrentThreadId();
            if (!AttachThreadInput(curTid, targetTid, true))
            {
                throw new Exception("无法附着目标窗口输入线程 (Win32 error " + Marshal.GetLastWin32Error() + ")");
            }
            byte[] prevState = null;
            try
            {
                GUITHREADINFO info = new GUITHREADINFO();
                info.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
                IntPtr recipient = (GetGUIThreadInfo(targetTid, ref info) && info.hwndFocus != IntPtr.Zero) ? info.hwndFocus : IntPtr.Zero;
                if (recipient == IntPtr.Zero)
                {
                    SetFocus(hwnd);
                    if (GetGUIThreadInfo(targetTid, ref info) && info.hwndFocus != IntPtr.Zero) recipient = info.hwndFocus;
                    else recipient = hwnd;
                }

                IntPtr layout = GetKeyboardLayout(targetTid);
                byte[] state = new byte[256];
                if (GetKeyboardState(state)) prevState = (byte[])state.Clone();

                List<ushort> seq = new List<ushort>();
                if (modVks != null)
                {
                    for (int i = 0; i < modVks.Count; i++)
                    {
                        if (!seq.Contains(modVks[i])) seq.Add(modVks[i]);
                    }
                }
                seq.Add(baseVk);

                // Key down in order (use WM_SYSKEYDOWN + KF_ALTDOWN bit 29 for Alt combinations so Win32/WinUI3 never emits stray WM_CHAR)
                for (int i = 0; i < seq.Count; i++)
                {
                    ushort k = seq[i];
                    UpdateKeyboardStateForKey(state, k, true);
                    SetKeyboardState(state);
                    uint scan = MapVirtualKeyExW(k, 4, layout);
                    uint lp = 1u | ((scan & 0xFF) << 16);
                    if (IsExtendedVk(k) || (scan & 0xFF00) == 0xE000) lp |= (1u << 24);
                    if (hasAlt) lp |= (1u << 29);
                    uint msgDown = (hasAlt && (k == 0x12 || k == 0xA4 || k == 0xA5 || k == baseVk)) ? WM_SYSKEYDOWN : WM_KEYDOWN;
                    PostMessageW(recipient, msgDown, new IntPtr((int)k), new IntPtr(unchecked((int)lp)));
                    Thread.Sleep(WindowMessageHoldMs);
                }
                // Key up in reverse order
                for (int i = seq.Count - 1; i >= 0; i--)
                {
                    ushort k = seq[i];
                    UpdateKeyboardStateForKey(state, k, false);
                    SetKeyboardState(state);
                    uint scan = MapVirtualKeyExW(k, 4, layout);
                    uint lp = 1u | ((scan & 0xFF) << 16) | (1u << 30) | (1u << 31);
                    if (IsExtendedVk(k) || (scan & 0xFF00) == 0xE000) lp |= (1u << 24);
                    if (hasAlt && k != 0x12 && k != 0xA4 && k != 0xA5) lp |= (1u << 29);
                    uint msgUp = hasAlt ? WM_SYSKEYUP : WM_KEYUP;
                    PostMessageW(recipient, msgUp, new IntPtr((int)k), new IntPtr(unchecked((int)lp)));
                    Thread.Sleep(WindowMessageHoldMs);
                }
            }
            finally
            {
                if (prevState != null) { try { SetKeyboardState(prevState); } catch {} }
                AttachThreadInput(curTid, targetTid, false);
            }
        }

        private static void SendMouseEvent(uint flags, uint mouseData)
        {
            INPUT[] arr = new INPUT[1];
            arr[0].type = INPUT_MOUSE;
            arr[0].u.mi.dx = 0;
            arr[0].u.mi.dy = 0;
            arr[0].u.mi.mouseData = mouseData;
            arr[0].u.mi.dwFlags = flags;
            arr[0].u.mi.time = 0;
            arr[0].u.mi.dwExtraInfo = IntPtr.Zero;
            SendInput(1, arr, Marshal.SizeOf(typeof(INPUT)));
        }

        private static ushort KeyToVk(string keyName, IntPtr hwnd)
        {
            string k = (keyName ?? "").Trim();
            if (VkMap.ContainsKey(k)) return VkMap[k];
            if (k.Length == 1)
            {
                uint tid = 0;
                int unused;
                if (hwnd != IntPtr.Zero) tid = GetWindowThreadProcessId(hwnd, out unused);
                IntPtr layout = GetKeyboardLayout(tid);
                char ch = char.IsLetter(k[0]) ? char.ToLowerInvariant(k[0]) : k[0];
                short res = VkKeyScanExW(ch, layout);
                if (res != -1) return (ushort)(res & 0xFF);
            }
            return 0;
        }

        private static void SendKeyVk(ushort vk, bool isUp)
        {
            INPUT[] arr = new INPUT[1];
            arr[0].type = INPUT_KEYBOARD;
            arr[0].u.ki.wVk = vk;
            arr[0].u.ki.wScan = 0;
            arr[0].u.ki.dwFlags = (isUp ? KEYEVENTF_KEYUP : 0) | (IsExtendedVk(vk) ? KEYEVENTF_EXTENDEDKEY : 0);
            arr[0].u.ki.time = 0;
            arr[0].u.ki.dwExtraInfo = IntPtr.Zero;
            SendInput(1, arr, Marshal.SizeOf(typeof(INPUT)));
        }

        private static void SendUnicodeString(string text)
        {
            for (int i = 0; i < text.Length; i++)
            {
                INPUT[] arr = new INPUT[2];
                arr[0].type = INPUT_KEYBOARD;
                arr[0].u.ki.wVk = 0;
                arr[0].u.ki.wScan = (ushort)text[i];
                arr[0].u.ki.dwFlags = KEYEVENTF_UNICODE;
                arr[1].type = INPUT_KEYBOARD;
                arr[1].u.ki.wVk = 0;
                arr[1].u.ki.wScan = (ushort)text[i];
                arr[1].u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
                SendInput(2, arr, Marshal.SizeOf(typeof(INPUT)));
                Thread.Sleep(4);
            }
        }

        private static List<string> ExtractModifiers(Dictionary<string, object> p)
        {
            List<string> mods = new List<string>();
            if (p != null && p.ContainsKey("modifiers") && p["modifiers"] != null)
            {
                object[] arr = p["modifiers"] as object[];
                if (arr != null)
                {
                    for (int i = 0; i < arr.Length; i++)
                    {
                        string s = Convert.ToString(arr[i]).Trim().ToLowerInvariant();
                        if (s.Length > 0) mods.Add(s);
                    }
                }
            }
            return mods;
        }

        private static Dictionary<string, object> HandleClick(Dictionary<string, object> p)
        {
            string button = StrVal(p, "mouseButton", "left").ToLowerInvariant();
            int clickCount = IntVal(p, "clickCount", 1);
            if (clickCount < 1) clickCount = 1;
            bool useSys = BoolVal(p, "useSystemInput", false);
            int holdMs = IntVal(p, "holdMs", 0);
            if (holdMs > 5000) holdMs = 5000;
            List<string> mods = ExtractModifiers(p);

            int sx, sy, winRelX, winRelY, winW, winH;
            IntPtr hwnd;
            ResolveXY(p, out sx, out sy, out hwnd, out winRelX, out winRelY, out winW, out winH);

            List<ushort> modVks = new List<ushort>();
            for (int i = 0; i < mods.Count; i++)
            {
                ushort mv = KeyToVk(mods[i], hwnd);
                if (mv != 0) modVks.Add(mv);
            }

            if (!useSys)
            {
                IntPtr recipient = MouseRecipient(hwnd, sx, sy);
                uint modMask = ModifierWindowMouseFlags(mods);
                uint downMsg = WM_LBUTTONDOWN, upMsg = WM_LBUTTONUP, dblMsg = WM_LBUTTONDBLCLK, mk = MK_LBUTTON;
                if (button == "right") { downMsg = WM_RBUTTONDOWN; upMsg = WM_RBUTTONUP; dblMsg = WM_RBUTTONDBLCLK; mk = MK_RBUTTON; }
                else if (button == "middle") { downMsg = WM_MBUTTONDOWN; upMsg = WM_MBUTTONUP; dblMsg = WM_MBUTTONDBLCLK; mk = MK_MBUTTON; }

                bool supportDbl = (GetWindowClassStyle(recipient) & CS_DBLCLKS) != 0;
                PostWindowMouseMessage(hwnd, recipient, WM_MOUSEMOVE, modMask, sx, sy, 15, modVks);
                string recCls = GetWindowClass(recipient);
                bool isBgWin32Button = (button == "left" && clickCount == 1 && mods.Count == 0 && holdMs <= 0
                    && hwnd != IntPtr.Zero && GetForegroundWindow() != hwnd
                    && recCls.IndexOf("BUTTON", StringComparison.OrdinalIgnoreCase) >= 0);
                if (isBgWin32Button)
                {
                    PostMessageW(recipient, 0x00F5u, IntPtr.Zero, IntPtr.Zero);
                    Thread.Sleep(35);
                }
                else
                {
                    for (int c = 0; c < clickCount; c++)
                    {
                        uint dMsg = (supportDbl && (c % 2 == 1)) ? dblMsg : downMsg;
                        PostWindowMouseMessage(hwnd, recipient, dMsg, mk | modMask, sx, sy, holdMs > 0 ? holdMs : 25, modVks);
                        PostWindowMouseMessage(hwnd, recipient, upMsg, modMask, sx, sy, c + 1 < clickCount ? WindowMessageHoldMs : 15, modVks);
                    }
                }

                Dictionary<string, object> pmRes = new Dictionary<string, object>();
                pmRes["ok"] = true;
                pmRes["mode"] = "window_postmessage";
                pmRes["x"] = sx;
                pmRes["y"] = sy;
                pmRes["windowRelX"] = winRelX;
                pmRes["windowRelY"] = winRelY;
                pmRes["windowWidth"] = winW;
                pmRes["windowHeight"] = winH;
                pmRes["hwnd"] = recipient.ToInt64();
                return pmRes;
            }

            for (int i = 0; i < modVks.Count; i++) SendKeyVk(modVks[i], false);
            try
            {
                SetCursorPos(sx, sy);
                Thread.Sleep(35);
                uint downFlag = MOUSEEVENTF_LEFTDOWN, upFlag = MOUSEEVENTF_LEFTUP;
                if (button == "right") { downFlag = MOUSEEVENTF_RIGHTDOWN; upFlag = MOUSEEVENTF_RIGHTUP; }
                else if (button == "middle") { downFlag = MOUSEEVENTF_MIDDLEDOWN; upFlag = MOUSEEVENTF_MIDDLEUP; }

                if (holdMs > 0)
                {
                    SendMouseEvent(downFlag, 0);
                    Thread.Sleep(holdMs);
                    SendMouseEvent(upFlag, 0);
                }
                else
                {
                    for (int c = 0; c < clickCount; c++)
                    {
                        SendMouseEvent(downFlag, 0);
                        Thread.Sleep(25);
                        SendMouseEvent(upFlag, 0);
                        if (c + 1 < clickCount) Thread.Sleep(60);
                    }
                }
            }
            finally
            {
                for (int i = modVks.Count - 1; i >= 0; i--) SendKeyVk(modVks[i], true);
            }

            Dictionary<string, object> res = new Dictionary<string, object>();
            res["ok"] = true;
            res["mode"] = "system_input";
            res["x"] = sx;
            res["y"] = sy;
            res["windowRelX"] = winRelX;
            res["windowRelY"] = winRelY;
            res["windowWidth"] = winW;
            res["windowHeight"] = winH;
            res["button"] = button;
            res["clickCount"] = clickCount;
            return res;
        }

        private static Dictionary<string, object> HandleToggleMouse(Dictionary<string, object> p)
        {
            bool useSys = BoolVal(p, "useSystemInput", false);
            string button = StrVal(p, "mouseButton", "left").ToLowerInvariant();
            string dir = StrVal(p, "direction", "down").ToLowerInvariant();
            int sx, sy, winRelX, winRelY, winW, winH;
            IntPtr hwnd;
            ResolveXY(p, out sx, out sy, out hwnd, out winRelX, out winRelY, out winW, out winH);

            if (useSys)
            {
                SetCursorPos(sx, sy);
                uint fl = MOUSEEVENTF_LEFTDOWN;
                if (button == "left") fl = dir == "down" ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
                else if (button == "right") fl = dir == "down" ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
                else fl = dir == "down" ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
                SendMouseEvent(fl, 0);
            }
            else
            {
                IntPtr tgt = MouseRecipient(hwnd, sx, sy);
                POINT pt = new POINT(); pt.X = sx; pt.Y = sy;
                ScreenToClient(tgt, ref pt);
                IntPtr lp = new IntPtr(((pt.Y & 0xFFFF) << 16) | (pt.X & 0xFFFF));
                uint msg = WM_LBUTTONDOWN, wp = MK_LBUTTON;
                if (button == "left") { msg = dir == "down" ? WM_LBUTTONDOWN : WM_LBUTTONUP; wp = dir == "down" ? MK_LBUTTON : 0; }
                else if (button == "right") { msg = dir == "down" ? WM_RBUTTONDOWN : WM_RBUTTONUP; wp = dir == "down" ? MK_RBUTTON : 0; }
                else { msg = dir == "down" ? WM_MBUTTONDOWN : WM_MBUTTONUP; wp = dir == "down" ? MK_MBUTTON : 0; }
                PostMessageW(tgt, msg, new IntPtr((long)wp), lp);
            }
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["ok"] = true;
            res["mode"] = useSys ? "system_input" : "window_postmessage";
            res["direction"] = dir;
            res["button"] = button;
            res["x"] = sx;
            res["y"] = sy;
            res["windowRelX"] = winRelX;
            res["windowRelY"] = winRelY;
            res["windowWidth"] = winW;
            res["windowHeight"] = winH;
            return res;
        }

        private static Dictionary<string, object> HandleMouseMove(Dictionary<string, object> p)
        {
            int sx, sy, winRelX, winRelY, winW, winH;
            IntPtr hwnd;
            ResolveXY(p, out sx, out sy, out hwnd, out winRelX, out winRelY, out winW, out winH);
            SetCursorPos(sx, sy);
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["ok"] = true;
            res["x"] = sx;
            res["y"] = sy;
            res["windowRelX"] = winRelX;
            res["windowRelY"] = winRelY;
            res["windowWidth"] = winW;
            res["windowHeight"] = winH;
            return res;
        }

        private static Dictionary<string, object> HandleScroll(Dictionary<string, object> p)
        {
            int sx, sy, winRelX, winRelY, winW, winH;
            IntPtr hwnd;
            ResolveXY(p, out sx, out sy, out hwnd, out winRelX, out winRelY, out winW, out winH);
            int dx = IntVal(p, "deltaLinesX", 0);
            int dy = IntVal(p, "deltaLinesY", 0);
            bool useSys = BoolVal(p, "useSystemInput", false);

            if (!useSys && hwnd != IntPtr.Zero && dy != 0 && dx == 0)
            {
                IntPtr tgt = MouseRecipient(hwnd, sx, sy);
                uint wparamHi = ((uint)(ushort)(short)(dy * 120)) << 16;
                IntPtr lp = new IntPtr(((sy & 0xFFFF) << 16) | (sx & 0xFFFF));
                PostMessageW(tgt, WM_MOUSEWHEEL, new IntPtr((long)wparamHi), lp);

                Dictionary<string, object> pmRes = new Dictionary<string, object>();
                pmRes["ok"] = true;
                pmRes["mode"] = "window_postmessage";
                pmRes["x"] = sx;
                pmRes["y"] = sy;
                pmRes["windowRelX"] = winRelX;
                pmRes["windowRelY"] = winRelY;
                pmRes["windowWidth"] = winW;
                pmRes["windowHeight"] = winH;
                pmRes["deltaLinesY"] = dy;
                return pmRes;
            }

            SetCursorPos(sx, sy);
            if (dy != 0) SendMouseEvent(MOUSEEVENTF_WHEEL, unchecked((uint)(dy * 120)));
            if (dx != 0) SendMouseEvent(MOUSEEVENTF_HWHEEL, unchecked((uint)(dx * 120)));

            Dictionary<string, object> res = new Dictionary<string, object>();
            res["ok"] = true;
            res["mode"] = "system_input";
            res["x"] = sx;
            res["y"] = sy;
            res["windowRelX"] = winRelX;
            res["windowRelY"] = winRelY;
            res["windowWidth"] = winW;
            res["windowHeight"] = winH;
            res["deltaLinesX"] = dx;
            res["deltaLinesY"] = dy;
            return res;
        }

        private static Dictionary<string, object> HandleDrag(Dictionary<string, object> p)
        {
            IntPtr hwnd;
            string unusedWid;
            ResolveHwnd(p, out hwnd, out unusedWid);
            double rfx = DoubleVal(p, "fromX", 0);
            double rfy = DoubleVal(p, "fromY", 0);
            double rtx = DoubleVal(p, "toX", 0);
            double rty = DoubleVal(p, "toY", 0);

            int fx = (int)Math.Round(rfx), fy = (int)Math.Round(rfy);
            int tx = (int)Math.Round(rtx), ty = (int)Math.Round(rty);
            if (hwnd != IntPtr.Zero)
            {
                Dictionary<string, object> wb = GetWindowBounds(hwnd, true);
                long hwndLong = hwnd.ToInt64();
                string cs = StrVal(p, "coordinateSpace", "").ToLowerInvariant();
                if (cs == "screenshot" || (!BoolVal(p, "relative", false) && ShotScaleCache.ContainsKey(hwndLong)))
                {
                    ShotScaleInfo sc = ShotScaleCache[hwndLong];
                    double sxR = sc.ShotWidth > 0 ? ((double)(int)wb["width"] / sc.ShotWidth) : 1.0;
                    double syR = sc.ShotHeight > 0 ? ((double)(int)wb["height"] / sc.ShotHeight) : 1.0;
                    fx = (int)wb["x"] + (int)Math.Round(rfx * sxR);
                    fy = (int)wb["y"] + (int)Math.Round(rfy * syR);
                    tx = (int)wb["x"] + (int)Math.Round(rtx * sxR);
                    ty = (int)wb["y"] + (int)Math.Round(rty * syR);
                }
                else if (BoolVal(p, "relative", false) || cs == "window")
                {
                    fx += (int)wb["x"]; fy += (int)wb["y"];
                    tx += (int)wb["x"]; ty += (int)wb["y"];
                }
            }

            string btn = StrVal(p, "mouseButton", "left").ToLowerInvariant();
            uint downF = btn == "right" ? MOUSEEVENTF_RIGHTDOWN : (btn == "middle" ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_LEFTDOWN);
            uint upF = btn == "right" ? MOUSEEVENTF_RIGHTUP : (btn == "middle" ? MOUSEEVENTF_MIDDLEUP : MOUSEEVENTF_LEFTUP);

            SetCursorPos(fx, fy);
            Thread.Sleep(25);
            SendMouseEvent(downF, 0);
            for (int step = 1; step <= 12; step++)
            {
                int ix = fx + ((tx - fx) * step) / 12;
                int iy = fy + ((ty - fy) * step) / 12;
                SetCursorPos(ix, iy);
                Thread.Sleep(18);
            }
            SendMouseEvent(upF, 0);

            Dictionary<string, object> res = new Dictionary<string, object>();
            res["ok"] = true;
            res["from"] = new int[] { fx, fy };
            res["to"] = new int[] { tx, ty };
            res["button"] = btn;
            return res;
        }

        private static Dictionary<string, object> HandleSelectText(Dictionary<string, object> p)
        {
            string eid = StrVal(p, "elementId", "");
            bool useSys = BoolVal(p, "useSystemInput", false);
            if (eid.Length > 0)
            {
                Dictionary<string, object> cp = new Dictionary<string, object>();
                cp["elementId"] = eid;
                cp["useSystemInput"] = useSys;
                HandleClick(cp);
            }
            if (useSys)
            {
                SendKeyVk(0x11, false);
                SendKeyVk(0x41, false);
                Thread.Sleep(20);
                SendKeyVk(0x41, true);
                SendKeyVk(0x11, true);
                Dictionary<string, object> sRes = new Dictionary<string, object>();
                sRes["ok"] = true;
                sRes["mode"] = "system_input";
                return sRes;
            }
            IntPtr hwnd;
            string unusedWid;
            if (ResolveHwnd(p, out hwnd, out unusedWid) && hwnd != IntPtr.Zero)
            {
                uint tid;
                IntPtr recipient = ResolveWindowInputRecipient(hwnd, out tid);
                SendMessageW(recipient, EM_SETSEL, IntPtr.Zero, new IntPtr(-1));
            }
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["ok"] = true;
            res["mode"] = "window_message";
            return res;
        }

        private static Dictionary<string, object> HandleTypeText(Dictionary<string, object> p)
        {
            string text = p.ContainsKey("text") && p["text"] != null ? Convert.ToString(p["text"]) : "";
            bool useSys = BoolVal(p, "useSystemInput", false);
            string eid = StrVal(p, "elementId", "");
            if (eid.Length > 0 && !useSys)
            {
                try
                {
                    Dictionary<string, object> sv = new Dictionary<string, object>();
                    sv["elementId"] = eid;
                    sv["value"] = text;
                    return HandleSetValue(sv);
                }
                catch {}
            }
            IntPtr hwnd;
            string unusedWid;
            if (!useSys && ResolveHwnd(p, out hwnd, out unusedWid) && hwnd != IntPtr.Zero)
            {
                int unusedPid;
                uint targetTid = GetWindowThreadProcessId(hwnd, out unusedPid);
                uint curTid = GetCurrentThreadId();
                IntPtr recipient = hwnd;
                bool attached = targetTid != 0 && AttachThreadInput(curTid, targetTid, true);
                try
                {
                    if (attached)
                    {
                        GUITHREADINFO info = new GUITHREADINFO();
                        info.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
                        if (GetGUIThreadInfo(targetTid, ref info) && info.hwndFocus != IntPtr.Zero)
                        {
                            recipient = info.hwndFocus;
                        }
                        else
                        {
                            SetFocus(hwnd);
                            if (GetGUIThreadInfo(targetTid, ref info) && info.hwndFocus != IntPtr.Zero)
                                recipient = info.hwndFocus;
                        }
                    }
                }
                finally
                {
                    if (attached) AttachThreadInput(curTid, targetTid, false);
                }

                for (int i = 0; i < text.Length; i++)
                {
                    PostMessageW(recipient, WM_CHAR, new IntPtr((int)text[i]), new IntPtr(1));
                    Thread.Sleep(4);
                }
                Dictionary<string, object> pmRes = new Dictionary<string, object>();
                pmRes["ok"] = true;
                pmRes["mode"] = "window_postmessage";
                pmRes["length"] = text.Length;
                pmRes["recipientHwnd"] = recipient.ToInt64();
                return pmRes;
            }
            SendUnicodeString(text);
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["ok"] = true;
            res["mode"] = "system_input";
            res["length"] = text.Length;
            return res;
        }

        private static Dictionary<string, object> HandlePaste(Dictionary<string, object> p)
        {
            string text = p.ContainsKey("text") && p["text"] != null ? Convert.ToString(p["text"]) : "";
            bool useSys = BoolVal(p, "useSystemInput", false);
            string eid = StrVal(p, "elementId", "");
            if (eid.Length > 0 && !useSys)
            {
                try
                {
                    Dictionary<string, object> sv = new Dictionary<string, object>();
                    sv["elementId"] = eid;
                    sv["value"] = text;
                    return HandleSetValue(sv);
                }
                catch {}
            }

            Exception clipErr = null;
            Thread t = new Thread(delegate()
            {
                for (int attempt = 0; attempt < 6; attempt++)
                {
                    try
                    {
                        if (string.IsNullOrEmpty(text)) Clipboard.Clear();
                        else Clipboard.SetDataObject(text, true, 5, 35);
                        clipErr = null;
                        return;
                    }
                    catch (Exception ex)
                    {
                        clipErr = ex;
                        Thread.Sleep(45);
                    }
                }
            });
            t.SetApartmentState(ApartmentState.STA);
            t.Start();
            t.Join(4000);
            if (clipErr != null)
            {
                if (!string.IsNullOrEmpty(text))
                {
                    Dictionary<string, object> fb = HandleTypeText(p);
                    fb["mode"] = "type_fallback_clipboard_locked";
                    fb["clipboardWarning"] = clipErr.Message;
                    return fb;
                }
                throw new Exception("写入剪贴板失败: " + clipErr.Message);
            }
            Thread.Sleep(25);

            if (useSys)
            {
                SendKeyVk(0x11, false);
                SendKeyVk(0x56, false);
                Thread.Sleep(25);
                SendKeyVk(0x56, true);
                SendKeyVk(0x11, true);
                Dictionary<string, object> sRes = new Dictionary<string, object>();
                sRes["ok"] = true;
                sRes["mode"] = "system_clipboard_ctrl_v";
                sRes["length"] = text.Length;
                return sRes;
            }
            IntPtr hwnd;
            string unusedWid;
            if (ResolveHwnd(p, out hwnd, out unusedWid) && hwnd != IntPtr.Zero)
            {
                uint tid;
                IntPtr recipient = ResolveWindowInputRecipient(hwnd, out tid);
                string cls = GetWindowClass(recipient);
                if (cls.IndexOf("EDIT", StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    PostMessageW(recipient, WM_PASTE, IntPtr.Zero, IntPtr.Zero);
                    Dictionary<string, object> wRes = new Dictionary<string, object>();
                    wRes["ok"] = true;
                    wRes["mode"] = "clipboard_and_wm_paste";
                    wRes["length"] = text.Length;
                    return wRes;
                }
                SendWindowKeySequence(hwnd, 0x56, new List<ushort> { 0x11 });
                Dictionary<string, object> kvRes = new Dictionary<string, object>();
                kvRes["ok"] = true;
                kvRes["mode"] = "clipboard_and_ctrl_v";
                kvRes["length"] = text.Length;
                return kvRes;
            }
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["ok"] = true;
            res["mode"] = "clipboard_set";
            res["length"] = text.Length;
            return res;
        }

        private static Dictionary<string, object> HandlePressKey(Dictionary<string, object> p)
        {
            string key = StrVal(p, "key", "");
            List<string> mods = ExtractModifiers(p);
            bool useSys = BoolVal(p, "useSystemInput", false);

            IntPtr hwnd = IntPtr.Zero;
            string unusedWid;
            ResolveHwnd(p, out hwnd, out unusedWid);

            ushort vk = KeyToVk(key, hwnd);
            if (vk == 0) throw new Exception("无法映射按键 " + key + " 到虚拟键码");

            List<ushort> modVks = new List<ushort>();
            for (int i = 0; i < mods.Count; i++)
            {
                ushort mv = KeyToVk(mods[i], hwnd);
                if (mv != 0) modVks.Add(mv);
            }

            if (useSys)
            {
                for (int i = 0; i < modVks.Count; i++) SendKeyVk(modVks[i], false);
                SendKeyVk(vk, false);
                Thread.Sleep(25);
                SendKeyVk(vk, true);
                for (int i = modVks.Count - 1; i >= 0; i--) SendKeyVk(modVks[i], true);

                Dictionary<string, object> sRes = new Dictionary<string, object>();
                sRes["ok"] = true;
                sRes["mode"] = "system_input";
                sRes["key"] = key;
                return sRes;
            }

            if (hwnd == IntPtr.Zero) throw new Exception("pressKey 未找到目标窗口");
            SendWindowKeySequence(hwnd, vk, modVks);

            Dictionary<string, object> res = new Dictionary<string, object>();
            res["ok"] = true;
            res["mode"] = "window_postmessage_attached";
            res["key"] = key;
            res["vk"] = (int)vk;
            return res;
        }

        private static Dictionary<string, object> HandleSendKeyEvent(Dictionary<string, object> p)
        {
            string key = StrVal(p, "key", "");
            string dir = StrVal(p, "direction", "down").ToLowerInvariant();
            bool useSys = BoolVal(p, "useSystemInput", false);
            IntPtr hwnd = IntPtr.Zero;
            string unusedWid;
            ResolveHwnd(p, out hwnd, out unusedWid);
            ushort vk = KeyToVk(key, hwnd);
            if (vk == 0) throw new Exception("无法映射按键 " + key);

            if (useSys)
            {
                SendKeyVk(vk, dir != "down");
            }
            else
            {
                if (hwnd == IntPtr.Zero) throw new Exception("sendKeyEvent 未找到目标窗口");
                int unusedPid;
                uint targetTid = GetWindowThreadProcessId(hwnd, out unusedPid);
                uint curTid = GetCurrentThreadId();
                if (targetTid == 0 || !AttachThreadInput(curTid, targetTid, true))
                {
                    throw new Exception("无法附着目标窗口输入线程");
                }
                try
                {
                    GUITHREADINFO info = new GUITHREADINFO();
                    info.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
                    IntPtr recipient = (GetGUIThreadInfo(targetTid, ref info) && info.hwndFocus != IntPtr.Zero) ? info.hwndFocus : hwnd;
                    IntPtr layout = GetKeyboardLayout(targetTid);
                    uint scan = MapVirtualKeyExW(vk, 4, layout);
                    bool down = (dir == "down");
                    uint lp = 1u | ((scan & 0xFF) << 16);
                    if (IsExtendedVk(vk) || (scan & 0xFF00) == 0xE000) lp |= (1u << 24);
                    if (!down) lp |= (1u << 30) | (1u << 31);
                    PostMessageW(recipient, down ? WM_KEYDOWN : WM_KEYUP, new IntPtr((int)vk), new IntPtr(unchecked((int)lp)));
                    Thread.Sleep(WindowMessageHoldMs);
                }
                finally { AttachThreadInput(curTid, targetTid, false); }
            }
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["ok"] = true;
            res["mode"] = useSys ? "system_input" : "window_postmessage_attached";
            res["key"] = key;
            res["direction"] = dir;
            return res;
        }

        private static bool IsMostlyBlack(Bitmap bmp)
        {
            int w = bmp.Width;
            int h = bmp.Height;
            if (w <= 0 || h <= 0) return true;
            for (int sy = 1; sy <= 5; sy++)
            {
                int py = (h * sy) / 6;
                for (int sx = 1; sx <= 5; sx++)
                {
                    int px = (w * sx) / 6;
                    Color c = bmp.GetPixel(px, py);
                    if (c.R != 0 || c.G != 0 || c.B != 0) return false;
                }
            }
            return true;
        }

        private static Bitmap CapturePrintWindowBitmap(IntPtr hwnd)
        {
            RECT wr;
            GetWindowRect(hwnd, out wr);
            int w = wr.Right - wr.Left;
            int h = wr.Bottom - wr.Top;
            if (w <= 0 || h <= 0) return null;

            Bitmap bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb);
            using (Graphics g = Graphics.FromImage(bmp))
            {
                IntPtr hdc = g.GetHdc();
                bool ok = false;
                try
                {
                    ok = PrintWindow(hwnd, hdc, PW_RENDERFULLCONTENT);
                    if (!ok) ok = PrintWindow(hwnd, hdc, 0);
                }
                finally { g.ReleaseHdc(hdc); }
                if (!ok)
                {
                    bmp.Dispose();
                    return null;
                }
            }
            if (IsMostlyBlack(bmp))
            {
                using (Graphics g2 = Graphics.FromImage(bmp))
                {
                    IntPtr hdc2 = g2.GetHdc();
                    bool ok2 = false;
                    try { ok2 = PrintWindow(hwnd, hdc2, 0); }
                    finally { g2.ReleaseHdc(hdc2); }
                    if (!ok2 || IsMostlyBlack(bmp))
                    {
                        bmp.Dispose();
                        return null;
                    }
                }
            }
            try
            {
                RECT dwmRect;
                if (DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, out dwmRect, Marshal.SizeOf(typeof(RECT))) == 0)
                {
                    int offX = Math.Max(0, dwmRect.Left - wr.Left);
                    int offY = Math.Max(0, dwmRect.Top - wr.Top);
                    int cw = Math.Min(w - offX, dwmRect.Right - dwmRect.Left);
                    int ch = Math.Min(h - offY, dwmRect.Bottom - dwmRect.Top);
                    if (cw > 0 && ch > 0 && (offX > 0 || offY > 0 || cw < w || ch < h))
                    {
                        Bitmap cropped = new Bitmap(cw, ch, PixelFormat.Format32bppArgb);
                        using (Graphics cg = Graphics.FromImage(cropped))
                        {
                            cg.DrawImage(bmp, new Rectangle(0, 0, cw, ch), new Rectangle(offX, offY, cw, ch), GraphicsUnit.Pixel);
                        }
                        bmp.Dispose();
                        return cropped;
                    }
                }
            }
            catch {}
            return bmp;
        }

        private static ImageCodecInfo GetJpegEncoder()
        {
            ImageCodecInfo[] codecs = ImageCodecInfo.GetImageDecoders();
            for (int i = 0; i < codecs.Length; i++)
            {
                if (codecs[i].FormatID == ImageFormat.Jpeg.Guid) return codecs[i];
            }
            return null;
        }

        private static Bitmap ResizeBitmapIfNeeded(Bitmap src, int maxWidth)
        {
            if (src.Width <= maxWidth) return src;
            int nw = maxWidth;
            int nh = Math.Max(1, (int)Math.Round(src.Height * ((double)maxWidth / src.Width)));
            Bitmap dst = new Bitmap(nw, nh, PixelFormat.Format24bppRgb);
            using (Graphics g = Graphics.FromImage(dst))
            {
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.DrawImage(src, 0, 0, nw, nh);
            }
            return dst;
        }

        private static byte[] EncodeBoundedJpeg(Bitmap src, int customMaxWidth, long customQuality, out int outW, out int outH)
        {
            ImageCodecInfo jpgCodec = GetJpegEncoder();
            int[] maxWidths = customMaxWidth > 0 ? new int[] { customMaxWidth } : new int[] { 1440, 1080, 960 };
            long[] qualities = customQuality > 0 ? new long[] { customQuality } : new long[] { 78L, 60L, 48L };

            byte[] finalBytes = null;
            outW = src.Width;
            outH = src.Height;

            for (int i = 0; i < maxWidths.Length; i++)
            {
                Bitmap work = ResizeBitmapIfNeeded(src, maxWidths[i]);
                try
                {
                    using (MemoryStream ms = new MemoryStream())
                    {
                        if (jpgCodec != null)
                        {
                            using (EncoderParameters eps = new EncoderParameters(1))
                            {
                                eps.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, qualities[i]);
                                work.Save(ms, jpgCodec, eps);
                            }
                        }
                        else
                        {
                            work.Save(ms, ImageFormat.Jpeg);
                        }
                        finalBytes = ms.ToArray();
                        outW = work.Width;
                        outH = work.Height;
                        if (finalBytes.Length <= 420 * 1024) break;
                    }
                }
                finally
                {
                    if (!ReferenceEquals(work, src)) work.Dispose();
                }
            }
            return finalBytes ?? new byte[0];
        }

        private static Dictionary<string, object> HandleScreenshot(Dictionary<string, object> p)
        {
            IntPtr hwnd;
            string wid;
            if (!ResolveHwnd(p, out hwnd, out wid)) throw new Exception("screenshot 未找到目标窗口，请先传入 appHandle 或 windowId");
            if (IsIconic(hwnd)) throw new Exception("目标窗口当前处于最小化状态，请先调用 show 或 activate 还原窗口后再截图");

            string appHandle = StrVal(p, "appHandle", "");
            if (appHandle.Length == 0 && WindowHandleMap.ContainsKey(wid))
            {
                appHandle = StrVal(WindowHandleMap[wid], "appHandle", "");
            }

            Dictionary<string, object> wb = GetWindowBounds(hwnd, true);
            int winW = Math.Max(1, (int)wb["width"]);
            int winH = Math.Max(1, (int)wb["height"]);

            string captureMode = "printwindow";
            Bitmap bmp = CapturePrintWindowBitmap(hwnd);
            if (bmp == null)
            {
                captureMode = "screen_copy";
                bmp = new Bitmap(winW, winH, PixelFormat.Format24bppRgb);
                using (Graphics g = Graphics.FromImage(bmp))
                {
                    g.CopyFromScreen((int)wb["x"], (int)wb["y"], 0, 0, new Size(winW, winH), CopyPixelOperation.SourceCopy);
                }
            }

            bool isMonitorPreview = BoolVal(p, "isMonitorPreview", false);
            int customW = IntVal(p, "previewMaxWidth", 0);
            long customQ = IntVal(p, "previewQuality", 0);

            int outW, outH;
            byte[] jpgBytes;
            try
            {
                jpgBytes = EncodeBoundedJpeg(bmp, customW, customQ, out outW, out outH);
            }
            finally { bmp.Dispose(); }

            if (!isMonitorPreview)
            {
                ShotScaleCache[hwnd.ToInt64()] = new ShotScaleInfo
                {
                    ShotWidth = outW,
                    ShotHeight = outH,
                    WindowWidth = winW,
                    WindowHeight = winH
                };
            }

            Dictionary<string, object> res = new Dictionary<string, object>();
            res["mimeType"] = "image/jpeg";
            res["base64"] = Convert.ToBase64String(jpgBytes);
            res["width"] = outW;
            res["height"] = outH;
            res["pixelWidth"] = outW;
            res["pixelHeight"] = outH;
            res["windowWidth"] = winW;
            res["windowHeight"] = winH;
            res["scaleX"] = Math.Round((double)winW / Math.Max(1, outW), 4);
            res["scaleY"] = Math.Round((double)winH / Math.Max(1, outH), 4);
            res["coordinateSpace"] = "screenshot-pixels";
            res["bytes"] = jpgBytes.Length;
            res["windowId"] = wid;
            res["appHandle"] = appHandle;
            res["title"] = GetWindowTitle(hwnd);
            res["captureMode"] = captureMode;
            return res;
        }

        private static Dictionary<string, object> HandlePeekTarget(Dictionary<string, object> p)
        {
            Dictionary<string, object> outDict = new Dictionary<string, object>();
            string eid = StrVal(p, "elementId", "");
            if (eid.Length > 0 && ElementCache.ContainsKey(eid))
            {
                ElementCacheEntry ce = ElementCache[eid];
                List<Dictionary<string, object>> apps = CollectApps();
                for (int i = 0; i < apps.Count; i++)
                {
                    if ((string)apps[i]["appHandle"] == ce.AppHandle)
                    {
                        outDict["appKey"] = apps[i]["appKey"];
                        outDict["displayName"] = apps[i]["name"];
                        outDict["processName"] = apps[i]["processName"];
                        outDict["appHandle"] = apps[i]["appHandle"];
                        outDict["windowId"] = ce.WindowId;
                        return outDict;
                    }
                }
            }
            string wid = StrVal(p, "windowId", "");
            if (wid.Length > 0)
            {
                CollectApps();
                if (WindowHandleMap.ContainsKey(wid))
                {
                    Dictionary<string, object> wm = WindowHandleMap[wid];
                    outDict["appKey"] = wm["appKey"];
                    outDict["displayName"] = wm["displayName"];
                    outDict["processName"] = wm["processName"];
                    outDict["appHandle"] = wm["appHandle"];
                    outDict["windowId"] = wid;
                    outDict["title"] = wm["title"];
                    return outDict;
                }
            }
            Dictionary<string, object> app = ResolveApp(p);
            if (app != null)
            {
                outDict["appKey"] = app["appKey"];
                outDict["displayName"] = app["name"];
                outDict["processName"] = app["processName"];
                outDict["appHandle"] = app["appHandle"];
                outDict["title"] = app["title"];
                return outDict;
            }
            outDict["appKey"] = null;
            return outDict;
        }
    }
}
'@

Add-Type -ReferencedAssemblies @(
    'UIAutomationClient',
    'UIAutomationTypes',
    'WindowsBase',
    'System.Drawing',
    'System.Windows.Forms',
    'System.Web.Extensions'
) -TypeDefinition $csharpSource

[DesktopCua.Worker]::RunLoop()
`

function normalizeAppKey(raw = '') {
  const s = String(raw || '').trim().toLowerCase()
  if (!s) return ''
  return s.replace(/^.*[\\/]/, '')
}

function deriveAppKeyFromParams(params = {}, cachedHandles = new Map(), cachedWindows = new Map()) {
  const ah = String(params?.appHandle || params?.selector || params?.name || '').trim()
  if (ah && /^app_\d+$/i.test(ah) && cachedHandles.has(ah)) {
    return cachedHandles.get(ah)
  }
  const wid = String(params?.windowId || '').trim()
  if (wid && cachedWindows.has(wid)) {
    return cachedWindows.get(wid)
  }
  const proc = normalizeAppKey(params?.processName || '')
  if (proc) return { appKey: proc, displayName: proc }
  return null
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : fallback
  } catch {
    return fallback
  }
}

function writeJsonSafe(filePath, obj) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, JSON.stringify(obj, null, 2), 'utf8')
    return true
  } catch {
    return false
  }
}

function execFilePromise(file, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: 15_000, maxBuffer: 8 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr
        return reject(err)
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') })
    })
  })
}

function resolveWindowsPowerShellExe() {
  const sysRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
  const full = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return fs.existsSync(full) ? full : 'powershell.exe'
}

export function createCuaEngine({ dataDir, userDataDir, onMonitorEvent, defaultEnabled = true, defaultAllowSystemInput = false, helperPath, helperPathEnv = 'DESKTOP_CUA_HELPER_PATH', guidanceExtra = '' } = {}) {
  const dataRoot = dataDir || userDataDir || process.cwd()
  const configFile = path.join(dataRoot, 'cua-config.json')
  const permissionsFile = path.join(dataRoot, 'cua-permissions.json')
  const helperDir = path.join(dataRoot, 'cua-helpers')
  const helperPs1File = path.join(helperDir, 'cua_windows_helper.ps1')

  let config = {
    enabled: Boolean(defaultEnabled),
    allowSystemInput: Boolean(defaultAllowSystemInput),
    ...readJsonSafe(configFile, {}),
  }
  config.enabled = config.enabled !== false
  config.allowSystemInput = Boolean(config.allowSystemInput)

  /** @type {Record<string, { appKey: string, displayName: string, decision: 'always_allow' | 'always_deny', updatedAt: string }>} */
  let permissions = readJsonSafe(permissionsFile, {})
  const sessionAllow = new Set()
  const cachedHandles = new Map()
  const cachedWindows = new Map()

  let workerProc = null
  let workerStdoutBuf = ''
  const workerStderrRing = []
  let rpcSeq = 0
  let isColdStart = true
  let disposed = false
  let lastPreviewCaptureAt = 0
  const pendingRpc = new Map()
  let lastHelperPath = ''

  function materializeWindowsHelper() {
    const extOverride = String(helperPath || process.env[helperPathEnv] || process.env.DESKTOP_CUA_HELPER_PATH || '').trim()
    if (extOverride && fs.existsSync(extOverride)) {
      return {
        kind: extOverride.toLowerCase().endsWith('.ps1') ? 'ps1' : 'exe',
        path: extOverride,
      }
    }
    fs.mkdirSync(helperDir, { recursive: true })
    const desiredBody = `\uFEFF${WINDOWS_HELPER_PS1}`
    const desiredHash = crypto.createHash('sha1').update(desiredBody, 'utf8').digest('hex')
    let needWrite = !fs.existsSync(helperPs1File)
    if (!needWrite) {
      try {
        const cur = fs.readFileSync(helperPs1File, 'utf8')
        const curHash = crypto.createHash('sha1').update(cur, 'utf8').digest('hex')
        if (curHash !== desiredHash) needWrite = true
      } catch {
        needWrite = true
      }
    }
    if (needWrite) {
      fs.writeFileSync(helperPs1File, desiredBody, 'utf8')
    }
    return { kind: 'ps1', path: helperPs1File }
  }

  function rejectAllPending(reason) {
    for (const [id, entry] of pendingRpc.entries()) {
      clearTimeout(entry.timer)
      pendingRpc.delete(id)
      entry.reject(new Error(reason))
    }
  }

  function ensureWindowsWorker() {
    if (disposed) throw new Error('CUA 引擎已关闭')
    if (workerProc && !workerProc.killed && workerProc.exitCode === null) {
      return workerProc
    }
    const target = materializeWindowsHelper()
    lastHelperPath = target.path
    isColdStart = true

    let cmd = target.path
    let args = []
    if (target.kind === 'ps1') {
      cmd = resolveWindowsPowerShellExe()
      args = ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', target.path]
    }

    workerStdoutBuf = ''
    const child = spawn(cmd, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    workerProc = child

    child.stdout.on('data', (chunk) => {
      workerStdoutBuf += chunk.toString('utf8')
      let idx
      while ((idx = workerStdoutBuf.indexOf('\n')) >= 0) {
        const line = workerStdoutBuf.slice(0, idx).trim()
        workerStdoutBuf = workerStdoutBuf.slice(idx + 1)
        if (!line || !line.startsWith('{')) continue
        try {
          const msg = JSON.parse(line)
          const pending = pendingRpc.get(msg.id)
          if (!pending) continue
          clearTimeout(pending.timer)
          pendingRpc.delete(msg.id)
          if (msg.error) {
            pending.reject(new Error(String(msg.error)))
          } else {
            pending.resolve(msg.result)
          }
        } catch {
          // Ignore malformed stdout noise
        }
      }
    })

    child.stderr.on('data', (chunk) => {
      const lines = chunk.toString('utf8').split(/\r?\n/).filter(Boolean)
      for (const l of lines) {
        workerStderrRing.push(l)
        if (workerStderrRing.length > 20) workerStderrRing.shift()
      }
    })

    child.on('exit', (code, signal) => {
      if (workerProc === child) workerProc = null
      const tail = workerStderrRing.length ? ` (${workerStderrRing[workerStderrRing.length - 1]})` : ''
      rejectAllPending(`CUA Helper 进程意外退出 (code=${code}, signal=${signal})${tail}`)
    })

    child.on('error', (err) => {
      if (workerProc === child) workerProc = null
      rejectAllPending(`启动 CUA Helper 失败: ${err?.message || String(err)}`)
    })

    return child
  }

  function rpcCallWindows(method, params = {}, timeoutMs = 25_000) {
    const child = ensureWindowsWorker()
    const effectiveTimeout = isColdStart ? Math.max(timeoutMs, 35_000) : timeoutMs
    isColdStart = false
    const id = `rpc_${++rpcSeq}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpc.delete(id)
        const errMsg = `CUA 操作 ${method} 超时 (${effectiveTimeout}ms)，已自动重启 CUA Worker 防止卡死`
        if (workerProc === child) {
          workerProc = null
          try { child.kill() } catch {}
          rejectAllPending(errMsg)
        }
        reject(new Error(errMsg))
      }, effectiveTimeout)
      pendingRpc.set(id, { resolve, reject, timer })
      try {
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`, 'utf8')
      } catch (err) {
        clearTimeout(timer)
        pendingRpc.delete(id)
        reject(err)
      }
    })
  }

  async function callDarwinMethod(method, params = {}) {
    if (method === 'getCapabilities') {
      return {
        platform: 'darwin',
        backend: 'osascript-screencapture-fallback',
        uiaAvailable: false,
        zeroDependency: true,
        methods: ['getCapabilities', 'listApps', 'findApps', 'getApp', 'launchApp', 'activate', 'listWindows', 'screenshot'],
        backgroundScreenshot: true,
        note: 'macOS 当前使用轻量 osascript / screencapture 基础适配模式',
      }
    }
    if (method === 'listApps' || method === 'findApps') {
      const script = 'tell application "System Events" to get {name, unix id} of every application process whose background only is false'
      const { stdout } = await execFilePromise('osascript', ['-e', script])
      const apps = stdout
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line, i) => ({
          appHandle: `mac_app_${i}`,
          appKey: normalizeAppKey(line),
          name: line.trim(),
          processName: line.trim(),
          title: line.trim(),
        }))
      const q = String(params?.query || params?.name || '').trim().toLowerCase()
      const filtered = q ? apps.filter((a) => a.name.toLowerCase().includes(q)) : apps
      return { apps: filtered, count: filtered.length }
    }
    if (method === 'launchApp' || method === 'activate') {
      const target = String(params?.name || params?.processName || '').trim()
      if (!target) throw new Error(`${method} 需要提供 name`)
      await execFilePromise('open', ['-a', target])
      return { ok: true, name: target }
    }
    if (method === 'screenshot') {
      const tmpPng = path.join(helperDir, `mac_shot_${Date.now()}.jpg`)
      fs.mkdirSync(helperDir, { recursive: true })
      await execFilePromise('screencapture', ['-x', '-t', 'jpg', tmpPng])
      const buf = fs.readFileSync(tmpPng)
      try { fs.unlinkSync(tmpPng) } catch {}
      return {
        mimeType: 'image/jpeg',
        base64: buf.toString('base64'),
        bytes: buf.length,
        captureMode: 'screencapture',
      }
    }
    throw new Error(`macOS 轻量模式暂不支持 ${method}`)
  }

  async function invokePlatformRaw(method, params = {}) {
    if (process.platform === 'win32') {
      const timeout = method === 'launchApp' || method === 'screenshot' || method === 'getState' || method === 'getAccessibilityTree' ? 30_000 : 25_000
      return await rpcCallWindows(method, params, timeout)
    }
    if (process.platform === 'darwin') {
      return await callDarwinMethod(method, params)
    }
    throw new Error(`当前系统平台 ${process.platform} 暂不支持原生桌面控制`)
  }

  function cacheDiscoveryMetadata(result) {
    if (!result || typeof result !== 'object') return
    const list = Array.isArray(result.apps) ? result.apps : result.appHandle ? [result] : []
    for (const a of list) {
      if (a?.appHandle && a?.appKey) {
        cachedHandles.set(a.appHandle, {
          appKey: normalizeAppKey(a.appKey),
          displayName: a.name || a.processName || a.appKey,
        })
      }
      if (Array.isArray(a?.windows)) {
        for (const w of a.windows) {
          if (w?.windowId && a?.appKey) {
            cachedWindows.set(w.windowId, {
              appKey: normalizeAppKey(a.appKey),
              displayName: a.name || a.processName || a.appKey,
              appHandle: a.appHandle,
              title: w.title || a.title || '',
            })
          }
        }
      }
    }
    if (result.windowId && result.appHandle && cachedHandles.has(result.appHandle)) {
      const hMeta = cachedHandles.get(result.appHandle)
      cachedWindows.set(result.windowId, {
        ...hMeta,
        appHandle: result.appHandle,
        title: result.title || cachedWindows.get(result.windowId)?.title || '',
      })
    }
  }

  async function resolveTargetForGate(method, params) {
    let target = deriveAppKeyFromParams(params, cachedHandles, cachedWindows)
    if ((!target || !target.appKey) && process.platform === 'win32') {
      try {
        const peek = await invokePlatformRaw('_peekTarget', params || {})
        if (peek?.appKey) {
          target = {
            appKey: normalizeAppKey(peek.appKey),
            displayName: peek.displayName || peek.processName || peek.appKey,
            appHandle: peek.appHandle,
            windowId: peek.windowId,
            title: peek.title,
          }
        }
      } catch {}
    }
    if (!target || !target.appKey) {
      if (method === 'launchApp') {
        // Strictly inspect the target executable/file itself (NEVER args, which could spoof .pptx/.txt suffixes)
        const rawTarget = String(params?.path || params?.command || params?.name || '').trim()
        const targetLower = rawTarget.replace(/^["']|["']$/g, '').toLowerCase()
        const targetBase = path.basename(targetLower)
        const isShellOrInterpreter = /^(?:powershell|pwsh|cmd|wscript|cscript|mshta|rundll32|regsvr32|bash|sh|wsl|python|python3|node)(?:\.exe)?$/i.test(targetBase)
        if (!isShellOrInterpreter && /\.(pptx?|xlsx?|docx?|et|wps|dps)$/i.test(targetLower)) {
          return { appKey: 'wps.exe', displayName: 'WPS Office' }
        }
        if (!isShellOrInterpreter && /\.txt$/i.test(targetLower)) {
          return { appKey: 'notepad.exe', displayName: '记事本' }
        }
        const fallback = normalizeAppKey(params?.name || params?.path || params?.command || 'unknown_app')
        return { appKey: fallback, displayName: params?.name || params?.command || fallback }
      }
      return { appKey: '__desktop__', displayName: '当前桌面应用' }
    }
    return target
  }

  function emitMonitorSnapshot(method, params, rawResult, targetMeta) {
    if (typeof onMonitorEvent !== 'function' || disposed) return
    if (!MONITOR_OBSERVABLE_METHODS.has(method)) return

    const wid = String(rawResult?.windowId || params?.windowId || targetMeta?.windowId || '').trim()
    const appHandle = String(rawResult?.appHandle || params?.appHandle || targetMeta?.appHandle || '').trim()
    const winMeta = wid ? cachedWindows.get(wid) : null
    const handleMeta = appHandle ? cachedHandles.get(appHandle) : null
    const appName = String(targetMeta?.displayName || handleMeta?.displayName || winMeta?.displayName || '桌面应用')
    const windowTitle = String(rawResult?.title || winMeta?.title || targetMeta?.title || '')

    const pointer =
      typeof rawResult?.windowRelX === 'number' && typeof rawResult?.windowRelY === 'number'
        ? {
            x: rawResult.windowRelX,
            y: rawResult.windowRelY,
            windowWidth: Number(rawResult.windowWidth || 0),
            windowHeight: Number(rawResult.windowHeight || 0),
          }
        : undefined

    const basePayload = {
      active: true,
      method,
      actionLabel: ACTION_LABEL_MAP[method] || method,
      appHandle,
      appKey: targetMeta?.appKey || handleMeta?.appKey || '',
      appName,
      windowId: wid,
      windowTitle,
      pointer,
      ts: Date.now(),
    }

    if (method === 'screenshot' && rawResult?.base64) {
      lastPreviewCaptureAt = Date.now()
      onMonitorEvent({
        ...basePayload,
        imageDataUrl: `data:${rawResult.mimeType || 'image/jpeg'};base64,${rawResult.base64}`,
        imageWidth: Number(rawResult.width || 0),
        imageHeight: Number(rawResult.height || 0),
      })
      return
    }

    onMonitorEvent(basePayload)

    // For non-screenshot window actions, grab a lightweight throttled thumbnail (does NOT overwrite shot scale cache)
    const now = Date.now()
    if (!params?.suppressMonitorPreview && (wid || appHandle) && process.platform === 'win32' && now - lastPreviewCaptureAt > 450) {
      lastPreviewCaptureAt = now
      invokePlatformRaw('screenshot', {
        ...(appHandle ? { appHandle } : {}),
        ...(wid ? { windowId: wid } : {}),
        isMonitorPreview: true,
        previewMaxWidth: 480,
        previewQuality: 60,
      })
        .then((shot) => {
          if (disposed || !shot?.base64) return
          onMonitorEvent({
            ...basePayload,
            imageDataUrl: `data:${shot.mimeType || 'image/jpeg'};base64,${shot.base64}`,
            imageWidth: Number(shot.width || 0),
            imageHeight: Number(shot.height || 0),
            ts: Date.now(),
          })
        })
        .catch(() => {})
    }
  }

  function getConfig() {
    return { ...config }
  }

  function updateConfig(patch = {}) {
    if (typeof patch.enabled === 'boolean') config.enabled = patch.enabled
    if (typeof patch.allowSystemInput === 'boolean') config.allowSystemInput = patch.allowSystemInput
    writeJsonSafe(configFile, config)
    return getConfig()
  }

  function listPermissions() {
    return Object.values(permissions).sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
  }

  function grantAppPermission(appKey, decision = 'always_allow', displayName = '') {
    const key = normalizeAppKey(appKey)
    if (!key) return null
    if (decision === 'session') {
      sessionAllow.add(key)
      return { appKey: key, decision: 'session', displayName: displayName || key }
    }
    permissions[key] = {
      appKey: key,
      displayName: displayName || permissions[key]?.displayName || key,
      decision: decision === 'always_deny' ? 'always_deny' : 'always_allow',
      updatedAt: new Date().toISOString(),
    }
    if (permissions[key].decision === 'always_allow') {
      sessionAllow.add(key)
    } else {
      sessionAllow.delete(key)
    }
    writeJsonSafe(permissionsFile, permissions)
    return permissions[key]
  }

  function revokeAppPermission(appKey) {
    if (!appKey) return false
    if (appKey === '__all__') {
      permissions = {}
      sessionAllow.clear()
      writeJsonSafe(permissionsFile, permissions)
      return true
    }
    const key = normalizeAppKey(appKey)
    sessionAllow.delete(key)
    if (permissions[key]) {
      delete permissions[key]
      writeJsonSafe(permissionsFile, permissions)
      return true
    }
    return false
  }

  async function getStatus() {
    let capabilities = null
    let helperError = ''
    try {
      capabilities = await invokePlatformRaw('getCapabilities', {})
    } catch (err) {
      helperError = err?.message || String(err)
    }
    return {
      platform: process.platform,
      config: getConfig(),
      permissions: listPermissions(),
      sessionAllow: Array.from(sessionAllow),
      helperReady: Boolean(capabilities),
      helperPath: lastHelperPath || helperPs1File,
      helperError: helperError || undefined,
      capabilities: capabilities
        ? { ...capabilities, enabled: config.enabled, allowSystemInput: config.allowSystemInput }
        : null,
    }
  }

  async function callMethod(method, params = {}, opts = {}) {
    if (!CUA_METHODS.includes(method)) {
      throw new Error(`不支持的电脑控制方法: ${method}`)
    }
    if (method !== 'getCapabilities' && !config.enabled) {
      return {
        ok: false,
        code: 'CUA_DISABLED',
        error: '电脑控制总开关当前已关闭。如需使用，请在设置中重新开启桌面控制权限（config.enabled = true）。',
      }
    }

    const useSystemInput = Boolean(params?.useSystemInput) || SYSTEM_INPUT_REQUIRED_METHODS.has(method)
    if (useSystemInput && !config.allowSystemInput) {
      return {
        ok: false,
        code: 'SYSTEM_INPUT_DISABLED',
        error:
          '当前未开启「允许系统级前台键鼠输入 (allowSystemInput)」安全开关，已拦截本次接管鼠标/键盘操作。请优先使用不带 useSystemInput 的 Level 1/2 后台窗口控制（如 invoke / setValue / click / pressKey / scroll）；如确需物理键鼠，请开启 allowSystemInput 后再试。',
      }
    }

    let targetMeta = null
    if (!EXEMPT_METHODS.has(method)) {
      targetMeta = await resolveTargetForGate(method, params)
      const saved = permissions[targetMeta.appKey]
      if (saved?.decision === 'always_deny') {
        return {
          ok: false,
          code: 'APP_PERMISSION_DENIED',
          appKey: targetMeta.appKey,
          displayName: targetMeta.displayName,
          error: `用户已设置永久禁止控制应用「${targetMeta.displayName}」(${targetMeta.appKey})。如需重新开放，请在权限管理中撤销该应用限制后重试。`,
        }
      }
      const alreadyAllowed = saved?.decision === 'always_allow' || sessionAllow.has(targetMeta.appKey)
      if (!alreadyAllowed) {
        if (typeof opts.requestApproval !== 'function') {
          return {
            ok: false,
            code: 'APP_PERMISSION_REQUIRED',
            appKey: targetMeta.appKey,
            displayName: targetMeta.displayName,
            error: `应用「${targetMeta.displayName}」(${targetMeta.appKey}) 尚未获得本会话或永久操作授权。`,
          }
        }
        const risk = useSystemInput || ['launchApp', 'activate', 'paste', 'pressKey', 'typeText'].includes(method) ? 'high' : 'medium'
        const decision = await opts.requestApproval({
          appKey: targetMeta.appKey,
          displayName: targetMeta.displayName,
          method,
          params,
          risk,
        })
        if (!decision?.approved) {
          if (decision?.scope === 'always_deny') {
            grantAppPermission(targetMeta.appKey, 'always_deny', targetMeta.displayName)
          }
          return {
            ok: false,
            code: 'APP_PERMISSION_DENIED',
            appKey: targetMeta.appKey,
            displayName: targetMeta.displayName,
            error: decision?.reason || `用户拒绝了对应用「${targetMeta.displayName}」执行 ${method}`,
          }
        }
        if (decision.scope === 'always') {
          grantAppPermission(targetMeta.appKey, 'always_allow', targetMeta.displayName)
        } else if (decision.scope === 'session') {
          sessionAllow.add(targetMeta.appKey)
        }
      }
    }

    const raw = await invokePlatformRaw(method, params || {})
    cacheDiscoveryMetadata(raw)

    if (!opts?.suppressMonitor) {
      emitMonitorSnapshot(method, params || {}, raw, targetMeta)
    }

    if (method === 'getCapabilities') {
      return {
        ok: true,
        enabled: config.enabled,
        allowSystemInput: config.allowSystemInput,
        ...raw,
      }
    }
    return {
      ok: true,
      method,
      ...raw,
    }
  }

  function dispose() {
    disposed = true
    rejectAllPending('CUA 引擎已关闭')
    if (workerProc && !workerProc.killed) {
      try {
        workerProc.stdin?.end()
      } catch {}
      try {
        workerProc.kill()
      } catch {}
    }
    workerProc = null
  }

  return {
    methods: CUA_METHODS,
    callMethod,
    getStatus,
    getConfig,
    updateConfig,
    listPermissions,
    grantAppPermission,
    revokeAppPermission,
    getGuidance: (opts = {}) => getCuaGuidance({ extra: guidanceExtra, ...opts }),
    dispose,
  }
}

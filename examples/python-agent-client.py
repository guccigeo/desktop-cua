"""
示例：Python Agent（LangChain / LangGraph / OpenAI Python SDK / AutoGen）
通过 HTTP Bridge 对接 desktop-cua 桌面电脑控制插件。

1. 先启动本地桌面控制服务：
   node ./bin/desktop-cua-server.mjs --port=4789

2. 运行本示例（仅用 Python 标准库 urllib，零额外依赖）：
   python ./examples/python-agent-client.py
"""

import json
import urllib.request

BASE_URL = "http://127.0.0.1:4789"


def request_json(method: str, path: str, payload: dict | None = None) -> dict:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Content-Type": "application/json"} if data else {}
    req = urllib.request.Request(f"{BASE_URL}{path}", data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read().decode("utf-8"))


def main():
    # 1. 检查本地零依赖 UIA/Win32 引擎状态
    status = request_json("GET", "/api/cua/status")
    print("CUA Status:", json.dumps({
        "platform": status.get("platform"),
        "helperReady": status.get("helperReady"),
        "backend": (status.get("capabilities") or {}).get("backend"),
        "zeroDependency": (status.get("capabilities") or {}).get("zeroDependency"),
    }, ensure_ascii=False))

    # 2. 直接拉取可传给 OpenAI / DeepSeek SDK 的 tools schema
    tools_resp = request_json("GET", "/api/cua/tools/openai")
    print("Available OpenAI Tools:", [t["function"]["name"] for t in tools_resp["tools"]])

    # 3. 批量执行一段 JS 脚本（枚举窗口）
    run_res = request_json("POST", "/api/cua/run-code", {
        "sessionId": "python-agent-demo",
        "description": "枚举当前桌面应用并列出前 5 个",
        "code": """
          const apps = await cua.listApps();
          inspect(apps.slice(0, 5).map(a => ({ name: a.name, appKey: a.appKey, title: a.title })));
        """,
    })
    print("Run Output:\n", run_res.get("output"))


if __name__ == "__main__":
    main()

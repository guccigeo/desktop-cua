/**
 * 示例：将 desktop-cua 接入任意 OpenAI / DeepSeek 兼容大模型 Agent 循环
 *
 * 运行前设置环境变量：
 *   set OPENAI_API_KEY=sk-xxx
 *   set OPENAI_BASE_URL=https://api.deepseek.com/v1   (或 https://api.openai.com/v1)
 *   set OPENAI_MODEL=deepseek-chat                    (视觉截图验收请选支持多模态的模型)
 *   node ./examples/openai-deepseek-loop.mjs "打开记事本，新建空白页输入 Hello CUA 并截图确认，然后不保存关闭"
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  createCuaEngine,
  createCuaProgramRunner,
  createCuaToolKit,
  pruneHistoricalMessageImages,
} from '../src/index.mjs'

const apiKey = process.env.OPENAI_API_KEY
const baseUrl = (process.env.OPENAI_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/+$/, '')
const model = process.env.OPENAI_MODEL || 'deepseek-chat'
const userPrompt =
  process.argv[2] ||
  '请查看我当前桌面有哪些运行中的应用，并用 cua_run_code 截取其中第一个非系统窗口的画面告诉我窗口里有什么。'

if (!apiKey) {
  console.error('请先设置环境变量 OPENAI_API_KEY')
  process.exit(1)
}

const cuaEngine = createCuaEngine({
  dataDir: path.join(process.cwd(), '.cua-data'),
})
const programRunner = createCuaProgramRunner({ cuaEngine })
const toolkit = createCuaToolKit({
  cuaEngine,
  programRunner,
  defaultSessionId: 'demo-session',
  // 生产环境可替换为弹窗/命令行审批；示例默认允许本会话控制
  requestApproval: async ({ appKey, method }) => {
    console.log(`[Approval] auto-allow ${appKey} -> ${method}`)
    return { approved: true, scope: 'session' }
  },
})

const systemGuide = fs.readFileSync(
  new URL('../prompts/system-prompt.md', import.meta.url),
  'utf8'
)

const messages = [
  { role: 'system', content: systemGuide },
  { role: 'user', content: userPrompt },
]

try {
  for (let turn = 1; turn <= 12; turn++) {
    // 关键优化：滑动窗口裁剪历史截图，防止多轮后 Token 膨胀到 500K+
    const prunedMessages = pruneHistoricalMessageImages(messages, 2, 1048576)

    const resp = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: prunedMessages,
        tools: toolkit.openAiTools,
      }),
    })

    if (!resp.ok) {
      throw new Error(`LLM HTTP ${resp.status}: ${await resp.text()}`)
    }
    const data = await resp.json()
    const choice = data.choices?.[0]?.message
    if (!choice) throw new Error('模型未返回有效 message')

    messages.push(choice)

    if (!Array.isArray(choice.tool_calls) || choice.tool_calls.length === 0) {
      console.log('\n=== Agent 最终回复 ===\n')
      console.log(choice.content || '')
      break
    }

    for (const tc of choice.tool_calls) {
      const fnName = tc.function?.name
      console.log(`[Turn ${turn}] 执行工具 ${fnName}...`)
      const outcome = await toolkit.executeToolCall(fnName, tc.function?.arguments || '{}')
      const appended = toolkit.toOpenAiToolMessages(tc.id, outcome, {
        imageMode: 'user_followup',
      })
      messages.push(...appended)
    }
  }
} finally {
  programRunner.clearSession()
  cuaEngine.dispose()
}

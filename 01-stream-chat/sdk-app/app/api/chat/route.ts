import {
  APICallError,
  convertToModelMessages,
  createUIMessageStreamResponse,
  streamText,
  toUIMessageStream,
  type UIMessage,
} from 'ai'
import { currentModelId, getModel } from './models'

const MAX_MESSAGES = 50
const MAX_CHARS = 8000

/**
 * 把 SDK / 网络错误归一化成用户可读的中文提示。
 * 分类逻辑集中在服务端，前端不做字符串猜测。
 */
function toFriendlyError(error: unknown, aborted: boolean): string {
  // 用户主动点「停止生成」触发的中止不算错误
  if (aborted) return '已停止生成'

  if (APICallError.isInstance(error)) {
    const code = error.statusCode
    if (code === 429) return '请求过于频繁，已触发限流，请稍后再试'
    if (code === 401 || code === 403) return '密钥无效或已过期，请联系管理员'
    if (code === 400) return '请求参数有误，请检查输入内容'
    if (code && code >= 500) return '模型服务暂时不可用，请稍后重试'
    return `模型请求失败（${code ?? '未知状态'}），请稍后重试`
  }

  if (error instanceof Error) {
    if (error.name === 'AbortError') return '请求超时，请重试'
    return `请求失败：${error.message}`
  }
  return '请求失败，请稍后重试'
}

/** 取最后一条用户消息的纯文本，用于空消息与超长校验 */
function getLastUserText(messages: UIMessage[]): string {
  const last = messages[messages.length - 1]
  if (!last || last.role !== 'user') return ''
  return last.parts
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map((part) => part.text)
    .join('')
}

export async function POST(req: Request) {
  // 输入校验：防空消息、超长文本、异常消息量
  let messages: UIMessage[]
  try {
    const body: unknown = await req.json()
    messages = (body as { messages?: UIMessage[] }).messages ?? []
  } catch {
    return Response.json({ error: '请求格式有误，请重试' }, { status: 400 })
  }

  if (!Array.isArray(messages) || messages.length === 0) {
    return Response.json({ error: '消息不能为空' }, { status: 400 })
  }
  if (messages.length > MAX_MESSAGES) {
    return Response.json({ error: `对话轮数超过 ${MAX_MESSAGES} 条，请开启新会话` }, { status: 400 })
  }

  const lastText = getLastUserText(messages)
  if (!lastText.trim()) {
    return Response.json({ error: '请输入内容' }, { status: 400 })
  }
  if (lastText.length > MAX_CHARS) {
    return Response.json({ error: `单条消息不能超过 ${MAX_CHARS} 字` }, { status: 400 })
  }

  // 配置错误发生在流创建之前，toUIMessageStream 的 onError 捕获不到，
  // 必须在入口同步拦截，否则前端拿到空流、无任何提示。
  let model: ReturnType<typeof getModel>
  try {
    model = getModel()
  } catch (error) {
    const message = error instanceof Error ? error.message : '模型配置错误'
    return Response.json({ error: message }, { status: 500 })
  }

  const result = streamText({
    // 模型从注册表按 AI_MODEL 配置解析，换模型只改 .env.local 一行
    model,
    // UIMessage（带 parts，给界面用）→ ModelMessage（给模型用）
    messages: await convertToModelMessages(messages),
    // 中止信号贯通：浏览器 stop() → req.signal → provider 断流
    abortSignal: req.signal,
    // 30 秒无响应视为超时；限流时最多重试 1 次（SDK 默认为 2）
    timeout: 30_000,
    maxRetries: 1,
  })

  // v7 写法：fullStream → toUIMessageStream → createUIMessageStreamResponse
  // onError 把服务端错误归一化成中文提示，随流推给前端 error 态
  return createUIMessageStreamResponse({
    stream: toUIMessageStream({
      stream: result.fullStream,
      onError: (error) => toFriendlyError(error, req.signal.aborted),
    }),
  })
}

/**
 * 暴露当前模型配置，供前端展示与自测断言。
 * 只读返回值，不含任何密钥信息。
 */
export async function GET() {
  return Response.json({ model: currentModelId() })
}

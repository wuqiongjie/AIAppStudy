import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import {
  convertToModelMessages,
  createUIMessageStreamResponse,
  streamText,
  toUIMessageStream,
  type UIMessage,
} from 'ai'

// DeepSeek 提供 OpenAI 兼容端点，用 openai-compatible provider 接入。
// includeUsage: true 让流式响应携带 token 用量（对应 Day2 手写的 usage 采集）。
const deepseek = createOpenAICompatible({
  name: 'deepseek',
  baseURL: 'https://api.deepseek.com',
  apiKey: process.env.DEEPSEEK_API_KEY,
  includeUsage: true,
})

export async function POST(req: Request) {
  const { messages }: { messages: UIMessage[] } = await req.json()

  const result = streamText({
    model: deepseek('deepseek-chat'),
    // UIMessage（带 parts，给界面用）→ ModelMessage（给模型用）
    messages: await convertToModelMessages(messages),
  })

  // v7 写法：fullStream → toUIMessageStream → createUIMessageStreamResponse
  // 旧的 result.toUIMessageStreamResponse() 在 v7 已移除。
  return createUIMessageStreamResponse({
    stream: toUIMessageStream({ stream: result.fullStream }),
  })
}

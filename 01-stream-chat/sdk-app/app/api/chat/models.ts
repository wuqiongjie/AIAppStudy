import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { createProviderRegistry } from 'ai'

/**
 * 模型注册表：把「怎么连」和「用哪个模型」拆开。
 * provider 负责端点与密钥，registry 负责用 "provider:model" 字符串寻址。
 * 需要接入第二家模型商时，在 providers 里加一行即可，业务代码不用改。
 */
const deepseek = createOpenAICompatible({
  name: 'deepseek',
  baseURL: 'https://api.deepseek.com',
  apiKey: process.env.DEEPSEEK_API_KEY,
  includeUsage: true,
})

export const registry = createProviderRegistry({ deepseek })

/**
 * 可用模型白名单。作用有二：
 * 1. 把「合法模型 ID」收敛到一处，避免拼错后到运行时才报 400；
 * 2. 作为文档——新增模型先在这里登记，再改 .env.local 的 AI_MODEL。
 */
export const AVAILABLE_MODELS = [
  'deepseek:deepseek-chat',
  'deepseek:deepseek-reasoner',
] as const

type ModelId = (typeof AVAILABLE_MODELS)[number]

/** 读取当前模型 ID。配置非法时给出明确中文错误，而不是让 SDK 抛底层异常。 */
export function currentModelId(): ModelId {
  const configured = process.env.AI_MODEL ?? 'deepseek:deepseek-chat'
  if (!(AVAILABLE_MODELS as readonly string[]).includes(configured)) {
    throw new Error(
      `AI_MODEL 配置无效：${configured}。可选值：${AVAILABLE_MODELS.join(' | ')}`,
    )
  }
  return configured as ModelId
}

type ChatModel = ReturnType<typeof registry.languageModel>
let cached: ChatModel | undefined

/** 懒加载并缓存模型实例：配置只在首次请求时解析一次。 */
export function getModel(): ChatModel {
  if (!cached) cached = registry.languageModel(currentModelId())
  return cached
}

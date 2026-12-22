import { createOpenAICompatible } from '@ai-sdk/openai-compatible'

/**
 * 共享 provider 配置 — W2 Day4。
 * 表单与文案两个 API 走同一个 DeepSeek 兼容端点，配置收敛在此处，
 * 避免两处复制 apiKey / baseURL / 模型解析后出现漂移。
 */
export const deepseek = createOpenAICompatible({
  name: 'deepseek',
  baseURL: 'https://api.deepseek.com',
  apiKey: process.env.DEEPSEEK_API_KEY,
  includeUsage: true,
})

/** 与 W2 Day1 的模型注册表格式一致：AI_MODEL 形如 deepseek:deepseek-chat。 */
export const MODEL = process.env.AI_MODEL?.split(':')[1] ?? 'deepseek-chat'

import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { generateText, Output } from 'ai'

import { normalizeGeneratedForm, SYSTEM_PROMPT, formSchema } from './schema'
import { newId, saveForm } from '@/lib/store'
import type { FormDefinition } from '@/lib/form-contract'

export const runtime = 'nodejs'

/** 与 W2 Day1 同款 provider：OpenAI 兼容协议，密钥只在服务端。 */
const deepseek = createOpenAICompatible({
  name: 'deepseek',
  baseURL: 'https://api.deepseek.com',
  apiKey: process.env.DEEPSEEK_API_KEY,
  includeUsage: true,
})

const MODEL = process.env.AI_MODEL?.split(':')[1] ?? 'deepseek-chat'

export async function POST(req: Request) {
  try {
    const { prompt } = await req.json()
    if (typeof prompt !== 'string' || !prompt.trim()) {
      return Response.json({ error: '请输入表单需求' }, { status: 400 })
    }

    // v7 新写法：generateText + Output.object（generateObject 已废弃）。
    // 实测：JSON mode 下 schema 不发给模型，结构稳定性靠 SYSTEM_PROMPT。
    // 校验失败会抛 AI_NoObjectGeneratedError，错误里带原始文本，便于排查。
    const result = await generateText({
      model: deepseek(MODEL),
      output: Output.object({ schema: formSchema }),
      system: SYSTEM_PROMPT,
      prompt: `以 JSON 格式生成表单：${prompt}`,
      maxOutputTokens: 1024,
    })

    // AI 产物 -> 可持久化定义：规范化 key、剔除脏字段，此处是进入通用链路的边界。
    const definition: FormDefinition = {
      ...normalizeGeneratedForm(result.output),
      id: newId('form'),
      createdAt: new Date().toISOString(),
    }
    await saveForm(definition)

    return Response.json({
      formId: definition.id,
      form: definition,
      usage: result.usage,
      warnings: result.warnings,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : '生成失败'
    return Response.json({ error: message }, { status: 500 })
  }
}

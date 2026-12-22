import { generateText, Output } from 'ai'

import { deepseek, MODEL } from '@/lib/ai'
import { normalizeGeneratedForm, SYSTEM_PROMPT, formSchema } from './schema'
import { newId, saveForm } from '@/lib/store'
import { retryOnStructuralError, withRetryHint } from '@/lib/structured-retry'
import type { FormDefinition } from '@/lib/form-contract'

export const runtime = 'nodejs'

export async function POST(req: Request) {
  try {
    const { prompt } = await req.json()
    if (typeof prompt !== 'string' || !prompt.trim()) {
      return Response.json({ error: '请输入表单需求' }, { status: 400 })
    }

    // v7 新写法：generateText + Output.object（generateObject 已废弃）。
    // JSON mode 下 schema 不发给模型，结构稳定性靠 SYSTEM_PROMPT；
    // 偶发的解析/校验失败由 retryOnStructuralError 做指数退避重试（SDK 内置重试不覆盖此类错误）。
    const { value: result, attempts } = await retryOnStructuralError(
      (attempt) =>
        generateText({
          model: deepseek(MODEL),
          output: Output.object({ schema: formSchema }),
          system: SYSTEM_PROMPT,
          prompt: withRetryHint(`以 JSON 格式生成表单：${prompt}`, attempt),
          maxOutputTokens: 1024,
        }),
    )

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
      attempts,
      usage: result.usage,
      warnings: result.warnings,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : '生成失败'
    return Response.json({ error: message }, { status: 500 })
  }
}

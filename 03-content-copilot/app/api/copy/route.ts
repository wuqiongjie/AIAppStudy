import { generateText, Output } from 'ai'

import { deepseek, MODEL } from '@/lib/ai'
import { copySchema, normalizeGeneratedCopy } from '@/lib/copy-contract'
import { buildSystemPrompt, buildUserPrompt } from '@/lib/prompt-template'

export const runtime = 'nodejs'

/**
 * 文案生成端点 — W2 Day4。
 * 与 /api/generate 共用 provider 与模板骨架，只换角色和输出契约。
 */
export async function POST(req: Request) {
  try {
    const { prompt, scene } = await req.json()
    if (typeof prompt !== 'string' || !prompt.trim()) {
      return Response.json({ error: '请输入文案需求' }, { status: 400 })
    }
    if (scene != null && typeof scene !== 'string') {
      return Response.json({ error: '业务场景必须是字符串' }, { status: 400 })
    }

    const result = await generateText({
      model: deepseek(MODEL),
      output: Output.object({ schema: copySchema }),
      system: buildSystemPrompt('copy', scene),
      prompt: buildUserPrompt('copy', prompt),
      maxOutputTokens: 1024,
    })

    return Response.json({
      copy: normalizeGeneratedCopy(result.output),
      usage: result.usage,
      warnings: result.warnings,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : '生成失败'
    return Response.json({ error: message }, { status: 500 })
  }
}

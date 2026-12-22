import { Output, streamText } from 'ai'

import { deepseek, MODEL } from '@/lib/ai'
import {
  generatedFormSchema,
  normalizeGeneratedForm,
  SYSTEM_PROMPT,
  type FormDefinition,
} from '@/lib/form-contract'
import { buildUserPrompt } from '@/lib/prompt-template'
import { newId, saveForm } from '@/lib/store'

export const runtime = 'nodejs'

const encoder = new TextEncoder()

function send(controller: ReadableStreamDefaultController<Uint8Array>, payload: unknown) {
  controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`))
}

/**
 * 流式表单生成 — W2 Day4 下午续。
 *
 * 查证：本机 ai@7.1.15 的 streamObject 已标记 deprecated，官方推荐
 * streamText + output 设置。故这里用 streamText + Output.object，
 * 通过 partialOutputStream 推送逐步解析的 DeepPartial，前端边收边渲染。
 *
 * 协议（SSE）：
 *   partial → { type:'partial', form: DeepPartial<GeneratedForm> }
 *   done    → { type:'done', form: FormDefinition, formId, usage }
 *   error   → { type:'error', message }
 *
 * 纪律：片段未经校验，只用于预览；最终入库仍走 normalizeGeneratedForm，
 * 与非流式端点完全同一条边界，避免两条链路行为分叉。
 */
export async function POST(req: Request) {
  let prompt: string
  try {
    const body = await req.json()
    prompt = body?.prompt
    if (typeof prompt !== 'string' || !prompt.trim()) {
      return Response.json({ error: '请输入表单需求' }, { status: 400 })
    }
  } catch {
    return Response.json({ error: '请求体解析失败' }, { status: 400 })
  }

  const result = streamText({
    model: deepseek(MODEL),
    output: Output.object({ schema: generatedFormSchema }),
    system: SYSTEM_PROMPT,
    prompt: buildUserPrompt('form', prompt),
    maxOutputTokens: 1024,
  })

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        // 逐步推送未校验的片段，前端只用于预览，不作为入库依据。
        for await (const partial of result.partialOutputStream) {
          send(controller, { type: 'partial', form: partial })
        }

        // 流结束后取校验后的完整对象，走与非流式端点相同的规范化边界。
        const output = await result.output
        const definition: FormDefinition = {
          ...normalizeGeneratedForm(output),
          id: newId('form'),
          createdAt: new Date().toISOString(),
        }
        await saveForm(definition)

        send(controller, {
          type: 'done',
          form: definition,
          formId: definition.id,
          usage: await result.usage,
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : '流式生成失败'
        send(controller, { type: 'error', message })
      } finally {
        controller.close()
      }
    },
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  })
}

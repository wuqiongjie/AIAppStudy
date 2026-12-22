import { Output, streamText, type LanguageModelUsage } from 'ai'

import { deepseek, MODEL } from '@/lib/ai'
import {
  generatedFormSchema,
  normalizeGeneratedForm,
  SYSTEM_PROMPT,
  type FormDefinition,
  type GeneratedForm,
} from '@/lib/form-contract'
import { buildUserPrompt } from '@/lib/prompt-template'
import { newId, saveForm } from '@/lib/store'
import { retryOnStructuralError, withRetryHint } from '@/lib/structured-retry'

export const runtime = 'nodejs'

const encoder = new TextEncoder()

function send(controller: ReadableStreamDefaultController<Uint8Array>, payload: unknown) {
  controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`))
}

/**
 * 流式表单生成 — W2 Day4 下午续 + 晚间重试增强。
 *
 * 查证：本机 ai@7.1.15 的 streamObject 已标记 deprecated，官方推荐
 * streamText + output 设置。故这里用 streamText + Output.object，
 * 通过 partialOutputStream 推送逐步解析的 DeepPartial，前端边收边渲染。
 *
 * 协议（SSE）：
 *   retry   → { type:'retry', attempt, message }  — 结构校验失败，前端重置预览后重来
 *   partial → { type:'partial', form: DeepPartial<GeneratedForm> }
 *   done    → { type:'done', form: FormDefinition, formId, usage, attempts }
 *   error   → { type:'error', message }  — 不可重试错误（参数/密钥/网络耗尽）
 *
 * 纪律：
 *   1. 片段只用于预览，绝不入库；最终入库走 normalizeGeneratedForm，与非流式端点同一边界。
 *   2. 结构校验失败发生在流末 await result.output，此时片段已推出，故第 2 次尝试前
 *      先发 retry 事件让前端清空预览，避免新旧片段叠加。
 *   3. provider 层网络错误交给 SDK 内置 maxRetries；这里只重试结构错误，避免放大调用。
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

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        const { value, attempts } = await retryOnStructuralError(
          async (attempt): Promise<{ output: GeneratedForm; usage: LanguageModelUsage | undefined }> => {
            // 第 2 次起先通知前端重置预览，再重新推流，避免上一轮残片与新一轮叠加。
            if (attempt > 1) {
              send(controller, {
                type: 'retry',
                attempt,
                message: `输出未通过结构校验，正在重试（第 ${attempt} 次）…`,
              })
            }

            const result = streamText({
              model: deepseek(MODEL),
              output: Output.object({ schema: generatedFormSchema }),
              system: SYSTEM_PROMPT,
              prompt: withRetryHint(buildUserPrompt('form', prompt), attempt),
              maxOutputTokens: 1024,
            })

            // 逐步推送未校验的片段，前端只用于预览，不作为入库依据。
            for await (const partial of result.partialOutputStream) {
              send(controller, { type: 'partial', form: partial })
            }

            // 流结束后取校验后的完整对象——结构失败在此抛出，交给重试工具。
            // usage 与 output 一样是 PromiseLike，先在这里解析，失败重试时才不会遗留未决 Promise。
            const [output, usage] = await Promise.all([result.output, result.usage])
            return { output, usage }
          },
        )

        const definition: FormDefinition = {
          ...normalizeGeneratedForm(value.output),
          id: newId('form'),
          createdAt: new Date().toISOString(),
        }
        await saveForm(definition)

        send(controller, {
          type: 'done',
          form: definition,
          formId: definition.id,
          attempts,
          usage: value.usage,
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

/**
 * W5 Day2：SSE 流式 Agent 运行端点。
 * 事件序列：status → (step_start → model_delta* → tool_call/tool_result* → step_end)* → done → [DONE]。
 * 中断语义：客户端断开或点击「中止」时 request.signal 透传到模型与工具调用；
 * 已消耗配额不退还（避免反复启停绕过限额），已产生的 token 按实际累计。
 */
import { authorizeAndConsume, recordTokens } from '@/lib/agent/quota'
import { createSession, sanitizeSessionId } from '@/lib/agent/memory'
import { runAgent } from '@/lib/agent/react'
import type { AgentToolset } from '@/lib/agent/tools'
import type { AgentStreamEvent } from '@/lib/agent/types'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
  if (!body || typeof body !== 'object') {
    return Response.json({ error: '请求体须为 JSON 对象' }, { status: 400 })
  }
  const question = typeof body.question === 'string' ? body.question.trim() : ''
  if (!question) return Response.json({ error: 'question 不能为空' }, { status: 400 })
  if (question.length > 800) return Response.json({ error: 'question 不能超过 800 字' }, { status: 400 })
  const mode = body.mode === 'single' ? 'single' : 'react'
  const toolset: AgentToolset | undefined =
    body.toolset === 'triple' || body.toolset === 'dual' || body.toolset === 'single' ? body.toolset : undefined
  const maxSteps = typeof body.maxSteps === 'number' && Number.isFinite(body.maxSteps) ? body.maxSteps : undefined
  const sessionId = body.sessionId ? sanitizeSessionId(body.sessionId) : undefined

  const auth = authorizeAndConsume(request)
  if (!auth.ok) {
    return Response.json({ error: auth.error, quota: auth.quota }, { status: auth.status })
  }

  const session = sessionId ? createSession(`${auth.clientId}__${sessionId}`) : undefined
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false
      const send = (event: AgentStreamEvent | '[DONE]') => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(`data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`))
        } catch {
          closed = true
        }
      }
      let doneEmitted = false
      try {
        const result = await runAgent({
          question,
          mode,
          toolset,
          maxSteps,
          signal: request.signal,
          sessionState: session,
          onEvent: (event) => {
            if (event.type === 'done') {
              doneEmitted = true
              const doneResult = { ...event.result, quota: auth.quota }
              recordTokens(auth.clientId, doneResult.usage.totalTokens)
              send({ ...event, result: doneResult })
            } else {
              send(event)
            }
          },
        })
        // 中断发生在已完成至少一轮模型调用后时，按已完成轮次的 usage 补记 token
        if (!doneEmitted && result.usage.totalTokens > 0) {
          recordTokens(auth.clientId, result.usage.totalTokens)
        }
      } catch (err) {
        send({ type: 'error', error: err instanceof Error ? err.message : String(err), atMs: Date.now() })
      } finally {
        send('[DONE]')
        if (!closed) {
          closed = true
          try { controller.close() } catch { /* 客户端已断开 */ }
        }
      }
    },
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Agent-Mode': mode,
      'X-RateLimit-Remaining-Minute': String(auth.quota.remainingMinute),
      'X-RateLimit-Remaining-Day': String(auth.quota.remainingDaily),
    },
  })
}

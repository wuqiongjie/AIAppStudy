import { NextResponse } from 'next/server'
import {
  buildToolMessage,
  invokeRagSearchTool,
  ragSearchToolSpec,
  ToolValidationError,
  parseRagToolArgs,
} from '@/lib/tools'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** GET：返回工具清单（OpenAI tools 数组格式），供 W5 Agent 或外部编排器直接挂载 */
export async function GET() {
  return NextResponse.json({ tools: [ragSearchToolSpec] })
}

/** POST：执行一次工具调用；支持直接传 args，或传 OpenAI tool_call 结构 { tool_call_id, arguments } */
export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: '请求体须为 JSON 对象' }, { status: 400 })
    }
    let rawArgs: unknown = body.args ?? body
    let toolCallId = typeof body.tool_call_id === 'string' ? body.tool_call_id : undefined
    if (body.tool_call && typeof body.tool_call === 'object') {
      const tc = body.tool_call as { id?: string; function?: { name?: string; arguments?: string | object } }
      // OpenAI tool_call 的调用 ID 位于 tool_call.id；顶层 tool_call_id 作为兼容别名
      if (typeof tc.id === 'string' && tc.id) toolCallId = tc.id
      if (tc.function?.name && tc.function.name !== ragSearchToolSpec.function.name) {
        return NextResponse.json({ error: `未知工具：${tc.function.name}` }, { status: 400 })
      }
      const raw = tc.function?.arguments
      rawArgs = typeof raw === 'string' ? JSON.parse(raw) : raw
    }
    if (typeof body.arguments === 'string' || (body.arguments && typeof body.arguments === 'object')) {
      rawArgs = typeof body.arguments === 'string' ? JSON.parse(body.arguments) : body.arguments
    }

    // 先用严格校验区分「参数格式错误 400」与「运行期错误」，再调用永不抛错的工具入口
    try {
      parseRagToolArgs(rawArgs)
    } catch (err) {
      if (err instanceof SyntaxError) {
        return NextResponse.json({ error: 'arguments 不是合法 JSON 字符串' }, { status: 400 })
      }
      const msg = err instanceof Error ? err.message : String(err)
      return NextResponse.json({ ok: false, error: msg }, { status: err instanceof ToolValidationError ? err.status : 400 })
    }

    const result = await invokeRagSearchTool(rawArgs)
    if (toolCallId) {
      return NextResponse.json({ toolMessage: buildToolMessage(toolCallId, result), result })
    }
    const status = result.ok ? 200 : 400
    return NextResponse.json(result, { status })
  } catch (err) {
    const message = err instanceof SyntaxError ? 'arguments 不是合法 JSON 字符串' : err instanceof Error ? err.message : String(err)
    return NextResponse.json({ ok: false, error: message }, { status: 400 })
  }
}

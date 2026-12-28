/** W5 Day3：多轮会话评测端点（memory / stateless 两条路线） */
import { NextResponse } from 'next/server'
import { authorizeAndConsume, recordTokens } from '@/lib/agent/quota'
import { evaluateMultiTurn, loadMultiTurnCases } from '@/lib/agent/multi-turn-eval'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET() {
  const cases = loadMultiTurnCases()
  return NextResponse.json({
    scenarioCount: cases.length,
    turnCount: cases.reduce((a, c) => a + c.turns.length, 0),
    scenarios: cases.map((c) => ({ id: c.id, name: c.name, turns: c.turns.length })),
  })
}

export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: '请求体须为 JSON 对象' }, { status: 400 })
  }
  const route = body.route === 'stateless' ? 'stateless' : 'memory'
  const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === 'string') : undefined
  const auth = authorizeAndConsume(request)
  if (!auth.ok) return NextResponse.json({ error: auth.error, quota: auth.quota }, { status: auth.status })

  const summary = await evaluateMultiTurn({ route, ids })
  recordTokens(auth.clientId, summary.totalTokens)
  return NextResponse.json({ ...summary, quota: auth.quota })
}

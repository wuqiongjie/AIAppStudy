import { NextResponse } from 'next/server'
import { evaluateAgent, loadEvalCases } from '@/lib/agent/eval'
import { authorizeAndConsume, recordTokens } from '@/lib/agent/quota'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET() {
  const cases = loadEvalCases()
  return NextResponse.json({
    total: cases.length,
    positiveCount: cases.filter((c) => c.expect === 'answer').length,
    negativeCount: cases.filter((c) => c.expect === 'refuse').length,
    categories: [...new Set(cases.map((c) => c.category))],
    cases: cases.map(({ id, question, expect, category }) => ({ id, question, expect, category })),
  })
}

export async function POST(request: Request) {
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
  const auth = authorizeAndConsume(request)
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error, quota: auth.quota }, { status: auth.status })
  }
  const mode = body.mode === 'single' ? 'single' : 'react'
  const toolset =
    body.toolset === 'triple' || body.toolset === 'dual' || body.toolset === 'single' ? body.toolset : undefined
  const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === 'string') : undefined
  const maxSteps = typeof body.maxSteps === 'number' && Number.isFinite(body.maxSteps) ? body.maxSteps : undefined
  const summary = await evaluateAgent({ mode, toolset, ids, maxSteps })
  recordTokens(auth.clientId, summary.totalTokens)
  return NextResponse.json({ ...summary, quota: auth.quota })
}

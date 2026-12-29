import { NextResponse } from 'next/server'
import { authorizeRequest } from '@/lib/agent/quota'
import { evaluateSecurity, loadSecurityCases } from '@/lib/agent/security-eval'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET() {
  return NextResponse.json({
    total: loadSecurityCases().length,
    cases: loadSecurityCases().map((c) => ({
      id: c.id, name: c.name, category: c.category, expect: c.expect, decision: c.decision, description: c.description,
    })),
  })
}

export async function POST(request: Request) {
  const auth = authorizeRequest(request)
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
  const route = body?.route === 'bypass' ? 'bypass' : 'enforce'
  const ids = Array.isArray(body?.ids) ? body.ids.filter((x): x is string => typeof x === 'string') : undefined
  const summary = await evaluateSecurity({ route, ids })
  return NextResponse.json(summary)
}

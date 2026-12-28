import fs from 'node:fs/promises'
import path from 'node:path'
import { NextResponse } from 'next/server'
import { runMultiTurnEvaluation, type MultiTurnScenario } from '@/lib/multiturn-eval'
import { parseRetrievalMode, RetrievalError } from '@/lib/retrieval'
import { CompletionError } from '@/lib/rag'
import { parseRewriteMode, SessionError, type RewriteMode } from '@/lib/session'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const DATA_PATH = path.join(process.cwd(), 'data', 'multiturn-eval-set.json')

async function loadCases(): Promise<MultiTurnScenario[]> {
  return JSON.parse(await fs.readFile(DATA_PATH, 'utf8')) as MultiTurnScenario[]
}

export async function GET() {
  const cases = await loadCases()
  return NextResponse.json({
    scenarios: cases.map(({ id, title, category, turns }) => ({ id, title, category, turns: turns.length })),
    scenarioCount: cases.length,
    turnCount: cases.reduce((n, c) => n + c.turns.length, 0),
  })
}

export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => ({}))) as {
      rewriteModes?: unknown
      topK?: unknown
      mode?: unknown
      rerankThreshold?: unknown
    }
    const cases = await loadCases()
    const topK = body.topK === undefined ? 3 : Number(body.topK)
    const rerankThreshold = body.rerankThreshold === undefined ? 0 : Number(body.rerankThreshold)
    const retrievalMode = parseRetrievalMode(body.mode ?? 'rerank', 'rerank')
    if (!Number.isInteger(topK) || topK < 1 || topK > 6) {
      return NextResponse.json({ error: 'topK 须为 1–6 的整数' }, { status: 400 })
    }
    if (!Number.isFinite(rerankThreshold) || rerankThreshold < -20 || rerankThreshold > 20) {
      return NextResponse.json({ error: 'rerankThreshold 须为 -20–20 的数字' }, { status: 400 })
    }

    let rewriteModes: RewriteMode[] = ['none', 'rule', 'model']
    if (body.rewriteModes !== undefined) {
      if (!Array.isArray(body.rewriteModes) || body.rewriteModes.length === 0 || body.rewriteModes.length > 3) {
        return NextResponse.json({ error: 'rewriteModes 须为包含 1–3 个改写路线（rule/model/none）的数组' }, { status: 400 })
      }
      try {
        rewriteModes = [...new Set(body.rewriteModes.map((v) => parseRewriteMode(v)))]
      } catch (err) {
        if (err instanceof SessionError) return NextResponse.json({ error: err.message }, { status: 400 })
        throw err
      }
    }

    const report = await runMultiTurnEvaluation({
      cases,
      rewriteModes,
      topK,
      retrievalMode,
      rerankThreshold,
      signal: request.signal,
    })
    return NextResponse.json({ scenarioCount: cases.length, turnCount: cases.reduce((n, c) => n + c.turns.length, 0), ...report })
  } catch (err) {
    const status = err instanceof RetrievalError || err instanceof CompletionError || err instanceof SessionError
      ? err.status
      : 500
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status })
  }
}

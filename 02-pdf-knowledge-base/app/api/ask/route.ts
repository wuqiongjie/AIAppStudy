import { NextResponse } from 'next/server'
import { buildContext, chatComplete, CompletionError, parseCitations, SYSTEM_PROMPT } from '@/lib/rag'
import { parseRetrievalMode, retrieveOne, RetrievalError } from '@/lib/retrieval'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function POST(request: Request) {
  const t0 = Date.now()
  try {
    const body = (await request.json()) as {
      question?: unknown
      topK?: unknown
      mode?: unknown
      rerankWindow?: unknown
    }
    const question = typeof body.question === 'string' ? body.question.trim() : ''
    const topK = body.topK === undefined ? 3 : Number(body.topK)
    const mode = parseRetrievalMode(body.mode)
    const rerankWindow = body.rerankWindow === undefined ? 10 : Number(body.rerankWindow)
    if (!question) return NextResponse.json({ error: '请输入问题' }, { status: 400 })
    if (question.length > 500) return NextResponse.json({ error: '问题不能超过 500 字' }, { status: 400 })
    if (!Number.isInteger(topK) || topK < 1 || topK > 6) {
      return NextResponse.json({ error: 'topK 须为 1–6 的整数' }, { status: 400 })
    }
    if (!Number.isInteger(rerankWindow) || rerankWindow < 1 || rerankWindow > 20) {
      return NextResponse.json({ error: 'rerankWindow 须为 1–20 的整数' }, { status: 400 })
    }

    // 在线链路：混合/稠密/关键词召回（可选交叉编码器精排）→ 上下文拼装 → 带引用生成
    const { hits, retrieveMs, rerank } = await retrieveOne(question, topK, { mode, rerankWindow })
    const context = buildContext(hits)
    const completion = await chatComplete(
      [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: `【参考资料】\n${context}\n\n【问题】\n${question}` },
      ],
      { signal: request.signal },
    )

    const cited = parseCitations(completion.content, hits.length).map((n) => ({
      number: n,
      ...hits[n - 1],
    }))

    return NextResponse.json({
      question,
      mode,
      answer: completion.content,
      citations: cited,
      hits,
      rerank,
      model: completion.model,
      usage: completion.usage,
      timings: {
        retrieveMs,
        rerankMs: rerank?.rerankMs ?? 0,
        generateMs: completion.latencyMs,
        totalMs: Date.now() - t0,
      },
    })
  } catch (err) {
    const status = err instanceof RetrievalError || err instanceof CompletionError ? err.status : 500
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status },
    )
  }
}

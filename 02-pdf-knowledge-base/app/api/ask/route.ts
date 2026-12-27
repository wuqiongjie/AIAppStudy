import { NextResponse } from 'next/server'
import { buildContext, chatComplete, CompletionError, parseCitations, SYSTEM_PROMPT } from '@/lib/rag'
import { parseDocIds, parseRetrievalMode, retrieveOne, RetrievalError } from '@/lib/retrieval'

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
      docIds?: unknown
      rerankThreshold?: unknown
    }
    const question = typeof body.question === 'string' ? body.question.trim() : ''
    const topK = body.topK === undefined ? 3 : Number(body.topK)
    const mode = parseRetrievalMode(body.mode)
    const rerankWindow = body.rerankWindow === undefined ? 10 : Number(body.rerankWindow)
    const docIds = parseDocIds(body.docIds)
    const rerankThreshold = body.rerankThreshold === undefined || body.rerankThreshold === null || body.rerankThreshold === ''
      ? undefined
      : Number(body.rerankThreshold)
    if (!question) return NextResponse.json({ error: '请输入问题' }, { status: 400 })
    if (question.length > 500) return NextResponse.json({ error: '问题不能超过 500 字' }, { status: 400 })
    if (!Number.isInteger(topK) || topK < 1 || topK > 6) {
      return NextResponse.json({ error: 'topK 须为 1–6 的整数' }, { status: 400 })
    }
    if (!Number.isInteger(rerankWindow) || rerankWindow < 1 || rerankWindow > 20) {
      return NextResponse.json({ error: 'rerankWindow 须为 1–20 的整数' }, { status: 400 })
    }
    if (rerankThreshold !== undefined && (!Number.isFinite(rerankThreshold) || rerankThreshold < -20 || rerankThreshold > 20)) {
      return NextResponse.json({ error: 'rerankThreshold 须为 -20–20 之间的数字' }, { status: 400 })
    }

    // 在线链路：docId 范围隔离 → 混合/单通道召回（可选精排）→ 上下文拼装 → 带引用生成
    const { docIds: scopeDocIds, hits, retrieveMs, rerank } =
      await retrieveOne(question, topK, { mode, rerankWindow, docIds })
    const top1Logit = mode === 'rerank' ? hits[0]?.rerankScore : undefined

    // 跨文档标定后可直接用 logit 拒答，命中时不再调用大模型（省 token 且避免低质上下文诱导幻觉）
    if (rerankThreshold !== undefined && top1Logit !== undefined && top1Logit < rerankThreshold) {
      return NextResponse.json({
        question,
        mode,
        docIds: scopeDocIds,
        answer: `资料中未提及：${question}。当前检索范围内最高重排分（logit ${top1Logit.toFixed(3)}）低于拒答阈值 ${rerankThreshold}，已直接拦截，未调用大模型。`,
        citations: [],
        hits,
        rerank,
        rejectedByLogit: true,
        rerankThreshold,
        model: 'logit-guard',
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        timings: {
          retrieveMs,
          rerankMs: rerank?.rerankMs ?? 0,
          generateMs: 0,
          totalMs: Date.now() - t0,
        },
      })
    }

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
      docIds: scopeDocIds,
      answer: completion.content,
      citations: cited,
      hits,
      rerank,
      rejectedByLogit: false,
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

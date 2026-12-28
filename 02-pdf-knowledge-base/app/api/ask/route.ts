import { NextResponse } from 'next/server'
import { buildContext, chatComplete, CompletionError, parseCitations, SYSTEM_PROMPT } from '@/lib/rag'
import {
  appendTurn,
  buildHistoryMessages,
  extractTopicAnchor,
  getSession,
  HISTORY_SYSTEM_NOTE,
  MAX_ANCHOR_CHARS,
  parseHistory,
  parseRewriteMode,
  rewriteQueryModel,
  rewriteQueryRule,
  scopeKey,
  SessionError,
  validateSessionId,
  type ChatTurn,
  type HistoryTurn,
  type RewriteMode,
  type RewriteResult,
} from '@/lib/session'
import {
  DEFAULT_RERANK_WINDOW,
  parseDocIds,
  parseRetrievalMode,
  retrieveOne,
  RetrievalError,
} from '@/lib/retrieval'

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
      sessionId?: unknown
      rewriteMode?: unknown
      history?: unknown
      resetHistory?: unknown
    }
    const question = typeof body.question === 'string' ? body.question.trim() : ''
    const topK = body.topK === undefined ? 3 : Number(body.topK)
    const mode = parseRetrievalMode(body.mode)
    const rerankWindow = body.rerankWindow === undefined ? Math.max(topK, DEFAULT_RERANK_WINDOW) : Number(body.rerankWindow)
    const docIds = parseDocIds(body.docIds)
    const rerankThreshold = body.rerankThreshold === undefined || body.rerankThreshold === null || body.rerankThreshold === ''
      ? undefined
      : Number(body.rerankThreshold)
    const sessionId = body.sessionId === undefined || body.sessionId === null || body.sessionId === ''
      ? undefined
      : validateSessionId(body.sessionId)
    const rewriteMode = parseRewriteMode(body.rewriteMode)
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

    // 历史来源：显式 history 优先（无状态调用/评测）；否则按 sessionId 读取并校验检索范围一致性
    let history: HistoryTurn[] = []
    let historyReset = false
    if (body.history !== undefined) {
      history = parseHistory(body.history)
    } else if (sessionId) {
      const session = await getSession(sessionId)
      if (session) {
        if (scopeKey(session.docIds) !== scopeKey(docIds) || body.resetHistory === true) {
          historyReset = true
        } else {
          history = session.turns.map(({ question: q, answer: a, rewrittenQuery, topicAnchor, rejectedByLogit }) => ({
            question: q, answer: a, rewrittenQuery, topicAnchor, rejectedByLogit,
          }))
        }
      }
    }

    // 查询改写：把指代/省略补成独立检索问题；模型路线失败时回退规则路线
    let rewrite: RewriteResult
    if (rewriteMode === 'none' || history.length === 0) {
      rewrite = {
        query: question,
        source: 'none',
        reason: rewriteMode === 'none' ? '已关闭查询改写' : '无可用历史，原问题可直接检索',
        usedHistory: 0,
        anchor: extractTopicAnchor(question).slice(0, MAX_ANCHOR_CHARS),
      }
    } else if (rewriteMode === 'model') {
      try {
        rewrite = await rewriteQueryModel(question, history, request.signal)
      } catch (err) {
        const fallback = rewriteQueryRule(question, history)
        rewrite = {
          ...fallback,
          fallbackReason: err instanceof Error ? err.message : String(err),
        }
      }
    } else {
      rewrite = rewriteQueryRule(question, history)
    }

    // 在线链路：docId 范围隔离 → 用改写后的独立问题召回（可选精排）→ 上下文拼装 → 带引用生成
    const { docIds: scopeDocIds, hits, retrieveMs, rerank } =
      await retrieveOne(rewrite.query, topK, { mode, rerankWindow, docIds })
    const top1Logit = mode === 'rerank' ? hits[0]?.rerankScore : undefined

    const recordTurn = async (answer: string, citations: ChatTurn['citations'], rejectedByLogit: boolean) => {
      if (!sessionId) return
      const turn: ChatTurn = {
        id: `t${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        // 保存请求级范围（空 = 全库），与会话范围指纹一致；scopeDocIds 是展开后的实际命中范围
        docIds: [...docIds].sort(),
        question,
        answer,
        rewrittenQuery: rewrite.query,
        rewriteMode,
        rewriteSource: rewrite.source,
        rewriteReason: rewrite.reason,
        topicAnchor: rewrite.anchor ?? '',
        citations,
        rejectedByLogit,
        createdAt: new Date().toISOString(),
      }
      const saved = await appendTurn(sessionId, docIds, turn, body.resetHistory === true)
      historyReset = historyReset || saved.historyReset
    }

    // 跨文档标定后可直接用 logit 拒答，命中时不再调用大模型（省 token 且避免低质上下文诱导幻觉）
    if (rerankThreshold !== undefined && top1Logit !== undefined && top1Logit < rerankThreshold) {
      const answer = `资料中未提及：${question}。当前检索范围内最高重排分（logit ${top1Logit.toFixed(3)}）低于拒答阈值 ${rerankThreshold}，已直接拦截，未调用大模型。`
      await recordTurn(answer, [], true)
      return NextResponse.json({
        question,
        retrievalQuery: rewrite.query,
        rewrite,
        sessionId: sessionId ?? null,
        historyCount: history.length,
        ...(historyReset ? { historyReset: true } : {}),
        mode,
        docIds: scopeDocIds,
        answer,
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
    const messages = [
      { role: 'system' as const, content: SYSTEM_PROMPT },
      ...(history.length > 0
        ? [...buildHistoryMessages(history), { role: 'system' as const, content: HISTORY_SYSTEM_NOTE }]
        : []),
      { role: 'user' as const, content: `【参考资料】\n${context}\n\n【问题】\n${question}` },
    ]
    const completion = await chatComplete(messages, { signal: request.signal })

    const cited = parseCitations(completion.content, hits.length).map((n) => ({
      number: n,
      ...hits[n - 1],
    }))
    await recordTurn(
      completion.content,
      cited.map(({ number, docId, docName, page, chunkId }) => ({ number, docId, docName, page, chunkId })),
      false,
    )

    return NextResponse.json({
      question,
      retrievalQuery: rewrite.query,
      rewrite,
      sessionId: sessionId ?? null,
      historyCount: history.length,
      ...(historyReset ? { historyReset: true } : {}),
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
    const status = err instanceof RetrievalError || err instanceof CompletionError || err instanceof SessionError
      ? err.status
      : 500
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status },
    )
  }
}

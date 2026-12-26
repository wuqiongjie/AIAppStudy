import fs from 'node:fs/promises'
import path from 'node:path'
import { NextResponse } from 'next/server'
import { evaluateRetrieval, type EvalCase, type EvalSummary } from '@/lib/eval'
import { buildContext, chatComplete, CompletionError, SYSTEM_PROMPT } from '@/lib/rag'
import {
  DEFAULT_RERANK_WINDOW,
  DEFAULT_RRF_K,
  parseRetrievalMode,
  prepareRetrieval,
  rerankCandidates,
  runRetrieval,
  RetrievalError,
  type RerankMeta,
  type RetrievalMode,
} from '@/lib/retrieval'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const EVAL_SET_PATH = path.join(process.cwd(), 'data', 'eval-set.json')
const MODES: RetrievalMode[] = ['dense', 'bm25', 'hybrid', 'rerank']

const scaleOf = (mode: RetrievalMode): 'cosine' | 'bm25' | 'rrf' | 'rerank' =>
  mode === 'bm25' ? 'bm25' : mode === 'hybrid' ? 'rrf' : mode === 'rerank' ? 'rerank' : 'cosine'

export async function POST(request: Request) {
  const t0 = Date.now()
  try {
    const body = (await request.json().catch(() => ({}))) as {
      topK?: unknown
      threshold?: unknown
      checkRefusal?: unknown
      mode?: unknown
      compare?: unknown
      rrfK?: unknown
      bm25Threshold?: unknown
      rerankWindow?: unknown
    }
    const mode = parseRetrievalMode(body.mode)
    const topK = body.topK === undefined ? 3 : Number(body.topK)
    // 余弦阈值 0.55 与 BM25 分数不同量纲，不可直接复用
    const threshold = body.threshold === undefined ? (mode === 'bm25' ? 2.0 : 0.55) : Number(body.threshold)
    const bm25Threshold = body.bm25Threshold === undefined ? 2.0 : Number(body.bm25Threshold)
    const rrfK = body.rrfK === undefined ? DEFAULT_RRF_K : Number(body.rrfK)
    const rerankWindow = body.rerankWindow === undefined ? Math.max(topK, DEFAULT_RERANK_WINDOW) : Number(body.rerankWindow)
    if (!Number.isInteger(topK) || topK < 1 || topK > 10) {
      return NextResponse.json({ error: 'topK 须为 1–10 的整数' }, { status: 400 })
    }
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 20) {
      return NextResponse.json({ error: 'threshold 须为 0–20 之间的数字' }, { status: 400 })
    }
    if (!Number.isFinite(bm25Threshold) || bm25Threshold < 0 || bm25Threshold > 20) {
      return NextResponse.json({ error: 'bm25Threshold 须为 0–20 之间的数字' }, { status: 400 })
    }
    if (!Number.isInteger(rrfK) || rrfK < 1 || rrfK > 1000) {
      return NextResponse.json({ error: 'rrfK 须为 1–1000 的整数' }, { status: 400 })
    }
    if (!Number.isInteger(rerankWindow) || rerankWindow < 1 || rerankWindow > 20) {
      return NextResponse.json({ error: 'rerankWindow 须为 1–20 的整数' }, { status: 400 })
    }

    const cases = JSON.parse(await fs.readFile(EVAL_SET_PATH, 'utf8')) as EvalCase[]
    const questions = cases.map((c) => c.question)
    // 一次向量化 + 一次构建 BM25 索引，供四种模式共用
    const ctx = await prepareRetrieval(questions, { mode: 'hybrid' })
    // RRF 候选窗口：精排模式需要比 Top-K 更宽的候选集
    const rrfCandidates = runRetrieval(ctx, questions, topK, { mode: 'rerank', rrfK, rerankWindow })
    let rerankMeta: RerankMeta | undefined
    let results: import('@/lib/types').SearchHit[][] =
      mode === 'rerank' ? [] : runRetrieval(ctx, questions, topK, { mode, rrfK })
    if (mode === 'rerank') {
      const reranked = await rerankCandidates(questions, rrfCandidates, topK)
      results = reranked.results
      rerankMeta = reranked.meta
    }
    const report = evaluateRetrieval(cases, results, topK, threshold, scaleOf(mode))

    let comparison: {
      mode: RetrievalMode
      summary: EvalSummary
      q02FirstRelevantRank: number | null
      rerankMs?: number
      logitSeparation?: { minPositive: number; maxNegative: number }
    }[] | undefined
    if (body.compare === true) {
      comparison = []
      for (const m of MODES) {
        let modeResults: typeof results
        if (m === 'rerank') {
          if (rerankMeta) {
            modeResults = results
          } else {
            const reranked = await rerankCandidates(questions, rrfCandidates, topK)
            rerankMeta = reranked.meta
            modeResults = reranked.results
          }
        } else {
          modeResults = runRetrieval(ctx, questions, topK, { mode: m, rrfK })
        }
        const rep = evaluateRetrieval(
          cases,
          modeResults,
          topK,
          m === 'bm25' ? bm25Threshold : threshold,
          scaleOf(m),
        )
        const q02 = rep.rows.find((r) => r.id === 'Q02')
        let logitSeparation: { minPositive: number; maxNegative: number } | undefined
        if (m === 'rerank') {
          const posTop = rep.rows.filter((r) => !r.negative).map((r) => r.retrievedPages[0]?.rerankScore ?? -99)
          const negTop = rep.rows.filter((r) => r.negative).map((r) => r.retrievedPages[0]?.rerankScore ?? -99)
          logitSeparation = {
            minPositive: posTop.length ? Math.min(...posTop) : 0,
            maxNegative: negTop.length ? Math.max(...negTop) : 0,
          }
        }
        comparison.push({
          mode: m,
          summary: rep.summary,
          q02FirstRelevantRank: q02?.firstRelevantRank ?? null,
          ...(m === 'rerank' && rerankMeta ? { rerankMs: rerankMeta.rerankMs, logitSeparation } : {}),
        })
      }
    }

    // 可选：仅对负样本跑一次生成，对照「分数阈值」与「Prompt 约束」两种拒答手段
    if (body.checkRefusal === true) {
      const details: { id: string; passed: boolean; answerPreview: string }[] = []
      for (let i = 0; i < cases.length; i++) {
        if (!cases[i].negative) continue
        const completion = await chatComplete(
          [
            { role: 'system', content: SYSTEM_PROMPT },
            {
              role: 'user',
              content: `【参考资料】\n${buildContext(results[i])}\n\n【问题】\n${cases[i].question}`,
            },
          ],
          { maxTokens: 160 },
        )
        details.push({
          id: cases[i].id,
          passed: completion.content.includes('资料中未提及'),
          answerPreview: completion.content.slice(0, 120),
        })
      }
      report.refusalByPrompt = {
        passed: details.filter((d) => d.passed).length,
        total: details.length,
        details,
      }
    }

    return NextResponse.json({
      docId: ctx.index.docId,
      filename: ctx.index.filename,
      embedding: ctx.index.embedding,
      mode,
      rrfK,
      rerankWindow,
      bm25Vocabulary: ctx.bm25Index?.vocabularySize ?? 0,
      rerank: rerankMeta,
      report,
      comparison,
      timings: { retrieveMs: Date.now() - t0, totalMs: Date.now() - t0 },
    })
  } catch (err) {
    const status = err instanceof RetrievalError || err instanceof CompletionError ? err.status : 500
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status },
    )
  }
}

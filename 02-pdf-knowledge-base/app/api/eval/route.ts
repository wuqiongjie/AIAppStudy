import fs from 'node:fs/promises'
import path from 'node:path'
import { NextResponse } from 'next/server'
import { calibrateLogitThreshold, evaluateRetrieval, type EvalCase, type EvalSummary } from '@/lib/eval'
import { buildContext, chatComplete, CompletionError, SYSTEM_PROMPT } from '@/lib/rag'
import {
  DEFAULT_RERANK_WINDOW,
  DEFAULT_RRF_K,
  parseDocIds,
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
const WINDOWS = [3, 5, 10, 20]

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
      docIds?: unknown
      logitThreshold?: unknown
      windowProbe?: unknown
      fullWindowProbe?: boolean
    }
    const mode = parseRetrievalMode(body.mode)
    const topK = body.topK === undefined ? 3 : Number(body.topK)
    // 余弦阈值 0.55 与 BM25 分数不同量纲，不可直接复用
    const threshold = body.threshold === undefined ? (mode === 'bm25' ? 2.0 : 0.55) : Number(body.threshold)
    const bm25Threshold = body.bm25Threshold === undefined ? 2.0 : Number(body.bm25Threshold)
    const rrfK = body.rrfK === undefined ? DEFAULT_RRF_K : Number(body.rrfK)
    const rerankWindow = body.rerankWindow === undefined ? Math.max(topK, DEFAULT_RERANK_WINDOW) : Number(body.rerankWindow)
    const docIds = parseDocIds(body.docIds)
    const logitThreshold = body.logitThreshold === undefined || body.logitThreshold === null || body.logitThreshold === ''
      ? undefined
      : Number(body.logitThreshold)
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
    if (logitThreshold !== undefined && (!Number.isFinite(logitThreshold) || logitThreshold < -20 || logitThreshold > 20)) {
      return NextResponse.json({ error: 'logitThreshold 须为 -20–20 之间的数字' }, { status: 400 })
    }

    const cases = JSON.parse(await fs.readFile(EVAL_SET_PATH, 'utf8')) as EvalCase[]
    const questions = cases.map((c) => c.question)
    // 一次向量化 + 一次构建 BM25 索引，供四种模式共用
    const ctx = await prepareRetrieval(questions, { mode: 'hybrid', docIds })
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
    const report = evaluateRetrieval(cases, results, topK, threshold, scaleOf(mode), { logitThreshold })
    let rerankRowsForCalibration = mode === 'rerank' ? results : null

    let comparison: {
      mode: RetrievalMode
      summary: EvalSummary
      q02FirstRelevantRank: number | null
      top1HitRate: number
      rerankMs?: number
      logitSeparation?: { minPositive: number; maxNegative: number; suggestedThreshold: number }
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
          rerankRowsForCalibration = modeResults
        } else {
          modeResults = runRetrieval(ctx, questions, topK, { mode: m, rrfK })
        }
        const rep = evaluateRetrieval(
          cases,
          modeResults,
          topK,
          m === 'bm25' ? bm25Threshold : threshold,
          scaleOf(m),
          { logitThreshold },
        )
        const q02 = rep.rows.find((r) => r.id === 'Q02')
        const top1HitRate = rep.rows.filter((r) => !r.negative).filter((r) => r.firstRelevantRank === 1).length /
          Math.max(1, rep.summary.positive)
        let logitSeparation: { minPositive: number; maxNegative: number; suggestedThreshold: number } | undefined
        if (m === 'rerank') {
          const posTop = rep.rows.filter((r) => !r.negative).map((r) => r.top1Logit ?? -99)
          const negTop = rep.rows.filter((r) => r.negative).map((r) => r.top1Logit ?? -99)
          const minPositive = posTop.length ? Math.min(...posTop) : 0
          const maxNegative = negTop.length ? Math.max(...negTop) : 0
          logitSeparation = {
            minPositive,
            maxNegative,
            // 完全可分时取两类边界中点，否则保守回退 0
            suggestedThreshold: minPositive > maxNegative ? Number(((minPositive + maxNegative) / 2).toFixed(4)) : 0,
          }
        }
        comparison.push({
          mode: m,
          summary: rep.summary,
          q02FirstRelevantRank: q02?.firstRelevantRank ?? null,
          top1HitRate: Number(top1HitRate.toFixed(4)),
          ...(m === 'rerank' && rerankMeta ? { rerankMs: rerankMeta.rerankMs, logitSeparation } : {}),
        })
      }
    }

    // logit 阈值标定：优先复用已算出的重排结果，未跑重排但要求标定时补跑一次精排
    if (!rerankRowsForCalibration && body.logitThreshold !== undefined) {
      const extraRerank = await rerankCandidates(questions, rrfCandidates, topK)
      rerankRowsForCalibration = extraRerank.results
    }
    const logitCalibration = rerankRowsForCalibration
      ? calibrateLogitThreshold(evaluateRetrieval(cases, rerankRowsForCalibration, topK, threshold, 'rerank', { logitThreshold }).rows)
      : null

    // 窗口探针与全量窗口对照共用的统计行构造
    const buildProbeRow = (
      w: number,
      probeCases: EvalCase[],
      probeQuestions: string[],
      reranked: import('@/lib/types').SearchHit[][],
      meta: RerankMeta,
      gate: number,
    ) => {
      const rep = evaluateRetrieval(probeCases, reranked, topK, threshold, 'rerank', { logitThreshold: gate })
      const pos = rep.rows.filter((r) => !r.negative)
      return {
        window: w,
        rerankMs: meta.rerankMs,
        scoredCount: meta.scoredCount,
        hitAtK: rep.summary.hitAtK,
        mrrAtK: rep.summary.mrrAtK,
        top1HitRate: Number((pos.filter((r) => r.firstRelevantRank === 1).length / Math.max(1, pos.length)).toFixed(4)),
        positiveFalseReject: pos.filter((r) => r.logitRejected).length,
        negativeRejected: rep.summary.logitRejected ?? 0,
        negativeTotal: rep.summary.negative,
      }
    }

    // 可选：候选窗口 5 / 10 / 20 的精排耗时与质量探针（跨 3 份文档 12 道代表题：8 正 + 4 负）
    let windowProbe: ReturnType<typeof buildProbeRow>[] | undefined
    let probeSetInfo: { total: number; positive: number; negative: number } | undefined
    if (body.windowProbe === true) {
      const probeIds = new Set(['Q02', 'Q07', 'Q22', 'Q28', 'Q40', 'Q45', 'Q51', 'Q55', 'Q36', 'Q37', 'Q61', 'Q62'])
      const probeIdx = cases.map((c, i) => (probeIds.has(c.id) ? i : -1)).filter((i) => i >= 0)
      const probeCases = probeIdx.map((i) => cases[i])
      const probeQuestions = probeCases.map((c) => c.question)
      probeSetInfo = {
        total: probeCases.length,
        positive: probeCases.filter((c) => !c.negative).length,
        negative: probeCases.filter((c) => c.negative).length,
      }
      windowProbe = []
      for (const w of WINDOWS) {
        const cand = runRetrieval(ctx, probeQuestions, topK, { mode: 'rerank', rrfK, rerankWindow: w })
        const { results: reranked, meta } = await rerankCandidates(probeQuestions, cand, topK)
        windowProbe.push(buildProbeRow(w, probeCases, probeQuestions, reranked, meta, logitThreshold ?? 0))
      }
    }

    // 可选：全量评测集上的窗口 5 / 10 / 20 对照（候选池超过 20 块后，验证窗口拐点是否仍为 5）
    let fullWindowProbe: ReturnType<typeof buildProbeRow>[] | undefined
    if (body.fullWindowProbe === true) {
      fullWindowProbe = []
      for (const w of WINDOWS) {
        const cand = runRetrieval(ctx, questions, topK, { mode: 'rerank', rrfK, rerankWindow: w })
        const { results: reranked, meta } = await rerankCandidates(questions, cand, topK)
        fullWindowProbe.push(buildProbeRow(w, cases, questions, reranked, meta, logitThreshold ?? 0))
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
      docIds: ctx.docIds,
      documents: ctx.documents.map((d) => ({ docId: d.docId, filename: d.filename, chunks: d.chunks.count, pages: d.pages.totalPages })),
      embedding: ctx.index.embedding,
      mode,
      rrfK,
      rerankWindow,
      logitThreshold,
      bm25Vocabulary: ctx.bm25Index?.vocabularySize ?? 0,
      poolSize: ctx.items.length,
      rerank: rerankMeta,
      report,
      comparison,
      logitCalibration,
      windowProbe,
      probeSetInfo,
      fullWindowProbe,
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

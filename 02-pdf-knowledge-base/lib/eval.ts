import type { SearchHit } from './types'

export interface EvalCase {
  id: string
  question: string
  /** 相关页码（1-based）；负样本为空数组 */
  relevantPages: number[]
  /** 期望答案所属文档 ID；缺省表示仅按页码判定（兼容 W4 Day1 旧题） */
  docId?: string
  /** 单题检索范围限制（可选），用于验证 docId 过滤 */
  scopeDocIds?: string[]
  negative?: boolean
  note?: string
}

export interface EvalRow {
  id: string
  question: string
  note: string
  expectedDocId: string | null
  expectedPages: number[]
  negative: boolean
  hit: boolean | null
  recall: number | null
  precision: number | null
  reciprocalRank: number | null
  firstRelevantRank: number | null
  retrievedPages: {
    docId: string
    page: number
    score: number
    denseScore?: number
    bm25Score?: number
    rerankScore?: number
    rrfRank?: number
  }[]
  top1Score: number
  /** 用于阈值判定的分数：hybrid/rerank 取 Top-1 的稠密余弦分，避免 RRF/重排 logit 尺度失真 */
  rejectionScore: number
  /** 重排模式 Top-1 原始 logit，用于跨文档标定拒答阈值 */
  top1Logit?: number
  logitRejected?: boolean
  rejected?: boolean
}

export interface EvalSummary {
  topK: number
  threshold: number
  logitThreshold?: number
  scoreScale: 'cosine' | 'bm25' | 'rrf' | 'rerank'
  total: number
  positive: number
  negative: number
  hitAtK: number
  recallAtK: number
  precisionAtK: number
  mrrAtK: number
  negativeRejected: number
  /** 按重排 logit 阈值拒答的负样本数（仅 rerank 模式） */
  logitRejected?: number
}

export interface EvalReport {
  summary: EvalSummary
  rows: EvalRow[]
  /** 可选的负样本模型拒答抽检结果，与分数阈值拒答形成对照 */
  refusalByPrompt?: {
    passed: number
    total: number
    details: { id: string; passed: boolean; answerPreview: string }[]
  }
}

const round = (n: number) => Number(n.toFixed(4))

/**
 * 最小召回评测集计算（W4 Day2 起支持 docId + page 双键判定）：
 * - Hit@K：Top-K 中是否至少命中一个相关页
 * - Recall@K：相关页被 Top-K 覆盖的比例（按页，衡量"漏没漏"）
 * - Precision@K：Top-K 中相关页块的占比（按块，衡量"杂不杂"）
 * - MRR@K：首个相关结果排名的倒数均值（衡量"排得靠不靠前"）
 * - 负样本保护：文档外问题的 Top-1 分数低于阈值视为成功拒答
 */
export function evaluateRetrieval(
  cases: EvalCase[],
  results: SearchHit[][],
  topK: number,
  threshold: number,
  scoreScale: 'cosine' | 'bm25' | 'rrf' | 'rerank' = 'cosine',
  options: { logitThreshold?: number } = {},
): EvalReport {
  const rows: EvalRow[] = cases.map((c, i) => {
    const hits = results[i] ?? []
    const top1Score = hits[0]?.score ?? 0
    // 混合/重排模式下 RRF 与 logit 仅用于排序；拒答判定仍回到余弦同一把尺子
    const rejectionScore = scoreScale === 'bm25' ? top1Score : (hits[0]?.denseScore ?? top1Score)
    const top1Logit = scoreScale === 'rerank' ? hits[0]?.rerankScore : undefined
    const logitRejected = top1Logit === undefined || options.logitThreshold === undefined
      ? undefined
      : top1Logit < options.logitThreshold
    const retrievedPages = hits.map((h) => ({
      docId: h.docId,
      page: h.page,
      score: round(h.score),
      denseScore: h.denseScore === undefined ? undefined : round(h.denseScore),
      bm25Score: h.bm25Score === undefined ? undefined : round(h.bm25Score),
      rerankScore: h.rerankScore === undefined ? undefined : round(h.rerankScore),
      rrfRank: h.rrfRank,
    }))

    if (c.negative || c.relevantPages.length === 0) {
      return {
        id: c.id,
        question: c.question,
        note: c.note ?? '',
        expectedDocId: c.docId ?? null,
        expectedPages: [],
        negative: true,
        hit: null,
        recall: null,
        precision: null,
        reciprocalRank: null,
        firstRelevantRank: null,
        retrievedPages,
        top1Score: round(top1Score),
        rejectionScore: round(rejectionScore),
        top1Logit: top1Logit === undefined ? undefined : round(top1Logit),
        logitRejected,
        rejected: rejectionScore < threshold,
      }
    }

    const relevant = new Set(c.relevantPages)
    const isRelevant = (h: SearchHit) =>
      relevant.has(h.page) && (c.docId === undefined || h.docId === c.docId)
    const matchedPages = new Set(hits.filter(isRelevant).map((h) => `${h.docId}#${h.page}`))
    const firstRank = hits.findIndex(isRelevant) + 1

    return {
      id: c.id,
      question: c.question,
      note: c.note ?? '',
      expectedDocId: c.docId ?? null,
      expectedPages: c.relevantPages,
      negative: false,
      hit: matchedPages.size > 0,
      recall: round(matchedPages.size / c.relevantPages.length),
      precision: round(hits.filter(isRelevant).length / Math.max(1, hits.length)),
      reciprocalRank: firstRank ? round(1 / firstRank) : 0,
      firstRelevantRank: firstRank || null,
      retrievedPages,
      top1Score: round(top1Score),
      rejectionScore: round(rejectionScore),
      top1Logit: top1Logit === undefined ? undefined : round(top1Logit),
      logitRejected,
    }
  })

  const positive = rows.filter((r) => !r.negative)
  const negative = rows.filter((r) => r.negative)
  const avg = (arr: number[]) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0)

  return {
    summary: {
      topK,
      threshold,
      logitThreshold: options.logitThreshold,
      scoreScale,
      total: rows.length,
      positive: positive.length,
      negative: negative.length,
      hitAtK: round(avg(positive.map((r) => (r.hit ? 1 : 0)))),
      recallAtK: round(avg(positive.map((r) => r.recall ?? 0))),
      precisionAtK: round(avg(positive.map((r) => r.precision ?? 0))),
      mrrAtK: round(avg(positive.map((r) => r.reciprocalRank ?? 0))),
      negativeRejected: negative.filter((r) => r.rejected).length,
      ...(options.logitThreshold !== undefined
        ? { logitRejected: negative.filter((r) => r.logitRejected).length }
        : {}),
    },
    rows,
  }
}

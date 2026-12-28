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

export interface ThresholdSweepPoint {
  threshold: number
  /** 正样本被误拒的条数（logit < threshold） */
  falseRejectPositive: number
  /** 负样本成功拒答的条数 */
  rejectedNegative: number
  /** 负样本被误放行的条数 */
  missedNegative: number
  /** 平衡准确率 = (正样本召回率 + 负样本拒答率) / 2，避免正负比例悬殊时指标虚高 */
  balancedAccuracy: number
}

export interface LogitCalibration {
  minPositive: number
  maxNegative: number
  /** minPositive - maxNegative；> 0 表示两类 Top-1 logit 完全可分 */
  margin: number
  /** 综合平衡准确率、误拒惩罚与边界中点距离选出的推荐阈值 */
  suggestedThreshold: number
  suggestedBalancedAccuracy: number
  /** 保证 0 误拒的正样本边界阈值（取 minPositive，判定条件为 logit < threshold） */
  zeroFalseRejectThreshold: number
  zeroFalseRejectRejectedNegatives: number
  sweep: ThresholdSweepPoint[]
}

const round4 = (n: number) => Number(n.toFixed(4))

/**
 * W4 Day4：logit 拒答阈值扫描标定。
 * 语料扩大与负样本变难后，minPositive 与 maxNegative 可能重叠；仅取两端中点不再稳妥，
 * 因此同时给出候选阈值扫描表（平衡准确率）与「零误拒约束下的最低可用阈值」两条选型线。
 */
export function calibrateLogitThreshold(rows: EvalRow[]): LogitCalibration | null {
  const pos = rows.filter((r) => !r.negative && r.top1Logit !== undefined).map((r) => r.top1Logit!)
  const neg = rows.filter((r) => r.negative && r.top1Logit !== undefined).map((r) => r.top1Logit!)
  if (pos.length === 0 || neg.length === 0) return null
  const minPositive = Math.min(...pos)
  const maxNegative = Math.max(...neg)

  const lo = Math.floor(Math.min(minPositive, maxNegative) - 1)
  const hi = Math.ceil(Math.max(minPositive, maxNegative) + 1)
  const candidates = new Set<number>()
  for (let t = Math.max(lo, -6); t <= Math.min(hi, 8); t += 0.5) candidates.add(round4(t))
  // 额外加入相邻样本边界的中点，确保最优分割点一定在候选集中
  const sorted = [...new Set([...pos, ...neg])].sort((a, b) => a - b)
  for (let i = 1; i < sorted.length; i++) {
    const mid = round4((sorted[i - 1] + sorted[i]) / 2)
    if (mid >= -20 && mid <= 20) candidates.add(mid)
  }
  candidates.add(round4(minPositive))

  const evalAt = (t: number): ThresholdSweepPoint => {
    const falseRejectPositive = pos.filter((v) => v < t).length
    const rejectedNegative = neg.filter((v) => v < t).length
    const tpr = 1 - falseRejectPositive / pos.length
    const tnr = rejectedNegative / neg.length
    return {
      threshold: t,
      falseRejectPositive,
      rejectedNegative,
      missedNegative: neg.length - rejectedNegative,
      balancedAccuracy: round4((tpr + tnr) / 2),
    }
  }

  const all = [...candidates].sort((a, b) => a - b).map(evalAt)
  const midTarget = (minPositive + maxNegative) / 2
  const ranked = [...all].sort(
    (a, b) =>
      b.balancedAccuracy - a.balancedAccuracy ||
      a.falseRejectPositive - b.falseRejectPositive ||
      Math.abs(a.threshold - midTarget) - Math.abs(b.threshold - midTarget),
  )
  const best = ranked[0]
  const zeroPoint = evalAt(round4(minPositive))

  const sweepLo = Math.max(-4, Math.floor(Math.min(minPositive, maxNegative) - 0.5))
  const sweepHi = Math.min(8, Math.ceil(Math.max(minPositive, maxNegative) + 0.5))
  const sweepMap = new Map<number, ThresholdSweepPoint>()
  for (let t = sweepLo; t <= sweepHi + 1e-6; t += 0.5) {
    const p = evalAt(round4(t))
    sweepMap.set(p.threshold, p)
  }
  // 把两个关键决策点并入表格，保证界面上的每一行都与上方推荐值精确对应
  sweepMap.set(best.threshold, best)
  sweepMap.set(zeroPoint.threshold, zeroPoint)
  const sweep = [...sweepMap.values()].sort((a, b) => a.threshold - b.threshold)

  return {
    minPositive: round4(minPositive),
    maxNegative: round4(maxNegative),
    margin: round4(minPositive - maxNegative),
    suggestedThreshold: best.threshold,
    suggestedBalancedAccuracy: best.balancedAccuracy,
    zeroFalseRejectThreshold: zeroPoint.threshold,
    zeroFalseRejectRejectedNegatives: zeroPoint.rejectedNegative,
    sweep,
  }
}

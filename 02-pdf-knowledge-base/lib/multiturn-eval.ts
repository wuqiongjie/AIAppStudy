/**
 * W4 Day4：多轮检索与查询改写评测。
 *
 * 边界说明：
 * - 评测目标为「改写语义 → 检索命中 → logit 拒答一致性」三段检索侧指标，不调用生成 LLM；
 * - 历史 assistant 内容取本轮 Top-1 真实命中文本前 100 字作为语料摘要（非编造答案），供模型改写理解上文；
 * - 端到端真实生成与引用不漂移由 verify 脚本直接调用 /api/ask 验证。
 */
import {
  extractTopicAnchor,
  MAX_ANCHOR_CHARS,
  rewriteQueryModel,
  rewriteQueryRule,
  type HistoryTurn,
  type RewriteMode,
  type RewriteResult,
} from './session'
import { retrieveOne, type RetrievalMode } from './retrieval'

export interface MultiTurnCaseTurn {
  question: string
  /** none = 应保持原问题不改写；changed = 应补全/改写成不同的独立检索问题 */
  expectRewrite: 'none' | 'changed'
  mustContain?: string[]
  mustContainAny?: string[]
  mustNotContain?: string[]
  docId?: string
  relevantPages?: number[]
  /** 期望被 logit 门槛拒答的负样本轮次 */
  negative?: boolean
  note?: string
}

export interface MultiTurnScenario {
  id: string
  title: string
  category: string
  docIds?: string[]
  turns: MultiTurnCaseTurn[]
}

export interface MultiTurnTurnRow {
  scenarioId: string
  turnIndex: number
  category: string
  question: string
  retrievalQuery: string
  rewriteSource: string
  rewriteReason: string
  fallbackReason?: string
  expectRewrite: 'none' | 'changed'
  isFollowup: boolean
  triggerOk: boolean
  keywordOk: boolean
  semanticOk: boolean
  scoredPage: boolean
  retrievalHit: boolean | null
  top1Logit: number | null
  logitRejected: boolean | null
  expectedNegative: boolean
  refusalConsistent: boolean | null
  /** 语义改写失败但检索页码仍蒙对：用于观察「词汇重叠掩盖改写错误」现象 */
  semanticFailButHit: boolean
  retrieved: { docId: string; page: number; rerankScore?: number }[]
  totalMs: number
}

export interface MultiTurnModeSummary {
  rewriteMode: RewriteMode
  scenarios: number
  totalTurns: number
  followupTurns: number
  triggerAccuracyAll: number
  followupTriggerAccuracy: number
  followupSemanticAccuracy: number
  /** 全量轮次字面未改动率（query === 原问题），仅作对照，不作为语义正确标准 */
  verbatimUnchangedRate: number
  positiveScoredTurns: number
  positiveHitRate: number
  followupScoredTurns: number
  followupHitRate: number
  negativeTurns: number
  negativeLogitRejected: number
  negativeRefusalConsistency: number
  positiveFalseRejects: number
  semanticFailButHitCount: number
  fallbackCount: number
  totalMs: number
  avgTurnMs: number
  rows: MultiTurnTurnRow[]
}

export interface MultiTurnEvalReport {
  retrievalMode: RetrievalMode
  topK: number
  rerankThreshold: number
  modes: MultiTurnModeSummary[]
}

const round4 = (n: number) => Number(n.toFixed(4))
const avg = (arr: number[]) => (arr.length ? round4(arr.reduce((a, b) => a + b, 0) / arr.length) : 0)

function judgeTurn(turn: MultiTurnCaseTurn, question: string, rewrite: RewriteResult) {
  const query = rewrite.query
  const triggerOk = turn.expectRewrite === 'none'
    ? query === question
    : query !== question && rewrite.source !== 'none'
  const mustOk = (turn.mustContain ?? []).every((k) => query.includes(k))
  const anyOk = !turn.mustContainAny || turn.mustContainAny.length === 0 || turn.mustContainAny.some((k) => query.includes(k))
  const notOk = (turn.mustNotContain ?? []).every((k) => !query.includes(k))
  const keywordOk = mustOk && anyOk && notOk
  /**
   * 语义通过口径：
   * - expectRewrite='none'：要求未混入上一轮旧主题等禁用词（keywordOk），允许模型做无损的同义润色/去语气词；
   * - expectRewrite='changed'：要求真正发生改写（query !== 原问题）且所有主题/指代约束满足（keywordOk）。
   * 字面是否逐字相等另由 triggerOk 与 verbatimUnchangedRate 单独呈现。
   */
  const semanticOk = keywordOk && (turn.expectRewrite === 'none' || query !== question)
  return { triggerOk, keywordOk, semanticOk }
}

async function runOneMode(
  cases: MultiTurnScenario[],
  rewriteMode: RewriteMode,
  topK: number,
  retrievalMode: RetrievalMode,
  rerankThreshold: number,
  signal?: AbortSignal,
): Promise<MultiTurnModeSummary> {
  const t0 = Date.now()
  const rows: MultiTurnTurnRow[] = []
  let fallbackCount = 0

  for (const scenario of cases) {
    let history: HistoryTurn[] = []
    for (let tIdx = 0; tIdx < scenario.turns.length; tIdx++) {
      const turn = scenario.turns[tIdx]
      const tStart = Date.now()
      const isFollowup = tIdx > 0
      const docIds = scenario.docIds ?? []

      let rewrite: RewriteResult
      if (rewriteMode === 'none') {
        rewrite = { query: turn.question, source: 'none', reason: '关闭改写基线', usedHistory: 0 }
      } else if (rewriteMode === 'rule' || history.length === 0) {
        rewrite = rewriteMode === 'rule'
          ? rewriteQueryRule(turn.question, history)
          : {
              query: turn.question,
              source: 'none' as const,
              reason: '首轮无历史，原问题直接检索',
              usedHistory: 0,
              anchor: extractTopicAnchor(turn.question).slice(0, MAX_ANCHOR_CHARS),
            }
      } else {
        try {
          rewrite = await rewriteQueryModel(turn.question, history, signal)
        } catch (err) {
          fallbackCount++
          const fb = rewriteQueryRule(turn.question, history)
          rewrite = { ...fb, fallbackReason: err instanceof Error ? err.message : String(err) }
        }
      }

      const judged = judgeTurn(turn, turn.question, rewrite)
      const r = await retrieveOne(rewrite.query, topK, {
        mode: retrievalMode,
        docIds,
        rerankWindow: Math.max(topK, 5),
      })
      const top1Logit = retrievalMode === 'rerank' ? (r.hits[0]?.rerankScore ?? null) : null
      const logitRejected = top1Logit === null ? null : top1Logit < rerankThreshold

      const scoredPage = !turn.negative && Array.isArray(turn.relevantPages) && turn.relevantPages.length > 0
      let retrievalHit: boolean | null = null
      if (scoredPage) {
        retrievalHit = r.hits.some((h) =>
          turn.relevantPages!.includes(h.page) && (turn.docId === undefined || h.docId === turn.docId))
      }
      const expectedNegative = turn.negative === true
      const refusalConsistent = retrievalMode !== 'rerank'
        ? null
        : expectedNegative
          ? logitRejected
          : logitRejected === false

      // 用本轮 Top-1 真实命中文本作为下一轮模型改写可见的上文摘要，避免编造事实答案
      const summaryAnswer = logitRejected
        ? '资料中未提及'
        : r.hits[0]
          ? `依据《${r.hits[0].docName}》第 ${r.hits[0].page} 页资料：${r.hits[0].text.slice(0, 100)}`
          : '资料中未提及'
      history = [
        ...history,
        {
          question: turn.question,
          answer: summaryAnswer,
          rewrittenQuery: rewrite.query,
          topicAnchor: rewrite.anchor ?? extractTopicAnchor(turn.question).slice(0, MAX_ANCHOR_CHARS),
          rejectedByLogit: logitRejected ?? false,
        },
      ]

      rows.push({
        scenarioId: scenario.id,
        turnIndex: tIdx + 1,
        category: scenario.category,
        question: turn.question,
        retrievalQuery: rewrite.query,
        rewriteSource: rewrite.source,
        rewriteReason: rewrite.reason,
        ...(rewrite.fallbackReason ? { fallbackReason: rewrite.fallbackReason } : {}),
        expectRewrite: turn.expectRewrite,
        isFollowup,
        ...judged,
        scoredPage,
        retrievalHit,
        top1Logit: top1Logit === null ? null : Number(top1Logit.toFixed(4)),
        logitRejected,
        expectedNegative,
        refusalConsistent,
        semanticFailButHit: isFollowup && !judged.semanticOk && retrievalHit === true,
        retrieved: r.hits.map((h) => ({ docId: h.docId, page: h.page, rerankScore: h.rerankScore === undefined ? undefined : Number(h.rerankScore.toFixed(3)) })),
        totalMs: Date.now() - tStart,
      })
    }
  }

  const followups = rows.filter((r) => r.isFollowup)
  const scored = rows.filter((r) => r.scoredPage)
  const followupScored = followups.filter((r) => r.scoredPage)
  const negatives = rows.filter((r) => r.expectedNegative)
  const posForRefusal = retrievalMode === 'rerank' ? rows.filter((r) => !r.expectedNegative) : []
  const ms = Date.now() - t0

  return {
    rewriteMode,
    scenarios: cases.length,
    totalTurns: rows.length,
    followupTurns: followups.length,
    triggerAccuracyAll: avg(rows.map((r) => (r.triggerOk ? 1 : 0))),
    followupTriggerAccuracy: avg(followups.map((r) => (r.triggerOk ? 1 : 0))),
    followupSemanticAccuracy: avg(followups.map((r) => (r.semanticOk ? 1 : 0))),
    verbatimUnchangedRate: avg(rows.map((r) => (r.retrievalQuery === r.question ? 1 : 0))),
    positiveScoredTurns: scored.length,
    positiveHitRate: avg(scored.map((r) => (r.retrievalHit ? 1 : 0))),
    followupScoredTurns: followupScored.length,
    followupHitRate: avg(followupScored.map((r) => (r.retrievalHit ? 1 : 0))),
    negativeTurns: negatives.length,
    negativeLogitRejected: negatives.filter((r) => r.logitRejected).length,
    negativeRefusalConsistency: avg(negatives.map((r) => (r.refusalConsistent ? 1 : 0))),
    positiveFalseRejects: posForRefusal.filter((r) => r.logitRejected).length,
    semanticFailButHitCount: rows.filter((r) => r.semanticFailButHit).length,
    fallbackCount,
    totalMs: ms,
    avgTurnMs: Math.round(ms / Math.max(1, rows.length)),
    rows,
  }
}

export async function runMultiTurnEvaluation(options: {
  cases: MultiTurnScenario[]
  rewriteModes: RewriteMode[]
  topK?: number
  retrievalMode?: RetrievalMode
  rerankThreshold?: number
  signal?: AbortSignal
}): Promise<MultiTurnEvalReport> {
  const { cases, rewriteModes, topK = 3, retrievalMode = 'rerank', rerankThreshold = 0, signal } = options
  const modes: MultiTurnModeSummary[] = []
  // 各模式串行执行：避免本地 ONNX 重排并发争抢 CPU 导致耗时与结果波动
  for (const rm of rewriteModes) {
    modes.push(await runOneMode(cases, rm, topK, retrievalMode, rerankThreshold, signal))
  }
  return { retrievalMode, topK, rerankThreshold, modes }
}

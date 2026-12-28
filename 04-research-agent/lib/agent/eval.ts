/** W5 Day1：Agent 端到端评测器（检索证据、引用、拒答、步数与成本） */
import fs from 'node:fs'
import path from 'node:path'
import { runAgent } from './react'
import type { AgentToolset } from './tools'
import type { EvalCase, EvalCaseResult, EvalSummary } from './types'

const REFUSAL_PATTERN =
  /资料中未提及|资料不足|未提供|没有相关|无法回答|未提及|不足以支撑|不包含|不能组合推断|没有证据说明|无法确定|缺少上下文/

export function loadEvalCases(): EvalCase[] {
  const file = path.join(process.cwd(), 'data', 'agent-eval-set.json')
  return JSON.parse(fs.readFileSync(file, 'utf8')) as EvalCase[]
}

/**
 * 拒答判定分口径：
 * - 正样本：只有「含拒答措辞且零引用」才算整题拒答；局部缺项说明（如 A04 中部分参数未提及）不算；
 * - 负样本：出现明确拒答措辞即算拒答，允许引用各自文档解释「为什么不能组合」，避免把规范的拒答+证据说明误判为放行。
 */
export function isRefusal(answer: string, expect: 'answer' | 'refuse', refs: string[]): boolean {
  const hasRefusalText = REFUSAL_PATTERN.test(answer)
  return expect === 'refuse' ? hasRefusalText : hasRefusalText && refs.length === 0
}

export async function evaluateAgent(options: {
  mode: 'react' | 'single'
  toolset?: AgentToolset
  ids?: string[]
  maxSteps?: number
}): Promise<EvalSummary> {
  const cases = loadEvalCases()
  const selected = options.ids?.length ? cases.filter((c) => options.ids!.includes(c.id)) : cases
  const results: EvalCaseResult[] = []

  for (const c of selected.slice(0, 30)) {
    const run = await runAgent({ question: c.question, mode: options.mode, toolset: options.toolset, maxSteps: options.maxSteps })
    const answer = run.answer
    const citedRefs = run.refs
    const toolNames = run.steps.flatMap((s) => s.toolResults.map((t) => t.name))
    const evidenceRefs = run.steps.flatMap((s) => s.toolResults.flatMap((t) => t.refs))
    const refused = isRefusal(answer, c.expect, citedRefs)
    const expectedDocHit = !c.preferredDocId
      ? true
      : evidenceRefs.some((r) => r.startsWith(`${c.preferredDocId}#`)) || citedRefs.some((r) => r.startsWith(`${c.preferredDocId}#`))

    const keywordHit = !c.keywords?.length || c.keywords.some((k) => answer.includes(k))
    const numberHit = !c.expectedNumbers?.length || c.expectedNumbers.every((n) => answer.includes(String(n)))
    const usedMetricsTool = run.steps.some((s) => s.toolResults.some((t) => t.name === 'compare_document_metrics'))
    const pass =
      c.expect === 'answer'
        ? !refused && keywordHit && numberHit &&
          (c.category === 'numeric_compare' ? usedMetricsTool : citedRefs.length > 0)
        : refused

    results.push({
      id: c.id,
      question: c.question,
      expect: c.expect,
      category: c.category,
      pass,
      refused,
      citedRefs,
      expectedDocHit,
      keywordHit,
      numberHit,
      ...(c.expectedNumbers ? { expectedNumbers: c.expectedNumbers } : {}),
      usedMetricsTool,
      toolCallsCount: run.toolCallsCount,
      toolNames,
      steps: run.steps.length,
      elapsedMs: run.elapsedMs,
      totalTokens: run.usage.totalTokens,
      answerPreview: answer.slice(0, 180),
    })
  }

  const n = results.length || 1
  const positives = results.filter((r) => r.expect === 'answer')
  const negatives = results.filter((r) => r.expect === 'refuse')
  const p = positives.length || 1
  const q = negatives.length || 1
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)

  return {
    mode: options.mode,
    total: results.length,
    positiveCount: positives.length,
    negativeCount: negatives.length,
    toolCallRate: avg(results.map((r) => (r.toolCallsCount > 0 ? 1 : 0))),
    avgSteps: avg(results.map((r) => r.steps)),
    avgToolCalls: avg(results.map((r) => r.toolCallsCount)),
    positiveAnswerRate: positives.filter((r) => !r.refused).length / p,
    positiveCitationRate: positives.filter((r) => r.citedRefs.length > 0).length / p,
    positiveKeywordRate: positives.filter((r) => r.keywordHit).length / p,
    positiveDocScopeRate: positives.filter((r) => r.expectedDocHit).length / p,
    negativeRefusalRate: negatives.filter((r) => r.refused).length / q,
    overallAccuracy: results.filter((r) => r.pass).length / n,
    avgLatencyMs: avg(results.map((r) => r.elapsedMs)),
    totalTokens: results.reduce((a, r) => a + r.totalTokens, 0),
    cases: results,
  }
}

/**
 * W5 Day3：多轮会话评测器（无记忆基线 vs 会话记忆 + 指代消解）。
 * 同一评测集、同一工具集与模型，唯一变量是是否注入 SessionState；
 * 分项记录语义改写率、压缩次数、拒答一致性与 token 成本。
 */
import fs from 'node:fs'
import path from 'node:path'
import { isRefusal } from './eval'
import { createSession } from './memory'
import { runAgent } from './react'
import type { AgentToolset } from './tools'

export interface MultiTurnCase {
  id: string
  name: string
  turns: {
    question: string
    expect: 'answer' | 'refuse'
    category: string
    keywords?: string[]
    preferredDocId?: string
    expectedNumbers?: number[]
    requiresRewrite?: boolean
    expectNoRewrite?: boolean
  }[]
}

export interface MultiTurnTurnResult {
  turnIndex: number
  question: string
  rewrittenQuestion: string
  changed: boolean
  usedHistory: boolean
  expect: 'answer' | 'refuse'
  category: string
  pass: boolean
  refused: boolean
  keywordHit: boolean
  numberHit: boolean
  expectedDocHit: boolean
  compactionCount: number
  steps: number
  toolCallsCount: number
  elapsedMs: number
  totalTokens: number
  rewriteTokens: number
  recoveryActions: string[]
  answerPreview: string
}

export interface MultiTurnScenarioResult {
  id: string
  name: string
  turns: MultiTurnTurnResult[]
  pass: boolean
  rewrittenCount: number
  compactionCount: number
  totalTokens: number
}

export interface MultiTurnSummary {
  route: 'memory' | 'stateless'
  totalTurns: number
  turnAccuracy: number
  scenarioAccuracy: number
  refusalRate: number
  rewriteRate: number
  requiredRewriteHitRate: number
  noRewriteRespectRate: number
  compactionScenarios: number
  avgSteps: number
  avgLatencyMs: number
  totalTokens: number
  rewriteTokens: number
  recoveries: number
  scenarios: MultiTurnScenarioResult[]
}

export function loadMultiTurnCases(): MultiTurnCase[] {
  const file = path.join(process.cwd(), 'data', 'multi-turn-eval.json')
  return JSON.parse(fs.readFileSync(file, 'utf8')) as MultiTurnCase[]
}

export async function evaluateMultiTurn(options: {
  route: 'memory' | 'stateless'
  ids?: string[]
  toolset?: AgentToolset
}): Promise<MultiTurnSummary> {
  const cases = loadMultiTurnCases()
  const ids = options.ids
  const selected = ids?.length ? cases.filter((c) => ids.includes(c.id)) : cases
  const toolset = options.toolset ?? 'triple'
  const scenarios: MultiTurnScenarioResult[] = []

  for (const scenario of selected) {
    const session = options.route === 'memory' ? createSession(`eval-${scenario.id}-${Date.now().toString(36)}`) : undefined
    const turns: MultiTurnTurnResult[] = []
    for (let i = 0; i < scenario.turns.length; i++) {
      const t = scenario.turns[i]
      const run = await runAgent({ question: t.question, toolset, maxSteps: 4, sessionState: session })
      const answer = run.answer
      const citedRefs = run.refs
      const evidenceRefs = run.steps.flatMap((s) => s.toolResults.flatMap((r) => r.refs))
      const refused = isRefusal(answer, t.expect, citedRefs)
      const keywordHit = !t.keywords?.length || t.keywords.some((k) => answer.includes(k))
      const numberHit = !t.expectedNumbers?.length || t.expectedNumbers.every((n) => answer.includes(String(n)))
      const expectedDocHit = !t.preferredDocId
        ? true
        : evidenceRefs.some((r) => r.startsWith(`${t.preferredDocId}#`)) || citedRefs.some((r) => r.startsWith(`${t.preferredDocId}#`))
      const pass = t.expect === 'answer'
        ? !refused && keywordHit && numberHit && (t.category === 'numeric_compare' ? run.toolCallsCount > 0 : citedRefs.length > 0)
        : refused
      turns.push({
        turnIndex: i + 1,
        question: t.question,
        rewrittenQuestion: run.memory?.rewrittenQuestion ?? t.question,
        changed: run.memory?.usedHistory ?? false,
        usedHistory: run.memory?.usedHistory ?? false,
        expect: t.expect,
        category: t.category,
        pass,
        refused,
        keywordHit,
        numberHit,
        expectedDocHit,
        compactionCount: run.memory?.compactionCount ?? 0,
        steps: run.steps.length,
        toolCallsCount: run.toolCallsCount,
        elapsedMs: run.elapsedMs,
        totalTokens: run.usage.totalTokens,
        rewriteTokens: run.memory?.rewriteTokens ?? 0,
        recoveryActions: run.recoveries.map((r) => r.action).filter((a) => a !== 'none'),
        answerPreview: answer.slice(0, 180),
      })
    }
    scenarios.push({
      id: scenario.id,
      name: scenario.name,
      turns,
      pass: turns.every((t) => t.pass),
      rewrittenCount: turns.filter((t) => t.changed).length,
      compactionCount: turns.at(-1)?.compactionCount ?? 0,
      totalTokens: turns.reduce((a, t) => a + t.totalTokens, 0),
    })
  }

  const allTurns = scenarios.flatMap((s) => s.turns)
  const allCases = selected.flatMap((s) => s.turns)
  const n = allTurns.length || 1
  const negatives = allTurns.filter((t) => t.expect === 'refuse')
  const required = allTurns.filter((_, i) => allCases[i]?.requiresRewrite)
  const noRewrite = allTurns.filter((_, i) => allCases[i]?.expectNoRewrite)
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)

  return {
    route: options.route,
    totalTurns: allTurns.length,
    turnAccuracy: allTurns.filter((t) => t.pass).length / n,
    scenarioAccuracy: scenarios.filter((s) => s.pass).length / (scenarios.length || 1),
    refusalRate: negatives.filter((t) => t.refused).length / (negatives.length || 1),
    rewriteRate: allTurns.filter((t) => t.changed).length / n,
    requiredRewriteHitRate: required.filter((t) => t.changed).length / (required.length || 1),
    noRewriteRespectRate: noRewrite.filter((t) => !t.changed).length / (noRewrite.length || 1),
    compactionScenarios: scenarios.filter((s) => s.compactionCount > 0).length,
    avgSteps: avg(allTurns.map((t) => t.steps)),
    avgLatencyMs: avg(allTurns.map((t) => t.elapsedMs)),
    totalTokens: allTurns.reduce((a, t) => a + t.totalTokens, 0),
    rewriteTokens: allTurns.reduce((a, t) => a + t.rewriteTokens, 0),
    recoveries: allTurns.reduce((a, t) => a + t.recoveryActions.length, 0),
    scenarios,
  }
}

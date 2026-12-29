import { NextResponse } from 'next/server'
import { authorizeAndConsume, quotaSnapshot, recordTokens } from '@/lib/agent/quota'
import { createSession, sanitizeSessionId } from '@/lib/agent/memory'
import { loadCheckpoint, sanitizeRunId } from '@/lib/agent/checkpoint'
import { runAgent } from '@/lib/agent/react'
import { loadToolSpecs, type AgentToolset } from '@/lib/agent/tools'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function parseToolset(value: unknown): AgentToolset | undefined {
  return value === 'triple' || value === 'dual' || value === 'single' ? value : undefined
}

export async function GET(request: Request) {
  const bundle = await loadToolSpecs('react')
  const clientId = (request.headers.get('x-client-id') ?? '').trim() || 'local-demo'
  return NextResponse.json({
    upstreamHealthy: bundle.upstreamHealthy,
    upstreamError: bundle.upstreamError,
    tools: bundle.specs,
    sources: bundle.sources,
    quota: quotaSnapshot(clientId),
  })
}

export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: '请求体须为 JSON 对象' }, { status: 400 })
  }
  const runId = typeof body.runId === 'string' && body.runId.trim() ? sanitizeRunId(body.runId) : undefined
  const question = typeof body.question === 'string' ? body.question.trim() : ''
  if (!runId && !question) return NextResponse.json({ error: 'question 不能为空（恢复检查点时可用 runId 代替）' }, { status: 400 })
  if (question.length > 800) return NextResponse.json({ error: 'question 不能超过 800 字' }, { status: 400 })
  const mode = body.mode === 'single' ? 'single' : 'react'
  const toolset = parseToolset(body.toolset)
  const maxSteps = typeof body.maxSteps === 'number' && Number.isFinite(body.maxSteps) ? body.maxSteps : undefined
  const sessionId = body.sessionId ? sanitizeSessionId(body.sessionId) : undefined
  const approvalMode = body.approvalMode === 'bypass' ? 'bypass' : 'enforce'

  const auth = authorizeAndConsume(request)
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error, quota: auth.quota }, { status: auth.status })
  }

  // 恢复时只把「新增 token」计入当日累计，避免暂停前后双记
  const before = runId ? loadCheckpoint(runId, auth.clientId) : null
  const session = sessionId ? createSession(`${auth.clientId}__${sessionId}`) : undefined
  // 仅本机学习验收开启故障注入；生产环境恒为 undefined
  const injectBody = body.faultInject as Record<string, unknown> | undefined
  const injectMode =
    injectBody?.mode === 'transient_once' || injectBody?.mode === 'persistent_transient' ||
    injectBody?.mode === 'param_error' || injectBody?.mode === 'evidence_injection'
      ? injectBody.mode
      : undefined
  const allowInject = process.env.AGENT_ENABLE_FAULT_INJECT === '1'
  const faultInject =
    allowInject && (injectMode === 'transient_once' || injectMode === 'persistent_transient' || injectMode === 'param_error')
      ? {
          mode: injectMode as 'transient_once' | 'persistent_transient' | 'param_error',
          toolName: typeof injectBody?.toolName === 'string' ? injectBody.toolName : undefined,
          attempts: new Map<string, number>(),
        }
      : undefined
  const evidenceInjection =
    allowInject && injectMode === 'evidence_injection' && typeof injectBody?.text === 'string'
      ? injectBody.text.slice(0, 600)
      : undefined

  const result = await runAgent({
    question, mode, toolset, maxSteps, sessionState: session,
    clientId: auth.clientId, runId, approvalMode,
    ...(faultInject ? { faultInject } : {}),
    ...(evidenceInjection ? { evidenceInjection } : {}),
  })
  recordTokens(auth.clientId, Math.max(0, result.usage.totalTokens - (before?.usage.totalTokens ?? 0)))

  return NextResponse.json(
    { ...result, quota: auth.quota },
    {
      status: result.ok || result.stopReason === 'awaiting_approval' ? 200 : 502,
      headers: {
        'X-Agent-Mode': mode,
        'X-Agent-Run-Id': result.checkpoint?.runId ?? '',
        'X-RateLimit-Remaining-Minute': String(auth.quota.remainingMinute),
        'X-RateLimit-Remaining-Day': String(auth.quota.remainingDaily),
      },
    },
  )
}

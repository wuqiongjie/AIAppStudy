/**
 * W5 Day4：持久化检查点与人工审批决策接口。
 * GET    ?runId=xxx  单个检查点详情（含待审批请求）；不带 runId 列出当前 clientId 的检查点
 * POST   { runId, callId, decision, args?, reason? }  提交审批决策并更新检查点
 * DELETE ?runId=xxx  删除检查点
 */
import { NextResponse } from 'next/server'
import { authorizeRequest } from '@/lib/agent/quota'
import {
  applyDecisionToCheckpoint,
  cleanExpiredCheckpoints,
  deleteCheckpoint,
  listCheckpoints,
  loadCheckpoint,
  sanitizeRunId,
  saveCheckpoint,
  summarizeCheckpoint,
} from '@/lib/agent/checkpoint'
import { validateDecision } from '@/lib/agent/approval'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  const auth = authorizeRequest(request)
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status })
  cleanExpiredCheckpoints()
  const url = new URL(request.url)
  const runId = url.searchParams.get('runId')
  if (runId) {
    const snap = loadCheckpoint(sanitizeRunId(runId), auth.clientId)
    if (!snap) return NextResponse.json({ error: '检查点不存在、已过期或不属于当前 clientId' }, { status: 404 })
    return NextResponse.json({ checkpoint: summarizeCheckpoint(snap), pendingApprovals: snap.pendingApprovals, snapshot: snap })
  }
  return NextResponse.json({ checkpoints: listCheckpoints(auth.clientId) })
}

export async function POST(request: Request) {
  const auth = authorizeRequest(request)
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: '请求体须为 JSON 对象' }, { status: 400 })
  }
  const runId = typeof body.runId === 'string' ? sanitizeRunId(body.runId) : ''
  if (!runId) return NextResponse.json({ error: 'runId 不能为空' }, { status: 400 })
  const snap = loadCheckpoint(runId, auth.clientId)
  if (!snap) return NextResponse.json({ error: '检查点不存在、已过期或不属于当前 clientId' }, { status: 404 })
  if (snap.status !== 'awaiting_approval') {
    return NextResponse.json({ error: `检查点当前状态为 ${snap.status}，不接受审批决策` }, { status: 409 })
  }
  const decision = validateDecision(body)
  if ('error' in decision) return NextResponse.json({ error: decision.error }, { status: 400 })
  if (!snap.pendingApprovals.some((p) => p.callId === decision.callId)) {
    return NextResponse.json({ error: `待审批列表中不存在 callId=${decision.callId}` }, { status: 400 })
  }
  const updated = applyDecisionToCheckpoint(snap, decision)
  saveCheckpoint(updated)
  return NextResponse.json({
    ok: true,
    checkpoint: summarizeCheckpoint(updated),
    pendingApprovals: updated.pendingApprovals,
    approvals: updated.approvals,
  })
}

export async function DELETE(request: Request) {
  const auth = authorizeRequest(request)
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const runId = new URL(request.url).searchParams.get('runId')
  if (!runId) return NextResponse.json({ error: 'runId 不能为空' }, { status: 400 })
  const removed = deleteCheckpoint(sanitizeRunId(runId), auth.clientId)
  return NextResponse.json({ ok: removed })
}

/**
 * W5 Day4：持久化检查点（文件态，模拟 LangGraph checkpointer 的持久化与断点续跑）。
 *
 * 语义：在「执行前审批闸门」暂停时，把模型消息、已完成步骤、usage、重复调用指纹、
 * 恢复状态与待审批请求完整落盘；恢复时从快照直接续跑，不重放已完成的步骤与工具，
 * 从而实现「不重复计费、不重复打上游」的 Human-in-the-Loop 恢复。
 *
 * 边界：单机文件态仅用于本机学习与演示；多实例部署须换数据库/Redis，
 * 且 key 必须绑定真实用户身份而非可伪造的 clientId。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { AgentToolset } from './tools'
import type {
  AgentMessage,
  AgentRunResult,
  AgentStateName,
  AgentStepTrace,
  ApprovalDecision,
  ApprovalRequest,
  ApprovalTrace,
  CheckpointStatus,
  CheckpointSummary,
  OpenAIToolCall,
  RecoveryTrace,
} from './types'

export const CHECKPOINT_VERSION = 1
export const CHECKPOINT_TTL_MS = 2 * 3600 * 1000

const CHECKPOINT_DIR = path.join(process.cwd(), 'data', 'checkpoints')

export interface CheckpointRewriteState {
  rewritten: string
  changed: boolean
  usedHistory: boolean
  resolved: string[]
  skippedReason?: string
  llmTokens: number
  latencyMs: number
}

export interface CheckpointRecoveryState {
  paramCorrections: [string, number][]
  consecutiveFailures: number
  circuitOpenUntil: number
  traces: RecoveryTrace[]
}

export interface CheckpointSnapshot {
  version: typeof CHECKPOINT_VERSION
  runId: string
  clientId: string
  status: CheckpointStatus
  question: string
  effectiveQuestion: string
  mode: 'react' | 'single'
  toolset: AgentToolset
  maxSteps: number
  approvalMode: 'enforce' | 'bypass'
  sessionId?: string
  specs: { name: string; source: string }[]
  states: AgentStateName[]
  messages: AgentMessage[]
  steps: AgentStepTrace[]
  usage: { promptTokens: number; completionTokens: number; totalTokens: number }
  toolCallsCount: number
  seenCalls: string[]
  forcedToolReminderUsed: boolean
  memCtxHasHistory: boolean
  rewrite: CheckpointRewriteState
  recoveryState: CheckpointRecoveryState
  /** 暂停时已完成的模型决策（恢复时直接执行工具，不重新调用模型） */
  pendingStep?: {
    step: number
    finishReason: string
    latencyMs: number
    usage: { promptTokens: number; completionTokens: number; totalTokens: number }
    toolCalls: OpenAIToolCall[]
  }
  pendingApprovals: ApprovalRequest[]
  approvalDecisions: ApprovalDecision[]
  approvals: ApprovalTrace[]
  resumeCount: number
  checkpointSeq: number
  answer: string
  stopReason?: AgentRunResult['stopReason']
  error?: string
  createdAt: number
  updatedAt: number
}

export function sanitizeRunId(value: string): string {
  const clean = String(value ?? '').trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80)
  return clean || `run-${Date.now().toString(36)}`
}

function safeHash(value: string): string {
  // 避免 clientId / runId 中的特殊字符造成路径穿越，同时保持文件名可读且可定位
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 16)
}

function filePath(runId: string, clientId: string): string {
  const prefix = sanitizeRunId(clientId).slice(0, 32)
  const id = sanitizeRunId(runId)
  return path.join(CHECKPOINT_DIR, `${prefix}__${id}__${safeHash(`${clientId}::${runId}`)}.json`)
}

export function summarizeCheckpoint(s: CheckpointSnapshot): CheckpointSummary {
  return {
    runId: s.runId,
    status: s.status,
    resumeCount: s.resumeCount,
    updatedAt: s.updatedAt,
    pendingCount: s.pendingApprovals.length,
    approvals: s.approvals,
  }
}

/** 原子写：先写同目录临时文件再 rename，避免进程中断留下半截 JSON */
export function saveCheckpoint(snapshot: CheckpointSnapshot): void {
  fs.mkdirSync(CHECKPOINT_DIR, { recursive: true })
  const target = filePath(snapshot.runId, snapshot.clientId)
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2), 'utf8')
  fs.renameSync(tmp, target)
}

export function loadCheckpoint(runId: string, clientId: string): CheckpointSnapshot | null {
  const target = filePath(runId, clientId)
  if (!fs.existsSync(target)) return null
  try {
    const data = JSON.parse(fs.readFileSync(target, 'utf8')) as CheckpointSnapshot
    if (data.version !== CHECKPOINT_VERSION) return null
    if (data.clientId !== clientId || data.runId !== sanitizeRunId(runId)) return null
    if (Date.now() - data.updatedAt > CHECKPOINT_TTL_MS) {
      fs.unlinkSync(target)
      return null
    }
    return data
  } catch {
    return null
  }
}

export function listCheckpoints(clientId: string): CheckpointSummary[] {
  if (!fs.existsSync(CHECKPOINT_DIR)) return []
  const prefix = `${sanitizeRunId(clientId).slice(0, 32)}__`
  const out: CheckpointSnapshot[] = []
  for (const name of fs.readdirSync(CHECKPOINT_DIR)) {
    if (!name.startsWith(prefix) || !name.endsWith('.json')) continue
    try {
      const data = JSON.parse(fs.readFileSync(path.join(CHECKPOINT_DIR, name), 'utf8')) as CheckpointSnapshot
      if (data.version === CHECKPOINT_VERSION && data.clientId === clientId && Date.now() - data.updatedAt <= CHECKPOINT_TTL_MS) {
        out.push(data)
      }
    } catch { /* 忽略损坏文件 */ }
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt).map(summarizeCheckpoint)
}

export function deleteCheckpoint(runId: string, clientId: string): boolean {
  const target = filePath(runId, clientId)
  if (!fs.existsSync(target)) return false
  fs.unlinkSync(target)
  return true
}

export function cleanExpiredCheckpoints(now = Date.now()): number {
  if (!fs.existsSync(CHECKPOINT_DIR)) return 0
  let removed = 0
  for (const name of fs.readdirSync(CHECKPOINT_DIR)) {
    if (!name.endsWith('.json')) continue
    const full = path.join(CHECKPOINT_DIR, name)
    try {
      const data = JSON.parse(fs.readFileSync(full, 'utf8')) as CheckpointSnapshot
      if (now - data.updatedAt > CHECKPOINT_TTL_MS) {
        fs.unlinkSync(full)
        removed++
      }
    } catch {
      fs.unlinkSync(full)
      removed++
    }
  }
  return removed
}

export function newRunId(): string {
  return `run-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`
}

/** 把审批决策写入检查点的待办 / 历史，返回新快照 */
export function applyDecisionToCheckpoint(
  snapshot: CheckpointSnapshot,
  decision: ApprovalDecision,
): CheckpointSnapshot {
  const pending = [...snapshot.pendingApprovals]
  const idx = pending.findIndex((p) => p.callId === decision.callId)
  if (idx < 0) return snapshot
  const request = pending.splice(idx, 1)[0]
  const finalArgs = decision.decision === 'modify' && decision.args ? decision.args : request.args
  const trace: ApprovalTrace = {
    ...request,
    decision: decision.decision,
    finalArgs,
    ...(decision.reason ? { reason: decision.reason } : {}),
    modified: decision.decision === 'modify',
    decidedAt: decision.decidedAt,
  }
  return {
    ...snapshot,
    pendingApprovals: pending,
    approvalDecisions: [...snapshot.approvalDecisions.filter((d) => d.callId !== decision.callId), decision],
    approvals: [...snapshot.approvals.filter((a) => a.callId !== decision.callId), trace],
    status: pending.length === 0 ? 'running' : 'awaiting_approval',
    updatedAt: Date.now(),
  }
}

/** 供模型侧使用的工具调用参数覆写（modify 决策） */
export function rewriteToolCallArgs(call: OpenAIToolCall, args: Record<string, unknown>): OpenAIToolCall {
  return {
    ...call,
    function: { ...call.function, arguments: JSON.stringify(args) },
  }
}

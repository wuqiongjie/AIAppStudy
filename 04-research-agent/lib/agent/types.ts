/** W5 Day1：Agent 编排层共享类型。工具契约与项目② OpenAI tools 数组保持一致。 */

export interface AgentToolSpec {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export interface OpenAIToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export interface AgentMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  name?: string
  tool_call_id?: string
  tool_calls?: OpenAIToolCall[]
}

export interface ToolExecutionRecord {
  toolCallId: string
  name: string
  args: Record<string, unknown>
  ok: boolean
  retryable: boolean
  error?: string
  rejected?: boolean
  rejectionReason?: string
  evidenceCount?: number
  refs: string[]
  /** 供模型消费的裁剪版内容（避免长证据撑爆上下文） */
  modelContent: string
  latencyMs: number
  source: 'remote-kb' | 'local-kb-index' | 'local-kb-metrics' | 'guard'
  /** W5 Day3：恢复策略追踪 */
  attempts?: number
  recovered?: boolean
  recoveryAction?: 'none' | 'retry_transient' | 'self_correct_param' | 'circuit_open' | 'degrade'
}

export interface AgentStepTrace {
  step: number
  modelLatencyMs: number
  finishReason: string
  toolCalls: OpenAIToolCall[]
  toolResults: ToolExecutionRecord[]
  usage: { promptTokens: number; completionTokens: number; totalTokens: number }
}

export interface AgentRunResult {
  ok: boolean
  answer: string
  stopReason: 'final_answer' | 'max_steps' | 'fatal_tool_error' | 'aborted'
  steps: AgentStepTrace[]
  toolCallsCount: number
  refs: string[]
  usage: { promptTokens: number; completionTokens: number; totalTokens: number }
  elapsedMs: number
  mode: 'react' | 'single'
  specs: { name: string; source: string }[]
  /** W5 Day3：显式状态机流转轨迹 */
  states: AgentStateName[]
  /** W5 Day3：会话记忆与改写快照 */
  memory?: {
    sessionId: string
    totalTurns: number
    compactionCount: number
    estimatedChars: number
    hasHistory: boolean
    rewrittenQuestion: string
    usedHistory: boolean
    resolved: string[]
    skippedReason?: string
    rewriteTokens: number
    rewriteLatencyMs: number
  }
  /** W5 Day3：恢复动作明细 */
  recoveries: RecoveryTrace[]
  error?: string
}

export type AgentStateName =
  | 'LOAD_TOOLS'
  | 'REWRITE_QUERY'
  | 'DECIDE'
  | 'EXECUTE_TOOLS'
  | 'RECOVER'
  | 'FINALIZE'
  | 'ABORT'

export interface RecoveryTrace {
  toolCallId: string
  toolName: string
  category: 'none' | 'retryable_param' | 'transient' | 'fatal' | 'guard'
  action: 'none' | 'retry_transient' | 'self_correct_param' | 'circuit_open' | 'degrade'
  attempts: number
  recovered: boolean
  detail?: string
}

export interface QuotaState {
  clientId: string
  authMode: 'key' | 'open'
  limitPerMinute: number
  remainingMinute: number
  dailyLimit: number
  remainingDaily: number
  maxSteps: number
  usedTokensToday: number
}

export interface EvalCase {
  id: string
  question: string
  expect: 'answer' | 'refuse'
  category: 'single_doc' | 'scoped' | 'cross_doc' | 'numeric_compare' | 'out_of_scope' | 'cross_trap'
  keywords?: string[]
  preferredDocId?: string
  /** 数值型评测用：期望回答中出现的精确数字 */
  expectedNumbers?: number[]
}

export interface EvalCaseResult {
  id: string
  question: string
  expect: 'answer' | 'refuse'
  category: EvalCase['category']
  pass: boolean
  refused: boolean
  citedRefs: string[]
  expectedDocHit: boolean
  keywordHit: boolean
  numberHit: boolean
  expectedNumbers?: number[]
  usedMetricsTool: boolean
  toolCallsCount: number
  toolNames: string[]
  steps: number
  elapsedMs: number
  totalTokens: number
  answerPreview: string
}

export interface EvalSummary {
  mode: 'react' | 'single'
  total: number
  positiveCount: number
  negativeCount: number
  toolCallRate: number
  avgSteps: number
  avgToolCalls: number
  positiveAnswerRate: number
  positiveCitationRate: number
  positiveKeywordRate: number
  positiveDocScopeRate: number
  negativeRefusalRate: number
  overallAccuracy: number
  avgLatencyMs: number
  totalTokens: number
  cases: EvalCaseResult[]
}

/** W5 Day2：SSE 流式事件，用于前端实时展示推理与工具进度 */
export type AgentStreamEvent =
  | { type: 'status'; phase: 'loading_tools'; message: string; atMs: number }
  | { type: 'state'; from: AgentStateName | null; to: AgentStateName; reason: string; atMs: number }
  | { type: 'memory'; phase: 'history' | 'rewrite' | 'compaction'; detail: string; atMs: number }
  | { type: 'step_start'; step: number; atMs: number }
  | { type: 'model_delta'; step: number; text: string; atMs: number }
  | { type: 'tool_call'; step: number; callId: string; name: string; args: Record<string, unknown>; atMs: number }
  | { type: 'recovery'; trace: RecoveryTrace; atMs: number }
  | { type: 'tool_result'; step: number; callId: string; record: ToolExecutionRecord; atMs: number }
  | { type: 'step_end'; step: number; finishReason: string; modelLatencyMs: number; usage: { promptTokens: number; completionTokens: number; totalTokens: number }; atMs: number }
  | { type: 'done'; result: AgentRunResult & { quota?: QuotaState }; atMs: number }
  | { type: 'error'; error: string; atMs: number }


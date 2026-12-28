/**
 * W5 Day3：工具失败恢复策略（错误分类 + 有界重试 + 参数自修正上限 + 熔断降级）。
 *
 * 与 Day1 的「400 回填自修正 / 5xx 终止」相比，Day3 补齐三件事：
 * 1. 区分「瞬时故障」（5xx / 网络 / 超时）与「不可恢复故障」（鉴权 / 未知工具），前者做有界退避重试；
 * 2. 给参数自修正设置次数上限，避免模型在错误参数上反复震荡耗尽步数；
 * 3. 连续失败触发短暂熔断，直接降级返回可恢复提示而不是继续打上游。
 */
import type { OpenAIToolCall, RecoveryTrace, ToolExecutionRecord } from './types'
import type { ToolExecution } from './tools'

export type FailureCategory = RecoveryTrace['category']
export type RecoveryAction = RecoveryTrace['action']

export interface RecoveryPolicy {
  maxTransientRetries: number
  retryBaseDelayMs: number
  maxParamCorrectionsPerTool: number
  consecutiveFailuresToOpen: number
  circuitOpenMs: number
}

export const DEFAULT_RECOVERY_POLICY: RecoveryPolicy = {
  maxTransientRetries: 1,
  retryBaseDelayMs: 300,
  maxParamCorrectionsPerTool: 2,
  consecutiveFailuresToOpen: 3,
  circuitOpenMs: 30_000,
}

export interface RecoveryState {
  paramCorrections: Map<string, number>
  consecutiveFailures: number
  circuitOpenUntil: number
  traces: RecoveryTrace[]
}

export function createRecoveryState(): RecoveryState {
  return { paramCorrections: new Map(), consecutiveFailures: 0, circuitOpenUntil: 0, traces: [] }
}

const TRANSIENT_PATTERN = /HTTP 5\d\d|不可达|timeout|超时|ECONNRESET|fetch failed|网络/i
const PARAM_PATTERN = /参数|metric 无效|docIds|未知 docId|400|请先调用/i

export function classifyFailure(execution: ToolExecution, retryableOverride?: boolean): FailureCategory {
  if (execution.ok) return 'none'
  if (retryableOverride === false) return 'fatal'
  if (execution.record.source === 'guard') return 'guard'
  if (execution.retryable || PARAM_PATTERN.test(execution.record.error ?? '')) return 'retryable_param'
  if (TRANSIENT_PATTERN.test(execution.record.error ?? '')) return 'transient'
  return 'fatal'
}

function annotate(
  execution: ToolExecution,
  patch: Partial<ToolExecutionRecord> & { recoveryAction?: RecoveryAction },
): ToolExecution {
  const { recoveryAction, ...recordPatch } = patch
  return {
    ...execution,
    record: { ...execution.record, ...recordPatch, ...(recoveryAction ? { recoveryAction } : {}) },
  }
}

function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('已中止')); return }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = () => { clearTimeout(timer); reject(new Error('已中止')) }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export interface RecoveryOptions {
  state: RecoveryState
  policy?: RecoveryPolicy
  signal?: AbortSignal
  onRecovery?: (trace: RecoveryTrace) => void
  /** 仅用于测试注入确定性故障；HTTP 路由不透传 */
  faultInject?: {
    toolName?: string
    mode: 'transient_once' | 'persistent_transient' | 'param_error'
    attempts: Map<string, number>
  }
}

function makeFaultExecution(call: OpenAIToolCall, attempts: number, mode: 'transient_once' | 'persistent_transient' | 'param_error'): ToolExecution {
  const retryable = mode === 'param_error'
  const error = mode === 'param_error'
    ? '参数校验失败（注入）：docIds 无效，请先调用 list_knowledge_documents'
    : '工具服务暂时不可用（注入）：HTTP 503'
  const payload = { ok: false, error, retryable }
  const record: ToolExecutionRecord = {
    toolCallId: call.id,
    name: call.function.name,
    args: {},
    ok: false,
    retryable,
    error,
    refs: [],
    modelContent: JSON.stringify(payload),
    latencyMs: 1,
    source: 'guard',
    attempts,
  }
  return { ok: false, retryable, record, toolMessage: { role: 'tool', tool_call_id: call.id, name: call.function.name, content: JSON.stringify(payload) } }
}

/** 执行单次工具调用并按策略恢复，输出带 attempts / recoveryAction 的执行记录 */
export async function executeWithRecovery(
  call: OpenAIToolCall,
  executor: (call: OpenAIToolCall) => Promise<ToolExecution>,
  options: RecoveryOptions,
): Promise<ToolExecution> {
  const policy = options.policy ?? DEFAULT_RECOVERY_POLICY
  const state = options.state
  const name = call.function.name
  const inject = options.faultInject?.toolName && options.faultInject.toolName === name ? options.faultInject : undefined
  const injectKey = `${call.id}:${name}`

  const trace = (category: FailureCategory, action: RecoveryAction, attempts: number, recovered: boolean, detail?: string): RecoveryTrace => {
    const t: RecoveryTrace = { toolCallId: call.id, toolName: name, category, action, attempts, recovered, ...(detail ? { detail } : {}) }
    state.traces.push(t)
    options.onRecovery?.(t)
    return t
  }

  if (Date.now() < state.circuitOpenUntil) {
    const payload = { ok: false, error: '工具服务处于熔断保护期，请基于已有证据回答或如实拒答', retryable: false }
    const execution: ToolExecution = {
      ok: false,
      retryable: false,
      record: {
        toolCallId: call.id, name, args: {}, ok: false, retryable: false, error: payload.error,
        refs: [], modelContent: JSON.stringify(payload), latencyMs: 0, source: 'guard',
        attempts: 0, recoveryAction: 'circuit_open',
      },
      toolMessage: { role: 'tool', tool_call_id: call.id, name, content: JSON.stringify(payload) },
    }
    trace('fatal', 'circuit_open', 0, false, '熔断保护期内直接降级')
    return execution
  }

  const invoke = (attempt: number): Promise<ToolExecution> => {
    if (!inject) return executor(call)
    const seen = (inject.attempts.get(injectKey) ?? 0) + 1
    inject.attempts.set(injectKey, seen)
    if (inject.mode === 'transient_once' && seen > 1) return executor(call)
    return Promise.resolve(makeFaultExecution(call, attempt, inject.mode))
  }

  let attempts = 0
  let execution = await invoke(++attempts)
  let category = classifyFailure(execution)
  if (inject) category = inject.mode === 'param_error' ? 'retryable_param' : 'transient'

  // 策略 1：瞬时故障有界退避重试
  if (category === 'transient' && attempts <= policy.maxTransientRetries) {
    trace('transient', 'retry_transient', attempts, false, execution.record.error)
    await waitWithSignal(policy.retryBaseDelayMs * attempts, options.signal)
    execution = await invoke(++attempts)
    const recovered = execution.ok
    trace('transient', 'retry_transient', attempts, recovered, recovered ? '退避重试后恢复' : execution.record.error)
    state.consecutiveFailures = recovered ? 0 : state.consecutiveFailures + 1
    if (!recovered && state.consecutiveFailures >= policy.consecutiveFailuresToOpen) {
      state.circuitOpenUntil = Date.now() + policy.circuitOpenMs
      trace('transient', 'circuit_open', attempts, false, '连续失败触发熔断')
      execution = annotate(execution, {
        retryable: false,
        recoveryAction: 'circuit_open',
        error: `${execution.record.error ?? '工具失败'}；连续失败已触发熔断保护`,
      })
    } else {
      execution = annotate(execution, {
        attempts,
        recovered,
        recoveryAction: 'retry_transient',
        ...(recovered ? {} : { retryable: false }),
      })
    }
    return execution
  }

  // 策略 2：参数错误回填模型自修正，但限制同工具累计次数
  if (category === 'retryable_param') {
    const used = state.paramCorrections.get(name) ?? 0
    if (used < policy.maxParamCorrectionsPerTool) {
      state.paramCorrections.set(name, used + 1)
      state.consecutiveFailures = 0
      trace('retryable_param', 'self_correct_param', attempts, false, `第 ${used + 1}/${policy.maxParamCorrectionsPerTool} 次回填自修正`)
      return annotate(execution, { attempts, recoveryAction: 'self_correct_param' })
    }
    trace('retryable_param', 'degrade', attempts, false, '参数自修正次数耗尽，降级停止重试')
    const payload = { ok: false, error: `${execution.record.error ?? '参数错误'}；参数自修正次数已达上限，请基于已有证据作答或拒答`, retryable: false }
    return {
      ok: false,
      retryable: false,
      record: {
        ...execution.record,
        ok: false,
        retryable: false,
        error: payload.error,
        modelContent: JSON.stringify(payload),
        attempts,
        recoveryAction: 'degrade',
      },
      toolMessage: { role: 'tool', tool_call_id: call.id, name, content: JSON.stringify(payload) },
    }
  }

  // 策略 3：不可恢复失败与守卫，累计连续失败用于熔断判定
  if (category === 'fatal' || category === 'guard') {
    state.consecutiveFailures += 1
    if (state.consecutiveFailures >= policy.consecutiveFailuresToOpen && category === 'fatal') {
      state.circuitOpenUntil = Date.now() + policy.circuitOpenMs
      trace(category, 'circuit_open', attempts, false, '连续失败触发熔断')
      return annotate(execution, { attempts, recoveryAction: 'circuit_open' })
    }
    trace(category, 'none', attempts, false, execution.record.error)
    return annotate(execution, { attempts, recoveryAction: 'none' })
  }

  state.consecutiveFailures = 0
  trace('none', 'none', attempts, true)
  return annotate(execution, { attempts, recoveryAction: 'none' })
}

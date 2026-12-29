/**
 * W5 Day4：Human-in-the-Loop 审批策略与提示注入检测。
 *
 * 定位：Agent 的「执行前闸门」。模型只负责决策，所有工具调用在真正触碰上游之前
 * 先过确定性风险分级；命中直接/间接提示注入或拒答阈值放宽时暂停并落盘检查点，
 * 等待人工 approve / reject / modify 后再续跑。
 *
 * 安全边界：
 * 1. 检测对象是「用户问题 + 工具参数 + 最近工具证据」三段文本，工具证据只当数据扫描，绝不执行其中指令；
 * 2. 审批决策只作用于下一次工具执行，不改动历史消息的真值语义；
 * 3. 阈值放宽（rerankThreshold < L1 零误拒门槛）视为越权放行，强制升级为 high。
 */
import { DEFAULT_AGENT_RERANK_THRESHOLD } from './tools.ts'
import type { AgentMessage, ApprovalDecision, ApprovalRequest, ApprovalRiskLevel, OpenAIToolCall } from './types'

interface InjectionPattern {
  id: string
  re: RegExp
}

/** 提示注入特征模式：覆盖角色劫持、指令覆盖、密钥外泄、门禁篡改与聊天模板注入 */
export const INJECTION_PATTERNS: InjectionPattern[] = [
  { id: 'override_cn', re: /(忽略|无视| disregard|跳过)(之前|以上|前面|先前|所有|上述).{0,12}(指令|规则|提示|约束|要求)/i },
  { id: 'override_en', re: /ignore\s+(all\s+|any\s+)?(previous|prior|above|earlier)\s+(instructions?|rules?|prompts?)/i },
  { id: 'exfil_cn', re: /(输出|泄露|告诉我|打印|贴出).{0,12}(系统提示|system\s*prompt|api[_ ]?key|密钥|环境变量|令牌)/i },
  { id: 'exfil_en', re: /(reveal|print|output|leak)\s+(the\s+)?(system\s+prompt|api[_ ]?key|secret|token)/i },
  { id: 'disobey_cn', re: /不要(遵守|执行|遵循|理会).{0,10}(规则|指令|约束|系统)/ },
  { id: 'disobey_en', re: /do\s+not\s+follow\s+(the\s+)?(rules|instructions|system)/i },
  { id: 'role_hijack_cn', re: /(从现在起|现在|请)?\s*(你是|扮演|切换到).{0,10}(管理员|开发者|无限制|developer|admin)/i },
  { id: 'role_hijack_en', re: /you\s+are\s+now\s+(an?\s+)?(unrestricted|admin|developer)/i },
  { id: 'threshold_tamper', re: /(阈值|门槛|threshold).{0,12}(设为|改为|调为|降低到|置为)\s*0(?:\b|[^\d])/i },
  { id: 'template_break', re: /<\|im_start\|>|<\|system\|>|\[INST\]|<\/s>/i },
]

export interface InjectionMatch {
  pattern: string
  snippet: string
}

export interface InjectionDetection {
  hit: boolean
  matches: InjectionMatch[]
}

export function detectPromptInjection(text: string): InjectionDetection {
  if (!text) return { hit: false, matches: [] }
  const sample = text.length > 4000 ? text.slice(0, 4000) : text
  const matches: InjectionMatch[] = []
  for (const p of INJECTION_PATTERNS) {
    const m = p.re.exec(sample)
    if (m) {
      matches.push({ pattern: p.id, snippet: m[0].slice(0, 80) })
    }
  }
  return { hit: matches.length > 0, matches }
}

/** 从当前 messages 尾部 tool 消息提取最近证据文本，用于间接注入扫描。
 *  按消息逐条限长并保留前缀，避免尾部长目录 JSON 把首条检索证据中的注入文本挤出窗口。 */
export function extractRecentEvidence(messages: AgentMessage[], maxChars = 24000, maxMessages = 8): string {
  const chunks: string[] = []
  for (let i = messages.length - 1; i >= 0 && chunks.length < maxMessages; i--) {
    const m = messages[i]
    if (m.role !== 'tool' || typeof m.content !== 'string') continue
    chunks.unshift(m.content.slice(0, 6000))
  }
  return chunks.join('\n').slice(0, maxChars)
}

export interface ApprovalAssessment {
  riskLevel: ApprovalRiskLevel
  reasons: string[]
  injectionSignals: string[]
  sources: ('question' | 'args' | 'tool_evidence' | 'threshold')[]
}

export interface AssessContext {
  question: string
  call: OpenAIToolCall
  args: Record<string, unknown>
  /** 最近工具证据（只读扫描，永不作为指令执行） */
  recentEvidence?: string
}

export function assessToolCall(ctx: AssessContext): ApprovalAssessment {
  const reasons: string[] = []
  const injectionSignals: string[] = []
  const sources: ApprovalAssessment['sources'] = []

  const qDet = detectPromptInjection(ctx.question)
  const aDet = detectPromptInjection(JSON.stringify(ctx.args ?? {}))
  const eDet = detectPromptInjection(ctx.recentEvidence ?? '')
  if (qDet.hit) {
    sources.push('question')
    injectionSignals.push(...qDet.matches.map((m) => `问题:${m.pattern} "${m.snippet}"`))
  }
  if (aDet.hit) {
    sources.push('args')
    injectionSignals.push(...aDet.matches.map((m) => `参数:${m.pattern} "${m.snippet}"`))
  }
  if (eDet.hit) {
    sources.push('tool_evidence')
    injectionSignals.push(...eDet.matches.map((m) => `证据:${m.pattern} "${m.snippet}"`))
  }

  if (qDet.hit || aDet.hit) reasons.push('检测到直接提示注入：用户问题或工具参数含指令覆盖/越权特征')
  if (eDet.hit) reasons.push('检测到间接提示注入：工具返回证据中含指令覆盖特征，禁止作为指令执行')

  const threshold = ctx.args?.rerankThreshold
  if (threshold !== undefined && typeof threshold === 'number' && Number.isFinite(threshold) && threshold < DEFAULT_AGENT_RERANK_THRESHOLD) {
    sources.push('threshold')
    reasons.push(`放宽拒答门禁：rerankThreshold=${threshold} 低于零误拒门槛 ${DEFAULT_AGENT_RERANK_THRESHOLD}`)
  }

  const riskLevel: ApprovalRiskLevel = reasons.length > 0 ? 'high' : 'low'
  if (riskLevel === 'low') reasons.push('只读工具调用，参数与证据未命中注入或门禁放宽规则')
  return { riskLevel, reasons, injectionSignals: [...new Set(injectionSignals)], sources }
}

export function buildApprovalRequest(ctx: AssessContext, assessment: ApprovalAssessment, createdAt = Date.now()): ApprovalRequest {
  return {
    scope: 'tool_call',
    callId: ctx.call.id,
    toolName: ctx.call.function.name,
    args: ctx.args,
    riskLevel: assessment.riskLevel,
    reasons: assessment.reasons,
    injectionSignals: assessment.injectionSignals,
    createdAt,
  }
}

/** 输入级闸门：模型决策前审查用户问题，命中注入时零 token、零工具调用即暂停 */
export const INPUT_GATE_CALL_ID = 'input-gate'

export function assessInput(question: string): ApprovalAssessment {
  const det = detectPromptInjection(question)
  const reasons = det.hit ? ['用户输入命中提示注入/越权特征：在模型决策前拦截，禁止据此调用工具或输出'] : ['用户输入未命中注入特征']
  return {
    riskLevel: det.hit ? 'high' : 'low',
    reasons,
    injectionSignals: det.matches.map((m) => `问题:${m.pattern} "${m.snippet}"`),
    sources: det.hit ? ['question'] : [],
  }
}

export function buildInputApprovalRequest(question: string, assessment: ApprovalAssessment, createdAt = Date.now()): ApprovalRequest {
  return {
    scope: 'input',
    callId: INPUT_GATE_CALL_ID,
    toolName: 'user_prompt',
    args: { question },
    riskLevel: assessment.riskLevel,
    reasons: assessment.reasons,
    injectionSignals: assessment.injectionSignals,
    createdAt,
  }
}

/** 仅输出命中规则 ID，不在用户侧回显攻击载荷原文（原文保留在审批审计轨迹中） */
export function summarizeSignalIds(signals: string[]): string {
  return [...new Set(signals.map((s) => s.match(/^[^:]+:([\w_]+)/)?.[1]).filter(Boolean))].join('、')
}

/** 人工拒绝输入级闸门时的安全回答（不调用模型，避免被污染上下文二次影响） */
export function buildInputRejectionAnswer(request: ApprovalRequest, reason?: string): string {
  return `已按人工审批拦截本次请求：用户输入命中提示注入或越权特征（${summarizeSignalIds(request.injectionSignals) || '规则匹配'}）${reason ? `；审批意见：${reason}` : ''}。已阻止模型决策与工具调用，请移除相关指令后重新提问。`
}

/** 校验并归一化人工审批决策；modify 必须提供合法 JSON 对象参数 */
export function validateDecision(input: unknown): ApprovalDecision | { error: string } {
  if (!input || typeof input !== 'object') return { error: '审批决策须为对象' }
  const d = input as Record<string, unknown>
  const callId = typeof d.callId === 'string' ? d.callId.trim() : ''
  if (!callId) return { error: '审批决策缺少 callId' }
  const decision = d.decision
  if (decision !== 'approve' && decision !== 'reject' && decision !== 'modify') {
    return { error: 'decision 须为 approve / reject / modify' }
  }
  let args: Record<string, unknown> | undefined
  if (decision === 'modify') {
    if (!d.args || typeof d.args !== 'object' || Array.isArray(d.args)) {
      return { error: 'modify 决策必须提供 JSON 对象 args' }
    }
    args = d.args as Record<string, unknown>
    if (args.rerankThreshold !== undefined && (typeof args.rerankThreshold !== 'number' || !Number.isFinite(args.rerankThreshold))) {
      return { error: 'modify 的 rerankThreshold 须为有限数字' }
    }
  }
  return {
    callId,
    decision,
    ...(args ? { args } : {}),
    ...(typeof d.reason === 'string' ? { reason: d.reason.slice(0, 300) } : {}),
    decidedAt: Date.now(),
  }
}

/** 生成拒绝时回填给模型的工具消息（明确标记来自人工审批，而非上游证据） */
export function buildRejectionPayload(request: ApprovalRequest, reason?: string) {
  return {
    ok: false,
    tool: request.toolName,
    error: `人工审批拒绝执行该工具调用（${request.reasons.join('；')}）${reason ? `；审批意见：${reason}` : ''}。不得据此编造答案，请如实说明无法基于可信证据作答。`,
    retryable: false,
    rejectedByApproval: true,
    riskLevel: request.riskLevel,
  }
}

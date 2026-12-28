/**
 * W5 Day3：会话记忆层（Session Memory + 历史压缩 + 跨轮指代消解）。
 *
 * 设计原则：
 * 1. 记忆服务「跨轮上下文」，不替代工具证据：历史里的事实不被当作当前回答的引用来源；
 * 2. 压缩是确定性的结构化折叠（已确认事实 / 已拒答 / 主题线索），不靠模型摘要，避免摘要幻觉；
 * 3. 改写走「路由 + 校验」：仅对含指代/省略的历史依赖问题调用改写模型，且拒绝引入新数字或新引用；
 * 4. 单机内存态，与 quota.ts 同属学习期实现；多实例部署应迁至 Redis / 数据库并绑定真实用户。
 */
import { chatWithTools } from './llm.ts'
import type { QuotaState } from './types'

export interface SessionTurn {
  turnId: string
  question: string
  rewrittenQuestion?: string
  answer: string
  refused: boolean
  refs: string[]
  toolNames: string[]
  /** 本轮回答中引用文档的出现顺序，用于「前者/后者」绑定校验 */
  docOrder?: string[]
  compacted?: boolean
  atMs: number
}

export interface SessionState {
  sessionId: string
  turns: SessionTurn[]
  summary: string | null
  compactionCount: number
  totalTurns: number
  createdAt: number
  updatedAt: number
  recentDocIds: string[]
}

export interface MemoryContext {
  hasHistory: boolean
  summary: string | null
  recentTurns: SessionTurn[]
  historyPrompt: string
  estimatedChars: number
  needsCompaction: boolean
}

export interface RewriteResult {
  rewritten: string
  changed: boolean
  usedHistory: boolean
  resolved: string[]
  skippedReason?: string
  llmTokens: number
  latencyMs: number
}

export const MEMORY_LIMITS = {
  keepRecentTurns: 2,
  maxRawTurns: 6,
  compactTriggerChars: 1800,
  summaryMaxChars: 1000,
  maxSessions: 200,
  ttlMs: 2 * 3600_000,
  maxSessionIdChars: 64,
} as const

/** 指代 / 省略标记：命中且存在历史时才启用改写模型 */
const ANAPHORA_PATTERN =
  /它|它们|这份|那份|这篇|那篇|上面|前述|刚才|前者|后者|其中|另外|还有|同样|同上|分别|这两|那两|第一份|第二份|多多少|少多少|差多少|合计|总共|再问|继续|呢|吗？$/

const sessions = new Map<string, SessionState>()

function sweep(now: number) {
  if (sessions.size < MEMORY_LIMITS.maxSessions) return
  for (const [id, s] of sessions) {
    if (now - s.updatedAt > MEMORY_LIMITS.ttlMs) sessions.delete(id)
  }
  // 超出上限时淘汰最久未访问的会话
  while (sessions.size > MEMORY_LIMITS.maxSessions) {
    let oldest: string | null = null
    let oldestAt = Infinity
    for (const [id, s] of sessions) {
      if (s.updatedAt < oldestAt) { oldest = id; oldestAt = s.updatedAt }
    }
    if (!oldest) break
    sessions.delete(oldest)
  }
}

export function sanitizeSessionId(raw: unknown): string {
  if (typeof raw !== 'string') return 'default-session'
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, MEMORY_LIMITS.maxSessionIdChars)
  return cleaned || 'default-session'
}

export function getSession(sessionId: string): SessionState | undefined {
  const s = sessions.get(sessionId)
  if (!s) return undefined
  if (Date.now() - s.updatedAt > MEMORY_LIMITS.ttlMs) {
    sessions.delete(sessionId)
    return undefined
  }
  return s
}

export function createSession(sessionId: string): SessionState {
  const now = Date.now()
  sweep(now)
  const existing = getSession(sessionId)
  if (existing) return existing
  const state: SessionState = {
    sessionId,
    turns: [],
    summary: null,
    compactionCount: 0,
    totalTurns: 0,
    createdAt: now,
    updatedAt: now,
    recentDocIds: [],
  }
  sessions.set(sessionId, state)
  return state
}

export function listSessions(): { sessionId: string; totalTurns: number; compacted: boolean; updatedAt: number }[] {
  const now = Date.now()
  return [...sessions.values()]
    .filter((s) => now - s.updatedAt <= MEMORY_LIMITS.ttlMs)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((s) => ({ sessionId: s.sessionId, totalTurns: s.totalTurns, compacted: s.compactionCount > 0, updatedAt: s.updatedAt }))
}

export function deleteSession(sessionId: string): boolean {
  return sessions.delete(sessionId)
}

export function estimateSessionChars(state: SessionState): number {
  const turnsChars = state.turns.reduce(
    (sum, t) => sum + t.question.length + (t.rewrittenQuestion?.length ?? 0) + t.answer.length + t.refs.length * 18,
    0,
  )
  return turnsChars + (state.summary?.length ?? 0)
}

function firstSentence(text: string, max = 90): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  const cut = clean.split(/[。！？\n]/)[0] ?? clean
  return (cut.length > max ? `${cut.slice(0, max)}…` : cut).trim()
}

/**
 * 确定性历史压缩：把较旧的轮次折叠成结构化摘要，仅保留最近 keepRecentTurns 轮原文。
 * 摘要按「已确认事实 / 已拒答 / 主题线索」分块，并显式标注「历史摘要仅供指代消解，不可当作当前引用」。
 */
export function compactSession(state: SessionState): boolean {
  const keep = MEMORY_LIMITS.keepRecentTurns
  if (state.turns.length <= keep && estimateSessionChars(state) < MEMORY_LIMITS.compactTriggerChars) return false

  const old = state.turns.slice(0, Math.max(0, state.turns.length - keep))
  const recent = state.turns.slice(Math.max(0, state.turns.length - keep))
  if (old.length === 0) return false

  const facts: string[] = []
  const refusals: string[] = []
  const topics: string[] = []
  const docIds = new Set<string>()

  for (const t of old) {
    for (const r of t.refs) {
      docIds.add(r.split('#')[0])
      if (facts.length < 8) facts.push(`[${r}] ${firstSentence(t.answer, 70)}`)
    }
    if (t.refused && refusals.length < 4) refusals.push(firstSentence(t.question, 60))
    const topic = firstSentence(t.rewrittenQuestion ?? t.question, 60)
    if (topics.length < 6 && !topics.includes(topic)) topics.push(topic)
  }

  const parts = [
    `【已确认事实（仅供上下文，不可作为当前回答引用）】${facts.length ? facts.join('；') : '无'}`,
    `【已拒答问题】${refusals.length ? refusals.join('；') : '无'}`,
    `【历史问题线索】${topics.join('；')}`,
    `【已涉及文档】${[...docIds].join(', ') || '无'}`,
  ]
  let summary = parts.join('\n')
  if (summary.length > MEMORY_LIMITS.summaryMaxChars) {
    summary = `${summary.slice(0, MEMORY_LIMITS.summaryMaxChars)}…`
  }
  // 若已有摘要，合并而非丢弃，保证多轮压缩信息不丢失
  state.summary = state.summary ? `${state.summary.slice(0, 400)}\n${summary}`.slice(-MEMORY_LIMITS.summaryMaxChars) : summary
  state.turns = recent
  state.compactionCount += 1
  state.updatedAt = Date.now()
  return true
}

export function appendTurn(
  state: SessionState,
  turn: Omit<SessionTurn, 'turnId' | 'atMs'>,
): { compacted: boolean; turn: SessionTurn } {
  const full: SessionTurn = {
    ...turn,
    turnId: `t${state.totalTurns + 1}`,
    atMs: Date.now(),
  }
  const before = state.compactionCount
  state.totalTurns += 1
  full.docOrder = [...new Set(full.refs.map((r) => r.split('#')[0]))]
  state.turns.push(full)
  for (const docId of full.docOrder) {
    if (!state.recentDocIds.includes(docId)) state.recentDocIds.unshift(docId)
  }
  state.recentDocIds = state.recentDocIds.slice(0, 8)
  state.updatedAt = Date.now()
  if (state.turns.length > MEMORY_LIMITS.maxRawTurns || estimateSessionChars(state) >= MEMORY_LIMITS.compactTriggerChars) {
    compactSession(state)
  }
  return { compacted: state.compactionCount > before, turn: full }
}

export function buildMemoryContext(state: SessionState | undefined): MemoryContext {
  if (!state || state.totalTurns === 0) {
    return { hasHistory: false, summary: null, recentTurns: [], historyPrompt: '', estimatedChars: 0, needsCompaction: false }
  }
  const estimatedChars = estimateSessionChars(state)
  const historyLines = state.turns.map((t) =>
    `Q${t.turnId}: ${t.question}\nA${t.turnId}: ${firstSentence(t.answer, 160)}` +
    (t.docOrder && t.docOrder.length >= 2 ? `\n（文档顺序：${t.docOrder.join(' → ')}）` : ''),
  )
  const historyPrompt = [
    state.summary ? `【历史摘要】\n${state.summary}` : '',
    historyLines.length ? `【最近对话】\n${historyLines.join('\n')}` : '',
  ].filter(Boolean).join('\n\n')
  return {
    hasHistory: true,
    summary: state.summary,
    recentTurns: state.turns,
    historyPrompt,
    estimatedChars,
    needsCompaction: estimatedChars >= MEMORY_LIMITS.compactTriggerChars || state.turns.length >= MEMORY_LIMITS.maxRawTurns,
  }
}

function numericTokens(text: string): Set<string> {
  return new Set((text.match(/\d+(?:\.\d+)?/g) ?? []))
}

function citationTokens(text: string): Set<string> {
  return new Set([...text.matchAll(/\[([a-z0-9_-]+#P\d+)\]/gi)].map((m) => m[1].toLowerCase()))
}

/** 改写安全校验：不允许凭空引入新数字、新引用或把历史答案伪装成当前问题 */
export function validateRewrite(
  original: string,
  rewritten: string,
  historyPrompt: string,
): { ok: boolean; reason?: string } {
  const w = rewritten.trim()
  if (w.length < 6 || w.length > 400) return { ok: false, reason: '改写长度越界' }
  const origNums = numericTokens(original)
  const histNums = numericTokens(historyPrompt)
  for (const n of numericTokens(w)) {
    if (!origNums.has(n) && !histNums.has(n)) return { ok: false, reason: `改写引入未知数字 ${n}` }
  }
  const origRefs = citationTokens(original)
  const histRefs = citationTokens(historyPrompt)
  for (const r of citationTokens(w)) {
    if (!origRefs.has(r) && !histRefs.has(r)) return { ok: false, reason: `改写引入未知引用 ${r}` }
  }
  if (/资料中未提及|根据历史回答|上文已回答/.test(w)) return { ok: false, reason: '改写混入了回答或拒答文本' }

  // 「后者/第二份」顺序一致性：若上一轮明确记录了多文档顺序，禁止把后者绑定到第一个文档
  if (/后者|第二份/.test(original)) {
    const orderMatch = [...historyPrompt.matchAll(/文档顺序：([^\n）]+)/g)].at(-1)
    const order = orderMatch?.[1]?.split('→').map((x) => x.trim()).filter(Boolean) ?? []
    if (order.length >= 2) {
      const first = order[0]
      const last = order[order.length - 1]
      const usesFirst = w.toLowerCase().includes(first.toLowerCase())
      const usesLast = w.toLowerCase().includes(last.toLowerCase())
      if (usesFirst && !usesLast) return { ok: false, reason: `「后者」被错误绑定到先出现的文档 ${first}` }
    }
  }
  return { ok: true }
}

export function needsRewrite(question: string, ctx: MemoryContext): boolean {
  if (!ctx.hasHistory) return false
  return ANAPHORA_PATTERN.test(question) || question.trim().length < 24
}

const REWRITE_SYSTEM_PROMPT = `你是多轮检索查询改写器。根据对话历史，把用户最新问题改写成一条「自包含、可用于知识库检索」的问题。
严格规则：
- 只输出 JSON：{"rewritten":"...","resolved":["指代1→实体1"],"usedHistory":true|false}；
- 若问题本身已自包含、不依赖历史，令 usedHistory=false 并保持 rewritten 与原文一致；
- 解析「它/这份文档/上面那个数/第一份/前者/后者」等指代时，只能使用对话历史中明确出现的文档名、docId、数值或主题；
- 「前者/后者」必须严格按历史中出现的先后顺序绑定：前者=先提到的对象，后者=后提到的对象，禁止颠倒；
- 禁止增删数值条件、禁止臆造页码引用、禁止把历史答案直接写入改写问题；
- 不要回答用户问题，只输出上述 JSON。`

/** 跨轮指代消解：路由式调用 + 结构化解析 + 安全校验，失败一律回退原问题 */
export async function rewriteFollowUp(
  question: string,
  ctx: MemoryContext,
  options: { signal?: AbortSignal } = {},
): Promise<RewriteResult> {
  const t0 = Date.now()
  if (!needsRewrite(question, ctx)) {
    return {
      rewritten: question,
      changed: false,
      usedHistory: false,
      resolved: [],
      skippedReason: ctx.hasHistory ? '无历史依赖，跳过改写' : '无会话历史',
      llmTokens: 0,
      latencyMs: 0,
    }
  }

  const prompt = `${ctx.historyPrompt}\n\n【用户最新问题】\n${question}`
  try {
    const resp = await chatWithTools(
      [
        { role: 'system', content: REWRITE_SYSTEM_PROMPT },
        { role: 'user', content: prompt },
      ],
      [],
      { signal: options.signal, temperature: 0, maxTokens: 220, timeoutMs: 20_000 },
    )
    let parsed: { rewritten?: unknown; resolved?: unknown; usedHistory?: unknown } = {}
    try {
      const start = resp.content.indexOf('{')
      const end = resp.content.lastIndexOf('}')
      parsed = start >= 0 && end > start ? JSON.parse(resp.content.slice(start, end + 1)) : {}
    } catch {
      return {
        rewritten: question, changed: false, usedHistory: false, resolved: [],
        skippedReason: '改写输出非合法 JSON，回退原问题', llmTokens: resp.usage.totalTokens,
        latencyMs: Date.now() - t0,
      }
    }
    const rewritten = typeof parsed.rewritten === 'string' ? parsed.rewritten.trim() : ''
    const check = validateRewrite(question, rewritten, ctx.historyPrompt)
    if (!check.ok || !rewritten || parsed.usedHistory === false || rewritten === question.trim()) {
      return {
        rewritten: question,
        changed: false,
        usedHistory: false,
        resolved: [],
        skippedReason: check.reason ?? (parsed.usedHistory === false ? '模型判定无历史依赖' : '改写未产生有效变化'),
        llmTokens: resp.usage.totalTokens,
        latencyMs: Date.now() - t0,
      }
    }
    return {
      rewritten,
      changed: true,
      usedHistory: true,
      resolved: Array.isArray(parsed.resolved) ? parsed.resolved.filter((x): x is string => typeof x === 'string').slice(0, 5) : [],
      llmTokens: resp.usage.totalTokens,
      latencyMs: Date.now() - t0,
    }
  } catch (err) {
    if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) throw err
    return {
      rewritten: question,
      changed: false,
      usedHistory: false,
      resolved: [],
      skippedReason: `改写模型不可用，回退原问题：${err instanceof Error ? err.message : String(err)}`,
      llmTokens: 0,
      latencyMs: Date.now() - t0,
    }
  }
}

export function sessionSnapshot(state: SessionState): SessionState & { estimatedChars: number; quota?: QuotaState } {
  return { ...state, estimatedChars: estimateSessionChars(state) }
}

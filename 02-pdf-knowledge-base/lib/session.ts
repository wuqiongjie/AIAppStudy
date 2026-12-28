/**
 * W4 Day3：多轮会话管理、指代消解与问题改写。
 *
 * 设计边界：
 * 1. 检索只看当前输入，因此多轮追问必须先把「它 / 上述 / 那…」补成可独立检索的问题；
 * 2. 规则改写零 token、确定性高，作为默认路线；模型改写处理复杂跨主题指代，作为可选对照；
 * 3. 历史答案只用于语义连贯，绝不参与本轮资料编号分配，避免引用编号漂移。
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { chatComplete, CompletionError, type ChatMessage } from './rag'

const SESSION_PATH = path.join(process.cwd(), 'data', 'sessions.json')

/** 单会话保留的最大轮次，避免上下文与落盘文件无限膨胀 */
export const MAX_HISTORY_TURNS = 8
/** 送入生成模型的最大历史轮次 */
export const GENERATION_HISTORY_TURNS = 4
const MAX_SESSIONS = 50
const MAX_TURN_CHARS = 600

export type RewriteMode = 'rule' | 'model' | 'none'
export type RewriteSource = 'rule' | 'model' | 'none'

export interface HistoryTurn {
  question: string
  answer: string
  rewrittenQuery?: string
  /** 稳定主题锚点，避免连续追问时把已拼接的改写串反复当锚点 */
  topicAnchor?: string
  /** 本轮是否被 logit 门禁拒答（供锚点选择跳过拒答轮） */
  rejectedByLogit?: boolean
}

/** 主题锚点最大字符长度，所有持久化与提取入口统一使用该常量 */
export const MAX_ANCHOR_CHARS = 24

export interface TurnCitation {
  number: number
  docId: string
  docName: string
  page: number
  chunkId: string
}

export interface ChatTurn extends HistoryTurn {
  id: string
  docIds: string[]
  rewriteMode: RewriteMode
  rewriteSource: RewriteSource
  rewriteReason: string
  topicAnchor: string
  citations: TurnCitation[]
  rejectedByLogit: boolean
  createdAt: string
}

export interface ChatSession {
  sessionId: string
  createdAt: string
  updatedAt: string
  docIds: string[]
  turns: ChatTurn[]
}

export interface RewriteResult {
  /** 实际送检索的独立问题 */
  query: string
  source: RewriteSource
  reason: string
  usedHistory: number
  /** 本轮确定的主题锚点，供后续轮次稳定复用 */
  anchor?: string
  /** 模型改写失败回退规则改写时给出原因 */
  fallbackReason?: string
}

export class SessionError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'SessionError'
  }
}

/** 规范化检索范围指纹：排序后拼接，空数组表示全库 */
export function scopeKey(docIds: string[]): string {
  return [...new Set(docIds)].sort().join('|')
}

export function validateSessionId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value.trim())) {
    throw new SessionError('sessionId 仅允许字母、数字、下划线与连字符（≤64 字）', 400)
  }
  return value.trim()
}

export function parseRewriteMode(value: unknown, fallback: RewriteMode = 'rule'): RewriteMode {
  if (value === undefined || value === null || value === '') return fallback
  if (value === 'rule' || value === 'model' || value === 'none') return value
  throw new SessionError('rewriteMode 仅支持 rule / model / none', 400)
}

export function parseHistory(value: unknown): HistoryTurn[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new SessionError('history 须为轮次数组', 400)
  if (value.length > MAX_HISTORY_TURNS) throw new SessionError(`history 最多 ${MAX_HISTORY_TURNS} 轮`, 400)
  return value.map((raw) => {
    const item = raw as Partial<HistoryTurn>
    if (typeof item?.question !== 'string' || typeof item?.answer !== 'string') {
      throw new SessionError('history 每项须包含 question 与 answer 字符串', 400)
    }
    return {
      question: item.question.trim().slice(0, MAX_TURN_CHARS),
      answer: item.answer.trim().slice(0, MAX_TURN_CHARS),
      rewrittenQuery: typeof item.rewrittenQuery === 'string' ? item.rewrittenQuery.slice(0, 240) : undefined,
      topicAnchor: typeof item.topicAnchor === 'string' ? item.topicAnchor.slice(0, MAX_ANCHOR_CHARS) : undefined,
      rejectedByLogit: item.rejectedByLogit === true,
    }
  })
}

async function loadSessions(): Promise<Record<string, ChatSession>> {
  try {
    const raw = JSON.parse(await fs.readFile(SESSION_PATH, 'utf8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    return raw as Record<string, ChatSession>
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw err
  }
}

async function writeSessions(map: Record<string, ChatSession>): Promise<void> {
  await fs.mkdir(path.dirname(SESSION_PATH), { recursive: true })
  const tmp = `${SESSION_PATH}.tmp`
  await fs.writeFile(tmp, JSON.stringify(map), 'utf8')
  await fs.rename(tmp, SESSION_PATH)
}

export async function getSession(sessionId: string): Promise<ChatSession | null> {
  const map = await loadSessions()
  return map[sessionId] ?? null
}

export async function listSessions(): Promise<{ sessionId: string; turns: number; docIds: string[]; createdAt: string; updatedAt: string }[]> {
  const map = await loadSessions()
  return Object.values(map)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map(({ sessionId, turns, docIds, createdAt, updatedAt }) => ({
      sessionId, turns: turns.length, docIds, createdAt, updatedAt,
    }))
}

export async function deleteSession(sessionId: string): Promise<boolean> {
  const map = await loadSessions()
  if (!map[sessionId]) return false
  delete map[sessionId]
  await writeSessions(map)
  return true
}

/** 追加一轮；跨检索范围时重置历史，防止把上一库的指代带入新库 */
export async function appendTurn(
  sessionId: string,
  docIds: string[],
  turn: ChatTurn,
  forceReset = false,
): Promise<{ session: ChatSession; historyReset: boolean }> {
  const map = await loadSessions()
  const prev = map[sessionId]
  const key = scopeKey(docIds)
  const historyReset = !!prev && (forceReset || scopeKey(prev.docIds) !== key)
  const base = prev && !historyReset ? prev.turns : []
  const turns = [...base, turn].slice(-MAX_HISTORY_TURNS)
  const now = new Date().toISOString()
  const session: ChatSession = {
    sessionId,
    createdAt: prev && !historyReset ? prev.createdAt : now,
    updatedAt: now,
    docIds: [...new Set(docIds)].sort(),
    turns,
  }
  map[sessionId] = session
  // 超过会话上限时淘汰最早更新的会话，避免落盘无界增长
  if (Object.keys(map).length > MAX_SESSIONS) {
    const oldest = Object.values(map).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))[0]
    if (oldest) delete map[oldest.sessionId]
  }
  await writeSessions(map)
  return { session, historyReset }
}

/**
 * 指代词与省略续问信号（W4 Day4 收紧）：
 * - 去掉单字「这 / 那 / 其」，避免把「那 Redis 缓存雪崩…」「那 P2 级故障…」里的句首承接词误判成指代；
 * - 保留「这项 / 那项 / 后者」等明确指代形式。
 */
const PRONOUN_RE = /(?:它|它们|这个|那个|这项|那项|这部分|那部分|这些|那些|该方案|该策略|该文档|该配置|上述内容|上述|上文|前文|前者|后者|其中)/
const CONTINUATION_RE = /^(?:那么|还有(?:呢)?|另外|接着|继续|而且|此外|同样|具体点?|展开(?:说|讲|一下)?|详细(?:说|讲)?|呢)/
const NOISE_RE = /^(?:为什么|怎么样|怎么|怎样|如何|有哪些|哪个|什么|多少|多久|几次|是否|能否|能不能|可以|请问|告诉|说明|解释|介绍|一下|以及|还有|那么|这个|那个|它们|其中|上述|一个|的话|不是|没有|关于|根据|按照|对应|相关|具体|详细|分别|主要|一般|通常|需要|应该|建议|必须|进行|使用|采用|包括|包含|带来|变化|影响|区别|区分|判断|支持|好处|规定|配置|设置|按哪)$/

/** 从上一轮的独立问题中提取主题锚点，供规则改写替换指代词 */
export function extractTopicAnchor(query: string): string {
  const cleaned = query
    .replace(/[？?！!。，,、：:；;"'“”‘’（）()【】\[\]]/g, ' ')
    .replace(/的|与|和|及|或/g, ' ')
    .replace(/(为什么|怎么样|怎么|怎样|如何|有哪些|哪些|哪个|什么|多少|多久|几次|是否|能否|能不能|可以|请问|应注意|需要|应该|建议|一般|通常|按哪|分为|分别|带来|变化|影响|区别|区分|判断|支持|配置|设置|包括|包含|使用|采用|进行|好处|规定)/g, ' ')
  const clean = (raw: string) => raw
    .replace(/^(?:按|把|将|对|给|在|从|与|和|及|的|了|是|有|为|都|也|就|会|能|要|吗|呢|啊|那|这|其)+/, '')
    .replace(/(?:的|了|吗|呢|啊|吧|时|里|上|中|有)+$/g, '')
  const pieces = cleaned.split(/\s+/).map(clean).filter(Boolean)
  for (let i = 0; i < pieces.length; i++) {
    let piece = pieces[i]
    if (NOISE_RE.test(piece)) continue
    if (i + 1 < pieces.length) {
      const next = pieces[i + 1]
      // 2–3 字中文修饰词 + 紧随的英文术语合并，保留「本地 Embedding」这类完整主语
      if (piece.length <= 3 && /^[\u4e00-\u9fff]+$/.test(piece) && /^[A-Za-z0-9]/.test(next)) {
        piece = `${piece} ${next}`
      } else if (/^[A-Za-z0-9][A-Za-z0-9.+-]{0,9}$/.test(piece) && /^[\u4e00-\u9fff]{2,6}/.test(next)) {
        // 短英文平台/代号 + 中文主题词合并（MySQL 慢查询 / P2 级故障），避免锚点退化成泛泛的 MySQL 或 P2
        const zhMatch = next.match(/^[\u4e00-\u9fff]{2,6}/)![0]
        piece = `${piece} ${zhMatch}`
      }
    }
    if (piece.length >= 2 && piece.length <= MAX_ANCHOR_CHARS && /[\u4e00-\u9fffA-Za-z0-9]/.test(piece)) return piece
  }
  return query.replace(/[？?！!。，,、]/g, '').slice(0, MAX_ANCHOR_CHARS)
}

/** 规则改写：仅在出现指代或省略续问时补全主题锚点，独立问题原样放行 */
export function rewriteQueryRule(question: string, history: HistoryTurn[]): RewriteResult {
  if (history.length === 0) {
    return {
      query: question,
      source: 'none',
      reason: '首轮无会话历史，原问题可独立检索',
      usedHistory: 0,
      anchor: extractTopicAnchor(question).slice(0, MAX_ANCHOR_CHARS),
    }
  }
  const prev = history[history.length - 1]
  // W4 Day4：被 logit 门禁拒答的轮次不参与锚点更新，回溯最近一个有效轮次，防止文档外话题污染后续追问
  const anchorTurn = [...history].reverse().find((t) => !t.rejectedByLogit) ?? prev
  // 锚点优先沿用已固化的主题，否则从原始问题提取（绝不用累积改写串）
  const anchor = (anchorTurn.topicAnchor || extractTopicAnchor(anchorTurn.question)).slice(0, MAX_ANCHOR_CHARS)
  const hasPronoun = PRONOUN_RE.test(question)
  const hasContinuation = CONTINUATION_RE.test(question) || question.replace(/[？?！!。.\s]/g, '').length <= 6
  if (!hasPronoun && !hasContinuation) {
    return {
      query: question,
      source: 'none',
      reason: '当前问题语义自足，无需指代消解',
      usedHistory: 0,
      anchor: extractTopicAnchor(question).slice(0, MAX_ANCHOR_CHARS),
    }
  }
  if (!anchor) {
    return { query: question, source: 'none', reason: '未能从上一轮提取主题锚点，保持原问题', usedHistory: 1 }
  }

  const stripped = question.replace(CONTINUATION_RE, '').replace(/^[\s，,：:]*/, '')
  let rewritten: string
  if (hasPronoun && PRONOUN_RE.test(stripped)) {
    rewritten = stripped
      .replace(PRONOUN_RE, anchor)
      .replace(/([A-Za-z0-9])([\u4e00-\u9fff])/g, '$1 $2')
      .replace(/([\u4e00-\u9fff])([A-Za-z0-9])/g, '$1 $2')
  } else if (stripped.length >= 4) {
    rewritten = `${anchor}：${stripped}`
  } else {
    rewritten = `关于${anchor}，${question.replace(/[？?！!。.]$/, '')}？`
  }
  rewritten = rewritten.trim().slice(0, 240)
  if (rewritten === question) {
    return { query: question, source: 'none', reason: '改写后与原问题一致', usedHistory: 1, anchor }
  }
  return {
    query: rewritten,
    source: 'rule',
    reason: `检测到${hasPronoun ? '指代词' : '省略续问'}，以「${anchor}」补全主语`,
    usedHistory: 1,
    anchor,
  }
}

const REWRITE_SYSTEM_PROMPT = `你是 RAG 检索查询改写器。根据对话历史，把当前问题改写为一个不依赖上下文、可独立用于文档检索的中文问题。
规则：
1. 补全指代词（它、它们、这个、上述、前者等）与被省略的主语，保留原问题的真实意图；
2. 不要回答该问题，不要引入资料之外的实体或事实；
3. 只输出一行改写后的问题，不要解释、不要加引号或编号。`

/** 模型改写：处理规则难以覆盖的跨主题/复合指代，失败时由调用方回退规则改写 */
export async function rewriteQueryModel(
  question: string,
  history: HistoryTurn[],
  signal?: AbortSignal,
): Promise<RewriteResult> {
  const recent = history.slice(-GENERATION_HISTORY_TURNS)
  const transcript = recent
    .map((t, i) => `第 ${i + 1} 轮\n用户：${t.question.slice(0, 240)}\n助手：${t.answer.slice(0, 160)}`)
    .join('\n\n')
  const completion = await chatComplete(
    [
      { role: 'system', content: REWRITE_SYSTEM_PROMPT },
      {
        role: 'user',
        content: `【对话历史】\n${transcript}\n\n【当前问题】\n${question}\n\n【改写后的问题】`,
      },
    ],
    { signal, temperature: 0, maxTokens: 120 },
  )
  const line = completion.content.split(/\r?\n/).find((l) => l.trim())?.trim() ?? ''
  const cleaned = line.replace(/^["“'‘]?/, '').replace(/["”'’]$/, '').replace(/^改写[：:]\s*/, '').trim().slice(0, 240)
  if (!cleaned || !/[\u4e00-\u9fffA-Za-z0-9]/.test(cleaned)) {
    throw new CompletionError('模型改写未返回有效问题', 502)
  }
  return {
    query: cleaned,
    source: 'model',
    reason: 'LLM 结合会话历史补全指代与省略',
    usedHistory: recent.length,
    anchor: extractTopicAnchor(cleaned).slice(0, MAX_ANCHOR_CHARS),
  }
}

/** 有历史时才追加的防编号漂移约束，不影响单轮评测基线 */
export const HISTORY_SYSTEM_NOTE = '对话历史仅用于理解当前问题中的指代与省略；回答中的 [n] 只能引用本轮【参考资料】编号，不得沿用历史答案里的编号。'

/** 将历史轮次转为 ChatMessage；答案截断以避免上下文膨胀 */
export function buildHistoryMessages(history: HistoryTurn[], maxTurns = GENERATION_HISTORY_TURNS): ChatMessage[] {
  const messages: ChatMessage[] = []
  for (const turn of history.slice(-maxTurns)) {
    messages.push({ role: 'user', content: turn.question.slice(0, 200) })
    messages.push({ role: 'assistant', content: (turn.answer || '资料中未提及').slice(0, 240) })
  }
  return messages
}

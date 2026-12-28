/**
 * Agent 工具注册表（W5 Day1）。
 *
 * 设计原则：
 * 1. 工具契约以项目② `/api/tools/search` GET 为唯一真源，不在 Agent 侧复制 schema；
 * 2. 工具执行结果统一转换为 OpenAI `role='tool'` 消息，参数校验错误标为 retryable，
 *    由 ReAct 循环回填给模型自我修正，而不是让整条链路 500；
 * 3. 喂给模型的证据做体积裁剪（保留 ref / 文档名 / 页码 / 关键原文），完整结果留在 trace 中供前端展示；
 * 4. 注册表按 name 分发，W5 后续接入新工具只需追加一个 handler + spec。
 */
import type { AgentMessage, AgentToolSpec, OpenAIToolCall, ToolExecutionRecord } from './types'

export const KB_TOOL_URL = (process.env.KB_TOOL_URL ?? 'http://127.0.0.1:3200/api/tools/search').replace(/\/$/, '')
export const KB_BASE_URL = KB_TOOL_URL.replace(/\/api\/tools\/search$/, '')

export const LIST_DOCS_TOOL_NAME = 'list_knowledge_documents'
export const METRICS_TOOL_NAME = 'compare_document_metrics'
export const SEARCH_TOOL_NAME = 'search_knowledge_base'
/** 复用 W4 Day4 三文档库零误拒标定的 L1 门槛；模型显式传参时可覆盖 */
export const DEFAULT_AGENT_RERANK_THRESHOLD = 0.5

export type AgentToolset = 'triple' | 'dual' | 'single'

/** 确定性对比指标的字段白名单，避免把不可数值化的字段交给模型 */
export const METRIC_FIELDS = {
  totalPages: '总页数',
  chars: '正文字符数',
  chunkCount: '分块数',
  chunkSize: '分块大小',
  chunkOverlap: '分块重叠',
  avgChars: '平均块长',
  embeddingDimension: '向量维度',
} as const
export type MetricField = keyof typeof METRIC_FIELDS

const listDocsSpec: AgentToolSpec = {
  type: 'function',
  function: {
    name: LIST_DOCS_TOOL_NAME,
    description:
      '列出私有知识库当前已入库的文档清单（docId、文档名、页数、块数）。当用户问题涉及「哪份文档」「某个文档里的…」或需要限定检索范围时，先调用本工具获取准确 docId，再调用 search_knowledge_base。',
    parameters: { type: 'object', properties: {}, required: [] },
  },
}

const metricsSpec: AgentToolSpec = {
  type: 'function',
  function: {
    name: METRICS_TOOL_NAME,
    description:
      '对比已入库文档的确定性量化指标（总页数、正文字符数、分块数、分块大小、分块重叠、平均块长、向量维度），支持按 docIds 限定范围，返回排序、最大值、最小值、差值与合计。用于精确数值比较、求差、求和与排名，禁止心算或凭检索文本估算；本工具只提供结构化指标，不提供文档内容结论。',
    parameters: {
      type: 'object',
      properties: {
        docIds: {
          type: 'array',
          items: { type: 'string' },
          description: '可选，限定参与对比的 docId 列表；省略则对比全部已入库文档',
        },
        metric: {
          type: 'string',
          enum: Object.keys(METRIC_FIELDS),
          description: '可选，重点比较的指标；省略则返回全部核心指标的汇总',
        },
      },
      required: [],
    },
  },
}

export interface ToolExecution {
  ok: boolean
  retryable: boolean
  record: ToolExecutionRecord
  toolMessage: AgentMessage
}

export interface ToolSpecBundle {
  specs: AgentToolSpec[]
  sources: { name: string; source: string }[]
  upstreamHealthy: boolean
  upstreamError?: string
}

async function fetchJson(url: string, init?: RequestInit, timeoutMs = 12_000): Promise<{ status: number; data: any }> {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
    cache: 'no-store',
  })
  const text = await res.text()
  let data: any = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = { raw: text.slice(0, 200) }
  }
  return { status: res.status, data }
}

/** 拉取工具清单；search_knowledge_base 以项目②返回为准，目录与指标对比工具由 Agent 侧派生 */
export async function loadToolSpecs(mode: 'react' | 'single', toolset?: AgentToolset): Promise<ToolSpecBundle> {
  const effective: AgentToolset = toolset ?? (mode === 'react' ? 'triple' : 'single')
  try {
    const { status, data } = await fetchJson(KB_TOOL_URL)
    if (status !== 200 || !Array.isArray(data?.tools) || !data.tools.length) {
      throw new Error(`上游工具清单不可用（HTTP ${status}）`)
    }
    const remote: AgentToolSpec[] = data.tools
    const local =
      effective === 'single'
        ? []
        : effective === 'dual'
          ? [listDocsSpec]
          : [listDocsSpec, metricsSpec]
    const specs = [...local, ...remote]
    return {
      specs,
      sources: [
        ...(effective !== 'single' ? [{ name: LIST_DOCS_TOOL_NAME, source: 'agent-local:/api/index' }] : []),
        ...(effective === 'triple'
          ? [{ name: METRICS_TOOL_NAME, source: 'agent-local:/api/index (deterministic)' }]
          : []),
        ...remote.map((s) => ({ name: s.function.name, source: `remote-kb:${KB_TOOL_URL}` })),
      ],
      upstreamHealthy: true,
    }
  } catch (err) {
    return {
      specs: [],
      sources: [],
      upstreamHealthy: false,
      upstreamError: err instanceof Error ? err.message : String(err),
    }
  }
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw)
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {}
    return v as Record<string, unknown>
  } catch {
    return {}
  }
}

/** 裁剪给模型的证据文本，避免单条长 PDF 块占满上下文 */
function shortenEvidence(evidence: any[]): any[] {
  return evidence.slice(0, 4).map((e) => ({
    ref: e.ref,
    docName: e.docName,
    page: e.page,
    rank: e.rank,
    score: e.score,
    ...(e.rerankScore !== undefined ? { rerankScore: e.rerankScore } : {}),
    text: typeof e.text === 'string' && e.text.length > 700 ? `${e.text.slice(0, 700)}…` : e.text,
  }))
}

function makeMessage(call: OpenAIToolCall, content: unknown): AgentMessage {
  return {
    role: 'tool',
    tool_call_id: call.id,
    name: call.function.name,
    content: typeof content === 'string' ? content : JSON.stringify(content),
  }
}

function buildRecord(
  call: OpenAIToolCall,
  args: Record<string, unknown>,
  partial: Omit<ToolExecutionRecord, 'toolCallId' | 'name' | 'args' | 'modelContent' | 'latencyMs'> & {
    modelContent?: string
    latencyMs?: number
  },
): ToolExecutionRecord {
  return {
    toolCallId: call.id,
    name: call.function.name,
    args,
    latencyMs: 0,
    modelContent: '',
    ...partial,
  }
}

async function runListDocs(call: OpenAIToolCall): Promise<ToolExecution> {
  const t0 = Date.now()
  const args = parseArgs(call.function.arguments)
  try {
    const { status, data } = await fetchJson(`${KB_BASE_URL}/api/index`)
    if (status !== 200 || !data?.library?.documents) {
      throw new Error(`知识库目录不可用（HTTP ${status}）`)
    }
    const docs = (data.library.documents as any[]).map((d) => ({
      docId: d.docId,
      docName: d.docName ?? d.filename,
      pageCount: d.pages?.totalPages,
      chunkCount: d.chunks?.count ?? (Array.isArray(d.items) ? d.items.length : undefined),
      updatedAt: d.updatedAt,
    }))
    const result = { ok: true, tool: LIST_DOCS_TOOL_NAME, documents: docs, count: docs.length }
    const record = buildRecord(call, args, {
      ok: true,
      retryable: false,
      refs: [],
      evidenceCount: docs.length,
      source: 'local-kb-index',
      modelContent: JSON.stringify(result),
      latencyMs: Date.now() - t0,
    })
    return { ok: true, retryable: false, record, toolMessage: makeMessage(call, result) }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    const result = { ok: false, tool: LIST_DOCS_TOOL_NAME, error, retryable: false }
    const record = buildRecord(call, args, {
      ok: false,
      retryable: false,
      error,
      refs: [],
      source: 'local-kb-index',
      modelContent: JSON.stringify(result),
      latencyMs: Date.now() - t0,
    })
    return { ok: false, retryable: false, record, toolMessage: makeMessage(call, result) }
  }
}

interface DocMetricRow {
  docId: string
  docName: string
  totalPages: number
  nonEmptyPages: number
  chars: number
  chunkCount: number
  chunkSize: number
  chunkOverlap: number
  minChars: number
  maxChars: number
  avgChars: number
  embeddingDimension: number
}

function asNum(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

function summarizeMetric(rows: DocMetricRow[], metric: MetricField) {
  const ranking = rows
    .map((r) => ({ docId: r.docId, docName: r.docName, value: r[metric] }))
    .sort((a, b) => b.value - a.value || a.docId.localeCompare(b.docId))
  const max = ranking[0]
  const min = ranking[ranking.length - 1]
  return {
    metric,
    label: METRIC_FIELDS[metric],
    ranking,
    max,
    min,
    diff: max && min ? Math.round((max.value - min.value) * 100) / 100 : 0,
    sum: Math.round(ranking.reduce((a, x) => a + x.value, 0) * 100) / 100,
    count: ranking.length,
  }
}

/** W5 Day2：确定性指标对比工具，把「精确数值比较」从模型心算移到代码计算 */
async function runCompareMetrics(call: OpenAIToolCall): Promise<ToolExecution> {
  const t0 = Date.now()
  const args = parseArgs(call.function.arguments)
  const fail = (error: string): ToolExecution => {
    const payload = { ok: false, tool: METRICS_TOOL_NAME, error, retryable: true }
    const record = buildRecord(call, args, {
      ok: false,
      retryable: true,
      error,
      refs: [],
      source: 'local-kb-metrics',
      modelContent: JSON.stringify(payload),
      latencyMs: Date.now() - t0,
    })
    return { ok: false, retryable: true, record, toolMessage: makeMessage(call, payload) }
  }

  if (args.docIds !== undefined && (!Array.isArray(args.docIds) || !args.docIds.every((x) => typeof x === 'string'))) {
    return fail('docIds 必须是字符串数组；若不确定文档编号，请先调用 list_knowledge_documents')
  }
  if (args.metric !== undefined && !(typeof args.metric === 'string' && args.metric in METRIC_FIELDS)) {
    return fail(`metric 无效，可选值：${Object.keys(METRIC_FIELDS).join(', ')}`)
  }

  try {
    const { status, data } = await fetchJson(`${KB_BASE_URL}/api/index`)
    if (status !== 200 || !data?.library?.documents) {
      throw new Error(`知识库目录不可用（HTTP ${status}）`)
    }
    const all: DocMetricRow[] = (data.library.documents as any[]).map((d) => ({
      docId: String(d.docId),
      docName: String(d.docName ?? d.filename ?? d.docId),
      totalPages: asNum(d.pages?.totalPages),
      nonEmptyPages: asNum(d.pages?.nonEmptyPages),
      chars: asNum(d.pages?.chars),
      chunkCount: asNum(d.chunks?.count),
      chunkSize: asNum(d.chunks?.size),
      chunkOverlap: asNum(d.chunks?.overlap),
      minChars: asNum(d.chunks?.minChars),
      maxChars: asNum(d.chunks?.maxChars),
      avgChars: asNum(d.chunks?.avgChars),
      embeddingDimension: asNum(d.embedding?.dimension),
    }))
    const wanted = args.docIds as string[] | undefined
    const rows = wanted?.length ? all.filter((d) => wanted.includes(d.docId)) : all
    if (!rows.length) {
      return fail('未找到匹配的 docId；请先调用 list_knowledge_documents 获取准确 docId')
    }

    const metrics = Object.fromEntries(
      (Object.keys(METRIC_FIELDS) as MetricField[]).map((key) => [key, summarizeMetric(rows, key)]),
    )
    const focus = typeof args.metric === 'string' ? metrics[args.metric as MetricField] : undefined
    const result = {
      ok: true,
      tool: METRICS_TOOL_NAME,
      docIds: rows.map((r) => r.docId),
      documents: rows,
      metrics,
      ...(focus ? { focus } : {}),
      note: '以上为知识库目录的确定性统计指标，可直接用于数值比较、求差、求和与排名；不包含文档正文事实，正文事实请用 search_knowledge_base。',
    }
    const record = buildRecord(call, args, {
      ok: true,
      retryable: false,
      refs: [],
      evidenceCount: rows.length,
      source: 'local-kb-metrics',
      modelContent: JSON.stringify(result),
      latencyMs: Date.now() - t0,
    })
    return { ok: true, retryable: false, record, toolMessage: makeMessage(call, result) }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    return fail(`指标工具读取目录失败：${error}`)
  }
}

async function runSearch(call: OpenAIToolCall): Promise<ToolExecution> {
  const t0 = Date.now()
  const args = parseArgs(call.function.arguments)
  // 注入 W4 标定的 L1 零 token 拒答门禁；模型显式传参时尊重模型取值
  const forwardedArgs = { ...args, rerankThreshold: args.rerankThreshold ?? DEFAULT_AGENT_RERANK_THRESHOLD }
  try {
    const { status, data } = await fetchJson(KB_TOOL_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tool_call: {
          id: call.id,
          type: 'function',
          function: { name: SEARCH_TOOL_NAME, arguments: JSON.stringify(forwardedArgs) },
        },
      }),
    }, 25_000)

    // 参数校验失败（400）回填给模型自我修正；5xx / 网络异常视为不可恢复
    const retryable = status === 400
    const error = data?.error ?? data?.result?.error ?? (status !== 200 ? `工具服务返回 HTTP ${status}` : undefined)
    const ok = status === 200 && data?.result?.ok === true
    const result = ok ? data.result : { ok: false, tool: SEARCH_TOOL_NAME, error: error ?? '工具执行失败', retryable }

    const evidence = ok && Array.isArray(data.result.evidence) ? data.result.evidence : []
    const refs = evidence.map((e: any) => String(e.ref ?? '')).filter(Boolean)
    const modelPayload = ok
      ? {
          ok: true,
          tool: SEARCH_TOOL_NAME,
          query: data.result.query,
          rejected: data.result.rejected === true,
          ...(data.result.rejectionReason ? { rejectionReason: data.result.rejectionReason } : {}),
          ...(data.result.top1Logit !== undefined ? { top1Logit: data.result.top1Logit } : {}),
          evidence: shortenEvidence(evidence),
        }
      : result

    const record = buildRecord(call, forwardedArgs, {
      ok,
      retryable,
      error: ok ? undefined : String(error ?? '工具执行失败'),
      rejected: ok && data.result.rejected === true,
      rejectionReason: data.result?.rejectionReason,
      evidenceCount: evidence.length,
      refs,
      source: 'remote-kb',
      modelContent: JSON.stringify(modelPayload),
      latencyMs: Date.now() - t0,
    })
    return { ok, retryable, record, toolMessage: makeMessage(call, modelPayload) }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    const result = { ok: false, tool: SEARCH_TOOL_NAME, error: `工具服务不可达：${error}`, retryable: false }
    const record = buildRecord(call, forwardedArgs, {
      ok: false,
      retryable: false,
      error: result.error,
      refs: [],
      source: 'remote-kb',
      modelContent: JSON.stringify(result),
      latencyMs: Date.now() - t0,
    })
    return { ok: false, retryable: false, record, toolMessage: makeMessage(call, result) }
  }
}

export async function executeToolCall(call: OpenAIToolCall): Promise<ToolExecution> {
  switch (call.function.name) {
    case LIST_DOCS_TOOL_NAME:
      return runListDocs(call)
    case METRICS_TOOL_NAME:
      return runCompareMetrics(call)
    case SEARCH_TOOL_NAME:
      return runSearch(call)
    default:
      return {
        ok: false,
        retryable: true,
        record: buildRecord(call, parseArgs(call.function.arguments), {
          ok: false,
          retryable: true,
          error: `未知工具：${call.function.name}`,
          refs: [],
          source: 'guard',
          modelContent: JSON.stringify({ ok: false, error: `未知工具：${call.function.name}；可用工具见 tools 清单` }),
          latencyMs: 0,
        }),
        toolMessage: makeMessage(call, { ok: false, error: `未知工具：${call.function.name}` }),
      }
  }
}

/** 从最终回答中提取形如 [rag-handbook#P3] 的引用 */
export function extractRefs(answer: string): string[] {
  const found = new Set<string>()
  for (const m of answer.matchAll(/\[([a-z0-9_-]+#P\d+)\]/gi)) found.add(m[1])
  return [...found]
}

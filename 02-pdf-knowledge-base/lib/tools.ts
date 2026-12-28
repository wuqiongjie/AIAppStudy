/**
 * W4 Day4 → W5 预留：工具化知识库检索接口。
 *
 * 设计原则：
 * 1. 工具只做「证据检索与拒答门禁」，不在工具内部调用生成模型——下一步行动交给 W5 Agent 决策；
 * 2. 入参按 OpenAI Function Calling 的不可信 JSON 处理：类型宽松校验、非法参数抛出 ToolValidationError；
 * 3. `invokeRagSearchTool` 永不抛异常，返回可直接放入 role='tool' 消息 content 的结构化对象或错误对象，
 *    使 ReAct 循环能把参数错误/库为空等反馈交还给模型自我修正。
 */
import {
  DEFAULT_RERANK_WINDOW,
  parseDocIds,
  parseRetrievalMode,
  retrieveOne,
  RetrievalError,
  type RetrievalMode,
} from './retrieval'

export const RAG_SEARCH_TOOL_NAME = 'search_knowledge_base'

export const ragSearchToolSpec = {
  type: 'function' as const,
  function: {
    name: RAG_SEARCH_TOOL_NAME,
    description:
      '在企业私有 PDF 知识库中检索带文档名与页码的原文证据。语料包括：RAG 技术手册（PDF 解析、分块、Embedding、向量召回）、前端发布与故障处置手册（灰度、回滚、CDN、SSE、P1/P2 故障）、数据库与 Redis 运维手册（慢查询、联合索引、锁、主从、缓存穿透/击穿/雪崩）。仅返回检索证据，不作最终回答。',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '自包含的检索问题；多轮对话中若含「它/后者」等指代，须先补全为完整独立问题',
        },
        topK: {
          type: 'integer',
          minimum: 1,
          maximum: 6,
          description: '返回证据条数，默认 3',
        },
        mode: {
          type: 'string',
          enum: ['rerank', 'hybrid', 'dense', 'bm25'],
          description: '检索模式，默认 rerank（混合 RRF + 交叉编码器重排）',
        },
        docIds: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：限定文档范围（docId 列表）；留空表示检索全部文档',
        },
        rerankThreshold: {
          type: 'number',
          description: '可选：rerank 模式 logit 拒答阈值；Top-1 logit 低于该值时返回 rejected=true 且不给证据',
        },
      },
      required: ['query'],
    },
  },
}

export class ToolValidationError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message)
    this.name = 'ToolValidationError'
  }
}

export interface ParsedRagToolArgs {
  query: string
  topK: number
  mode: RetrievalMode
  docIds: string[]
  rerankWindow: number
  rerankThreshold?: number
}

/** 把模型可能给出的数字字符串宽松转成 number；非数字仍返回 NaN 交由范围校验拦截 */
function toNumber(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value === 'string' && value.trim() !== '') return Number(value)
  return NaN
}

export function parseRagToolArgs(raw: unknown): ParsedRagToolArgs {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ToolValidationError('工具入参必须是 JSON 对象')
  }
  const obj = raw as Record<string, unknown>
  const query = typeof obj.query === 'string' ? obj.query.trim() : ''
  if (!query) throw new ToolValidationError('query 不能为空，须为自包含的检索问题')
  if (query.length > 500) throw new ToolValidationError('query 不能超过 500 字')

  let topK = 3
  if (obj.topK !== undefined && obj.topK !== null) {
    topK = toNumber(obj.topK)
    if (!Number.isInteger(topK) || topK < 1 || topK > 6) {
      throw new ToolValidationError('topK 须为 1–6 的整数')
    }
  }

  let mode: RetrievalMode
  try {
    mode = parseRetrievalMode(obj.mode ?? 'rerank', 'rerank')
  } catch (err) {
    throw new ToolValidationError(err instanceof Error ? err.message : String(err))
  }

  let docIds: string[]
  try {
    docIds = [...new Set(parseDocIds(obj.docIds))].slice(0, 20)
  } catch (err) {
    throw new ToolValidationError(err instanceof Error ? err.message : String(err))
  }

  let rerankWindow = Math.max(topK, DEFAULT_RERANK_WINDOW)
  if (obj.rerankWindow !== undefined && obj.rerankWindow !== null) {
    rerankWindow = toNumber(obj.rerankWindow)
    if (!Number.isInteger(rerankWindow) || rerankWindow < 1 || rerankWindow > 20) {
      throw new ToolValidationError('rerankWindow 须为 1–20 的整数')
    }
  }

  let rerankThreshold: number | undefined
  if (obj.rerankThreshold !== undefined && obj.rerankThreshold !== null && obj.rerankThreshold !== '') {
    rerankThreshold = toNumber(obj.rerankThreshold)
    if (!Number.isFinite(rerankThreshold) || rerankThreshold < -20 || rerankThreshold > 20) {
      throw new ToolValidationError('rerankThreshold 须为 -20–20 之间的数字')
    }
  }

  return { query, topK, mode, docIds, rerankWindow, rerankThreshold }
}

export interface RagToolEvidence {
  ref: string
  rank: number
  docId: string
  docName: string
  page: number
  chunkId: string
  score: number
  rerankScore?: number
  text: string
}

export interface RagToolResult {
  ok: true
  tool: typeof RAG_SEARCH_TOOL_NAME
  query: string
  docIds: string[]
  mode: RetrievalMode
  rejected: boolean
  rejectionReason?: string
  top1Logit?: number
  rerankThreshold?: number
  evidence: RagToolEvidence[]
  meta: { poolScopeDocs: number; retrieveMs: number; rerankMs?: number; scoredCount?: number }
}

/** 供 W5 ReAct 循环直接调用：不抛异常，参数或检索错误以结构化 { ok: false, error } 返回给模型 */
export async function invokeRagSearchTool(
  rawArgs: unknown,
): Promise<RagToolResult | { ok: false; tool: typeof RAG_SEARCH_TOOL_NAME; error: string }> {
  try {
    const args = parseRagToolArgs(rawArgs)
    const r = await retrieveOne(args.query, args.topK, {
      mode: args.mode,
      docIds: args.docIds,
      rerankWindow: args.rerankWindow,
    })
    const top1Logit = args.mode === 'rerank' ? r.hits[0]?.rerankScore : undefined
    const rejected = args.rerankThreshold !== undefined && top1Logit !== undefined && top1Logit < args.rerankThreshold

    return {
      ok: true,
      tool: RAG_SEARCH_TOOL_NAME,
      query: args.query,
      docIds: r.docIds,
      mode: args.mode,
      rejected,
      ...(rejected
        ? {
            rejectionReason: `Top-1 重排 logit（${top1Logit!.toFixed(3)}）低于阈值 ${args.rerankThreshold}，当前资料不足以支撑该问题`,
            evidence: [],
          }
        : {
            evidence: r.hits.map((h, i) => ({
              ref: `${h.docId}#P${h.page}`,
              rank: i + 1,
              docId: h.docId,
              docName: h.docName,
              page: h.page,
              chunkId: h.chunkId,
              score: Number(h.score.toFixed(4)),
              ...(h.rerankScore !== undefined ? { rerankScore: Number(h.rerankScore.toFixed(4)) } : {}),
              text: h.text,
            })),
          }),
      ...(top1Logit !== undefined ? { top1Logit: Number(top1Logit.toFixed(4)) } : {}),
      ...(args.rerankThreshold !== undefined ? { rerankThreshold: args.rerankThreshold } : {}),
      meta: {
        poolScopeDocs: r.docIds.length,
        retrieveMs: r.retrieveMs,
        ...(r.rerank ? { rerankMs: r.rerank.rerankMs, scoredCount: r.rerank.scoredCount } : {}),
      },
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { ok: false, tool: RAG_SEARCH_TOOL_NAME, error: message }
  }
}

/** OpenAI 兼容的 role='tool' 消息构造器，W5 Agent 可直接 push 进 messages */
export function buildToolMessage(
  toolCallId: string,
  result: RagToolResult | { ok: false; tool: string; error: string },
): { role: 'tool'; tool_call_id: string; name: string; content: string } {
  return {
    role: 'tool',
    tool_call_id: toolCallId,
    name: RAG_SEARCH_TOOL_NAME,
    content: JSON.stringify(result),
  }
}

export { RetrievalError }

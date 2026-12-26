import { buildBM25Index, searchBM25, type BM25Index } from './bm25'
import { getEmbedder } from './embedding'
import type { EmbeddingInfo, IndexState, SearchHit } from './types'
import { loadIndex, searchTopK } from './vector-store'

/** 检索模式：纯稠密、纯关键词、混合融合 */
export type RetrievalMode = 'dense' | 'bm25' | 'hybrid'

/** RRF 秩常数：Cormack 等提出、Elasticsearch 采用的经验默认值 */
export const DEFAULT_RRF_K = 60

export interface RetrievalOptions {
  mode?: RetrievalMode
  rrfK?: number
  denseWeight?: number
  bm25Weight?: number
  /** 每个通道进入融合的候选窗口，默认 max(topK, 10) */
  fusionWindow?: number
}

export interface RetrievalContext {
  index: IndexState
  vectors?: number[][]
  bm25Index?: BM25Index
}

/** 检索前置条件：索引存在且向量模型与索引维度一致 */
export function assertCompatible(embedderInfo: EmbeddingInfo, index: IndexState): void {
  if (embedderInfo.dimension !== 0 && embedderInfo.dimension !== index.embedding.dimension) {
    throw new RetrievalError(
      `当前模型维度 ${embedderInfo.dimension} 与索引维度 ${index.embedding.dimension} 不一致，请重新入库`,
      409,
    )
  }
}

export function parseRetrievalMode(value: unknown, fallback: RetrievalMode = 'hybrid'): RetrievalMode {
  if (value === undefined || value === null || value === '') return fallback
  if (value === 'dense' || value === 'bm25' || value === 'hybrid') return value
  throw new RetrievalError('mode 仅支持 dense / bm25 / hybrid', 400)
}

export class RetrievalError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'RetrievalError'
  }
}

/** 按 RRF 公式融合多个排序列表：score = Σ w / (k + rank)，无需归一化不同量纲的分数 */
export function rrfFuse(
  rankings: { hits: SearchHit[]; weight: number }[],
  k = DEFAULT_RRF_K,
): SearchHit[] {
  if (k < 1) throw new RetrievalError('rrfK 须为正整数', 400)
  const merged = new Map<string, SearchHit & { rrfScore: number }>()
  for (const list of rankings) {
    list.hits.forEach((hit, idx) => {
      const rank = idx + 1
      const contribution = list.weight / (k + rank)
      const prev = merged.get(hit.chunkId)
      if (prev) {
        prev.rrfScore += contribution
        prev.denseScore ??= hit.denseScore
        prev.denseRank ??= hit.denseRank
        prev.bm25Score ??= hit.bm25Score
        prev.bm25Rank ??= hit.bm25Rank
      } else {
        merged.set(hit.chunkId, {
          ...hit,
          score: contribution,
          rrfScore: contribution,
          denseScore: hit.denseScore,
          denseRank: hit.denseRank,
          bm25Score: hit.bm25Score,
          bm25Rank: hit.bm25Rank,
        })
      }
    })
  }
  return [...merged.values()]
    .sort(
      (a, b) => b.rrfScore - a.rrfScore || (b.denseScore ?? 0) - (a.denseScore ?? 0) || a.index - b.index,
    )
    .map((hit) => ({ ...hit, score: hit.rrfScore }))
}

/** 准备检索所需的索引与中间产物：向量一次算完，供 dense / bm25 / hybrid 对照复用 */
export async function prepareRetrieval(
  queries: string[],
  options: RetrievalOptions = {},
): Promise<RetrievalContext> {
  const { mode = 'hybrid' } = options
  const index = await loadIndex()
  if (!index) throw new RetrievalError('尚未入库，请先上传 PDF', 404)

  const ctx: RetrievalContext = { index }
  if (mode !== 'bm25') {
    const embedder = getEmbedder()
    assertCompatible(embedder.info, index)
    ctx.vectors = await embedder.embed(queries)
  }
  if (mode !== 'dense') {
    ctx.bm25Index = buildBM25Index(index.items)
  }
  return ctx
}

/** 基于已准备的上下文执行指定模式检索；同一批 query 可重复调用做模式对照 */
export function runRetrieval(
  ctx: RetrievalContext,
  queries: string[],
  topK: number,
  options: RetrievalOptions = {},
): SearchHit[][] {
  const {
    mode = 'hybrid',
    rrfK = DEFAULT_RRF_K,
    denseWeight = 1,
    bm25Weight = 1,
    fusionWindow = Math.max(topK, 10),
  } = options

  const denseLists: SearchHit[][] = []
  const bm25Lists: SearchHit[][] = []

  if (mode !== 'bm25') {
    if (!ctx.vectors) throw new RetrievalError('缺少查询向量，无法执行稠密检索', 500)
    denseLists.push(
      ...ctx.vectors.map((v) =>
        searchTopK(v, ctx.index.items, fusionWindow).map((hit, idx) => ({
          ...hit,
          denseScore: hit.score,
          denseRank: idx + 1,
        })),
      ),
    )
  }
  if (mode !== 'dense') {
    if (!ctx.bm25Index) throw new RetrievalError('缺少 BM25 索引，无法执行关键词检索', 500)
    bm25Lists.push(
      ...queries.map((q) =>
        searchBM25(q, ctx.bm25Index!, fusionWindow).map((hit, idx) => ({
          ...hit,
          bm25Rank: idx + 1,
        })),
      ),
    )
  }

  if (mode === 'dense') return denseLists.map((hits) => hits.slice(0, topK))
  if (mode === 'bm25') return bm25Lists.map((hits) => hits.slice(0, topK))

  return denseLists.map((denseHits, i) =>
    rrfFuse(
      [
        { hits: denseHits, weight: denseWeight },
        { hits: bm25Lists[i], weight: bm25Weight },
      ],
      rrfK,
    ).slice(0, topK),
  )
}

/** 批量检索：评测集一次向量化全部 query，避免逐条重复调用模型 */
export async function retrieveQueries(
  queries: string[],
  topK: number,
  options: RetrievalOptions = {},
): Promise<{ index: IndexState; results: SearchHit[][]; retrieveMs: number; mode: RetrievalMode }> {
  const mode = parseRetrievalMode(options.mode)
  const t0 = Date.now()
  const ctx = await prepareRetrieval(queries, { ...options, mode })
  const results = runRetrieval(ctx, queries, topK, { ...options, mode })
  return { index: ctx.index, results, retrieveMs: Date.now() - t0, mode }
}

/** 单条问题的检索，供 /api/search 与 /api/ask 共用 */
export async function retrieveOne(
  query: string,
  topK: number,
  options: RetrievalOptions = {},
): Promise<{ index: IndexState; hits: SearchHit[]; retrieveMs: number; mode: RetrievalMode }> {
  const { index, results, retrieveMs, mode } = await retrieveQueries([query], topK, options)
  return { index, hits: results[0], retrieveMs, mode }
}

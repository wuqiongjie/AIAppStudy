import { buildBM25Index, searchBM25, type BM25Index } from './bm25'
import { getEmbedder } from './embedding'
import { getReranker } from './reranker'
import type { DocumentState, EmbeddingInfo, EmbeddedChunk, LibraryState, SearchHit } from './types'
import { cosineSimilarity, loadLibrary, searchTopK, selectDocuments } from './vector-store'

/** 检索模式：纯稠密、纯关键词、混合融合、混合召回后交叉编码器重排 */
export type RetrievalMode = 'dense' | 'bm25' | 'hybrid' | 'rerank'

/** RRF 秩常数：Cormack 等提出、Elasticsearch 采用的经验默认值 */
export const DEFAULT_RRF_K = 60

/** 进入交叉编码器精排的候选窗口：W4 Day2 窗口探针显示 5 相对 10 减少 47.8% 精排量且不损 MRR/拒答 */
export const DEFAULT_RERANK_WINDOW = 5

export interface RetrievalOptions {
  mode?: RetrievalMode
  rrfK?: number
  denseWeight?: number
  bm25Weight?: number
  /** 每个通道进入融合的候选窗口，默认 max(topK, 10) */
  fusionWindow?: number
  /** 重排候选窗口：RRF 融合后取前 N 条送交叉编码器 */
  rerankWindow?: number
  /** 检索范围：docId 列表；空数组或未传表示检索全部文档 */
  docIds?: string[]
}

export interface RerankMeta {
  model: string
  scoredCount: number
  rerankMs: number
}

export interface RetrievalContext {
  library: LibraryState
  /** 本次检索范围内的文档 */
  documents: DocumentState[]
  /** 本次检索范围内的全部块（docId 隔离后合并） */
  items: EmbeddedChunk[]
  docIds: string[]
  /** 兼容旧版单文档入口：指向范围内第一份文档 */
  index: DocumentState
  vectors?: number[][]
  /** 按查询文本索引的向量缓存，支持同一上下文下的子集/重排复用 */
  queryVectors?: Map<string, number[]>
  bm25Index?: BM25Index
}

/** 检索前置条件：范围内所有文档的向量模型与索引维度一致 */
export function assertCompatible(embedderInfo: EmbeddingInfo, documents: DocumentState[]): void {
  for (const doc of documents) {
    if (embedderInfo.dimension !== 0 && embedderInfo.dimension !== doc.embedding.dimension) {
      throw new RetrievalError(
        `文档 ${doc.filename} 索引维度 ${doc.embedding.dimension} 与当前模型维度 ${embedderInfo.dimension} 不一致，请重新入库`,
        409,
      )
    }
  }
}

export function parseRetrievalMode(value: unknown, fallback: RetrievalMode = 'hybrid'): RetrievalMode {
  if (value === undefined || value === null || value === '') return fallback
  if (value === 'dense' || value === 'bm25' || value === 'hybrid' || value === 'rerank') return value
  throw new RetrievalError('mode 仅支持 dense / bm25 / hybrid / rerank', 400)
}

export function parseDocIds(value: unknown): string[] {
  if (value === undefined || value === null || value === '') return []
  if (typeof value === 'string') return [value.trim()].filter(Boolean)
  if (Array.isArray(value) && value.every((v) => typeof v === 'string')) {
    return value.map((v) => v.trim()).filter(Boolean)
  }
  throw new RetrievalError('docIds 须为文档 ID 字符串或其数组', 400)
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
      (a, b) =>
        b.rrfScore - a.rrfScore ||
        (b.denseScore ?? 0) - (a.denseScore ?? 0) ||
        `${a.docId}:${a.index}`.localeCompare(`${b.docId}:${b.index}`),
    )
    .map((hit, idx) => ({ ...hit, score: hit.rrfScore, rrfRank: idx + 1 }))
}

/** 准备检索所需的索引与中间产物：先做 docId 范围隔离，再向量化与建 BM25 索引 */
export async function prepareRetrieval(
  queries: string[],
  options: RetrievalOptions = {},
): Promise<RetrievalContext> {
  const { mode = 'hybrid', docIds = [] } = options
  const library = await loadLibrary()
  if (library.documents.length === 0) throw new RetrievalError('尚未入库，请先上传 PDF', 404)

  let documents: DocumentState[]
  try {
    documents = selectDocuments(library, docIds)
  } catch (err) {
    throw new RetrievalError(err instanceof Error ? err.message : String(err), 404)
  }
  if (documents.length === 0) throw new RetrievalError('检索范围内没有文档', 404)

  const items = documents.flatMap((d) => d.items)
  const ctx: RetrievalContext = {
    library,
    documents,
    items,
    docIds: documents.map((d) => d.docId),
    index: documents[0],
  }
  if (mode !== 'bm25') {
    const embedder = getEmbedder()
    assertCompatible(embedder.info, documents)
    const unique = [...new Set(queries)]
    const uniqueVectors = await embedder.embed(unique)
    const map = new Map(unique.map((q, i) => [q, uniqueVectors[i]]))
    ctx.queryVectors = map
    ctx.vectors = queries.map((q) => map.get(q)!)
  }
  if (mode !== 'dense') {
    ctx.bm25Index = buildBM25Index(items)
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
    rerankWindow = Math.max(topK, DEFAULT_RERANK_WINDOW),
    fusionWindow = Math.max(topK, rerankWindow, 10),
  } = options

  const denseLists: SearchHit[][] = []
  const bm25Lists: SearchHit[][] = []

  if (mode !== 'bm25') {
    denseLists.push(
      ...queries.map((q, i) => {
        const v = ctx.queryVectors?.get(q) ?? ctx.vectors?.[i]
        if (!v) throw new RetrievalError('缺少查询向量，无法执行稠密检索', 500)
        return searchTopK(v, ctx.items, fusionWindow).map((hit, idx) => ({
          ...hit,
          denseScore: hit.score,
          denseRank: idx + 1,
        }))
      }),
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

  /**
   * 为所有候选块补齐真实稠密余弦 denseScore（包括仅由 BM25 召回的块），
   * 防止后续按 denseScore 计算「余弦拒答率」时回退到 RRF 分或重排 logit 造成量纲污染。
   * 仅作诊断与拒答字段补充，不改变 RRF 融合排序顺序。
   */
  const fillDenseScores = (lists: SearchHit[][]): SearchHit[][] => {
    const itemMap = new Map(ctx.items.map((c) => [c.id, c]))
    return lists.map((list, i) => {
      const qv = ctx.queryVectors?.get(queries[i]) ?? ctx.vectors?.[i]
      if (!qv) return list
      return list.map((h) => {
        if (h.denseScore !== undefined) return h
        const item = itemMap.get(h.chunkId)
        return item ? { ...h, denseScore: cosineSimilarity(qv, item.vector) } : h
      })
    })
  }

  if (mode === 'dense') return fillDenseScores(denseLists.map((hits) => hits.slice(0, topK)))
  if (mode === 'bm25') return bm25Lists.map((hits) => hits.slice(0, topK))

  return fillDenseScores(denseLists.map((denseHits, i) =>
    rrfFuse(
      [
        { hits: denseHits, weight: denseWeight },
        { hits: bm25Lists[i], weight: bm25Weight },
      ],
      rrfK,
    ).slice(0, mode === 'rerank' ? rerankWindow : topK),
  ))
}

/**
 * 第二阶段精排：对 RRF 候选逐条计算 query-passage 交叉编码器 logit。
 * 保留 denseScore / rrfScore / rrfRank 供诊断与拒答分回退，只把 score 覆写为重排分。
 */
export async function rerankCandidates(
  queries: string[],
  candidates: SearchHit[][],
  topK: number,
): Promise<{ results: SearchHit[][]; meta: RerankMeta }> {
  const reranker = getReranker()
  const t0 = Date.now()
  let scoredCount = 0
  // 跨查询打平候选对，一次性按 BATCH_SIZE 推理，避免小窗口（如窗口 5）每题凑不满 batch 造成的低效
  const flatPairs: { query: string; passage: string }[] = []
  for (let i = 0; i < queries.length; i++) {
    for (const h of candidates[i] ?? []) flatPairs.push({ query: queries[i], passage: h.text })
  }
  const flatScores = await reranker.scorePairs(flatPairs)
  const results: SearchHit[][] = []
  let offset = 0
  for (let i = 0; i < queries.length; i++) {
    const list = candidates[i] ?? []
    const scores = flatScores.slice(offset, offset + list.length)
    offset += list.length
    scoredCount += scores.length
    results.push(
      list
        .map((hit, j) => ({ ...hit, rerankScore: scores[j], score: scores[j] }))
        .sort((a, b) => (b.rerankScore ?? 0) - (a.rerankScore ?? 0) || (a.rrfRank ?? a.index) - (b.rrfRank ?? b.index))
        .slice(0, topK)
        .map((hit, idx) => ({ ...hit, rerankRank: idx + 1 })),
    )
  }
  return { results, meta: { model: reranker.info.model, scoredCount, rerankMs: Date.now() - t0 } }
}

/** 批量检索：评测集一次向量化全部 query，避免逐条重复调用模型 */
export async function retrieveQueries(
  queries: string[],
  topK: number,
  options: RetrievalOptions = {},
): Promise<{
  index: DocumentState
  docIds: string[]
  results: SearchHit[][]
  retrieveMs: number
  mode: RetrievalMode
  rerank?: RerankMeta
}> {
  const mode = parseRetrievalMode(options.mode)
  const t0 = Date.now()
  const ctx = await prepareRetrieval(queries, { ...options, mode })
  const candidates = runRetrieval(ctx, queries, topK, { ...options, mode })
  if (mode === 'rerank') {
    const { results, meta } = await rerankCandidates(queries, candidates, topK)
    return { index: ctx.index, docIds: ctx.docIds, results, retrieveMs: Date.now() - t0, mode, rerank: meta }
  }
  return { index: ctx.index, docIds: ctx.docIds, results: candidates, retrieveMs: Date.now() - t0, mode }
}

/** 单条问题的检索，供 /api/search 与 /api/ask 共用 */
export async function retrieveOne(
  query: string,
  topK: number,
  options: RetrievalOptions = {},
): Promise<{
  index: DocumentState
  docIds: string[]
  hits: SearchHit[]
  retrieveMs: number
  mode: RetrievalMode
  rerank?: RerankMeta
}> {
  const { index, docIds, results, retrieveMs, mode, rerank } = await retrieveQueries([query], topK, options)
  return { index, docIds, hits: results[0], retrieveMs, mode, rerank }
}

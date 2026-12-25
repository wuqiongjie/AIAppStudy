import { getEmbedder } from './embedding'
import type { EmbeddingInfo, IndexState, SearchHit } from './types'
import { loadIndex, searchTopK } from './vector-store'

/** 检索前置条件：索引存在且向量模型与索引维度一致 */
export function assertCompatible(embedderInfo: EmbeddingInfo, index: IndexState): void {
  if (embedderInfo.dimension !== 0 && embedderInfo.dimension !== index.embedding.dimension) {
    throw new RetrievalError(
      `当前模型维度 ${embedderInfo.dimension} 与索引维度 ${index.embedding.dimension} 不一致，请重新入库`,
      409,
    )
  }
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

/** 批量检索：评测集一次向量化全部 query，避免逐条重复调用模型 */
export async function retrieveQueries(
  queries: string[],
  topK: number,
): Promise<{ index: IndexState; results: SearchHit[][]; retrieveMs: number }> {
  const index = await loadIndex()
  if (!index) throw new RetrievalError('尚未入库，请先上传 PDF', 404)

  const embedder = getEmbedder()
  assertCompatible(embedder.info, index)

  const t0 = Date.now()
  const vectors = await embedder.embed(queries)
  const results = vectors.map((v) => searchTopK(v, index.items, topK))
  return { index, results, retrieveMs: Date.now() - t0 }
}

/** 单条问题的向量检索，供 /api/search 与 /api/ask 共用 */
export async function retrieveOne(
  query: string,
  topK: number,
): Promise<{ index: IndexState; hits: SearchHit[]; retrieveMs: number }> {
  const { index, results, retrieveMs } = await retrieveQueries([query], topK)
  return { index, hits: results[0], retrieveMs }
}

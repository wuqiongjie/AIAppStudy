import fs from 'node:fs/promises'
import path from 'node:path'
import type { EmbeddedChunk, IndexState, SearchHit } from './types'

const INDEX_PATH = path.join(process.cwd(), 'data', 'index.json')

/** 余弦相似度：分母为 0 时返回 0，不产生 NaN 污染排序 */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) throw new Error(`向量维度不一致：${a.length} vs ${b.length}`)
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    normA += a[i] * a[i]
    normB += b[i] * b[i]
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB)
  return denom === 0 ? 0 : dot / denom
}

export function searchTopK(
  queryVector: number[],
  items: EmbeddedChunk[],
  topK: number,
): SearchHit[] {
  return items
    .map((c) => ({
      chunkId: c.id,
      index: c.index,
      page: c.page,
      text: c.text,
      score: cosineSimilarity(queryVector, c.vector),
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
}

export async function saveIndex(state: IndexState): Promise<void> {
  await fs.mkdir(path.dirname(INDEX_PATH), { recursive: true })
  const tmp = `${INDEX_PATH}.tmp`
  await fs.writeFile(tmp, JSON.stringify(state), 'utf8')
  await fs.rename(tmp, INDEX_PATH) // 原子替换，避免读到半截 JSON
}

export async function loadIndex(): Promise<IndexState | null> {
  try {
    return JSON.parse(await fs.readFile(INDEX_PATH, 'utf8')) as IndexState
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

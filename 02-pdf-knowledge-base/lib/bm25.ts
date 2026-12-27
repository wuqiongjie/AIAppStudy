import type { Chunk, SearchHit } from './types'

/**
 * BM25 关键词检索（Okapi BM25）。
 * 不引入中文分词依赖：中文连续字串按 bigram 切分，英文/数字按词切分。
 * bigram 能覆盖「切块」「页码」「扫描件」等词组精确匹配，避免单字停用词噪声。
 */

export interface BM25Options {
  /** 词频饱和度，越大越忽略高频词重复出现的增益，默认 1.5 */
  k1?: number
  /** 文档长度归一化强度，0 为不归一化，1 为完全归一化，默认 0.75 */
  b?: number
}

export interface BM25Doc {
  id: string
  docId: string
  docName: string
  index: number
  page: number
  text: string
  terms: string[]
  tf: Map<string, number>
  length: number
}

export interface BM25Index {
  docs: BM25Doc[]
  avgDocLen: number
  df: Map<string, number>
  idf: Map<string, number>
  k1: number
  b: number
  vocabularySize: number
}

const ENGLISH_STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'is',
  'it', 'of', 'on', 'or', 'that', 'the', 'to', 'was', 'were', 'with',
])

/** 中文 bigram + 英文/数字词条切分；全角归一与小写化保证中英混排稳定 */
export function tokenize(text: string): string[] {
  const normalized = text.normalize('NFKC').toLowerCase()
  const terms: string[] = []
  const pattern = /[\u3400-\u9fff]+|[a-z0-9]+(?:[._-][a-z0-9]+)*/g
  for (const match of normalized.matchAll(pattern)) {
    const token = match[0]
    if (/^[\u3400-\u9fff]+$/.test(token)) {
      // 仅取 bigram：丢弃「的」「了」等单字虚词，避免几乎每块都命中的噪声
      for (let i = 0; i < token.length - 1; i++) terms.push(token.slice(i, i + 2))
    } else if (!ENGLISH_STOPWORDS.has(token)) {
      terms.push(token)
    }
  }
  return terms
}

export function buildBM25Index(chunks: Chunk[], options: BM25Options = {}): BM25Index {
  const k1 = options.k1 ?? 1.5
  const b = options.b ?? 0.75
  const docs: BM25Doc[] = chunks.map((c) => {
    const terms = tokenize(c.text)
    const tf = new Map<string, number>()
    for (const t of terms) tf.set(t, (tf.get(t) ?? 0) + 1)
    return {
      id: c.id,
      docId: c.docId,
      docName: c.docName,
      index: c.index,
      page: c.page,
      text: c.text,
      terms,
      tf,
      length: terms.length,
    }
  })

  const df = new Map<string, number>()
  for (const doc of docs) {
    for (const term of doc.tf.keys()) df.set(term, (df.get(term) ?? 0) + 1)
  }

  const N = docs.length
  const idf = new Map<string, number>()
  for (const [term, docFreq] of df) {
    // 加 0.5 平滑，保证 df=N 时 IDF 仍为正，且不会出现负 IDF
    idf.set(term, Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5)))
  }

  return {
    docs,
    avgDocLen: docs.length ? docs.reduce((sum, d) => sum + d.length, 0) / docs.length : 0,
    df,
    idf,
    k1,
    b,
    vocabularySize: df.size,
  }
}

/** 关键词检索：只返回至少命中一个词项的块，分数无上界 */
export function searchBM25(query: string, idx: BM25Index, topK: number): SearchHit[] {
  const queryTerms = [...new Set(tokenize(query))]
  if (!queryTerms.length || !idx.docs.length || idx.avgDocLen === 0) return []

  const hits: SearchHit[] = []
  for (const doc of idx.docs) {
    let score = 0
    for (const term of queryTerms) {
      const tf = doc.tf.get(term)
      const weight = idx.idf.get(term)
      if (!tf || !weight) continue
      const denom = tf + idx.k1 * (1 - idx.b + (idx.b * doc.length) / idx.avgDocLen)
      score += weight * ((tf * (idx.k1 + 1)) / denom)
    }
    if (score > 0) {
      hits.push({
        chunkId: doc.id,
        docId: doc.docId,
        docName: doc.docName,
        index: doc.index,
        page: doc.page,
        text: doc.text,
        score,
        bm25Score: score,
      })
    }
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, topK)
}

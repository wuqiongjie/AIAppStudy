/** W4 Day2：多文档索引、docId 隔离与跨文档检索共用的领域类型 */

export interface PageText {
  /** 从 1 开始的页码 */
  page: number
  text: string
}

export interface ParseStats {
  totalPages: number
  nonEmptyPages: number
  chars: number
  parseMs: number
}

export interface ChunkOptions {
  /** 单块目标字符上限 */
  size: number
  /** 相邻块重叠字符数 */
  overlap: number
}

export interface Chunk {
  /** 全局唯一块 ID（含 docId 前缀，避免不同文档同页同序号冲突） */
  id: string
  /** 所属文档 ID */
  docId: string
  /** 所属文档文件名，用于跨文档引用展示 */
  docName: string
  index: number
  /** 块来源页码（1-based），逐页切块保证引用可定位 */
  page: number
  text: string
  chars: number
}

export interface ChunkStats extends ChunkOptions {
  count: number
  minChars: number
  maxChars: number
  avgChars: number
  chunkMs: number
}

export interface EmbeddedChunk extends Chunk {
  vector: number[]
}

export interface EmbeddingInfo {
  provider: 'local' | 'openai-compatible'
  model: string
  dimension: number
}

/** 单文档索引：旧版 IndexState 语义，现作为文档库中的一个条目 */
export interface DocumentState {
  /** 稳定文档 ID（由文件名派生，重复上传同名文件视为替换） */
  docId: string
  filename: string
  createdAt: string
  pages: ParseStats
  chunks: ChunkStats
  embedding: EmbeddingInfo
  embedMs: number
  items: EmbeddedChunk[]
}

/** 兼容旧版单文档索引类型别名 */
export type IndexState = DocumentState

/** 多文档索引库：data/index.json 的当前结构 */
export interface LibraryState {
  version: 2
  updatedAt: string
  documents: DocumentState[]
}

export interface SearchHit {
  chunkId: string
  docId: string
  docName: string
  index: number
  page: number
  text: string
  /** 当前检索模式下的排序分数（dense=余弦、bm25=BM25、hybrid=RRF、rerank=logit） */
  score: number
  /** 融合模式诊断：稠密通道分数与名次（1-based） */
  denseScore?: number
  denseRank?: number
  /** 融合模式诊断：关键词通道分数与名次（1-based） */
  bm25Score?: number
  bm25Rank?: number
  /** 融合模式诊断：RRF 合并分数 */
  rrfScore?: number
  /** 融合模式诊断：RRF 融合后的名次（1-based，重排前） */
  rrfRank?: number
  /** 重排模式诊断：交叉编码器原始 logit 与精排名次（1-based） */
  rerankScore?: number
  rerankRank?: number
}

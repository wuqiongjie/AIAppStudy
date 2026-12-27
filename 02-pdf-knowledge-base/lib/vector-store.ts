import fs from 'node:fs/promises'
import path from 'node:path'
import type { DocumentState, EmbeddedChunk, LibraryState, SearchHit } from './types'

const INDEX_PATH = path.join(process.cwd(), 'data', 'index.json')

/** 文件名派生稳定 docId：同名重复上传执行替换，评测集可稳定引用 */
export function docIdFromFilename(filename: string): string {
  const stem = filename.replace(/\.pdf$/i, '').normalize('NFKC').toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (!stem) return `doc-${Date.now().toString(36)}`
  return stem.length <= 80 ? stem : stem.slice(0, 72) + '-' + hash8(stem)
}

function hash8(text: string): string {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(36).slice(0, 8)
}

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
      docId: c.docId,
      docName: c.docName,
      index: c.index,
      page: c.page,
      text: c.text,
      score: cosineSimilarity(queryVector, c.vector),
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
}

/** 把旧版单文档 index.json 迁移为 docId 隔离的多文档库（幂等） */
function normalizeLibrary(raw: unknown): LibraryState {
  const obj = raw as Partial<LibraryState> & Partial<DocumentState>
  if (Array.isArray(obj?.documents)) {
    return {
      version: 2,
      updatedAt: obj.updatedAt ?? new Date().toISOString(),
      documents: obj.documents.map((doc) => ({
        ...doc,
        docId: doc.docId || docIdFromFilename(doc.filename),
        items: doc.items.map((item) => ({
          ...item,
          docId: item.docId || doc.docId || docIdFromFilename(doc.filename),
          docName: item.docName || doc.filename,
          id: item.id.includes(':') ? item.id : `${doc.docId || docIdFromFilename(doc.filename)}:${item.id}`,
        })),
      })),
    }
  }
  if (obj && Array.isArray(obj.items)) {
    const legacy = obj as DocumentState
    const docId = docIdFromFilename(legacy.filename)
    const doc: DocumentState = {
      ...legacy,
      docId,
      items: legacy.items.map((item) => ({
        ...item,
        docId,
        docName: legacy.filename,
        id: item.id.includes(':') ? `${docId}:${item.id.split(':').slice(1).join(':')}` : `${docId}:${item.id}`,
      })),
    }
    return { version: 2, updatedAt: new Date().toISOString(), documents: [doc] }
  }
  return { version: 2, updatedAt: new Date().toISOString(), documents: [] }
}

export async function loadLibrary(): Promise<LibraryState> {
  try {
    return normalizeLibrary(JSON.parse(await fs.readFile(INDEX_PATH, 'utf8')))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { version: 2, updatedAt: new Date().toISOString(), documents: [] }
    }
    throw err
  }
}

async function writeLibrary(state: LibraryState): Promise<void> {
  await fs.mkdir(path.dirname(INDEX_PATH), { recursive: true })
  const tmp = `${INDEX_PATH}.tmp`
  await fs.writeFile(tmp, JSON.stringify(state), 'utf8')
  await fs.rename(tmp, INDEX_PATH) // 原子替换，避免读到半截 JSON
}

/** 新增或替换指定 docId 的文档，不影响库内其他文档 */
export async function saveDocument(doc: DocumentState): Promise<LibraryState> {
  const library = await loadLibrary()
  const idx = library.documents.findIndex((d) => d.docId === doc.docId)
  if (idx >= 0) library.documents[idx] = doc
  else library.documents.push(doc)
  library.updatedAt = new Date().toISOString()
  await writeLibrary(library)
  return library
}

/** 删除单个文档记录；返回是否命中 */
export async function deleteDocument(docId: string): Promise<boolean> {
  const library = await loadLibrary()
  const next = library.documents.filter((d) => d.docId !== docId)
  if (next.length === library.documents.length) return false
  library.documents = next
  library.updatedAt = new Date().toISOString()
  await writeLibrary(library)
  return true
}

/** 按 docIds 选择参与检索的文档；空数组/undefined 表示全部文档 */
export function selectDocuments(
  library: LibraryState,
  docIds?: string[],
): DocumentState[] {
  if (!docIds || docIds.length === 0) return library.documents
  const wanted = new Set(docIds)
  const picked = library.documents.filter((d) => wanted.has(d.docId))
  if (picked.length !== wanted.size) {
    const missing = [...wanted].filter((id) => !library.documents.some((d) => d.docId === id))
    throw new Error(`文档不存在：${missing.join(', ')}`)
  }
  return picked
}

/** 兼容旧版单文档读取入口 */
export async function loadIndex(docId?: string): Promise<DocumentState | null> {
  const library = await loadLibrary()
  if (library.documents.length === 0) return null
  if (docId) return library.documents.find((d) => d.docId === docId) ?? null
  return library.documents[0]
}

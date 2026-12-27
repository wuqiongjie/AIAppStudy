import { NextResponse } from 'next/server'
import { chunkPages, validateChunkOptions } from '@/lib/chunker'
import { getEmbedder } from '@/lib/embedding'
import { parsePdf } from '@/lib/pdf'
import { docIdFromFilename, loadLibrary, saveDocument } from '@/lib/vector-store'
import type { EmbeddedChunk, DocumentState } from '@/lib/types'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const MAX_BYTES = 15 * 1024 * 1024

export async function POST(request: Request) {
  const t0 = Date.now()
  try {
    const form = await request.formData()
    const file = form.get('file')
    if (!(file instanceof File)) {
      return NextResponse.json({ error: '请选择 PDF 文件' }, { status: 400 })
    }
    if (!file.name.toLowerCase().endsWith('.pdf')) {
      return NextResponse.json({ error: '仅支持 .pdf 文件' }, { status: 400 })
    }
    if (file.size > MAX_BYTES) {
      return NextResponse.json({ error: 'PDF 大小上限为 15MB' }, { status: 400 })
    }

    const bytes = new Uint8Array(await file.arrayBuffer())
    const header = new TextDecoder().decode(bytes.slice(0, 5))
    if (header !== '%PDF-') {
      return NextResponse.json({ error: '文件头不是 %PDF-，不是合法 PDF' }, { status: 400 })
    }

    const num = (key: string) => {
      const raw = form.get(key)
      return raw === null || raw === '' ? undefined : Number(raw)
    }
    const options = validateChunkOptions({ size: num('size'), overlap: num('overlap') })
    const customDocId = typeof form.get('docId') === 'string' ? String(form.get('docId')).trim() : ''
    const docId = customDocId || docIdFromFilename(file.name)
    if (!/^[a-zA-Z0-9\u4e00-\u9fff_-]{1,80}$/.test(docId)) {
      return NextResponse.json({ error: 'docId 仅允许字母、数字、中文、下划线与连字符（≤80 字）' }, { status: 400 })
    }
    const existing = await loadLibrary()
    const replaced = existing.documents.some((d) => d.docId === docId)

    // 三段管线：解析 → 分块 → Embedding，每段耗时单独透出便于观察瓶颈
    const { pages, stats: parseStats } = await parsePdf(bytes)
    const { chunks, stats: chunkStats } = chunkPages(pages, options, docId, file.name)

    const embedder = getEmbedder()
    const te = Date.now()
    const vectors = await embedder.embed(chunks.map((c) => c.text))
    const embedMs = Date.now() - te

    const embeddingInfo = { ...embedder.info }
    if (vectors.length > 0) {
      const dim = vectors[0].length
      if (embeddingInfo.dimension === 0) embeddingInfo.dimension = dim
      const mismatch = vectors.findIndex((v) => v.length !== embeddingInfo.dimension)
      if (mismatch >= 0) {
        return NextResponse.json(
          { error: `第 ${mismatch + 1} 个向量维度与模型声明不一致` },
          { status: 500 },
        )
      }
    }

    const items: EmbeddedChunk[] = chunks.map((c, i) => ({ ...c, vector: vectors[i] }))
    const state: DocumentState = {
      docId,
      filename: file.name,
      createdAt: new Date().toISOString(),
      pages: parseStats,
      chunks: chunkStats,
      embedding: embeddingInfo,
      embedMs,
      items,
    }
    await saveDocument(state)

    return NextResponse.json({
      docId: state.docId,
      filename: state.filename,
      replaced,
      documentCount: existing.documents.length + (replaced ? 0 : 1),
      pages: parseStats,
      chunks: chunkStats,
      embedding: embeddingInfo,
      embedMs,
      totalMs: Date.now() - t0,
      items: items.map(({ vector, ...rest }) => ({
        ...rest,
        vectorPreview: vector.slice(0, 8).map((v) => Number(v.toFixed(4))),
      })),
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const status = /未从 PDF|size 须|overlap 须|docId 仅允许/.test(message) ? 400 : 500
    return NextResponse.json({ error: message }, { status })
  }
}

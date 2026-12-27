import { NextResponse } from 'next/server'
import type { DocumentState } from '@/lib/types'
import { deleteDocument, loadLibrary } from '@/lib/vector-store'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const toView = (doc: DocumentState) => {
  const { items, ...meta } = doc
  return {
    ...meta,
    items: items.map(({ vector, ...rest }) => ({
      ...rest,
      vectorPreview: vector.slice(0, 8).map((v) => Number(v.toFixed(4))),
    })),
  }
}

export async function GET() {
  const library = await loadLibrary()
  return NextResponse.json({
    library: { version: library.version, updatedAt: library.updatedAt, documents: library.documents.map(toView) },
    // 兼容 W4 Day1 单文档读取入口
    index: library.documents.length ? toView(library.documents[0]) : null,
  })
}

export async function DELETE(request: Request) {
  const url = new URL(request.url)
  const docId = url.searchParams.get('docId')?.trim() ?? ''
  if (!docId) return NextResponse.json({ error: '请通过 docId 指定要删除的文档' }, { status: 400 })
  const deleted = await deleteDocument(docId)
  if (!deleted) return NextResponse.json({ error: `文档不存在：${docId}` }, { status: 404 })
  const library = await loadLibrary()
  return NextResponse.json({ deleted: docId, library: { version: library.version, updatedAt: library.updatedAt, documents: library.documents.map(toView) } })
}

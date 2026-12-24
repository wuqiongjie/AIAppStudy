import { NextResponse } from 'next/server'
import { getEmbedder } from '@/lib/embedding'
import { loadIndex, searchTopK } from '@/lib/vector-store'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as { query?: unknown; topK?: unknown }
    const query = typeof body.query === 'string' ? body.query.trim() : ''
    const topK = body.topK === undefined ? 3 : Number(body.topK)
    if (!query) return NextResponse.json({ error: '请输入检索问题' }, { status: 400 })
    if (!Number.isInteger(topK) || topK < 1 || topK > 10) {
      return NextResponse.json({ error: 'topK 须为 1–10 的整数' }, { status: 400 })
    }

    const index = await loadIndex()
    if (!index) {
      return NextResponse.json({ error: '尚未入库，请先上传 PDF' }, { status: 404 })
    }

    const embedder = getEmbedder()
    if (embedder.info.dimension !== 0 && embedder.info.dimension !== index.embedding.dimension) {
      return NextResponse.json(
        {
          error: `当前模型维度 ${embedder.info.dimension} 与索引维度 ${index.embedding.dimension} 不一致，请重新入库`,
        },
        { status: 409 },
      )
    }

    const [queryVec] = await embedder.embed([query])
    return NextResponse.json({
      query,
      topK,
      embedding: index.embedding,
      hits: searchTopK(queryVec, index.items, topK),
    })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    )
  }
}

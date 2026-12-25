import { NextResponse } from 'next/server'
import { retrieveOne, RetrievalError } from '@/lib/retrieval'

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

    const { index, hits } = await retrieveOne(query, topK)
    return NextResponse.json({
      query,
      topK,
      embedding: index.embedding,
      hits,
    })
  } catch (err) {
    const status = err instanceof RetrievalError ? err.status : 500
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status },
    )
  }
}

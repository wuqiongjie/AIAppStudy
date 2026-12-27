import { NextResponse } from 'next/server'
import {
  DEFAULT_RERANK_WINDOW,
  DEFAULT_RRF_K,
  parseDocIds,
  parseRetrievalMode,
  retrieveOne,
  RetrievalError,
} from '@/lib/retrieval'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as {
      query?: unknown
      topK?: unknown
      mode?: unknown
      rrfK?: unknown
      rerankWindow?: unknown
      docIds?: unknown
    }
    const query = typeof body.query === 'string' ? body.query.trim() : ''
    const topK = body.topK === undefined ? 3 : Number(body.topK)
    const mode = parseRetrievalMode(body.mode)
    const rrfK = body.rrfK === undefined ? DEFAULT_RRF_K : Number(body.rrfK)
    const rerankWindow = body.rerankWindow === undefined ? Math.max(topK, DEFAULT_RERANK_WINDOW) : Number(body.rerankWindow)
    const docIds = parseDocIds(body.docIds)
    if (!query) return NextResponse.json({ error: '请输入检索问题' }, { status: 400 })
    if (!Number.isInteger(topK) || topK < 1 || topK > 10) {
      return NextResponse.json({ error: 'topK 须为 1–10 的整数' }, { status: 400 })
    }
    if (!Number.isInteger(rrfK) || rrfK < 1 || rrfK > 1000) {
      return NextResponse.json({ error: 'rrfK 须为 1–1000 的整数' }, { status: 400 })
    }
    if (!Number.isInteger(rerankWindow) || rerankWindow < 1 || rerankWindow > 20) {
      return NextResponse.json({ error: 'rerankWindow 须为 1–20 的整数' }, { status: 400 })
    }

    const { index, docIds: scopeDocIds, hits, retrieveMs, rerank } =
      await retrieveOne(query, topK, { mode, rrfK, rerankWindow, docIds })
    return NextResponse.json({
      query,
      topK,
      mode,
      rrfK,
      rerankWindow,
      docIds: scopeDocIds,
      documents: { count: scopeDocIds.length, primary: index.filename },
      embedding: index.embedding,
      hits,
      rerank,
      timings: { retrieveMs },
    })
  } catch (err) {
    const status = err instanceof RetrievalError ? err.status : 500
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status },
    )
  }
}

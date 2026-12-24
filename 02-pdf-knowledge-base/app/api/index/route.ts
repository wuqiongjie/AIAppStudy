import { NextResponse } from 'next/server'
import { loadIndex } from '@/lib/vector-store'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET() {
  const index = await loadIndex()
  if (!index) return NextResponse.json({ index: null })
  const { items, ...meta } = index
  return NextResponse.json({
    index: {
      ...meta,
      items: items.map(({ vector, ...rest }) => ({
        ...rest,
        vectorPreview: vector.slice(0, 8).map((v) => Number(v.toFixed(4))),
      })),
    },
  })
}

/**
 * W5 Day3：会话记忆管理端点（列表 / 详情 / 新建 / 删除）。
 * 会话状态为单机内存态，绑定 x-client-id 前缀以降低跨客户端误读风险。
 */
import { NextResponse } from 'next/server'
import {
  createSession,
  deleteSession,
  getSession,
  listSessions,
  sanitizeSessionId,
  sessionSnapshot,
} from '@/lib/agent/memory'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function scopedId(request: Request, raw: unknown): string {
  const client = (request.headers.get('x-client-id') ?? '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32)
  const base = sanitizeSessionId(raw)
  if (!client || base.startsWith(`${client}__`)) return base
  return sanitizeSessionId(`${client}__${base}`)
}

export async function GET(request: Request) {
  const url = new URL(request.url)
  const raw = url.searchParams.get('sessionId')
  const current = raw ? getSession(scopedId(request, raw)) : undefined
  return NextResponse.json({
    sessions: listSessions().filter((s) => s.sessionId.startsWith((request.headers.get('x-client-id') ?? '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32))),
    current: current ? sessionSnapshot(current) : null,
  })
}

export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
  const id = scopedId(request, body?.sessionId ?? `s-${Date.now().toString(36)}`)
  const state = createSession(id)
  return NextResponse.json({ session: sessionSnapshot(state) })
}

export async function DELETE(request: Request) {
  const url = new URL(request.url)
  const raw = url.searchParams.get('sessionId')
  if (!raw) return NextResponse.json({ error: 'sessionId 必填' }, { status: 400 })
  const id = scopedId(request, raw)
  const ok = deleteSession(id)
  return NextResponse.json({ deleted: ok, sessionId: id })
}

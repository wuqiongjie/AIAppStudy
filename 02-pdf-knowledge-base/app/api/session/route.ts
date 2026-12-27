import { NextResponse } from 'next/server'
import { deleteSession, getSession, listSessions, SessionError, validateSessionId } from '@/lib/session'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** GET：不带 sessionId 返回会话列表摘要；带 sessionId 返回完整会话轮次 */
export async function GET(request: Request) {
  try {
    const raw = new URL(request.url).searchParams.get('sessionId')
    if (raw !== null && raw.trim() !== '') {
      const sessionId = validateSessionId(raw)
      const session = await getSession(sessionId)
      if (!session) return NextResponse.json({ error: `会话不存在：${sessionId}` }, { status: 404 })
      return NextResponse.json({ session })
    }
    return NextResponse.json({ sessions: await listSessions() })
  } catch (err) {
    const status = err instanceof SessionError ? err.status : 500
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status })
  }
}

/** DELETE ?sessionId=：清空指定会话，不影响文档索引库 */
export async function DELETE(request: Request) {
  try {
    const raw = new URL(request.url).searchParams.get('sessionId')
    if (!raw || !raw.trim()) {
      return NextResponse.json({ error: '请通过 sessionId 指定要删除的会话' }, { status: 400 })
    }
    const sessionId = validateSessionId(raw)
    const deleted = await deleteSession(sessionId)
    if (!deleted) return NextResponse.json({ error: `会话不存在：${sessionId}` }, { status: 404 })
    return NextResponse.json({ deleted: sessionId })
  } catch (err) {
    const status = err instanceof SessionError ? err.status : 500
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status })
  }
}

import { getForm } from '@/lib/store'

export const runtime = 'nodejs'

type Context = { params: Promise<{ id: string }> }

/** 取单个表单定义：渲染器只认这份数据，不认生成时的内存状态。 */
export async function GET(_req: Request, { params }: Context) {
  const { id } = await params
  const form = await getForm(id)
  if (!form) {
    return Response.json({ error: `表单不存在：${id}` }, { status: 404 })
  }
  return Response.json({ form })
}

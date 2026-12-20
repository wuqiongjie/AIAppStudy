import { validateSubmission, type Submission } from '@/lib/form-contract'
import { getForm, listSubmissions, newId, saveSubmission } from '@/lib/store'

export const runtime = 'nodejs'

type Context = { params: Promise<{ id: string }> }

/** 某表单的提交列表：数据管理面板的数据源。 */
export async function GET(_req: Request, { params }: Context) {
  const { id } = await params
  const form = await getForm(id)
  if (!form) {
    return Response.json({ error: `表单不存在：${id}` }, { status: 404 })
  }
  return Response.json({ submissions: await listSubmissions(id) })
}

/**
 * 通用提交端点：全站只有一个，表单差异全部由 URL 里的 id 承载。
 * 服务端按表单定义动态构造校验规则，不信任前端传来的任何字段。
 */
export async function POST(req: Request, { params }: Context) {
  const { id } = await params
  const form = await getForm(id)
  if (!form) {
    return Response.json({ error: `表单不存在：${id}` }, { status: 404 })
  }

  const body: unknown = await req.json()
  const data = (body as { data?: unknown } | null)?.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return Response.json({ error: '提交数据必须是对象' }, { status: 400 })
  }

  const parsed = validateSubmission(form, data)
  if (!parsed.success) {
    return Response.json(
      {
        error: '提交数据校验失败',
        details: parsed.error.issues.map((issue) => {
          // Zod 4 的 unrecognized_keys 没有 path，字段信息在 keys 里。
          if (issue.code === 'unrecognized_keys') {
            return { field: issue.keys.join(', '), message: '不允许提交未定义的字段' }
          }
          return { field: issue.path.join('.'), message: issue.message }
        }),
      },
      { status: 400 },
    )
  }

  const submission: Submission = {
    id: newId('sub'),
    formId: id,
    data: parsed.data,
    submittedAt: new Date().toISOString(),
  }
  await saveSubmission(submission)

  return Response.json({ submission }, { status: 201 })
}

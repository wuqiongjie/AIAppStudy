import { listForms } from '@/lib/store'

export const runtime = 'nodejs'

/** 表单定义列表：管理入口，也是「刷新页面后还能找到表单」的证据。 */
export async function GET() {
  return Response.json({ forms: await listForms() })
}

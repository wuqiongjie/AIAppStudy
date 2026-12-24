import { extractText, getDocumentProxy } from 'unpdf'
import type { PageText, ParseStats } from './types'

/** 统一换行与多余空白，保留段落结构 */
export function normalizePageText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\f/g, '')
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * 解析 PDF 为逐页纯文本。
 * 逐页抽取而非 mergePages，是为了给每个分块保留准确页码，便于后续引用定位。
 */
export async function parsePdf(data: Uint8Array): Promise<{
  pages: PageText[]
  stats: ParseStats
}> {
  const t0 = Date.now()
  const pdf = await getDocumentProxy(data)
  const { totalPages, text } = await extractText(pdf, { mergePages: false })

  const pages: PageText[] = text.map((raw, i) => ({
    page: i + 1,
    text: normalizePageText(raw),
  }))
  const nonEmptyPages = pages.filter((p) => p.text.length > 0).length
  const chars = pages.reduce((sum, p) => sum + p.text.length, 0)

  if (nonEmptyPages === 0) {
    throw new Error('未从 PDF 中抽取到文字，疑似扫描件/图片型 PDF；本阶段仅支持文本型 PDF')
  }

  return {
    pages,
    stats: {
      totalPages,
      nonEmptyPages,
      chars,
      parseMs: Date.now() - t0,
    },
  }
}

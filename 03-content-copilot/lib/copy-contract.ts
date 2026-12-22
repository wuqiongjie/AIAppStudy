import { z } from 'zod'

/**
 * 文案数据契约 — W2 Day4。
 * 与表单契约同构：schema 只做结构校验，脏数据收敛在 normalize 层，
 * 不让「模型多写了几个字」这类问题演变成整次生成失败。
 */

export const copySchema = z.object({
  headline: z.string().min(1),
  subheadline: z.string().min(1),
  benefits: z.array(z.string().min(1)).length(3),
  cta: z.string().min(1),
})

export type GeneratedCopy = z.infer<typeof copySchema>

/** 字段级兜底截断：只防异常长输出，正常结果原样保留。 */
function clip(value: string, max: number): string {
  const trimmed = String(value).trim().replace(/\s+/g, ' ')
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed
}

/**
 * AI 产物 -> 可展示文案。
 * 与 normalizeGeneratedForm 同一定位：这里是「AI 输出不可信」的收敛边界。
 */
export function normalizeGeneratedCopy(input: GeneratedCopy): GeneratedCopy {
  return {
    headline: clip(input.headline, 40),
    subheadline: clip(input.subheadline, 100),
    benefits: input.benefits.map((item) => clip(item, 60)),
    cta: clip(input.cta, 16),
  }
}

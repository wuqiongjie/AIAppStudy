import { z } from 'zod'

/**
 * 表单结构的唯一契约。
 *
 * 关键认知（W2 Day2 实测）：DeepSeek 走 OpenAI-compatible provider 的
 * JSON mode（supportsStructuredOutputs 默认 false），schema 并不会发给模型，
 * 只在本地做「校验 + 类型推导」。模型输出的结构稳定性靠 SYSTEM_PROMPT 钉死。
 * 因此这里的 .describe() 主要是给代码读者和 IDE 提示看，模型看不到。
 */
export const formSchema = z.object({
  title: z.string().describe('表单标题'),
  fields: z
    .array(
      z.object({
        label: z.string().describe('字段标签'),
        type: z.enum(['text', 'email', 'textarea', 'select']).describe('字段类型'),
        required: z.boolean().describe('是否必填'),
        options: z
          .array(z.string())
          .optional()
          .describe('select 类型的下拉选项，其它类型不要此字段'),
      }),
    )
    .describe('字段列表'),
})

/** 从 schema 反推前端类型，避免手写接口与 schema 漂移。 */
export type GeneratedForm = z.infer<typeof formSchema>

/**
 * JSON mode 下的结构稳定性完全依赖 prompt。
 * 实测教训：只给「生成表单」这种自然语言描述，模型会自作主张包一层 form、
 * 把 options 变成 {label,value}[]、塞入 submit 等额外字段，导致 Zod 校验失败。
 * 修复：给出精确 JSON 样例 + 明确的字段规则，连续 3 次输出结构完全一致。
 */
export const SYSTEM_PROMPT = `你是一个表单配置生成器。严格按照下面的 JSON 结构输出，不要增加任何外层包裹，不要添加示例以外的字段。
JSON 结构示例：
{
  "title": "表单标题字符串",
  "fields": [
    { "label": "字段标签", "type": "text | email | textarea | select 四选一", "required": true 或 false },
    { "label": "下拉字段标签", "type": "select", "required": true, "options": ["选项1", "选项2"] }
  ]
}
规则：只输出上述结构的 JSON；type 只能是 text/email/textarea/select；options 仅在 type=select 时提供，且为字符串数组；不要输出 Markdown 代码块。`

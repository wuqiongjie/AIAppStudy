import { z } from 'zod'

/**
 * 表单数据契约：生成、持久化、校验、渲染四处共用同一份定义。
 *
 * W2 Day2 实测结论：DeepSeek 走 JSON mode，schema 不会发给模型，
 * 结构稳定性靠 SYSTEM_PROMPT；Zod 只负责本地校验和类型推导。
 * W2 Day3 补充：字段必须有稳定英文 key，否则中文 label 当数据 key 会重名覆盖。
 */

const FIELD_TYPES = ['text', 'email', 'textarea', 'select'] as const

/** 模型输出层：key 放宽为可选，缺失时由服务端规范化补齐，避免模型偶发漏字段导致整体失败。 */
export const generatedFormSchema = z.object({
  title: z.string().min(1),
  fields: z
    .array(
      z.object({
        key: z.string().optional(),
        label: z.string().min(1),
        type: z.enum(FIELD_TYPES),
        required: z.boolean(),
        options: z.array(z.string()).optional(),
      }),
    )
    .min(1),
})

export type GeneratedForm = z.infer<typeof generatedFormSchema>

/** 持久化层：key 必填且为合法标识符。 */
export const formFieldSchema = z.object({
  key: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/, '字段 key 必须是英文字母开头的标识符'),
  label: z.string().min(1),
  type: z.enum(FIELD_TYPES),
  required: z.boolean(),
  options: z.array(z.string()).optional(),
})

export const formDefinitionSchema = z.object({
  id: z.string(),
  title: z.string(),
  fields: z.array(formFieldSchema).min(1),
  createdAt: z.string(),
})

export const submissionSchema = z.object({
  id: z.string(),
  formId: z.string(),
  data: z.record(z.string(), z.string()),
  submittedAt: z.string(),
})

export type FormField = z.infer<typeof formFieldSchema>
export type FormDefinition = z.infer<typeof formDefinitionSchema>
export type Submission = z.infer<typeof submissionSchema>

/**
 * JSON mode 下结构稳定性完全依赖 prompt。
 * 教训：模型会自作主张包一层 form、把 options 变成 {label,value}[]、塞入 submit 字段。
 */
export const SYSTEM_PROMPT = `你是一个表单配置生成器。严格按照下面的 JSON 结构输出，不要增加任何外层包裹，不要添加示例以外的字段。
JSON 结构示例：
{
  "title": "表单标题字符串",
  "fields": [
    { "key": "full_name", "label": "字段标签", "type": "text | email | textarea | select 四选一", "required": true 或 false },
    { "key": "course_type", "label": "下拉字段标签", "type": "select", "required": true, "options": ["选项1", "选项2"] }
  ]
}
规则：
1. 只输出上述结构的 JSON；type 只能是 text/email/textarea/select。
2. key 是每个字段稳定的英文标识符：小写字母开头，只含字母、数字、下划线，同一表单内不重复，不要用中文 label 当 key。
3. options 仅在 type=select 时提供，且为字符串数组；其它类型不要此字段。
4. 不要输出 Markdown 代码块。`

const KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/

/** 模型没给 key 时的兜底映射：只覆盖常见中文字段，其余退化为 field_N。 */
const LABEL_KEY_HINTS: Array<[RegExp, string]> = [
  [/姓名|名字|name/i, 'name'],
  [/邮箱|邮件|email/i, 'email'],
  [/手机|电话|phone|tel/i, 'phone'],
  [/公司|企业|company/i, 'company'],
  [/备注|说明|remark|note/i, 'remark'],
  [/订单|order/i, 'order_no'],
  [/课程|类型|course|type/i, 'course_type'],
  [/团队|规模|team/i, 'team_size'],
]

function normalizeKey(field: GeneratedForm['fields'][number], index: number, used: Set<string>) {
  const raw = typeof field.key === 'string' ? field.key.trim() : ''
  let key = KEY_PATTERN.test(raw) ? raw : ''

  if (!key) {
    const hint = LABEL_KEY_HINTS.find(([pattern]) => pattern.test(field.label))
    key = hint ? hint[1] : `field_${index + 1}`
  }
  // 同表单 key 冲突时加后缀，保证提交数据不会互相覆盖。
  if (used.has(key)) {
    let suffix = 2
    while (used.has(`${key}_${suffix}`)) suffix += 1
    key = `${key}_${suffix}`
  }
  used.add(key)
  return key
}

/**
 * 把模型输出规范化成可持久化的表单定义（不含 id / createdAt）。
 * 这是「AI 产物」进入「通用链路」的边界：脏数据在这里收敛。
 */
export function normalizeGeneratedForm(input: GeneratedForm): Omit<FormDefinition, 'id' | 'createdAt'> {
  const used = new Set<string>()
  return {
    title: input.title.trim() || '未命名表单',
    fields: input.fields.map((field, index) => {
      const options =
        field.type === 'select'
          ? (field.options ?? []).map((option) => String(option).trim()).filter(Boolean)
          : undefined

      if (field.type === 'select' && !options?.length) {
        throw new Error(`下拉字段「${field.label}」缺少选项`)
      }

      return {
        key: normalizeKey(field, index, used),
        label: field.label.trim() || `字段${index + 1}`,
        type: field.type,
        required: Boolean(field.required),
        ...(options ? { options } : {}),
      }
    }),
  }
}

/**
 * 按表单定义动态构造校验规则。
 * 三条纪律：服务端独立校验、.strict() 拒绝未定义字段、失败返回中文字段级错误。
 */
export function validateSubmission(definition: FormDefinition, data: unknown) {
  // 明确约束为 string -> string，避免 ZodTypeAny 让 z.object 的推断值退化成 unknown。
  const shape: Record<string, z.ZodType<string, string>> = {}

  for (const field of definition.fields) {
    let rule = z.string()
    if (field.required) rule = rule.min(1, `${field.label} 必填`)
    if (field.type === 'email') {
      // 空值交给上面的必填规则处理，避免两条错误同时命中同一个字段。
      rule = rule.refine(
        (value) => !value || z.email().safeParse(value).success,
        `${field.label} 格式不正确`,
      )
    }
    if (field.type === 'select' && field.options?.length) {
      rule = rule.refine(
        (value) => field.options!.includes(value),
        `${field.label} 选项无效`,
      )
    }
    shape[field.key] = rule
  }

  return z.object(shape).strict().safeParse(data)
}

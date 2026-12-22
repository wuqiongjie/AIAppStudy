/**
 * 可组合 Prompt 模板层 — W2 Day4
 *
 * 设计动机（来自 W2 Day2 实测）：
 * DeepSeek 走 JSON mode，schema 不会发给模型，结构稳定性 100% 依赖 system prompt。
 * 原先 prompt 是散落在 form-contract.ts 里的一个长字符串，新增文案能力时若照抄一遍
 * 「只输出 JSON / 不要代码块 / key 要英文」这类通用规则，两处极易漂移。
 *
 * 因此拆成可复用片段：角色（who） + 通用纪律（how） + 场景（context） + 输出契约（what）。
 * 组装函数是纯函数，返回确定字符串，便于快照对比与回归验证。
 *
 * 查证记录（2026-12-22）：AI SDK v7 无内建 prompt template 引擎，官方实践就是
 * 模板字符串自行组合；本机 7.1.15 的 generateText 同时接受 system 与 instructions，
 * 既有调用沿用 system 以保持已验证行为不变。
 */

/** 所有结构化生成任务共享的硬约束。 */
const OUTPUT_DISCIPLINE = `严格遵守以下规则：
1. 只输出一个 JSON 对象，不要外层包裹（例如不要再包一层 "form" 或 "copy"），不要 Markdown 代码块，不要任何解释文字。
2. 输出必须是合法 JSON：键和值都用双引号，不能有尾随逗号。
3. 严格遵循下方 JSON 结构示例，不要增加示例以外的字段。
4. 字段值必须满足示例中标注的类型与取值约束。`

/** 角色层：决定专业视角与语气。 */
const ROLES = {
  form: '你是一位资深的产品设计师，擅长把自然语言需求转化为清晰、可用的表单字段定义。',
  copy: '你是一位资深的营销文案专家，擅长为建站 SaaS 客户撰写高转化的落地页文案。',
} as const

/** 输出契约层：精确 JSON 样例，是 JSON mode 下真正的「结构指令」。 */
const CONTRACTS = {
  form: `JSON 结构示例：
{
  "title": "表单标题字符串",
  "fields": [
    { "key": "full_name", "label": "字段标签", "type": "text | email | textarea | select 四选一", "required": true 或 false },
    { "key": "course_type", "label": "下拉字段标签", "type": "select", "required": true, "options": ["选项1", "选项2"] }
  ]
}
补充规则：
1. key 是每个字段稳定的英文标识符：小写字母开头，只含字母、数字、下划线，同一表单内不重复，不要用中文 label 当 key。
2. options 仅在 type=select 时提供，且为字符串数组；其它类型不要此字段。`,
  copy: `JSON 结构示例：
{
  "headline": "主标题，12-25 字，突出核心价值",
  "subheadline": "副标题，25-60 字，说明适用人群与场景",
  "benefits": ["卖点一，10-20 字", "卖点二，10-20 字", "卖点三，10-20 字"],
  "cta": "行动号召按钮文案，4-8 字"
}
补充规则：
1. benefits 固定为 3 条独立短句的字符串数组，不要嵌套对象。
2. 所有文案使用中文，不要输出 Markdown 标记或 emoji。`,
} as const

export type PromptKind = keyof typeof ROLES

/** 场景层：可选行业上下文，提升输出与业务的贴合度。 */
function sceneLine(scene?: string): string {
  const trimmed = scene?.trim()
  return trimmed ? `业务场景：${trimmed}。请结合该场景的用语与用户关注点。` : ''
}

/**
 * 组装 system prompt。
 * 固定顺序：角色 → 通用纪律 → 场景 → 输出契约。
 * 纯函数，同样输入必得同样输出，便于快照测试。
 */
export function buildSystemPrompt(kind: PromptKind, scene?: string): string {
  return [ROLES[kind], OUTPUT_DISCIPLINE, sceneLine(scene), CONTRACTS[kind]]
    .filter(Boolean)
    .join('\n\n')
}

/**
 * 组装 user prompt。
 * DeepSeek JSON mode 强制要求 prompt 中出现 "json" 字样，否则返回 400，
 * 因此这里显式带上「以 JSON 格式」，把该约束收敛在一处。
 */
export function buildUserPrompt(kind: PromptKind, requirement: string): string {
  const label = kind === 'form' ? '表单' : '文案'
  return `请以 JSON 格式生成${label}：${requirement}`
}

/** 供复盘与测试核对：当前模板的版本标识。 */
export const TEMPLATE_VERSION = '2026-12-22/v1'

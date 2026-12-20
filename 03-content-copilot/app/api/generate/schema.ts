/**
 * W2 Day3 起，表单契约收敛到 lib/form-contract.ts，供生成、提交、前端共用。
 * 此处保留原路径的再导出，避免生成接口与历史笔记里的路径失联。
 */
export {
  generatedFormSchema as formSchema,
  SYSTEM_PROMPT,
  normalizeGeneratedForm,
} from '@/lib/form-contract'
export type { GeneratedForm } from '@/lib/form-contract'

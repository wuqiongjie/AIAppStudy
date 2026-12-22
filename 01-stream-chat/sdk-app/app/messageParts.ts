import type { UIMessage } from 'ai'

/**
 * UIMessage parts 解析 — W2 Day4 晚间续（reasoner 折叠展示）。
 *
 * 服务端 toUIMessageStream 已把 reasoning-delta 聚合成
 * { type:'reasoning', text, state } 的 part，普通回答是 { type:'text', text }。
 * 两类 part 在同一条消息的 parts 数组里并存，这里把它们分开取，
 * 让推理过程可折叠展示，而不混进回答正文。
 *
 * 没有推理的模型（如 deepseek-chat）parts 里不含 reasoning，reasoningOf 返回空，
 * 前端不渲染折叠块——对既有行为零影响。
 */

type Part = UIMessage['parts'][number]

/** 取回答正文：仅 text part，保持原有行为不变。 */
export function textOf(message: UIMessage): string {
  return message.parts
    .filter((part): part is Extract<Part, { type: 'text' }> => part.type === 'text')
    .map((part) => part.text)
    .join('')
}

/** 取推理增量：合并所有 reasoning part 的文本，并标记是否仍在流式生成。 */
export function reasoningOf(message: UIMessage): { text: string; streaming: boolean } {
  const reasoning = message.parts.filter(
    (part): part is Extract<Part, { type: 'reasoning' }> => part.type === 'reasoning',
  )
  return {
    text: reasoning.map((part) => part.text).join(''),
    streaming: reasoning.some((part) => part.state === 'streaming'),
  }
}

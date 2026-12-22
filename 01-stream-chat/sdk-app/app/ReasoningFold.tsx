'use client'

/**
 * 推理过程折叠块 — W2 Day4 晚间续。
 *
 * DeepSeek reasoner 会先输出 reasoning_content（思考过程），
 * 再输出正式回答。两者在 UIMessage 里是不同类型的 part，
 * 这里把推理单独放进 <details>，默认折叠，避免长思考过程淹没回答。
 *
 * 流式期间 state='streaming'，摘要实时显示字数与「生成中」；
 * 不设 open 属性（非受控），用户展开后随文本继续增长也能实时看到。
 */
export default function ReasoningFold({
  text,
  streaming,
}: {
  text: string
  streaming: boolean
}) {
  if (!text) return null

  return (
    <details className="reasoning">
      <summary>
        <span className="reasoning-icon">思考过程</span>
        <span className="reasoning-meta">
          {text.length} 字{streaming ? ' · 生成中…' : ''}
        </span>
      </summary>
      <div className="reasoning-body">{text}</div>
    </details>
  )
}

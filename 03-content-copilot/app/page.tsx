'use client'

import { useState } from 'react'

type Field = {
  label: string
  type: 'text' | 'email' | 'textarea' | 'select'
  required: boolean
  options?: string[]
}
type Form = { title: string; fields: Field[] }

const EXAMPLES = [
  '为瑜伽馆生成「体验课预约」表单，含姓名、邮箱、课程类型下拉、备注',
  '为电商生成「商品售后申请」表单，含订单号、商品类型、问题描述、图片说明',
  '为 SaaS 生成「试用申请」表单，含公司名称、工作邮箱、团队规模、使用场景',
]

/** 把 AI 返回的结构渲染成真实可交互表单——这就是「AI 生成 UI」的落点。 */
function FormPreview({ form }: { form: Form }) {
  return (
    <div className="form-preview">
      <h3>{form.title}</h3>
      <form onSubmit={(e) => e.preventDefault()}>
        {form.fields.map((field, i) => (
          <div className="field" key={i}>
            <label>
              {field.label}
              {field.required && <span className="req">*</span>}
            </label>
            {field.type === 'textarea' ? (
              <textarea placeholder={`请输入${field.label}`} />
            ) : field.type === 'select' ? (
              <select defaultValue="">
                <option value="" disabled>请选择{field.label}</option>
                {field.options?.map((opt, j) => <option key={j} value={opt}>{opt}</option>)}
              </select>
            ) : (
              <input
                type={field.type === 'email' ? 'email' : 'text'}
                placeholder={`请输入${field.label}`}
              />
            )}
          </div>
        ))}
        <button type="submit" className="submit-btn">提交</button>
      </form>
    </div>
  )
}

export default function Page() {
  const [prompt, setPrompt] = useState('')
  const [form, setForm] = useState<Form | null>(null)
  const [raw, setRaw] = useState<Form | null>(null)
  const [usage, setUsage] = useState<Record<string, unknown> | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  async function generate(text: string) {
    if (!text.trim()) return
    setLoading(true)
    setError('')
    setForm(null)
    try {
      const res = await fetch('/api/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: text }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || '生成失败')
      setForm(data.form)
      setRaw(data.form)
      setUsage(data.usage)
    } catch (e) {
      setError(e instanceof Error ? e.message : '生成失败')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="wrap">
      <header>
        <h1>表单 Copilot</h1>
        <p>用自然语言描述需求，AI 输出结构化 JSON，前端实时渲染成可交互表单 · W2 Day2 项目③</p>
      </header>

      <section className="panel">
        <h2>描述你要的表单</h2>
        <div className="input-row">
          <textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="例如：为健身房生成会员注册表单，含姓名、手机号、健身目标等"
          />
          <button onClick={() => generate(prompt)} disabled={loading || !prompt.trim()}>
            {loading ? '生成中…' : '生成表单'}
          </button>
        </div>
        <div className="examples">
          {EXAMPLES.map((ex, i) => (
            <span key={i} className="chip" onClick={() => { setPrompt(ex); generate(ex) }}>
              {ex.slice(0, 18)}…
            </span>
          ))}
        </div>
        {error && <div className="error">生成失败：{error}</div>}
      </section>

      <section className="panel">
        <h2>表单预览</h2>
        {form ? <FormPreview form={form} /> : <div className="empty">生成后将在这里渲染表单</div>}
        {raw && (
          <>
            <details>
              <summary>查看 AI 返回的结构化 JSON</summary>
              <pre>{JSON.stringify(raw, null, 2)}</pre>
            </details>
            {usage && <div className="meta">Token 用量：{JSON.stringify(usage)}</div>}
          </>
        )}
      </section>
    </div>
  )
}

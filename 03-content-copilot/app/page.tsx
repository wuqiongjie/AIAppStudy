'use client'

import { useState } from 'react'

import type { FormDefinition, Submission } from '@/lib/form-contract'

const EXAMPLES = [
  '为瑜伽馆生成「体验课预约」表单，含姓名、邮箱、课程类型下拉、备注',
  '为电商生成「商品售后申请」表单，含订单号、商品类型、问题描述、图片说明',
  '为 SaaS 生成「试用申请」表单，含公司名称、工作邮箱、团队规模、使用场景',
]

function messageOf(data: unknown, fallback: string): string {
  const payload = data as { error?: string; details?: Array<{ field: string; message: string }> }
  if (Array.isArray(payload?.details) && payload.details.length) {
    return payload.details.map((item) => `${item.field || '字段'}: ${item.message}`).join('；')
  }
  return payload?.error || fallback
}

async function fetchSubmissions(id: string): Promise<Submission[]> {
  const res = await fetch(`/api/forms/${encodeURIComponent(id)}/submissions`)
  const data = await res.json()
  if (!res.ok) throw new Error(messageOf(data, '读取提交记录失败'))
  return data.submissions as Submission[]
}

/**
 * 按字段定义渲染真实表单。
 * noValidate 是刻意保留的：让数据走到服务端做动态校验，才能验证校验器本身。
 */
function FormPreview({
  form,
  onSubmit,
  submitting,
}: {
  form: FormDefinition
  onSubmit: (values: Record<string, string>) => void
  submitting: boolean
}) {
  const [values, setValues] = useState<Record<string, string>>({})
  const setValue = (key: string, value: string) => setValues((prev) => ({ ...prev, [key]: value }))

  return (
    <div className="form-preview">
      <h3>{form.title}</h3>
      <div className="form-id">formId：<code>{form.id}</code></div>
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          onSubmit(values)
        }}
      >
        {form.fields.map((field) => (
          <div className="field" key={field.key}>
            <label htmlFor={`f-${field.key}`}>
              {field.label}
              {field.required && <span className="req">*</span>}
              <span className="field-key"> key: {field.key}</span>
            </label>
            {field.type === 'textarea' ? (
              <textarea
                id={`f-${field.key}`}
                value={values[field.key] ?? ''}
                onChange={(e) => setValue(field.key, e.target.value)}
                placeholder={`请输入${field.label}`}
              />
            ) : field.type === 'select' ? (
              <select
                id={`f-${field.key}`}
                value={values[field.key] ?? ''}
                onChange={(e) => setValue(field.key, e.target.value)}
              >
                <option value="">请选择{field.label}</option>
                {field.options?.map((option) => (
                  <option key={option} value={option}>{option}</option>
                ))}
              </select>
            ) : (
              <input
                id={`f-${field.key}`}
                type={field.type === 'email' ? 'email' : 'text'}
                value={values[field.key] ?? ''}
                onChange={(e) => setValue(field.key, e.target.value)}
                placeholder={`请输入${field.label}`}
              />
            )}
          </div>
        ))}
        <button type="submit" className="submit-btn" disabled={submitting}>
          {submitting ? '提交中…' : '提交'}
        </button>
      </form>
    </div>
  )
}

export default function Page() {
  const [prompt, setPrompt] = useState('')
  const [definition, setDefinition] = useState<FormDefinition | null>(null)
  const [raw, setRaw] = useState<FormDefinition | null>(null)
  const [usage, setUsage] = useState<Record<string, unknown> | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const [receipt, setReceipt] = useState<Submission | null>(null)
  const [submissions, setSubmissions] = useState<Submission[]>([])

  const [lookupId, setLookupId] = useState('')
  const [lookupError, setLookupError] = useState('')

  async function generate(text: string) {
    if (!text.trim()) return
    setLoading(true)
    setError('')
    setDefinition(null)
    setRaw(null)
    setReceipt(null)
    setSubmitError('')
    setSubmissions([])
    try {
      const res = await fetch('/api/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: text }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(messageOf(data, '生成失败'))
      setDefinition(data.form)
      setRaw(data.form)
      setUsage(data.usage)
      setLookupId(data.formId)
    } catch (e) {
      setError(e instanceof Error ? e.message : '生成失败')
    } finally {
      setLoading(false)
    }
  }

  async function submit(values: Record<string, string>) {
    if (!definition) return
    setSubmitting(true)
    setSubmitError('')
    setReceipt(null)
    try {
      const res = await fetch(`/api/forms/${definition.id}/submissions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: values }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(messageOf(data, '提交失败'))
      setReceipt(data.submission)
      setSubmissions(await fetchSubmissions(definition.id))
    } catch (e) {
      setSubmitError(e instanceof Error ? e.message : '提交失败')
    } finally {
      setSubmitting(false)
    }
  }

  async function reloadSubmissions() {
    if (!definition) return
    try {
      setSubmissions(await fetchSubmissions(definition.id))
      setLookupError('')
    } catch (e) {
      setLookupError(e instanceof Error ? e.message : '读取失败')
    }
  }

  async function loadById() {
    const id = lookupId.trim()
    if (!id) return
    setLookupError('')
    try {
      const res = await fetch(`/api/forms/${encodeURIComponent(id)}`)
      const data = await res.json()
      if (!res.ok) throw new Error(messageOf(data, '加载失败'))
      setDefinition(data.form)
      setRaw(data.form)
      setUsage(null)
      setReceipt(null)
      setSubmitError('')
      setSubmissions(await fetchSubmissions(id))
    } catch (e) {
      setLookupError(e instanceof Error ? e.message : '加载失败')
    }
  }

  return (
    <div className="wrap">
      <header>
        <h1>表单 Copilot</h1>
        <p>自然语言 → AI 生成表单定义 → 入库 → 通用提交端点 → 数据面板 · W2 Day3 通用提交闭环</p>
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
        {definition ? (
          <FormPreview
            key={definition.id}
            form={definition}
            onSubmit={submit}
            submitting={submitting}
          />
        ) : (
          <div className="empty">生成后将在这里渲染表单</div>
        )}
        {submitError && <div className="error">提交失败：{submitError}</div>}
        {receipt && (
          <div className="receipt">
            提交成功 · 回执 ID：<code>{receipt.id}</code>
          </div>
        )}
        {raw && (
          <>
            <details>
              <summary>查看入库的表单定义 JSON</summary>
              <pre>{JSON.stringify(raw, null, 2)}</pre>
            </details>
            {usage && <div className="meta">Token 用量：{JSON.stringify(usage)}</div>}
          </>
        )}
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>提交数据（{submissions.length}）</h2>
          <button className="small-btn" onClick={reloadSubmissions} disabled={!definition}>
            刷新数据
          </button>
        </div>
        <table className="data-table">
          <thead>
            <tr><th>提交时间</th><th>数据</th><th>提交 ID</th></tr>
          </thead>
          <tbody>
            {submissions.length ? (
              submissions.map((item) => (
                <tr key={item.id}>
                  <td>{new Date(item.submittedAt).toLocaleString('zh-CN')}</td>
                  <td><code>{JSON.stringify(item.data)}</code></td>
                  <td><code>{item.id}</code></td>
                </tr>
              ))
            ) : (
              <tr><td colSpan={3} className="empty">暂无提交数据</td></tr>
            )}
          </tbody>
        </table>
      </section>

      <section className="panel">
        <h2>按 formId 重新加载（验证持久化）</h2>
        <div className="lookup-row">
          <input
            value={lookupId}
            onChange={(e) => setLookupId(e.target.value)}
            placeholder="粘贴生成时返回的 formId"
          />
          <button className="small-btn" onClick={loadById} disabled={!lookupId.trim()}>
            加载表单
          </button>
        </div>
        {lookupError && <div className="error">加载失败：{lookupError}</div>}
        <div className="meta">刷新页面后仍可用这个 formId 取回定义与提交记录。</div>
      </section>
    </div>
  )
}

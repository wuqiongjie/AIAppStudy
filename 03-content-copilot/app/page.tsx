'use client'

import { useState } from 'react'

import type { FormDefinition, Submission } from '@/lib/form-contract'
import type { GeneratedCopy } from '@/lib/copy-contract'

const FORM_EXAMPLES = [
  '为瑜伽馆生成「体验课预约」表单，含姓名、邮箱、课程类型下拉、备注',
  '为电商生成「商品售后申请」表单，含订单号、商品类型、问题描述、图片说明',
  '为 SaaS 生成「试用申请」表单，含公司名称、工作邮箱、团队规模、使用场景',
]

const COPY_EXAMPLES = [
  '为瑜伽馆写官网首页文案，突出体验课与私教，面向都市白领',
  '为电商售后系统写落地页文案，强调响应快、流程透明',
  '为 SaaS 试用申请页写文案，面向中小企业主，突出零门槛接入',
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

/** 把结构化文案渲染成落地页首屏的样子，验证「JSON 能直接变 UI」。 */
function CopyPreview({ copy }: { copy: GeneratedCopy }) {
  return (
    <div className="copy-preview">
      <div className="copy-label">主标题</div>
      <h3>{copy.headline}</h3>
      <div className="copy-label">副标题</div>
      <p className="copy-sub">{copy.subheadline}</p>
      <div className="copy-label">核心卖点</div>
      <ul className="copy-benefits">
        {copy.benefits.map((item, index) => (
          <li key={index}>{item}</li>
        ))}
      </ul>
      <div className="copy-label">行动号召</div>
      <button type="button" className="copy-cta">{copy.cta}</button>
    </div>
  )
}

/**
 * 流式预览：DeepPartial 的字段可能只有一半 title 或缺失 label，
 * 这里刻意宽容渲染——片段只用于展示进度，绝不作为入库依据。
 */
type PartialForm = {
  title?: string
  fields?: Array<{
    key?: string
    label?: string
    type?: string
    required?: boolean
    options?: string[]
  }>
}

function StreamPreview({
  form,
  done,
  notice,
}: {
  form: PartialForm | null
  done: boolean
  notice?: string
}) {
  const fields = form?.fields ?? []
  return (
    <div className="form-preview stream-preview">
      <h3>{form?.title || '正在生成标题…'}</h3>
      <div className="stream-status">
        {done ? '已完成校验并入库' : notice || `已接收 ${fields.length} 个字段…`}
      </div>
      {fields.map((field, index) => (
        <div className="field" key={field.key ?? index}>
          <label>
            {field.label || `字段 ${index + 1}`}
            {field.required && <span className="req">*</span>}
            <span className="field-key"> {field.type || 'type 待定'}</span>
          </label>
          <input disabled placeholder="流式预览，生成完成后可提交" />
        </div>
      ))}
      {!done && <div className="empty">字段正在逐个到达…</div>}
    </div>
  )
}

export default function Page() {
  const [mode, setMode] = useState<'copy' | 'form'>('copy')

  // 文案生成状态
  const [copyPrompt, setCopyPrompt] = useState('')
  const [scene, setScene] = useState('')
  const [copy, setCopy] = useState<GeneratedCopy | null>(null)
  const [copyUsage, setCopyUsage] = useState<Record<string, unknown> | null>(null)
  const [copyAttempts, setCopyAttempts] = useState(1)
  const [copyLoading, setCopyLoading] = useState(false)
  const [copyError, setCopyError] = useState('')
  const [copied, setCopied] = useState(false)

  // 表单生成与提交状态（W2 Day3 全链路，保持不变）
  const [prompt, setPrompt] = useState('')
  const [definition, setDefinition] = useState<FormDefinition | null>(null)
  const [raw, setRaw] = useState<FormDefinition | null>(null)
  const [usage, setUsage] = useState<Record<string, unknown> | null>(null)
  const [attempts, setAttempts] = useState(1)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  // 流式生成状态（W2 Day4 下午续 + 晚间重试）
  const [streaming, setStreaming] = useState(false)
  const [streamForm, setStreamForm] = useState<PartialForm | null>(null)
  const [streamDone, setStreamDone] = useState(false)
  const [streamNotice, setStreamNotice] = useState('')

  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const [receipt, setReceipt] = useState<Submission | null>(null)
  const [submissions, setSubmissions] = useState<Submission[]>([])

  const [lookupId, setLookupId] = useState('')
  const [lookupError, setLookupError] = useState('')

  async function generateCopy(text: string) {
    if (!text.trim()) return
    setCopyLoading(true)
    setCopyError('')
    setCopy(null)
    setCopied(false)
    try {
      const res = await fetch('/api/copy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: text, scene }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(messageOf(data, '生成失败'))
      setCopy(data.copy)
      setCopyUsage(data.usage)
      setCopyAttempts(data.attempts ?? 1)
    } catch (e) {
      setCopyError(e instanceof Error ? e.message : '生成失败')
    } finally {
      setCopyLoading(false)
    }
  }

  async function copyJson() {
    if (!copy) return
    try {
      await navigator.clipboard.writeText(JSON.stringify(copy, null, 2))
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      setCopyError('复制失败，请在下方 JSON 中手动选择')
    }
  }

  /** SSE 逐块解析：data: 行可能跨 chunk，必须按 \n\n 分帧并保留残包。 */
  async function generateStream(text: string) {
    if (!text.trim()) return
    setStreaming(true)
    setStreamForm(null)
    setStreamDone(false)
    setStreamNotice('')
    setError('')
    setDefinition(null)
    setRaw(null)
    setReceipt(null)
    setSubmissions([])
    try {
      const res = await fetch('/api/generate/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: text }),
      })
      if (!res.ok) {
        const data = await res.json()
        throw new Error(messageOf(data, '流式生成失败'))
      }
      const reader = res.body?.getReader()
      if (!reader) throw new Error('响应不支持流式读取')
      const decoder = new TextDecoder()
      let buffer = ''
      const handleEvent = (raw: string) => {
        const line = raw.split('\n').find((item) => item.startsWith('data:'))
        if (!line) return
        let event: {
          type: string
          form?: PartialForm
          message?: string
          formId?: string
          attempts?: number
          usage?: Record<string, unknown>
        }
        try {
          event = JSON.parse(line.slice(5).trim())
        } catch {
          return
        }
        if (event.type === 'partial') setStreamForm(event.form ?? null)
        if (event.type === 'retry') {
          // 结构校验失败后服务端重新推流：清空旧片段，避免两轮预览叠加。
          setStreamForm(null)
          setStreamNotice(event.message || '结构校验未通过，正在重试…')
        }
        if (event.type === 'error') throw new Error(event.message || '流式生成失败')
        if (event.type === 'done' && event.form) {
          const done = event.form as unknown as FormDefinition
          setDefinition(done)
          setRaw(done)
          setUsage(event.usage ?? null)
          setAttempts(event.attempts ?? 1)
          setLookupId(event.formId ?? done.id)
          setStreamDone(true)
        }
      }
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const frames = buffer.split('\n\n')
        buffer = frames.pop() ?? ''
        for (const frame of frames) handleEvent(frame)
      }
      if (buffer.trim()) handleEvent(buffer)
    } catch (e) {
      setError(e instanceof Error ? e.message : '流式生成失败')
    } finally {
      setStreaming(false)
    }
  }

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
      setAttempts(data.attempts ?? 1)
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
        <h1>文案 · 表单 Copilot</h1>
        <p>同一套 Prompt 模板骨架，两种结构化输出 · W2 Day4 文案生成能力</p>
      </header>

      <div className="tabs">
        <button type="button" className={`tab ${mode === 'copy' ? 'active' : ''}`} onClick={() => setMode('copy')}>
          文案生成
        </button>
        <button type="button" className={`tab ${mode === 'form' ? 'active' : ''}`} onClick={() => setMode('form')}>
          表单生成
        </button>
      </div>

      {mode === 'copy' ? (
        <>
          <section className="panel">
            <h2>描述你要的文案</h2>
            <div className="input-row">
              <textarea
                value={copyPrompt}
                onChange={(e) => setCopyPrompt(e.target.value)}
                placeholder="例如：为瑜伽馆写官网首页文案，突出体验课，面向都市白领"
              />
              <button onClick={() => generateCopy(copyPrompt)} disabled={copyLoading || !copyPrompt.trim()}>
                {copyLoading ? '生成中…' : '生成文案'}
              </button>
            </div>
            <div className="scene-row">
              <label htmlFor="scene">业务场景（可选，注入模板的上下文层）</label>
              <input
                id="scene"
                value={scene}
                onChange={(e) => setScene(e.target.value)}
                placeholder="例如：面向都市白领的瑜伽馆官网首页"
              />
            </div>
            <div className="examples">
              {COPY_EXAMPLES.map((ex, i) => (
                <span key={i} className="chip" onClick={() => { setCopyPrompt(ex); generateCopy(ex) }}>
                  {ex.slice(0, 18)}…
                </span>
              ))}
            </div>
            {copyError && <div className="error">生成失败：{copyError}</div>}
          </section>

          <section className="panel">
            <div className="panel-head">
              <h2>文案预览</h2>
              {copy && (
                <button type="button" className="small-btn" onClick={copyJson}>
                  {copied ? '已复制' : '复制 JSON'}
                </button>
              )}
            </div>
            {copy ? (
              <CopyPreview copy={copy} />
            ) : (
              <div className="empty">生成后将在这里渲染落地页文案</div>
            )}
            {copy && (
              <>
                <details>
                  <summary>查看结构化输出 JSON</summary>
                  <pre>{JSON.stringify(copy, null, 2)}</pre>
                </details>
                {copyAttempts > 1 && <div className="meta retry-badge">结构校验重试 {copyAttempts - 1} 次后成功</div>}
                {copyUsage && <div className="meta">Token 用量：{JSON.stringify(copyUsage)}</div>}
              </>
            )}
          </section>
        </>
      ) : (
        <>
          <section className="panel">
            <h2>描述你要的表单</h2>
            <div className="input-row">
              <textarea
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="例如：为健身房生成会员注册表单，含姓名、手机号、健身目标等"
              />
              <div className="btn-col">
                <button onClick={() => generate(prompt)} disabled={loading || streaming || !prompt.trim()}>
                  {loading ? '生成中…' : '生成表单'}
                </button>
                <button className="stream-btn" onClick={() => generateStream(prompt)} disabled={loading || streaming || !prompt.trim()}>
                  {streaming ? '流式中…' : '流式生成'}
                </button>
              </div>
            </div>
            <div className="examples">
              {FORM_EXAMPLES.map((ex, i) => (
                <span key={i} className="chip" onClick={() => { setPrompt(ex); generate(ex) }}>
                  {ex.slice(0, 18)}…
                </span>
              ))}
            </div>
            <div className="meta">「流式生成」边生成边渲染字段，完成后统一校验入库；片段不直接进入提交链路。</div>
            {error && <div className="error">生成失败：{error}</div>}
          </section>

          <section className="panel">
            <h2>表单预览</h2>
            {streaming ? (
              <StreamPreview form={streamForm} done={streamDone} notice={streamNotice} />
            ) : definition ? (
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
                {attempts > 1 && <div className="meta retry-badge">结构校验重试 {attempts - 1} 次后成功</div>}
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
        </>
      )}
    </div>
  )
}

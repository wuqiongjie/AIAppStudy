'use client'

import { useEffect, useState } from 'react'

interface ChunkView {
  id: string
  index: number
  page: number
  text: string
  chars: number
  vectorPreview: number[]
}

interface IngestResult {
  docId: string
  filename: string
  pages: { totalPages: number; nonEmptyPages: number; chars: number; parseMs: number }
  chunks: { count: number; size: number; overlap: number; minChars: number; maxChars: number; avgChars: number; chunkMs: number }
  embedding: { provider: string; model: string; dimension: number }
  embedMs: number
  totalMs: number
  items: ChunkView[]
}

interface IndexView extends Omit<IngestResult, 'totalMs'> {
  createdAt: string
}

interface Hit {
  chunkId: string
  index: number
  page: number
  text: string
  score: number
}

export default function Home() {
  const [file, setFile] = useState<File | null>(null)
  const [size, setSize] = useState(320)
  const [overlap, setOverlap] = useState(48)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [result, setResult] = useState<IngestResult | null>(null)
  const [query, setQuery] = useState('')
  const [topK, setTopK] = useState(3)
  const [hits, setHits] = useState<Hit[] | null>(null)

  useEffect(() => {
    fetch('/api/index')
      .then((r) => r.json())
      .then((d: { index: IndexView | null }) => {
        if (d.index) {
          setResult({ ...d.index, totalMs: d.index.pages.parseMs + d.index.chunks.chunkMs + d.index.embedMs })
          setSize(d.index.chunks.size)
          setOverlap(d.index.chunks.overlap)
        }
      })
      .catch(() => {})
  }, [])

  async function handleIngest() {
    if (!file) return setError('请先选择 PDF 文件')
    setBusy(true)
    setError('')
    setStatus('正在解析 PDF、分块并计算向量（首次加载本地模型约需 15–30 秒）…')
    setHits(null)
    try {
      const form = new FormData()
      form.append('file', file)
      form.append('size', String(size))
      form.append('overlap', String(overlap))
      const res = await fetch('/api/ingest', { method: 'POST', body: form })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error ?? '入库失败')
      setResult(data as IngestResult)
      setStatus(`入库完成：${data.filename}（${data.chunks.count} 块）`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setStatus('')
    } finally {
      setBusy(false)
    }
  }

  async function handleSearch() {
    if (!query.trim()) return setError('请输入检索词')
    setBusy(true)
    setError('')
    try {
      const res = await fetch('/api/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, topK }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error ?? '检索失败')
      setHits(data.hits as Hit[])
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const items = result?.items ?? []

  return (
    <div className="wrap">
      <header>
        <h1>项目② PDF 知识库问答 · W3 Day1</h1>
        <p>解析 → 分块 → Embedding 三段管线已打通；当前页面提供分块与语义相似度自检，问答生成将在 W4 接入</p>
      </header>

      <section className="panel">
        <div className="panel-head">
          <h2>1. 上传 PDF 并入库</h2>
          <span className="stage-tag">解析 · 分块 · 向量化</span>
        </div>
        <div className="upload-row">
          <input type="file" accept=".pdf,application/pdf" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          <button onClick={handleIngest} disabled={busy || !file}>
            {busy ? '处理中…' : '解析并向量化'}
          </button>
        </div>
        <div className="opts">
          <label>块大小 <input type="number" value={size} min={80} max={2000} onChange={(e) => setSize(Number(e.target.value))} /> 字</label>
          <label>重叠 <input type="number" value={overlap} min={0} max={1000} onChange={(e) => setOverlap(Number(e.target.value))} /> 字</label>
          <span className="hint">逐页切块，块不跨页以保证页码可引用；重叠避免语义被切断</span>
        </div>
        {status && <div className="status">{status}</div>}
        {error && <div className="error">{error}</div>}
      </section>

      {result && (
        <>
          <section className="panel">
            <div className="panel-head">
              <h2>2. 管线统计 · {result.filename}</h2>
              <span className="stage-tag">{result.embedding.provider} / {result.embedding.model}</span>
            </div>
            <div className="stats">
              <div className="stat">
                <div className="k">PDF 页数</div>
                <div className="v">{result.pages.totalPages}</div>
                <div className="sub">有效文字 {result.pages.nonEmptyPages} 页 · {result.pages.chars} 字</div>
              </div>
              <div className="stat">
                <div className="k">分块数</div>
                <div className="v">{result.chunks.count}</div>
                <div className="sub">均长 {result.chunks.avgChars} 字 · {result.chunks.minChars}–{result.chunks.maxChars}</div>
              </div>
              <div className="stat">
                <div className="k">向量维度</div>
                <div className="v">{result.embedding.dimension}</div>
                <div className="sub">CLS pooling · L2 归一化</div>
              </div>
              <div className="stat">
                <div className="k">耗时分解</div>
                <div className="v">{result.totalMs} ms</div>
                <div className="sub">解析 {result.pages.parseMs} / 分块 {result.chunks.chunkMs} / 向量 {result.embedMs}</div>
              </div>
            </div>
          </section>

          <section className="panel">
            <div className="panel-head">
              <h2>3. 分块预览</h2>
              <button className="ghost" onClick={() => { setResult(null); setHits(null) }}>收起</button>
            </div>
            <div className="chunk-list">
              {items.map((c) => (
                <div className="chunk" key={c.id}>
                  <div className="chunk-head">
                    <span className="badge">第 {c.page} 页</span>
                    <span>#{c.index}</span>
                    <span>{c.chars} 字</span>
                  </div>
                  <p>{c.text}</p>
                  <div className="vector-preview">vector[0..7] = [{c.vectorPreview.join(', ')}]</div>
                </div>
              ))}
            </div>
          </section>

          <section className="panel">
            <div className="panel-head">
              <h2>4. 语义检索自检</h2>
              <span className="stage-tag">余弦相似度 Top-K</span>
            </div>
            <div className="search-row">
              <input
                type="text"
                placeholder="输入与文档相关的词句，检验语义是否命中正确分块"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') handleSearch() }}
              />
              <select value={topK} onChange={(e) => setTopK(Number(e.target.value))}>
                {[1, 2, 3, 5, 10].map((n) => <option key={n} value={n}>Top {n}</option>)}
              </select>
              <button onClick={handleSearch} disabled={busy}>检索</button>
            </div>
            {hits && (
              <div>
                {hits.map((h) => (
                  <div className="hit" key={h.chunkId}>
                    <div className="hit-head">
                      <span>第 {h.page} 页 · {h.chunkId}</span>
                      <span className="score">相似度 {h.score.toFixed(4)}</span>
                    </div>
                    <div className="bar"><span style={{ width: `${Math.max(0, Math.min(100, h.score * 100))}%` }} /></div>
                    <p>{h.text}</p>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  )
}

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

type Mode = 'dense' | 'bm25' | 'hybrid' | 'rerank'
const MODE_LABEL: Record<Mode, string> = {
  dense: '稠密向量',
  bm25: 'BM25 关键词',
  hybrid: '混合 RRF',
  rerank: '混合 RRF + 重排',
}

interface Hit {
  chunkId: string
  index: number
  page: number
  text: string
  score: number
  denseScore?: number
  denseRank?: number
  bm25Score?: number
  bm25Rank?: number
  rrfScore?: number
  rrfRank?: number
  rerankScore?: number
  rerankRank?: number
}

interface RerankMeta {
  model: string
  scoredCount: number
  rerankMs: number
}

interface Citation extends Hit {
  number: number
}

interface AskResult {
  question: string
  mode: Mode
  answer: string
  citations: Citation[]
  hits: Hit[]
  rerank?: RerankMeta
  model: string
  usage: { promptTokens: number; completionTokens: number; totalTokens: number }
  timings: { retrieveMs: number; rerankMs?: number; generateMs: number; totalMs: number }
}

interface EvalRow {
  id: string
  question: string
  note: string
  expectedPages: number[]
  negative: boolean
  hit: boolean | null
  recall: number | null
  precision: number | null
  reciprocalRank: number | null
  firstRelevantRank: number | null
  retrievedPages: { page: number; score: number; denseScore?: number; bm25Score?: number; rerankScore?: number; rrfRank?: number }[]
  top1Score: number
  rejectionScore: number
  rejected?: boolean
}

interface EvalSummary {
  topK: number
  threshold: number
  scoreScale: 'cosine' | 'bm25' | 'rrf' | 'rerank'
  total: number
  positive: number
  negative: number
  hitAtK: number
  recallAtK: number
  precisionAtK: number
  mrrAtK: number
  negativeRejected: number
}

interface ComparisonRow {
  mode: Mode
  summary: EvalSummary
  q02FirstRelevantRank: number | null
  rerankMs?: number
  logitSeparation?: { minPositive: number; maxNegative: number }
}

interface EvalReport {
  summary: EvalSummary
  rows: EvalRow[]
  refusalByPrompt?: {
    passed: number
    total: number
    details: { id: string; passed: boolean; answerPreview: string }[]
  }
}

function ModeSelect({ value, onChange }: { value: Mode; onChange: (m: Mode) => void }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value as Mode)}>
      {(['rerank', 'hybrid', 'dense', 'bm25'] as Mode[]).map((m) => (
        <option key={m} value={m}>{MODE_LABEL[m]}</option>
      ))}
    </select>
  )
}

function hitScoreLabel(h: Hit, mode: Mode): string {
  if (mode === 'rerank') {
    return `重排 logit ${h.rerankScore?.toFixed(3) ?? '-'} · RRF #${h.rrfRank ?? '-'} · 向量 #${h.denseRank ?? '-'} (${h.denseScore?.toFixed(3) ?? '-'}) · BM25 #${h.bm25Rank ?? '-'}`
  }
  if (mode === 'hybrid') {
    return `RRF ${h.score.toFixed(4)} · 向量 #${h.denseRank ?? '-'} (${h.denseScore?.toFixed(3) ?? '-'}) · BM25 #${h.bm25Rank ?? '-'} (${h.bm25Score?.toFixed(3) ?? '-'})`
  }
  return mode === 'dense' ? `余弦 ${h.score.toFixed(4)}` : `BM25 ${h.score.toFixed(4)}`
}

function barWidth(h: Hit, mode: Mode): string {
  if (mode === 'rerank') {
    // logit 经 sigmoid 映射到 0–100%，仅用于条形长度的相对展示，不改变排序
    const x = h.rerankScore ?? 0
    return `${(1 / (1 + Math.exp(-x))) * 100}%`
  }
  const raw = mode === 'hybrid' ? (h.denseScore ?? 0) : mode === 'dense' ? h.score : h.score / 5
  return `${Math.max(0, Math.min(100, raw * 100))}%`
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
  const [searchMode, setSearchMode] = useState<Mode>('rerank')
  const [rrfK, setRrfK] = useState(60)
  const [rerankWindow, setRerankWindow] = useState(10)
  const [hits, setHits] = useState<Hit[] | null>(null)
  const [rerankMeta, setRerankMeta] = useState<RerankMeta | null>(null)

  const [question, setQuestion] = useState('')
  const [askTopK, setAskTopK] = useState(3)
  const [askMode, setAskMode] = useState<Mode>('rerank')
  const [askBusy, setAskBusy] = useState(false)
  const [askResult, setAskResult] = useState<AskResult | null>(null)

  const [evalTopK, setEvalTopK] = useState(3)
  const [evalMode, setEvalMode] = useState<Mode>('rerank')
  const [evalThreshold, setEvalThreshold] = useState(0.55)
  const bm25Threshold = 2.0
  const [compare, setCompare] = useState(true)
  const [checkRefusal, setCheckRefusal] = useState(true)
  const [evalBusy, setEvalBusy] = useState(false)
  const [evalReport, setEvalReport] = useState<EvalReport | null>(null)
  const [comparison, setComparison] = useState<ComparisonRow[] | null>(null)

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
    setAskResult(null)
    setEvalReport(null)
    setComparison(null)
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
        body: JSON.stringify({ query, topK, mode: searchMode, rrfK, rerankWindow }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error ?? '检索失败')
      setHits(data.hits as Hit[])
      setRerankMeta((data.rerank as RerankMeta | undefined) ?? null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleAsk() {
    if (!question.trim()) return setError('请输入问题')
    setAskBusy(true)
    setError('')
    setAskResult(null)
    try {
      const res = await fetch('/api/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question, topK: askTopK, mode: askMode, rerankWindow }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error ?? '问答失败')
      setAskResult(data as AskResult)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setAskBusy(false)
    }
  }

  async function handleEval() {
    setEvalBusy(true)
    setError('')
    try {
      const res = await fetch('/api/eval', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          topK: evalTopK,
          mode: evalMode,
          threshold: evalThreshold,
          bm25Threshold,
          checkRefusal,
          compare,
          rrfK,
          rerankWindow,
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error ?? '评测失败')
      setEvalReport(data.report as EvalReport)
      setComparison((data.comparison as ComparisonRow[] | undefined) ?? null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setEvalBusy(false)
    }
  }

  const items = result?.items ?? []

  return (
    <div className="wrap">
      <header>
        <h1>项目② PDF 知识库问答 · W4 Day1</h1>
        <p>离线入库 → BM25 + 稠密向量 RRF 混合召回 → 交叉编码器重排 → 带引用生成 → 四模式评测对照</p>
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
              <button className="ghost" onClick={() => { setResult(null); setHits(null); setAskResult(null); setEvalReport(null); setComparison(null) }}>收起</button>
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
              <h2>4. 混合检索自检</h2>
              <span className="stage-tag">RRF 融合 + 交叉编码器精排</span>
            </div>
            <div className="search-row">
              <input
                type="text"
                placeholder="输入与文档相关的词句，检验混合召回是否命中正确分块"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') handleSearch() }}
              />
              <ModeSelect value={searchMode} onChange={setSearchMode} />
              <select value={topK} onChange={(e) => setTopK(Number(e.target.value))}>
                {[1, 2, 3, 5, 10].map((n) => <option key={n} value={n}>Top {n}</option>)}
              </select>
              <label className="opts-inline">重排候选
                <input type="number" min={1} max={20} value={rerankWindow} onChange={(e) => setRerankWindow(Number(e.target.value))} />
              </label>
              <button onClick={handleSearch} disabled={busy}>检索</button>
            </div>
            {rerankMeta && searchMode === 'rerank' && (
              <div className="hint">交叉编码器 {rerankMeta.model} · 精排 {rerankMeta.scoredCount} 条候选 · 耗时 {rerankMeta.rerankMs} ms</div>
            )}
            {hits && (
              <div>
                {hits.map((h) => (
                  <div className="hit" key={h.chunkId}>
                    <div className="hit-head">
                      <span>第 {h.page} 页 · {h.chunkId}</span>
                      <span className="score">{hitScoreLabel(h, searchMode)}</span>
                    </div>
                    <div className="bar"><span style={{ width: barWidth(h, searchMode) }} /></div>
                    <p>{h.text}</p>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="panel">
            <div className="panel-head">
              <h2>5. 带引用问答（混合召回 → DeepSeek）</h2>
              <span className="stage-tag">RAG 在线链路</span>
            </div>
            <div className="search-row">
              <input
                type="text"
                placeholder="基于当前 PDF 提问，答案按 [n] 标注引用来源"
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') handleAsk() }}
              />
              <ModeSelect value={askMode} onChange={setAskMode} />
              <select value={askTopK} onChange={(e) => setAskTopK(Number(e.target.value))}>
                {[1, 2, 3, 4, 5, 6].map((n) => <option key={n} value={n}>Top {n}</option>)}
              </select>
              <button onClick={handleAsk} disabled={askBusy}>{askBusy ? '生成中…' : '提问'}</button>
            </div>
            {askResult && (
              <div className="answer-box">
                <div className="answer-head">
                  <span className="stage-tag">{askResult.model} · {MODE_LABEL[askResult.mode]}</span>
                  <span className="meta">
                    召回 {askResult.timings.retrieveMs} ms（含重排 {askResult.timings.rerankMs ?? 0} ms）· 生成 {askResult.timings.generateMs} ms ·
                    合计 {askResult.timings.totalMs} ms · tokens {askResult.usage.totalTokens}
                  </span>
                </div>
                <div className="answer-text">{askResult.answer}</div>
                <div className="cite-title">引用来源（{askResult.citations.length} 处）</div>
                {askResult.citations.length === 0 ? (
                  <div className="hint">模型未引用任何资料编号，请核对是否触发了「资料中未提及」</div>
                ) : (
                  askResult.citations.map((c) => (
                    <div className="hit" key={`cite-${c.number}`}>
                      <div className="hit-head">
                        <span><span className="badge">[{c.number}]</span> 第 {c.page} 页 · {c.chunkId}</span>
                        <span className="score">{hitScoreLabel(c, askResult.mode)}</span>
                      </div>
                      <p>{c.text}</p>
                    </div>
                  ))
                )}
              </div>
            )}
          </section>

          <section className="panel">
            <div className="panel-head">
              <h2>6. 最小召回评测集</h2>
              <span className="stage-tag">Hit@K · Recall@K · MRR@K</span>
            </div>
            <div className="eval-controls">
              <label>检索模式 <ModeSelect value={evalMode} onChange={(m) => { setEvalMode(m); setEvalThreshold(m === 'bm25' ? bm25Threshold : 0.55) }} /></label>
              <label>Top K
                <select value={evalTopK} onChange={(e) => setEvalTopK(Number(e.target.value))}>
                  {[1, 3, 5].map((n) => <option key={n} value={n}>{n}</option>)}
                </select>
              </label>
              <label>余弦阈值
                <input type="number" step="0.01" min="0" max="1" value={evalThreshold} onChange={(e) => setEvalThreshold(Number(e.target.value))} />
              </label>
              <label>RRF k
                <input type="number" step="1" min="1" max="1000" value={rrfK} onChange={(e) => setRrfK(Number(e.target.value))} />
              </label>
              <label>重排候选
                <input type="number" step="1" min="1" max="20" value={rerankWindow} onChange={(e) => setRerankWindow(Number(e.target.value))} />
              </label>
              <label className="check-label"><input type="checkbox" checked={compare} onChange={(e) => setCompare(e.target.checked)} /> 四模式对照</label>
              <label className="check-label"><input type="checkbox" checked={checkRefusal} onChange={(e) => setCheckRefusal(e.target.checked)} /> 抽检模型拒答</label>
              <button onClick={handleEval} disabled={evalBusy}>{evalBusy ? '评测中…' : '运行评测'}</button>
              <span className="hint">18 正 + 3 负；hybrid 按 RRF、rerank 按交叉编码器 logit 排序，拒答均回退余弦 0.55；BM25 分数无上界，单独用 2.0 校准</span>
            </div>
            {evalReport && (
              <>
                {comparison && (
                  <div className="table-wrap">
                    <table className="eval-table">
                      <thead>
                        <tr><th>检索模式</th><th>Hit@{evalTopK}</th><th>Recall@{evalTopK}</th><th>Precision@{evalTopK}</th><th>MRR@{evalTopK}</th><th>阈值拒答</th><th>Q02 首个相关排名</th><th>重排耗时</th></tr>
                      </thead>
                      <tbody>
                        {comparison.map((row) => (
                          <tr key={row.mode} className={row.mode === evalMode ? 'active-row' : ''}>
                            <td>{MODE_LABEL[row.mode]}</td>
                            <td>{row.summary.hitAtK.toFixed(4)}</td>
                            <td>{row.summary.recallAtK.toFixed(4)}</td>
                            <td>{row.summary.precisionAtK.toFixed(4)}</td>
                            <td>{row.summary.mrrAtK.toFixed(4)}</td>
                            <td>{row.summary.negativeRejected} / {row.summary.negative}</td>
                            <td>{row.q02FirstRelevantRank === null ? '未命中' : `#${row.q02FirstRelevantRank}`}</td>
                            <td>{row.rerankMs === undefined ? '—' : `${row.rerankMs} ms`}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {comparison.find((r) => r.logitSeparation)?.logitSeparation && (
                      <div className="hint">
                        重排 logit 可分性：正样本 Top-1 最小 {comparison.find((r) => r.logitSeparation)?.logitSeparation?.minPositive.toFixed(4)} ·
                        负样本 Top-1 最大 {comparison.find((r) => r.logitSeparation)?.logitSeparation?.maxNegative.toFixed(4)}（阈值 0 可完全区分）
                      </div>
                    )}
                  </div>
                )}
                <div className="stats eval-stats">
                  <div className="stat"><div className="k">Hit@{evalReport.summary.topK}</div><div className="v">{evalReport.summary.hitAtK.toFixed(3)}</div><div className="sub">至少命中 1 个相关页</div></div>
                  <div className="stat"><div className="k">Recall@{evalReport.summary.topK}</div><div className="v">{evalReport.summary.recallAtK.toFixed(3)}</div><div className="sub">相关页覆盖率</div></div>
                  <div className="stat"><div className="k">Precision@{evalReport.summary.topK}</div><div className="v">{evalReport.summary.precisionAtK.toFixed(3)}</div><div className="sub">Top-K 相关块占比</div></div>
                  <div className="stat"><div className="k">MRR@{evalReport.summary.topK}</div><div className="v">{evalReport.summary.mrrAtK.toFixed(3)}</div><div className="sub">首个相关结果排名倒数</div></div>
                  <div className="stat"><div className="k">阈值拒答</div><div className="v">{evalReport.summary.negativeRejected} / {evalReport.summary.negative}</div><div className="sub">拒答分 &lt; {evalReport.summary.threshold}（{evalReport.summary.scoreScale === 'bm25' ? 'BM25' : '余弦'}）</div></div>
                  {evalReport.refusalByPrompt && (
                    <div className="stat"><div className="k">模型拒答</div><div className="v">{evalReport.refusalByPrompt.passed} / {evalReport.refusalByPrompt.total}</div><div className="sub">Prompt 约束 · 负样本抽检</div></div>
                  )}
                </div>
                <div className="table-wrap">
                  <table className="eval-table">
                    <thead>
                      <tr><th>ID</th><th>问题</th><th>期望页</th><th>召回页（分数）</th><th>Hit</th><th>Recall</th><th>RR</th></tr>
                    </thead>
                    <tbody>
                      {evalReport.rows.map((r) => (
                        <tr key={r.id} className={r.negative ? 'negative-row' : ''}>
                          <td>{r.id}</td>
                          <td>{r.question}<div className="note">{r.note}</div></td>
                          <td>{r.negative ? '无（拒答）' : r.expectedPages.join(', ')}</td>
                          <td>{r.retrievedPages.map((p) => evalMode === 'rerank'
                            ? `P${p.page}(logit ${p.rerankScore?.toFixed(2) ?? '-'} · RRF#${p.rrfRank ?? '-'} · D${p.denseScore?.toFixed(2) ?? '-'})`
                            : evalMode === 'hybrid'
                              ? `P${p.page}(RRF ${p.score.toFixed(3)} · D${p.denseScore?.toFixed(2) ?? '-'} · B${p.bm25Score?.toFixed(2) ?? '-'})`
                              : `P${p.page}(${p.score.toFixed(3)})`).join(' · ')}</td>
                          <td>{r.negative ? (r.rejected ? '拒答 ✓' : '误召回 ✗') : (r.hit ? '✓' : '✗')}</td>
                          <td>{r.recall === null ? '—' : r.recall.toFixed(2)}</td>
                          <td>{r.reciprocalRank === null ? '—' : r.reciprocalRank.toFixed(2)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {evalReport.refusalByPrompt && (
                  <div className="refusal-box">
                    <div className="cite-title">负样本模型拒答抽检（对照：余弦分数本身不足以区分文档外问题）</div>
                    {evalReport.refusalByPrompt.details.map((d) => (
                      <div className="refusal-line" key={d.id}>
                        <span className={d.passed ? 'pass' : 'fail'}>{d.id} {d.passed ? '✓ 已拒答' : '✗ 未拒答'}</span>
                        <span>{d.answerPreview}</span>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </section>
        </>
      )}
    </div>
  )
}

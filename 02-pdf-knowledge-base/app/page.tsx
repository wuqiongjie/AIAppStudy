'use client'

import { useEffect, useState } from 'react'

interface ChunkView {
  id: string
  docId: string
  docName: string
  index: number
  page: number
  text: string
  chars: number
  vectorPreview: number[]
}

interface DocMeta {
  docId: string
  filename: string
  createdAt: string
  pages: { totalPages: number; nonEmptyPages: number; chars: number; parseMs: number }
  chunks: { count: number; size: number; overlap: number; minChars: number; maxChars: number; avgChars: number; chunkMs: number }
  embedding: { provider: string; model: string; dimension: number }
  embedMs: number
  items: ChunkView[]
}

interface LibraryView {
  version: number
  updatedAt: string
  documents: DocMeta[]
}

type Mode = 'dense' | 'bm25' | 'hybrid' | 'rerank'
const MODE_LABEL: Record<Mode, string> = {
  dense: '稠密向量',
  bm25: 'BM25 关键词',
  hybrid: '混合 RRF',
  rerank: '混合 RRF + 重排',
}

const shortDoc = (docId: string) => docId.replace(/^sample-/, '')

interface Hit {
  chunkId: string
  docId: string
  docName: string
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

interface RewriteInfo {
  query: string
  source: 'rule' | 'model' | 'none'
  reason: string
  usedHistory: number
  fallbackReason?: string
}

interface SessionTurnView {
  id: string
  question: string
  answer: string
  rewrittenQuery?: string
  rewriteMode: 'rule' | 'model' | 'none'
  rewriteSource: 'rule' | 'model' | 'none'
  rewriteReason: string
  rejectedByLogit: boolean
  createdAt: string
  citations: { number: number; docId: string; docName: string; page: number; chunkId: string }[]
}

interface AskResult {
  question: string
  retrievalQuery?: string
  rewrite?: RewriteInfo
  sessionId?: string | null
  historyCount?: number
  historyReset?: boolean
  mode: Mode
  docIds: string[]
  answer: string
  citations: Citation[]
  hits: Hit[]
  rerank?: RerankMeta
  rejectedByLogit?: boolean
  model: string
  usage: { promptTokens: number; completionTokens: number; totalTokens: number }
  timings: { retrieveMs: number; rerankMs?: number; generateMs: number; totalMs: number }
}

interface EvalRow {
  id: string
  question: string
  note: string
  expectedDocId: string | null
  expectedPages: number[]
  negative: boolean
  hit: boolean | null
  recall: number | null
  precision: number | null
  reciprocalRank: number | null
  firstRelevantRank: number | null
  retrievedPages: {
    docId: string
    page: number
    score: number
    denseScore?: number
    bm25Score?: number
    rerankScore?: number
    rrfRank?: number
  }[]
  top1Score: number
  rejectionScore: number
  top1Logit?: number
  logitRejected?: boolean
  rejected?: boolean
}

interface EvalSummary {
  topK: number
  threshold: number
  logitThreshold?: number
  scoreScale: 'cosine' | 'bm25' | 'rrf' | 'rerank'
  total: number
  positive: number
  negative: number
  hitAtK: number
  recallAtK: number
  precisionAtK: number
  mrrAtK: number
  negativeRejected: number
  logitRejected?: number
}

interface ComparisonRow {
  mode: Mode
  summary: EvalSummary
  q02FirstRelevantRank: number | null
  top1HitRate: number
  rerankMs?: number
  logitSeparation?: { minPositive: number; maxNegative: number; suggestedThreshold: number }
}

interface ProbeRow {
  window: number
  rerankMs: number
  scoredCount: number
  top1HitRate: number
  negativeRejected: number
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
    return `logit ${h.rerankScore?.toFixed(3) ?? '-'} · RRF #${h.rrfRank ?? '-'} · 向量 #${h.denseRank ?? '-'} (${h.denseScore?.toFixed(3) ?? '-'}) · BM25 #${h.bm25Rank ?? '-'}`
  }
  if (mode === 'hybrid') {
    return `RRF ${h.score.toFixed(4)} · 向量 #${h.denseRank ?? '-'} (${h.denseScore?.toFixed(3) ?? '-'}) · BM25 #${h.bm25Rank ?? '-'} (${h.bm25Score?.toFixed(3) ?? '-'})`
  }
  return mode === 'dense' ? `余弦 ${h.score.toFixed(4)}` : `BM25 ${h.score.toFixed(4)}`
}

function barWidth(h: Hit, mode: Mode): string {
  if (mode === 'rerank') {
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
  const [customDocId, setCustomDocId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [library, setLibrary] = useState<LibraryView | null>(null)
  const [scopeDocIds, setScopeDocIds] = useState<string[]>([])

  const [query, setQuery] = useState('')
  const [topK, setTopK] = useState(3)
  const [searchMode, setSearchMode] = useState<Mode>('rerank')
  const [rrfK, setRrfK] = useState(60)
  const [rerankWindow, setRerankWindow] = useState(5)
  const [hits, setHits] = useState<Hit[] | null>(null)
  const [rerankMeta, setRerankMeta] = useState<RerankMeta | null>(null)

  const [question, setQuestion] = useState('')
  const [askTopK, setAskTopK] = useState(3)
  const [askMode, setAskMode] = useState<Mode>('rerank')
  const [useLogitGuard, setUseLogitGuard] = useState(false)
  const [logitThreshold, setLogitThreshold] = useState(0)
  const [askBusy, setAskBusy] = useState(false)
  const [askResult, setAskResult] = useState<AskResult | null>(null)
  const [sessionId, setSessionId] = useState('')
  const [rewriteMode, setRewriteMode] = useState<'rule' | 'model' | 'none'>('rule')
  const [sessionTurns, setSessionTurns] = useState<SessionTurnView[]>([])
  const [sessionNotice, setSessionNotice] = useState('')

  const [evalTopK, setEvalTopK] = useState(3)
  const [evalMode, setEvalMode] = useState<Mode>('rerank')
  const [evalThreshold, setEvalThreshold] = useState(0.55)
  const bm25Threshold = 2.0
  const [compare, setCompare] = useState(true)
  const [checkRefusal, setCheckRefusal] = useState(true)
  const [windowProbe, setWindowProbe] = useState(true)
  const [evalBusy, setEvalBusy] = useState(false)
  const [evalReport, setEvalReport] = useState<EvalReport | null>(null)
  const [comparison, setComparison] = useState<ComparisonRow[] | null>(null)
  const [probeRows, setProbeRows] = useState<ProbeRow[] | null>(null)

  async function refreshLibrary() {
    const res = await fetch('/api/index')
    const data = await res.json() as { library: LibraryView }
    setLibrary(data.library)
    if (data.library.documents[0]) {
      setSize(data.library.documents[0].chunks.size)
      setOverlap(data.library.documents[0].chunks.overlap)
    }
    setScopeDocIds((prev) => prev.filter((id) => data.library.documents.some((d) => d.docId === id)))
  }

  useEffect(() => { refreshLibrary().catch(() => {}) }, [])

  function toggleScope(docId: string) {
    setScopeDocIds((prev) => prev.includes(docId) ? prev.filter((id) => id !== docId) : [...prev, docId])
  }

  async function handleIngest() {
    if (!file) return setError('请先选择 PDF 文件')
    setBusy(true)
    setError('')
    setStatus('正在解析 PDF、分块并计算向量（首次加载本地模型约需 15–30 秒）…')
    setHits(null)
    setAskResult(null)
    setEvalReport(null)
    setComparison(null)
    setProbeRows(null)
    try {
      const form = new FormData()
      form.append('file', file)
      form.append('size', String(size))
      form.append('overlap', String(overlap))
      if (customDocId.trim()) form.append('docId', customDocId.trim())
      const res = await fetch('/api/ingest', { method: 'POST', body: form })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error ?? '入库失败')
      await refreshLibrary()
      setCustomDocId('')
      setStatus(`${data.replaced ? '已替换' : '已追加'}：${data.filename}（docId=${data.docId}，${data.chunks.count} 块）`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setStatus('')
    } finally {
      setBusy(false)
    }
  }

  async function handleDelete(docId: string) {
    setBusy(true)
    setError('')
    try {
      const res = await fetch(`/api/index?docId=${encodeURIComponent(docId)}`, { method: 'DELETE' })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error ?? '删除失败')
      setLibrary(data.library as LibraryView)
      setScopeDocIds((prev) => prev.filter((id) => id !== docId))
      setHits(null)
      setAskResult(null)
      setEvalReport(null)
      setComparison(null)
      setProbeRows(null)
      setStatus(`已从索引库移除文档：${docId}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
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
        body: JSON.stringify({ query, topK, mode: searchMode, rrfK, rerankWindow, docIds: scopeDocIds }),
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

  async function loadSession(id: string) {
    if (!id.trim()) {
      setSessionTurns([])
      setSessionNotice('')
      return
    }
    const res = await fetch(`/api/session?sessionId=${encodeURIComponent(id.trim())}`)
    const data = await res.json()
    if (!res.ok) throw new Error(data.error ?? '读取会话失败')
    setSessionTurns((data.session?.turns ?? []) as SessionTurnView[])
  }

  function newSession() {
    const id = `sess-${Date.now().toString(36)}`
    setSessionId(id)
    setSessionTurns([])
    setSessionNotice(`已开启新会话：${id}（规则改写零额外 token，追问会自动补全主语）`)
  }

  async function clearSession() {
    if (!sessionId.trim()) return setSessionTurns([])
    const res = await fetch(`/api/session?sessionId=${encodeURIComponent(sessionId.trim())}`, { method: 'DELETE' })
    const data = await res.json()
    if (!res.ok) return setError(data.error ?? '清空会话失败')
    setSessionTurns([])
    setSessionNotice(`已清空会话 ${sessionId.trim()}，文档索引库不受影响`)
  }

  async function handleAsk() {
    if (!question.trim()) return setError('请输入问题')
    setAskBusy(true)
    setError('')
    setSessionNotice('')
    setAskResult(null)
    try {
      const res = await fetch('/api/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question,
          topK: askTopK,
          mode: askMode,
          rerankWindow,
          docIds: scopeDocIds,
          ...(sessionId.trim() ? { sessionId: sessionId.trim(), rewriteMode } : {}),
          ...(useLogitGuard && askMode === 'rerank' ? { rerankThreshold: logitThreshold } : {}),
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error ?? '问答失败')
      setAskResult(data as AskResult)
      if (data.historyReset) setSessionNotice('检索范围已变化，上一会话历史已重置，避免跨库指代串台')
      if (sessionId.trim()) await loadSession(sessionId)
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
          windowProbe,
          rrfK,
          rerankWindow,
          docIds: scopeDocIds,
          logitThreshold,
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error ?? '评测失败')
      setEvalReport(data.report as EvalReport)
      setComparison((data.comparison as ComparisonRow[] | undefined) ?? null)
      setProbeRows((data.windowProbe as ProbeRow[] | undefined) ?? null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setEvalBusy(false)
    }
  }

  const documents = library?.documents ?? []
  const scopedDocuments = scopeDocIds.length === 0
    ? documents
    : documents.filter((d) => scopeDocIds.includes(d.docId))
  const scopeLabel = scopeDocIds.length === 0
    ? `全部 ${documents.length} 份文档`
    : scopedDocuments.map((d) => shortDoc(d.docId)).join(' + ')

  return (
    <div className="wrap">
      <header>
        <h1>项目② PDF 知识库问答 · W4 Day3</h1>
        <p>多文档索引与 docId 隔离 → 范围过滤召回 → 交叉编码器精排 → 多轮指代消解与问题改写 → 带引用问答 → logit 拒答与窗口探针</p>
      </header>

      <section className="panel">
        <div className="panel-head">
          <h2>1. 上传 PDF 并追加入库</h2>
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
          <label>自定义 docId <input className="docid-input" type="text" placeholder="留空由文件名派生" value={customDocId} onChange={(e) => setCustomDocId(e.target.value)} /></label>
          <span className="hint">同名文档重复入库将替换该 docId，其余文档不受影响</span>
        </div>
        {status && <div className="status">{status}</div>}
        {error && <div className="error">{error}</div>}
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>2. 文档库 · {documents.length} 份 / 检索范围：{scopeLabel}</h2>
          <button className="ghost" onClick={() => setScopeDocIds([])} disabled={scopeDocIds.length === 0}>全部文档</button>
        </div>
        <div className="hint" style={{ marginTop: 0 }}>勾选要参与检索的文档；未勾选任何文档时默认检索全库。所有块 ID 含 docId 前缀，页码按文档独立编号。</div>
        <div className="doc-list">
          {documents.map((d) => (
            <div className={`doc-item ${scopeDocIds.includes(d.docId) ? 'selected' : ''}`} key={d.docId}>
              <label className="doc-check">
                <input type="checkbox" checked={scopeDocIds.includes(d.docId)} onChange={() => toggleScope(d.docId)} />
                <span className="doc-name">{d.filename}</span>
                <span className="badge">{d.docId}</span>
              </label>
              <span className="doc-meta">
                {d.pages.totalPages} 页 · {d.chunks.count} 块 · {d.embedding.dimension} 维 · {d.pages.chars} 字 · {new Date(d.createdAt).toLocaleString('zh-CN')}
              </span>
              <button className="ghost small" onClick={() => handleDelete(d.docId)} disabled={busy}>移除</button>
            </div>
          ))}
        </div>
      </section>

      {documents.length > 0 && (
        <>
          <section className="panel">
            <div className="panel-head">
              <h2>3. 分块预览 · {scopedDocuments.length} 份文档</h2>
              <span className="stage-tag">{scopedDocuments.reduce((n, d) => n + d.items.length, 0)} 块</span>
            </div>
            <div className="chunk-list">
              {scopedDocuments.flatMap((d) => d.items.map((c) => (
                <div className="chunk" key={c.id}>
                  <div className="chunk-head">
                    <span className="badge">{shortDoc(c.docId)}</span>
                    <span>第 {c.page} 页</span>
                    <span>#{c.index}</span>
                    <span>{c.chars} 字</span>
                  </div>
                  <p>{c.text}</p>
                  <div className="vector-preview">vector[0..7] = [{c.vectorPreview.join(', ')}]</div>
                </div>
              )))}
            </div>
          </section>

          <section className="panel">
            <div className="panel-head">
              <h2>4. 混合检索自检</h2>
              <span className="stage-tag">范围：{scopeLabel}</span>
            </div>
            <div className="search-row">
              <input
                type="text"
                placeholder="输入与文档相关的词句，检验跨文档召回是否命中正确文档与页码"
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
                      <span><span className="badge">{shortDoc(h.docId)}</span> 第 {h.page} 页 · {h.chunkId}</span>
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
              <h2>5. 多轮会话 · 指代消解与带引用问答</h2>
              <span className="stage-tag">会话历史 → 问题改写 → docId 隔离召回 → DeepSeek</span>
            </div>
            <div className="session-bar">
              <label>会话 ID
                <input
                  type="text"
                  placeholder="留空为单轮；输入或新建以开启多轮"
                  value={sessionId}
                  onChange={(e) => {
                    setSessionId(e.target.value)
                    loadSession(e.target.value).catch(() => {})
                  }}
                />
              </label>
              <button className="ghost small" onClick={newSession}>新建会话</button>
              <button className="ghost small" onClick={clearSession} disabled={!sessionId.trim()}>清空会话</button>
              <label>改写路线
                <select value={rewriteMode} onChange={(e) => setRewriteMode(e.target.value as 'rule' | 'model' | 'none')}>
                  <option value="rule">规则改写（零 token）</option>
                  <option value="model">模型改写（LLM）</option>
                  <option value="none">关闭改写</option>
                </select>
              </label>
              <span className="badge">历史 {sessionTurns.length} 轮</span>
              <span className="hint" style={{ marginTop: 0 }}>追问「它 / 上述 / 那…」会先补全为独立检索问题；历史答案不参与本轮 [n] 编号分配</span>
            </div>
            {sessionNotice && <div className="status">{sessionNotice}</div>}
            <div className="search-row">
              <input
                type="text"
                placeholder="基于选中文档提问，答案按 [n] 标注文档与页码"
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
            <div className="opts">
              <label className="check-label"><input type="checkbox" checked={useLogitGuard} onChange={(e) => setUseLogitGuard(e.target.checked)} /> 启用 logit 拒答门槛（仅重排模式）</label>
              <label>阈值 <input type="number" step="0.5" value={logitThreshold} onChange={(e) => setLogitThreshold(Number(e.target.value))} /></label>
              <span className="hint">命中门槛时直接返回「资料中未提及」，不调用大模型</span>
            </div>
            {askResult && (
              <div className="answer-box">
                <div className="answer-head">
                  <span className="stage-tag">
                    {askResult.model} · {MODE_LABEL[askResult.mode]}{(askResult.rejectedByLogit ? ' · logit 拦截' : '')}
                  </span>
                  <span className="meta">
                    召回 {askResult.timings.retrieveMs} ms（含重排 {askResult.timings.rerankMs ?? 0} ms）· 生成 {askResult.timings.generateMs} ms ·
                    合计 {askResult.timings.totalMs} ms · tokens {askResult.usage.totalTokens}
                  </span>
                </div>
                {askResult.rewrite && (
                  <div className="rewrite-line">
                    <span className="badge">改写：{askResult.rewrite.source}</span>
                    <span>检索问题：{askResult.retrievalQuery ?? askResult.question}</span>
                    <span className="meta">{askResult.rewrite.reason} · 引用历史 {askResult.historyCount ?? 0} 轮</span>
                    {askResult.rewrite.fallbackReason && <span className="meta">回退原因：{askResult.rewrite.fallbackReason}</span>}
                  </div>
                )}
                <div className="answer-text">{askResult.answer}</div>
                <div className="cite-title">引用来源（{askResult.citations.length} 处）</div>
                {askResult.citations.length === 0 ? (
                  <div className="hint">模型未引用任何资料编号，请核对是否触发了「资料中未提及」</div>
                ) : (
                  askResult.citations.map((c) => (
                    <div className="hit" key={`cite-${c.number}`}>
                      <div className="hit-head">
                        <span><span className="badge">[{c.number}]</span> <span className="badge">{shortDoc(c.docId)}</span> 第 {c.page} 页 · {c.chunkId}</span>
                        <span className="score">{hitScoreLabel(c, askResult.mode)}</span>
                      </div>
                      <p>{c.text}</p>
                    </div>
                  ))
                )}
              </div>
            )}
            {sessionTurns.length > 0 && (
              <div className="session-log">
                <div className="cite-title">会话轨迹（{sessionTurns.length} 轮 · 最多保留 8 轮）</div>
                {sessionTurns.map((t, i) => (
                  <div className="session-turn" key={t.id}>
                    <div className="turn-head">
                      <span className="badge">#{i + 1}</span>
                      <span>用户：{t.question}</span>
                      <span className="meta">改写 {t.rewriteSource} · 历史 {i} 轮{t.rejectedByLogit ? ' · logit 拦截' : ''}</span>
                    </div>
                    <div className="turn-rewrite">检索：{t.rewrittenQuery ?? t.question}（{t.rewriteReason}）</div>
                    <div className="turn-answer">{t.answer.slice(0, 220)}{t.answer.length > 220 ? '…' : ''}</div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="panel">
            <div className="panel-head">
              <h2>6. 跨文档召回评测集</h2>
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
              <label>logit 拒答阈值
                <input type="number" step="0.5" value={logitThreshold} onChange={(e) => setLogitThreshold(Number(e.target.value))} />
              </label>
              <label>RRF k
                <input type="number" step="1" min="1" max={1000} value={rrfK} onChange={(e) => setRrfK(Number(e.target.value))} />
              </label>
              <label>重排候选
                <input type="number" step="1" min={1} max={20} value={rerankWindow} onChange={(e) => setRerankWindow(Number(e.target.value))} />
              </label>
              <label className="check-label"><input type="checkbox" checked={compare} onChange={(e) => setCompare(e.target.checked)} /> 四模式对照</label>
              <label className="check-label"><input type="checkbox" checked={checkRefusal} onChange={(e) => setCheckRefusal(e.target.checked)} /> 抽检模型拒答</label>
              <label className="check-label"><input type="checkbox" checked={windowProbe} onChange={(e) => setWindowProbe(e.target.checked)} /> 窗口 5/10/20 探针</label>
              <button onClick={handleEval} disabled={evalBusy}>{evalBusy ? '评测中…' : '运行评测'}</button>
              <span className="hint">32 正 + 6 负；相关性按「docId + 页码」双键判定，拒答同时给出余弦阈值与 logit 阈值两套结果</span>
            </div>
            {evalReport && (
              <>
                {comparison && (
                  <div className="table-wrap">
                    <table className="eval-table">
                      <thead>
                        <tr><th>检索模式</th><th>Hit@{evalTopK}</th><th>Recall@{evalTopK}</th><th>Precision@{evalTopK}</th><th>MRR@{evalTopK}</th><th>Top-1 命中率</th><th>余弦拒答</th><th>logit 拒答</th><th>Q02 首个相关</th><th>重排耗时</th></tr>
                      </thead>
                      <tbody>
                        {comparison.map((row) => (
                          <tr key={row.mode} className={row.mode === evalMode ? 'active-row' : ''}>
                            <td>{MODE_LABEL[row.mode]}</td>
                            <td>{row.summary.hitAtK.toFixed(4)}</td>
                            <td>{row.summary.recallAtK.toFixed(4)}</td>
                            <td>{row.summary.precisionAtK.toFixed(4)}</td>
                            <td>{row.summary.mrrAtK.toFixed(4)}</td>
                            <td>{row.top1HitRate.toFixed(4)}</td>
                            <td>{row.summary.negativeRejected} / {row.summary.negative}</td>
                            <td>{row.summary.logitRejected === undefined ? '—' : `${row.summary.logitRejected} / ${row.summary.negative}`}</td>
                            <td>{row.q02FirstRelevantRank === null ? '未命中' : `#${row.q02FirstRelevantRank}`}</td>
                            <td>{row.rerankMs === undefined ? '—' : `${row.rerankMs} ms`}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {comparison.find((r) => r.logitSeparation)?.logitSeparation && (
                      <div className="hint">
                        跨文档 logit 可分性：正样本 Top-1 最小 {comparison.find((r) => r.logitSeparation)?.logitSeparation?.minPositive.toFixed(4)} ·
                        负样本 Top-1 最大 {comparison.find((r) => r.logitSeparation)?.logitSeparation?.maxNegative.toFixed(4)} ·
                        建议阈值 {comparison.find((r) => r.logitSeparation)?.logitSeparation?.suggestedThreshold.toFixed(4)}
                      </div>
                    )}
                  </div>
                )}
                {probeRows && (
                  <div className="table-wrap">
                    <table className="eval-table">
                      <thead>
                        <tr><th>重排候选窗口</th><th>精排对数</th><th>精排耗时</th><th>代表题 Top-1 命中率</th><th>负样本 logit 拒答</th></tr>
                      </thead>
                      <tbody>
                        {probeRows.map((p) => (
                          <tr key={p.window} className={p.window === rerankWindow ? 'active-row' : ''}>
                            <td>{p.window}</td>
                            <td>{p.scoredCount}</td>
                            <td>{p.rerankMs} ms</td>
                            <td>{p.top1HitRate.toFixed(4)}</td>
                            <td>{p.negativeRejected} / 3</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <div className="stats eval-stats">
                  <div className="stat"><div className="k">Hit@{evalReport.summary.topK}</div><div className="v">{evalReport.summary.hitAtK.toFixed(3)}</div><div className="sub">至少命中 1 个相关块</div></div>
                  <div className="stat"><div className="k">Recall@{evalReport.summary.topK}</div><div className="v">{evalReport.summary.recallAtK.toFixed(3)}</div><div className="sub">相关块覆盖率</div></div>
                  <div className="stat"><div className="k">Precision@{evalReport.summary.topK}</div><div className="v">{evalReport.summary.precisionAtK.toFixed(3)}</div><div className="sub">Top-K 相关块占比</div></div>
                  <div className="stat"><div className="k">MRR@{evalReport.summary.topK}</div><div className="v">{evalReport.summary.mrrAtK.toFixed(3)}</div><div className="sub">首个相关结果排名倒数</div></div>
                  <div className="stat"><div className="k">余弦阈值拒答</div><div className="v">{evalReport.summary.negativeRejected} / {evalReport.summary.negative}</div><div className="sub">拒答分 &lt; {evalReport.summary.threshold}</div></div>
                  <div className="stat"><div className="k">logit 拒答</div><div className="v">{evalReport.summary.logitRejected ?? '—'} / {evalReport.summary.negative}</div><div className="sub">Top-1 logit &lt; {logitThreshold}</div></div>
                </div>
                <div className="table-wrap">
                  <table className="eval-table">
                    <thead>
                      <tr><th>ID</th><th>问题</th><th>期望归属 / 页</th><th>召回文档与页码（分数）</th><th>Hit</th><th>Recall</th><th>RR</th></tr>
                    </thead>
                    <tbody>
                      {evalReport.rows.map((r) => (
                        <tr key={r.id} className={r.negative ? 'negative-row' : ''}>
                          <td>{r.id}</td>
                          <td>{r.question}<div className="note">{r.note}</div></td>
                          <td>{r.negative ? '无（拒答）' : `${r.expectedDocId ? shortDoc(r.expectedDocId) : '任意'} / ${r.expectedPages.join(', ')}`}</td>
                          <td>{r.retrievedPages.map((p) => evalMode === 'rerank'
                            ? `${shortDoc(p.docId)}#P${p.page}(logit ${p.rerankScore?.toFixed(2) ?? '-'} · RRF#${p.rrfRank ?? '-'} · D${p.denseScore?.toFixed(2) ?? '-'})`
                            : evalMode === 'hybrid'
                              ? `${shortDoc(p.docId)}#P${p.page}(RRF ${p.score.toFixed(3)} · D${p.denseScore?.toFixed(2) ?? '-'} · B${p.bm25Score?.toFixed(2) ?? '-'})`
                              : `${shortDoc(p.docId)}#P${p.page}(${p.score.toFixed(3)})`).join(' · ')}</td>
                          <td>{r.negative ? (r.logitRejected ? 'logit 拒答 ✓' : (r.rejected ? '余弦拒答 ✓' : '误召回 ✗')) : (r.hit ? '✓' : '✗')}</td>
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

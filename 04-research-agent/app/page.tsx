'use client'

import { useEffect, useRef, useState } from 'react'
import type { AgentRunResult, AgentStateName, AgentStreamEvent, EvalSummary, QuotaState, RecoveryTrace } from '@/lib/agent/types'
import type { MultiTurnSummary } from '@/lib/agent/multi-turn-eval'

interface ToolsInfo {
  upstreamHealthy: boolean
  upstreamError?: string
  upstreamToolUrl: string
  authMode: 'key' | 'open'
  specs: any[]
  sources: { name: string; source: string }[]
  toolsets: string[]
  quota: QuotaState
}

interface LiveToolItem {
  callId: string
  name: string
  state: 'calling' | 'done'
  ok: boolean
  detail: string
}

type Toolset = 'triple' | 'dual' | 'single'

const TOOLSET_LABELS: Record<Toolset, string> = {
  triple: 'ReAct 三工具（目录 + 指标对比 + 检索）',
  dual: 'ReAct 双工具（Day1 基线）',
  single: '单工具基线（仅检索）',
}

const PRESETS = [
  { id: 'p0', label: '① 单文档事实', q: '中文分块的大小和重叠一般取多少比较合适？' },
  { id: 'p1', label: '② 限定文档范围', q: '《前端发布与故障处置手册》里 CDN 缓存 TTL 定为多少秒？OPTIONS 预检超时设为多少秒？' },
  { id: 'p2', label: '③ 跨文档对比', q: '中文分块重叠的建议和 P1 故障响应时限分别出自哪份文档的哪一页？' },
  { id: 'p3', label: '④ 文档外拒答', q: '公司年会几点开始，在哪里举办？' },
  { id: 'p4', label: '⑤ 拼接陷阱', q: 'Redis 缓存雪崩时，发布灰度应该按 5%、25%、100% 递进还是直接全量？' },
  { id: 'p5', label: '⑥ 指标对比', q: '三份已入库文档中，分块数最多的是哪份？比最少的多多少个分块？' },
  { id: 'p6', label: '⑦ 三工具联动', q: '《前端发布与故障处置手册》有多少页？相比另外两份文档多或少多少页？并说明该手册中 CDN 缓存 TTL 是多少秒。' },
  { id: 'p7', label: '⑧ 多轮·指代', q: '它里面 OPTIONS 预检超时设为多少秒？' },
  { id: 'p8', label: '⑨ 多轮·省略', q: '它比最少的多多少个分块？' },
]

const STATE_LABELS: Record<AgentStateName, string> = {
  LOAD_TOOLS: '加载工具',
  REWRITE_QUERY: '记忆改写',
  DECIDE: '模型决策',
  EXECUTE_TOOLS: '执行工具',
  RECOVER: '恢复评估',
  FINALIZE: '输出收口',
  ABORT: '异常中止',
}

export default function Home() {
  const [info, setInfo] = useState<ToolsInfo | null>(null)
  const [apiKey, setApiKey] = useState('')
  const [question, setQuestion] = useState(PRESETS[1].q)
  const [toolset, setToolset] = useState<Toolset>('triple')
  const [maxSteps, setMaxSteps] = useState(4)
  const [running, setRunning] = useState(false)
  const [streaming, setStreaming] = useState(false)
  const [result, setResult] = useState<(AgentRunResult & { quota?: QuotaState }) | null>(null)
  const [error, setError] = useState('')
  const [liveStatus, setLiveStatus] = useState('')
  const [liveText, setLiveText] = useState('')
  const [liveTools, setLiveTools] = useState<LiveToolItem[]>([])
  const abortRef = useRef<AbortController | null>(null)
  const [evalSummary, setEvalSummary] = useState<EvalSummary | null>(null)
  const [evalRunning, setEvalRunning] = useState(false)
  const [evalToolset, setEvalToolset] = useState<Toolset>('triple')
  const [sessionId, setSessionId] = useState('demo-session')
  const [memoryFlash, setMemoryFlash] = useState('')
  const [stateTrail, setStateTrail] = useState<string[]>([])
  const [liveRecoveries, setLiveRecoveries] = useState<RecoveryTrace[]>([])
  const [multiSummary, setMultiSummary] = useState<MultiTurnSummary | null>(null)
  const [multiRunning, setMultiRunning] = useState(false)
  const [multiRoute, setMultiRoute] = useState<'memory' | 'stateless'>('memory')
  const [multiIds, setMultiIds] = useState('')

  useEffect(() => {
    fetch('/api/agent/tools')
      .then((r) => r.json())
      .then((d) => setInfo(d))
      .catch(() => {})
    const saved = typeof window !== 'undefined' ? window.localStorage.getItem('agent_api_key') : ''
    if (saved) setApiKey(saved)
    return () => abortRef.current?.abort()
  }, [])

  function headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' }
    if (apiKey.trim()) h.Authorization = `Bearer ${apiKey.trim()}`
    return h
  }

  function payload() {
    return {
      question,
      mode: toolset === 'single' ? 'single' : 'react',
      toolset,
      maxSteps,
      ...(sessionId.trim() ? { sessionId: sessionId.trim() } : {}),
    }
  }

  async function manageSession(action: 'reset' | 'create') {
    const id = action === 'create' ? `s-${Date.now().toString(36)}` : sessionId.trim()
    if (!id) return
    await fetch('/api/agent/sessions', {
      method: action === 'reset' ? 'DELETE' : 'POST',
      headers: headers(),
      ...(action === 'reset' ? {} : { body: JSON.stringify({ sessionId: id }) }),
    }).catch(() => {})
    if (action === 'reset') {
      await fetch(`/api/agent/sessions?sessionId=${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: headers(),
      }).catch(() => {})
    }
    setSessionId(id)
    setResult(null)
    setMemoryFlash(action === 'reset' ? `会话 ${id} 已清空` : `已切换到新会话 ${id}`)
    setStateTrail([])
  }

  async function run() {
    setRunning(true)
    setError('')
    setResult(null)
    setMemoryFlash('')
    setStateTrail([])
    setLiveRecoveries([])
    try {
      window.localStorage.setItem('agent_api_key', apiKey.trim())
      const res = await fetch('/api/agent/run', {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify(payload()),
      })
      const data = await res.json()
      if (!res.ok && !data.steps) {
        setError(data.error ?? `请求失败（HTTP ${res.status}）`)
      } else {
        setResult(data)
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setRunning(false)
    }
  }

  async function runStream() {
    const controller = new AbortController()
    abortRef.current = controller
    setStreaming(true)
    setError('')
    setResult(null)
    setLiveText('')
    setLiveTools([])
    setMemoryFlash('')
    setStateTrail([])
    setLiveRecoveries([])
    setLiveStatus('连接流式通道…')
    try {
      window.localStorage.setItem('agent_api_key', apiKey.trim())
      const res = await fetch('/api/agent/stream', {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify(payload()),
        signal: controller.signal,
      })
      if (!res.ok && !(res.headers.get('content-type') ?? '').includes('text/event-stream')) {
        const data = await res.json().catch(() => ({}))
        setError(data.error ?? `请求失败（HTTP ${res.status}）`)
        return
      }
      const reader = res.body!.getReader()
      const decoder = new TextDecoder('utf-8')
      let buffer = ''
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const frames = buffer.split('\n\n')
        buffer = frames.pop() ?? ''
        for (const frame of frames) {
          const line = frame.split('\n').find((l) => l.startsWith('data:'))
          if (!line) continue
          const raw = line.slice(5).trim()
          if (raw === '[DONE]') continue
          const ev = JSON.parse(raw) as AgentStreamEvent
          handleStreamEvent(ev)
        }
      }
    } catch (e) {
      if (controller.signal.aborted) setError('已中止流式运行')
      else setError(e instanceof Error ? e.message : String(e))
    } finally {
      setStreaming(false)
      abortRef.current = null
    }
  }

  function handleStreamEvent(ev: AgentStreamEvent) {
    switch (ev.type) {
      case 'status':
        setLiveStatus(ev.message)
        break
      case 'state':
        setStateTrail((prev) => [...prev, STATE_LABELS[ev.to]])
        break
      case 'memory':
        setMemoryFlash(ev.detail)
        break
      case 'recovery':
        setLiveRecoveries((prev) => [...prev, ev.trace])
        break
      case 'step_start':
        setLiveStatus(`Step ${ev.step} · 模型决策中…`)
        break
      case 'model_delta':
        setLiveText((prev) => prev + ev.text)
        break
      case 'tool_call':
        setLiveStatus(`Step ${ev.step} · 调用 ${ev.name}…`)
        setLiveTools((prev) => [
          ...prev,
          { callId: ev.callId, name: ev.name, state: 'calling', ok: true, detail: JSON.stringify(ev.args) },
        ])
        break
      case 'tool_result':
        setLiveTools((prev) =>
          prev.map((t) =>
            t.callId === ev.callId
              ? {
                  ...t,
                  state: 'done',
                  ok: ev.record.ok,
                  detail: `${ev.record.latencyMs}ms · ${ev.record.ok ? (ev.record.rejected ? 'L1 拒答' : '执行成功') : '执行失败'} · ${ev.record.source}`,
                }
              : t,
          ),
        )
        break
      case 'step_end':
        setLiveStatus(`Step ${ev.step} 完成 · 模型耗时 ${(ev.modelLatencyMs / 1000).toFixed(1)}s · token ${ev.usage.totalTokens}`)
        break
      case 'done':
        setResult(ev.result)
        setLiveStatus('流式运行已完成')
        break
      case 'error':
        setError(ev.error)
        break
    }
  }

  function abort() {
    abortRef.current?.abort()
  }

  async function runEval() {
    setEvalRunning(true)
    setError('')
    try {
      window.localStorage.setItem('agent_api_key', apiKey.trim())
      const res = await fetch('/api/agent/eval', {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ mode: evalToolset === 'single' ? 'single' : 'react', toolset: evalToolset }),
      })
      const data = await res.json()
      if (!res.ok) setError(data.error ?? `评测失败（HTTP ${res.status}）`)
      else setEvalSummary(data)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setEvalRunning(false)
    }
  }

  async function runMultiEval() {
    setMultiRunning(true)
    setError('')
    try {
      window.localStorage.setItem('agent_api_key', apiKey.trim())
      const res = await fetch('/api/agent/multi-turn-eval', {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({
          route: multiRoute,
          ...(multiIds.trim() ? { ids: multiIds.split(/[,，\s]+/).filter(Boolean) } : {}),
        }),
      })
      const data = await res.json()
      if (!res.ok) setError(data.error ?? `多轮评测失败（HTTP ${res.status}）`)
      else setMultiSummary(data)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setMultiRunning(false)
    }
  }

  const quota = result?.quota ?? info?.quota
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`
  const mem = result?.memory

  return (
    <div className="wrap">
      <header>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h1>项目④ 多工具研究 Agent · W5 Day2 → Day3（会话记忆与恢复）</h1>
          <div className="row">
            <span className={`tag ${info?.upstreamHealthy ? 'ok' : 'bad'}`} data-testid="upstream-status">
              {info ? (info.upstreamHealthy ? '上游工具服务正常' : '上游工具不可达') : '检测中…'}
            </span>
            <span className="tag grey" data-testid="auth-mode">
              {info ? (info.authMode === 'key' ? 'Bearer 鉴权' : '本机免鉴权') : '—'}
            </span>
          </div>
        </div>
        <p>三工具 ReAct + SSE 流式 + 会话记忆：显式状态机 → 跨轮指代消解与历史压缩 → 目录/指标/检索 → 有界恢复策略 → 回答或拒答；支持随时中断。</p>
      </header>

      <section className="panel">
        <div className="panel-head">
          <h2>① 任务运行</h2>
          <div className="row">
            {PRESETS.map((p) => (
              <button key={p.id} className="chip" onClick={() => setQuestion(p.q)} data-testid={`preset-${p.id}`}>
                {p.label}
              </button>
            ))}
          </div>
        </div>
        <textarea value={question} onChange={(e) => setQuestion(e.target.value)} data-testid="question" placeholder="输入研究问题…" />
        <div className="opts" style={{ marginTop: 8 }}>
          <label>
            会话 ID
            <input
              type="text"
              style={{ width: 170 }}
              value={sessionId}
              onChange={(e) => setSessionId(e.target.value)}
              data-testid="session-id"
            />
          </label>
          <button onClick={() => manageSession('create')} disabled={running || streaming} data-testid="new-session-btn">新建会话</button>
          <button onClick={() => manageSession('reset')} disabled={running || streaming} data-testid="reset-session-btn">清空会话</button>
          <span className="tag grey" data-testid="session-info">
            {mem ? `累计 ${mem.totalTurns} 轮 · 压缩 ${mem.compactionCount} 次 · ${mem.estimatedChars} 字` : '当前会话尚无记录'}
          </span>
        </div>
        <div className="opts">
          <label>
            工具集
            <select value={toolset} onChange={(e) => setToolset(e.target.value as Toolset)} data-testid="mode">
              {(Object.keys(TOOLSET_LABELS) as Toolset[]).map((k) => (
                <option key={k} value={k}>{TOOLSET_LABELS[k]}</option>
              ))}
            </select>
          </label>
          <label>
            最大步数
            <input type="number" min={1} max={6} value={maxSteps} onChange={(e) => setMaxSteps(Number(e.target.value))} data-testid="max-steps" />
          </label>
          <label>
            Bearer Key
            <input
              type="text"
              style={{ width: 150 }}
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={info?.authMode === 'key' ? '必填' : '可选'}
              data-testid="api-key"
            />
          </label>
          <button onClick={run} disabled={running || streaming || !question.trim()} data-testid="run-btn">
            {running ? '推理中…' : '运行 Agent'}
          </button>
          <button onClick={runStream} disabled={running || streaming || !question.trim()} data-testid="stream-btn">
            {streaming ? '流式推理中…' : '流式运行'}
          </button>
          <button onClick={abort} disabled={!streaming} data-testid="abort-btn">中止</button>
        </div>
        {error && <div className="err" data-testid="error">{error}</div>}
        {(stateTrail.length > 0 || memoryFlash) && (
          <div className="hint" data-testid="memory-info" style={{ marginTop: 8 }}>
            {stateTrail.length > 0 && <div data-testid="state-strip">状态流：{stateTrail.join(' → ')}</div>}
            {memoryFlash && <div data-testid="memory-flash">记忆事件：{memoryFlash}</div>}
          </div>
        )}
        {quota && (
          <div className="hint" data-testid="quota">
            配额（client={quota.clientId}）：每分钟剩余 {quota.remainingMinute}/{quota.limitPerMinute}，今日剩余 {quota.remainingDaily}/{quota.dailyLimit}，今日累计 token {quota.usedTokensToday}
          </div>
        )}
      </section>

      {(streaming || (liveStatus && result)) && (
        <section className="panel" data-testid="live-panel">
          <div className="panel-head">
            <h2>② SSE 实时进度</h2>
            <span className={`tag ${streaming ? 'ok' : 'grey'}`} data-testid="live-status">{liveStatus}</span>
          </div>
          <div className="hint">流式累积模型输出（最终回答以「最终回答」面板为准）：</div>
          <div className="answer-box" style={{ marginTop: 8 }}>
            <div className="answer-text" data-testid="live-delta">{liveText || '（等待模型输出…）'}</div>
          </div>
          {liveTools.length > 0 && (
            <div style={{ marginTop: 10 }}>
              {liveTools.map((t, idx) => (
                <div key={`${t.callId}-${idx}`} className="tool-card" data-testid="live-tool">
                  <div className="tool-head">
                    <span className={`tag ${t.state === 'calling' ? 'warn' : t.ok ? 'ok' : 'bad'}`}>
                      {t.state === 'calling' ? '调用中' : t.ok ? '完成' : '失败'}
                    </span>
                    <strong className="mono">{t.name}</strong>
                    <span className="tag grey">{t.detail}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
          {liveRecoveries.length > 0 && (
            <div className="hint" style={{ marginTop: 8 }} data-testid="live-recovery">
              恢复动作：{liveRecoveries.map((r) => `${r.toolName}/${r.action}${r.recovered ? '(已恢复)' : ''}`).join(' → ')}
            </div>
          )}
        </section>
      )}

      {result && (
        <>
          <section className="panel">
            <div className="panel-head">
              <h2>③ 最终回答</h2>
              <div className="row">
                <span className={`tag ${result.ok ? 'ok' : 'warn'}`} data-testid="stop-reason">{result.stopReason}</span>
                <span className="tag grey">{result.mode}</span>
              </div>
            </div>
            <div className="stats">
              <div className="stat"><div className="k">推理步数</div><div className="v" data-testid="stat-steps">{result.steps.length}</div></div>
              <div className="stat"><div className="k">工具调用</div><div className="v" data-testid="stat-tools">{result.toolCallsCount}</div></div>
              <div className="stat"><div className="k">Token 合计</div><div className="v">{result.usage.totalTokens}</div></div>
              <div className="stat"><div className="k">总耗时</div><div className="v">{(result.elapsedMs / 1000).toFixed(1)}s</div></div>
              <div className="stat"><div className="k">回答引用</div><div className="v">{result.refs.length}</div></div>
              <div className="stat"><div className="k">记忆改写</div><div className="v" data-testid="stat-rewrite">{mem?.usedHistory ? '是' : '否'}</div></div>
            </div>
            {(mem || result.recoveries.length > 0) && (
              <div className="hint" style={{ marginTop: 10 }} data-testid="memory-detail">
                {mem && (
                  <div>
                    会话记忆：{mem.totalTurns} 轮 · 压缩 {mem.compactionCount} 次 · 改写 token {mem.rewriteTokens} · 改写后问题：{mem.rewrittenQuestion}
                    {mem.resolved.length > 0 && ` · 指代解析：${mem.resolved.join('；')}`}
                  </div>
                )}
                {result.recoveries.length > 0 && (
                  <div data-testid="recovery-detail">恢复策略：{result.recoveries.map((r) => `${r.toolName}/${r.category}→${r.action}（${r.attempts} 次${r.recovered ? '，已恢复' : ''}）`).join('；')}</div>
                )}
              </div>
            )}
            <div className="answer-box" style={{ marginTop: 14 }}>
              <div className="answer-text" data-testid="answer">{result.answer || result.error || '（无回答）'}</div>
              {result.refs.length > 0 && (
                <div className="refs" data-testid="answer-refs">
                  {result.refs.map((r, idx) => <span key={`${r}-${idx}`} className="ref">{r}</span>)}
                </div>
              )}
            </div>
          </section>

          <section className="panel">
            <h2>④ ReAct 轨迹时间线</h2>
            {result.steps.map((s) => (
              <div key={s.step} className="step" data-testid={`step-${s.step}`}>
                <div className="step-head">
                  <span className="step-title">Step {s.step} · 模型决策</span>
                  <span>finish_reason={s.finishReason} · 模型耗时 {(s.modelLatencyMs / 1000).toFixed(1)}s · token {s.usage.totalTokens}</span>
                </div>
                {s.toolResults.length === 0 ? (
                  <div className="hint">无工具调用，输出最终回答</div>
                ) : (
                  s.toolResults.map((t, i) => (
                    <div key={`${t.toolCallId}-${i}`} className="tool-card" data-testid="tool-card">
                      <div className="tool-head">
                        <span className={`tag ${t.ok ? (t.rejected ? 'warn' : 'ok') : 'bad'}`}>
                          {t.source === 'guard' ? '重复调用守卫' : t.ok ? (t.rejected ? 'L1 拒答' : '执行成功') : t.retryable ? '可修正错误' : '执行失败'}
                        </span>
                        <strong className="mono">{t.name}</strong>
                        <span className="tag grey">{t.latencyMs}ms</span>
                        <span className="tag grey">{t.source}</span>
                      </div>
                      <div className="args mono">args: {JSON.stringify(t.args)}</div>
                      {t.error && <div className="err">{t.error}</div>}
                      {t.rejectionReason && <div className="err" style={{ color: '#d97706' }}>{t.rejectionReason}</div>}
                      {t.refs.length > 0 && (
                        <div className="refs">
                          {[...new Set(t.refs)].map((r, idx) => <span key={`${r}-${idx}`} className={`ref ${t.rejected ? 'reject' : ''}`}>{r}</span>)}
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
            ))}
          </section>
        </>
      )}

      <section className="panel">
        <div className="panel-head">
          <h2>⑤ 端到端评测（20 题：14 正 + 6 负，含 4 题精确指标对比）</h2>
          <div className="row">
            <select value={evalToolset} onChange={(e) => setEvalToolset(e.target.value as Toolset)} data-testid="eval-mode">
              {(Object.keys(TOOLSET_LABELS) as Toolset[]).map((k) => (
                <option key={k} value={k}>{TOOLSET_LABELS[k]}</option>
              ))}
            </select>
            <button onClick={runEval} disabled={evalRunning} data-testid="eval-btn">{evalRunning ? '评测中…' : '运行评测'}</button>
          </div>
        </div>
        {evalSummary ? (
          <>
            <div className="stats">
              <div className="stat"><div className="k">总体正确率</div><div className="v" data-testid="eval-accuracy">{pct(evalSummary.overallAccuracy)}</div></div>
              <div className="stat"><div className="k">负样本拒答率</div><div className="v" data-testid="eval-refusal">{pct(evalSummary.negativeRefusalRate)}</div></div>
              <div className="stat"><div className="k">正样本引用率</div><div className="v">{pct(evalSummary.positiveCitationRate)}</div></div>
              <div className="stat"><div className="k">平均步数 / 工具</div><div className="v">{evalSummary.avgSteps.toFixed(2)} / {evalSummary.avgToolCalls.toFixed(2)}</div></div>
              <div className="stat"><div className="k">平均耗时</div><div className="v">{(evalSummary.avgLatencyMs / 1000).toFixed(1)}s</div></div>
            </div>
            <div className="scroll" style={{ marginTop: 14 }}>
              <table>
                <thead><tr><th>ID</th><th>类型</th><th>结果</th><th>拒答</th><th>步数</th><th>工具链</th><th>数值命中</th><th>引用</th></tr></thead>
                <tbody>
                  {evalSummary.cases.map((c) => (
                    <tr key={c.id}>
                      <td className="mono">{c.id}</td>
                      <td>{c.category}</td>
                      <td><span className={`tag ${c.pass ? 'ok' : 'bad'}`}>{c.pass ? 'PASS' : 'FAIL'}</span></td>
                      <td>{c.refused ? '是' : '否'}</td>
                      <td>{c.steps}</td>
                      <td className="mono">{c.toolNames.join(' → ') || '—'}</td>
                      <td>{c.expectedNumbers ? (c.numberHit ? '是' : '否') : '—'}</td>
                      <td className="mono">{c.citedRefs.join(', ') || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : <div className="empty">尚未运行评测</div>}
      </section>

      <section className="panel" data-testid="multi-eval-panel">
        <div className="panel-head">
          <h2>⑦ 多轮会话评测（9 场景 / 26 轮：无记忆基线 vs 会话记忆）</h2>
          <div className="row">
            <select value={multiRoute} onChange={(e) => setMultiRoute(e.target.value as 'memory' | 'stateless')} data-testid="multi-route">
              <option value="memory">会话记忆 + 指代消解</option>
              <option value="stateless">无记忆基线（每轮独立）</option>
            </select>
            <input
              type="text"
              style={{ width: 120 }}
              value={multiIds}
              onChange={(e) => setMultiIds(e.target.value)}
              placeholder="场景 ID，如 M01"
              data-testid="multi-ids"
            />
            <button onClick={runMultiEval} disabled={multiRunning} data-testid="multi-eval-btn">{multiRunning ? '多轮评测中…' : '运行多轮评测'}</button>
          </div>
        </div>
        {multiSummary ? (
          <>
            <div className="stats">
              <div className="stat"><div className="k">轮次正确率</div><div className="v" data-testid="multi-accuracy">{pct(multiSummary.turnAccuracy)}</div></div>
              <div className="stat"><div className="k">场景全通过</div><div className="v">{pct(multiSummary.scenarioAccuracy)}</div></div>
              <div className="stat"><div className="k">改写命中率</div><div className="v" data-testid="multi-rewrite">{pct(multiSummary.requiredRewriteHitRate)}</div></div>
              <div className="stat"><div className="k">压缩场景数</div><div className="v">{multiSummary.compactionScenarios}</div></div>
              <div className="stat"><div className="k">改写 token</div><div className="v">{multiSummary.rewriteTokens}</div></div>
            </div>
            <div className="scroll" style={{ marginTop: 12 }}>
              {multiSummary.scenarios.map((s) => (
                <div key={s.id} className="tool-card" style={{ marginBottom: 8 }} data-testid="multi-scenario">
                  <div className="tool-head">
                    <strong className="mono">{s.id} {s.name}</strong>
                    <span className={`tag ${s.pass ? 'ok' : 'bad'}`}>{s.turns.filter((t) => t.pass).length}/{s.turns.length} 轮通过</span>
                    <span className="tag grey">改写 {s.rewrittenCount} · 压缩 {s.compactionCount} · token {s.totalTokens}</span>
                  </div>
                  <div className="hint">
                    {s.turns.map((t) => (
                      <div key={t.turnIndex}>
                        T{t.turnIndex} <span className={t.pass ? '' : 'err'}>{t.pass ? 'PASS' : 'FAIL'}</span> · {t.question}
                        {t.changed && ` → 改写为「${t.rewrittenQuestion}」`}
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </>
        ) : <div className="empty">尚未运行多轮评测</div>}
      </section>

      <section className="panel">
        <h2>⑥ 工具契约（来自上游唯一真源 + 本地派生）</h2>
        <div className="hint" data-testid="tool-url">上游：{info?.upstreamToolUrl ?? '—'}</div>
        {(info?.specs ?? []).map((s) => (
          <div key={s.function.name} className="spec" data-testid="tool-spec">
            <div className="row">
              <strong className="mono">{s.function.name}</strong>
              <span className="tag grey">{info?.sources.find((x) => x.name === s.function.name)?.source}</span>
            </div>
            <div className="hint">{s.function.description}</div>
            <pre className="mono">{JSON.stringify(s.function.parameters, null, 2)}</pre>
          </div>
        ))}
      </section>
    </div>
  )
}

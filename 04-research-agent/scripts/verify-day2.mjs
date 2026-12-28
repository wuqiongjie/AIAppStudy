/**
 * W5 Day2 验收：确定性指标工具、SSE 流式事件序列、中断语义、三工具/双工具/单工具对照评测。
 * 前提：项目② 3200 与项目④ 3300 均在运行，且 .env.local 中 AGENT_API_KEY=w5-demo-key。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { executeToolCall } from '../lib/agent/tools.ts'

const BASE = 'http://localhost:3300'
const API_KEY = 'w5-demo-key'
const CLIENT = 'verify-day2'

let passed = 0
let failed = 0
const check = (cond, label, detail = '') => {
  if (cond) { passed++; console.log(`  ✓ ${label}`) }
  else { failed++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`) }
}

const hdr = (clientId = CLIENT) => ({
  'Content-Type': 'application/json',
  Authorization: `Bearer ${API_KEY}`,
  'x-client-id': clientId,
})

async function post(pathname, body, extra = {}) {
  const res = await fetch(`${BASE}${pathname}`, {
    method: 'POST',
    headers: { ...hdr(), ...extra },
    body: JSON.stringify(body),
  })
  return { status: res.status, headers: res.headers, data: await res.json() }
}

async function runSse(body, clientId = CLIENT) {
  const res = await fetch(`${BASE}/api/agent/stream`, {
    method: 'POST',
    headers: hdr(clientId),
    body: JSON.stringify(body),
  })
  const events = []
  const reader = res.body.getReader()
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
      events.push(raw === '[DONE]' ? '[DONE]' : JSON.parse(raw))
    }
  }
  return { status: res.status, headers: res.headers, events }
}

async function main() {
  console.log('\n[1] compare_document_metrics 工具单测（确定性计算）')
  const call = (args) => executeToolCall({
    id: `call_m_${Math.random().toString(36).slice(2, 8)}`,
    type: 'function',
    function: { name: 'compare_document_metrics', arguments: JSON.stringify(args) },
  })
  const all = await call({})
  const payload = JSON.parse(String(all.toolMessage.content))
  check(all.ok === true && all.record.source === 'local-kb-metrics', '指标工具执行成功并标注来源')
  check(payload.documents.length === 3, '覆盖 3 份文档')
  check(payload.metrics.chunkCount.max.value === 20 && payload.metrics.chunkCount.min.value === 5 && payload.metrics.chunkCount.diff === 15,
    '分块数极大值/极小值/差值准确（20 / 5 / 15）')
  check(payload.metrics.chunkCount.sum === 32, '分块数合计准确（32）')
  check(payload.metrics.chars.diff === 3229, '字符数差值准确（4395 - 1166 = 3229）')
  check(payload.metrics.totalPages.sum === 18, '总页数合计准确（4 + 4 + 10 = 18）')
  const scoped = await call({ docIds: ['sample-rag-handbook', 'sample-deploy-runbook'], metric: 'totalPages' })
  const scopedPayload = scoped.ok ? JSON.parse(String(scoped.toolMessage.content)) : {}
  check(scoped.ok === true && scopedPayload.focus?.sum === 8 && scopedPayload.focus?.diff === 0,
    'docIds 过滤 + metric 聚焦生效（页数合计 8、差值 0）')
  const badMetric = await call({ metric: 'no_such_metric' })
  check(badMetric.ok === false && badMetric.retryable === true, '非法 metric 标为 retryable')
  const badDocId = await call({ docIds: ['not-a-doc'] })
  check(badDocId.ok === false && badDocId.retryable === true, '未知 docId 标为 retryable，可回填模型修正')
  check(payload.note.includes('不包含文档正文事实'), '明确指标工具不提供正文结论')

  console.log('\n[2] 三工具联动端到端')
  const multi = await post('/api/agent/run', {
    question: '《前端发布与故障处置手册》有多少页？相比另外两份文档多或少多少页？并说明该手册中 CDN 缓存 TTL 是多少秒。',
    toolset: 'triple',
  })
  const names = multi.data.steps.flatMap((s) => s.toolResults.map((t) => t.name))
  check(multi.data.stopReason === 'final_answer', '三工具联动题正常收口', multi.data.stopReason)
  check(['list_knowledge_documents', 'compare_document_metrics', 'search_knowledge_base'].every((n) => names.includes(n)),
    '单题依次使用目录、指标、检索三类工具', names.join(' → '))
  check(multi.data.answer.includes('300') && multi.data.refs.some((r) => r.startsWith('sample-deploy-runbook#')),
    '正文事实带页码引用，目录指标不伪造页码')
  check(multi.data.answer.includes('[sample-deploy-runbook#'), '回答中同时存在正文页码引用')

  console.log('\n[3] SSE 流式事件序列与内容一致性')
  const sse = await runSse({
    question: '三份已入库文档中，分块数最多的是哪份？比最少的多多少个分块？',
    toolset: 'triple',
  }, 'verify-day2-sse')
  const types = sse.events.filter((e) => e !== '[DONE]').map((e) => e.type)
  check(sse.status === 200 && sse.headers.get('content-type')?.includes('text/event-stream'), '返回 text/event-stream')
  check(sse.events.at(-1) === '[DONE]', '以 [DONE] 结束')
  check(types.includes('status') && types.includes('step_start') && types.includes('step_end') && types.includes('done'),
    '包含 status / step_start / step_end / done 骨架')
  check(types[0] === 'state' && types.includes('state'), 'Day3 状态机事件前置，向前兼容 Day2 事件骨架')
  check(types.includes('tool_call') && types.includes('tool_result'), '实时推送工具调用与结果事件')
  const deltas = sse.events.filter((e) => e.type === 'model_delta').map((e) => e.text).join('')
  const done = sse.events.find((e) => e.type === 'done')?.result
  check(deltas.length > 20 && deltas === done.answer, 'model_delta 逐片累积与 done.result.answer 完全一致')
  check(done.usage.totalTokens > 0 && done.quota?.clientId === 'verify-day2-sse', 'done 携带 token 与配额快照')
  check(Number(sse.headers.get('x-ratelimit-remaining-minute')) < 30, 'SSE 响应头回传剩余配额')
  const toolResultEvents = sse.events.filter((e) => e.type === 'tool_result')
  check(toolResultEvents.every((e) => typeof e.callId === 'string' && e.record.toolCallId === e.callId),
    'tool_result 事件含 callId，前端可精确匹配并行调用')

  console.log('\n[4] 客户端中断与配额语义')
  const abortClient = `verify-day2-abort-${Date.now()}`
  const ac = new AbortController()
  let clientAborted = false
  let sawToolResult = false
  try {
    const res = await fetch(`${BASE}/api/agent/stream`, {
      method: 'POST',
      headers: hdr(abortClient),
      body: JSON.stringify({ question: '中文分块重叠的建议和 P1 故障响应时限分别出自哪份文档的哪一页？', toolset: 'triple' }),
      signal: ac.signal,
    })
    const reader = res.body.getReader()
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
        if (raw !== '[DONE]' && JSON.parse(raw).type === 'tool_result') sawToolResult = true
      }
      if (sawToolResult) { ac.abort(); clientAborted = true; break }
    }
  } catch (e) {
    clientAborted = e.name === 'AbortError'
  }
  check(sawToolResult && clientAborted, '收到首个 tool_result 后立即中断流式读取生效')
  let snapshot = await fetch(`${BASE}/api/agent/run`, { headers: { 'x-client-id': abortClient } }).then((r) => r.json())
  for (let i = 0; i < 12 && snapshot.quota.usedTokensToday === 0; i++) {
    await new Promise((r) => setTimeout(r, 250))
    snapshot = await fetch(`${BASE}/api/agent/run`, { headers: { 'x-client-id': abortClient } }).then((r) => r.json())
  }
  check(snapshot.quota.remainingDaily === snapshot.quota.dailyLimit - 1, '中断已消耗 1 次配额且不退还')
  check(snapshot.quota.usedTokensToday > 0, '中断前已完成轮次的 token 按实际累计', `usedTokensToday=${snapshot.quota.usedTokensToday}`)

  const tmpDir = path.join(process.cwd(), '.tmp')
  fs.mkdirSync(tmpDir, { recursive: true })
  const summaries = {}
  if (!process.argv.includes('--skip-eval')) {
    console.log('\n[5] 20 题三工具 vs 双工具 vs 单工具对照（结果写入 .tmp）')
    for (const toolset of ['triple', 'dual', 'single']) {
      const r = await post('/api/agent/eval', { toolset })
      check(r.status === 200 && r.data.total === 20, `${toolset} 评测 20 题完成`)
      summaries[toolset] = r.data
      fs.writeFileSync(path.join(tmpDir, `eval-day2-${toolset}.json`), JSON.stringify(r.data, null, 2))
      console.log(
        `    ${toolset.padEnd(6)} accuracy=${r.data.overallAccuracy.toFixed(4)} refusal=${r.data.negativeRefusalRate.toFixed(4)}` +
        ` steps=${r.data.avgSteps.toFixed(2)} tools=${r.data.avgToolCalls.toFixed(2)}` +
        ` ms=${r.data.avgLatencyMs.toFixed(0)} tokens=${r.data.totalTokens}`,
      )
    }
  } else {
    console.log('\n[5] 复用 .tmp 中已生成的三组评测结果')
    for (const toolset of ['triple', 'dual', 'single']) {
      summaries[toolset] = JSON.parse(fs.readFileSync(path.join(tmpDir, `eval-day2-${toolset}.json`), 'utf8'))
    }
  }
  const numericIds = ['C01', 'C02', 'C03', 'C04']
  for (const toolset of ['triple', 'dual', 'single']) {
    const cases = summaries[toolset].cases.filter((c) => numericIds.includes(c.id))
    const passedCount = cases.filter((c) => c.pass).length
    console.log(`    ${toolset.padEnd(6)} numeric_compare=${passedCount}/4 (${cases.map((c) => c.id + ':' + (c.pass ? 'P' : 'F')).join(' ')})`)
  }
  check(summaries.triple.cases.filter((c) => numericIds.includes(c.id) && c.pass).length >= 3,
    '三工具路线能完成绝大多数精确指标对比题')

  console.log(`\n结果：${passed} 通过 / ${failed} 失败\n`)
  if (failed > 0) process.exitCode = 1
}

main().catch((err) => {
  console.error('验收脚本异常：', err)
  process.exitCode = 1
})

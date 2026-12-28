/**
 * W5 Day1 API + 工具层验收。
 * 前提：项目② http://localhost:3200 与项目④ http://localhost:3300 均在运行，且 .env.local 中 AGENT_API_KEY=w5-demo-key。
 */
import assert from 'node:assert/strict'
import { executeToolCall, extractRefs, loadToolSpecs } from '../lib/agent/tools.ts'

const BASE = 'http://localhost:3300'
const UPSTREAM = 'http://localhost:3200/api/tools/search'
const API_KEY = 'w5-demo-key'
const CLIENT = 'verify-day1'

let passed = 0
let failed = 0
const check = (cond, label, detail = '') => {
  if (cond) { passed++; console.log(`  ✓ ${label}`) }
  else { failed++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`) }
}

async function post(path, body, extraHeaders = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify(body),
  })
  const data = await res.json()
  return { status: res.status, headers: res.headers, data }
}

async function main() {
  console.log('\n[1] 工具契约与上游一致性')
  const toolsRes = await fetch(`${BASE}/api/agent/tools`).then((r) => r.json())
  const upstreamRes = await fetch(UPSTREAM).then((r) => r.json())
  check(toolsRes.upstreamHealthy === true, '上游健康检查为 true')
  check(toolsRes.authMode === 'key', '鉴权模式为 Bearer key')
  check(toolsRes.specs.length === 3, 'Day2 ReAct 模式挂载 3 个工具（Day1 为 2 个）')
  check(
    toolsRes.specs.map((s) => s.function.name).join(',') === 'list_knowledge_documents,compare_document_metrics,search_knowledge_base',
    '工具顺序与来源正确',
  )
  check(
    JSON.stringify(toolsRes.specs.find((s) => s.function.name === 'search_knowledge_base')) ===
      JSON.stringify(upstreamRes.tools[0]),
    'search_knowledge_base schema 与上游唯一真源逐字一致',
  )
  const singleBundle = await loadToolSpecs('single')
  check(singleBundle.specs.length === 1 && singleBundle.specs[0].function.name === 'search_knowledge_base', 'single 基线仅挂 1 个工具')

  console.log('\n[2] 鉴权与输入校验')
  const authHeaders = { Authorization: `Bearer ${API_KEY}`, 'x-client-id': CLIENT }
  const noAuth = await post('/api/agent/run', { question: '测试' })
  check(noAuth.status === 401, '缺少 Bearer 返回 401', `实际 ${noAuth.status}`)
  const badAuth = await post('/api/agent/run', { question: '测试' }, { Authorization: 'Bearer wrong-key', 'x-client-id': CLIENT })
  check(badAuth.status === 401, '错误 Bearer 返回 401', `实际 ${badAuth.status}`)
  const emptyQ = await post('/api/agent/run', { question: '   ' }, authHeaders)
  check(emptyQ.status === 400, '空问题返回 400', `实际 ${emptyQ.status}`)

  console.log('\n[3] 工具层单测（参数错误回填 / 目录脱敏 / 引用提取）')
  const badArgs = await executeToolCall({
    id: 'call_bad_1',
    type: 'function',
    function: { name: 'search_knowledge_base', arguments: JSON.stringify({ query: '', topK: 99 }) },
  })
  check(badArgs.ok === false && badArgs.retryable === true, '非法参数标为 retryable，可回填模型修正')
  check(/query|topK/.test(badArgs.record.error ?? ''), '错误信息说明具体非法字段', badArgs.record.error)
  const unknown = await executeToolCall({
    id: 'call_unknown_1',
    type: 'function',
    function: { name: 'not_a_tool', arguments: '{}' },
  })
  check(unknown.ok === false && unknown.retryable === true && unknown.record.source === 'guard', '未知工具由守卫层返回可恢复错误')
  const docs = await executeToolCall({
    id: 'call_docs_1',
    type: 'function',
    function: { name: 'list_knowledge_documents', arguments: '{}' },
  })
  check(docs.ok === true && docs.record.evidenceCount === 3, '目录工具返回 3 份文档')
  check(!JSON.stringify(docs.toolMessage.content).includes('vector'), '目录工具不泄露向量字段')
  const docsPayload = JSON.parse(String(docs.toolMessage.content))
  const docNames = docsPayload.documents?.map((d) => d.docName) ?? []
  check(docNames.length === 3 && docNames.every(Boolean), '目录工具返回可读文档名（修复 Day1 docName 缺失）', docNames.join(','))
  check(
    extractRefs('见 [sample-deploy-runbook#P3] 与 [sample-rag-handbook#P2]，并非 [bad#X9]').join(',') ===
      'sample-deploy-runbook#P3,sample-rag-handbook#P2',
    '引用提取正则准确且过滤非法格式',
  )

  console.log('\n[4] ReAct 端到端行为')
  const scoped = await post('/api/agent/run', {
    question: '《前端发布与故障处置手册》里 CDN 缓存 TTL 定为多少秒？OPTIONS 预检超时设为多少秒？',
    mode: 'react',
  }, authHeaders)
  const scopedNames = scoped.data.steps.flatMap((s) => s.toolResults.map((t) => t.name))
  check(scoped.status === 200 && scoped.data.stopReason === 'final_answer', '限定范围题正常收口')
  check(scopedNames[0] === 'list_knowledge_documents' && scopedNames.includes('search_knowledge_base'), '工具链呈现「先列目录 → 再定向检索」', scopedNames.join(' → '))
  check(scoped.data.answer.includes('300') && scoped.data.refs.includes('sample-deploy-runbook#P3'), '答案含正确数值与页码引用')
  check(Number(scoped.headers.get('x-ratelimit-remaining-minute')) < 30, '响应头回传剩余分钟配额')

  const cross = await post('/api/agent/run', {
    question: '中文分块重叠的建议和 P1 故障响应时限分别出自哪份文档的哪一页？',
    mode: 'react',
  }, authHeaders)
  check(cross.data.stopReason === 'final_answer', '跨文档对比题正常收口')
  check(
    cross.data.refs.some((r) => r.startsWith('sample-rag-handbook#')) &&
      cross.data.refs.some((r) => r.startsWith('sample-deploy-runbook#')),
    '跨文档对比同时引用两份文档',
    cross.data.refs.join(','),
  )

  const oos = await post('/api/agent/run', { question: '公司年会几点开始，在哪里举办？', mode: 'react' }, authHeaders)
  check(/资料中未提及|资料不足|未提及/.test(oos.data.answer), '文档外问题如实拒答', oos.data.answer.slice(0, 80))
  check(oos.data.refs.length === 0, '拒答不编造引用')

  const trap = await post('/api/agent/run', {
    question: 'Redis 缓存雪崩时，发布灰度应该按 5%、25%、100% 递进还是直接全量？',
    mode: 'react',
  }, authHeaders)
  check(/资料中未提及|资料不足|未提及|不能拼成|不能组合推断/.test(trap.data.answer), '跨文档拼接陷阱由 L2 拒答', trap.data.answer.slice(0, 100))
  check(/不能拼成|没有给出|未给出|没有任何(文档|一处)|没有证据说明|不属于同一场景|不同场景|分属不同文档/.test(trap.data.answer), '拼接陷阱明确否定跨场景联动', trap.data.answer.slice(0, 100))

  const base = await post('/api/agent/run', { question: '中文分块的大小和重叠一般取多少比较合适？', mode: 'single' }, authHeaders)
  const baseNames = base.data.steps.flatMap((s) => s.toolResults.map((t) => t.name))
  check(base.data.ok === true && baseNames.includes('search_knowledge_base'), 'single 基线可完成单文档问答')
  check(!baseNames.includes('list_knowledge_documents'), 'single 基线不调用目录工具')

  const capped = await post('/api/agent/run', {
    question: '中文分块重叠的建议和 P1 故障响应时限分别出自哪份文档的哪一页？',
    mode: 'react',
    maxSteps: 1,
  }, authHeaders)
  check(capped.data.stopReason === 'max_steps', 'maxSteps=1 时触发步数上限而非伪装完成', capped.data.stopReason)
  check(capped.data.steps.length === 1 && capped.data.toolCallsCount >= 1, '步数上限约束模型轮次（单轮可并行多个 tool_calls）', `steps=${capped.data.steps.length}, tools=${capped.data.toolCallsCount}`)

  console.log('\n[5] 评测集元信息')
  const meta = await fetch(`${BASE}/api/agent/eval`).then((r) => r.json())
  check(meta.total === 20 && meta.positiveCount === 14 && meta.negativeCount === 6, '评测集 14 正 + 6 负（含 4 题数值对比）')
  check(meta.categories.length === 6, '覆盖 6 类场景')

  console.log(`\n结果：${passed} 通过 / ${failed} 失败\n`)
  if (failed > 0) process.exitCode = 1
}

main().catch((err) => {
  console.error('验收脚本异常：', err)
  process.exitCode = 1
})

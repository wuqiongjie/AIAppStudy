/**
 * W5 Day3 验收：会话记忆压缩、跨轮指代消解、显式状态机、SSE 记忆事件、
 * 工具失败恢复（瞬态重试 / 参数自修正上限 / 熔断降级）与多轮对照评测。
 * 前提：项目② 3200 与项目④ 3300 均在运行，.env.local 中 AGENT_API_KEY=w5-demo-key。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  appendTurn, buildMemoryContext, compactSession, createSession, estimateSessionChars,
  needsRewrite, validateRewrite, MEMORY_LIMITS,
} from '../lib/agent/memory.ts'
import { classifyFailure, createRecoveryState, DEFAULT_RECOVERY_POLICY, executeWithRecovery } from '../lib/agent/recovery.ts'

const BASE = 'http://localhost:3300'
const API_KEY = 'w5-demo-key'
const CLIENT = 'verify-day3'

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
    method: 'POST', headers: { ...hdr(), ...extra }, body: JSON.stringify(body),
  })
  return { status: res.status, data: await res.json() }
}
async function runSse(body, clientId = CLIENT) {
  const res = await fetch(`${BASE}/api/agent/stream`, {
    method: 'POST', headers: hdr(clientId), body: JSON.stringify(body),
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
  return { status: res.status, events }
}
const fakeCall = (name = 'search_knowledge_base') => ({
  id: `call_${Math.random().toString(36).slice(2, 9)}`,
  type: 'function',
  function: { name, arguments: '{}' },
})
const fakeOk = (call) => ({
  ok: true, retryable: false,
  record: { toolCallId: call.id, name: call.function.name, args: {}, ok: true, retryable: false, refs: [], modelContent: '{}', latencyMs: 1, source: 'remote-kb' },
  toolMessage: { role: 'tool', tool_call_id: call.id, name: call.function.name, content: '{}' },
})
const fakeFail = (call, error, retryable = false) => ({
  ok: false, retryable,
  record: { toolCallId: call.id, name: call.function.name, args: {}, ok: false, retryable, error, refs: [], modelContent: JSON.stringify({ ok: false, error, retryable }), latencyMs: 1, source: 'remote-kb' },
  toolMessage: { role: 'tool', tool_call_id: call.id, name: call.function.name, content: JSON.stringify({ ok: false, error, retryable }) },
})

async function main() {
  console.log('\n[1] 会话记忆与确定性压缩单测')
  const s = createSession('unit-memory')
  check(s.totalTurns === 0 && s.summary === null, '新会话为空')
  for (let i = 1; i <= 7; i++) {
    appendTurn(s, {
      question: `第 ${i} 轮关于分块策略的问题？`,
      answer: `第 ${i} 轮回答，依据 [sample-rag-handbook#P3] 给出结论与较长说明文本用于触发压缩阈值。`,
      refused: false,
      refs: ['sample-rag-handbook#P3'],
      toolNames: ['search_knowledge_base'],
    })
  }
  check(s.totalTurns === 7, '累计轮次记录准确')
  check(s.compactionCount >= 1, '超过轮次阈值触发确定性压缩')
  check(s.turns.length === MEMORY_LIMITS.keepRecentTurns, '仅保留最近 2 轮原文')
  check(s.summary?.includes('已确认事实') && s.summary?.includes('sample-rag-handbook'), '结构化摘要含事实与文档线索')
  check(estimateSessionChars(s) < MEMORY_LIMITS.compactTriggerChars, '压缩后上下文体积回落到阈值内')
  const ctx = buildMemoryContext(s)
  check(ctx.hasHistory && ctx.historyPrompt.includes('【历史摘要】') && ctx.historyPrompt.includes('最近对话'), '记忆上下文同时包含摘要与最近对话')
  check(needsRewrite('它里面 OPTIONS 预检超时是多少？', ctx), '指代问题命中改写路由')
  check(!needsRewrite('MySQL 慢查询日志的 long_query_time 默认建议设为多少秒？', ctx), '自包含问题不触发改写路由')
  check(validateRewrite('它有多大？', '《前端发布与故障处置手册》有多少页？', ctx.historyPrompt).ok, '合法改写通过校验')
  check(!validateRewrite('它有多大？', '《前端发布与故障处置手册》有 300 页？', ctx.historyPrompt).ok, '改写引入新数字被拒绝')
  check(!validateRewrite('它有多大？', '请见 [sample-deploy-runbook#P9]', ctx.historyPrompt).ok, '改写引入新引用被拒绝')
  const orderedHistory = 'Q1: 中文分块重叠的建议和 P1 故障响应时限分别出自哪份文档的哪一页？\nA1: 分别出自 [sample-rag-handbook#P3] 与 [sample-deploy-runbook#P4]\n（文档顺序：sample-rag-handbook → sample-deploy-runbook）'
  check(validateRewrite('后者的止损时限是多少分钟？', '《sample-deploy-runbook.pdf》中 P1 故障的止损时限是多少分钟？', orderedHistory).ok,
    '「后者」正确绑定到后出现的文档')
  check(!validateRewrite('后者的止损时限是多少分钟？', '《sample-rag-handbook.pdf》中 P1 故障的止损时限是多少分钟？', orderedHistory).ok,
    '「后者」被误绑到先出现的文档时被校验拒绝')
  check(compactSession(s) === false, '体积已达阈值内时不再重复压缩')

  console.log('\n[2] 工具失败恢复策略单测')
  const rs1 = createRecoveryState()
  let n1 = 0
  const rec1 = await executeWithRecovery(fakeCall(), async (c) => (++n1 === 1 ? fakeFail(c, 'HTTP 503 服务暂不可用') : fakeOk(c)), {
    state: rs1, policy: { ...DEFAULT_RECOVERY_POLICY, retryBaseDelayMs: 10 },
  })
  check(n1 === 2 && rec1.ok && rec1.record.recovered === true && rec1.record.attempts === 2, '瞬时故障退避重试一次后恢复')
  check(rs1.traces.some((t) => t.action === 'retry_transient' && t.recovered), '恢复轨迹记录 retry_transient')

  const rs2 = createRecoveryState()
  const rec2 = await executeWithRecovery(fakeCall(), async (c) => fakeFail(c, 'HTTP 503 服务暂不可用'), {
    state: rs2, policy: { ...DEFAULT_RECOVERY_POLICY, retryBaseDelayMs: 10 },
  })
  check(!rec2.ok && rec2.record.retryable === false && rec2.record.recoveryAction === 'retry_transient', '持续瞬时故障有界重试后降级为不可恢复')

  const rs3 = createRecoveryState()
  const pol3 = { ...DEFAULT_RECOVERY_POLICY, consecutiveFailuresToOpen: 1, circuitOpenMs: 30_000 }
  await executeWithRecovery(fakeCall(), async (c) => fakeFail(c, 'HTTP 503'), { state: rs3, policy: pol3 })
  const blocked = await executeWithRecovery(fakeCall(), async (c) => fakeOk(c), { state: rs3, policy: pol3 })
  check(!blocked.ok && blocked.record.recoveryAction === 'circuit_open' && blocked.record.attempts === 0, '连续失败触发熔断，后续调用直接降级不打上游')

  const rs4 = createRecoveryState()
  const pol4 = { ...DEFAULT_RECOVERY_POLICY, maxParamCorrectionsPerTool: 2 }
  const p1 = await executeWithRecovery(fakeCall('compare_document_metrics'), async (c) => fakeFail(c, 'metric 无效', true), { state: rs4, policy: pol4 })
  const p2 = await executeWithRecovery(fakeCall('compare_document_metrics'), async (c) => fakeFail(c, 'metric 无效', true), { state: rs4, policy: pol4 })
  const p3 = await executeWithRecovery(fakeCall('compare_document_metrics'), async (c) => fakeFail(c, 'metric 无效', true), { state: rs4, policy: pol4 })
  check(p1.retryable && p1.record.recoveryAction === 'self_correct_param' && p2.retryable, '参数错误前两次回填模型自修正')
  check(!p3.retryable && p3.record.recoveryAction === 'degrade', '参数自修正达上限后停止重试并降级')
  check(classifyFailure(fakeFail(fakeCall(), '未授权：401')) === 'fatal', '鉴权类错误判为 fatal')

  console.log('\n[3] SSE 状态机与记忆事件')
  const sseSession = `sse-turn1-${Date.now().toString(36)}`
  const sse = await runSse({
    question: '《前端发布与故障处置手册》里 CDN 缓存 TTL 定为多少秒？',
    sessionId: sseSession, toolset: 'triple',
  }, 'verify-day3-sse')
  const types = sse.events.filter((e) => e !== '[DONE]').map((e) => e.type)
  const states = sse.events.filter((e) => e.type === 'state').map((e) => e.to)
  check(sse.status === 200 && types.includes('state'), '首轮 SSE 推送 state 事件')
  check(states[0] === 'LOAD_TOOLS' && states.includes('REWRITE_QUERY') && states.includes('DECIDE') && states.includes('FINALIZE'),
    '状态流包含 LOAD_TOOLS → REWRITE_QUERY → DECIDE → FINALIZE', states.join('→'))
  const done1 = sse.events.find((e) => e.type === 'done')?.result
  check(done1?.memory?.totalTurns === 1 && done1?.memory?.sessionId?.includes(sseSession), '首轮完成后回写会话记忆')
  check(done1?.answer?.includes('300'), '首轮回答正确')

  const sse2 = await runSse({
    question: '它里面 OPTIONS 预检超时设为多少秒？',
    sessionId: sseSession, toolset: 'triple',
  }, 'verify-day3-sse')
  const done2 = sse2.events.find((e) => e.type === 'done')?.result
  const rewriteEvents = sse2.events.filter((e) => e.type === 'memory' && e.phase === 'rewrite')
  check(done2?.memory?.totalTurns === 2 && done2?.memory?.usedHistory === true, '第二轮读取历史并触发指代消解')
  check(rewriteEvents.length === 1 && rewriteEvents[0].detail.startsWith('指代消解：'), 'SSE 推送改写后的自包含问题', rewriteEvents[0]?.detail)
  check(done2?.answer?.includes('600'), '跨轮指代题回答正确（600 秒）', done2?.answer?.slice(0, 120))
  check(done2?.memory?.rewriteTokens > 0, '改写 token 计入 run.usage')

  console.log('\n[4] 故障注入端到端恢复（仅本机开启）')
  const inj = await post('/api/agent/run', {
    question: '中文分块的大小和重叠一般取多少比较合适？',
    toolset: 'triple', maxSteps: 4,
    faultInject: { mode: 'transient_once', toolName: 'search_knowledge_base' },
  })
  check(inj.data.stopReason === 'final_answer' && inj.data.answer.includes('200'), '检索工具瞬态故障一次后自动恢复并正常作答')
  const injRec = inj.data.recoveries ?? []
  check(injRec.some((r) => r.action === 'retry_transient' && r.recovered === true && r.attempts === 2), '恢复轨迹记录 2 次尝试并成功恢复')
  const searchRec = inj.data.steps.flatMap((s) => s.toolResults).find((t) => t.name === 'search_knowledge_base' && t.recovered)
  check(searchRec?.attempts === 2, '工具执行记录标注 attempts=2')

  console.log('\n[5] 多轮对照评测（无记忆基线 vs 会话记忆）')
  const stateless = await post('/api/agent/multi-turn-eval', { route: 'stateless', ids: ['M01', 'M02', 'M03', 'M04'] })
  const memory = await post('/api/agent/multi-turn-eval', { route: 'memory', ids: ['M01', 'M02', 'M03', 'M04'] })
  check(stateless.status === 200 && memory.status === 200, '两条路线评测接口均正常返回')
  console.log(`    stateless accuracy=${stateless.data.turnAccuracy.toFixed(4)} tokens=${stateless.data.totalTokens} rewrite=${stateless.data.rewriteRate.toFixed(4)}`)
  console.log(`    memory    accuracy=${memory.data.turnAccuracy.toFixed(4)} tokens=${memory.data.totalTokens} rewrite=${memory.data.rewriteRate.toFixed(4)} requiredHit=${memory.data.requiredRewriteHitRate.toFixed(4)}`)
  check(memory.data.rewriteRate > 0 && memory.data.requiredRewriteHitRate > 0, '会话记忆路线实际产生指代消解')
  check(memory.data.turnAccuracy >= stateless.data.turnAccuracy, '会话记忆路线轮次正确率不低于无记忆基线')
  check(memory.data.rewriteTokens > 0, '改写调用产生可量化的独立 token 成本', `rewriteTokens=${memory.data.rewriteTokens}`)
  check(memory.data.totalTokens <= stateless.data.totalTokens + memory.data.rewriteTokens, '改写减少无效检索，总 token 未因改写显著膨胀')

  const tmpDir = path.join(process.cwd(), '.tmp')
  fs.mkdirSync(tmpDir, { recursive: true })
  fs.writeFileSync(path.join(tmpDir, 'eval-day3-stateless.json'), JSON.stringify(stateless.data, null, 2))
  fs.writeFileSync(path.join(tmpDir, 'eval-day3-memory.json'), JSON.stringify(memory.data, null, 2))

  console.log(`\n结果：${passed} 通过 / ${failed} 失败\n`)
  if (failed > 0) process.exitCode = 1
}

main().catch((err) => {
  console.error('验收脚本异常：', err)
  process.exitCode = 1
})

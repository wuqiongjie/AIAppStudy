/**
 * W4 Day4 端到端验收（API 级）：
 * 1. 三文档库与默认窗口 5 基线、修复后的 denseScore 量纲一致性；
 * 2. logit 阈值标定、零 token 拒答、跨文档拼接陷阱边界与 Prompt Grounding 对照；
 * 3. 显式 history 17 字锚点不截断、拒答轮不污染锚点、范围守卫与 resetHistory；
 * 4. W5 Agent 检索工具接口（manifest、普通调用、OpenAI tool_call 包装、拒答、非法入参不 500）；
 * 5. 多轮评测接口契约与规则改写修复后的语义指标。
 * 运行前提：npm run dev（http://127.0.0.1:3200）且库内已有三份样本 PDF。
 */
import fs from 'node:fs'
import http from 'node:http'

const BASE_URL = process.env.BASE_URL ?? 'http://127.0.0.1:3200'
const LOGIT_GATE = Number(process.env.LOGIT_GATE ?? 0.5)
const SESSIONS_PATH = 'data/sessions.json'
const sessionsBackup = fs.existsSync(SESSIONS_PATH) ? fs.readFileSync(SESSIONS_PATH) : null

let passed = 0
let failed = 0
function assert(cond, label, detail = '') {
  if (cond) { passed++; console.log(`  ✓ ${label}`) }
  else { failed++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`) }
}

function request(method, path, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(`${BASE_URL}${path}`)
    const data = body === undefined ? null : JSON.stringify(body)
    const req = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search, method,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {},
      timeout: 0,
    }, (res) => {
      let buf = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { buf += c })
      res.on('end', () => {
        try { resolve({ status: res.statusCode, data: JSON.parse(buf) }) }
        catch { resolve({ status: res.statusCode, data: buf }) }
      })
    })
    req.on('error', reject)
    if (data) req.write(data)
    req.end()
  })
}
const post = (path, body = {}) => request('POST', path, body)

async function main() {
  try {
    console.log('[1] 三文档库规模与默认窗口 5 基线、量纲一致性')
    const libRes = await request('GET', '/api/index')
    const docs = libRes.data.library.documents
    assert(libRes.status === 200 && docs.length === 3, '文档库包含 3 份文档')
    const docIds = docs.map((d) => d.docId)
    for (const expected of ['sample-rag-handbook', 'sample-deploy-runbook', 'sample-db-cache-ops']) {
      assert(docIds.includes(expected), `存在 docId=${expected}`)
    }
    const totalChunks = docs.reduce((n, d) => n + d.items.length, 0)
    assert(totalChunks > 20, `候选池总块数 ${totalChunks} > 20，窗口 20 不再被候选池截断`)

    const ev = await post('/api/eval', {
      topK: 3, mode: 'rerank', threshold: 0.55, logitThreshold: LOGIT_GATE,
      compare: false, windowProbe: false, checkRefusal: false,
    })
    assert(ev.status === 200 && ev.data.report.summary.total === 63, '63 条单轮评测执行成功', JSON.stringify(ev.data).slice(0, 200))
    assert(ev.data.rerankWindow === 5 && ev.data.rerank?.scoredCount === 315, '默认窗口 5：63 题 × 5 = 315 对精排', `实际 ${ev.data.rerank?.scoredCount}`)
    const s = ev.data.report.summary
    assert(s.hitAtK === 1 && s.recallAtK === 1 && s.mrrAtK === 1, 'rerank Hit@3 / Recall@3 / MRR@3 均为 1.0000', JSON.stringify(s))
    assert(s.logitRejected === 9, `logit 阈值 ${LOGIT_GATE} 拒答普通负样本 9/12（其余 3 条为跨文档拼接陷阱）`, `实际 ${s.logitRejected}`)
    const positiveFalseReject = ev.data.report.rows.filter((r) => !r.negative && r.logitRejected).length
    assert(positiveFalseReject === 0, `logit 阈值 ${LOGIT_GATE} 正样本误拒为 0/51`, `实际 ${positiveFalseReject}`)
    const scoresInCosineRange = ev.data.report.rows.every((r) => r.rejectionScore >= -1 && r.rejectionScore <= 1)
    assert(scoresInCosineRange, 'rerank 模式 rejectionScore 全部为真实余弦分（[-1,1]），无 BM25-only 块回退到 logit 污染')
    assert(s.negativeRejected === 5, `rerank 模式余弦 0.55 拒答为真实计算的 5/12（全部为余弦值，无 logit 混入）`, `实际 ${s.negativeRejected}`)

    const searchRes = await post('/api/search', { query: '灰度比例与观察时长', mode: 'rerank', topK: 3 })
    assert(searchRes.data.hits.every((h) => h.denseScore !== undefined && Math.abs(h.denseScore) <= 1),
      '/api/search rerank 每个候选都携带真实 denseScore')

    console.log('[2] logit 阈值标定、零 token 门禁与工具/拒答边界')
    const cal = ev.data.logitCalibration
    assert(!!cal && Array.isArray(cal.sweep) && cal.sweep.length >= 5, '返回 logit 阈值扫描标定表')
    assert(cal && cal.zeroFalseRejectRejectedNegatives === 9 && cal.minPositive > LOGIT_GATE,
      `零误拒边界阈值 ${cal?.zeroFalseRejectThreshold} 可拒 9/12 且高于当前门限 ${LOGIT_GATE}`)

    const askReject = await post('/api/ask', {
      question: '怎样用 WebLLM 在浏览器里跑本地大模型并量化到 25MB？',
      mode: 'rerank', rerankThreshold: LOGIT_GATE, topK: 3,
    })
    assert(askReject.data.rejectedByLogit === true && askReject.data.usage.totalTokens === 0 && askReject.data.citations.length === 0,
      '/api/ask 命中 logit 门禁零 token 拒答且不产生引用')

    console.log('[3] 显式 history 长锚点不截断、拒答轮锚点隔离、范围守卫')
    const longAnchor = await post('/api/ask', {
      question: '为什么要对它做 L2 归一化？', mode: 'hybrid', rewriteMode: 'rule',
      history: [{
        question: 'bge-small-zh-v1.5 输出多少维，为什么要做 L2 归一化？',
        answer: '输出 512 维向量。', topicAnchor: 'bge-small-zh-v1.5',
      }],
    })
    assert(longAnchor.data.retrievalQuery.includes('bge-small-zh-v1.5') && !longAnchor.data.retrievalQuery.includes('它'),
      '显式 history 传入 17 字 topicAnchor（bge-small-zh-v1.5）不再被截断为 16 字', longAnchor.data.retrievalQuery)
    const hitSet = new Set(longAnchor.data.hits.map((h) => h.chunkId))
    assert(longAnchor.data.citations.every((c) => hitSet.has(c.chunkId)), '回答引用 chunkId 全部属于本轮 hits（防编号漂移）')

    const sid = 'w4d4-anchor-guard'
    await request('DELETE', `/api/session?sessionId=${sid}`)
    await post('/api/ask', { question: '灰度放量按哪三个比例递进，每一档至少观察多久？', mode: 'hybrid', sessionId: sid, rewriteMode: 'rule' })
    const rejTurn = await post('/api/ask', {
      question: '怎样用 WebLLM 在浏览器里跑本地大模型并量化到 25MB？',
      mode: 'rerank', rerankThreshold: LOGIT_GATE, sessionId: sid, rewriteMode: 'rule',
    })
    assert(rejTurn.data.rejectedByLogit === true, '会话内穿插的文档外陷阱题被 logit 拦截并写入历史')
    const afterRej = await post('/api/ask', {
      question: '那它每一档至少观察多久？', mode: 'hybrid', sessionId: sid, rewriteMode: 'rule',
    })
    assert(afterRej.data.retrievalQuery.includes('灰度') && !afterRej.data.retrievalQuery.includes('WebLLM') && !afterRej.data.retrievalQuery.includes('怎样'),
      '拒答轮次不再覆盖有效主题锚点（跳过拒答轮回溯「灰度放量」）', afterRej.data.retrievalQuery)
    const afterPronoun = await post('/api/ask', {
      question: '那 Redis 缓存雪崩时的 TTL 抖动比例是多少？', mode: 'hybrid', sessionId: sid, rewriteMode: 'rule',
    })
    assert(afterPronoun.data.rewrite.source === 'none' && !afterPronoun.data.retrievalQuery.includes('灰度'),
      '句首「那 + 明确新主题」不再触发前缀污染')

    const scopeSwitch = await post('/api/ask', {
      question: '那它至少观察多久？', mode: 'hybrid', sessionId: sid, rewriteMode: 'rule',
      docIds: ['sample-rag-handbook'],
    })
    assert(scopeSwitch.data.historyReset === true && scopeSwitch.data.historyCount === 0, '跨库切换 docIds 触发历史重置守卫')
    await request('DELETE', `/api/session?sessionId=${sid}`)

    console.log('[4] W5 检索工具接口（search_knowledge_base）')
    const manifest = await request('GET', '/api/tools/search')
    assert(manifest.status === 200 && manifest.data.tools?.[0]?.function?.name === 'search_knowledge_base',
      'GET /api/tools/search 返回 OpenAI 格式工具清单')
    assert(manifest.data.tools[0].function.parameters.required.includes('query'), '工具 schema required 包含 query')

    const toolOk = await post('/api/tools/search', {
      query: 'MySQL 慢查询 long_query_time 建议设多少秒？', topK: 3, mode: 'rerank', rerankThreshold: LOGIT_GATE,
    })
    assert(toolOk.status === 200 && toolOk.data.ok === true && toolOk.data.rejected === false && toolOk.data.evidence.length === 3,
      '工具正常检索返回 3 条结构化证据')
    const ev0 = toolOk.data.evidence[0]
    assert(!!ev0.ref && !!ev0.chunkId && ev0.page >= 1 && typeof ev0.text === 'string' && !('vector' in ev0),
      '证据项含 ref/docId/page/chunkId/text 且不泄露 512 维向量')
    assert(toolOk.data.evidence.some((e) => e.docId === 'sample-db-cache-ops'), '证据命中运维手册文档')

    const toolWrap = await post('/api/tools/search', {
      tool_call: { id: 'call_w4d4', function: { name: 'search_knowledge_base', arguments: JSON.stringify({ query: '灰度放量按哪三个比例递进？', topK: 2 }) } },
    })
    assert(toolWrap.status === 200 && toolWrap.data.toolMessage?.role === 'tool' && toolWrap.data.toolMessage?.tool_call_id === 'call_w4d4',
      '支持 OpenAI tool_call 包装入参并生成 role=tool 回填消息', `${toolWrap.status} ${JSON.stringify(toolWrap.data).slice(0, 200)}`)
    let toolMsgOk = false
    try { toolMsgOk = JSON.parse(toolWrap.data.toolMessage?.content ?? '{}').ok === true } catch { toolMsgOk = false }
    assert(toolMsgOk, 'toolMessage.content 为合法 JSON 字符串')

    const toolRej = await post('/api/tools/search', {
      query: '怎样用 WebLLM 在浏览器里跑本地大模型并量化到 25MB？', mode: 'rerank', rerankThreshold: LOGIT_GATE,
    })
    assert(toolRej.status === 200 && toolRej.data.rejected === true && toolRej.data.evidence.length === 0 && !!toolRej.data.rejectionReason,
      '工具层 logit 门禁触发时返回 rejected=true 且不向下游喂无关证据')

    for (const bad of [
      [{} , '缺少 query'],
      [{ query: '' }, '空 query'],
      [{ query: '测试', topK: 99 }, 'topK 超上限'],
      [{ query: '测试', topK: 'abc' }, 'topK 非数字字符串'],
      [{ query: '测试', mode: 'magic' }, '非法 mode'],
      [{ query: '测试', docIds: 'not-allowed-type' }, '非法 docIds 类型（数字）'],
    ]) {
      const r = await post('/api/tools/search', bad[0])
      assert(r.status === 400 && r.data.ok === false, `非法工具入参（${bad[1]}）返回 400 结构化错误`, `实际 ${r.status} ${JSON.stringify(r.data).slice(0, 100)}`)
    }
    const missingDoc = await post('/api/tools/search', { query: '测试问题', docIds: ['doc-does-not-exist'] })
    assert(missingDoc.status < 500 && missingDoc.data.ok === false && !!missingDoc.data.error,
      '指定不存在的 docId 时以结构化错误返回，不向 Agent 抛 500', `${missingDoc.status} ${JSON.stringify(missingDoc.data)}`)

    console.log('[5] 多轮评测接口契约与修复后规则路线指标')
    const mtMeta = await request('GET', '/api/eval/multiturn')
    assert(mtMeta.status === 200 && mtMeta.data.scenarioCount === 12 && mtMeta.data.turnCount === 36, 'GET /api/eval/multiturn 返回 12 场景 / 36 轮')
    assert((await post('/api/eval/multiturn', { rewriteModes: [] })).status === 400, '空 rewriteModes 返回 400')
    assert((await post('/api/eval/multiturn', { rewriteModes: ['bad'] })).status === 400, '非法 rewriteModes 返回 400')
    assert((await post('/api/eval/multiturn', { rerankThreshold: 99 })).status === 400, 'rerankThreshold 越界返回 400')

    const mt = await post('/api/eval/multiturn', { rewriteModes: ['rule'], topK: 3, mode: 'rerank', rerankThreshold: LOGIT_GATE })
    assert(mt.status === 200 && mt.data.modes.length === 1 && mt.data.modes[0].rows.length === 36, 'POST 多轮评测（rule）跑满 36 轮并返回逐轮明细')
    const rm = mt.data.modes[0]
    assert(rm.followupSemanticAccuracy >= 0.85, `修复后规则追问语义准确率 ≥ 85%（实测 ${(rm.followupSemanticAccuracy * 100).toFixed(2)}%，Day3 基线 66.67%）`)
    assert(rm.negativeRefusalConsistency === 1, '多轮负样本拒答一致率 100%')
    const byPos = (sid2, ti) => rm.rows.find((r) => r.scenarioId === sid2 && r.turnIndex === ti)
    assert(byPos('MT07', 3)?.semanticOk === true, 'MT07 拒答轮穿插后的指代追问语义通过')
    assert(byPos('MT05', 2)?.semanticOk === true, 'MT05「那 + 新主题」不误改语义通过')
    assert(byPos('MT06', 2)?.semanticOk === true, 'MT06 极短省略「核心库呢？」补全慢查询主题')
    assert(byPos('MT03', 2)?.semanticOk === false, 'MT03「后者」规则单锚点误绑如实判定失败（模型路线负责的结构性边界）')
  } finally {
    if (sessionsBackup) fs.writeFileSync(SESSIONS_PATH, sessionsBackup)
    else if (fs.existsSync(SESSIONS_PATH)) fs.unlinkSync(SESSIONS_PATH)
    console.log(`\n结果：${passed} 项通过 / ${failed} 项失败（sessions.json 已还原）`)
    process.exit(failed ? 1 : 0)
  }
}

main().catch((err) => { console.error(err); process.exit(1) })

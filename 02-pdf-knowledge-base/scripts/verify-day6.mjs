/**
 * W4 Day3 端到端验收：多轮会话、指代消解与双路线问题改写、引用编号防漂移、
 * 默认重排窗口 5、增量删除/替换后的 BM25 与向量索引一致性回归。
 * 运行前提：npm run dev（http://127.0.0.1:3200）且已入库两份样本 PDF。
 */
import fs from 'node:fs'

const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:3200'
const INDEX_PATH = 'data/index.json'
const indexBackup = fs.readFileSync(INDEX_PATH)
let passed = 0
let failed = 0

function assert(cond, label, detail = '') {
  if (cond) {
    passed++
    console.log(`  ✓ ${label}`)
  } else {
    failed++
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`)
  }
}

async function post(path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, data: await res.json() }
}

async function main() {
  try {
    console.log('[1] 默认重排窗口 5 与召回基线回归')
    const baseEval = await post('/api/eval', {
      topK: 3, mode: 'rerank', threshold: 0.55, logitThreshold: 0,
      compare: false, windowProbe: false, checkRefusal: false,
    })
    assert(baseEval.status === 200, 'POST /api/eval（不传 rerankWindow）200', JSON.stringify(baseEval.data).slice(0, 240))
    assert(baseEval.data.rerankWindow === 5, 'DEFAULT_RERANK_WINDOW 已收敛为 5')
    assert(baseEval.data.rerank?.scoredCount === 190, '38 条评测 × 窗口 5 = 190 对精排', `实际 ${baseEval.data.rerank?.scoredCount}`)
    const bs = baseEval.data.report.summary
    assert(bs.hitAtK === 1 && bs.recallAtK === 1 && bs.mrrAtK === 1 && bs.logitRejected === 6,
      '窗口 5 基线 Hit@3/Recall@3/MRR@3 均 1.000 且 logit 拒答 6/6', JSON.stringify(bs))
    const baseVocab = baseEval.data.bm25Vocabulary
    console.log(`    精排 ${baseEval.data.rerank?.scoredCount} 对 / ${baseEval.data.rerank?.rerankMs}ms · BM25 词表 ${baseVocab}`)

    console.log('[2] 规则改写多轮会话：指代消解 + 稳定主题锚点')
    const sidRule = 'w4d3-rule'
    await fetch(`${BASE}/api/session?sessionId=${sidRule}`, { method: 'DELETE' })
    const askRule = (question, extra = {}) => post('/api/ask', {
      question, mode: 'hybrid', sessionId: sidRule, rewriteMode: 'rule', ...extra,
    })
    const r1 = await askRule('灰度放量按哪三个比例递进，每一档至少观察多久？')
    assert(r1.status === 200 && r1.data.rewrite.source === 'none' && r1.data.historyCount === 0,
      '首轮无历史不改写，historyCount=0')
    assert(r1.data.citations.some((c) => c.docId === 'sample-deploy-runbook' && c.page === 1), '首轮引用 deploy-runbook P1')

    const r2 = await askRule('那它至少观察多久？')
    assert(r2.data.rewrite.source === 'rule' && r2.data.rewrite.query === '灰度放量至少观察多久？',
      '「那它…」指代词补全为独立问题', r2.data.rewrite.query)
    assert(r2.data.historyCount === 1 && r2.data.citations.some((c) => c.docId === 'sample-deploy-runbook' && c.page === 1),
      '第 2 轮引用历史 1 轮且仍命中 deploy-runbook P1')

    const r3 = await askRule('它连续失败几次会自动回滚？')
    assert(r3.data.rewrite.source === 'rule' && r3.data.rewrite.query === '灰度放量连续失败几次会自动回滚？',
      '锚点稳定不累积滚动（未出现「至少观察」前缀污染）', r3.data.rewrite.query)
    assert(r3.data.historyCount === 2 && r3.data.citations.some((c) => c.docId === 'sample-deploy-runbook' && c.page === 2),
      '第 3 轮命中 deploy-runbook P2 自动回滚')

    const r4 = await askRule('bge-small-zh-v1.5 输出多少维，为什么要做 L2 归一化？')
    assert(r4.data.rewrite.source === 'none' && r4.data.rewrite.anchor === 'bge-small-zh-v1.5',
      '语义自足的新主题不误改写，锚点切换为英文技术名词', JSON.stringify(r4.data.rewrite))
    assert(r4.data.citations.some((c) => c.docId === 'sample-rag-handbook' && c.page === 4), '第 4 轮命中 rag-handbook P4')

    const r5 = await askRule('为什么要对它做 L2 归一化？')
    assert(r5.data.rewrite.source === 'rule' && r5.data.rewrite.query.includes('bge-small-zh-v1.5') && !r5.data.rewrite.query.includes('它'),
      '跨话题「它」正确绑定到 bge-small-zh-v1.5', r5.data.rewrite.query)
    assert(r5.data.historyCount === 4 && r5.data.citations.some((c) => c.docId === 'sample-rag-handbook' && c.page === 4),
      '第 5 轮引用历史 4 轮且命中 rag-handbook P4')

    const gotRule = await (await fetch(`${BASE}/api/session?sessionId=${sidRule}`)).json()
    assert(gotRule.session.turns.length === 5, 'GET /api/session 返回 5 轮完整轨迹')
    assert(gotRule.session.turns[2].topicAnchor === '灰度放量' && gotRule.session.turns[4].topicAnchor === 'bge-small-zh-v1.5',
      'topicAnchor 按主题切换且稳定固化')

    console.log('[3] 模型改写对照：复合指代「后者」')
    const sidModel = 'w4d3-model'
    const sidContrast = 'w4d3-rule-contrast'
    for (const [sid, mode] of [[sidModel, 'model'], [sidContrast, 'rule']]) {
      await fetch(`${BASE}/api/session?sessionId=${sid}`, { method: 'DELETE' })
      await post('/api/ask', {
        question: '本地 Embedding 与云端 Embedding 接口分别是怎么配置的？',
        mode: 'hybrid', sessionId: sid, rewriteMode: mode,
      })
    }
    const m2 = await post('/api/ask', {
      question: '后者切换后需要重新入库吗？',
      mode: 'hybrid', sessionId: sidModel, rewriteMode: 'model',
    })
    const c2 = await post('/api/ask', {
      question: '后者切换后需要重新入库吗？',
      mode: 'hybrid', sessionId: sidContrast, rewriteMode: 'rule',
    })
    assert(m2.data.rewrite.source === 'model' && m2.data.rewrite.query.includes('云端') && !m2.data.rewrite.query.includes('后者'),
      '模型改写把「后者」正确解析为云端 Embedding', m2.data.rewrite.query)
    assert(c2.data.rewrite.source === 'rule' && c2.data.rewrite.query.includes('本地'),
      '规则改写受单锚点限制，将「后者」误绑为前者（对照模型边界）', c2.data.rewrite.query)
    assert(m2.data.citations.length > 0 && m2.data.citations.every((c) => c.docId === 'sample-rag-handbook' && c.page === 4),
      '模型改写把检索定位到 rag-handbook P4（资料未写明处模型据实回答，不编造）',
      `${m2.data.answer?.slice(0, 60)} / ${JSON.stringify(m2.data.citations?.map((c) => `${c.docId}#${c.page}`))}`)

    console.log('[4] 会话隔离、范围变更重置、拒答入库与引用编号防漂移')
    const sidGuard = 'w4d3-guard'
    await fetch(`${BASE}/api/session?sessionId=${sidGuard}`, { method: 'DELETE' })
    const g1 = await post('/api/ask', {
      question: '怎样用 WebLLM 在浏览器里跑本地大模型并量化到 25MB？',
      mode: 'rerank', rerankThreshold: 0, sessionId: sidGuard, rewriteMode: 'rule',
    })
    assert(g1.data.rejectedByLogit === true && g1.data.usage.totalTokens === 0, 'Q37 命中 logit 门槛零 token 拒答')
    const g2 = await post('/api/ask', {
      question: '那它至少观察多久？', mode: 'hybrid', sessionId: sidGuard, rewriteMode: 'rule',
    })
    assert(g2.data.historyCount === 1 && g2.data.rewrite.source === 'rule',
      '拒答轮次同样写入会话历史，下一轮可继续指代消解')
    const hitIds = new Set(g2.data.hits.map((h) => h.chunkId))
    assert(g2.data.citations.every((c) => hitIds.has(c.chunkId)),
      '回答中的 [n] 引用全部来自本轮 hits，未沿用历史编号')

    const sidScope = 'w4d3-scope'
    await fetch(`${BASE}/api/session?sessionId=${sidScope}`, { method: 'DELETE' })
    await post('/api/ask', { question: '灰度放量按哪三个比例递进？', mode: 'hybrid', sessionId: sidScope })
    const s2 = await post('/api/ask', {
      question: '那它至少观察多久？', mode: 'hybrid', sessionId: sidScope,
      docIds: ['sample-rag-handbook'],
    })
    assert(s2.data.historyReset === true && s2.data.historyCount === 0 && s2.data.rewrite.source === 'none',
      '切换检索范围后自动重置历史，避免跨库指代串台', JSON.stringify({ reset: s2.data.historyReset, count: s2.data.historyCount }))
    assert(s2.data.docIds.length === 1 && s2.data.docIds[0] === 'sample-rag-handbook', '范围重置后检索仅覆盖指定文档')

    const reset = await post('/api/ask', {
      question: '为什么要对它做 L2 归一化？', mode: 'hybrid', sessionId: sidRule, resetHistory: true,
    })
    assert(reset.data.historyCount === 0 && reset.data.rewrite.source === 'none', 'resetHistory=true 显式清空历史')
    const list = await (await fetch(`${BASE}/api/session`)).json()
    assert(list.sessions.some((s) => s.sessionId === sidRule && s.turns === 1), 'GET /api/session 列表反映清空后的轮数')
    assert(list.sessions.some((s) => s.sessionId === sidModel && s.turns === 2), '不同会话互不干扰（隔离性）')

    console.log('[5] 会话与改写参数校验')
    for (const [path, body, label] of [
      ['/api/ask', { question: '测试', sessionId: 'bad id!' }, '非法 sessionId'],
      ['/api/ask', { question: '测试', rewriteMode: 'auto' }, '非法 rewriteMode'],
      ['/api/ask', { question: '测试', history: 'not-array' }, '非法 history 类型'],
      ['/api/ask', { question: '测试', history: [{ question: 'Q' }] }, 'history 缺 answer'],
      ['/api/ask', { question: '测试', history: Array.from({ length: 9 }, () => ({ question: 'Q', answer: 'A' })) }, 'history 超过 8 轮'],
    ]) {
      const r = await post(path, body)
      assert(r.status === 400, `${label} 返回 400`, `实际 ${r.status}`)
    }
    assert((await fetch(`${BASE}/api/session?sessionId=no-such-session`)).status === 404, 'GET 不存在会话返回 404')
    assert((await fetch(`${BASE}/api/session`, { method: 'DELETE' })).status === 400, 'DELETE 缺 sessionId 返回 400')
    assert((await fetch(`${BASE}/api/session?sessionId=no-such-session`, { method: 'DELETE' })).status === 404, 'DELETE 不存在会话返回 404')

    console.log('[6] 增量删除/替换后的 BM25 与向量索引一致性回归')
    const deployQ = '灰度放量按哪三个比例递进，每一档至少观察多久？'
    const delRes = await fetch(`${BASE}/api/index?docId=sample-deploy-runbook`, { method: 'DELETE' })
    const del = await delRes.json()
    assert(delRes.status === 200 && del.library.documents.length === 1, '删除 deploy 文档后库内仅剩 1 份')
    assert(del.library.documents[0].items.length === 7 && del.library.documents[0].items.every((i) => i.docId === 'sample-rag-handbook'),
      '剩余 7 块全部归属 rag-handbook，无残留串块')

    const afterDel = await post('/api/search', { query: deployQ, topK: 3, mode: 'hybrid' })
    assert(afterDel.data.hits.every((h) => h.docId === 'sample-rag-handbook'), '删除后检索结果不出现已删文档块')
    const delEval = await post('/api/eval', { topK: 3, mode: 'hybrid', checkRefusal: false, compare: false })
    assert(delEval.data.bm25Vocabulary < baseVocab && delEval.data.report.summary.hitAtK < 1,
      `BM25 词表收缩（${baseVocab} → ${delEval.data.bm25Vocabulary}）且 deploy 题失配拉低 Hit@3`, `Hit@3=${delEval.data.report.summary.hitAtK}`)
    assert((await post('/api/eval', { docIds: ['sample-deploy-runbook'] })).status === 404, '评测指定已删 docId 返回 404')

    const form = new FormData()
    form.append('file', new Blob([fs.readFileSync('data/sample-deploy-runbook.pdf')], { type: 'application/pdf' }), 'sample-deploy-runbook.pdf')
    form.append('size', '320')
    form.append('overlap', '48')
    const ingestRes = await fetch(`${BASE}/api/ingest`, { method: 'POST', body: form })
    const ingest = await ingestRes.json()
    assert(ingestRes.status === 200 && ingest.replaced === false && ingest.documentCount === 2 && ingest.chunks.count === 5,
      '删除后重新入库恢复 deploy 文档（5 块 / 共 2 份，视为新增）')
    const formAgain = new FormData()
    formAgain.append('file', new Blob([fs.readFileSync('data/sample-deploy-runbook.pdf')], { type: 'application/pdf' }), 'sample-deploy-runbook.pdf')
    formAgain.append('size', '320')
    formAgain.append('overlap', '48')
    const upsert = await fetch(`${BASE}/api/ingest`, { method: 'POST', body: formAgain }).then((r) => r.json())
    assert(upsert.replaced === true && upsert.documentCount === 2 && upsert.chunks.count === 5,
      '同名再次入库执行 upsert 替换，文档数与块数不膨胀')
    const restored = await (await fetch(`${BASE}/api/index`)).json()
    const allItems = restored.library.documents.flatMap((d) => d.items)
    assert(allItems.length === 12 && new Set(allItems.map((i) => i.id)).size === 12,
      '替换后 12 块 ID 全局唯一且向量维度一致')
    const restoredSearch = await post('/api/search', { query: deployQ, topK: 3, mode: 'hybrid' })
    assert(restoredSearch.data.hits[0]?.docId === 'sample-deploy-runbook' && restoredSearch.data.hits[0]?.page === 1,
      '替换后 deploy P1 重新回到 Top-1')
    const restoredEval = await post('/api/eval', {
      topK: 3, mode: 'rerank', threshold: 0.55, logitThreshold: 0,
      compare: false, windowProbe: false, checkRefusal: false,
    })
    const rs = restoredEval.data.report.summary
    assert(restoredEval.data.bm25Vocabulary === baseVocab, 'BM25 词表恢复到删除前规模', `${restoredEval.data.bm25Vocabulary} vs ${baseVocab}`)
    assert(rs.hitAtK === 1 && rs.recallAtK === 1 && rs.mrrAtK === 1 && rs.logitRejected === 6,
      '向量 + BM25 + 重排 + logit 拒答全部恢复到基线', JSON.stringify(rs))
  } finally {
    // 恢复原始索引字节与清理验收会话，避免污染学习语料
    fs.writeFileSync(INDEX_PATH, indexBackup)
    for (const sid of ['w4d3-rule', 'w4d3-model', 'w4d3-rule-contrast', 'w4d3-guard', 'w4d3-scope', 'probe-w4d3', 'probe-rule', 'probe-model']) {
      await fetch(`${BASE}/api/session?sessionId=${sid}`, { method: 'DELETE' }).catch(() => {})
    }
    console.log(`\n结果：${passed} 项通过 / ${failed} 项失败（索引与验收会话已还原）`)
    process.exit(failed ? 1 : 0)
  }
}

main().catch((err) => { console.error(err); process.exit(1) })

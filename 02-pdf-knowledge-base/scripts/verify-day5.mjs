/**
 * W4 Day2 端到端验收：多文档索引、docId 隔离、跨文档评测、logit 拒答标定与窗口探针。
 * 运行前提：npm run dev（http://127.0.0.1:3200）且已入库 sample-rag-handbook.pdf 与 sample-deploy-runbook.pdf。
 */
import fs from 'node:fs'

const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:3200'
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
  console.log('[1] 多文档库与旧索引迁移')
  const idx = await (await fetch(`${BASE}/api/index`)).json()
  const docs = idx.library?.documents ?? []
  assert(idx.library?.version === 2 && docs.length === 2, '索引库为 v2 且含两份文档', JSON.stringify(docs.map((d) => d.docId)))
  assert(docs.some((d) => d.docId === 'sample-rag-handbook') && docs.some((d) => d.docId === 'sample-deploy-runbook'),
    '旧单文档已迁移为 sample-rag-handbook，新增 sample-deploy-runbook')
  const allItems = docs.flatMap((d) => d.items)
  const ids = new Set(allItems.map((i) => i.id))
  assert(ids.size === allItems.length && allItems.every((i) => i.id.startsWith(`${i.docId}:`)),
    `块 ID 全局唯一且带 docId 前缀（共 ${allItems.length} 块）`)
  assert(allItems.every((i) => i.docId === docs.find((d) => d.docId === i.docId)?.docId),
    '每个块的 docId 与所属文档一致')
  assert(docs.every((d) => d.embedding.dimension === docs[0].embedding.dimension), '两文档向量维度一致')

  // 同名重复入库应替换而非追加
  const form = new FormData()
  form.append('file', new Blob([fs.readFileSync('data/sample-deploy-runbook.pdf')], { type: 'application/pdf' }), 'sample-deploy-runbook.pdf')
  form.append('size', '320')
  form.append('overlap', '48')
  const ingestRes = await fetch(`${BASE}/api/ingest`, { method: 'POST', body: form })
  const ingest = await ingestRes.json()
  assert(ingestRes.status === 200 && ingest.replaced === true && ingest.documentCount === 2,
    '同名 PDF 重复入库执行替换，文档数不增加')

  console.log('[2] 跨文档四模式评测 + logit 标定 + 窗口探针 + 模型拒答抽检')
  const evalRes = await post('/api/eval', {
    topK: 3, mode: 'rerank', threshold: 0.55, logitThreshold: 0,
    compare: true, windowProbe: true, checkRefusal: true, rrfK: 60, rerankWindow: 10,
  })
  assert(evalRes.status === 200, 'POST /api/eval 200', JSON.stringify(evalRes.data).slice(0, 300))
  const { report, comparison, windowProbe, rerank } = evalRes.data
  const byMode = Object.fromEntries((comparison ?? []).map((r) => [r.mode, r]))
  assert(Array.isArray(comparison) && comparison.length === 4, '四模式对照齐全')
  assert(report.summary.total === 38 && report.summary.positive === 32 && report.summary.negative === 6, '评测集 32 正 + 6 负')
  for (const row of comparison ?? []) {
    const s = row.summary
    console.log(`    ${row.mode.padEnd(6)} Hit@3=${s.hitAtK.toFixed(4)} Recall@3=${s.recallAtK.toFixed(4)} ` +
      `Precision@3=${s.precisionAtK.toFixed(4)} MRR@3=${s.mrrAtK.toFixed(4)} Top1=${row.top1HitRate.toFixed(4)} ` +
      `余弦拒答=${s.negativeRejected}/${s.negative} logit拒答=${s.logitRejected ?? '-'}/${s.negative}` +
      (row.rerankMs ? ` 精排=${row.rerankMs}ms` : ''))
  }
  for (const m of ['dense', 'bm25', 'hybrid', 'rerank']) {
    assert(byMode[m]?.summary.hitAtK === 1 && byMode[m]?.summary.recallAtK === 1, `${m} Hit@3 / Recall@3 均 = 1.000`)
  }
  assert(byMode.rerank?.summary.mrrAtK === 1 && byMode.rerank?.top1HitRate === 1,
    'rerank MRR@3 与 Top-1 命中率均 = 1.000（32 条正样本首相关全第 1）')
  assert(byMode.rerank?.summary.logitRejected === 6, 'rerank logit 阈值 0 拒答 6/6 负样本')
  assert(byMode.rerank?.summary.negativeRejected === 5, '余弦阈值 0.55 仅拒答 5/6（Q37 误放行）')
  assert(byMode.bm25?.summary.negativeRejected === 3, 'BM25 阈值 2.0 仅拒答 3/6（词汇重叠陷阱加剧）')
  assert(report.refusalByPrompt?.passed === 6, '模型拒答抽检 6/6')
  const sep = byMode.rerank?.logitSeparation
  console.log(`    logit 可分性：minPositive=${sep?.minPositive?.toFixed(4)} maxNegative=${sep?.maxNegative?.toFixed(4)} 建议阈值=${sep?.suggestedThreshold?.toFixed(4)}`)
  assert(sep && sep.minPositive > 0 && sep.maxNegative < 0, '跨文档下 logit 阈值 0 仍完全可分正负样本')
  assert(sep && sep.suggestedThreshold > 0 && sep.suggestedThreshold < sep.minPositive, '中点建议阈值落在正负边界之间')
  assert(rerank && rerank.model === 'Xenova/bge-reranker-base' && rerank.scoredCount === 380, '全量评测精排 38×10=380 对')
  assert(Array.isArray(windowProbe) && windowProbe.length === 3, '返回窗口 5 / 10 / 20 三档探针')
  for (const p of windowProbe ?? []) {
    console.log(`    window=${String(p.window).padEnd(2)} 对数=${p.scoredCount} 精排=${p.rerankMs}ms Top1=${p.top1HitRate.toFixed(4)} 拒答=${p.negativeRejected}/3`)
  }
  assert(windowProbe?.[0].scoredCount < windowProbe?.[1].scoredCount && windowProbe?.[1].scoredCount < windowProbe?.[2].scoredCount,
    '候选窗口增大时精排对数单调递增')
  assert(windowProbe?.[0].rerankMs < windowProbe?.[2].rerankMs, '窗口 20 精排耗时高于窗口 5')
  assert(windowProbe?.every((p) => p.top1HitRate === 1 && p.negativeRejected === 3), '三档窗口的代表题 Top-1 与拒答均不回归')

  console.log('[2b] 窗口 5 全量评测（验证性价比拐点不损质量）')
  const w5 = await post('/api/eval', {
    topK: 3, mode: 'rerank', threshold: 0.55, logitThreshold: 0,
    compare: false, windowProbe: false, checkRefusal: false, rerankWindow: 5,
  })
  assert(w5.status === 200 && w5.data.report.summary.mrrAtK === 1 && w5.data.report.summary.logitRejected === 6,
    'rerankWindow=5 全量 MRR@3=1.000 且 logit 拒答 6/6', JSON.stringify(w5.data.report?.summary))
  console.log(`    窗口 5 全量精排 ${w5.data.rerank?.scoredCount} 对 / ${w5.data.rerank?.rerankMs}ms（窗口 10 为 380 对 / ${rerank?.rerankMs}ms）`)

  console.log('[3] docId 范围隔离')
  const deployQ = '灰度放量按哪三个比例递进，每一档至少观察多久？'
  const all = await post('/api/search', { query: deployQ, topK: 3, mode: 'rerank', rerankWindow: 10 })
  const onlyRag = await post('/api/search', { query: deployQ, topK: 3, mode: 'rerank', rerankWindow: 10, docIds: ['sample-rag-handbook'] })
  const onlyDeploy = await post('/api/search', { query: deployQ, topK: 3, mode: 'rerank', rerankWindow: 10, docIds: ['sample-deploy-runbook'] })
  assert(all.status === 200 && all.data.docIds.length === 2, '未指定 docIds 时检索全库 2 份文档')
  assert(all.data.hits[0]?.docId === 'sample-deploy-runbook' && all.data.hits[0]?.page === 1, '全库检索命中 deploy-runbook 第 1 页')
  assert(onlyRag.status === 200 && onlyRag.data.hits.every((h) => h.docId === 'sample-rag-handbook'), '限定 rag-handbook 时不含任何 deploy-runbook 块')
  assert(onlyDeploy.status === 200 && onlyDeploy.data.hits.every((h) => h.docId === 'sample-deploy-runbook'), '限定 deploy-runbook 时不含任何 rag-handbook 块')
  assert(onlyDeploy.data.hits[0]?.page === 1, '限定 deploy-runbook 后首命中第 1 页')
  const cross = await post('/api/search', { query: '两份手册都提到配置，其中把 CDN 缓存 TTL 定为 300 秒的是哪份文档的哪一页？', topK: 3, mode: 'rerank' })
  assert(cross.status === 200 && cross.data.hits[0]?.docId === 'sample-deploy-runbook' && cross.data.hits[0]?.page === 3,
    '跨文档归属题 Q32 Top-1 命中 deploy-runbook P3')
  const missing = await post('/api/search', { query: deployQ, docIds: ['not-exist'] })
  assert(missing.status === 404, '不存在的 docId 返回 404', `实际 ${missing.status}`)

  console.log('[4] logit 拒答门槛与跨文档问答（真实 DeepSeek）')
  const trapQ = '怎样用 WebLLM 在浏览器里跑本地大模型并量化到 25MB？'
  const guard = await post('/api/ask', { question: trapQ, topK: 3, mode: 'rerank', rerankThreshold: 0 })
  assert(guard.status === 200 && guard.data.rejectedByLogit === true && guard.data.model === 'logit-guard',
    'Q37 命中 logit 门槛被直接拦截，未调用大模型')
  assert(guard.data.usage.totalTokens === 0 && guard.data.timings.generateMs === 0 && guard.data.answer.includes('资料中未提及'),
    'logit 拦截返回零 token 与「资料中未提及」')
  const askDeploy = await post('/api/ask', { question: deployQ, topK: 3, mode: 'rerank', rerankThreshold: 0 })
  assert(askDeploy.status === 200 && askDeploy.data.rejectedByLogit === false && askDeploy.data.citations.some((c) => c.docId === 'sample-deploy-runbook' && c.page === 1),
    '发布手册问题通过 logit 门槛且引用 deploy-runbook P1')
  console.log(`    问答召回 ${askDeploy.data.timings.retrieveMs}ms（精排 ${askDeploy.data.timings.rerankMs}ms）· 生成 ${askDeploy.data.timings.generateMs}ms · tokens ${askDeploy.data.usage.totalTokens}`)
  const askBoth = await post('/api/ask', { question: 'CDN 缓存 TTL 是多少秒？中文分块重叠建议占块长的百分之多少？', topK: 4, mode: 'rerank' })
  assert(askBoth.status === 200 && askBoth.data.citations.some((c) => c.docId === 'sample-deploy-runbook') && askBoth.data.citations.some((c) => c.docId === 'sample-rag-handbook'),
    '跨库混合提问同时引用两份文档')
  console.log(`    跨库答案：${askBoth.data.answer.slice(0, 120).replace(/\n/g, ' ')}…`)

  console.log('[5] 参数校验')
  for (const [path, body, label] of [
    ['/api/search', { query: deployQ, mode: 'unknown' }, '非法 mode'],
    ['/api/search', { query: deployQ, mode: 'rerank', rerankWindow: 0 }, 'rerankWindow=0'],
    ['/api/search', { query: deployQ, docIds: 123 }, '非法 docIds 类型'],
    ['/api/ask', { question: deployQ, rerankThreshold: 30 }, 'rerankThreshold=30'],
    ['/api/eval', { topK: 0 }, '非法 topK'],
    ['/api/eval', { logitThreshold: -30 }, '越界 logitThreshold'],
  ]) {
    const r = await post(path, body)
    assert(r.status === 400, `${label} 返回 400`, `实际 ${r.status}`)
  }
  const delNoId = await fetch(`${BASE}/api/index`, { method: 'DELETE' })
  assert(delNoId.status === 400, 'DELETE /api/index 缺 docId 返回 400')
  const delFake = await fetch(`${BASE}/api/index?docId=not-exist`, { method: 'DELETE' })
  assert(delFake.status === 404, 'DELETE /api/index 不存在文档返回 404')

  console.log(`\n结果：${passed} 项通过 / ${failed} 项失败`)
  process.exit(failed ? 1 : 0)
}

main().catch((err) => { console.error(err); process.exit(1) })

/**
 * W3 Day3 端到端验收：BM25 + RRF 混合检索。
 * 运行前提：npm run dev（http://127.0.0.1:3200）且已入库 data/index.json。
 */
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
  console.log('[1] 三模式评测对照（Top-3，阈值 0.55，抽检模型拒答）')
  const evalRes = await post('/api/eval', {
    topK: 3, mode: 'hybrid', threshold: 0.55, compare: true, checkRefusal: true, rrfK: 60,
  })
  assert(evalRes.status === 200, 'POST /api/eval 200', JSON.stringify(evalRes.data))
  const { report, comparison } = evalRes.data
  assert(Array.isArray(comparison) && comparison.length === 3, '返回 dense / bm25 / hybrid 三模式对照')
  for (const row of comparison) {
    const s = row.summary
    console.log(`    ${row.mode.padEnd(6)} Hit@3=${s.hitAtK.toFixed(4)} Recall@3=${s.recallAtK.toFixed(4)} ` +
      `Precision@3=${s.precisionAtK.toFixed(4)} MRR@3=${s.mrrAtK.toFixed(4)} ` +
      `拒答=${s.negativeRejected}/${s.negative} Q02首相关=#${row.q02FirstRelevantRank ?? '-'}`)
  }
  const byMode = Object.fromEntries(comparison.map((r) => [r.mode, r]))
  assert(report.summary.hitAtK === 1, 'hybrid Hit@3 = 1.000')
  assert(report.summary.negativeRejected === 2, 'hybrid 阈值拒答 2/2')
  assert(report.refusalByPrompt?.passed === 2, 'hybrid 模型拒答抽检 2/2')
  assert(byMode.bm25.summary.negativeRejected === 2, 'bm25 负样本 2/2 在阈值 2.0 下被拒')
  assert(byMode.bm25.q02FirstRelevantRank === 1, 'Q02 在 bm25 下首个相关页排第 1')
  assert(byMode.hybrid.q02FirstRelevantRank === 2, 'Q02 在 hybrid 下首个相关页排第 2（较 dense #3 提前）', `实际 #${byMode.hybrid.q02FirstRelevantRank}`)
  assert(byMode.hybrid.summary.mrrAtK >= byMode.dense.summary.mrrAtK, 'hybrid MRR@3 不低于 dense')

  console.log('[2] Q02 单词三模式检索诊断')
  const q02 = '为什么不建议把所有页合并成大字符串再切块？'
  const searches = {}
  for (const mode of ['dense', 'bm25', 'hybrid']) {
    const r = await post('/api/search', { query: q02, topK: 3, mode })
    assert(r.status === 200, `/api/search mode=${mode} 200`)
    searches[mode] = r.data.hits
    console.log(`    ${mode.padEnd(6)} → ${r.data.hits.map((h) => `P${h.page}(${h.score.toFixed(4)})${h.denseRank ? `[D#${h.denseRank}/B#${h.bm25Rank ?? '-'}]` : ''}`).join(' · ')}`)
  }
  assert(searches.bm25[0]?.page === 2, 'bm25 Top-1 命中第 2 页')
  assert(searches.hybrid[1]?.page === 2, 'hybrid Top-2 命中第 2 页（较 dense Top-3 提前 1 位）')
  assert(searches.hybrid[0]?.denseRank !== undefined && searches.hybrid[0]?.bm25Rank !== undefined, 'hybrid 返回双通道排名诊断')
  const expectedRrf = 1 / (60 + 1) + 1 / (60 + 2)
  assert(Math.abs((searches.hybrid[0]?.score ?? 0) - expectedRrf) < 1e-6, 'RRF 分数等于两通道贡献之和', `实际 ${searches.hybrid[0]?.score}`)

  console.log('[3] 文档外负样本检索（BM25 词汇重叠陷阱）')
  for (const q of ['React 表单的受控组件如何做防抖校验？', '如何配置 Kubernetes 的 HorizontalPodAutoscaler？']) {
    const r = await post('/api/search', { query: q, topK: 3, mode: 'bm25' })
    assert(r.status === 200 && r.data.hits.every((h) => h.score < 2), `BM25 负样本低分可被阈值 2.0 过滤：${q.slice(0, 18)}…`, `scores=${r.data.hits.map((h) => h.score.toFixed(3))}`)
  }

  console.log('[4] 混合召回带引用问答（真实 DeepSeek）')
  const ask = await post('/api/ask', { question: q02, topK: 3, mode: 'hybrid' })
  assert(ask.status === 200, 'POST /api/ask 200', JSON.stringify(ask.data))
  assert(ask.data.mode === 'hybrid', '响应回传 mode=hybrid')
  assert(ask.data.citations.length > 0 && ask.data.citations.some((c) => c.page === 2), '答案引用第 2 页')
  console.log(`    召回 ${ask.data.timings.retrieveMs}ms · 生成 ${ask.data.timings.generateMs}ms · tokens ${ask.data.usage.totalTokens}`)

  console.log('[5] 参数校验')
  const badCases = [
    ['/api/search', { query: q02, mode: 'unknown' }, '非法 mode'],
    ['/api/search', { query: q02, rrfK: 0 }, '非法 rrfK'],
    ['/api/search', { query: '', mode: 'hybrid' }, '空 query'],
    ['/api/eval', { topK: 0 }, '非法 topK'],
    ['/api/eval', { threshold: 30 }, '越界 threshold'],
  ]
  for (const [path, body, label] of badCases) {
    const r = await post(path, body)
    assert(r.status === 400, `${label} 返回 400`, `实际 ${r.status}`)
  }

  console.log(`\n结果：${passed} 项通过 / ${failed} 项失败`)
  process.exit(failed ? 1 : 0)
}

main().catch((err) => { console.error(err); process.exit(1) })

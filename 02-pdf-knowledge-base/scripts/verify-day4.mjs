/**
 * W4 Day1 端到端验收：交叉编码器重排（RRF Top-N → Cross-Encoder Top-K）。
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
  console.log('[1] 四模式评测对照（Top-3，21 条评测集，抽检模型拒答）')
  const evalRes = await post('/api/eval', {
    topK: 3, mode: 'hybrid', threshold: 0.55, compare: true, checkRefusal: true, rrfK: 60, rerankWindow: 10,
  })
  assert(evalRes.status === 200, 'POST /api/eval 200', JSON.stringify(evalRes.data).slice(0, 300))
  const { report, comparison, rerank } = evalRes.data
  assert(Array.isArray(comparison) && comparison.length === 4, '返回 dense / bm25 / hybrid / rerank 四模式对照')
  const byMode = Object.fromEntries((comparison ?? []).map((r) => [r.mode, r]))
  for (const row of comparison ?? []) {
    const s = row.summary
    console.log(`    ${row.mode.padEnd(6)} Hit@3=${s.hitAtK.toFixed(4)} Recall@3=${s.recallAtK.toFixed(4)} ` +
      `Precision@3=${s.precisionAtK.toFixed(4)} MRR@3=${s.mrrAtK.toFixed(4)} ` +
      `拒答=${s.negativeRejected}/${s.negative} Q02首相关=#${row.q02FirstRelevantRank ?? '-'}` +
      (row.rerankMs ? ` 精排=${row.rerankMs}ms` : ''))
  }
  assert(report.summary.total === 21 && report.summary.positive === 18 && report.summary.negative === 3, '评测集 18 正 + 3 负')
  assert(byMode.rerank?.q02FirstRelevantRank === 1, 'Q02 在 rerank 下首个相关页排第 1（dense #3 / hybrid #2）', `实际 #${byMode.rerank?.q02FirstRelevantRank}`)
  assert(byMode.rerank?.summary.mrrAtK === 1, 'rerank MRR@3 = 1.0000（18 条正样本全部首相关第 1）')
  assert(byMode.rerank?.summary.hitAtK === 1 && byMode.rerank?.summary.recallAtK === 1, 'rerank Hit@3 / Recall@3 均 = 1.000')
  assert(byMode.rerank?.summary.negativeRejected === 3, 'rerank 阈值拒答 3/3')
  assert(byMode.hybrid?.summary.negativeRejected === 3, 'hybrid 阈值拒答 3/3')
  assert(byMode.bm25?.summary.negativeRejected === 2, 'bm25 阈值 2.0 仅拒答 2/3（Q21 词汇重叠误放行）')
  assert(report.refusalByPrompt?.passed === 3, '模型拒答抽检 3/3')
  assert(rerank && rerank.model === 'Xenova/bge-reranker-base' && rerank.scoredCount > 0 && rerank.rerankMs > 0, '返回重排模型与打分统计')

  console.log('[2] Q02 四模式检索诊断')
  const q02 = '为什么不建议把所有页合并成大字符串再切块？'
  const searches = {}
  let rerankSearchMeta
  for (const mode of ['dense', 'bm25', 'hybrid', 'rerank']) {
    const r = await post('/api/search', { query: q02, topK: 3, mode, rerankWindow: 10 })
    assert(r.status === 200, `/api/search mode=${mode} 200`)
    searches[mode] = r.data.hits
    if (mode === 'rerank') rerankSearchMeta = r.data.rerank
    console.log(`    ${mode.padEnd(6)} → ${r.data.hits.map((h) => `P${h.page}(${h.score.toFixed(4)})${h.rrfRank ? `[RRF#${h.rrfRank}]` : ''}`).join(' · ')}`)
  }
  assert(searches.hybrid[0]?.page === 3 && searches.hybrid[1]?.page === 2, 'hybrid 仍为 P3 第 1、P2 第 2（RRF 压平分差）')
  assert(searches.rerank[0]?.page === 2, 'rerank Top-1 命中第 2 页')
  assert(searches.rerank[0]?.rerankScore > 2 && searches.rerank[0]?.rrfRank === 2, 'rerank 保留 RRF#2 诊断且 logit > 2')
  assert(searches.rerank[0]?.denseScore !== undefined && searches.rerank[0]?.rerankRank === 1, 'rerank 保留余弦分并给出精排名次')
  assert(rerankSearchMeta?.scoredCount === 7 && rerankSearchMeta?.rerankMs > 0, '检索接口返回精排 7 条候选与耗时')

  console.log('[3] 专名 / 数字题首相关验证')
  for (const [q, page] of [
    ['unpdf 的 extractText 与 mergePages 选项分别起什么作用？', 2],
    ['以 320 字块大小、48 字重叠试跑三页手册，得到多少个分块？', 3],
    ['本地 Embedding 首次运行需要下载大约多少 MB 的量化模型？', 4],
  ]) {
    const r = await post('/api/search', { query: q, topK: 3, mode: 'rerank' })
    assert(r.status === 200 && r.data.hits[0]?.page === page, `首相关命中第 ${page} 页：${q.slice(0, 20)}…`,
      `实际 P${r.data.hits[0]?.page}`)
  }

  console.log('[4] 负样本拒答与 logit 可分性')
  const negQ = '如何给 Nginx 配置 gzip 压缩与 HTTP/2？'
  const neg = await post('/api/search', { query: negQ, topK: 3, mode: 'rerank' })
  assert(neg.status === 200 && neg.data.hits.every((h) => h.rerankScore < 0), 'Q21 全部候选 logit < 0',
    `logits=${neg.data.hits.map((h) => h.rerankScore?.toFixed(3))}`)
  const bm25Neg = await post('/api/search', { query: negQ, topK: 3, mode: 'bm25' })
  assert(bm25Neg.status === 200 && bm25Neg.data.hits[0].score > 2, 'BM25 因「配置」给出 >2.0 的高分（词汇重叠陷阱）')
  const sep = byMode.rerank?.logitSeparation
  assert(sep !== undefined, '对照表返回 logit 可分性摘要')
  console.log(`    正样本 Top-1 logit 最小 ${sep?.minPositive?.toFixed(4)} · 负样本 Top-1 logit 最大 ${sep?.maxNegative?.toFixed(4)}`)
  assert(sep && sep.minPositive > 0 && sep.maxNegative < 0, 'logit 阈值 0 可完全区分 18 正 / 3 负（余弦基线无法区分）')

  console.log('[5] 重排召回带引用问答（真实 DeepSeek）')
  const ask = await post('/api/ask', { question: q02, topK: 3, mode: 'rerank' })
  assert(ask.status === 200, 'POST /api/ask 200', JSON.stringify(ask.data).slice(0, 300))
  assert(ask.data.mode === 'rerank' && ask.data.timings.rerankMs > 0, '问答走重排链路并返回 rerankMs')
  assert(ask.data.citations.length > 0 && ask.data.citations.some((c) => c.page === 2), '答案引用第 2 页')
  console.log(`    召回 ${ask.data.timings.retrieveMs}ms（精排 ${ask.data.timings.rerankMs}ms）· 生成 ${ask.data.timings.generateMs}ms · tokens ${ask.data.usage.totalTokens}`)

  console.log('[6] 参数校验')
  for (const [path, body, label] of [
    ['/api/search', { query: q02, mode: 'unknown' }, '非法 mode'],
    ['/api/search', { query: q02, mode: 'rerank', rerankWindow: 0 }, 'rerankWindow=0'],
    ['/api/search', { query: q02, mode: 'rerank', rerankWindow: 21 }, 'rerankWindow=21'],
    ['/api/search', { query: q02, rrfK: 0 }, '非法 rrfK'],
    ['/api/search', { query: '', mode: 'rerank' }, '空 query'],
    ['/api/eval', { topK: 0 }, '非法 topK'],
    ['/api/eval', { threshold: 30 }, '越界 threshold'],
    ['/api/eval', { rerankWindow: 0 }, '非法 rerankWindow'],
  ]) {
    const r = await post(path, body)
    assert(r.status === 400, `${label} 返回 400`, `实际 ${r.status}`)
  }

  console.log(`\n结果：${passed} 项通过 / ${failed} 项失败`)
  process.exit(failed ? 1 : 0)
}

main().catch((err) => { console.error(err); process.exit(1) })

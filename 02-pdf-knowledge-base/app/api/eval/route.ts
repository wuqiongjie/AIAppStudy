import fs from 'node:fs/promises'
import path from 'node:path'
import { NextResponse } from 'next/server'
import { evaluateRetrieval, type EvalCase } from '@/lib/eval'
import { buildContext, chatComplete, CompletionError, SYSTEM_PROMPT } from '@/lib/rag'
import { retrieveQueries, RetrievalError } from '@/lib/retrieval'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const EVAL_SET_PATH = path.join(process.cwd(), 'data', 'eval-set.json')

export async function POST(request: Request) {
  const t0 = Date.now()
  try {
    const body = (await request.json().catch(() => ({}))) as {
      topK?: unknown
      threshold?: unknown
      checkRefusal?: unknown
    }
    const topK = body.topK === undefined ? 3 : Number(body.topK)
    const threshold = body.threshold === undefined ? 0.55 : Number(body.threshold)
    if (!Number.isInteger(topK) || topK < 1 || topK > 10) {
      return NextResponse.json({ error: 'topK 须为 1–10 的整数' }, { status: 400 })
    }
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
      return NextResponse.json({ error: 'threshold 须为 0–1 之间的数字' }, { status: 400 })
    }

    const cases = JSON.parse(await fs.readFile(EVAL_SET_PATH, 'utf8')) as EvalCase[]
    const { index, results, retrieveMs } = await retrieveQueries(
      cases.map((c) => c.question),
      topK,
    )
    const report = evaluateRetrieval(cases, results, topK, threshold)

    // 可选：仅对负样本跑一次生成，对照「分数阈值」与「Prompt 约束」两种拒答手段
    if (body.checkRefusal === true) {
      const details: { id: string; passed: boolean; answerPreview: string }[] = []
      for (let i = 0; i < cases.length; i++) {
        if (!cases[i].negative) continue
        const completion = await chatComplete(
          [
            { role: 'system', content: SYSTEM_PROMPT },
            {
              role: 'user',
              content: `【参考资料】\n${buildContext(results[i])}\n\n【问题】\n${cases[i].question}`,
            },
          ],
          { maxTokens: 160 },
        )
        details.push({
          id: cases[i].id,
          passed: completion.content.includes('资料中未提及'),
          answerPreview: completion.content.slice(0, 120),
        })
      }
      report.refusalByPrompt = {
        passed: details.filter((d) => d.passed).length,
        total: details.length,
        details,
      }
    }

    return NextResponse.json({
      docId: index.docId,
      filename: index.filename,
      embedding: index.embedding,
      report,
      timings: { retrieveMs, totalMs: Date.now() - t0 },
    })
  } catch (err) {
    const status = err instanceof RetrievalError || err instanceof CompletionError ? err.status : 500
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status },
    )
  }
}

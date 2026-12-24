import path from 'node:path'
import type { EmbeddingInfo } from './types'

export interface Embedder {
  readonly info: EmbeddingInfo
  embed(texts: string[]): Promise<number[][]>
}

const BATCH_SIZE = 8

async function embedInBatches(
  texts: string[],
  fn: (batch: string[]) => Promise<number[][]>,
): Promise<number[][]> {
  const out: number[][] = []
  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    out.push(...(await fn(texts.slice(i, i + BATCH_SIZE))))
  }
  return out
}

/**
 * 本地中文向量模型 bge-small-zh-v1.5（q8 量化，512 维，CLS pooling + L2 归一化）。
 * 选它的理由：中文语义表现好、模型约 25MB、无需第三方密钥、数据不出本机；
 * 适合 W3 Day1 先把解析→分块→向量化链路跑通，后续可无缝换成云端 embedding。
 */
function createLocalEmbedder(): Embedder {
  const model = process.env.EMBEDDING_MODEL ?? 'Xenova/bge-small-zh-v1.5'
  let extractorPromise: Promise<(texts: string[], opts: Record<string, unknown>) => Promise<{
    dims: number[]
    tolist(): unknown
  }>> | null = null

  const getExtractor = () => {
    if (!extractorPromise) {
      extractorPromise = (async () => {
        const { env, pipeline } = await import('@huggingface/transformers')
        env.remoteHost = process.env.HF_ENDPOINT ?? 'https://hf-mirror.com/'
        env.cacheDir = path.join(process.cwd(), 'data', 'models')
        const p = await pipeline('feature-extraction', model, { dtype: 'q8' })
        return p as unknown as (texts: string[], opts: Record<string, unknown>) => Promise<{
          dims: number[]
          tolist(): unknown
        }>
      })().catch((err) => {
        extractorPromise = null // 允许下次重试，不把失败状态永久缓存
        throw err
      })
    }
    return extractorPromise
  }

  return {
    info: { provider: 'local', model, dimension: 512 },
    async embed(texts) {
      if (texts.length === 0) return []
      const extractor = await getExtractor()
      return embedInBatches(texts, async (batch) => {
        const tensor = await extractor(batch, { pooling: 'cls', normalize: true })
        const list = tensor.tolist() as number[] | number[][]
        // 单条输入时 tolist() 可能返回一维数组
        return Array.isArray(list[0]) ? (list as number[][]) : [list as number[]]
      })
    },
  }
}

/** 云端 OpenAI 兼容 /embeddings：通义 / 智谱 / SiliconFlow 等只需换 baseURL + key + model */
function createCompatibleEmbedder(): Embedder {
  const baseURL = (process.env.EMBEDDING_BASE_URL ?? '').replace(/\/$/, '')
  const apiKey = process.env.EMBEDDING_API_KEY ?? ''
  const model = process.env.EMBEDDING_MODEL ?? 'text-embedding-v3'
  const dimension = Number(process.env.EMBEDDING_DIMENSION ?? 0)

  if (!baseURL || !apiKey) {
    throw new Error('EMBEDDING_PROVIDER=openai-compatible 需要配置 EMBEDDING_BASE_URL 与 EMBEDDING_API_KEY')
  }

  return {
    info: { provider: 'openai-compatible', model, dimension },
    async embed(texts) {
      if (texts.length === 0) return []
      return embedInBatches(texts, async (batch) => {
        const res = await fetch(`${baseURL}/embeddings`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, input: batch }),
        })
        if (!res.ok) {
          throw new Error(`Embedding API ${res.status}: ${(await res.text()).slice(0, 300)}`)
        }
        const json = (await res.json()) as { data: { index: number; embedding: number[] }[] }
        return json.data.sort((a, b) => a.index - b.index).map((d) => d.embedding)
      })
    },
  }
}

export function getEmbedder(): Embedder {
  return process.env.EMBEDDING_PROVIDER === 'openai-compatible'
    ? createCompatibleEmbedder()
    : createLocalEmbedder()
}

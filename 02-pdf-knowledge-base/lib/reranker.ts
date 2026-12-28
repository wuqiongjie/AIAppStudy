import path from 'node:path'

interface RerankBackend {
  tokenizer: (texts: string[], opts: Record<string, unknown>) => unknown
  model: (inputs: unknown) => Promise<{ logits: { dims: number[]; data: Float32Array | number[] } }>
}

export interface RerankInfo {
  provider: 'local'
  model: string
  /** 输出为原始 logit，不做 sigmoid/softmax，保序且便于阈值标定 */
  scoreType: 'logit'
}

export interface Reranker {
  readonly info: RerankInfo
  /** 逐条返回 query 与 passage 的相关性分数，顺序与 passages 一致 */
  score(query: string, passages: string[]): Promise<number[]>
  /** 跨查询扁平批推理：把多组 (query, passage) 打平成统一批次，减少 ONNX 调用次数并吃满 batch */
  scorePairs(pairs: { query: string; passage: string }[]): Promise<number[]>
}

/** W4 Day4：批大小由 8 调至 16，配合跨查询扁平化提升 CPU 重排吞吐 */
const BATCH_SIZE = 16
const DEFAULT_MODEL = 'Xenova/bge-reranker-base'

/**
 * 本地交叉编码器重排：Xenova/bge-reranker-base（XLM-RoBERTa，q8 量化约 266MB）。
 * 与双塔 Embedding 的区别：query 与 passage 一起送入模型做全注意力交互，
 * 能识别「合并成大字符串后无法标页码」这类细粒度语义匹配，代价是每条候选都要前向一次。
 *
 * 分数取原始 logit（BGE reranker 官方约定），不经过 softmax：
 * - text-classification pipeline 在单标签模型上会做 softmax，输出恒为 1，不能用于排序；
 * - 原始 logit 单调保序，正负样本分差可直接观测，便于后续标定拒答阈值。
 */
function createLocalReranker(): Reranker {
  const modelId = process.env.RERANK_MODEL ?? DEFAULT_MODEL
  let instancePromise: Promise<RerankBackend> | null = null

  const getInstance = () => {
    if (!instancePromise) {
      instancePromise = (async () => {
        const { env, AutoTokenizer, AutoModelForSequenceClassification } = await import('@huggingface/transformers')
        env.remoteHost = process.env.HF_ENDPOINT ?? 'https://hf-mirror.com/'
        env.cacheDir = path.join(process.cwd(), 'data', 'models')
        const tokenizer = await AutoTokenizer.from_pretrained(modelId)
        const model = await AutoModelForSequenceClassification.from_pretrained(modelId, { dtype: 'q8' })
        return { tokenizer, model }
      })().catch((err) => {
        instancePromise = null // 加载失败不永久缓存，允许下次重试
        throw err
      })
    }
    return instancePromise
  }

  return {
    info: { provider: 'local', model: modelId, scoreType: 'logit' },
    async score(query, passages) {
      return this.scorePairs(passages.map((passage) => ({ query, passage })))
    },
    async scorePairs(pairs) {
      if (pairs.length === 0) return []
      const { tokenizer, model } = await getInstance()
      const scores: number[] = []
      for (let i = 0; i < pairs.length; i += BATCH_SIZE) {
        const batch = pairs.slice(i, i + BATCH_SIZE)
        const inputs = await tokenizer(batch.map((p) => p.query), {
          text_pair: batch.map((p) => p.passage),
          padding: true,
          truncation: true,
        })
        const output = await model(inputs)
        const logits = output.logits
        if (logits.dims.length !== 2 || logits.dims[1] !== 1) {
          throw new Error(`重排模型输出维度异常：${JSON.stringify(logits.dims)}`)
        }
        for (let j = 0; j < batch.length; j++) scores.push(Number(logits.data[j]))
      }
      return scores
    },
  }
}

export function getReranker(): Reranker {
  return createLocalReranker()
}

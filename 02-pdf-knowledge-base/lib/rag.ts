import fs from 'node:fs'
import path from 'node:path'
import type { SearchHit } from './types'

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface CompletionResult {
  content: string
  model: string
  usage: { promptTokens: number; completionTokens: number; totalTokens: number }
  latencyMs: number
}

export class CompletionError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'CompletionError'
  }
}

const MAX_CONTEXT_CHARS = 2400

export const SYSTEM_PROMPT = `你是基于私有文档的问答助手。必须严格遵守：
1. 只依据【参考资料】作答，不得引入资料之外的知识或自行编造。
2. 每个事实性结论后用 [n] 标注对应资料编号，例如 [1]、[2]；可同时引用多个编号。
3. 若参考资料不足以回答问题，直接回复「资料中未提及」，并说明缺少哪方面信息，不要猜测。
4. 回答简洁、分点清晰，使用中文。`

/** 将 Top-K 命中块拼成带编号的上下文，编号与 hits 数组下标一一对应 */
export function buildContext(hits: SearchHit[]): string {
  const parts: string[] = []
  let used = 0
  for (let i = 0; i < hits.length; i++) {
    const header = `[${i + 1}] 《${hits[i].docName}》第 ${hits[i].page} 页：`
    const room = MAX_CONTEXT_CHARS - used - header.length
    if (room <= 40) break
    const text = hits[i].text.length > room ? `${hits[i].text.slice(0, room)}…` : hits[i].text
    parts.push(`${header}${text}`)
    used += header.length + text.length
  }
  return parts.join('\n\n')
}

/** 提取回答中实际出现的资料编号，用于前端高亮引用来源 */
export function parseCitations(answer: string, max: number): number[] {
  const found = new Set<number>()
  for (const m of answer.matchAll(/\[(\d+)\]/g)) {
    const n = Number(m[1])
    if (n >= 1 && n <= max) found.add(n)
  }
  return [...found].sort((a, b) => a - b)
}

/**
 * 密钥读取优先级：进程环境变量 → 本项目 .env.local（Next.js 自动注入 process.env）
 * → 相邻项目 01-stream-chat/.env（仅本机学习环境的便利回退，不进仓库）。
 */
function resolveApiKey(): string {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY
  const fallback = path.join(process.cwd(), '..', '01-stream-chat', '.env')
  try {
    const line = fs.readFileSync(fallback, 'utf8').split(/\r?\n/).find((l) => l.startsWith('DEEPSEEK_API_KEY='))
    if (line) return line.slice('DEEPSEEK_API_KEY='.length).trim()
  } catch {
    // 回退文件不存在时走下面的明确报错
  }
  throw new CompletionError('未配置 DEEPSEEK_API_KEY，请在 .env.local 中设置', 500)
}

export async function chatComplete(
  messages: ChatMessage[],
  options: { signal?: AbortSignal; temperature?: number; maxTokens?: number } = {},
): Promise<CompletionResult> {
  const apiKey = resolveApiKey()
  const baseURL = (process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com').replace(/\/$/, '')
  const model = process.env.DEEPSEEK_MODEL ?? 'deepseek-chat'
  const t0 = Date.now()

  let res: Response
  try {
    res = await fetch(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages,
        temperature: options.temperature ?? 0.2,
        max_tokens: options.maxTokens ?? 600,
        stream: false,
      }),
      signal: options.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(45_000)])
        : AbortSignal.timeout(45_000),
    })
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new CompletionError('模型请求超时或已中止，请重试', 504)
    }
    throw new CompletionError(`模型服务连接失败：${err instanceof Error ? err.message : String(err)}`, 502)
  }

  if (!res.ok) {
    const detail = (await res.text()).slice(0, 200)
    const friendly =
      res.status === 401 || res.status === 403
        ? '模型密钥无效或已过期'
        : res.status === 429
          ? '模型请求过于频繁，请稍后再试'
          : res.status >= 500
            ? '模型服务暂时不可用，请稍后重试'
            : `模型请求失败（${res.status}）`
    throw new CompletionError(`${friendly}：${detail}`, res.status)
  }

  const json = (await res.json()) as {
    model?: string
    choices?: { message?: { content?: string } }[]
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
  }
  const content = json.choices?.[0]?.message?.content?.trim()
  if (!content) throw new CompletionError('模型返回内容为空', 502)

  return {
    content,
    model: json.model ?? model,
    usage: {
      promptTokens: json.usage?.prompt_tokens ?? 0,
      completionTokens: json.usage?.completion_tokens ?? 0,
      totalTokens: json.usage?.total_tokens ?? 0,
    },
    latencyMs: Date.now() - t0,
  }
}

/**
 * OpenAI 兼容 chat/completions 客户端（带 tools / tool_choice 支持）。
 * 密钥读取优先级与项目②一致：进程 env → 本目录 .env.local → 相邻 01-stream-chat/.env。
 */
import fs from 'node:fs'
import path from 'node:path'
import type { AgentMessage, AgentToolSpec, OpenAIToolCall } from './types'

export class AgentLLMError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = 'AgentLLMError'
    this.status = status
  }
}

export interface ModelResponse {
  content: string
  toolCalls: OpenAIToolCall[]
  finishReason: string
  model: string
  usage: { promptTokens: number; completionTokens: number; totalTokens: number }
  latencyMs: number
  rawMessage: Record<string, unknown>
}

function resolveApiKey(): string {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY
  const fallback = path.join(process.cwd(), '..', '01-stream-chat', '.env')
  try {
    const line = fs.readFileSync(fallback, 'utf8').split(/\r?\n/).find((l) => l.startsWith('DEEPSEEK_API_KEY='))
    if (line) return line.slice('DEEPSEEK_API_KEY='.length).trim()
  } catch {
    // 继续抛出明确错误
  }
  throw new AgentLLMError('未配置 DEEPSEEK_API_KEY，请在 .env.local 中设置', 500)
}

export function resolveModelConfig() {
  return {
    apiKey: resolveApiKey(),
    baseURL: (process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com').replace(/\/$/, ''),
    model: process.env.DEEPSEEK_MODEL ?? 'deepseek-chat',
  }
}

export async function chatWithTools(
  messages: AgentMessage[],
  tools: AgentToolSpec[],
  options: {
    signal?: AbortSignal
    temperature?: number
    maxTokens?: number
    toolChoice?: 'auto' | 'none'
    timeoutMs?: number
  } = {},
): Promise<ModelResponse> {
  const { apiKey, baseURL, model } = resolveModelConfig()
  const t0 = Date.now()
  const timeout = options.timeoutMs ?? 60_000
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(timeout)])
    : AbortSignal.timeout(timeout)

  let res: Response
  try {
    res = await fetch(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages,
        temperature: options.temperature ?? 0.1,
        max_tokens: options.maxTokens ?? 900,
        stream: false,
        ...(tools.length ? { tools, tool_choice: options.toolChoice ?? 'auto' } : {}),
      }),
      signal,
    })
  } catch (err) {
    const name = err instanceof Error ? err.name : ''
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new AgentLLMError('模型请求超时或已中止', 504)
    }
    throw new AgentLLMError(`模型服务连接失败：${err instanceof Error ? err.message : String(err)}`, 502)
  }

  if (!res.ok) {
    const detail = (await res.text()).slice(0, 240)
    const friendly =
      res.status === 401 || res.status === 403
        ? '模型密钥无效或已过期'
        : res.status === 429
          ? '模型请求过于频繁'
          : res.status >= 500
            ? '模型服务暂时不可用'
            : `模型请求失败（${res.status}）`
    throw new AgentLLMError(`${friendly}：${detail}`, res.status)
  }

  const json = (await res.json()) as {
    model?: string
    choices?: {
      finish_reason?: string
      message?: {
        content?: string | null
        tool_calls?: {
          id?: string
          type?: string
          function?: { name?: string; arguments?: string }
        }[]
      }
    }[]
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
  }

  const choice = json.choices?.[0]
  const raw = choice?.message
  if (!raw) throw new AgentLLMError('模型返回结构为空', 502)

  const toolCalls: OpenAIToolCall[] = (raw.tool_calls ?? [])
    .filter((c) => typeof c.id === 'string' && typeof c.function?.name === 'string')
    .map((c) => ({
      id: c.id!,
      type: 'function',
      function: {
        name: c.function!.name!,
        // DeepSeek 偶尔把 arguments 返回成对象而非字符串，做兼容
        arguments:
          typeof c.function!.arguments === 'string'
            ? c.function!.arguments
            : JSON.stringify(c.function!.arguments ?? {}),
      },
    }))

  return {
    content: (raw.content ?? '').trim(),
    toolCalls,
    finishReason: choice?.finish_reason ?? 'stop',
    model: json.model ?? model,
    usage: {
      promptTokens: json.usage?.prompt_tokens ?? 0,
      completionTokens: json.usage?.completion_tokens ?? 0,
      totalTokens: json.usage?.total_tokens ?? 0,
    },
    latencyMs: Date.now() - t0,
    rawMessage: raw as Record<string, unknown>,
  }
}

/**
 * W5 Day2：OpenAI SSE 流式版本，逐 chunk 累积 content 与 tool_calls 增量。
 * 关键协议细节：tool_calls 按 choices[0].delta.tool_calls[].index 分片，
 * id / function.name 通常只在首片出现，arguments 跨多片拼接；usage 位于最后的独立 chunk。
 */
export async function chatWithToolsStream(
  messages: AgentMessage[],
  tools: AgentToolSpec[],
  options: {
    signal?: AbortSignal
    temperature?: number
    maxTokens?: number
    toolChoice?: 'auto' | 'none'
    timeoutMs?: number
    onDelta?: (text: string) => void
  } = {},
): Promise<ModelResponse> {
  const { apiKey, baseURL, model } = resolveModelConfig()
  const t0 = Date.now()
  const timeout = options.timeoutMs ?? 60_000
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(timeout)])
    : AbortSignal.timeout(timeout)

  let res: Response
  try {
    res = await fetch(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages,
        temperature: options.temperature ?? 0.1,
        max_tokens: options.maxTokens ?? 900,
        stream: true,
        stream_options: { include_usage: true },
        ...(tools.length ? { tools, tool_choice: options.toolChoice ?? 'auto' } : {}),
      }),
      signal,
    })
  } catch (err) {
    const name = err instanceof Error ? err.name : ''
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new AgentLLMError('模型请求超时或已中止', 504)
    }
    throw new AgentLLMError(`模型服务连接失败：${err instanceof Error ? err.message : String(err)}`, 502)
  }

  if (!res.ok) {
    const detail = (await res.text()).slice(0, 240)
    const friendly =
      res.status === 401 || res.status === 403
        ? '模型密钥无效或已过期'
        : res.status === 429
          ? '模型请求过于频繁'
          : res.status >= 500
            ? '模型服务暂时不可用'
            : `模型请求失败（${res.status}）`
    throw new AgentLLMError(`${friendly}：${detail}`, res.status)
  }
  if (!res.body) throw new AgentLLMError('模型流式响应体为空', 502)

  const reader = res.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let content = ''
  let finishReason = 'stop'
  let resolvedModel = model
  let usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
  const callParts = new Map<number, { id: string; name: string; arguments: string }>()

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:')) continue
        const payload = trimmed.slice(5).trim()
        if (!payload || payload === '[DONE]') continue
        let chunk: any
        try {
          chunk = JSON.parse(payload)
        } catch {
          throw new AgentLLMError('模型流式 chunk 不是合法 JSON', 502)
        }
        if (chunk.model) resolvedModel = chunk.model
        if (chunk.usage) {
          usage = {
            promptTokens: chunk.usage.prompt_tokens ?? 0,
            completionTokens: chunk.usage.completion_tokens ?? 0,
            totalTokens: chunk.usage.total_tokens ?? 0,
          }
        }
        const choice = chunk.choices?.[0]
        if (!choice) continue
        if (choice.finish_reason) finishReason = choice.finish_reason
        const delta = choice.delta
        if (typeof delta?.content === 'string' && delta.content) {
          content += delta.content
          options.onDelta?.(delta.content)
        }
        if (Array.isArray(delta?.tool_calls)) {
          for (const part of delta.tool_calls) {
            const idx = typeof part.index === 'number' ? part.index : 0
            const slot = callParts.get(idx) ?? { id: '', name: '', arguments: '' }
            if (typeof part.id === 'string') slot.id = part.id
            if (typeof part.function?.name === 'string') slot.name = part.function.name
            if (typeof part.function?.arguments === 'string') slot.arguments += part.function.arguments
            else if (part.function?.arguments && typeof part.function.arguments === 'object') {
              slot.arguments += JSON.stringify(part.function.arguments)
            }
            callParts.set(idx, slot)
          }
        }
      }
    }
  } catch (err) {
    const name = err instanceof Error ? err.name : ''
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new AgentLLMError('模型请求超时或已中止', 504)
    }
    throw err
  } finally {
    reader.releaseLock()
  }

  const toolCalls: OpenAIToolCall[] = [...callParts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, slot]) => ({
      id: slot.id,
      type: 'function' as const,
      function: { name: slot.name, arguments: slot.arguments || '{}' },
    }))
    .filter((c) => c.id && c.function.name)

  return {
    content: content.trim(),
    toolCalls,
    finishReason,
    model: resolvedModel,
    usage,
    latencyMs: Date.now() - t0,
    rawMessage: { content, tool_calls: toolCalls },
  }
}

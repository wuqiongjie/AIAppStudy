import {
  APICallError,
  JSONParseError,
  NoContentGeneratedError,
  NoObjectGeneratedError,
  TypeValidationError,
} from 'ai'

/**
 * 结构化生成重试工具 — W2 Day4 晚间续。
 *
 * 为什么需要应用层重试：
 * AI SDK 的 maxRetries（默认 2）只重试 provider 层可恢复错误（APICallError.isRetryable，
 * 如 429 / 5xx / 网络抖动）。模型「吐出的文本解析失败或过不了 Zod」时抛的是
 * NoObjectGeneratedError，其内部 cause 为 TypeValidationError / JSONParseError / NoContentGeneratedError，
 * SDK 不会自动重试——而这恰恰是 DeepSeek JSON mode 下最常见的失败形态。
 *
 * 职责分离（关键设计）：
 *   - provider 层错误 → SDK 内部 maxRetries 处理，本工具不重复重试，避免放大调用次数；
 *   - 结构输出错误    → 本工具重试，并在第 2 次起追加更强的结构提示；
 *   - 参数/密钥/中止  → 不可恢复，立即上抛，不浪费调用。
 */

/** 结构类错误：SDK 内置重试不覆盖，需应用层重试。 */
export function isStructuralGenerationError(error: unknown): boolean {
  return (
    NoObjectGeneratedError.isInstance(error) ||
    NoContentGeneratedError.isInstance(error) ||
    TypeValidationError.isInstance(error) ||
    JSONParseError.isInstance(error)
  )
}

/** 不可恢复错误：重试也不会成功，立即上抛。 */
function isNonRetryable(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return true
  if (APICallError.isInstance(error)) {
    const code = error.statusCode
    // 4xx 里除 408（请求超时）/429（限流）外多为请求本身有误，重试无意义。
    if (code === 400 || code === 401 || code === 403 || code === 404 || code === 422) return true
  }
  return false
}

export interface RetryOptions {
  /** 最大尝试次数（含首次）。默认 3 = 首次 + 2 次重试。 */
  maxAttempts?: number
  /** 退避基数（毫秒），第 n 次重试等待 base * 2^(n-1) + 抖动。默认 300。 */
  baseDelayMs?: number
  /** 每次尝试结束的回调，用于记录 attempt 或推送「正在重试」事件。 */
  onAttempt?: (info: { attempt: number; error?: unknown; willRetry: boolean }) => void
}

export interface RetryResult<T> {
  value: T
  /** 实际尝试次数：1 表示一次成功，>1 表示发生过重试。 */
  attempts: number
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 对「结构输出错误」做指数退避重试。
 * 非结构错误（含 provider 层错误）原样上抛，交由 SDK 内置 maxRetries 或上层处理。
 */
export async function retryOnStructuralError<T>(
  run: (attempt: number) => Promise<T>,
  options: RetryOptions = {},
): Promise<RetryResult<T>> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3)
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 300)
  let lastError: unknown

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const value = await run(attempt)
      options.onAttempt?.({ attempt, willRetry: false })
      return { value, attempts: attempt }
    } catch (error) {
      lastError = error
      const willRetry =
        attempt < maxAttempts &&
        isStructuralGenerationError(error) &&
        !isNonRetryable(error)

      options.onAttempt?.({ attempt, error, willRetry })
      if (!willRetry) throw error

      // 指数退避 + 少量抖动，避免多个请求同一时刻重试造成惊群。
      const delay = baseDelayMs * 2 ** (attempt - 1) + Math.floor(Math.random() * 50)
      await sleep(delay)
    }
  }

  // 理论上不可达（循环内已 return 或 throw），保留以兜底类型收窄。
  throw lastError
}

/**
 * 第 2 次起在 user prompt 后追加更强的结构指令。
 * 只在重试时增加，首次保持 prompt 不变——避免正常请求也背上冗余约束。
 */
export function withRetryHint(prompt: string, attempt: number): string {
  if (attempt <= 1) return prompt
  return `${prompt}\n\n注意：上一次输出未通过结构校验。请严格只输出一个符合示例结构的 JSON 对象，不要任何解释文字、Markdown 代码块或示例以外的字段。`
}

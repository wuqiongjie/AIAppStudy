/**
 * Agent 编排层鉴权与配额（W5 Day1，单机内存态）。
 *
 * 生产注意：内存态仅适合本机学习与单实例演示；多实例部署须换 Redis 原子计数，
 * 且鉴权应绑定真实用户身份而非可伪造的 x-client-id。
 */
import type { QuotaState } from './types'

interface ClientBucket {
  minuteStart: number
  minuteCount: number
  day: string
  dayCount: number
  usedTokensToday: number
  lastSeen: number
}

const buckets = new Map<string, ClientBucket>()

function numEnv(name: string, fallback: number): number {
  const v = Number(process.env[name])
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback
}

export function agentConfig() {
  return {
    apiKey: (process.env.AGENT_API_KEY ?? '').trim(),
    limitPerMinute: numEnv('AGENT_RATE_LIMIT_PER_MIN', 30),
    dailyLimit: numEnv('AGENT_DAILY_QUOTA', 300),
    maxSteps: numEnv('AGENT_MAX_STEPS', 4),
  }
}

function dayKey(now: number): string {
  const d = new Date(now)
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}

function getBucket(clientId: string, now: number): ClientBucket {
  const day = dayKey(now)
  let b = buckets.get(clientId)
  if (!b || b.day !== day || now - b.minuteStart >= 60_000) {
    if (b && b.day === day) {
      // 跨分钟窗口，保留当日累计
      b = { minuteStart: now, minuteCount: 0, day, dayCount: b.dayCount, usedTokensToday: b.usedTokensToday, lastSeen: now }
    } else {
      b = { minuteStart: now, minuteCount: 0, day, dayCount: 0, usedTokensToday: 0, lastSeen: now }
    }
    buckets.set(clientId, b)
  }
  if (now - b.minuteStart >= 60_000) {
    b.minuteStart = now
    b.minuteCount = 0
  }
  b.lastSeen = now
  return b
}

function sweep(now: number) {
  if (buckets.size < 200) return
  for (const [k, b] of buckets) {
    if (now - b.lastSeen > 48 * 3600_000) buckets.delete(k)
  }
}

export function quotaSnapshot(clientId: string): QuotaState {
  const cfg = agentConfig()
  const now = Date.now()
  const b = getBucket(clientId, now)
  return {
    clientId,
    authMode: cfg.apiKey ? 'key' : 'open',
    limitPerMinute: cfg.limitPerMinute,
    remainingMinute: Math.max(0, cfg.limitPerMinute - b.minuteCount),
    dailyLimit: cfg.dailyLimit,
    remainingDaily: Math.max(0, cfg.dailyLimit - b.dayCount),
    maxSteps: cfg.maxSteps,
    usedTokensToday: b.usedTokensToday,
  }
}

export type AuthResult =
  | { ok: true; clientId: string; quota: QuotaState }
  | { ok: false; status: 401 | 429; error: string; quota?: QuotaState }

/** 只读鉴权（查看检查点、提交审批决策等管理操作不消耗运行配额，但仍校验 Bearer Key） */
export function authorizeRequest(request: Request): { ok: true; clientId: string } | { ok: false; status: 401; error: string } {
  const cfg = agentConfig()
  const auth = request.headers.get('authorization') ?? ''
  const clientId = (request.headers.get('x-client-id') ?? '').trim() || (cfg.apiKey ? 'key-client' : 'local-demo')
  if (cfg.apiKey) {
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
    if (token !== cfg.apiKey) {
      return { ok: false, status: 401, error: '未授权：请提供正确的 Authorization: Bearer <AGENT_API_KEY>' }
    }
  }
  return { ok: true, clientId }
}

export function authorizeAndConsume(request: Request): AuthResult {
  const cfg = agentConfig()
  const now = Date.now()
  sweep(now)

  const auth = request.headers.get('authorization') ?? ''
  const headerClient = (request.headers.get('x-client-id') ?? '').trim()
  const clientId = headerClient || (cfg.apiKey ? 'key-client' : 'local-demo')

  if (cfg.apiKey) {
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
    if (token !== cfg.apiKey) {
      return { ok: false, status: 401, error: '未授权：请提供正确的 Authorization: Bearer <AGENT_API_KEY>' }
    }
  }

  const b = getBucket(clientId, now)
  if (b.minuteCount >= cfg.limitPerMinute) {
    return {
      ok: false,
      status: 429,
      error: `触发每分钟限流（${cfg.limitPerMinute} 次/分钟），请稍后再试`,
      quota: quotaSnapshot(clientId),
    }
  }
  if (b.dayCount >= cfg.dailyLimit) {
    return {
      ok: false,
      status: 429,
      error: `今日配额已用尽（${cfg.dailyLimit} 次/天）`,
      quota: quotaSnapshot(clientId),
    }
  }

  b.minuteCount += 1
  b.dayCount += 1
  return { ok: true, clientId, quota: quotaSnapshot(clientId) }
}

export function recordTokens(clientId: string, tokens: number): void {
  const b = getBucket(clientId, Date.now())
  b.usedTokensToday += Math.max(0, Math.floor(tokens))
}

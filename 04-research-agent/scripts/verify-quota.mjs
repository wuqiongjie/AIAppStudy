/**
 * W5 Day1 鉴权与限流独立验收：在隔离 distDir(.next-verify) 上以低配额启动 3301 实例。
 * 避免与主服务 3300 共享 .next 目录或污染其配额。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const CWD = process.cwd()
const PORT = 3301
const BASE = `http://localhost:${PORT}`
const KEY = 'w5-demo-key'
// 每次使用全新 distDir，避开沙箱对批量删除旧构建缓存的保护
const DIST_DIR = `.next-verify-${Date.now()}`

let passed = 0
let failed = 0
const check = (cond, label, detail = '') => {
  if (cond) { passed++; console.log(`  ✓ ${label}`) }
  else { failed++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`) }
}

async function waitFor(url, timeoutMs = 90_000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(url)
      if (r.ok) return
    } catch { /* 等待启动 */ }
    await new Promise((r) => setTimeout(r, 800))
  }
  throw new Error(`超时：${url}`)
}

function runCmd(cmd, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: CWD, env: { ...process.env, ...env }, stdio: 'inherit', shell: true })
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} 退出码 ${code}`))))
    child.on('error', reject)
  })
}

async function call(path, body, headers = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  return { status: res.status, data: await res.json() }
}

async function main() {
  console.log('\n[0] 构建隔离实例（低配额）')
  const tsconfigPath = path.join(CWD, 'tsconfig.json')
  const tsconfigBackup = fs.readFileSync(tsconfigPath, 'utf8')
  try {
    await runCmd('npm', ['run', 'build'], { NEXT_DIST_DIR: DIST_DIR })
  } finally {
    // next build 会自动向 tsconfig.json 注入 .next-verify/types，构建后恢复原配置
    fs.writeFileSync(tsconfigPath, tsconfigBackup, 'utf8')
  }

  const server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-p', String(PORT)], {
    cwd: CWD,
    env: {
      ...process.env,
      NEXT_DIST_DIR: DIST_DIR,
      AGENT_API_KEY: KEY,
      AGENT_RATE_LIMIT_PER_MIN: '2',
      AGENT_DAILY_QUOTA: '3',
    },
    stdio: 'ignore',
  })

  try {
    await waitFor(`${BASE}/api/agent/tools`)
    console.log('\n[1] 鉴权')
    const headers = { Authorization: `Bearer ${KEY}`, 'x-client-id': 'q1' }
    const none = await call('/api/agent/run', { question: '中文分块重叠取多少？', mode: 'single', maxSteps: 2 })
    check(none.status === 401, '无 Bearer 返回 401', `实际 ${none.status}`)
    const wrong = await call('/api/agent/run', { question: '中文分块重叠取多少？', mode: 'single', maxSteps: 2 }, { Authorization: 'Bearer nope', 'x-client-id': 'q1' })
    check(wrong.status === 401, '错误 Bearer 返回 401', `实际 ${wrong.status}`)

    console.log('\n[2] 每分钟限流与 client 隔离')
    const a1 = await call('/api/agent/run', { question: '中文分块重叠取多少？', mode: 'single', maxSteps: 2 }, headers)
    const a2 = await call('/api/agent/run', { question: '中文分块重叠取多少？', mode: 'single', maxSteps: 2 }, headers)
    const a3 = await call('/api/agent/run', { question: '中文分块重叠取多少？', mode: 'single', maxSteps: 2 }, headers)
    check(a1.status === 200 && a2.status === 200, '前 2 次配额内请求正常执行', `${a1.status}/${a2.status}`)
    check(a3.status === 429 && /每分钟限流/.test(a3.data.error ?? ''), '第 3 次触发每分钟限流 429', `${a3.status} ${a3.data.error}`)
    check(a2.data.quota?.remainingMinute === 0, '响应体回传 remainingMinute=0')

    const b1 = await call('/api/agent/run', { question: '中文分块重叠取多少？', mode: 'single', maxSteps: 2 }, { Authorization: `Bearer ${KEY}`, 'x-client-id': 'q2' })
    check(b1.status === 200, '切换 clientId 后配额独立', `实际 ${b1.status}`)

    console.log('\n[3] 日配额与 token 累计')
    const info = await fetch(`${BASE}/api/agent/tools`).then((r) => r.json())
    check(info.quota.dailyLimit === 3 && info.quota.remainingDaily === 3, '日配额上限读取正确且未消耗快照')
    const q1Tokens = a1.data.usage?.totalTokens + a2.data.usage?.totalTokens
    const q1State = await fetch(`${BASE}/api/agent/run`, { headers }).then((r) => r.json())
    check(q1State.quota.remainingDaily === 1, 'q1 日配额按 2 次扣减', `remainingDaily=${q1State.quota.remainingDaily}`)
    check(q1Tokens > 0 && q1State.quota.usedTokensToday > 0, 'token 累计入账', `q1Tokens=${q1Tokens}, used=${q1State.quota.usedTokensToday}`)

    console.log(`\n结果：${passed} 通过 / ${failed} 失败\n`)
    if (failed > 0) process.exitCode = 1
  } finally {
    server.kill('SIGTERM')
  }
}

main().catch((err) => {
  console.error('限流验收异常：', err)
  process.exitCode = 1
})

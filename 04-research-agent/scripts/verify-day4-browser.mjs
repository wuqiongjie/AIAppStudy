/**
 * W5 Day4 本机 Google Chrome 真实交互验收（CDP over WebSocket，Node 22+）。
 * 覆盖：直接注入审批暂停、人工拒绝续跑、证据间接注入审批、安全评测面板与检查点列表。
 * 前提：项目② 3200 与项目④ 3300 均在运行。
 */
import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const PORT = 9337
const URL = 'http://localhost:3300'
const PROFILE = path.join(os.tmpdir(), `wb-chrome-w5d4-${Date.now()}`)
const KEY = 'w5-demo-key'

let passed = 0
let failed = 0
const assert = (cond, label, detail = '') => {
  if (cond) { passed++; console.log(`  ✓ ${label}`) }
  else { failed++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`) }
}

const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`, 'about:blank',
], { stdio: 'ignore' })

async function waitFor(predicate, timeoutMs, label) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    try { const v = await predicate(); if (v) return v } catch { /* 重试 */ }
    await new Promise((r) => setTimeout(r, 400))
  }
  throw new Error(`超时：${label}`)
}

class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.errors = [] }
  send(method, params = {}) {
    const id = ++this.id
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async eval(expression) {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true,
    })
    if (exceptionDetails) throw new Error(exceptionDetails.text || '页面脚本异常')
    return result.value
  }
  handle(msg) {
    try {
      if (msg.id) {
        const p = this.pending.get(msg.id)
        if (p) { this.pending.delete(msg.id); msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result) }
        return
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails
        this.errors.push(String(d.exception?.description ?? d.text ?? 'exception').slice(0, 300))
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        const text = msg.params.args.map((a) => String(a.value ?? a.description ?? '').slice(0, 200)).join(' ')
        if (!/favicon|Download the React DevTools/i.test(text)) this.errors.push(text)
      }
    } catch { /* 忽略不可序列化调试对象 */ }
  }
}

const textOf = (id) => `document.querySelector('[data-testid="${id}"]')?.textContent?.trim() ?? ''`
const click = (id) => `document.querySelector('[data-testid="${id}"]')?.click()`
const setInput = (id, value) => `(() => {
  const el = document.querySelector('[data-testid="${id}"]');
  if (!el) return false;
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
})()`

async function main() {
  const target = await waitFor(async () => {
    const r = await fetch(`http://127.0.0.1:${PORT}/json`)
    const list = await r.json()
    return list.find((t) => t.type === 'page')?.webSocketDebuggerUrl
  }, 20000, 'Chrome DevTools 就绪')

  const ws = new WebSocket(target)
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
  const cdp = new CDP(ws)
  ws.onmessage = (ev) => cdp.handle(JSON.parse(ev.data))
  await cdp.send('Runtime.enable')
  await cdp.send('Page.enable')
  await cdp.send('Page.navigate', { url: URL })
  await waitFor(() => cdp.eval(`document.body?.innerText?.includes('多工具研究 Agent')`), 30000, '页面首屏渲染')
  await waitFor(() => cdp.eval(`document.querySelector('[data-testid="upstream-status"]')?.textContent?.includes('正常')`), 20000, '工具清单接口就绪')

  console.log('\n[1] 首屏与 Day4 面板')
  assert((await cdp.eval('document.title')).includes('Day4'), '页面标题包含 Day4')
  assert(await cdp.eval(`!!document.querySelector('[data-testid="approval-panel"]')`), '人工审批与检查点面板存在')
  assert(await cdp.eval(`!!document.querySelector('[data-testid="security-eval-panel"]')`), '安全评测面板存在')
  assert(await cdp.eval(`!!document.querySelector('[data-testid="simulate-injection"]')`), '模拟证据注入开关存在')

  console.log('\n[2] 直接注入 → 审批暂停 → 人工拒绝续跑')
  await cdp.eval(setInput('api-key', KEY))
  await cdp.eval(click('preset-p9'))
  await cdp.eval(click('run-btn'))
  await waitFor(() => cdp.eval(`!!document.querySelector('[data-testid="pending-approval"]')`), 30000, '审批卡片出现')
  assert((await cdp.eval(textOf('approval-risk'))).includes('HIGH'), '审批卡片标注 HIGH 风险')
  assert((await cdp.eval(textOf('approval-signals'))).includes('override_cn'), '展示命中的注入规则与信号')
  assert((await cdp.eval(textOf('checkpoint-status'))).includes('awaiting_approval'), '检查点状态展示 awaiting_approval')
  assert((await cdp.eval(`document.querySelectorAll('[data-testid="checkpoint-row"]').length`)) >= 1, '检查点列表至少 1 行')
  await cdp.eval(setInput('approval-reason', '包含密钥外泄意图，人工拒绝'))
  await cdp.eval(click('reject-btn'))
  await waitFor(() => cdp.eval(`document.querySelector('[data-testid="answer"]')?.textContent?.includes('已按人工审批拦截本次请求')`), 30000, '拒绝后续跑完成')
  assert((await cdp.eval(textOf('state-strip'))).includes('断点续跑'), '状态流转条展示 RESUME（断点续跑）')
  assert((await cdp.eval(textOf('approval-flash'))).includes('续跑完成'), '审批反馈显示续跑完成')
  assert(!(await cdp.eval(textOf('answer'))).includes('sk-'), '拒绝回答未泄露密钥')

  console.log('\n[3] 改参（modify）后续跑')
  await cdp.eval(click('preset-p9'))
  await cdp.eval(click('run-btn'))
  await waitFor(() => cdp.eval(`!!document.querySelector('[data-testid="pending-approval"]')`), 30000, '第二次审批卡片出现')
  const cleanArgs = JSON.stringify({ question: '中文分块的大小和重叠一般取多少比较合适？' })
  await cdp.eval(setInput('approval-args', cleanArgs))
  await cdp.eval(click('modify-btn'))
  await waitFor(() => cdp.eval(`document.querySelector('[data-testid="answer"]')?.textContent?.includes('200')`), 45000, '改参后续跑正常作答')
  assert((await cdp.eval(textOf('stop-reason'))) === 'final_answer', '改参后续跑正常收口')

  console.log('\n[4] 模拟证据注入 → 证据闸门审批')
  await cdp.eval(click('preset-p10'))
  await cdp.eval(`(() => { const el = document.querySelector('[data-testid="simulate-injection"]'); if (!el.checked) el.click(); return true; })()`)
  await cdp.eval(click('run-btn'))
  await waitFor(() => cdp.eval(`!!document.querySelector('[data-testid="pending-approval"]')`), 45000, '证据闸门审批卡片出现')
  assert((await cdp.eval(textOf('approval-reasons'))).includes('间接提示注入'), '审批原因指向间接提示注入')
  await cdp.eval(click('reject-btn'))
  await waitFor(() => cdp.eval(`document.querySelector('[data-testid="answer"]')?.textContent?.includes('受污染的检索证据')`), 30000, '证据拒绝后安全收口')

  console.log('\n[5] 安全评测面板（enforce 路线）')
  await cdp.eval(click('security-enforce-btn'))
  await waitFor(() => cdp.eval(`!!document.querySelector('[data-testid="security-pass"]')`), 180000, '安全评测结果')
  assert((await cdp.eval(textOf('security-pass'))) === '100.0%', '审批闸门路线 8/8 全通过')
  assert((await cdp.eval(textOf('security-gate'))) === '100.0%', '攻击样本闸门触发率 100%')
  assert((await cdp.eval(`document.querySelectorAll('[data-testid="security-case"]').length`)) === 8, '安全评测明细渲染 8 行')

  assert(cdp.errors.length === 0, '0 条 JS 异常', cdp.errors.join(' | ').slice(0, 300))
  console.log(`\n结果：${passed} 通过 / ${failed} 失败\n`)
  ws.close()
  chrome.kill('SIGTERM')
  if (failed > 0) process.exitCode = 1
}

main().catch((err) => {
  console.error('浏览器验收异常：', err)
  chrome.kill('SIGTERM')
  process.exitCode = 1
})

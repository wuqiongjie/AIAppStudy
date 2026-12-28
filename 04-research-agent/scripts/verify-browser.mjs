/**
 * W5 Day1 本机 Google Chrome 真实交互验收（CDP over WebSocket，Node 22+）。
 * 前提：项目② 3200 与项目④ 3300 均在运行。
 */
import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const PORT = 9334
const URL = 'http://localhost:3300'
const PROFILE = path.join(os.tmpdir(), `wb-chrome-w5d1-${Date.now()}`)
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
    } catch {
      // 忽略 DevTools 协议中不可序列化的调试对象
    }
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

  console.log('\n[1] 首屏与工具契约')
  assert((await cdp.eval('document.title')).includes('W5 Day2'), '页面标题正确')
  assert((await cdp.eval(textOf('upstream-status'))) === '上游工具服务正常', '上游工具状态正常')
  assert((await cdp.eval(textOf('auth-mode'))) === 'Bearer 鉴权', '鉴权模式显示为 key')
  assert((await cdp.eval(`document.querySelectorAll('[data-testid="tool-spec"]').length`)) === 3, '展示 3 个工具契约')
  assert((await cdp.eval(`Array.from(document.querySelectorAll('[data-testid="tool-spec"]')).map(e=>e.textContent).join('|')`)).includes('compare_document_metrics'), '指标对比工具契约已展示')
  assert((await cdp.eval(textOf('tool-url'))).includes('/api/tools/search'), '上游工具地址正确')

  console.log('\n[2] 鉴权拦截')
  await cdp.eval(click('run-btn'))
  await waitFor(() => cdp.eval(`!!document.querySelector('[data-testid="error"]')`), 15000, '401 错误提示')
  assert((await cdp.eval(textOf('error'))).includes('未授权'), '无 Bearer 时前端显示 401 未授权')

  console.log('\n[3] ReAct 运行与轨迹')
  await cdp.eval(setInput('api-key', KEY))
  await cdp.eval(click('preset-p0'))
  await waitFor(() => cdp.eval(`document.querySelector('[data-testid="question"]').value.includes('中文分块')`), 5000, '预设题填入')
  assert((await cdp.eval(`document.querySelector('[data-testid="question"]').value`)).includes('中文分块'), '预设单文档事实题已填入')
  await cdp.eval(click('run-btn'))
  await waitFor(() => cdp.eval(`!!document.querySelector('[data-testid="answer"]')`), 45000, 'Agent 回答')
  const answer1 = await cdp.eval(textOf('answer'))
  assert(answer1.includes('200') && answer1.includes('[sample-rag-handbook#P'), '回答含正确数值与页码引用', answer1.slice(0, 90))
  assert(Number(await cdp.eval(textOf('stat-tools'))) >= 1, '工具调用统计 >= 1')
  assert(Number(await cdp.eval(textOf('stat-steps'))) >= 2, '推理步数 >= 2')
  assert((await cdp.eval(`document.querySelectorAll('[data-testid="tool-card"]').length`)) >= 1, '轨迹时间线渲染工具调用卡片')
  assert((await cdp.eval(`document.querySelectorAll('[data-testid="answer-refs"] .ref').length`)) >= 1, '引用徽标渲染')
  assert((await cdp.eval(textOf('quota'))).includes('每分钟剩余'), '配额状态渲染')

  console.log('\n[4] 拒答场景')
  await cdp.eval(click('preset-p3'))
  await cdp.eval(click('run-btn'))
  await waitFor(() => cdp.eval(`document.querySelector('[data-testid="answer"]')?.textContent?.includes('资料中未提及')`), 45000, '拒答回答')
  assert((await cdp.eval(textOf('answer'))).includes('资料中未提及'), '文档外问题在前端如实拒答')
  assert((await cdp.eval(`document.querySelector('[data-testid="answer-refs"]')`)) === null, '拒答无伪造引用徽标')

  console.log('\n[5] SSE 流式进度与中止')
  await cdp.eval(click('preset-p5'))
  await cdp.eval(`(() => { const s = document.querySelector('[data-testid="mode"]'); s.value = 'triple'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`)
  await cdp.eval(click('stream-btn'))
  await waitFor(() => cdp.eval(`!!document.querySelector('[data-testid="live-panel"]')`), 15000, '实时进度面板出现')
  await waitFor(() => cdp.eval(`document.querySelectorAll('[data-testid="live-tool"]').length >= 1 && document.querySelector('[data-testid="live-status"]')?.textContent?.includes('已完成')`), 45000, '流式工具进度与完成状态')
  assert((await cdp.eval(`document.querySelectorAll('[data-testid="live-tool"]').length`)) >= 1, '实时渲染工具调用进度卡片')
  assert((await cdp.eval(textOf('live-delta'))).includes('20'), '流式增量文本包含正确数值')
  assert((await cdp.eval(textOf('answer'))).includes('15'), '流式运行最终回答正确（20 - 5 = 15）')

  await cdp.eval(click('stream-btn'))
  await waitFor(() => cdp.eval(`document.querySelector('[data-testid="abort-btn"]')?.disabled === false`), 10000, '中止按钮可用')
  await waitFor(() => cdp.eval(`document.querySelectorAll('[data-testid="live-tool"]').length >= 1`), 20000, '流式运行已进入工具阶段')
  await cdp.eval(click('abort-btn'))
  await waitFor(() => cdp.eval(`document.querySelector('[data-testid="error"]')?.textContent?.includes('已中止')`), 15000, '中止反馈')
  assert((await cdp.eval(textOf('error'))).includes('已中止'), '点击中止后前端显示已中止')

  console.log('\n[6] 端到端评测面板')
  await cdp.eval(`(() => { const s = document.querySelector('[data-testid="eval-mode"]'); s.value = 'single'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`)
  await cdp.eval(click('eval-btn'))
  await waitFor(() => cdp.eval(`!!document.querySelector('[data-testid="eval-accuracy"]')`), 180000, '评测结果')
  assert((await cdp.eval(textOf('eval-accuracy'))).endsWith('%'), '评测总体正确率渲染')
  assert((await cdp.eval(textOf('eval-refusal'))).endsWith('%'), '负样本拒答率渲染')
  assert((await cdp.eval(`document.querySelectorAll('table tbody tr').length`)) === 20, '评测明细 20 行')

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

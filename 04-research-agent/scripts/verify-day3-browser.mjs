/**
 * W5 Day3 本机 Google Chrome 真实交互验收（CDP over WebSocket，Node 22+）。
 * 覆盖：会话新建/清空、流式状态机条、跨轮指代改写展示、会话轮次回写与多轮评测面板。
 * 前提：项目② 3200 与项目④ 3300 均在运行。
 */
import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const PORT = 9335
const URL = 'http://localhost:3300'
const PROFILE = path.join(os.tmpdir(), `wb-chrome-w5d3-${Date.now()}`)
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

  console.log('\n[1] 首屏与会话控件')
  assert((await cdp.eval('document.title')).includes('Day3'), '页面标题包含 Day3')
  assert(await cdp.eval(`!!document.querySelector('[data-testid="session-id"]')`), '会话 ID 输入框存在')
  assert(await cdp.eval(`!!document.querySelector('[data-testid="new-session-btn"]')`), '新建会话按钮存在')
  assert(await cdp.eval(`!!document.querySelector('[data-testid="multi-eval-panel"]')`), '多轮评测面板存在')

  console.log('\n[2] 新建会话 + 首轮流式运行')
  await cdp.eval(setInput('api-key', KEY))
  await cdp.eval(setInput('session-id', `chrome-${Date.now().toString(36)}`))
  await cdp.eval(click('new-session-btn'))
  await waitFor(() => cdp.eval(`document.querySelector('[data-testid="memory-flash"]')?.textContent?.includes('新会话')`), 8000, '新建会话反馈')
  await cdp.eval(click('preset-p1'))
  await cdp.eval(click('stream-btn'))
  await waitFor(() => cdp.eval(`document.querySelector('[data-testid="live-status"]')?.textContent?.includes('已完成')`), 45000, '首轮流式完成')
  assert((await cdp.eval(textOf('state-strip'))).includes('加载工具') && (await cdp.eval(textOf('state-strip'))).includes('输出收口'), '状态机流转条完整展示')
  assert((await cdp.eval(textOf('session-info'))).includes('累计 1 轮'), '首轮后会话轮次回写为 1')
  assert((await cdp.eval(textOf('answer'))).includes('300'), '首轮回答正确')

  console.log('\n[3] 跨轮指代消解与记忆展示')
  await cdp.eval(click('preset-p7'))
  await cdp.eval(click('stream-btn'))
  await waitFor(() => cdp.eval(`document.querySelector('[data-testid="live-status"]')?.textContent?.includes('已完成')`), 45000, '第二轮流式完成')
  assert((await cdp.eval(textOf('answer'))).includes('600'), '指代追问回答正确（600 秒）')
  assert((await cdp.eval(textOf('stat-rewrite'))) === '是', '记忆改写统计显示为是')
  assert((await cdp.eval(textOf('memory-flash'))).includes('指代消解'), '记忆事件展示改写后的自包含问题')
  assert((await cdp.eval(textOf('session-info'))).includes('累计 2 轮'), '会话累计 2 轮')
  assert((await cdp.eval(textOf('memory-detail'))).includes('改写 token'), '最终回答面板展示记忆与成本明细')

  console.log('\n[4] 清空会话')
  await cdp.eval(click('reset-session-btn'))
  await waitFor(() => cdp.eval(`document.querySelector('[data-testid="memory-flash"]')?.textContent?.includes('已清空')`), 8000, '清空会话反馈')
  assert((await cdp.eval(textOf('session-info'))).includes('尚无记录'), '清空后会话状态归零')

  console.log('\n[5] 多轮评测面板（M01 场景）')
  await cdp.eval(setInput('multi-ids', 'M01'))
  await cdp.eval(click('multi-eval-btn'))
  await waitFor(() => cdp.eval(`!!document.querySelector('[data-testid="multi-accuracy"]')`), 120000, '多轮评测结果')
  assert((await cdp.eval(textOf('multi-accuracy'))).endsWith('%'), '轮次正确率渲染')
  assert((await cdp.eval(textOf('multi-rewrite'))).endsWith('%'), '改写命中率渲染')
  assert((await cdp.eval(`document.querySelectorAll('[data-testid="multi-scenario"]').length`)) === 1, '按 ID 过滤出 1 个场景卡片')
  assert((await cdp.eval(`document.querySelectorAll('table tbody tr').length`)) === 0, '未污染 Day2 单轮评测表格断言')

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

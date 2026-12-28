/**
 * W4 Day4 本机 Google Chrome 真实交互验收（CDP over WebSocket，Node 22+）。
 * 运行前提：npm run dev（http://localhost:3200）且库内已入库三份 PDF。
 * 注意：Next 16 dev 默认拦截来自 127.0.0.1 的开发资源请求，须访问 localhost。
 */
import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const PORT = 9333
const URL = 'http://localhost:3200'
const PROFILE = path.join(os.tmpdir(), `wb-chrome-w4d3-${Date.now()}`)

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
    if (msg.id) {
      const p = this.pending.get(msg.id)
      if (p) { this.pending.delete(msg.id); msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result) }
      return
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails
      this.errors.push(d.exception?.description ?? d.text ?? 'exception')
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      const text = msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ')
      // HMR/开发资源告警不计入业务 JS 异常
      if (!/favicon|Download the React DevTools/i.test(text)) this.errors.push(text)
    }
  }
}

async function main() {
  const targets = await waitFor(async () => {
    const r = await fetch(`http://127.0.0.1:${PORT}/json`)
    const list = await r.json()
    return list.find((t) => t.type === 'page')?.webSocketDebuggerUrl
  }, 20000, 'Chrome DevTools 就绪')

  const ws = new WebSocket(targets)
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
  const cdp = new CDP(ws)
  ws.onmessage = (ev) => cdp.handle(JSON.parse(ev.data))
  await cdp.send('Runtime.enable')
  await cdp.send('Page.enable')
  await cdp.send('Page.navigate', { url: URL })

  const libMeta = await (await fetch('http://localhost:3200/api/index')).json()
  const expectedTotalChunks = libMeta.library.documents.reduce((n, d) => n + d.items.length, 0)
  const firstDocChunks = libMeta.library.documents[0].items.length

  console.log('[1] 页面加载与多文档库渲染')
  await waitFor(() => cdp.eval(`document.querySelectorAll('.doc-item').length === 3`), 30000, '文档库 3 条')
  assert(await cdp.eval(`document.querySelector('h1').textContent.includes('W4 Day4')`), '页面标题 W4 Day4 渲染正常')
  assert(await cdp.eval(`document.querySelectorAll('.doc-item').length === 3`), '文档库显示 3 份文档')
  assert(await cdp.eval(`[...document.querySelectorAll('.badge')].some(e => e.textContent === 'sample-rag-handbook')`), '显示 rag-handbook docId')
  assert(await cdp.eval(`[...document.querySelectorAll('.badge')].some(e => e.textContent === 'sample-deploy-runbook')`), '显示 deploy-runbook docId')
  assert(await cdp.eval(`[...document.querySelectorAll('.badge')].some(e => e.textContent === 'sample-db-cache-ops')`), '显示新增的 db-cache-ops docId')
  assert(await cdp.eval(`document.querySelectorAll('.chunk').length === ${expectedTotalChunks}`), `分块预览渲染全部 ${expectedTotalChunks} 块`)

  console.log('[2] docId 范围勾选交互')
  await cdp.eval(`document.querySelectorAll('.doc-check input')[0].click()`)
  await waitFor(() => cdp.eval(`document.querySelectorAll('.chunk').length === ${firstDocChunks}`), 8000, `范围为单文档 ${firstDocChunks} 块`)
  assert(await cdp.eval(`document.querySelectorAll('.chunk').length === ${firstDocChunks}`), '勾选第一份文档后分块预览缩减为其块数')
  assert(await cdp.eval(`[...document.querySelectorAll('.panel-head h2')].some(h => h.textContent.includes('文档库') && h.textContent.includes('rag-handbook'))`), '检索范围标签更新为单文档')
  await cdp.eval(`document.querySelectorAll('.doc-check input')[0].click()`)
  await waitFor(() => cdp.eval(`document.querySelectorAll('.chunk').length === ${expectedTotalChunks}`), 8000, `恢复全库 ${expectedTotalChunks} 块`)
  assert(await cdp.eval(`document.querySelectorAll('.chunk').length === ${expectedTotalChunks}`), '取消勾选恢复全库块数')

  console.log('[3] 跨文档检索交互')
  await cdp.eval(`(() => {
    const input = document.querySelectorAll('.search-row input[type="text"]')[0];
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, '灰度放量按哪三个比例递进，每一档至少观察多久？');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
  await cdp.eval(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '检索').click()`)
  await waitFor(() => cdp.eval(`document.querySelectorAll('.hit').length > 0`), 30000, '检索结果渲染')
  const firstHit = await cdp.eval(`document.querySelector('.hit .hit-head').textContent`)
  assert(firstHit.includes('deploy-runbook') && firstHit.includes('第 1 页'), '跨文档检索首命中 deploy-runbook 第 1 页', firstHit)

  console.log('[4] logit 拒答门槛交互')
  await cdp.eval(`(() => {
    const input = document.querySelectorAll('.search-row input[type="text"]')[1];
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, '怎样用 WebLLM 在浏览器里跑本地大模型并量化到 25MB？');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelectorAll('.check-label input')[0].click();
  })()`)
  await cdp.eval(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '提问').click()`)
  await waitFor(() => cdp.eval(`!!document.querySelector('.answer-text')`), 30000, '问答结果渲染')
  const answer = await cdp.eval(`document.querySelector('.answer-text').textContent`)
  const tag = await cdp.eval(`document.querySelector('.answer-head .stage-tag').textContent`)
  assert(answer.includes('资料中未提及') && tag.includes('logit 拦截'), 'Q37 陷阱题经 logit 门槛直接拦截', `${tag} / ${answer.slice(0, 60)}`)

  console.log('[4b] 多轮会话、指代消解与改写轨迹交互')
  const typeQuestion = (text) => cdp.eval(`(() => {
    const input = document.querySelectorAll('.search-row input[type="text"]')[1];
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(text)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
  const clickAsk = () => cdp.eval(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '提问').click()`)
  // 关闭 logit 门槛避免干扰多轮追问；再开启新会话
  await cdp.eval(`document.querySelectorAll('.check-label input')[0].click()`)
  await cdp.eval(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '新建会话').click()`)
  assert(await cdp.eval(`document.querySelector('.session-bar input[type="text"]').value.startsWith('sess-')`),
    '「新建会话」自动生成 sessionId')
  assert(await cdp.eval(`[...document.querySelectorAll('.session-bar .badge')].some(b => b.textContent.includes('历史 0 轮'))`),
    '会话轮次徽标初始为 0 轮')

  await typeQuestion('灰度放量按哪三个比例递进，每一档至少观察多久？')
  await clickAsk()
  await waitFor(() => cdp.eval(`document.querySelectorAll('.session-turn').length === 1`), 30000, '首轮会话轨迹')
  assert(await cdp.eval(`document.querySelector('.rewrite-line').textContent.includes('改写：none')`),
    '首轮显示无需改写')

  await typeQuestion('那它至少观察多久？')
  await clickAsk()
  await waitFor(() => cdp.eval(`document.querySelectorAll('.session-turn').length === 2`), 30000, '次轮会话轨迹')
  assert(await cdp.eval(`document.querySelector('.rewrite-line').textContent.includes('改写：rule')`),
    '追问走规则改写路线（零额外 token）')
  assert(await cdp.eval(`document.querySelectorAll('.session-turn')[1].querySelector('.turn-rewrite').textContent.includes('灰度放量至少观察多久？')`),
    '页面改写轨迹显示指代消解结果')
  assert(await cdp.eval(`[...document.querySelectorAll('.session-bar .badge')].some(b => b.textContent.includes('历史 2 轮'))`),
    '会话轮次徽标累积为 2 轮')

  await cdp.eval(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '清空会话').click()`)
  await waitFor(() => cdp.eval(`document.querySelectorAll('.session-turn').length === 0`), 8000, '会话轨迹清空')
  assert(await cdp.eval(`document.body.textContent.includes('已清空会话')`), '清空会话提示渲染且不影响文档索引库')

  console.log('[5] 跨文档评测、logit 标定与 4 档窗口探针交互')
  await cdp.eval(`(() => {
    // 关闭模型拒答抽检以缩短交互验证时间，保留四模式对照与窗口探针
    const boxes = [...document.querySelectorAll('.eval-controls .check-label input')];
    if (boxes[1].checked) boxes[1].click();
    [...document.querySelectorAll('button')].find(b => b.textContent.includes('运行评测')).click();
  })()`)
  await waitFor(() => cdp.eval(`!!document.querySelector('.logit-sweep-table') && document.querySelectorAll('.eval-detail-table tbody tr').length > 0`), 300000, '评测与标定表渲染')
  assert(await cdp.eval(`document.querySelectorAll('.comparison-table tbody tr').length === 4`), '四模式对照表 4 行渲染')
  assert(await cdp.eval(`document.querySelectorAll('.window-probe-table tbody tr').length === 4`), '候选窗口 3/5/10/20 探针表 4 行渲染')
  assert(await cdp.eval(`document.querySelectorAll('.eval-detail-table tbody tr').length === 63`), '逐题评测表 63 行渲染')
  assert(await cdp.eval(`document.querySelectorAll('.logit-sweep-table tbody tr').length >= 5`), 'logit 阈值扫描标定表渲染')
  assert(await cdp.eval(`document.body.textContent.includes('logit 拒答阈值标定')`), '阈值标定区域标题渲染')

  console.log('[6] W5 检索工具接口面板交互')
  await cdp.eval(`(() => {
    const input = document.querySelector('.tool-panel input[type="text"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, '灰度放量按哪三个比例递进？');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('.tool-panel button').click();
  })()`)
  await waitFor(() => cdp.eval(`!!document.querySelector('.tool-json') && document.querySelector('.tool-json').textContent.includes('evidence')`), 60000, '工具调用结果 JSON 渲染')
  const toolText = await cdp.eval(`document.querySelector('.tool-json').textContent`)
  assert(toolText.includes('search_knowledge_base') && toolText.includes('sample-deploy-runbook'), '页面工具面板渲染 search_knowledge_base 检索证据')

  console.log('[7] JS 异常检查')
  assert(cdp.errors.length === 0, '0 条 JS 异常', cdp.errors.slice(0, 3).join(' | '))
  console.log(`\n结果：${passed} 项通过 / ${failed} 项失败`)
  ws.close()
  process.exit(failed ? 1 : 0)
}

main().catch((err) => { console.error(err); process.exit(1) }).finally(() => chrome.kill())

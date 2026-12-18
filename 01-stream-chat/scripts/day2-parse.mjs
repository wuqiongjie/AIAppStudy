import 'dotenv/config'

const apiKey = process.env.DEEPSEEK_API_KEY
if (!apiKey) {
  console.error('缺少 DEEPSEEK_API_KEY，请复制 .env.example 为 .env 并填入密钥')
  process.exit(1)
}

const res = await fetch('https://api.deepseek.com/chat/completions', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
  },
  body: JSON.stringify({
    model: 'deepseek-chat',
    messages: [{ role: 'user', content: '你好，请逐字介绍一下 SSE 协议。' }],
    stream: true,
  }),
})

if (!res.ok) {
  console.error('请求失败', res.status, await res.text())
  process.exit(1)
}

const reader = res.body.getReader()
const decoder = new TextDecoder()

let buffer = ''
let frameCount = 0
let charCount = 0

function parseFrame(frame) {
  const line = frame.split('\n').find((l) => l.startsWith('data:'))
  if (!line) return null

  const payload = line.slice(5).trim()
  if (payload === '[DONE]') return { done: true }

  try {
    const json = JSON.parse(payload)
    const delta = json.choices?.[0]?.delta?.content ?? ''
    const finished = json.choices?.[0]?.finish_reason != null
    return { text: delta, finished }
  } catch {
    return null
  }
}

while (true) {
  const { done, value } = await reader.read()
  if (done) break

  buffer += decoder.decode(value, { stream: true })

  const frames = buffer.split('\n\n')
  buffer = frames.pop() ?? ''

  for (const frame of frames) {
    const parsed = parseFrame(frame)
    if (!parsed) continue
    if (parsed.done || parsed.finished) continue

    if (parsed.text) {
      frameCount += 1
      charCount += parsed.text.length
      process.stdout.write(parsed.text)
    }
  }
}

console.log(`\n\n--- 解析完成：${frameCount} 帧 / ${charCount} 字符 ---`)

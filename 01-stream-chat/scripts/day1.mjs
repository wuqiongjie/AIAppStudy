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

while (true) {
  const { done, value } = await reader.read()
  if (done) break
  const chunk = decoder.decode(value, { stream: true })
  process.stdout.write(chunk)
}

console.log('\n\n--- 流结束 ---')

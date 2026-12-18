import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import 'dotenv/config'
import type { IncomingMessage, ServerResponse } from 'node:http'

/**
 * 本地服务端代理：浏览器只请求 /api/chat，密钥只存在于服务端 .env。
 * 这是 Day 4 Next.js route.ts 代理层的前身，概念完全一致。
 */
function chatProxy(): Plugin {
  return {
    name: 'chat-proxy',
    configureServer(server) {
      server.middlewares.use('/api/chat', (req, res) => {
        if (req.method !== 'POST') {
          res.statusCode = 405
          res.end('Method Not Allowed')
          return
        }
        handleChat(req, res).catch((err) => {
          if (!res.headersSent) {
            res.statusCode = 502
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({ error: String(err) }))
          } else {
            res.end()
          }
        })
      })
    },
  }
}

async function handleChat(req: IncomingMessage, res: ServerResponse) {
  const apiKey = process.env.DEEPSEEK_API_KEY
  if (!apiKey) throw new Error('缺少 DEEPSEEK_API_KEY')

  let raw = ''
  for await (const chunk of req) raw += chunk
  const { messages } = JSON.parse(raw)

  // 客户端断开（点停止生成）时同步中止上游请求，避免继续计费
  const controller = new AbortController()
  req.on('close', () => controller.abort())

  const upstream = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model: 'deepseek-chat', messages, stream: true }),
    signal: controller.signal,
  })

  if (!upstream.ok || !upstream.body) {
    throw new Error(`API 请求失败: ${upstream.status} ${await upstream.text()}`)
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
  res.setHeader('Cache-Control', 'no-cache, no-transform')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('X-Accel-Buffering', 'no')

  const reader = upstream.body.getReader()
  const decoder = new TextDecoder()
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    res.write(decoder.decode(value, { stream: true }))
  }
  res.end()
}

export default defineConfig({
  plugins: [react(), chatProxy()],
  server: { host: '0.0.0.0', port: 5173 },
})

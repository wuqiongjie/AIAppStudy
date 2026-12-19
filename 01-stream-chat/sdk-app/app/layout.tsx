import type { Metadata } from 'next'
import './globals.css'
import 'highlight.js/styles/github.css'

export const metadata: Metadata = {
  title: '流式 AI 对话助手 · AI SDK 版',
  description: 'W1 Day3：用 Vercel AI SDK 重写手写 SSE 界面',
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  )
}

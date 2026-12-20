import type { Metadata } from 'next'
import './globals.css'

export const metadata: Metadata = {
  title: '表单 Copilot · AI 生成 UI',
  description: '用自然语言描述需求，AI 生成结构化表单并实时渲染',
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  )
}

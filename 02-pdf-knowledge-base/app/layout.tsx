import type { Metadata } from 'next'
import './globals.css'

export const metadata: Metadata = {
  title: 'PDF 知识库 · 解析分块与向量化',
  description: '项目② W3 Day1：PDF 解析 → 递归分块 → Embedding → 语义相似度自检',
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  )
}

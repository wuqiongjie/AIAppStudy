import type { Metadata } from 'next'
import './globals.css'

export const metadata: Metadata = {
  title: '项目④ 多工具研究 Agent · W5 Day2 → Day3（会话记忆与恢复）',
  description: '三工具 ReAct + SSE 流式 + 会话记忆：显式状态机、跨轮指代消解、历史压缩与工具失败恢复',
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  )
}

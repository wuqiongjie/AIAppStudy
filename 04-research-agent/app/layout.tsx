import type { Metadata } from 'next'
import './globals.css'

export const metadata: Metadata = {
  title: '项目④ 多工具研究 Agent · W5 Day3 → Day4（会话记忆、检查点与人工审批）',
  description: '三工具 ReAct + SSE 流式 + 会话记忆 + HITL 检查点：显式状态机、提示注入防线、人工审批与断点续跑',
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  )
}

'use client'

import { useChat } from '@ai-sdk/react'
import { useEffect, useRef, useState } from 'react'
import type { UIMessage } from 'ai'

const STORAGE_KEY = 'chat:default'

/**
 * 从 localStorage 读取历史消息。
 * 用 try/catch 兜底：隐私模式、存储被禁用、JSON 损坏时都退回空数组。
 */
function loadMessages(): UIMessage[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as UIMessage[]) : []
  } catch {
    return []
  }
}

/**
 * 持久化聊天 hook。
 * - 读：首次渲染即从 localStorage 注入 messages（第一帧就是恢复值）
 * - 写：仅在 status === 'ready' 时落盘，避免流式期间每个 delta 都写
 * - 隔离：key 带会话 id，为将来多会话预留
 */
export function usePersistentChat() {
  // useState 的惰性初始化：组件首次渲染时读取一次，之后不再读
  const [initialMessages] = useState<UIMessage[]>(loadMessages)
  const [hydrated, setHydrated] = useState(false)

  const chat = useChat({
    id: 'default',
    messages: initialMessages,
    onError: (err) => console.error('[chat] 请求失败：', err.message),
  })

  const { messages, status } = chat
  // 用 ref 记录上一轮状态，识别"从流式中回到 ready"的落盘点
  const prevStatus = useRef(status)

  useEffect(() => {
    // 客户端 mount 后标记 hydrate 完成（服务端渲染时不会执行）
    setHydrated(true)
  }, [])

  useEffect(() => {
    const justFinished = prevStatus.current !== 'ready' && status === 'ready'
    prevStatus.current = status

    // 只在生成结束（或中止）回到 ready 的那一刻落盘一次。
    // 流式期间不写，避免每个 text-delta 都触发同步的 localStorage 写入。
    if (hydrated && justFinished) {
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(messages))
      } catch {
        // 存储配额满或禁用时静默失败，不影响聊天
      }
    }
  }, [messages, status, hydrated])

  /** 清空当前会话：同时清内存消息和 localStorage */
  const clearChat = () => {
    try {
      window.localStorage.removeItem(STORAGE_KEY)
    } catch {
      // 忽略存储异常
    }
    window.location.reload()
  }

  return { ...chat, hydrated, clearChat }
}

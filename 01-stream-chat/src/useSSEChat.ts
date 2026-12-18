import { useCallback, useRef, useState } from 'react'

export interface Message {
  id: string
  role: 'user' | 'assistant'
  content: string
}

export interface TokenUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

const REVEAL_RATE = 180 // 每秒上屏字符数：把服务端不均匀的块平滑成匀速打字机

const uid = () => crypto.randomUUID()

interface RevealState {
  text: string // 服务端累计收到的完整文本
  revealed: number // 已经上屏的字符数
  acc: number // 时间累加器（字符的小数部分）
  last: number
  done: boolean
  raf: number
}

/**
 * 手写 SSE 流式对话 Hook。
 * 关键点：
 * 1. 浏览器端手写解析 \n\n 分帧 + data: 前缀 + [DONE] 结束条件
 * 2. 服务端按 token 块推送（块大小不均），用 requestAnimationFrame 匀速上屏，避免视觉抖动
 * 3. AbortController 支持「停止生成」，同时中止浏览器与服务端两条链路
 */
export function useSSEChat() {
  const [messages, setMessages] = useState<Message[]>([])
  const [input, setInput] = useState('')
  const [isLoading, setIsLoading] = useState(false)
  const [usage, setUsage] = useState<TokenUsage | null>(null)
  const abortRef = useRef<AbortController | null>(null)

  const updateAssistant = useCallback((id: string, content: string) => {
    setMessages((prev) => prev.map((m) => (m.id === id ? { ...m, content } : m)))
  }, [])

  const send = useCallback(async () => {
    const text = input.trim()
    if (!text || isLoading) return

    const userMsg: Message = { id: uid(), role: 'user', content: text }
    const assistantId = uid()
    const history = [...messages, userMsg].map(({ role, content }) => ({ role, content }))

    setMessages((prev) => [...prev, userMsg, { id: assistantId, role: 'assistant', content: '' }])
    setInput('')
    setIsLoading(true)
    setUsage(null)

    const controller = new AbortController()
    abortRef.current = controller

    const state: RevealState = {
      text: '',
      revealed: 0,
      acc: 0,
      last: performance.now(),
      done: false,
      raf: 0,
    }

    // 平滑渲染循环：按固定速率把 text 逐字「漏」到界面上
    const reveal = () => {
      const now = performance.now()
      state.acc += ((now - state.last) / 1000) * REVEAL_RATE
      state.last = now

      const step = Math.floor(state.acc)
      if (step > 0) {
        state.acc -= step
        state.revealed = Math.min(state.revealed + step, state.text.length)
        updateAssistant(assistantId, state.text.slice(0, state.revealed))
      }

      if (state.done && state.revealed >= state.text.length) {
        updateAssistant(assistantId, state.text) // 收尾：确保完整文本落盘
        return
      }
      state.raf = requestAnimationFrame(reveal)
    }
    state.raf = requestAnimationFrame(reveal)

    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: history }),
        signal: controller.signal,
      })
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)

      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''

      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        buffer += decoder.decode(value, { stream: true })
        const frames = buffer.split('\n\n')
        buffer = frames.pop() ?? '' // 残帧留到下一批

        for (const frame of frames) {
          const line = frame.split('\n').find((l) => l.startsWith('data:'))
          if (!line) continue
          const payload = line.slice(5).trim()
          if (payload === '[DONE]') continue
          try {
            const json = JSON.parse(payload)
            const delta = json.choices?.[0]?.delta?.content ?? ''
            if (delta) state.text += delta

            // 末帧 content 为空，但 usage 在此帧——单独采集，不要被 content 判断跳过
            if (json.usage) {
              setUsage({
                promptTokens: json.usage.prompt_tokens ?? 0,
                completionTokens: json.usage.completion_tokens ?? 0,
                totalTokens: json.usage.total_tokens ?? 0,
              })
            }
          } catch {
            // 忽略非法帧（如心跳），不中断整条流
          }
        }
      }
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        updateAssistant(assistantId, state.text || `请求失败：${String(err)}`)
      }
    } finally {
      state.done = true
      setIsLoading(false)
      abortRef.current = null
    }
  }, [input, isLoading, messages, updateAssistant])

  const stop = useCallback(() => {
    abortRef.current?.abort()
  }, [])

  return { messages, input, setInput, send, stop, isLoading, usage }
}

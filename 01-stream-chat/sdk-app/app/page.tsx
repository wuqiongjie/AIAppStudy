'use client'

import { useChat } from '@ai-sdk/react'
import { useEffect, useRef, useState } from 'react'

export default function Page() {
  // v5+ 起 hook 不再管理输入状态，输入框由组件自己持有
  const [input, setInput] = useState('')
  const [stopped, setStopped] = useState(false)
  // onError 做兜底：服务端已把错误映射成中文，这里只记录便于排查
  const { messages, sendMessage, status, stop, error, regenerate } = useChat({
    onError: (err) => console.error('[chat] 请求失败：', err.message),
  })
  const bottomRef = useRef<HTMLDivElement>(null)

  const isBusy = status === 'submitted' || status === 'streaming'

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages])

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    const text = input.trim()
    if (!text || isBusy) return
    setStopped(false)
    void sendMessage({ text }) // 核心：一行替代手写 fetch + 分帧 + 平滑队列
    setInput('')
  }

  return (
    <div className="app">
      <header className="header">
        <h1>流式 AI 对话助手</h1>
        <span className="tag">W1 · Day3 AI SDK 版</span>
      </header>

      <main className="chat">
        {messages.length === 0 ? (
          <div className="empty">
            <p>输入一句话，观察字符如何逐字上屏</p>
            <p className="hint">流式、状态、中止全部由 useChat 接管</p>
          </div>
        ) : (
          messages.map((m) => (
            <div key={m.id} className={`message ${m.role}`}>
              <div className="bubble">
                {/* v5+ 消息内容是 parts 数组，文本在 type==='text' 的 part 里 */}
                {m.parts.map((part, i) =>
                  part.type === 'text' ? (
                    <span key={i}>
                      {part.text}
                      {m.role === 'assistant' && isBusy && i === m.parts.length - 1 && (
                        <span className="cursor" />
                      )}
                    </span>
                  ) : null,
                )}
              </div>
            </div>
          ))
        )}

        {error && (
          <div className="error">
            请求失败：{error.message}
            <button type="button" onClick={() => void regenerate()}>
              重试
            </button>
          </div>
        )}
        <div ref={bottomRef} />
      </main>

      <form className="composer" onSubmit={handleSubmit}>
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="发一条消息…"
          disabled={isBusy}
          aria-label="消息输入"
        />
        {isBusy ? (
          <button
            type="button"
            className="stop"
            onClick={() => {
              stop()
              setStopped(true)
            }}
          >
            停止生成
          </button>
        ) : (
          <button type="submit" disabled={!input.trim()}>
            发送
          </button>
        )}
      </form>
      <div className="status">
        status: {status}
        {stopped && !isBusy && !error ? ' · 已停止生成' : ''}
      </div>
    </div>
  )
}

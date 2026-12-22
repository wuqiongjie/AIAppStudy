'use client'

import { useEffect, useRef, useState } from 'react'
import { usePersistentChat } from './usePersistentChat'
import MarkdownOrText from './MarkdownOrText'
import ReasoningFold from './ReasoningFold'
import { reasoningOf, textOf } from './messageParts'

export default function Page() {
  // v5+ 起 hook 不再管理输入状态，输入框由组件自己持有
  const [input, setInput] = useState('')
  const [stopped, setStopped] = useState(false)
  const [model, setModel] = useState('加载中…')
  const { messages, sendMessage, status, stop, error, regenerate, hydrated, clearChat } =
    usePersistentChat()
  const bottomRef = useRef<HTMLDivElement>(null)

  const isBusy = status === 'submitted' || status === 'streaming'

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages])

  // 读取服务端当前模型配置，验证「换模型只改一行配置」肉眼可见
  useEffect(() => {
    fetch('/api/chat')
      .then((res) => (res.ok ? res.json() : Promise.reject()))
      .then((data: { model: string }) => setModel(data.model))
      .catch(() => setModel('未知'))
  }, [])

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    const text = input.trim()
    if (!text || isBusy) return
    setStopped(false)
    void sendMessage({ text })
    setInput('')
  }

  return (
    <div className="app">
      <header className="header">
        <h1>流式 AI 对话助手</h1>
        <div className="header-actions">
          <span className="tag" title="服务端当前使用的模型，由 AI_MODEL 配置">模型：{model}</span>
          <button type="button" className="clear" onClick={clearChat} title="清空历史并重新开始">
            清空
          </button>
        </div>
      </header>

      <main className="chat">
        {!hydrated ? (
          <div className="empty">
            <p>正在恢复历史会话…</p>
          </div>
        ) : messages.length === 0 ? (
          <div className="empty">
            <p>输入一句话，观察字符如何逐字上屏</p>
            <p className="hint">刷新页面后历史记录不会丢失</p>
          </div>
        ) : (
          messages.map((m, idx) => {
            const text = textOf(m)
            // 推理增量单独取，与回答正文分离；普通模型无 reasoning part，返回空不影响原行为。
            const reasoning = m.role === 'assistant' ? reasoningOf(m) : { text: '', streaming: false }
            // 正在生成的最后一条 assistant 消息：流式期间按纯文本显示，避免半截 Markdown 语法导致布局跳动
            const isStreaming =
              m.role === 'assistant' && isBusy && idx === messages.length - 1
            return (
              <div key={m.id} className={`message ${m.role}`}>
                <div className="message-stack">
                {reasoning.text && (
                  <ReasoningFold text={reasoning.text} streaming={reasoning.streaming} />
                )}
                <div className="bubble">
                  {isStreaming ? (
                    <span className="plain-text">
                      {text}
                      <span className="cursor" />
                    </span>
                  ) : m.role === 'assistant' ? (
                    <MarkdownOrText content={text} />
                  ) : (
                    <span className="plain-text">{text}</span>
                  )}
                </div>
                </div>
              </div>
            )
          })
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
        {' · 历史已持久化'}
      </div>
    </div>
  )
}

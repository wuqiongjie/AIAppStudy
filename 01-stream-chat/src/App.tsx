import { useEffect, useRef } from 'react'
import { useSSEChat } from './useSSEChat'

export default function App() {
  const { messages, input, setInput, send, stop, isLoading, usage } = useSSEChat()
  const bottomRef = useRef<HTMLDivElement>(null)

  // 新消息或文本增长时自动滚动到底部
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages])

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    void send()
  }

  return (
    <div className="app">
      <header className="header">
        <h1>流式 AI 对话助手</h1>
        <span className="tag">W1 · Day2 手写 SSE 解析</span>
      </header>

      <main className="chat">
        {messages.length === 0 ? (
          <div className="empty">
            <p>输入一句话，观察字符如何逐字上屏</p>
            <p className="hint">请求经本地代理转发，密钥不会出现在浏览器</p>
          </div>
        ) : (
          messages.map((m) => (
            <div key={m.id} className={`message ${m.role}`}>
              <div className="bubble">{m.content || (isLoading ? <span className="cursor" /> : '')}</div>
            </div>
          ))
        )}
        <div ref={bottomRef} />
      </main>

      {usage && (
        <div className="usage">
          Tokens：输入 {usage.promptTokens} · 输出 {usage.completionTokens} · 合计 {usage.totalTokens}
        </div>
      )}

      <form className="composer" onSubmit={handleSubmit}>
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="发一条消息…"
          disabled={isLoading}
          aria-label="消息输入"
        />
        {isLoading ? (
          <button type="button" className="stop" onClick={stop}>
            停止生成
          </button>
        ) : (
          <button type="submit" disabled={!input.trim()}>
            发送
          </button>
        )}
      </form>
    </div>
  )
}

'use client'

import { useMemo } from 'react'
import { hasMarkdown } from './hasMarkdown'
import MarkdownMessage from './MarkdownMessage'

type Props = {
  content: string
}

/**
 * 按需渲染：含 Markdown 结构才走 MarkdownMessage，否则按纯文本显示。
 * 检测用 useMemo 按 content 缓存，避免每次渲染重复解析 AST。
 */
export default function MarkdownOrText({ content }: Props) {
  const isMarkdown = useMemo(() => hasMarkdown(content), [content])

  return isMarkdown ? <MarkdownMessage content={content} /> : <span className="plain-text">{content}</span>
}

import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import { visit, EXIT } from 'unist-util-visit'
import type { Root } from 'mdast'

// 解析器插件必须与 MarkdownMessage 的渲染插件一致，否则 GFM 语法（表格/删除线/任务列表）无法被识别
const processor = unified().use(remarkParse).use(remarkGfm)

// 任何纯文本都会产生这三类基础节点，不算 Markdown 结构
const BASE_TYPES = new Set(['root', 'paragraph', 'text'])

/**
 * 判断文本是否包含真正的 Markdown 结构。
 * 与渲染器用同一套 remark 解析器，判定结果和实际渲染一致。
 */
export function hasMarkdown(text: string): boolean {
  if (!text) return false
  const tree = processor.parse(text) as Root
  let found = false
  visit(tree, (node) => {
    if (!BASE_TYPES.has(node.type)) {
      found = true
      return EXIT
    }
  })
  return found
}

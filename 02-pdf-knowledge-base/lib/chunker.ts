import type { Chunk, ChunkOptions, ChunkStats, PageText } from './types'

/** 由粗到细的分隔符：优先在段落/句边界断开，最后才按字符硬切 */
const SEPARATORS = ['\n\n', '\n', '。', '；', '！', '？', '，', '、', ' ', '']

export const DEFAULT_CHUNK_OPTIONS: ChunkOptions = { size: 320, overlap: 48 }

export function validateChunkOptions(input: Partial<ChunkOptions>): ChunkOptions {
  const size = input.size ?? DEFAULT_CHUNK_OPTIONS.size
  const overlap = input.overlap ?? DEFAULT_CHUNK_OPTIONS.overlap
  if (!Number.isInteger(size) || size < 80 || size > 2000) {
    throw new Error('size 须为 80–2000 之间的整数')
  }
  if (!Number.isInteger(overlap) || overlap < 0 || overlap > Math.floor(size / 2)) {
    throw new Error('overlap 须为 0 到 size/2 之间的整数')
  }
  return { size, overlap }
}

function splitRecursive(text: string, size: number, level: number): string[] {
  if (text.length <= size) return [text]
  const sep = SEPARATORS[level]
  if (sep === '') {
    const out: string[] = []
    for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size))
    return out
  }
  const parts = text.split(sep)
  const out: string[] = []
  for (let i = 0; i < parts.length; i++) {
    const piece = i < parts.length - 1 ? parts[i] + sep : parts[i]
    if (!piece) continue
    if (piece.length <= size) out.push(piece)
    else out.push(...splitRecursive(piece, size, level + 1))
  }
  return out
}

function buildUnits(text: string, size: number): string[] {
  return splitRecursive(text.trim(), size, 0)
    .map((u) => u.trim())
    .filter(Boolean)
}

/** 从上一个块尾部取重叠内容，尽量落在标点/空格边界 */
function overlapTail(text: string, overlap: number): string {
  if (overlap <= 0) return ''
  if (text.length <= overlap) return text
  const tail = text.slice(-overlap)
  for (const boundary of ['。', '；', '！', '？', '\n', '，', ' ']) {
    const idx = tail.indexOf(boundary)
    if (idx >= 0 && idx <= overlap * 0.6) return tail.slice(idx + 1).trimStart()
  }
  return tail
}

/**
 * 逐页递归分块 + 尾部重叠。
 * 关键取舍：块不跨页，保证每块 page 字段精确可引用；短页尾块若与前块可合并则合并，避免碎片。
 */
export function chunkPages(
  pages: PageText[],
  options: ChunkOptions,
  docId: string,
  docName = docId,
): { chunks: Chunk[]; stats: ChunkStats } {
  const t0 = Date.now()
  const { size, overlap } = options
  const effectiveOverlap = Math.min(overlap, Math.floor(size / 3))
  const chunks: Chunk[] = []

  for (const { page, text } of pages) {
    if (!text) continue
    const units = buildUnits(text, size)
    const pageChunks: string[] = []
    let buf = ''

    for (const unit of units) {
      if (buf && buf.length + unit.length > size) {
        pageChunks.push(buf)
        let tail = overlapTail(buf, effectiveOverlap)
        if (tail.length + unit.length > size) tail = tail.slice(-Math.max(0, size - unit.length))
        buf = tail + unit
      } else {
        buf += unit
      }
    }
    if (buf.trim()) pageChunks.push(buf)

    // 合并同页过短的尾块
    const merged: string[] = []
    for (const c of pageChunks) {
      const prev = merged[merged.length - 1]
      if (prev && prev.length + c.length <= size && c.length < size * 0.25) {
        merged[merged.length - 1] = prev + c
      } else {
        merged.push(c)
      }
    }

    merged.forEach((chunkText, i) => {
      const content = chunkText.trim()
      if (!content) return
      chunks.push({
        id: `${docId}:p${page}-c${i}`,
        docId,
        docName,
        index: chunks.length,
        page,
        text: content,
        chars: content.length,
      })
    })
  }

  const lengths = chunks.map((c) => c.chars)
  const total = lengths.reduce((a, b) => a + b, 0)
  return {
    chunks,
    stats: {
      ...options,
      count: chunks.length,
      minChars: lengths.length ? Math.min(...lengths) : 0,
      maxChars: lengths.length ? Math.max(...lengths) : 0,
      avgChars: lengths.length ? Math.round(total / lengths.length) : 0,
      chunkMs: Date.now() - t0,
    },
  }
}

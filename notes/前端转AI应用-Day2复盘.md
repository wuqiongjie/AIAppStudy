# 前端转 AI 应用：Day 2 复盘 — 手写 SSE 解析

> 日期：2026-12-18（周五）。对应 `前端转AI应用-W1每日详细计划.md` Day 2。
> 过关状态：**解析层通过**（终端从原始帧还原出完整文本）；打字机界面待下一步接入 React。

---

## 一、实测数据

- 脚本：`01-stream-chat/scripts/day2-parse.mjs`（`npm run day2`）
- 结果：2528 帧 / 5273 字符，平均约 **2.08 字符/帧**
- 结论：服务端按 token 块推送，块大小不均（1 字、2 字、Markdown 符号各占一块）。前端若直接逐帧渲染，视觉上是"忽快忽慢"而非匀速打字机，需自行做平滑。

---

## 二、解析器四个关键实现点

1. **流式解码**：`decoder.decode(value, { stream: true })`。中文是 UTF-8 多字节，一个汉字可能被切断在两个 chunk 之间；不开 `stream: true` 会出现乱码。
2. **缓冲与切帧**：`buffer += 解码文本` → `buffer.split('\n\n')` → `frames.pop()` 把最后一段（可能是不完整帧）留回 buffer，等下一批字节。
3. **去前缀与解析**：每行找 `data:` 开头，`slice(5).trim()` 取负载，`JSON.parse` 后读 `choices[0].delta.content`。
4. **双重结束条件**：负载为 `[DONE]` 或某帧 `finish_reason != null` 都视为流结束，避免漏判。

---

## 三、完整解析流程

```text
reader.read() → TextDecoder(stream:true) → buffer 累积
     → split('\n\n') → 逐帧去 data: 前缀 → JSON.parse
     → delta.content 追加输出
     ↳ 残帧留在 buffer，等待下一批字节
```

---

## 四、踩坑记录

- `frames.pop()` 不可省略：直接对每批字节 `split` 会丢掉跨批次的半帧。
- `JSON.parse` 必须包 `try/catch`：网络异常或服务端心跳帧可能不是合法 JSON。
- 不要假定 `delta.content` 一定存在：`finish_reason` 帧的 `delta` 通常为空对象。

---

## 五、下一步（Day 2 剩余）

- [ ] 用 React 把解析结果渲染成打字机界面（state 追加 + 自动滚动）
- [ ] 加平滑策略：按固定间隔消费缓冲区，避免服务端块大小不均造成视觉抖动
- [ ] 接入中止按钮（`AbortController`），为 Day 4 的停止生成做准备

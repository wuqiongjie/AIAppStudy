# 前端转 AI 应用：Day 3 复盘 — Vercel AI SDK 重写对话界面

> 日期：2026-12-19（周六）。对应 `前端转AI应用-W1每日详细计划.md` Day 3。
> 过关状态：**全部通过**。构建通过、端到端流式跑通、密钥未泄露。
> 目录：`01-stream-chat/sdk-app/`（与 Day2 手写版 `src/` 并存，便于对比）。

---

## 一、最重要的认知：计划代码已过时

W1 计划写于 AI SDK v3/v4 时代（2025 年初），当前最新稳定版是 **AI SDK 7**（2026-06 发布，Node 22+ / 仅 ESM）。v5 起 API 结构性重构，**照抄计划里的代码一行都跑不起来**。本机实测版本：

| 包 | 版本 | 说明 |
|---|---|---|
| ai | 7.1.15 | 核心包，Node ≥22 |
| @ai-sdk/react | 4.0.211 | UI Hook（从 `ai/react` 拆出） |
| @ai-sdk/openai-compatible | 3.0.109 | 兼容端点 provider |
| next | 16.5.3 | App Router |

---

## 二、新旧 API 对照表（核心知识点）

| 环节 | 旧写法 v3/v4 | 当前写法 v7 |
|---|---|---|
| useChat 导入 | `ai/react` | `@ai-sdk/react` |
| 输入状态 | hook 内管 `input`/`handleInputChange` | 自己 `useState`，`sendMessage({text})` |
| 发送消息 | `handleSubmit(e)` | `sendMessage({ text })` |
| 消息内容 | `message.content` 字符串 | `message.parts[]`，取 `part.type==='text'` 的 `part.text` |
| 加载状态 | `isLoading: boolean` | `status: 'ready'\|'submitted'\|'streaming'\|'error'` |
| 停止生成 | `stop()` | `stop()`（保留，内部由 transport 接管） |
| 服务端返回 | `result.toDataStreamResponse()` | `createUIMessageStreamResponse({stream})`，v7 已移除 `toUIMessageStreamResponse()` |
| 消息传模型 | 直接传 `messages` | `await convertToModelMessages(messages)` |
| Provider | `createOpenAI({baseURL})` | `createOpenAICompatible({name, baseURL, includeUsage})` |

**为什么要变**：UIMessage（给界面，带 parts，可含文本/图片/工具调用）与 ModelMessage（给模型，纯内容）是两种结构，必须显式转换；hook 不再绑死输入框，适配语音/多模态 UI。

---

## 三、v7 服务端三段式写法（踩坑重点）

`streamText` 结果对象上**没有** `toUIMessageStreamResponse()`（v7 已移除）。正确链路是顶层函数三段拼接：

```ts
const result = streamText({ model, messages: await convertToModelMessages(messages) })
return createUIMessageStreamResponse({
  stream: toUIMessageStream({ stream: result.fullStream }), // 注意：必须传 { stream } 对象
})
```

**踩坑**：`toUIMessageStream(result.fullStream)` 直接传流会报 TS2345——它要的是 `{ stream: ReadableStream, tools? }` 对象参数。是 TypeScript 编译阶段抓出来的，不是运行时。

---

## 四、UI 消息流格式对比（实测）

Day2 手写版是厂商原生 SSE：
```
data: {"choices":[{"delta":{"content":"SS"}}]}
```

Day3 SDK 版是归一化后的 UI 消息流：
```
data: {"type":"start"}
data: {"type":"start-step"}
data: {"type":"text-start","id":"txt-0"}
data: {"type":"text-delta","id":"txt-0","delta":"SS"}
data: {"type":"text-end","id":"txt-0"}
data: {"type":"finish-step"}
data: {"type":"finish","finishReason":"stop"}
data: [DONE]
```

关键差异：SDK 把厂商协议归一化成自己的事件协议（`type` 字段区分 start/text-delta/finish），前端 `useChat` 直接消费，无需自己分帧、去前缀、JSON.parse、处理 `[DONE]`。这正是 Day2 手写的四件事被封装掉的部分。

---

## 五、代码量对比（封装价值量化）

| 版本 | 核心文件 | 行数 |
|---|---|---|
| Day2 手写 | `useSSEChat.ts` + `App.tsx` + `vite.config.ts` | 152 + 91 + 54 ≈ 297 |
| Day3 SDK | `page.tsx` + `route.ts` | 91 + 33 = 124 |

- 手写版光解析器（分帧/解码/平滑队列/中止）就 152 行；SDK 版这部分**归零**，由 `useChat` 全托管。
- 抽象掉的不只是代码量，更是**正确性风险**：跨批半帧、UTF-8 切断、usage 漏采、中止链路，这些 Day2 踩过的坑 SDK 内部统一处理。

---

## 六、验证结果

- `npm run build`：Turbopack 编译通过，TypeScript 通过，路由 `ƒ /api/chat` 动态渲染。
- `GET /`：200，页面含「Day3 AI SDK 版」标识。
- `POST /api/chat`：UI 消息流逐块返回，text-start/delta/end + finish 齐全，未发现密钥泄露。
- 密钥：`sdk-app/.env.local` 已被 `.gitignore` 的 `.env*` 规则忽略。

---

## 七、下一步（Day 4 预告）

- 密钥安全、错误态、超时/限流处理（Day2/Day3 已提前做了一部分中止与错误态）
- 会话持久化（localStorage + `initialMessages`）、Markdown 渲染（`react-markdown`）留到 Day 5
- 部署上线写 README 留到 Day 6

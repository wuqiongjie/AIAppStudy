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

## 五、完整对话逻辑流程（一次往返、两次转换）

> 一条消息走一次往返、两次转换：去程把界面消息转成模型消息，回程把模型原生流转成界面事件流。

![新版对话链路图](./Day3-新版对话链路图.svg)

蓝色节点是浏览器端，青色节点是服务端。逐段拆解如下。

### 去程：消息上行（浏览器 → 服务端）

**第 1 步 · `sendMessage({ text })`**（`page.tsx`）
调用后发生两件事，即**乐观更新**：`useChat` 立即把用户消息加进 `messages`，同时插入一条内容为空的 assistant 消息占位，界面马上显示输入——不等服务端响应。随后 `status` 从 `ready` 变为 `submitted`。这里不再有 `handleSubmit` 与内部 input 管理，输入框由组件自己的 `useState` 持有。

**第 2 步 · 转换① `convertToModelMessages`**（`route.ts`）
请求体传的是 `UIMessage[]`，正文在 `parts[]` 结构化数组里（`text`/`reasoning`/`file`/工具调用）。模型只认简单的 `role + content`，这一步把 parts 拍平成模型能理解的格式。**即便只用纯文本也必须走这道转换**——它为多模态与工具调用服务，SDK 为通用性保留这层抽象。

**第 3 步 · `streamText`**
用 `createOpenAICompatible` 连 DeepSeek 兼容端点发起流请求，拿到**厂商原生 SSE**：`data: {"choices":[{"delta":{"content":"SS"}}]}`。

### 回程：流下行（服务端 → 浏览器）

**第 4 步 · 转换② `toUIMessageStream` + `createUIMessageStreamResponse`**
全链路最关键一环。`toUIMessageStream` 把厂商原生 SSE **归一化**成 SDK 事件协议（start / text-start / text-delta / text-end / finish），`createUIMessageStreamResponse` 再包装成 HTTP 响应返回。这正是 Day2 手写版最耗时的部分（分帧、去前缀、JSON.parse、`[DONE]` 判断、UTF-8 解码），SDK 整体封装掉——这是"封装价值"的真正落点，而非单纯少写几行。

**第 5 步 · `useChat` 消费 + React 上屏**
浏览器端 transport 解析事件流，把每个 `text-delta` 的 `delta` 追加到占位的 assistant 消息 `parts` 里，触发 React 重渲染。对应 `page.tsx`：遍历 `m.parts`，取 `part.type === 'text'` 的 `part.text`。

### 贯穿全程的状态机

`status` 取代旧的布尔 `isLoading`，区分了"已发出但未收到首字节"与"正在接收"：

| 状态 | 含义 | 界面表现 |
|---|---|---|
| `ready` | 空闲 | 显示发送按钮 |
| `submitted` | 请求已发出，等首字节 | 禁用输入，显示停止按钮 |
| `streaming` | 正在接收增量 | 光标闪烁，文字滚动增长 |
| `error` | 请求失败 | 显示错误 + 重试按钮 |

`stop()` 中止 transport 请求链路，对应 Day2 手写版的 `AbortController`。

**关键认知**：五步里有两次格式转换，方向相反、互不对称——去程是「结构化 UI 消息 → 扁平模型消息」，回程是「厂商原生流 → SDK 标准事件流」。理解这两次转换就理解了新版对话逻辑的全部，其余都是 SDK 封装的管道。

---

## 六、"代理"辨析：没有代理配置，但有服务端中转

> 开发模式下**没有**传统代理配置（`next.config.mjs` 是空的 `{}`），但请求**确实**经过服务端中转——靠 `app/api/chat/route.ts` 这个 Route Handler 在服务端直连 DeepSeek。

![代理与服务端中转对比图](./Day3-代理与服务端中转对比图.svg)

### 1. "代理"的两层含义

| 类型 | 本质 | 生效范围 | 本项目 |
|---|---|---|---|
| 开发服务器代理 | 配置层：`server.proxy` / `rewrites` | 仅 dev，解决跨域 | **否**（`next.config.mjs` 为空） |
| 服务端中转层 | 应用代码：Route Handler / Serverless | dev + 生产 | **是**（`app/api/chat/route.ts`） |

若"代理"指前者，本项目没有；若指"浏览器不直连 DeepSeek、中间隔一层"，则有，这一层是 `route.ts`。

### 2. 三处代码证据

- `next.config.mjs`：仅 `const nextConfig = {}`，无 `rewrites` / `proxy`。
- `page.tsx`：`useChat()` 无参数，默认请求同源相对路径 `/api/chat`，是 Next.js 自己的路由，非外部代理目标。
- `route.ts`：`createOpenAICompatible` 用 `process.env.DEEPSEEK_API_KEY` + `baseURL: 'https://api.deepseek.com'`，在**服务端**发起直连。密钥只在服务端，浏览器拿不到。

### 3. 为什么必须用服务端中转而非代理配置

浏览器不能直达 DeepSeek，两个硬约束：

- **跨域**：DeepSeek 不会给任意来源的浏览器请求放行 CORS；
- **密钥安全**：`Authorization: Bearer sk-...` 一旦下发到浏览器等于公开密钥。

`rewrites` 式代理只能改写目标 URL，无法注入密钥（除非再叠 middleware），更无法完成 UIMessage → ModelMessage 转换。SDK 场景下 Route Handler 是唯一合理形态。

### 4. 与 Day2 的关键差异

Day2 的 Vite 中间件是 `configureServer` 里挂的插件，**仅 dev 生效**——生产要另写 Serverless route。Next.js 的 `route.ts` 是文件系统路由，**dev 下由 dev server 托管、生产下打包成 Serverless Function**，一份代码两端通用。这正是 Day2 复盘里"Vite 代理是 route.ts 前身"的含义：概念一致，实现从临时中间件升级为正式路由。

### 5. 可验证的观察点

DevTools Network 里发消息，请求目标是 `localhost:3000/api/chat`，响应是 SSE 流；`api.deepseek.com` 的请求**不出现在浏览器网络面板**——它发生在服务端进程里。这是判断"是否走中转"最直接的证据。

---

## 七、代码量对比（封装价值量化）

| 版本 | 核心文件 | 行数 |
|---|---|---|
| Day2 手写 | `useSSEChat.ts` + `App.tsx` + `vite.config.ts` | 152 + 91 + 54 ≈ 297 |
| Day3 SDK | `page.tsx` + `route.ts` | 91 + 33 = 124 |

- 手写版光解析器（分帧/解码/平滑队列/中止）就 152 行；SDK 版这部分**归零**，由 `useChat` 全托管。
- 抽象掉的不只是代码量，更是**正确性风险**：跨批半帧、UTF-8 切断、usage 漏采、中止链路，这些 Day2 踩过的坑 SDK 内部统一处理。

---

## 八、验证结果

- `npm run build`：Turbopack 编译通过，TypeScript 通过，路由 `ƒ /api/chat` 动态渲染。
- `GET /`：200，页面含「Day3 AI SDK 版」标识。
- `POST /api/chat`：UI 消息流逐块返回，text-start/delta/end + finish 齐全，未发现密钥泄露。
- 密钥：`sdk-app/.env.local` 已被 `.gitignore` 的 `.env*` 规则忽略。

---

## 九、下一步（Day 4 预告）

- 密钥安全、错误态、超时/限流处理（Day2/Day3 已提前做了一部分中止与错误态）
- 会话持久化（localStorage + `initialMessages`）、Markdown 渲染（`react-markdown`）留到 Day 5
- 部署上线写 README 留到 Day 6

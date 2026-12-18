# 前端转 AI 应用：W1 每日详细计划（链路打通）

> 日期：2026-12-16。对应 `前端转AI应用-全职6周时间规划.md` 的 W1。
> 学习目录：`E:\AIAppStudy\01-stream-chat\`

---

## 总目标

跑通一条最薄的完整链路：**浏览器输入 → 服务端代理 → 模型流式返回 → 前端打字机渲染 → 历史记录不丢**。

本周不追求功能多，追求每个环节亲手调过、知道哪里会出错。核心是 **API + SSE + Prompt 结构 + 密钥安全** 四个高频点，一次练齐。

---

## 每日固定节奏

| 时段 | 时长 | 内容 |
|---|---|---|
| 09:30–11:30 | 2h | 当天主题输入：读官方文档，边读边试 |
| 11:30–12:00 | 0.5h | 记笔记：结论与踩坑写进 `notes/` |
| 14:00–16:30 | 2.5h | 项目实操：写代码，跑出可演示结果 |
| 16:30–17:00 | 0.5h | 收尾：git commit、更新 README、列明日待办 |

---

## 六天逐日安排

| Day | 上午学什么 | 下午写什么代码 | 过关点 |
|---|---|---|---|
| 1 | 申请 API Key、看兼容接口文档、环境变量 | Node 脚本裸调 API，终端打印流式 token | 能收到逐字返回的字符 |
| 2 | SSE 协议、ReadableStream、打字机原理 | 手写 SSE 解析 + React 打字机界面 | 字符逐字上屏，不卡不死 |
| 3 | Vercel AI SDK 的 useChat / streamText | 用 SDK 重写 Day 2 界面 | 代码量大幅减少，效果一致 |
| 4 | 密钥安全、服务端代理、中止请求 | 写 route.ts 代理层，加中止与错误态 | 前端看不到密钥，能点「停止生成」 |
| 5 | 会话持久化、Markdown 渲染 | localStorage 存历史 + react-markdown | 刷新页面历史不丢，代码块高亮 |
| 6 | 部署流程、README 写法 | 自测 + 部署上线 + 写项目 README | 有一个能被别人访问的链接 |

周日留白：补进度、整理笔记、休息，不排新内容。

---

## 代码骨架

### Day 1：裸调流式接口（先在终端跑通，不碰 UI）

安装：`npm i dotenv`，在项目根建 `.env` 写入 `DEEPSEEK_API_KEY=你的密钥`（.env 加入 .gitignore）。

```ts
import 'dotenv/config'

const res = await fetch('https://api.deepseek.com/chat/completions', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}`,
  },
  body: JSON.stringify({
    model: 'deepseek-chat',
    messages: [{ role: 'user', content: '你好' }],
    stream: true,
  }),
})

const reader = res.body!.getReader()
const decoder = new TextDecoder()
while (true) {
  const { done, value } = await reader.read()
  if (done) break
  console.log(decoder.decode(value))  // 逐块打印，观察 SSE 数据帧格式
}
```

过关点：终端能看到逐字输出。**此时留意数据帧形如 `data: {...}\n\n`，这是 Day 2 手动解析的对象。**

### Day 2：手写 SSE 解析 + 打字机界面（理解原理）

前端用 `fetch` + `ReadableStream` 读流，按 `\n\n` 切帧、去掉 `data: ` 前缀、解析 JSON 取 `choices[0].delta.content`，追加到 state。React 用 state 数组逐字渲染。Day 2 结束后你应该能说清「SSE 帧长什么样、为什么要按 `\n\n` 切」。

### Day 3：换 Vercel AI SDK（体会封装价值）

安装：`npm i ai @ai-sdk/openai`

```ts
// app/api/chat/route.ts
import { streamText } from 'ai'
import { createOpenAI } from '@ai-sdk/openai'

const ds = createOpenAI({
  baseURL: 'https://api.deepseek.com',
  apiKey: process.env.DEEPSEEK_API_KEY,
})

export async function POST(req: Request) {
  const { messages } = await req.json()
  const result = streamText({ model: ds('deepseek-chat'), messages })
  return result.toDataStreamResponse()
}
```

```tsx
// app/page.tsx（客户端组件）
'use client'
import { useChat } from 'ai/react'

export default function Page() {
  const { messages, input, handleInputChange, handleSubmit, isLoading, stop } = useChat({
    api: '/api/chat',
  })
  // 渲染 messages，底部表单绑定 handleSubmit，加载时显示 stop 按钮
}
```

对比 Day 2 手写版本，体会框架替你处理了流式、状态、错误。

### Day 4：密钥安全 + 中止 + 错误态

- 密钥只留在服务端 `.env`，通过 `route.ts` 代理，前端请求只发到 `/api/chat`
- `stop()` 实现「停止生成」按钮
- 处理超时、网络错误、模型限流，界面给出明确错误提示
- `.env` 必须加入 `.gitignore`

### Day 5：持久化 + Markdown 渲染

- `localStorage` 存 `messages`，初始化时传给 `useChat` 的 `initialMessages`，实现刷新不丢
- `react-markdown` + `remark-gfm` 渲染回答，`rehype-highlight` 做代码块高亮
- 每日对话可按 session 分组（进阶）

### Day 6：自测 + 部署

自测清单：
- [ ] 打字机逐字输出流畅
- [ ] 中止按钮有效
- [ ] 刷新后历史记录保留
- [ ] Markdown 与代码块渲染正常
- [ ] 前端源码中搜不到密钥
- [ ] 错误态有提示

部署到 Vercel，写 README（项目目标、技术栈、运行方式、截图），更新 E 盘目录 `01-stream-chat/README.md`。

---

## W1 验收标准

打字机效果 + 历史记录 + 中止请求 + 刷新不丢 + 部署可访问链接。

---

## 参考

- Vercel AI SDK 文档：https://sdk.vercel.ai/docs
- DeepSeek OpenAI 兼容接口文档
- MDN：Server-sent events / ReadableStream

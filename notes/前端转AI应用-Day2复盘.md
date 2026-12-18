# 前端转 AI 应用：Day 2 复盘 — 手写 SSE 解析 + React 打字机界面

> 日期：2026-12-18（周五）。对应 `前端转AI应用-W1每日详细计划.md` Day 2。
> 过关状态：**全部通过**。终端解析 + React 打字机界面 + 停止生成均已跑通。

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
- **首帧是角色标识帧**：实测第一帧为 `delta: {"role":"assistant","content":""}`，content 为空字符串。用 `content ?? ''` 可安全跳过；若直接 `.content.length` 会拿到 0，虽不报错但需理解其语义。
- **末帧是结束帧，content 同样为空但携带 usage**：实测末帧为 `delta: {"content":""}, "finish_reason":"stop", "usage":{"prompt_tokens":14,"completion_tokens":7,"total_tokens":21}`。只写 `if (delta) state.text += delta` 会因 content 为空而跳过整帧，连同 `usage` 一起丢弃——token 用量、成本统计全丢。
  - **修复**：在帧解析里单独判断 `json.usage`，与 content 处理解耦，采集后经 `setUsage` 暴露到界面展示。
  - **对称关系**：首帧空 content 载 role（声明角色），末帧空 content 载 finish_reason + usage（声明结束 + 用量）。两帧都是"内容为空但语义不空"，是手写 SSE 解析的一对经典漏点。

---

## 五、React 打字机界面（本轮完成）

### 技术选型
- **Vite + React + TypeScript**：Day 2 只练手写 SSE 与打字机原理，不引入 Next.js / AI SDK；Next.js 留到 Day 3。
- **Vite middleware 作本地代理**（`vite.config.ts` 的 `chatProxy` 插件）：浏览器只请求 `/api/chat`，密钥只存在于服务端 `.env`。这是 Day 4 `route.ts` 代理层的前身，概念完全一致。
- **浏览器端重写解析器**（`src/useSSEChat.ts`）：把 `day2-parse.mjs` 的逻辑搬到 `fetch + getReader()`。

### 三个核心实现

1. **平滑队列（解决"忽快忽慢"）**
   服务端块大小不均，直接逐帧 `setState` 会造成视觉抖动。做法是分离两个量：
   - `state.text`：服务端累计收到的完整文本（生产速度不均）
   - `state.revealed`：已经上屏的字符数（消费速度恒定）
   
   用 `requestAnimationFrame` 按 `REVEAL_RATE = 180` 字符/秒匀速把 text "漏"到界面，时间累加器 `acc` 保留小数部分避免速率漂移。流结束后 `done = true`，当 `revealed >= text.length` 时写入完整文本并停止循环。

2. **中止生成（AbortController 双层链路）**
   - 浏览器端：`fetch` 传 `signal`，点「停止生成」调用 `controller.abort()`
   - 服务端代理：`req.on('close', () => controller.abort())` 同步中止上游 DeepSeek 请求，避免继续计费
   - 捕获 `AbortError` 不当作错误，保留已上屏的部分文本

3. **代理层要点**
   - 响应头设置 `X-Accel-Buffering: no`，防止 Nginx/Cloudflare 缓冲破坏流式效果
   - `for await (const chunk of req)` 读取请求体
   - 上游流用 `res.write(decoder.decode(value, { stream: true }))` 逐块透传

### 文件清单
- `vite.config.ts`：本地代理插件
- `src/useSSEChat.ts`：SSE 解析 + 平滑队列 + 中止
- `src/App.tsx` / `src/styles.css`：消息列表、自动滚动、输入/发送/停止按钮、光标动画
- `index.html` / `src/main.tsx` / `tsconfig.json`：Vite + React 脚手架
- `package.json`：新增 `dev` / `build` / `preview` 脚本

### 验证结果
- `npm run build`：TypeScript 检查 + Vite 构建通过（28 modules，gzip JS 47.79 kB）
- `GET /`：HTTP 200，前端页面正常返回
- `POST /api/chat`：正确透传 SSE 流，首帧角色标识帧与各增量帧均可见，密钥未出现在浏览器侧

---

## 六、下一步（Day 3 预告）

- 换 Vercel AI SDK 的 `useChat` / `streamText` 重写本界面
- 对比手写版本与 SDK 版本的代码量，体会封装价值（流式、状态、错误、中止全部由 SDK 接管）

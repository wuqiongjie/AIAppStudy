# 前端转 AI 应用：Day 4 复盘 — 密钥安全、错误分类与中止链路

> 日期：2026-12-19（周六）。对应 `前端转AI应用-W1每日详细计划.md` Day 4。
> 过关状态：**全部通过**。构建通过、安全审计四项全绿、错误分类实测准确、中止链路验证通过。
> 目录：`01-stream-chat/sdk-app/`（Day3 建立的 Next.js + AI SDK 7 项目）。

---

## 一、今日定位：Day3 已提前做了一半

W1 计划里 Day4 写的是「密钥安全、服务端代理、中止请求、错误态」。核对后发现：

| 内容 | Day3 状态 | Day4 动作 |
|---|---|---|
| 服务端代理 / 密钥不出现在前端 | 已做 | 补**构建产物审计**（从"声明"升级为"验证"） |
| `stop()` 按钮 | 前端已做 | 补**服务端 `abortSignal` 贯通**（此前只前端停，服务端仍继续计费） |
| 错误态 | 仅显示 `error.message` 原文 | 补**分类映射 + 超时 + 重试** |
| 输入校验 | 无 | **新增**空消息 / 超长 / 异常 JSON 拦截 |

核心认知：**安全不靠"藏"，错误不靠"猜"，中止不靠"关页面"**——三件事都要在协议层做实。

---

## 二、三道防线总览

![Day4 三道防线](./Day4-三道防线.svg)

- **第一道（构建期）**：密钥只在服务端 `.env.local`，前端 bundle 搜不到 `sk-`
- **第二道（响应期）**：错误在服务端按 `statusCode` 分类，映射成中文后随流推给前端
- **第三道（流期间）**：`stop()` 的 AbortSignal 一路贯通到 provider，真正断开模型连接

---

## 三、密钥安全：可验证的事实，不是声明

### 1. 泄露的真正途径

密钥泄露不是"写在代码里"这么简单，而是**越过服务边界**。判断标准只有一条：密钥是否出现在浏览器能拿到的任何字节里。

### 2. Next.js 的编译期保护

`process.env.XXX` 在非 `NEXT_PUBLIC_` 前缀时，客户端 bundle 里会被替换掉，不打包真实值。但这条保护**不能替代审计**——构建产物、source map、错误响应都可能成为泄露通道。

### 3. 四项审计（今日实操）

| 审计项 | 方法 | 结果 |
|---|---|---|
| 构建产物无密钥 | `grep -rl 'sk-[a-zA-Z0-9]\{20,\}' .next/static .next/server` | 通过 |
| 前端 bundle 无密钥前缀 | 用真实密钥前 6 位搜索 `.next/static` | 通过 |
| 源码无硬编码 | `grep` 扫 `app/*.ts(x)` | 通过 |
| `.env.local` 被忽略 | `git check-ignore -v .env.local` | 通过（`.gitignore:4:.env*`） |

**关键**：错误响应也要审计——用假密钥触发 401，确认响应中没有回显密钥（今日已验证）。

---

## 四、错误分类：从原文上屏到中文提示

### 1. 问题

Day3 的 `error.message` 直接上屏：模型返回英文原文时用户看不懂，网络错误可能显示 `[object Object]`。

### 2. 当前版本的可用能力（从类型定义查证）

- `APICallError` 类有 `statusCode`（HTTP 状态码）和 `isRetryable`（可否重试）字段
- `toUIMessageStream({ onError })` 的签名是 `(error: unknown) => string`，返回值就是推给前端的错误文案

### 3. 实现：分类集中在服务端

```ts
function toFriendlyError(error: unknown, aborted: boolean): string {
  if (aborted) return '已停止生成'  // 用户主动停止不算错误
  if (APICallError.isInstance(error)) {
    const code = error.statusCode
    if (code === 429) return '请求过于频繁，已触发限流，请稍后再试'
    if (code === 401 || code === 403) return '密钥无效或已过期，请联系管理员'
    if (code === 400) return '请求参数有误，请检查输入内容'
    if (code && code >= 500) return '模型服务暂时不可用，请稍后重试'
    return `模型请求失败（${code ?? '未知状态'}），请稍后重试`
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError') return '请求超时，请重试'
    return `请求失败：${error.message}`
  }
  return '请求失败，请稍后重试'
}
```

**设计要点**：分类逻辑集中在服务端一处，前端不做 `if (msg.includes('429'))` 这种字符串猜测。这是Day2 手写版错误处理的升级——从"能显示错误"到"显示正确的错误"。

### 4. 超时与重试

`streamText` 支持 `timeout`（毫秒）和 `maxRetries`（SDK 默认 2）：

```ts
const result = streamText({
  model: deepseek('deepseek-chat'),
  messages: await convertToModelMessages(messages),
  abortSignal: req.signal,   // 中止信号贯通
  timeout: 30_000,           // 30 秒无响应视为超时
  maxRetries: 1,             // 限流时最多重试 1 次
})
```

---

## 五、中止链路：四段信号必须贯通

`stop()` 不是"前端不看了"，而是**一路传递到模型端真正断开连接**：

```
浏览器 stop()
  → transport 的 AbortController.abort()
  → 请求携带的 signal 中止
  → 服务端 req.signal 触发
  → streamText({ abortSignal: req.signal }) 停止读流
  → provider 关闭到 DeepSeek 的连接
```

**Day3 的缺陷**：前端有 `stop()`，但 `route.ts` 没传 `abortSignal`。浏览器停止后服务端仍在消费 DeepSeek 的流并计费。今日已修复。

**前端状态反馈**：`stop()` 时设 `stopped` 标记，状态栏在 `ready` 后显示"已停止生成"，避免用户误以为生成失败。

---

## 六、输入校验（新增）

在 `route.ts` 入口拦截四类异常，返回 400 + 中文提示：

| 校验 | 返回结果 |
|---|---|
| `messages` 为空数组 | `{"error":"消息不能为空"}` |
| 纯空格消息 | `{"error":"请输入内容"}` |
| 非法 JSON | `{"error":"请求格式有误，请重试"}` |
| 超过 50 轮 / 单条超 8000 字 | 对应中文提示 |

校验放在 `streamText` 之前，避免无效请求消耗模型额度。

---

## 七、验证结果

- `npm run build`：Turbopack + TypeScript 通过，`ƒ /api/chat` 动态路由
- 输入校验：四项错误请求均返回 400 + 中文提示，正常请求流不受影响
- 安全审计：四项全部通过（构建产物、前端 bundle、源码、git 忽略）
- 错误分类：假密钥触发 401，流中返回 `{"type":"error","errorText":"密钥无效或已过期，请联系管理员"}`，且未回显密钥
- 中止链路：curl 强制断开后服务仍健康（GET / 200），新请求正常返回 `text-delta`

---

## 八、下一步（Day 5 预告）

- 会话持久化：`localStorage` 存 `messages`，初始化传给 `useChat` 的 `initialMessages`
- Markdown 渲染：`react-markdown` + `remark-gfm`，代码块高亮
- 过关点：刷新页面历史不丢、代码块高亮正常

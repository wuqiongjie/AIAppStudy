# 前端转 AI 应用：W2 Day1 复盘 — 模型可配置化与 Provider Registry

> 日期：2026-12-20（周日）。对应 `前端转AI应用-全职6周时间规划.md` W2「AI SDK 深化」。
> 过关标准：**换模型只改一行配置**。状态：**全部通过**。
> 目录：`01-stream-chat/sdk-app/`（W1 已上线的流式对话助手，在其上做增量改造）。
> 说明：原规划周日留白，因 W1 提前两天完成且主动推进，今日启动 W2。

---

## 一、今日定位：在已上线项目上做「配置化」，不是重写

W1 交付了一个能跑能上线的对话助手，但模型是**硬编码**的——`route.ts` 里写着 `model: deepseek('deepseek-chat')`。这意味着换一个模型要改代码、重新构建、重新部署。

W2 的验收标准是「换模型只改一行配置」。今天要解决的正是这一个点：把模型从代码里抽出来，交给配置。

| 维度 | 改造前（W1） | 改造后（W2 Day1） |
|---|---|---|
| 模型来源 | 代码硬编码 `deepseek('deepseek-chat')` | 环境变量 `AI_MODEL=provider:model` |
| 换模型动作 | 改代码 → 构建 → 部署 | 改 `.env.local` 一行 → 重启 |
| 多模型商 | 每加一家改一次调用代码 | 注册表加一行 provider，业务代码不动 |
| 配置错误 | 无校验，运行时底层异常 | 白名单拦截 + 中文错误提示 |

核心认知：**provider 管「怎么连」，registry 管「怎么找」，配置管「用哪个」**——三者分离，才能做到换模型不动代码。

---

## 二、三层结构与寻址链路

![W2Day1 模型注册表与寻址链路](./W2Day1-模型注册表寻址链路.svg)

- **provider 层**：`createOpenAICompatible` 描述端点和密钥。今天只注册了 DeepSeek，但它是对 OpenAI 兼容协议，换通义/智谱/ moonshot 是同一套写法。
- **registry 层**：`createProviderRegistry({ deepseek })` 把 provider 收进一个按名字寻址的表，用 `registry.languageModel('deepseek:deepseek-chat')` 取模型。冒号是默认分隔符。
- **配置层**：`AI_MODEL` 环境变量决定当前取哪个模型，`currentModelId()` 用白名单校验合法性。

---

## 三、查证优先：这次没有踩版本过时的坑

W1 的教训是「计划里的 AI SDK 写法已过时」。今天动手前先查了两处本机事实，避免了重蹈覆辙：

1. **Web 查证**：`createProviderRegistry` 是 v7 官方多模型方案；结构化输出有新旧两套 API（旧 `generateObject({schema})` / 新 `generateText({output: Output.object({schema})})`）。
2. **本机类型定义查证**（`node_modules/ai/dist/index-DlznWNAc.d.ts`）：
   - `createProviderRegistry<PROVIDERS, SEPARATOR>'(providers, { separator = ':' })` —— 默认分隔符是冒号；
   - `languageModel(id)` 的 `id` 类型是模板字面量 `` `${KEY}${SEPARATOR}${string}` ``，即**只接受已注册的 provider 名**，拼错在编译期就会报错，这是类型层面的免费保护；
   - `experimental_createProviderRegistry` 是旧别名，已废弃，用 `createProviderRegistry`。

结论：**类型定义是比任何教程都可靠的真相源**。教程会滞后，装在本机的 `.d.ts` 不会。

---

## 四、代码改造

### 1. 新建 `app/api/chat/models.ts`（模型注册表，唯一配置源）

```ts
const deepseek = createOpenAICompatible({
  name: 'deepseek',
  baseURL: 'https://api.deepseek.com',
  apiKey: process.env.DEEPSEEK_API_KEY,
  includeUsage: true,
})

export const registry = createProviderRegistry({ deepseek })

export const AVAILABLE_MODELS = [
  'deepseek:deepseek-chat',
  'deepseek:deepseek-reasoner',
] as const

export function currentModelId(): ModelId {
  const configured = process.env.AI_MODEL ?? 'deepseek:deepseek-chat'
  if (!(AVAILABLE_MODELS as readonly string[]).includes(configured)) {
    throw new Error(`AI_MODEL 配置无效：${configured}。可选值：${AVAILABLE_MODELS.join(' | ')}`)
  }
  return configured as ModelId
}
```

三个设计点：

- **白名单 `AVAILABLE_MODELS`**：把合法模型 ID 收敛到一处，既是校验也是文档。拼错配置立刻报错，而不是等到请求打到模型商才返回 400。
- **`??` 默认值**：`.env.local` 不写 `AI_MODEL` 时也能跑，向后兼容 W1 的部署配置（线上没配 `AI_MODEL` 不受影响）。
- **懒加载 + 缓存**：`getModel()` 首次调用才解析配置并缓存实例，避免每次请求都做字符串校验。

### 2. 改造 `route.ts`：一行替换 + 一个边界修复

模型行从 `model: deepseek('deepseek-chat')` 改为 `model: getModel()`。

同时新增 `GET /api/chat` 返回 `{ model: currentModelId() }`，前端据此在页面显示当前模型，让「换配置」肉眼可见。

### 3. 前端 `page.tsx`：header 显示当前模型

挂载时 `fetch('/api/chat')` 读取模型名，替换原来写死的「W1 · Day5 持久化版」标签。

---

## 五、踩坑：配置错误发生在流之外，onError 抓不到

这是今天最有价值的发现，也是计划里没提的。

**现象**：设一个非法 `AI_MODEL`，POST 请求返回**空流**——前端错误态无任何提示，`toUIMessageStream({ onError })` 完全没触发。服务端日志里能看到中文错误，但用户看不到。

**根因**：`getModel()` 在 `streamText()` 的**参数构造阶段**就抛错了，此时流还没创建。`onError` 是流内部的错误处理器，管不到流创建之前的异常。

```
请求 → 输入校验 → getModel() 【抛错】 → streamText() → toUIMessageStream({onError})
                     ↑ 在这里断了，后面的 onError 根本没机会执行
```

**修复**：在 POST 入口把 `getModel()` 包进 try/catch，配置错误直接 `Response.json({ error }, { status: 500 })` 返回。前端 `useChat` 收到非 2xx 响应会进入 error 态，显示中文消息。

**教训**：错误处理器有作用域边界。**流内错误**归 `onError`，**流外错误**（配置、校验、构造）必须在调用链上游自己接住。这和 Day4 的错误分类是两回事——那天分的是「错误类型」，今天分的是「错误发生的阶段」。

---

## 六、验证：同一份构建，配置驱动行为

关键点：用**同一个 `.next` 构建产物**，只改环境变量启动不同实例，模拟真实的部署场景（一次构建、多环境配置）。

| 验证项 | 方法 | 结果 |
|---|---|---|
| 默认配置 | `GET /api/chat` | `{"model":"deepseek:deepseek-chat"}` ✓ |
| 换模型 | `AI_MODEL=deepseek:deepseek-reasoner` 启动第二实例 | `{"model":"deepseek:deepseek-reasoner"}` ✓ |
| 切换后真实对话 | reasoner 实例 POST | 流式返回，含 `reasoning-delta` 推理事件 ✓ |
| 非法配置拦截 | `AI_MODEL=deepseek:not-a-real-model` | 修复后返回中文错误 JSON（500）✓ |
| 密钥不泄露 | 首页源码 + GET 响应搜 `sk-` | 无匹配 ✓ |
| 输入校验未回归 | 空消息 POST | `{"error":"请输入内容"}` 400 ✓ |
| 构建 | `npm run build` | 通过，零警告 ✓ |

**意外发现**：切到 `deepseek-reasoner` 后，UI 消息流里出现 `reasoning-start` / `reasoning-delta` 事件——推理模型的思维链。当前前端只渲染 `text` 类型的 part，会把推理过程直接丢弃。这是 W3 项目③或后续可以做「思考过程折叠展示」的素材。

---

## 七、概念延展：Zod 结构化输出（今日只引入，明天落地）

搜索结果确认 v7 有两套结构化输出写法，先记下，W2 后续/项目③实测：

```ts
// 旧写法：generateObject
const { object } = await generateObject({ model, schema: z.object({ ... }), prompt })

// 新写法：generateText + Output（v7 推荐）
const { output } = await generateText({
  model,
  output: Output.object({ schema: z.object({ ... }) }),
  prompt,
})
```

注意点：OpenAI 兼容 provider 要真正把 schema 发给模型，需在创建 provider 时设 `supportsStructuredOutputs: true`（本机 DeepSeek provider 暂未开启，明天项目③再验证 DeepSeek 是否支持）。generateObject 返回的是**经过 schema 校验的强类型对象**，这是「AI 生成 UI」可靠性的基础——不是让模型吐自由文本再猜格式。

---

## 八、明日待办

- 项目③文案/表单 Copilot 启动：用 `generateObject` + Zod 让 DeepSeek 输出结构化 JSON，前端渲染成表单
- 验证 `supportsStructuredOutputs: true` 在 DeepSeek 上的实际表现
- 可选：把 reasoner 的 `reasoning-delta` 做成可折叠的「思考过程」展示

---

## 九、提交记录

- `W2 Day1 模型可配置化`：新增 models.ts、改造 route.ts/page.tsx/.env.example、复盘与配图。

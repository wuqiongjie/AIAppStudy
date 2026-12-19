# 前端转 AI 应用：Day 5 复盘 — 会话持久化 + Markdown 渲染

> 日期：2026-12-19（周六）。对应 `前端转AI应用-W1每日详细计划.md` Day 5（上半：会话持久化；下半：Markdown 渲染）。
> 过关状态：构建通过；浏览器端到端测试见下方验证结果（持久化 9 项 + Markdown 6 项全绿）。
> 目录：`01-stream-chat/sdk-app/`。

---

## 一、计划代码又过时了（第三次）

Day5 计划写的是 `useChat({ initialMessages })`。查证当前版本（`@ai-sdk/react` 4.0.211）结果：

- **`initialMessages` 参数已完全不存在**（类型定义里搜不到）
- 替代方案：`useChat({ messages, id })` —— `ChatInit` 类型明确有 `messages?: UI_MESSAGE[]` 和 `id?: string`

设计意图：v5 之后 `useChat` 接受一个 `chat` 实例或 `ChatInit`，`messages` 是初始化快照，`id` 是会话身份标识。**SDK 把"会话"当作一等公民**——计划里"按 session 分组（进阶）"在当前版本是原生能力。

> 回顾：W1 计划的代码骨架已连续三天过时（Day3 的 `ai/react`、Day4 的错误处理、Day5 的 `initialMessages`）。教训——**AI SDK 这类高速迭代的库，必须以 node_modules 类型定义为准，不能照抄计划**。

---

## 二、会话持久化 = 三个独立问题

![会话持久化三个独立问题](./Day5-会话持久化三问题.svg)

### 问题一 · 读：hydrate 时机

`localStorage` 只在浏览器存在，Next.js 服务端渲染时访问 `window` 会报错。核心矛盾：

- 服务端渲染时读不到历史 → 输出空界面
- 客户端 hydrate 时读到历史 → 若直接渲染会 mismatch

**规避方案**：两级隔离
1. `useState(loadMessages)` 惰性初始化，`loadMessages` 内部做 `typeof window === 'undefined'` 守卫
2. 用 `hydrated` 状态控制首屏——mount 前统一显示"正在恢复历史会话…"，mount 后才显示消息。这样服务端与客户端首帧 DOM 一致，不 mismatch

**关键**：`useChat` 用 `useMemo` 靠 `id` 缓存 Chat 实例，`new Chat(chatOptions)` 只在首次执行，`messages` 作为快照注入一次后不会被重置（从运行时源码 `index.js` 确认）。

### 问题二 · 写：变化即落盘

`useChat` 的 `messages` 在流式期间**每个 `text-delta` 都会变**。无脑 `useEffect([messages])` 写回，一轮生成会同步写几十次 localStorage，阻塞主线程。

**方案**：用 `prevStatus` ref 识别"从流式中回到 `ready`"的那一刻，只在 `justFinished` 时落盘一次：

```ts
const justFinished = prevStatus.current !== 'ready' && status === 'ready'
prevStatus.current = status
if (hydrated && justFinished) {
  localStorage.setItem(KEY, JSON.stringify(messages))
}
```

中止（`stop()`）同样会让 status 从 `streaming → ready`，因此**已生成的部分也会被保存**——这是合理的边界行为。

### 问题三 · 隔离：id 决定会话边界

`useChat({ id })` 的 `id` 是会话标识，`useMemo` 依赖它缓存实例。这意味着**改变 `id` 会创建新 Chat 实例**——天然支持多会话切换。localStorage 的 key 也应带 id（`chat:<id>`），不同对话互不干扰。当前实现固定用 `id: 'default'`，为将来多会话预留了结构。

---

## 三、序列化边界：UIMessage 能直接存

`UIMessage` 结构是 `{ id, role, parts: [...] }`，`parts` 里是纯 JSON 对象（text / reasoning / file 都可序列化），**没有 Date、Map、函数**：

```ts
// 无需自定义 replacer
localStorage.setItem(key, JSON.stringify(messages))
const restored = JSON.parse(raw) as UIMessage[]
```

这是 SDK 的刻意设计——UI 消息必须可序列化，才能支撑服务端持久化与跨设备同步。Day2 手写版若消息含时间戳对象就得写 replacer，SDK 版省掉这层。

---

## 四、健壮性兜底

`loadMessages` 用 try/catch 覆盖三类异常：

| 异常场景 | 处理 |
|---|---|
| SSR 环境（无 window） | 返回 `[]` |
| 隐私模式 / 存储被禁用 | catch 后返回 `[]` |
| JSON 损坏（旧版本数据） | catch 后返回 `[]` |

写入同样 try/catch——存储配额满时静默失败，不影响聊天本身。**持久化是增强，不是依赖**。

---

## 五、产出文件

- `app/usePersistentChat.ts`（新增）：持久化 hook，封装读取、注入、落盘、清空
- `app/MarkdownMessage.tsx`（新增）：Markdown 渲染组件（gfm + 代码高亮）
- `app/hasMarkdown.ts`（新增）：AST 判定函数（unified + remark，按需渲染）
- `app/MarkdownOrText.tsx`（新增）：按需分流组件（useMemo 缓存判定）
- `app/page.tsx`：改用 `usePersistentChat()`，加"清空历史"按钮与 hydrate 首屏；assistant 消息按 isStreaming 分流渲染
- `app/layout.tsx`：引入 highlight.js 高亮主题 CSS
- `app/globals.css`：持久化样式 + 完整 Markdown 排版样式
- `test-persistence.mjs`、`test-markdown.mjs`、`test-ondemand.mjs`：Playwright 端到端测试脚本（含本机路径，已 gitignore，不入库）
- `test-hasmarkdown.ts`：判定逻辑单元测试（npx tsx 运行，含本机环境依赖，不入库）

---

## 六、Markdown 渲染（下半）

### 6.1 渲染管线：三段 + 两个插件插槽

![Markdown 渲染管线](./Day5-Markdown渲染管线.svg)

`react-markdown` 内部是 unified 生态的三段管线：Markdown 源码 → remark 解析成 mdast → rehype 转成 hast → React 渲染 DOM。两个插件各插一段：

| 插件 | 挂载点 | 职责 |
|---|---|---|
| `remark-gfm` | remark 阶段 | 扩展 GitHub Flavored Markdown：表格、删除线、任务列表、自动链接 |
| `rehype-highlight` | rehype 阶段 | 识别代码块语言，给 `<code>` 加 `hljs` 与 `language-*` class，配 `highlight.js/styles/*.css` 上色 |

**安全边界**：react-markdown 默认不渲染原始 HTML（`skipHtml` 语义），高亮只注入 class 不注入脚本，因此 XSS 面很窄。项目里未开启 `rehype-raw`，保持这一默认。

### 6.2 真正的难点：流式"半截 Markdown"

计划里没提、但实操必然遇到的问题：模型逐字输出时，某一帧内容可能是未闭合的 `` ```js const a = 1 ``。若此时直接交给解析器：

- 未闭合的 ``` 会吞掉后续所有文字，整段变代码块样式
- 每来一帧布局剧烈跳动，打字机效果被破坏

**策略：流式期间按纯文本渲染，结束后切 Markdown**：

![流式半截 Markdown 问题与对策](./Day5-流式Markdown对策.svg)

```tsx
const isStreaming = m.role === 'assistant' && isBusy && idx === messages.length - 1
// isStreaming：纯文本 + 光标，保留打字机平滑
// 否则（含历史消息）：<MarkdownMessage content={text} />
```

判断依据只用 `isBusy`（status 为 submitted/streaming）。中止后 status 回 `ready`、内容已完整，此时最后一条消息也走 Markdown——边界正确。

### 6.3 实现要点

- `app/MarkdownMessage.tsx`（新增）：封装 `ReactMarkdown` + 两个插件，`useMemo` 按 content 缓存避免重复解析；覆盖 `pre` 组件加 `.md-pre` 类名
- `app/layout.tsx`：引入 `highlight.js/styles/github.css`（浅色主题，与界面协调；全局 CSS 只能从 layout 引入）
- `app/page.tsx`：assistant 消息按 isStreaming 分流；用户消息始终纯文本（不必要地解析 Markdown 无意义）
- `app/globals.css`：`.bubble` 去掉 `white-space: pre-wrap`（干扰块级布局），改用 `.plain-text` 单独保留空白；补代码块、表格、行内代码、标题、引用等样式

**踩坑**：CSS 里 `.markdown-body` 与组件根类名 `.md-body` 不一致，靠给组件加双类名 `markdown-body md-body` 对齐——写完样式必须回头核对组件实际类名。

### 6.4 版本查证（本次无过时问题）

| 包 | 版本 | 说明 |
|---|---|---|
| react-markdown | 10.1.0 | peer `react >=18`，兼容本项目 React 19.2.1 |
| remark-gfm | 4.0.1 | 稳定 |
| rehype-highlight | 7.0.2 | 稳定 |
| highlight.js | 11.13.0 | 提供 `styles/github.css` 等主题 |

与 AI SDK 不同，这套 unified 生态 API 稳定，W1 计划的组合写法无需修改——但仍先查证再动手，形成习惯。

### 6.5 按需渲染：只对该走 Markdown 的消息走 Markdown

**问题**：上面的实现里，所有 assistant 消息完成后都走 Markdown 渲染。纯文本回复（如"你好"）也被解析一遍，虽然视觉差异很小，但存在不必要的解析开销与误渲染风险（如普通文本里的 `#`、`*` 被当语法）。

**三方案对比**：

| 方案 | 判定方式 | 准确度 | 风险 |
|---|---|---|---|
| A · 正则启发式 | 匹配 `# `、`` ``` ``、`\|`、`**` 等标记 | 低 | 中文里的 `*`、话题标签 `#`、破折号 `- ` 会误判 |
| **B · AST 检测（采用）** | remark 解析成 mdast，检查非基础节点 | 高 | 需与渲染插件一致；多一次解析（可缓存） |
| C · 渲染期收集 | `components` 回调统计实际标签 | 高 | 判定太晚，不如 B 干净 |

**采用 B 的核心理由**：判定器与渲染器用同一套 remark 解析器，"检测到有 Markdown"与"渲染器真会渲染出结构"是同一件事，不会出现正则方案那种错位。

实现（`app/hasMarkdown.ts`）：

```ts
const processor = unified().use(remarkParse).use(remarkGfm) // 插件须与 MarkdownMessage 一致
const BASE_TYPES = new Set(['root', 'paragraph', 'text'])   // 任何文本都会产生的基础节点

export function hasMarkdown(text: string): boolean {
  if (!text) return false
  const tree = processor.parse(text) as Root
  let found = false
  visit(tree, (node) => {
    if (!BASE_TYPES.has(node.type)) { found = true; return EXIT }
  })
  return found
}
```

判定逻辑：标题/代码块/列表/表格/引用/加粗/行内代码/链接都会产生基础三类之外的节点，命中即判有；纯文本只有 `root → paragraph → text`，判无。

**接入方式**（`app/MarkdownOrText.tsx`）：封装 `useMemo(() => hasMarkdown(content), [content])` 缓存判定，流式期间仍走纯文本不变，完成态与历史消息按判定结果分流。用户消息始终纯文本。

**依赖声明**：`unified`、`remark-parse`、`unist-util-visit` 原本是 react-markdown 的传递依赖，直接 import 属"依赖未声明"，react-markdown 升级可能断。已显式写入 `package.json`（11.0.5 / 11.0.0 / 5.2.0）。

**边界说明**：模型输出 `# 标题` 会被正确判为有 Markdown——这是对的，渲染器本就如此渲染；纯文本 `a * b` remark 依词边界规则不会误判为斜体，比正则稳。判定器的"误判"基本等于渲染器自身行为，不构成额外问题。

---

## 七、验证结果（全绿）

- `npm run build`：Turbopack + TypeScript 通过
- 运行时源码确认：`useChat` 靠 `id` 用 `useMemo` 缓存 Chat 实例，`messages` 只注入一次
- **浏览器端到端（Playwright）9 项全通过**：

| # | 测试项 | 结果 |
|---|---|---|
| 1 | 页面加载 | ✓ |
| 2 | 首次加载为空态 | ✓ |
| 3 | 消息发送并生成完成 | ✓ |
| 4 | localStorage 已写入（长度 260） | ✓ |
| 5 | 存储内容含用户消息 | ✓ |
| 6 | 存储内容含 assistant 回复 | ✓ |
| 7 | 刷新后历史恢复（显示 2 条消息） | ✓ |
| 8 | 恢复内容正确 | ✓ |
| 9 | 清空后 localStorage 移除 | ✓ |

> 测试脚本：`test-persistence.mjs`。这套测试证明了三个独立问题（读/写/隔离）中的"读"与"写"闭环成立。多会话隔离（改 id）因当前 UI 固定 `id: 'default'`，留待后续扩展时验证。

**Markdown 渲染 —— 浏览器端到端（Playwright）6 项全通过**：

| # | 测试项 | 结果 |
|---|---|---|
| 1 | 流式期间 assistant 用纯文本（status: streaming） | ✓ |
| 2 | 生成完成后切换 Markdown 渲染 | ✓ |
| 3 | 代码块渲染为 `<pre>` | ✓ |
| 4 | 代码高亮 class（hljs）已注入 | ✓ |
| 5 | GFM 表格渲染 | ✓ |
| 6 | 刷新后历史消息仍为 Markdown（含 pre + table） | ✓ |

> 测试脚本：`test-markdown.mjs`。第 1 项初次失败是取样时序问题（等 900ms 时已生成完成），改为监听 `status: streaming` 后取样通过——印证了切换逻辑本身正确。

**按需渲染 —— 判定逻辑单元测试 16/16 + 端到端 4/4 全通过**：

- 判定逻辑（`test-hasmarkdown.ts`，npx tsx 运行）：纯文本短句/长句/中文含星号判无；标题/代码块/行内代码/加粗/列表/表格/引用/链接/删除线/任务列表/水平线判有；空串判无
- 端到端（`test-ondemand.mjs`）：

| # | 测试项 | 结果 |
|---|---|---|
| 1 | 纯文本消息走 plain-text | ✓ |
| 2 | 含 Markdown 消息走 markdown-body | ✓ |
| 3 | 刷新后纯文本仍 plain-text | ✓ |
| 4 | 刷新后 Markdown 仍渲染（含 pre + table） | ✓ |

---

## 八、下一步（Day6）

- 自测清单逐项过（打字机、中止、刷新不丢、Markdown、密钥、错误态）
- 部署上线（Vercel）+ 写完整项目 README + 截图

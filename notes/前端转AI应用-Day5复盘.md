# 前端转 AI 应用：Day 5 复盘 — 会话持久化

> 日期：2026-12-19（周六）。对应 `前端转AI应用-W1每日详细计划.md` Day 5（上半：会话持久化）。
> 过关状态：构建通过；浏览器端到端测试见下方验证结果。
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
- `app/page.tsx`：改用 `usePersistentChat()`，加"清空历史"按钮与 hydrate 首屏
- `app/globals.css`：加 `.header-actions` / `.clear` 样式
- `test-persistence.mjs`：Playwright 端到端测试脚本

---

## 六、验证结果（全绿）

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

---

## 七、下一步（Day5 下半 + Day6）

- **Markdown 渲染**：`react-markdown` + `remark-gfm`，代码块高亮
- **Day6**：自测清单 + 部署上线（Vercel）+ 写完整项目 README

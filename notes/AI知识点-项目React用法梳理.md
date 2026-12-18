# AI 知识点：项目里用到的 React 用法梳理

> 整理日期：2026-12-18。基于 `01-stream-chat` 打字机界面实现。
> 适用岗位：前端转 AI 应用方向，React Hooks 是 AI 应用前端的标配。

---

## 一、三条主线

1. **状态驱动渲染**：状态变 → 组件函数重新执行 → 生成新 DOM → 运行副作用
2. **引用不驱动渲染**：`useRef` 记住可变值但不触发重渲染
3. **副作用在渲染后执行**：`useEffect` 在 DOM 更新后运行

---

## 二、按重要性排序的知识点

### 1. 函数式更新（最关键）

项目位置：`useSSEChat.ts` 第 43、54 行

```ts
setMessages((prev) => [...prev, userMsg, assistantMsg])
setMessages((prev) => prev.map((m) => (m.id === id ? { ...m, content } : m)))
```

**为什么必须这样写**：异步流式场景下，多次 `setState` 可能在同一渲染批次连续发生。写成 `setMessages(messages.concat(...))` 会用闭包里的旧 `messages`，后一次覆盖前一次。函数式更新把"基于最新值计算"交给 React，避免丢失更新。

这是打字机逐字上屏能正确累加的前提——每帧 `updateAssistant` 都基于前一次的结果。

### 2. useRef 存可变值，不触发渲染

项目两处使用：

| 位置 | 存什么 | 为什么不用 state |
|---|---|---|
| `abortRef` | `AbortController` | `stop()` 要拿到当前请求的 controller；它不是渲染数据，存 state 会导致无意义重渲染 |
| `bottomRef` | DOM 节点 | 供 `useEffect` 调 `scrollIntoView()`，DOM 引用不属于渲染状态 |

**判断标准**：需要参与渲染 → `useState`；只是"记住一个值" → `useRef`。

### 3. useCallback 缓存函数引用

项目位置：`updateAssistant`、`send`、`stop`

**作用**：保持函数引用稳定。`send` 依赖 `updateAssistant`，若后者每次渲染都变，`send` 也会跟着变，导致下游 Hook 反复执行。`useCallback` 不提升性能本身，而是维持引用稳定性。

**依赖数组**：`send` 的 `[input, isLoading, messages, updateAssistant]` 是正确的——函数内部读取这些渲染时变量，输入每变一次 `send` 换新引用是预期行为。本质：依赖数组 = "这个函数依赖哪些渲染时变量"。

### 4. useEffect 处理渲染后的副作用

```ts
useEffect(() => {
  bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
}, [messages])
```

`messages` 每次变化（逐字上屏时高频变化）后执行滚动。典型用途：DOM 更新后同步外部系统（滚动、订阅、计时器）。

### 5. 其余基础点

| 概念 | 项目位置 | 作用 |
|---|---|---|
| 自定义 Hook | `useSSEChat` | 状态与逻辑从 UI 抽离，组件只管渲染 |
| 受控组件 | `<input value={input} onChange={...}>` | 输入框值由 React 状态单一来源控制 |
| 条件渲染 | 三元表达式、`usage && <div>` | 按状态显示不同 UI |
| 列表 key | `key={m.id}` | 用稳定 `id` 而非索引，React 据此识别列表项身份 |
| StrictMode | `main.tsx` | 开发环境双调用检测副作用；本项目副作用安全，无异常 |
| createRoot | `main.tsx` | React 18 新渲染 API |

---

## 三、面试可讲的三个点

1. **为什么打字机场景必须用函数式更新**：流式 chunk 高频到达，多个 `setState` 可能批处理，闭包旧值会丢更新。
2. **AbortController 为什么放 ref 不放 state**：控制对象是命令式 API，不参与渲染；放 state 会浪费渲染且引用可能滞后。
3. **useCallback 的真实价值**：不是"优化性能"，而是维持引用稳定，配合依赖数组控制下游执行。

---

## 参考

- 项目实现：`01-stream-chat/src/useSSEChat.ts`、`src/App.tsx`、`src/main.tsx`

# AI 知识点：useState 语法基础

> 整理日期：2026-12-19。以项目里的 `const [hydrated, setHydrated] = useState(false)` 为例拆解。
> 定位：语法层面的入门笔记。项目中 Hooks 的进阶用法（函数式更新、useRef、useCallback）见 `AI知识点-项目React用法梳理.md`。
> 姊妹篇：TypeScript 类型层语法（`as const`、`typeof`、`ReturnType`、断言与收窄）见 `AI知识点-TS类型语法与断言.md`。

---

## 一、一句话核心结论

**`const [值, 改值函数] = useState(初始值)`** 是 React 申请状态的统一句式：
读用 `值`，写必须走 `改值函数`，因为状态不可直接修改。

这一行 = 向 React 申请一个状态槽位，同时拿到「读」「写」两个把手。

---

## 二、语法拆解（从外到内四层）

以 `const [hydrated, setHydrated] = useState(false)` 为例：

| 层 | 代码 | 语法 | 作用 |
|---|---|---|---|
| 1 | `useState(false)` | 调用 Hook 函数 | `false` 是初始值，只在首次渲染生效；返回一个长度为 2 的数组 `[当前值, 修改函数]` |
| 2 | `const [a, b] = ...` | ES6 数组解构赋值 | 一次声明两个变量，分别接收数组的两个槽位；等价于 `const arr = useState(false); const a = arr[0]` |
| 3 | `hydrated` | 数组第 0 项 | 当前状态值的**快照**，本次渲染读到的就是它，此处为布尔 `false` |
| 4 | `setHydrated` | 数组第 1 项 | 状态更新函数，是唯一能改变 `hydrated` 的入口 |

> 两个名字（hydrated / setHydrated）是自己起的。React 只认位置约定：第一个是值、第二个是函数。

![useState 语法拆解与更新闭环](useState语法拆解与更新闭环.svg)

---

## 三、用途：为什么拆成「读」「写」两个把手

核心是 React 的一条铁律：**状态不可直接修改**。

不能写 `hydrated = true`。因为 `hydrated` 只是本次渲染的一个**快照（snapshot）**——它是布尔值这样的普通值，改它不会通知 React，界面不会有任何变化。

必须调用 `setHydrated(true)`，由 React 接手：

```
调用 setHydrated(true)
  → React 更新内部状态，标记组件需重渲染
  → 组件函数重新执行
  → useState 返回新快照 hydrated = true
  → 界面刷新
```

所以 React 把「读」和「写」拆成两个名字，强制你走正规的写通道。

**更新闭环的三个关键点**：

1. `false` 只在首次渲染使用；之后每次返回的是 React 内部存的最新值。
2. `setHydrated` 的引用稳定，可安全放进依赖数组。
3. 在本项目里：组件 mount 后调用 `setHydrated(true)`，表示「客户端已就绪」，从而结束首屏的 hydrate 等待态（规避 SSR mismatch）。

---

## 四、三条硬性规则

| 规则 | 原因 |
|---|---|
| Hook 只能在组件**顶层**调用，不能放进 `if`、循环、嵌套函数 | React 靠**调用顺序**记住每个 state 的位置。条件调用会让顺序错位，导致值串到别的 state 上 |
| 初始值只在**首次渲染**生效 | 后续渲染 `useState(false)` 里的 `false` 被忽略，返回的是 React 内部存的最新值 |
| setter 只认**位置**，不认名字 | 把 `setHydrated` 改名成任何词都能用，因为解构是按数组下标取值的 |

---

## 五、两个常见变体（读懂别人代码用得着）

```ts
// 变体 1：惰性初始化 —— 初始值需要计算时传函数，只执行一次
const [x, setX] = useState(() => expensiveCalc())

// 变体 2：函数式更新 —— 新值依赖旧值时，避免闭包拿到过期快照
setHydrated(v => !v)
```

这两个正好对应项目场景：`usePersistentChat.ts` 里的 `useState(loadMessages)` 是**变体 1**——传函数引用而非调用结果，让读取 localStorage 只在首次渲染发生一次。

> 变体 2 的深入解释（为什么流式场景必须用函数式更新）见 `AI知识点-项目React用法梳理.md` 第一节。

---

## 六、参考

- 项目实现：`01-stream-chat/sdk-app/app/usePersistentChat.ts`（`hydrated` 的真实用法）
- 进阶梳理：`notes/AI知识点-项目React用法梳理.md`
- TS 类型语法：`notes/AI知识点-TS类型语法与断言.md`（姊妹篇，类型层语法速查）

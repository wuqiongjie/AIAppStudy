# AI 知识点：TS 类型语法与断言

> 整理日期：2026-12-20。以 W2 Day1「模型可配置化」改造中涉及的语法为例。
> 定位：类型层语法速查。React Hooks 基础见 `AI知识点-useState语法基础.md`；函数式更新、`useRef`、`useCallback` 等进阶用法见 `AI知识点-项目React用法梳理.md`。

---

## 一、一句话核心结论

**类型层语法只改变编译器看待值的方式，不产生任何运行时代码。**

按用途分两族：

- **造类型**：从已有的值/类型推导出新类型（`typeof`、`ReturnType`、`as const`、索引访问类型）
- **用类型**：在类型不确定处建立检查或转换视角（`as` 断言、`unknown`、`instanceof`、类型谓词、`??`）

---

## 二、概念地图

![TS 类型语法体系](./TS类型语法体系.svg)

---

## 三、造类型：从值推导类型

### 1. `typeof` —— 类型查询操作符

此处的 `typeof` **不是** JavaScript 那个返回 `"function"` 字符串的运行时操作符，而是 TypeScript 的**类型查询**：把右侧「值」的类型取出来当作类型使用。

```
registry.languageModel          → 一个函数值（运行时真实存在）
typeof registry.languageModel   → 这个函数的类型 ≈ (id: string) => LanguageModelV4
```

判别方法：运行时 `typeof` 出现在**表达式位置**，返回字符串；类型查询 `typeof` 出现在**类型位置**（如 `=` 右边、泛型参数里），返回类型。

### 2. `ReturnType<T>` —— 内置工具类型

从函数类型 `T` 中提取返回值类型。官方定义本身是条件类型 + `infer`：

```ts
type ReturnType<T extends (...args: any) => any> =
  T extends (...args: any) => infer R ? R : never
```

读法：若 `T` 能匹配「一个函数」，用 `infer R` 推断其返回类型并返回；否则 `never`。

> **边界**：对重载函数取**最后一个重载签名**的返回类型。今天 `languageModel` 的每个重载都返回同一类型，故无歧义；若将来重载返回类型不同，需改用显式 import。

### 3. `as const` —— 常量断言

把数组/对象字面量标记为「深度只读 + 字面量类型」：

```
['a', 'b']              → string[]
['a', 'b'] as const     → readonly ['a', 'b']（元素类型是字面量 'a' 和 'b'）
```

### 4. `T[number]` —— 索引访问类型

对数组类型用 `number` 索引，取出**所有元素的类型组成的联合**。今天 `ModelId` 的完整推导链：

```ts
export const AVAILABLE_MODELS = [
  'deepseek:deepseek-chat',
  'deepseek:deepseek-reasoner',
] as const                                    // ① 只读元组，元素是字面量类型

type ModelId = (typeof AVAILABLE_MODELS)[number]
// ② typeof 取类型 → ③ [number] 取元素联合
// = 'deepseek:deepseek-chat' | 'deepseek:deepseek-reasoner'
```

这套写法的价值：**新增模型时只在数组里加一行，`ModelId` 类型自动扩展**，不用手改类型定义。类型跟随实现，消除重复声明。

### 5. 为什么用 `ReturnType` 而不直接 import 内部类型

| 写法 | 优点 | 代价 |
|---|---|---|
| `import type { LanguageModelV4 } from 'ai'` | 直观 | 依赖内部类型名；SDK 升级若改名则编译失败 |
| `ReturnType<typeof registry.languageModel>` | 类型跟随实现自动更新 | 多绕一层 |

这是 W1 反复踩「AI SDK 版本过时」坑后的策略：**不和 SDK 的内部命名赌运气，从稳定 API 反推类型**。同类工具还有 `Parameters<typeof fn>`（取参数类型）、`InstanceType<T>`（取构造函数实例类型）、`Awaited<T>`（取 Promise 解包类型）。

---

## 四、用类型：断言的两个方向

今天 `models.ts` 里有两个 `as`，方向相反：

```ts
if (!(AVAILABLE_MODELS as readonly string[]).includes(configured)) { ... }
return configured as ModelId
```

| 位置 | 写法 | 方向 | 原因 |
|---|---|---|---|
| 第一处 | `as readonly string[]` | **放宽** | `includes` 的参数类型被收窄成字面量联合，`configured` 是普通 `string`，直接传会类型错误。放宽成 `string[]` 才能让运行时校验跑起来 |
| 第二处 | `as ModelId` | **收窄** | 校验已通过，`configured` 必然合法。告诉编译器按更窄的类型看待它 |

**核心记忆：断言不转换值，只改变编译器视角。** 校验前放宽是为了能做事，校验后收窄是为了拿到精确类型。断言完全没有运行时检查——这是它和 `instanceof` 的本质区别。

---

## 五、值层：两个易混运算符/修饰符

### `??` 空值合并

```ts
const configured = process.env.AI_MODEL ?? 'deepseek:deepseek-chat'
```

仅在左侧为 `null`/`undefined` 时取右侧。与 `||` 的关键区别：空字符串 `''` 会被 `||` 当作假值替换，`??` 会保留。配置场景必须用 `??`。

### `type` 修饰符导入

```ts
import { convertToModelMessages, type UIMessage } from 'ai'
```

内联声明该项**只作类型用**，编译时被擦除，不生成运行时 import。好处是不用拆成两行；在 `verbatimModuleSyntax` 开启时是**必须**的，否则纯类型导入会被当成运行时值而报错。

---

## 六、安全边界：不可信值的处理

### `unknown` —— 顶层类型

```ts
const body: unknown = await req.json()
messages = (body as { messages?: UIMessage[] }).messages ?? []
```

`unknown` 是「先别信它」的顶层类型。与 `any` 的关键区别：`unknown` 使用前**必须**先收窄或断言，否则编译不过；`any` 直接放行。`req.json()` 来自外部、不可信，用 `unknown` 是良好防御。

`?` 表示字段可能不存在，所以后面跟 `?? []` 兜底。

### `instanceof` 收窄

```ts
const message = error instanceof Error ? error.message : '模型配置错误'
```

运行时检查让 TS 把宽泛类型收窄成 `Error`，从而安全访问 `.message`。**有真正的运行时检查**，与 `as` 的「只改视角」不同。

### 类型谓词 `part is {...}`

```ts
parts.filter((part): part is { type: 'text'; text: string } => part.type === 'text')
      .map((part) => part.text)
```

回调返回 `part is T`，告诉 TS「返回 true 时该元素就是 T 类型」，于是后面 `.map(part => part.text)` 才能安全取 `text`；没有它 `part` 仍是联合类型，`.text` 会报错。

---

## 七、总览表

| 语法 | 类别 | 作用 | 有无运行时效果 |
|---|---|---|---|
| `as const` | 类型层 | 字面量类型化 + 只读 | 无 |
| `T[number]` | 类型层 | 取数组元素联合类型 | 无 |
| `typeof` / `ReturnType` | 类型层 | 从值反推类型 | 无 |
| `as` 放宽 / 收窄 | 类型层 | 改变编译器视角 | 无 |
| `type` 导入修饰符 | 类型层 | 纯类型导入，编译擦除 | 无 |
| `unknown` | 类型层 | 不可信值标记，强制收窄 | 无 |
| `instanceof` | 值层 + 类型层 | 运行时检查 + 类型收窄 | **有** |
| `??` | 值层 | 空值合并 | **有** |

---

## 八、掌握优先级

真正需要形成肌肉记忆的只有两条：

1. `as const` + `[number]` 造联合类型 —— 配置白名单场景的高频套路
2. `as` 断言不做事，只改视角 —— 理解「放宽/收窄」方向即可避开多数坑

其余都是查得到的手册知识，用到时回查本文即可。

---

## 九、参考与交叉引用

- 本文取样代码：`01-stream-chat/sdk-app/app/api/chat/models.ts`、`route.ts`、`app/page.tsx`
- 配套复盘：`notes/前端转AI应用-W2Day1复盘.md`（为何选 `ReturnType` 而非 import 内部类型的决策背景）
- 基础语法：`notes/AI知识点-useState语法基础.md`（React 状态语法入门）
- 进阶用法：`notes/AI知识点-项目React用法梳理.md`（函数式更新、`useRef`、`useCallback`）

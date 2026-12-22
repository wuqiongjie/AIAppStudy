# AI 知识点：Prompt 模板工程化

> 沉淀日期：2026-12-22（W2 Day4）。姊妹篇：`AI知识点-TS类型语法与断言.md`、`AI知识点-SSE与WebSocket取舍.md`。
> 适用背景：DeepSeek 走 OpenAI 兼容的 JSON mode，schema 不下发模型，结构稳定性完全依赖 system prompt。

---

## 一、为什么 prompt 需要「工程化」而不是「写好一点」

很多 AI 应用的 prompt 最初是一个模板字符串。单个功能时没问题，一旦出现第二条能力，问题立刻暴露：

| 问题 | 表现 |
|---|---|
| 重复 | 「只输出 JSON / 不要代码块 / 别包外层」在两处各写一遍 |
| 漂移 | 改了表单的约束，忘了改文案的，行为不一致 |
| 不可测 | 字符串散落在业务文件里，无法做快照对比 |
| 隐式约束 | 「prompt 必须含 json 字样」这类 provider 怪癖只存在于某个调用点 |

工程化的目标不是把 prompt 写得更花，而是：**把约束收敛到一处，让新增能力只改一层。**

---

## 二、四层拆分法

```
角色层（who）      → 决定视角与语气，极少变
通用纪律层（how）  → 输出格式硬约束，几乎不变
场景层（context）  → 业务变量，每次调用不同
输出契约层（what） → 精确 JSON 样例，按能力区分
```

组装函数形如：

```ts
export function buildSystemPrompt(kind: PromptKind, scene?: string): string {
  return [ROLES[kind], OUTPUT_DISCIPLINE, sceneLine(scene), CONTRACTS[kind]]
    .filter(Boolean)
    .join('\n\n')
}
```

关键在 `kind` 只切换「角色」和「契约」两层，通用纪律永远复用同一份。这就是 Day4 新增文案能力时，表单生成零回归的原因。

---

## 三、纯函数带来的三个实际收益

1. **快照可测**：同样输入必得同样输出，可直接断言prompt内容，不必真调模型。
2. **版本可追踪**：导出 `TEMPLATE_VERSION`，prompt 变更可以像代码一样被 review。
3. **调用点变薄**：API 路由里只剩 `buildSystemPrompt('copy', scene)`，不再有长字符串。

注意一个反直觉点：prompt 是字符串，但**组装它的过程应该像写代码一样对待**——确定、可测、有版本。

---

## 四、provider 怪癖要收敛，不要散落

DeepSeek 的 JSON mode 要求 prompt 中出现 `json` 字样，否则直接 400。这类约束如果写在每个调用点，迟早漏掉一个。

正确做法：

```ts
export function buildUserPrompt(kind: PromptKind, requirement: string): string {
  const label = kind === 'form' ? '表单' : '文案'
  return `请以 JSON 格式生成${label}：${requirement}`
}
```

把 provider 的怪癖封装成模板层的一部分，调用方不需要知道它的存在。同一思路适用于 `maxOutputTokens`、`warnings` 过滤等。

---

## 五、版本差异的查证方法：以本机类型定义为准

Day4 遇到的具体案例：

- 官方 v7 changelog：`system` 改名为 `instructions`
- 本机 `ai@7.1.15`：`generateTextInternal` 类型签名里 `system` 与 `instructions` 都存在

决策是**沿用已跑通的 `system`**，而不是照文档全量改名。查证的目的不是追新，而是判断「改了会不会有收益、有没有风险」。

查证顺序建议：

1. 先查本机 `node_modules/**/*.d.ts` 的真实签名（最权威，决定能不能编译）
2. 再查官方 changelog / 文档（了解方向与废弃计划）
3. 二者冲突时，以本机为准，并在复盘里记录差异与决策依据

这一条在 W2 Day2 的 `supportsStructuredOutputs` 上也验证过：网页说法与 provider 源码不一致时，源码赢。

---

## 六、AI 输出的边界：schema 校验与 normalize 分工

模板解决的是「模型输出什么结构」，但模型永远可能不听话。两层防线缺一不可：

| 层 | 职责 | 失败策略 |
|---|---|---|
| Zod schema | 校验结构（字段存在、类型正确、benefits 固定 3 条） | 结构错则整次失败，带原始文本便于排查 |
| normalize | 清洗数值（trim、截断、去重、key 兜底） | 脏数据收敛，不让「多写几个字」毁掉整次生成 |

原则：**结构错误要暴露，内容瑕疵要兜底。** 两者混在一起，要么误杀正常输出，要么放过真错误。

---

## 七、面试可复述的三句话

1. JSON mode 下 schema 不发给模型，prompt 就是唯一的结构指令，所以我把 prompt 拆成可组合片段当代码维护。
2. provider 的怪癖（比如必须含 json 字样）收敛在模板函数里，调用方不感知。
3. 文档与本机版本冲突时，本机类型定义优先；已验证的调用不做无收益的改名。

---

## 参考

- 实现：`03-content-copilot/lib/prompt-template.ts`、`lib/ai.ts`、`lib/copy-contract.ts`
- 复盘：`前端转AI应用-W2Day4复盘.md`
- 配图：`W2Day4-模板骨架与双能力链路.svg`

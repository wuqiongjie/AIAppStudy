# 前端转 AI 应用：W2 Day4 复盘 — Prompt 模板系统化与文案生成落地

> 日期：2026-12-22（周二）。对应 `前端转AI应用-全职6周时间规划.md` W2/W3。
> 主题：把散落的长字符串升级为可组合模板骨架，并用同一骨架补齐项目③缺失的「文案」一半。
> 过关标准：W2 Day3 待办的前两项（Prompt 模板系统化 + 文案生成能力）全部完成。状态：**全部通过**。

---

## 一、今日定位：补上 content-copilot 的另一半

项目③从 Day2 起名叫 content-copilot，但两天过去实际只做完了「表单 Copilot」。W3 的验收要求写的是「文案表单 Copilot 完成」，文案这一半一直是空的。

今天同时解决两个问题：

1. **结构问题**：system prompt 是 `form-contract.ts` 里的一个长字符串。要加文案能力就得再抄一遍「只输出 JSON / 不要代码块 / key 用英文」这类通用规则，两处必然随时间漂移。
2. **能力问题**：新增文案生成，但必须与表单共用骨架，而不是另起炉灶再写一套。

一句话概括今日的判断：**模板层是地基，文案能力是验证这块地基的第一种新用法。**

---

## 二、查证先行：两个结论改变了写法

延续 W2 Day1/Day2 的教训——网页文档与本机版本不一致时，以本机类型定义为准。

| 查证项 | 网页结论 | 本机事实 | 决策 |
|---|---|---|---|
| `system` 与 `instructions` | 官方 v7 changelog 称 `system` 改名为 `instructions` | 本机 `ai@7.1.15` 的 `generateTextInternal` 签名两者都接受 | 沿用已实测跑通的 `system`，不引入无谓回归 |
| 是否有官方 prompt 模板引擎 | 未见内建模板能力 | 官方实践就是模板字符串自行组合 | 自研四层片段，不引入额外依赖 |

`system` 这个点尤其值得记：如果照 changelog 直接把现有调用全改成 `instructions`，虽然大概率能跑，但等于在没有回归需求的情况下动了已验证的代码。查证的价值不在于「知道新名字」，而在于「判断该不该改」。

---

## 三、模板层设计：四层片段 + 纯函数

![W2 Day4 模板骨架与双能力链路](./W2Day4-模板骨架与双能力链路.svg)

`lib/prompt-template.ts` 把 prompt 拆成四层：

| 层 | 内容 | 变更频率 |
|---|---|---|
| 角色层（who） | 表单：资深产品设计师；文案：资深营销文案专家 | 低 |
| 通用纪律层（how） | 只输出一个 JSON、不包外层、不要代码块、必须合法 JSON | 极低 |
| 场景层（context） | 可选的业务场景变量，注入行业用语与关注点 | 每次调用 |
| 输出契约层（what） | 精确 JSON 样例 + 字段规则，JSON mode 下真正的「结构指令」 | 按能力区分 |

三个设计要点：

1. `buildSystemPrompt(kind, scene)` 是**纯函数**，同样输入必得同样输出，便于快照测试与 prompt 版本对比；导出 `TEMPLATE_VERSION` 标识当前版本。
2. DeepSeek JSON mode 强制要求 prompt 中出现 `json` 字样，否则返回 400。这个约束收敛进 `buildUserPrompt()` 一处，调用方不再各自拼接。
3. 表单契约完整保留 Day2/Day3 的既有规则（key 英文标识符、options 仅 select、type 四选一），零回归。

---

## 四、改动清单

| 文件 | 作用 |
|---|---|
| `lib/prompt-template.ts` | **新增**：四层可组合模板，表单与文案共用骨架 |
| `lib/ai.ts` | **新增**：provider 与模型解析收敛到一处，两个 API 共用 |
| `lib/copy-contract.ts` | **新增**：文案 Zod 契约 + `normalizeGeneratedCopy()` 兜底 |
| `app/api/copy/route.ts` | **新增**：文案生成端点，参数校验 + 模板组装 + 结构化输出 |
| `lib/form-contract.ts` | `SYSTEM_PROMPT` 改为从模板层派生，保留历史导出名 |
| `app/api/generate/route.ts` | provider 改用共享配置，调用方式不变 |
| `app/page.tsx` | 标签页并列「文案 / 表单」，新增文案输入、预览、复制 JSON |
| `app/globals.css` | 标签页、场景输入、文案预览样式 |

保持不动的部分：表单定义入库、`/api/forms/**` 通用提交端点、动态校验、数据面板。Day3 的闭环完整保留。

---

## 五、文案生成链路

契约是 `headline` / `subheadline` / `benefits`（固定 3 条）/ `cta`。与表单同构的处理方式：

- **schema 只做结构校验**，不因为「模型多写了几个字」就让整次生成失败；
- **normalize 做字段级截断**，异常长输出被收敛，正常结果原样保留；
- **参数校验在入口**：空需求 400、`scene` 非字符串 400；
- 前端把结构化结果直接渲染成落地页首屏，并提供「复制 JSON」。

真实输出样例（带场景「面向都市白领的高端瑜伽馆」）：

```json
{
  "headline": "都市白领专属高端瑜伽，重塑身心平衡",
  "subheadline": "专为忙碌职场人设计：午休/下班后灵活时段，小班教学+私教定制，零基础也能轻松入门。",
  "benefits": ["零基础体验课，轻松入门", "一对一定制私教，精准提升", "灵活时段约课，午休下班皆可"],
  "cta": "立即预约体验课"
}
```

---

## 六、踩坑与修正

| 现象 | 根因 | 修复 |
|---|---|---|
| `tsc` 报 TS1005: `}` expected（page.tsx:95） | 重写页面时，三元表达式分支结尾误写成 `))}`，多一个右括号 | 改为 `)}`；前置 `npx tsc --noEmit` 第一时间拦住 |

这是本次唯一的问题，且属于手写 JSX 的笔误而非 API 用法错误。把类型检查放在构建之前，代价很低，定位成本也低。

---

## 七、验收结果

生产构建零警告，`/api/copy` 路由正确注册；真实 DeepSeek API 端到端 14 项检查全绿：

| 检查项 | 结果 |
|---|---|
| 首页 200、包含两个能力标签 | ✓ |
| 空文案需求 400、非法 scene 类型 400 | ✓ |
| 文案生成 A（带场景）200，四字段完整 | ✓ |
| 文案 A benefits 固定 3 条且非空 | ✓ |
| 文案生成 B（不带场景）200，结构正确 | ✓ |
| 表单生成 200，返回 formId | ✓ |
| 表单字段 key 合法且唯一 | ✓ |
| 有效提交 201、strict 拒绝越界字段 | ✓ |

每次调用仍带 `responseFormat unsupported` 警告，属 Day2 已确认的预期行为。

---

## 八、可以直接讲给面试官的三句话

1. JSON mode 下 schema 不发给模型，prompt 就是唯一的结构指令，所以我把它拆成可复用片段，新增能力只需替换输出契约一层。
2. 表单与文案共用同一套模板骨架和 provider 配置，通用约束只维护一份，避免两处规则随时间漂移。
3. AI 输出先过 normalize 再展示：字数超标被截断，而不是让整次生成失败——把不确定性收敛在边界上。

这段能讲清楚，就从「会调 AI API」进一步走到「会做 AI 应用的工程化抽象」。

---

## 九、下午续：流式结构化输出（边生成边渲染表单）

上午完成模板层与文案能力后，下午推进 Day3 遗留的「边生成边渲染」。

![W2 Day4 下午续：流式结构化输出](./W2Day4下午续-流式结构化输出.svg)

### 9.1 查证纠正了待办里的 API 名

待办原本写「用 `streamObject`」。查本机 `ai@7.1.15` 类型定义发现：`streamObject` 已标记 `@deprecated — Use streamText with an output setting instead`。因此改用 **`streamText` + `Output.object`**，流式片段属性为 `partialOutputStream`（`experimental_partialOutputStream` 同样是旧别名）。

这是 W2 第三次靠「查本机定义」避免写废弃 API：第一次是 Provider Registry 旧别名，第二次是 `supportsStructuredOutputs`，这次是 `streamObject`。

### 9.2 实现要点

| 文件 | 作用 |
|---|---|
| `app/api/generate/stream/route.ts` | **新增**：SSE 端点，`partial` / `done` / `error` 三类事件 |
| `app/page.tsx` | 表单区新增「流式生成」按钮；`StreamPreview` 宽容渲染 DeepPartial；SSE 分帧解析 |
| `app/globals.css` | 按钮列、绿色流式按钮、生成进度样式 |

三条纪律：

1. **片段只用于预览，绝不入库**。`partialOutputStream` 给的是未校验的 `DeepPartial`，最终仍由 `output` 给出完整对象、走同一个 `normalizeGeneratedForm()` 边界——流式与非流式两条链路在入库处合一，行为不会分叉。
2. **SSE 按 `\n\n` 分帧并保留残包**。一个 `data:` 事件可能跨多个网络 chunk，必须维护 buffer，不能假设一次 `read()` 就是一帧。
3. **宽容渲染**。片段里 title 可能只有半句、fields 可能缺 label，`StreamPreview` 用占位符兜底，避免渲染阶段报错中断流。

### 9.3 验证结果

生产构建零警告（`/api/generate/stream` 正确注册），真实 DeepSeek API 12 项检查全绿：

- 66 个 partial 片段依次到达，字段数轨迹 `0→1→2→3→4` 单调不减；
- 无 error 事件，恰好一个 done，携带合法且唯一的 key；
- 流式生成的表单按 formId 可取回、可正常提交；
- 原 `/api/generate` 非流式端点零回归。

---

## 十、晚间续：结构化重试 + 推理折叠（用户「继续今天的学习」推进遗留两项）

上午与下午续分别完成模板层/文案与流式输出后，把清单里剩下的两项遗留一次性收掉：项目③的「schema 生成失败自动重试」与项目①的「reasoner 推理折叠展示」。

![W2 Day4 晚间续：重试与推理折叠](./W2Day4晚间续-重试与推理折叠.svg)

### 10.1 重试：补上 SDK 覆盖不到的那一层

查证本机 `ai@7.1.15` 的类型定义得到决定性结论：`maxRetries`（默认 2）只对 provider 层可恢复错误生效（`APICallError.isRetryable`，如 429/5xx/网络抖动）。模型吐出的文本过不了 Zod 校验时抛的是 `NoObjectGeneratedError`，其内部 cause 是 `TypeValidationError` / `JSONParseError` / `NoContentGeneratedError` —— **SDK 不会重试这类错误**，而这恰是 DeepSeek JSON mode 下最常见的失败形态。

因此新增 `lib/structured-retry.ts`，把重试分三类处理，职责与 SDK 内置层严格分离：

| 错误类别 | 判定 | 策略 |
|---|---|---|
| 结构输出错误 | `NoObjectGeneratedError` 等 4 类 `isInstance` | 应用层指数退避重试，第 2 次起追加更强结构指令 |
| provider 可恢复错误 | `APICallError.isRetryable` | 交给 SDK 内置 `maxRetries`，本层不重复重试，避免放大调用次数 |
| 不可恢复错误 | 400/401/403/404/422、`AbortError` | 立即上抛，不浪费调用 |

三个设计要点：

1. **退避 + 抖动**：`baseDelay * 2^(n-1) + random(50)`，默认 3 次尝试（首次 + 2 次重试）。
2. **重试提示只在第 2 次起追加**（`withRetryHint`），首次请求不背冗余约束，保持已验证行为。
3. **可观测**：返回 `attempts` 字段，一次成功为 1，重试后 >1；前端显示「结构校验重试 N 次后成功」。

### 10.2 流式重试：片段已推出，必须先重置预览

流式端点更棘手——结构校验失败发生在流末 `await result.output`，此时 partial 片段已经推送给前端。第 2 次尝试前先发一个 `retry` SSE 事件，前端收到后清空 `StreamPreview` 再接收新一轮片段，避免两轮残片叠加。协议从三类事件扩为四类：`retry` / `partial` / `done` / `error`。片段只预览不入库的纪律不变。

### 10.3 推理折叠：缺口在前端，不在服务端

查证链路：`@ai-sdk/openai-compatible`（`dist/index.js:852`）把 DeepSeek reasoner 的 `delta.reasoning_content` 映射为 `reasoning-delta`，SDK 的 UI runtime 把它聚合成 `{ type:'reasoning', text, state }` part。**服务端 `toUIMessageStream` 已完整处理**，缺口只在 `page.tsx` 只取 `type==='text'` 的 part，把推理增量丢了。

改动：抽出纯函数 `textOf()` / `reasoningOf()` 分离两类 part；新增 `ReasoningFold` 组件用 `<details>` 默认折叠展示推理，摘要实时显示字数与「生成中」。普通模型（deepseek-chat）无 reasoning part，`reasoningOf` 返回空、不渲染折叠块，零回归。

一个查证细节：终端用 `grep/sed` 按字节切 SSE 时中文推理显示成乱码，一度以为是编码 bug；改用 Node `TextDecoder('utf-8')` 正确解析后确认流数据完整、无 U+FFFD——是 shell 工具链按字节处理的显示假象，前端走的解码路径本就是对的。

### 10.4 验证结果

- **重试工具**：8 项受控单测全绿（结构错误退避重试 2 次后成功、耗尽抛出、非结构错误仅尝试 1 次、`onAttempt` 轨迹、重试提示仅第 2 次起追加）。
- **项目③构建**：tsc 零错误、生产构建零警告；真实 DeepSeek API 6 项端到端全绿（参数校验、文案四字段、表单 key 唯一、流式 62 片段 + done、按 formId 回取提交），三条链路零回归。
- **项目①构建**：tsc 零错误、生产构建零警告；4 项 part 解析单测全绿；真实 reasoner 端到端确认 199 个 `reasoning-delta` + 68 个 `text-delta`，`reasoningOf` 正确分离、UTF-8 中文完整。

---

## 十一、明日待办

- W3 启动项目② PDF 知识库：解析 → 分块 → Embedding
- （已完成，本日收尾）schema 生成失败自动重试 ✓
- （已完成，本日收尾）reasoner 的 `reasoning-delta` 折叠展示 ✓

---

## 十二、提交记录

- `feat: W2 Day4 文案生成与 Prompt 模板骨架`：模板层、共享 provider、文案契约与接口、双能力前端、复盘与配图。
- `feat: 流式结构化输出——streamText + Output.object 边生成边渲染`：SSE 端点、宽容预览、复盘下午续与配图。
- `feat: 晚间续——结构化重试与 reasoner 推理折叠`：重试工具与三端点接入、retry 事件、推理折叠组件，复盘与配图。

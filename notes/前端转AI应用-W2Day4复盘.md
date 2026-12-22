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

## 十、明日待办

- schema 生成失败自动重试（当前直接报错）
- reasoner 的 `reasoning-delta` 折叠展示（Day1 遗留）
- W3 启动项目② PDF 知识库：解析 → 分块 → Embedding

---

## 十一、提交记录

- `feat: W2 Day4 文案生成与 Prompt 模板骨架`：模板层、共享 provider、文案契约与接口、双能力前端、复盘与配图。
- `feat: 流式结构化输出——streamText + Output.object 边生成边渲染`：SSE 端点、宽容预览、复盘下午续与配图。

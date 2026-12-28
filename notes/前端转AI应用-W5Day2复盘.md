# 前端转 AI 应用：W5 Day2 复盘 — 流式 Tool Calling 与确定性指标工具

> 日期：2026-12-28（周一，W5 Day1 同日续）。对应 `前端转AI应用-全职6周时间规划.md` W5「Agent」第 2 日。
> 主题：扩展第 3 个确定性计算工具 `compare_document_metrics`，实现流式 tool_calls 与 SSE 进度/中断，用 20 题对照评测量化多工具收益。
> 过关标准：**流式逐帧可见、中断可传播、数值计算由代码确定性完成、工具集与系统提示严格一致、三组对照可量化复核**。

---

## 一、今日定位：从「能跑通」到「知道什么时候值得加工具」

Day1 的结论很克制：3 份文档、工具描述已列明领域时，双工具 ReAct 与单工具基线均 16/16，但多付 14.6% token。这意味着「工具数量」本身不是能力指标，Day2 必须换一类任务来验证编排价值。

选择的任务类型是**确定性数值计算**：页数、字符数、分块数、分块大小/重叠、平均块长、向量维度的排序、求差、求和。模型可以从检索文本里读到零散数字，但精确比较与差值计算属于代码更擅长的部分。同时补上前端体验闭环：Day1 需等整条 ReAct 循环结束才看到结果，Day2 通过 SSE 实时推送每一步决策与工具进度，并支持随时中止。

边界控制：不改项目②的检索、重排与拒答逻辑；新增工具只消费 `/api/index` 的脱敏目录指标；保留 `dual`（Day1 两工具）与 `single`（仅检索）两条基线以便同集对照。

---

## 二、方案设计：四个关键决策

| 决策点 | 取舍 | 理由 |
|---|---|---|
| 第 3 个工具形态 | `compare_document_metrics`：字段白名单 + 确定性统计，不生成业务结论 | 与 Day1「工具只给证据不生成答案」一致；把心算移出概率模型 |
| 流式实现 | 原生 SSE + `chatWithToolsStream`，不引入 Agent 框架 | 能直接看清 `tool_calls[index]` 分片重组、usage 落账与中断传播 |
| 对照实验 | 新增 `toolset` 维度（triple / dual / single），系统提示按工具集动态生成 | 避免提示词提及未挂载工具污染基线；三组共用同一 20 题评测集 |
| 中断与成本 | `request.signal` 透传；配额不退还；已完成轮次 token 按 usage 补记 | 防止反复启停绕过限流，也避免中断成为免费探测 |

---

## 三、链路总览

![W5 Day2 流式 Tool Calling 与确定性指标工具链路](./W5Day2-流式ToolCalling与确定性指标工具.svg)

入口 SSE 网关 → 流式模型决策（content 增量 / tool_calls 分片重组 / 末尾 usage）→ 三工具注册表（目录、指标对比、原文检索）→ SSE 事件流与前端实时面板 → 20 题三路线对照评测。

---

## 四、改动清单

| 文件 | 作用 |
|---|---|
| `lib/agent/types.ts` | 新增 `AgentToolset`、`AgentStreamEvent`、`EvalCase.expectedNumbers`、指标工具来源与评测数值命中字段 |
| `lib/agent/tools.ts` | 新增 `METRICS_TOOL_NAME` 与 `runCompareMetrics`；`loadToolSpecs` 支持 triple/dual/single；修复目录工具 `docName` 缺失 |
| `lib/agent/llm.ts` | 新增 `chatWithToolsStream`：按 `index` 累积 `tool_calls`，逐片回调 `onDelta`，捕获末尾独立 usage |
| `lib/agent/react.ts` | `buildSystemPrompt(toolset)` 按工具集生成规则；`runAgent` 接入 `signal` 与 `onEvent`，覆盖全部步骤、工具、错误与收口事件 |
| `app/api/agent/stream/route.ts` | **新增** SSE 主入口，事件帧推送、中断传播、配额与 token 入账 |
| `app/api/agent/run/route.ts` / `tools/route.ts` / `eval/route.ts` | 透传 `toolset`；工具清单暴露可用工具集 |
| `lib/agent/eval.ts` / `data/agent-eval-set.json` | 评测集 16 → 20 题（新增 4 题 `numeric_compare`）；数值题要求关键词 + `expectedNumbers` + 指标工具真实调用 |
| `app/page.tsx` / `app/layout.tsx` | 工具集选择器、流式运行与中止按钮、实时进度面板、预设 p5/p6、20 题评测明细 |
| `scripts/verify-day1.mjs` / `verify-day2.mjs` / `verify-browser.mjs` | Day1 回归更新；Day2 29 项 API/工具/流式/中断/对照断言；本机 Chrome 交互验收 |

---

## 五、实现取舍与关键细节

1. **流式 tool_calls 的分片重组**：`delta.tool_calls` 按 `index` 分片，`id` 与 `function.name` 通常只在首片出现，`arguments` 跨多片拼接。实现用 `Map<number, {id,name,arguments}>` 累积并按 index 排序；DeepSeek 实测确认 `usage` 位于 `choices: []` 的末尾独立 chunk，必须显式读取，否则流式 token 恒为 0。
2. **SSE 事件契约**：`status → step_start → model_delta* → tool_call → tool_result* → step_end → done → [DONE]`。`tool_call` 与 `tool_result` 都带 `callId`，与 `role='tool'` 回填的 `tool_call_id` 一致，前端据此精确匹配单轮并行工具，不依赖数组下标。
3. **指标的边界与可修正性**：`metric` 白名单与 `docIds` 过滤均做严格校验，非法参数标 `retryable=true` 回填模型自修正；返回值只含结构化统计与「不包含文档正文事实」说明。系统提示第 4 条明确区分两类来源：正文事实必须附 `[docId#P页]`，目录统计标注「知识库目录统计」，禁止编造页码。
4. **中断语义**：前端 `AbortController` → 服务端 `request.signal` → `AbortSignal.any([request.signal, timeout])` 透传到模型与工具 HTTP。配额在请求入口消耗一次且不退还；若中断发生在至少一轮模型调用之后，`runAgent` 返回的累积 usage 由 SSE 路由补记，避免成本漏算。
5. **系统提示与工具集一致性**：`buildSystemPrompt(toolset)` 仅在挂载对应工具时加入该工具规则。这是对照实验的必要前提，详见第七节踩坑。

---

## 六、实测对照

### 6.1 20 题三路线对照（10 正正文 + 4 正数值 + 6 负，DeepSeek chat）

| 路线 | 总体正确率 | 数值题 | 负样本拒答率 | 正文引用率 | 平均步数 | 平均工具调用 | 平均耗时 | 总 token |
|---|---|---|---|---|---|---|---|---|
| **triple（目录+指标+检索）** | **1.0000（20/20）** | **4/4** | **1.0000** | 1.0000（10/10 正文题） | 2.60 | 2.40 | 5751ms | 113719 |
| dual（Day1 双工具） | 0.8000（16/20） | 0/4 | 1.0000 | 1.0000（正文题） | 2.75 | 2.40 | 5602ms | 93052 |
| single（仅检索） | 0.7500（15/20） | 0/4 | 1.0000 | 1.0000（正文题） | 2.15 | 2.05 | 6319ms | 75488 |

说明：表中总体「正样本引用率」为 0.7143（triple），是因为 4 道数值题按口径不要求页码引用；10 道正文事实题的引用率三条路线均为 1.0000。

### 6.2 成本与收益拆解

- triple 相对 dual：**+4 题正确（+20.0 个百分点），+20667 token（+22.2%），延迟 +149ms（+2.7%）**；16 道 Day1 老题两条路线均全对，差异全部来自 4 道数值题。
- triple 相对 single：**+5 题正确（+25.0 个百分点），+38231 token（+50.6%），延迟 -568ms（-9.0%）**；single 在 C01–C04 上反复检索无效、A04 限定范围题也出现一次漏答，反而平均耗时更长。
- 结论：与 Day1「同类检索工具无边际收益」不同，Day2 新增的是**能力维度而非信息维度**，因此在数值题上产生 0/4 → 4/4 的质量跃迁；代价是约 22% token。工程上可按问题类型路由工具集（含比较/排序/求差意图时启用 triple），而不是无条件常驻。

### 6.3 流式与中断实测

- SSE 单次运行推送 152 帧，`model_delta` 逐片累积文本与 `done.result.answer` 逐字一致；`done` 携带 token 与配额快照。
- 中断测试：收到首个 `tool_result` 后立即中止，客户端及时断开；服务端已完成轮次的 usage 补记入账（约 1496 token），日配额消耗 1 次且不退还。

---

## 七、关键实测发现与踩坑

**发现 1：系统提示提到未挂载工具会污染对照基线。** 初版提示第 2、4、9 条无条件列出 `list_knowledge_documents` 与 `compare_document_metrics`，双工具/单工具基线因此回答「compare_document_metrics 不可用，无法回答」，看似合理实则是评测设计错误。改为 `buildSystemPrompt(toolset)` 后，dual 稳定在 16/20（Day1 老题全对，仅 4 道数值题失败），对照才成立。

**发现 2：中断后的成本入账有异步竞态。** `runAgent` 中止时 `finish()` 仍会发出 `done` 事件，但客户端已断开，服务端 `recordTokens` 与客户端快照读取之间存在短暂竞态。验收脚本改为轮询等待入账完成，避免把异步记账误判为漏记；同时服务端补上 `!doneEmitted && result.usage.totalTokens > 0` 的兜底分支。

**发现 3：目录工具的 `docName` 在 Day1 一直是 `undefined`。** 项目② `/api/index` 返回的是 `filename` 而非 `docName`，Day1 直接读 `d.docName` 导致目录工具结果缺少可读文档名。Day2 修正为 `d.docName ?? d.filename`，并补验收断言。

**踩坑 4：验收脚本把 `toolMessage.content` 当对象读。** 后端 `makeMessage` 会把 payload 序列化为字符串，脚本需先 `JSON.parse`；同类问题在 Day1 和 Day2 各出现一次，已统一修正。

**踩坑 5：Next dev 自动改写 `tsconfig.json`。** 使用全新 `NEXT_DIST_DIR` 启动后，Next 会把 `.next-day2-*/types` 追加进 `include`；验收完成后需恢复为干净配置，避免污染仓库。

---

## 八、验证数据与已知局限

- `tsc --noEmit` 零错误；`scripts/verify-day1.mjs` **32 项回归断言全绿**；`scripts/verify-day2.mjs` **29 项 API / 工具 / 流式 / 中断 / 对照断言全绿**；本机 Google Chrome 驱动 `scripts/verify-browser.mjs` 交互断言全绿、0 条 JS 异常。
- 已知局限：① 中断时若尚未完成任何模型轮次，流式最后一个 usage chunk 不会到达，token 记账为 0，只能按已完成轮次估算；② 数值题评测依赖 `expectedNumbers` 字面命中，同义表达（如「十五」）会被误判，当前语料下未出现；③ 配额仍为单机内存态且 `x-client-id` 可伪造；④ 20 题评测集规模有限，结论只适用于当前三文档语料与 DeepSeek chat；⑤ 前端流式面板在单轮并行工具时依赖 `callId` 匹配，注释与验收已覆盖但极端乱序仍需更多实测。

---

## 九、下一阶段与提交记录

- **下一阶段（W5 Day3）**：引入会话记忆（对话历史压缩与跨轮指代消解）或 LangGraph 状态机，处理多轮任务与工具失败后的恢复策略；补 W4 RAG 作品集 writeup。
- **提交记录**：项目④代码、评测集、验收脚本、复盘/知识点/配图与 README 同步更新；`.env.local`、`.next*`、`.tmp/` 与 Next 自动生成的 `AGENTS.md` 保持未跟踪。

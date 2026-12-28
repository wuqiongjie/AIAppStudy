# 前端转 AI 应用：W5 Day3 复盘 — 会话记忆、显式状态机与工具失败恢复

> 日期：2026-12-28（周一，W5 Day1/Day2/Day3 同日推进）。对应 `前端转AI应用-全职6周时间规划.md` W5「Agent」第 3 日。
> 主题：为项目④补齐会话记忆与跨轮指代消解、具名状态流转、工具失败有界恢复，并用 9 场景 26 轮对照量化收益与成本。
> 过关标准：**跨轮指代可消解、历史压缩可复现、状态与恢复动作可观测、失败恢复有界不空转、既有 Day1/Day2 验收全量回归通过**。

---

## 一、今日定位：从「单轮调工具」到「可持续对话的 Agent」

Day1 跑通 Tool Calling 与有界 ReAct，Day2 补齐流式进度与确定性指标工具，但两条路线都停留在**单轮请求**：每次 `POST /api/agent/run` 都从空白 `messages` 起步，用户一旦说「它里面…」「后者…」「比最少的多多少」，模型就无法定位实体。

Day3 的核心判断是：**记忆不应直接充当证据**。如果把历史回答塞进回答上下文，历史里的 `[docId#P页]` 会被模型复用成当前轮的依据，一旦文档更新或历史曾拒答，就会变成幻觉。因此把记忆定位为「消解层」——只负责把带指代的问题改写成自包含检索问题，回答上下文仍严格只含本轮工具证据。

同时把此前隐式的 for 循环升级为具名状态机，并补上工具失败的分层恢复策略（瞬时重试、参数自修正上限、熔断降级），避免上游抖动时 Agent 空转或无限重试。

---

## 二、方案设计：四个关键决策

| 决策点 | 取舍 | 理由 |
|---|---|---|
| 记忆注入方式 | 仅喂给改写器，不进回答上下文 | 防止历史引用污染当前证据，保持「引用必来自本轮工具」的不变量 |
| 历史压缩 | 确定性结构化折叠（四段摘要 + 最近 2 轮原文） | 零 token、可单测、可复现；模型摘要易引入新数字与措辞幻觉 |
| 改写调用 | 路由触发 + 四道安全校验 + 失败回退原问题 | 自包含话题切换不浪费调用；挡住新数字、新引用与「后者」错绑 |
| 失败恢复 | 分类有界动作（1 次退避重试 / 2 次改参 / 3 次失败熔断） | 恢复必须可终止，且不能绕过 Day1 的配额与步数治理 |

---

## 三、链路总览

![W5 Day3 会话记忆、显式状态机与工具失败恢复链路](./W5Day3-会话记忆与工具失败恢复.svg)

会话入口 → 显式状态机（LOAD_TOOLS → REWRITE_QUERY → DECIDE ⇄ EXECUTE_TOOLS → RECOVER → FINALIZE / ABORT）→ 记忆压缩与指代消解 → 三工具 ReAct + 有界恢复 → SSE 三类新事件与 9 场景对照评测。

---

## 四、改动清单

| 文件 | 作用 |
|---|---|
| `lib/agent/memory.ts` | **新增** 会话存储、轮次与文档顺序记录、确定性压缩、改写路由与四道安全校验 |
| `lib/agent/recovery.ts` | **新增** 错误分类、有界退避重试、参数自修正上限、熔断降级与 `RecoveryTrace` |
| `lib/agent/types.ts` | 新增 `AgentStateName`、`RecoveryTrace`、`AgentRunResult.states/memory/recoveries`、SSE `state/memory/recovery` 事件与工具执行追踪字段 |
| `lib/agent/react.ts` | 接入 `transition()` 状态机、改写与历史回写、恢复执行包装；改写 token 并入 usage |
| `lib/agent/eval.ts` | 拒答词表补「无法确定 / 缺少上下文」，对齐多轮澄清型拒答 |
| `lib/agent/llm.ts` | `AgentLLMError` 去掉构造器参数属性语法，兼容 Node 原生 TypeScript 剥离单测 |
| `app/api/agent/sessions/route.ts` | **新增** 会话列表 / 详情 / 新建 / 删除，按 `clientId__sessionId` 隔离 |
| `app/api/agent/multi-turn-eval/route.ts` | **新增** 多轮评测元信息与执行（memory / stateless 两路线，可按场景 ID 过滤） |
| `app/api/agent/run/route.ts` / `stream/route.ts` | 透传 `sessionId`；`run` 仅在 `AGENT_ENABLE_FAULT_INJECT=1` 时接受本机故障注入 |
| `data/multi-turn-eval.json` | **新增** 9 场景 26 轮多轮评测集（指代、省略、拒答保持、拼接陷阱、压缩长链、话题切换） |
| `lib/agent/multi-turn-eval.ts` | **新增** 多轮评测器，分项统计正确率、改写命中、压缩、成本与恢复动作 |
| `app/page.tsx` / `app/layout.tsx` | 会话 ID / 新建 / 清空、状态机流转条、记忆与改写明细、恢复徽标、多轮评测面板 |
| `scripts/verify-day3.mjs` / `verify-day3-browser.mjs` | **新增** 38 项 API/单测断言与 18 项本机 Chrome 交互断言 |
| `scripts/verify-day1.mjs` / `verify-day2.mjs` | 适配自然语言措辞与状态事件前置，保持向前兼容 |

---

## 五、实现取舍与关键细节

1. **记忆与证据隔离**：`buildMemoryContext` 只生成给改写器的 `historyPrompt`，主 ReAct 的 `messages` 始终以「系统提示 + 消解后问题」初始化；每轮结束才通过 `appendTurn` 回写会话，且仅 `final_answer / max_steps` 回写，避免中止或工具致命错误污染历史。
2. **文档顺序记录**：`SessionTurn.docOrder` 记录本轮回答中引用文档首次出现的顺序，并写入 `historyPrompt` 的 `（文档顺序：docA → docB）`，为「前者/后者」绑定提供确定性依据。
3. **恢复策略与既有守卫的叠加**：重复调用指纹守卫仍在 `executeWithRecovery` 之前拦截，不计入上游连续失败；`toolRecovery: false` 可关闭恢复层以做对照（默认开启）。
4. **改写 token 记账**：改写是独立 LLM 调用，在 `react.ts` 中并入 `usage`；因此 SSE `done.result.usage.totalTokens` 与 `/api/run` 的 token 统计都包含改写成本，SSE 中断的 token 补记链路无需改动。
5. **故障注入边界**：仅 `/api/agent/run` 在 `process.env.AGENT_ENABLE_FAULT_INJECT === '1'` 时解析 `faultInject`，用于本机验收；生产环境该字段恒为 `undefined`。

---

## 六、实测对照

### 6.1 9 场景 26 轮：无记忆基线 vs 会话记忆（DeepSeek chat）

| 路线 | 轮次正确率 | 场景全通过 | 负样本拒答率 | 必改写命中率 | 自包含不改写尊重率 | 压缩场景 | 平均步数 | 平均耗时 | 总 token |
|---|---|---|---|---|---|---|---|---|---|
| 无记忆基线 | 0.9615（25/26） | 0.8889（8/9） | 1.0000 | — | 1.0000 | 0 | 2.42 | 3595ms | 118054 |
| **会话记忆 + 改写** | **1.0000（26/26）** | **1.0000（9/9）** | 1.0000 | **1.0000** | 1.0000 | **1** | 2.62 | 4344ms | 134831 |

- 记忆路线多付 16777 token（+14.2%），其中改写器 6931 token（+5.9%）；平均延迟 +749ms（+20.8%）。
- 唯一失败项（无记忆路线）：M05 T2「后者的止损时限是多少分钟？」因无前文，模型要求澄清而非给出 30 分钟。
- 压缩验证：M09 长链 7 轮触发 1 次确定性压缩，末轮「它保留最近多少个可回滚版本？」在摘要模式下仍正确回答 10 个。

### 6.2 工具失败恢复实测（故障注入）

| 故障模式 | 注入目标 | 实测结果 |
|---|---|---|
| `transient_once` | `search_knowledge_base` 首次 503 | 300ms 退避重试后成功，`attempts=2`、`recovered=true`，最终回答正常 |
| 持续瞬时故障（单测） | 全部失败 | 1 次重试后降级为不可恢复，`retryable=false` |
| 连续失败（单测） | 连续 3 次 fatal | 触发 30s 熔断，后续调用 `attempts=0` 直接降级 |
| `retryable_param`（单测） | 非法 `metric` | 前 2 次回填自修正，第 3 次 `degrade` 停止重试 |

---

## 七、关键实测发现与踩坑

**发现 1：初版「后者」消解错误，安全校验必须覆盖实体顺序。** M05 T2 初版被改写为「《sample-rag-handbook.pdf》中 P1 故障响应时限的止损时限是多少分钟？」——把「后者」错绑到先出现的文档。仅靠数字/引用白名单挡不住，因为改写本身没有引入新数字或新引用。修复为提示词明确先后顺序 + `docOrder` 顺序校验后，该轮通过，记忆路线达到 26/26。

**发现 2：记忆不总是省钱，但在跨轮失败场景下收益明确。** 4 场景子集里记忆路线 token（40666）反而低于无记忆（42231），因为无记忆模型在指代题上反复检索、浪费工具轮次；全量 26 轮中记忆路线因引入改写器净增 14.2% token。结论是：**改写的直接成本固定，收益取决于它避免了多少轮错误检索**。

**发现 3：原生 Node TypeScript 剥离对语法有限制。** 验收脚本直接导入 `memory.ts` / `recovery.ts` 做单测时，`llm.ts` 的构造器参数属性（`readonly status: number`）不被 strip-only 模式支持，且相对导入需带 `.ts` 扩展。已改为显式属性赋值 + `allowImportingTsExtensions`，Next 与 `tsc --noEmit` 均通过。

**发现 4：状态事件前置改变了 Day2 断言假设。** Day2 SSE 脚本原先断言 `types[0] === 'status'`，Day3 的 `LOAD_TOOLS` 状态事件前置后需调整为「包含 status 骨架 + 首事件为 state」，属于可观测性增强而非功能回归。

---

## 八、验证数据与已知局限

- `tsc --noEmit` 零错误；`verify-day3.mjs` **38 项断言全绿**；`verify-day3-browser.mjs` **18 项本机 Chrome 交互断言全绿（0 JS 异常）**。
- 回归：`verify-day1.mjs` **32 项全绿**、`verify-day2.mjs --skip-eval` **27 项全绿**、`verify-browser.mjs` **Day2 浏览器全绿**。
- 已知局限：① 会话与配额均为单机内存态，多实例需 Redis 并绑定真实用户；② 压缩只保留回答首句与引用，细节解释会丢失；③ 改写器的语义消解仍有概率出错，当前校验只覆盖数字、引用与前后者顺序；④ 故障注入开关仅限本机验收；⑤ 26 轮评测集规模有限，结论适用于当前三文档语料与 DeepSeek chat。

---

## 九、下一阶段与提交记录

- **下一阶段（W5 Day4 或 W6 收口）**：补 W4 RAG 与 W5 Agent 的项目作品集 writeup，录屏与部署；若继续深化 Agent，可引入 LangGraph 持久化检查点与 human-in-the-loop 中断恢复，再做越权/提示注入安全评测。
- **提交记录**：`04-research-agent` 代码、评测集、验收脚本、复盘/知识点/配图与 README 同步更新；`.env.local`、`.next*`、`.tmp/` 与 Next 自动生成的 `AGENTS.md` 保持未跟踪。

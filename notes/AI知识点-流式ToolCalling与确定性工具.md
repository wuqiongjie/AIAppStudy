# AI 知识点：流式 Tool Calling 与确定性计算工具（W5 Day2）

> 配套项目：`04-research-agent`（Next.js 16 + TypeScript，端口 3300）  
> 上游工具服务：`02-pdf-knowledge-base` 的 `/api/tools/search` 与 `/api/index`（端口 3200）  
> 配套复盘：`前端转AI应用-W5Day2复盘.md`；配图：`W5Day2-流式ToolCalling与确定性指标工具.svg`

---

## 一、大白话：为什么「多一个工具」不等于「Agent 更强」

W5 Day1 把两个工具接入后，得到了一个反直觉的结论：在 3 份文档、工具描述已列明领域的小语料下，双工具 ReAct 和质量基线一样是 16/16，却多付约 14.6% token。原因不是 Agent 没用，而是**任务类型没有变**——所有题都是「找原文、拼证据」，检索工具已经足够。

Day2 要回答的问题是：什么时候加工具真的带来收益？

答案是当任务出现**信息不对称或确定性计算**时：

- 模型能凭自然语言检索到分块数、页数、字符数，但让模型心算「20 − 5 = 15」「4395 − 1166 = 3229」并把三份文档排序，是让概率模型做本该由代码做的事；
- 目录指标属于结构化元数据，用 `list_knowledge_documents` 拿到的只是文本化列表，缺少统一的排序、极值、差值与合计；
- 因此新增 `compare_document_metrics`：不生成观点、不解释业务，只把 `/api/index` 的指标按字段白名单做确定性计算，再把结构化结果回填给模型组织语言。

一句话：**工具的价值不在数量，而在把模型不擅长的部分（心算、精确统计、外部状态）移出模型。**

---

## 二、OpenAI SSE 流式协议：Tool Calling 的三个关键细节

非流式 `chat/completions` 返回一条完整 JSON；流式设置 `stream: true` 后，服务端持续推送 `data: {...}` 帧，以 `data: [DONE]` 结束。带工具调用时，有三处与纯文本流不同：

1. **`tool_calls` 按 `index` 分片累积**：
   ```
   data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_00_...","type":"function","function":{"name":"list_docs","arguments":""}}]}}]}
   data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{}"}}]}}]}
   ```
   `id` 与 `function.name` 通常只在首片出现，后续片只续写 `arguments` 字符串。因此必须按 `index` 建槽位累积，而不是每片覆盖；一轮返回多个并行 `tool_calls` 时靠 `index` 区分。
2. **`usage` 在最后一个独立 chunk**：同一帧里 `choices: []`、`usage: {...}`。如果只从 `choices[0]` 取 usage，流式模式下 token 统计永远是 0，配额与成本核算失效。加上 `stream_options: { include_usage: true }` 才能稳定拿到。
3. **正文增量与工具增量可能交替出现**：`delta.content` 可能为空串或与 `tool_calls` 同帧出现。前端应把 `model_delta` 当作「实时推理文本」展示，最终回答仍以 `done.result.answer` 为准，避免把工具轮次里的过渡措辞误当答案。

实现上的坑：SSE 按 `\n` 切行，不能假设一个 TCP chunk 就是一帧；需要 `TextDecoder('utf-8', { stream: true })` + 缓冲区拼帧，再按空行 `\n\n` 拆事件。

---

## 三、SSE 事件设计与前端实时渲染

本项目的事件序列：

```
status → (step_start → model_delta* → tool_call → tool_result* → step_end)* → done → [DONE]
```

| 事件                        | 携带信息                              | 前端用途           |
| ------------------------- | --------------------------------- | -------------- |
| `status`                  | 加载工具契约                            | 首屏进度文案         |
| `step_start` / `step_end` | 步号、模型耗时、usage                     | 步骤时间线          |
| `model_delta`             | 单步文本增量                            | 打字机式实时文本       |
| `tool_call`               | `callId`、工具名、参数                   | 调用中卡片          |
| `tool_result`             | `callId`、完整 `ToolExecutionRecord` | 卡片转为成功/失败/守卫状态 |
| `done`                    | 完整 `AgentRunResult` + 配额快照        | 最终回答与轨迹、统计     |

**为什么 `tool_call` / `tool_result` 必须带 `callId`**：模型单轮可并行发出多个 `tool_calls`，若前端按「数组最后一项」匹配结果，并行调用时状态会错位。用 `callId` 精确关联，与后端 `role='tool'` 消息回填的 `tool_call_id` 是同一个约束。

---

## 四、中断（Abort）链路与配额语义

前端 `AbortController` → `fetch(..., { signal })` → 服务端 `request.signal` → `AbortSignal.any([request.signal, AbortSignal.timeout(60_000)])` → 模型 fetch 与工具 HTTP 同时收到中止信号。

三条必须想清楚的语义：

1. **配额不退还**：请求开始时已消耗一次分钟/日配额。若中断可退配额，用户可反复「发起→立即中止」绕过限流；
2. **token 按已完成轮次入账**：流式中断时最后那个 usage chunk 可能永远不到达，但已完成的 `step_end` 事件带有 usage。服务端在 `done` 未触发时，用 `runAgent` 返回的累积 usage 补记，避免中断成为免费探测；
3. **中断不是错误弹窗**：前端把主动中止单独提示「已中止流式运行」，与 401/502 等真实错误区分。

---

## 五、确定性计算工具的边界设计

`compare_document_metrics` 的契约刻意收窄：

- **字段白名单**：`totalPages / chars / chunkCount / chunkSize / chunkOverlap / avgChars / embeddingDimension`，拒绝任意字段，避免把不可数值化内容塞给模型；
- **参数可修正**：`metric` 非法或 `docIds` 不存在时返回 `retryable=true`，由 ReAct 回填给模型自我修正（例如先调 `list_knowledge_documents` 拿准确 docId）；
- **只给结构化统计，不给业务结论**：返回值含 `documents`、`metrics`（每字段的 ranking / max / min / diff / sum）与 `note`，明确「不包含文档正文事实」；
- **不伪造页码引用**：目录统计数值在回答中标注「知识库目录统计」，只有 `search_knowledge_base` 返回的 `ref` 才能写 `[docId#P页]`。系统提示第 4 条明确区分两类来源。

这条边界与 Day1「工具只检索不生成」一脉相承：**工具给证据和确定性计算，结论组织权留在编排层与模型。**

---

## 六、系统提示与工具集必须一致（对照实验的陷阱）

这是 Day2 实测中最有价值的方法论修正：初版系统提示第 2、4、9 条无条件写了 `list_knowledge_documents` 与 `compare_document_metrics`，但双工具/单工具基线并未挂载这两个工具。结果模型在基线里回答「我用于比较指标的工具 compare_document_metrics 不可用，因此无法回答」——**评测污染**，把「提示词泄露未挂载工具」误判成「基线能力不足」。

修正方式：`buildSystemPrompt(toolset)` 按实际挂载的工具集动态拼装规则，三工具、双工具、单工具各只看得到自己拥有的工具说明。对照实验的第一原则：**除了自变量（工具集），其余条件必须严格一致**。

---

## 七、评测口径：数值题不能只看关键词

新增 4 道 `numeric_compare` 题，判定条件为三重叠加：

1. `keywordHit`：回答包含预期文档名或关键术语；
2. `numberHit`：`expectedNumbers` 中每个精确数字都出现（如 `20 / 15`、`4395 / 1166 / 3229`）；
3. `usedMetricsTool`：轨迹中确实调用了 `compare_document_metrics`。

第 3 条是防止模型「恰好蒙对数字」或凭目录工具文本心算，从而掩盖确定性计算工具是否真正被使用。正文事实题仍保留 `[docId#P页]` 引用要求；负样本沿用 Day1 的分口径拒答判定。

---

## 八、实测对照（详见复盘）

三组 20 题完整对照数据与逐题结论见 `前端转AI应用-W5Day2复盘.md` 第六节。核心观察：数值对比类任务在三工具路线下由 0/4 提升到 4/4，而纯正文题与拒答题保持原有水平；代价是三工具路线的总 token 上升，需要按「任务是否包含确定性计算」判断是否值得常驻挂载。

---

## 九、面试表达要点

- **问「流式 Tool Calling 和纯文本流式有什么区别」**：答 index 分片累积 tool_calls、arguments 跨帧拼接、usage 在末尾独立 chunk、前端按 callId 匹配并行工具结果；
- **问「Agent 中断怎么处理」**：答 AbortSignal 从 request 透传到模型与工具 HTTP，配额不退还防绕过，已完成轮次的 token 按 step_end usage 补记；
- **问「工具是不是越多越好」**：答不是，Day1 证明同类型检索工具无边际收益，Day2 证明只有引入「确定性计算」这类新能力才产生质量跃迁；同时要控制 prompt 与工具集一致性，避免对照实验污染；
- **问「如何评测 Agent」**：答分口径——正文题看引用与关键词、数值题看精确数字与工具真实调用、负样本看拒答措辞与是否拼装答案，并同时记录步数、工具调用、token 与耗时，做成本收益对照。

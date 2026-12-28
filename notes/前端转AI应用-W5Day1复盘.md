# 前端转 AI 应用：W5 Day1 复盘 — Tool Calling 与 ReAct 循环

> 日期：2026-12-28（周一）。对应 `前端转AI应用-全职6周时间规划.md` W5「Agent」首日。
> 主题：以 `search_knowledge_base` 为首个远程工具，搭建项目④多工具研究 Agent，跑通 Tool Calling / ReAct 循环、鉴权与配额、端到端评测。
> 过关标准：**模型自主决定工具调用、工具契约与上游唯一真源一致、错误可回填自修正、循环有边界、16 题评测可量化复核**。

---

## 一、今日定位：从「代码编排模型」到「模型编排工具」

W4 收口时给 W5 留了三份资产：三文档 32 块知识库、两级拒答防线（L1 logit 门槛 0.5 + L2 Grounding Prompt）、以及只检索不生成的 `/api/tools/search` 契约。今日目标是把这些资产接入一个真正的 Agent 编排层，而不是再写一个 `/api/ask`。

本质差异：RAG 问答的流水线在代码里写死（检索 → 拼上下文 → 生成），模型只负责最后一步措辞；Agent 把「下一步做什么」交给模型——它读取工具 JSON Schema，自主决定先列目录还是直接检索、是否多次检索、证据充分时作答还是拒答。

边界控制：不改项目②的分块、向量、BM25、RRF、重排主逻辑；项目④作为独立 Next.js 服务（端口 3300）通过 HTTP 调用项目②工具接口，保持工具服务与编排层解耦；不引入 LangGraph，先用原生循环吃透 OpenAI 协议细节。

---

## 二、方案设计：四个关键决策

| 决策点 | 取舍 | 理由 |
|---|---|---|
| 工具来源 | 从项目② `GET /api/tools/search` 拉取 `search_knowledge_base` schema，Agent 侧只追加 `list_knowledge_documents` | 唯一真源，避免两处复制 Schema 漂移；上游改入参即时生效 |
| 服务边界 | 独立 3300 服务 + HTTP 调 3200 工具接口 | 工具错误、超时、参数校验都落在真实网络边界上，便于回填给模型；后续可替换/新增工具 |
| 循环实现 | 原生有界 ReAct 循环，不引入 LangGraph | 2 个工具时原生循环每步 messages 与 trace 完全可见，调试成本低；复杂状态机再上框架 |
| 安全治理 | Bearer 鉴权 + 按 clientId 分钟/日配额 + 步数/指纹/裁剪三重守卫 | Agent 可能反复调工具，必须把成本与死循环风险收敛在编排层 |

---

## 三、链路总览

![W5 Day1 Tool Calling 与 ReAct 循环链路](./W5Day1-ToolCalling与ReAct循环.svg)

入口网关（鉴权 / 配额 / 模式）→ 有界 ReAct 状态机（模型决策 → 工具注册表 → 三重守卫 → `role='tool'` 回填 → 下一轮）→ 答案出口与两级拒答；下方为独立 3200 工具服务（目录脱敏 + 只检索不生成）。

---

## 四、改动清单

| 文件 | 作用 |
|---|---|
| `package.json` / `tsconfig.json` / `next.config.ts` / `.env.example` | 项目④独立 Next.js 16 骨架；`distDir` 支持环境变量隔离构建；声明密钥、上游地址与配额 |
| `lib/agent/types.ts` | 工具契约、OpenAI message / tool_call、轨迹 step、配额、评测用例与汇总类型 |
| `lib/agent/llm.ts` | OpenAI 兼容 `chatWithTools`：传 `tools` / `tool_choice`，解析 `tool_calls`（兼容 arguments 为对象），超时与错误分类 |
| `lib/agent/tools.ts` | 工具注册表；`loadToolSpecs` 拉上游真源；`executeToolCall` 统一 HTTP 执行、错误分层、证据裁剪、默认注入 `rerankThreshold=0.5` |
| `lib/agent/quota.ts` | `AGENT_API_KEY` Bearer 鉴权；按 `x-client-id` 分桶的分钟/日配额与 token 累计；惰性清理 |
| `lib/agent/react.ts` | `AGENT_SYSTEM_PROMPT`（含跨文档拼接陷阱硬约束）+ `runAgent` 有界循环、重复调用指纹守卫、首轮无工具强制提醒 |
| `lib/agent/eval.ts` | 16 题评测器与分口径拒答判定；输出工具调用率、引用率、文档范围命中率、负样本拒答率与成本 |
| `data/agent-eval-set.json` | **16 题（10 正 + 6 负）**，覆盖单文档事实、限定范围、跨文档对比、文档外问题、跨文档拼接陷阱 |
| `app/api/agent/run/route.ts` / `tools/route.ts` / `eval/route.ts` | 运行主入口、工具契约与配额快照、评测集元信息与执行 |
| `app/page.tsx` / `app/globals.css` / `app/layout.tsx` | 五面板前端：任务运行、最终回答、ReAct 轨迹时间线、评测对照、工具契约 |
| `scripts/verify-day1.mjs` / `verify-quota.mjs` / `verify-browser.mjs` | 31 项 API + 工具层断言、隔离实例鉴权限流验收、本机 Chrome 交互验收 |

---

## 五、实现取舍

1. **Schema 唯一真源**：`search_knowledge_base` 的 JSON Schema 直接取自项目② GET 响应，验收中逐字比对两处完全一致；`list_knowledge_documents` 由 Agent 侧派生，只读 `/api/index` 的 `docId / docName / pageCount / chunkCount`，不把 `vectorPreview` 喂给模型。
2. **错误分层决定重试策略**：HTTP 400（参数校验失败）标 `retryable=true` 回填给模型自修正；网络超时 / 5xx 标 `retryable=false` 直接终止循环并给出明确错误，避免上游宕机时被模型反复重试放大延迟。
3. **证据裁剪但保留完整 trace**：喂给模型的证据每条截 700 字、最多 4 条，控制 token；完整 tool 结果与逐轮耗时留在前端时间线中供复核。
4. **默认注入 L1 门槛**：模型未传 `rerankThreshold` 时由 `runSearch` 补 W4 标定的 `0.5`，显式传参则尊重模型取值；把 W4 的零 token 门禁复用为 Agent 工具层防线。
5. **步数上限约束模型轮次而非工具次数**：单轮允许并行多个 `tool_calls`（实测 A06 在 4 轮发出 6 次调用），`maxSteps` 只限制循环轮数；重复调用指纹按 `name + 规范化 JSON(args)` 拦截，命中时不发上游。

---

## 六、实测对照

### 6.1 16 题端到端评测（10 正 + 6 负，DeepSeek chat）

| 模式 | 总体正确率 | 负样本拒答率 | 正样本引用率 | 正样本文档范围命中 | 平均步数 | 平均工具调用 | 平均耗时 | 总 token |
|---|---|---|---|---|---|---|---|---|
| ReAct 双工具（修复前） | 0.8750 | 0.6667 | 1.0000 | 1.0000 | 2.5625 | 2.5000 | 6491.8ms | 77604 |
| **ReAct 双工具（修复后）** | **1.0000** | **1.0000** | **1.0000** | **1.0000** | 2.8750 | 2.6875 | 6384.8ms | 76383 |
| 单工具基线（修复后） | **1.0000** | **1.0000** | **1.0000** | **1.0000** | 2.2500 | 2.0625 | 6152.9ms | 66628 |

### 6.2 工具链行为抽样

- **限定范围题 A04**：`list_knowledge_documents → search_knowledge_base × 2 → 回答`，准确引用 `[sample-deploy-runbook#P3]`，并主动指出题目把「OPTIONS 预检缓存时间 600 秒」误称为「超时时间」，该部分如实标注「资料中未提及」；
- **跨文档对比题 A08**：一轮并行 2 次 `search_knowledge_base`，回答同时引用 `sample-rag-handbook#P3` 与 `sample-deploy-runbook#P4`；
- **文档外题 B01–B04**：调用工具后如实拒答、零引用；
- **拼接陷阱 B05**：修复前直接给出「按 5%、25%、100% 三档递进」的错误联动结论；修复后回答「资料中未提及联动规则」，分别列出灰度与缓存雪崩的各自事实并明确「不能拼成一个操作结论」。

### 6.3 双工具 vs 单工具的诚实结论

在 3 份文档、且 `search_knowledge_base` 的 description 已列明全部文档领域的小语料下，ReAct 双工具相比单工具基线**质量无收益（均 16/16）**，却多付 **9755 token（+14.6%）**、0.625 步与约 232ms 延迟。原因是模型已能从工具描述直接判断该查哪个文档，无需先列目录。双工具的价值应在文档数增长、文档名无法从描述推断、或需要多工具串接时才显现——这一点留待 W5 后续扩展工具后复测。

---

## 七、关键实测发现与踩坑

**发现 1：L1 门槛拦不住跨文档拼接陷阱，L2 语义约束才是主防线。** B05 的两个事实各自在 deploy 与 db-cache 文档中高度相关，重排 logit 高达 4.7–4.98，远高于 0.5 门槛；加入系统提示第 8 条「不同文档事实不得拼成同一场景的操作结论」后才稳定拒答。W4 的两级防线在 Agent 侧依然成立，但分工重量向 L2 倾斜。

**发现 2：拒答评测口径不能「有引用即放行」。** 初版把负样本回答中的任何引用都判为失败，误伤了 B06——它明确回答「资料中未提及关联规则、不能组合推断」，同时引用两份文档解释各自事实。修正为分口径：正样本「含拒答措辞且零引用」才算整题拒答（允许局部缺项说明）；负样本出现明确拒答措辞即算拒答（允许引用证据说明为何不能组合）。评测口径与业务语义对齐，比调提示词更优先。

**踩坑 3：junction 链接 node_modules 不被 Turbopack 接受。** 直接把项目②的 `node_modules` 做目录联接，Next 报 `Could not find the Next.js package (next/package.json)`（Turbopack 不编译 workspace root 外的文件）。改为项目内独立 `npm install --offline`，仅 31 个包、36s 完成。

**踩坑 4：改 `next.config.ts` 与重复构建撞上沙箱批量删除保护。** Next dev 重启清理 `.next/dev/types`、以及第二次 `next build` 清理 `.next-verify` 时，都因超过单次 50 文件删除阈值而退出。解决：配置一次到位；隔离构建每次生成全新 `NEXT_DIST_DIR=.next-verify-<timestamp>`，避开删除旧缓存；构建后恢复被 Next 自动注入 `.next-verify-*/types` 的 `tsconfig.json`。

**踩坑 5：前端与验收脚本的三处口径偏差。** ① 预设按钮 `data-testid` 由中文标签切片生成带尾随空格，改为稳定 id `p0–p4`；② 同页多块导致 evidence 中 `ref` 重复，React 报 duplicate key，去重并按 index 设 key；③ 验收脚本初版假设「拒答 = 零引用」「`maxSteps=1` ⇒ `toolCallsCount≤1`」，均按真实语义修正为「否定跨场景联动」与「约束模型轮次」。

---

## 八、验证数据与已知局限

- `tsc --noEmit` 零错误；`scripts/verify-day1.mjs` **31 项 API + 工具层断言全绿**；隔离低配额实例 `scripts/verify-quota.mjs` **9 项鉴权/限流/日配额/token 累计断言全绿**（含独立 `next build` 生产构建）；本机 Google Chrome 驱动 `scripts/verify-browser.mjs` **19 项交互断言全绿、0 条 JS 异常**。
- 已知局限：① 配额为单机内存态，`x-client-id` 可伪造，生产须换 Redis + 真实用户身份；② 拒答判定依赖模型显式输出拒答措辞，若回答混用「未提及」与肯定建议仍需人工复核；③ 当前仅 2 个工具、单轮工具调用无并发数上限，A06 出现 4 轮 6 次调用的冗余检索；④ 评测集 16 题规模较小，结论仅适用于当前三文档语料；⑤ 无流式输出，用户需等整条 ReAct 循环结束才看到回答。

---

## 九、下一阶段与提交记录

- **下一阶段（W5 Day2）**：扩展到 3 个工具（增加带副作用/计算型的本地工具，如 `compare_document_metrics` 或 `calculator`），引入工具调用的流式进度与中断；补 W4 RAG 作品集 writeup。
- **提交记录**：项目④代码、评测集、验收脚本、复盘/知识点/配图与 `.env.example` 提交；`.env.local`、`.next*`、`.tmp/` 与 Next 自动生成的 `AGENTS.md` 保持未跟踪。

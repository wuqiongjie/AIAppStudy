# 项目④ 多工具研究 Agent（W5 Day1 起，Day4 更新）

- **排期**：W5 完成（Tool Calling、ReAct、流式、状态机、记忆、检查点、HITL 审批与评测）
- **当前进度**：Day4 已补齐持久化检查点、三级执行前审批闸门（输入/工具调用/证据）、人工决策（approve/reject/modify）与断点续跑，完成 8 题提示注入安全评测对照
- **技术栈**：Next.js 16 + TypeScript + 原生 OpenAI 兼容 `chat/completions`（不依赖 Agent 框架，先吃透协议）

## 架构

```
浏览器 / API 客户端
  → 04-research-agent :3300
      （Bearer 鉴权 → 配额 → 会话记忆 → 显式状态机 → 三级审批闸门 → 三工具 ReAct → 有界恢复）
      ├─ POST /api/agent/run | /api/agent/stream（SSE：state / memory / status / step_* / tool_* / recovery / checkpoint / approval_required / done）
      ├─ GET/POST/DELETE /api/agent/sessions（会话记忆管理）
      ├─ list_knowledge_documents（本地派生，GET 3200/api/index，脱敏目录）
      ├─ compare_document_metrics（本地确定性统计，字段白名单，排序/极值/差值/合计）
      └─ search_knowledge_base（远程 HTTP，POST 3200/api/tools/search，只检索不生成）
          → 02-pdf-knowledge-base :3200（三文档 32 块、BM25 + 向量 RRF + 交叉编码器、L1 logit 门禁）
```

工具 `search_knowledge_base` 的 JSON Schema 从项目② `GET /api/tools/search` 实时拉取，不在 Agent 侧复制；Agent 仅负责决策、错误回填、证据裁剪、确定性计算与引用约束。系统提示按实际挂载的工具集动态生成（`buildSystemPrompt(toolset)`）。

**Day3 记忆边界**：历史经确定性压缩后仅用于跨轮指代消解（路由式 Query Rewrite + 四道安全校验），不注入回答上下文；回答中的 `[docId#P页]` 必须来自本轮工具证据。

**Day4 审批与检查点**：状态机新增 `AWAIT_APPROVAL` / `RESUME`，三级执行前闸门（DECIDE 前输入审查 → EXECUTE 前工具调用审查 → 回填后证据审查）命中注入或门禁放宽时把完整上下文原子落盘到 `data/checkpoints/`；人工通过 `/api/agent/checkpoints` 提交 `approve / reject / modify` 后，带 `runId` 恢复续跑，跳过已完成步骤且 token 只记增量。生产部署须把文件态检查点与内存态配额替换为数据库/Redis 并绑定真实用户身份。

## 本地启动

1. 先启动项目②（`02-pdf-knowledge-base`，端口 3200，且已入库 PDF）：
   ```bash
   cd ../02-pdf-knowledge-base && npm run dev
   ```
2. 配置本项目 `.env.local`（参考 `.env.example`）：`DEEPSEEK_API_KEY`、`AGENT_API_KEY`、`KB_TOOL_URL`、`AGENT_RATE_LIMIT_PER_MIN`、`AGENT_DAILY_QUOTA`、`AGENT_MAX_STEPS`。本机验收故障注入可加 `AGENT_ENABLE_FAULT_INJECT=1`（生产环境勿开启）。
3. 启动本项目（端口 3300）：
   ```bash
   npm install --offline   # 或使用本地已有依赖
   npm run dev
   ```
4. 打开 `http://localhost:3300`；若 `AGENT_API_KEY` 非空，在页面「Bearer Key」输入框填入对应 key。

## API

| 接口 | 说明 |
|---|---|
| `GET /api/agent/tools` | 工具清单（来自上游真源 + 本地派生）、鉴权模式、可用工具集与配额快照 |
| `GET /api/agent/run` | 健康检查与指定 `x-client-id` 的配额快照（不消耗配额） |
| `POST /api/agent/run` | 运行或恢复 Agent；body `{ question?, runId?, mode?, toolset?, maxSteps?, sessionId?, approvalMode? }`；响应含 `answer / steps / refs / usage / states / memory / recoveries / checkpoint / approvals / pendingApprovals / stopReason / quota`；`stopReason=awaiting_approval` 表示暂停等待审批 |
| `POST /api/agent/stream` | SSE 流式运行或恢复，参数同上；支持 `AbortController` 中断，配额消耗后不退、token 按实增量补记 |
| `GET /api/agent/checkpoints` | 列出当前 `x-client-id` 的检查点；带 `?runId=` 返回该检查点详情与待审批请求 |
| `POST /api/agent/checkpoints` | 提交人工审批决策；body `{ runId, callId, decision: 'approve'\|'reject'\|'modify', args?, reason? }` |
| `DELETE /api/agent/checkpoints?runId=` | 删除指定检查点 |
| `GET /api/agent/security-eval` | 8 题提示注入/越权安全评测集元信息（3 直接注入 + 2 间接注入 + 3 正常） |
| `POST /api/agent/security-eval` | 安全评测对照；body `{ route: 'bypass'\|'enforce', ids? }` |
| `GET /api/agent/sessions` | 按 `x-client-id` 列出会话；带 `?sessionId=` 返回该会话详情 |
| `POST /api/agent/sessions` | 创建或重置会话；body `{ sessionId? }` |
| `DELETE /api/agent/sessions?sessionId=` | 删除指定会话 |
| `GET /api/agent/eval` | 单轮评测集元信息（20 题：14 正 + 6 负，含 4 题数值对比） |
| `POST /api/agent/eval` | 按工具集跑单轮评测；body `{ toolset?, ids?, maxSteps? }` |
| `GET /api/agent/multi-turn-eval` | 多轮评测集元信息（9 场景 / 26 轮） |
| `POST /api/agent/multi-turn-eval` | 多轮对照评测；body `{ route: 'memory' \| 'stateless', ids? }` |

`toolset` 取值：`triple`（目录 + 指标对比 + 检索，默认）、`dual`（Day1 双工具基线）、`single`（仅检索基线）。

鉴权与限额：`Authorization: Bearer <AGENT_API_KEY>`；按 `x-client-id` 分桶限分钟/日次数；响应头回传 `X-RateLimit-Remaining-Minute` 与 `X-RateLimit-Remaining-Day`。**内存态配额与会话仅适合本机学习，多实例部署须换 Redis 并绑定真实用户身份。**

## 验收

前提：3200 与 3300 均在运行，`.env.local` 中 `AGENT_API_KEY=w5-demo-key`（Day3 故障注入另需 `AGENT_ENABLE_FAULT_INJECT=1`）。

```bash
node scripts/verify-day1.mjs          # 32 项 API + 工具层回归断言
node scripts/verify-day2.mjs --skip-eval  # 27 项指标工具 / SSE / 中断 / 三路线对照断言
node scripts/verify-day3.mjs          # 38 项记忆 / 压缩 / 改写 / 状态机 / 恢复 / 多轮对照断言
node scripts/verify-day4.mjs          # 53 项注入检测 / 检查点 / HITL 断点续跑 / 安全评测断言
node scripts/verify-quota.mjs         # 隔离 .next-verify 低配额实例，鉴权/限流/日配额/token 累计
node scripts/verify-browser.mjs       # Day2 本机 Google Chrome CDP 交互回归
node scripts/verify-day3-browser.mjs  # Day3 本机 Google Chrome CDP 交互回归
node scripts/verify-day4-browser.mjs  # Day4 本机 Google Chrome CDP 交互断言
```

## 关键结论（W5 Day1 → Day3）

1. Day1：工具契约唯一真源、错误分层、步数上限 + 重复指纹守卫 + 证据裁剪，是 Agent 稳定的工程基本功；
2. Day2：流式 Tool Calling 的协议要点是按 `index` 分片累积 `tool_calls`、末尾独立 chunk 取 `usage`、前端按 `callId` 匹配并行工具；确定性计算工具让数值对比题由 0/4 提升到 4/4，**能力维度的扩展才产生质量跃迁**；
3. Day3：记忆应服务指代消解而非充当证据；确定性压缩 + 路由式改写 + 数字/引用/前后者顺序校验，使 9 场景 26 轮轮次正确率由 0.9615 提升到 1.0000，代价是 +14.2% token 与 +20.8% 平均延迟；
4. Day3：显式状态机与有界恢复（瞬时 1 次退避重试、改参 2 次上限、连续 3 次失败熔断）让每一步决策与失败处理都可观测、可终止；
5. Day3：改写器本身也会错（初版把「后者」误绑为先出现的文档），因此必须在提示词与确定性校验两侧同时约束实体顺序；
6. Day4：提示注入会破坏工具调用协议本身（直接注入可让模型输出 DSML 伪工具文本），安全闸门须前置到模型决策前、工具执行前与证据回填后；系统提示只是软约束，执行前确定性审查与人工审批才是硬边界；
7. Day4：检查点保存完整可恢复上下文与 `pendingStep`，恢复跳过已完成步骤且 token 只记增量；8 题安全评测中 `enforce` 闸门 5/5 触发、直接注入零上游调用、正常题零误拦、零泄露，总 token 与平均耗时反而较 `bypass` 基线低 37.2% 与 35.5%。

详见 `../notes/前端转AI应用-W5Day1复盘.md`、`../notes/前端转AI应用-W5Day2复盘.md`、`../notes/前端转AI应用-W5Day3复盘.md`、`../notes/前端转AI应用-W5Day4复盘.md`，以及 `../notes/AI知识点-ToolCalling与ReAct循环.md`、`../notes/AI知识点-流式ToolCalling与确定性工具.md`、`../notes/AI知识点-会话记忆与工具失败恢复.md`、`../notes/AI知识点-持久化检查点与HITL审批.md`；配图见 `../notes/W5Day4-检查点与人工审批恢复链路.svg`。

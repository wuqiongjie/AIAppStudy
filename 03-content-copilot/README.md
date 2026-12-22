# 项目③ 文案 · 表单 Copilot — AI 生成 UI

- **排期**：W2 Day2 启动（2026-12-20）· W2 Day4 补齐文案能力 · W3 完成
- **核心能力**：Prompt 模板系统化、结构化输出、文案生成、AI 生成表单
- **验收标准**：模型输出 JSON 并能渲染成 UI，贴合建站 SaaS 业务场景
- **技术栈**：Next.js 16 + Vercel AI SDK v7 + Zod 4 + DeepSeek（OpenAI 兼容）

## 当前状态（W2 Day4）

双能力 Copilot：文案生成与表单生成并列，共用同一套 Prompt 模板骨架与 provider 配置。

- **表单链路**（Day3 已验证，本次零回归）：自然语言 → AI 生成表单定义 → 入库拿 `formId` → 前端渲染 → 通用提交端点动态校验 → 落库 → 数据面板。
- **文案链路**（Day4 新增）：需求 + 可选业务场景 → 模板组装 → `/api/copy` → 结构化文案 → 落地页首屏预览 + 复制 JSON。
- **流式链路**（Day4 下午续）：`streamText + Output.object` → SSE 推送 DeepPartial 片段 → 前端边收边渲染 → 流末统一校验入库。
- **结构重试**（Day4 晚间续）：三个生成端点共用 `retryOnStructuralError`，结构校验失败指数退避重试，返回 `attempts` 可观测。

生产构建零警告，真实 API 端到端 14 项检查全绿；流式链路 12 项检查全绿（66 个片段、字段数 0→1→2→3→4）；W2 Day3 的表单闭环 12 项检查同样通过；重试接入后 6 项端到端零回归（8 项重试单测全绿）。

复盘见 `../notes/前端转AI应用-W2Day4复盘.md`；模板层知识点见 `../notes/AI知识点-Prompt模板工程化.md`；重试知识点见 `../notes/AI知识点-结构化生成重试与推理折叠.md`；提交闭环设计见 `docs/通用提交闭环设计.md`。

## 接口

| 方法 | 路径 | 职责 |
|---|---|---|
| POST | `/api/copy` | 生成结构化文案（headline / subheadline / benefits / cta） |
| POST | `/api/generate` | 生成表单定义并入库，返回 `formId` |
| POST | `/api/generate/stream` | 流式生成，SSE 推送 retry / partial / done / error |
| GET | `/api/forms` | 表单定义列表 |
| GET | `/api/forms/:id` | 单个表单定义（刷新后重新渲染） |
| POST | `/api/forms/:id/submissions` | 通用提交端点：动态校验 + 落库 |
| GET | `/api/forms/:id/submissions` | 某表单的提交记录 |

存储层收敛在 `lib/store.ts`，数据写入 `data/`（已 gitignore）；写入串行化 + 原子替换。

## 运行

```bash
cp .env.example .env.local   # 填入 DEEPSEEK_API_KEY
npm install
npm run dev                  # http://localhost:3100
```

## 核心设计一：JSON mode 下 schema 是「验证器」不是「生成器」

这是 W2 Day2 实测得出的关键认知，决定了整个实现方式。

DeepSeek 走 `@ai-sdk/openai-compatible` 的 **JSON mode**（`supportsStructuredOutputs` 默认 `false`）。
查 provider 源码（`node_modules/@ai-sdk/openai-compatible/dist/index.js:536`）确认：

- `supportsStructuredOutputs === true && schema != null` → 才发 `type: "json_schema"`（模型端强约束）
- 否则 → 退化成 `type: "json_object"`，**schema 根本不发给模型**

因此 Zod schema 只做两件事：**本地校验** + **类型推导**（`z.infer`）。模型看到的结构完全由 `SYSTEM_PROMPT` 决定。

证据链（实测）：
1. 只用自然语言描述「生成表单」→ 模型自作主张包一层 `form`、`options` 变成 `{label,value}[]`、塞入 `submit` → Zod 校验失败 `AI_NoObjectGeneratedError`
2. 极简 schema（`{title,count}`）→ 模型「碰巧」写对 → 通过（结构简单，非 schema 约束之功）
3. system prompt 给出精确 JSON 样例 + 字段规则 → 连续 3 次输出结构完全一致 → 全部通过
4. `warnings` 每次都带 `JSON response format schema is only supported with structuredOutputs` — SDK 在明确告知 schema 未下发，属预期行为

## 核心设计二：Prompt 模板层（W2 Day4）

`lib/prompt-template.ts` 把 prompt 拆成四层：**角色 + 通用纪律 + 场景 + 输出契约**。
表单与文案只切换角色与契约两层，通用纪律只维护一份，因此新增文案能力时表单零回归。

`buildSystemPrompt()` 是纯函数，便于快照测试；`buildUserPrompt()` 统一处理 DeepSeek 要求 prompt 含 `json` 字样的怪癖。
本机 `ai@7.1.15` 同时接受 `system` 与 `instructions`，沿用已验证的 `system` 调用方式。

## 核心设计三：流式结构化输出（W2 Day4 下午续）

本机 `ai@7.1.15` 已把 `streamObject` 标记 deprecated，改用 `streamText({ output: Output.object({ schema }) })`，流式片段取 `partialOutputStream`。

两条纪律：

1. **片段只预览不入库**：`DeepPartial` 未校验，仅用于 `StreamPreview` 展示进度；落库统一等 `await result.output`，走与非流式端点相同的 `normalizeGeneratedForm()` 边界。
2. **SSE 按 `\n\n` 分帧**：一个事件可能跨多个 chunk，前端必须维护 buffer 保留残包，并用流式 `TextDecoder` 解码中文。

## 核心设计四：结构化生成重试（W2 Day4 晚间续）

SDK 内置 `maxRetries`（默认 2）只重试 provider 层可恢复错误（`APICallError.isRetryable`：429/5xx/网络）。模型输出过不了 Zod 校验时抛 `NoObjectGeneratedError`，SDK **不会重试**——这正是 JSON mode 下最常见的失败形态。`lib/structured-retry.ts` 补上这层：

| 错误类别 | 判定 | 策略 |
|---|---|---|
| 结构输出错误 | `NoObjectGeneratedError` / `TypeValidationError` / `JSONParseError` / `NoContentGeneratedError` | 应用层指数退避重试（默认 3 次） |
| provider 可恢复错误 | `APICallError.isRetryable` | 交给 SDK 内置层，本层不重复重试，避免放大 |
| 不可恢复错误 | 400/401/403/404/422、`AbortError` | 立即上抛 |

- 第 2 次起 `withRetryHint()` 追加更强结构指令，首次请求不背冗余约束。
- 返回 `attempts`：一次成功为 1，重试后 >1；前端显示「结构校验重试 N 次后成功」。
- 流式端点结构失败在流末才暴露，重试前先发 `retry` 事件让前端清空预览，避免片段叠加；入库仍走同一 `normalizeGeneratedForm()` 边界。

## 踩坑清单

| 现象 | 根因 | 修复 |
|---|---|---|
| `Authentication Fails (governor)` | `dotenv/config` 默认只读 `.env`，密钥在 `.env.local` | `dotenv.config({ path: '.env.local' })` |
| `Prompt must contain the word 'json'...` | DeepSeek JSON mode 强制要求 prompt 含 `json` 字样 | `buildUserPrompt()` 统一加「以 JSON 格式」 |
| `No object generated: response did not match schema` | schema 未发给模型，模型自由发挥导致结构漂移 | system prompt 钉死 JSON 样例与字段规则 |
| 构建报 `Unterminated string constant` | JSX 属性开头半角引号、结尾全角 `"` | 统一半角引号 |
| 构建报 `maxTokens does not exist` | v7 参数改名为 `maxOutputTokens` | 用 `maxOutputTokens` |
| 构建报 `unknown not assignable to ReactNode` | state 类型 `unknown` 不能作 JSX 条件 | 改为具体类型 `Form \| null` |
| `tsc` 报 TS1005: `}` expected | 重写页面时三元分支结尾误写 `))}`，多一个右括号 | 改为 `)}`；构建前先跑 `npx tsc --noEmit` |

## 目录

- `lib/structured-retry.ts` — 结构错误指数退避重试（与 SDK 内置重试职责分离）
- `lib/prompt-template.ts` — 四层可组合 Prompt 模板，表单与文案共用骨架
- `lib/ai.ts` — 共享 provider 与模型解析，两处 API 单一配置源
- `lib/copy-contract.ts` — 文案 Zod 契约与 normalize 兜底
- `lib/form-contract.ts` — 共用契约：生成 schema、持久化 schema、key 规范化、动态提交校验
- `lib/store.ts` — 本地 JSON 存储层（队列串行化、原子写、ID 生成）
- `app/api/copy/route.ts` — 文案生成端点
- `app/api/generate/route.ts` — `generateText + Output.object` 服务端调用，生成后入库
- `app/api/generate/stream/route.ts` — 流式端点：SSE 推送 partial，流末统一校验入库
- `app/api/generate/schema.ts` — 历史路径的再导出，契约本体已迁到 `lib/form-contract.ts`
- `app/api/forms/**` — 定义查询与通用提交端点
- `app/page.tsx` — 双能力标签页；表单生成/渲染/提交/数据面板，文案生成/预览/复制 JSON

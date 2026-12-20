# 项目③ 表单 Copilot — AI 生成 UI

- **排期**：W2 Day2 启动（2026-12-20）· W3 完成
- **核心能力**：结构化输出、Prompt 模板、AI 生成 UI
- **验收标准**：模型输出 JSON 并能渲染成表单，贴合建站 SaaS 业务场景
- **技术栈**：Next.js 16 + Vercel AI SDK v7 + Zod 4 + DeepSeek（OpenAI 兼容）

## 当前状态（W2 Day3）

通用提交闭环已落地：自然语言 → AI 生成表单定义 → 入库拿 `formId` → 前端渲染 → 通用提交端点动态校验 → 落库 → 数据面板。
生产构建零警告，12 项端到端检查全绿（含必填空 / email 格式 / select 越界 / strict 未定义字段四类拦截、多表单隔离）。

方案与设计取舍见 `docs/通用提交闭环设计.md`，复盘见 `../notes/前端转AI应用-W2Day3复盘.md`。

## 接口

| 方法 | 路径 | 职责 |
|---|---|---|
| POST | `/api/generate` | 生成表单定义并入库，返回 `formId` |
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

## 核心设计：JSON mode 下 schema 是「验证器」不是「生成器」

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

## 踩坑清单

| 现象 | 根因 | 修复 |
|---|---|---|
| `Authentication Fails (governor)` | `dotenv/config` 默认只读 `.env`，密钥在 `.env.local` | `dotenv.config({ path: '.env.local' })` |
| `Prompt must contain the word 'json'...` | DeepSeek JSON mode 强制要求 prompt 含 `json` 字样 | prompt 加「以 JSON 格式输出」 |
| `No object generated: response did not match schema` | schema 未发给模型，模型自由发挥导致结构漂移 | system prompt 钉死 JSON 样例与字段规则 |
| 构建报 `Unterminated string constant` | JSX 属性开头半角引号、结尾全角 `"` | 统一半角引号 |
| 构建报 `maxTokens does not exist` | v7 参数改名为 `maxOutputTokens` | 用 `maxOutputTokens` |
| 构建报 `unknown not assignable to ReactNode` | state 类型 `unknown` 不能作 JSX 条件 | 改为具体类型 `Form \| null` |

## 目录

- `lib/form-contract.ts` — 共用契约：生成 schema、持久化 schema、key 规范化、动态提交校验
- `lib/store.ts` — 本地 JSON 存储层（队列串行化、原子写、ID 生成）
- `app/api/generate/schema.ts` — 历史路径的再导出，契约本体已迁到 `lib/form-contract.ts`
- `app/api/generate/route.ts` — `generateText + Output.object` 服务端调用，生成后入库
- `app/api/forms/**` — 定义查询与通用提交端点
- `app/page.tsx` — 生成、渲染、提交、回执、数据面板、按 formId 重新加载

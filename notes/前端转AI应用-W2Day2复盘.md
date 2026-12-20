# 前端转 AI 应用：W2 Day2 复盘 — 结构化输出与项目③启动

> 日期：2026-12-20（周日）。对应 `前端转AI应用-全职6周时间规划.md` W2/W3。
> 主题：Zod 结构化输出 + 项目③表单 Copilot 启动。
> 过关标准：模型输出 JSON 并能渲染成 UI。状态：**最小闭环跑通**。

---

## 一、今日定位：纠正 W2 Day1 的一个错误判断

W2 Day1 复盘在「概念延展」里写了一句：「OpenAI 兼容 provider 要真正把 schema 发给模型，需在创建 provider 时设 `supportsStructuredOutputs: true`」。

今天查本机 provider 源码，**这句话对 DeepSeek 是错的**。今天的全部工作，始于纠正它。

| 判断 | W2 Day1（推测） | W2 Day2（源码 + 实测） |
|---|---|---|
| DeepSeek 是否支持 json_schema | 需设 true 才能发 schema | 官方只支持 json_object，不支持 json_schema |
| 设 `supportsStructuredOutputs: true` | 推荐 | 反而危险：SDK 会发 DeepSeek 不认的 json_schema，可能 400 |
| schema 的作用 | 以为会约束模型输出 | 只做本地校验 + 类型推导，模型看不到 |

教训延续 W1：**教程会滞后，装在本机的源码和 `.d.ts` 不会**。

---

## 二、两条路线决策图

![结构化输出两条路线](./W2Day2-结构化输出两条路线.svg)

查证来源（本机 `@ai-sdk/openai-compatible@3.0.109`）：
- `dist/index.js:34`：`language: { supportsStructuredOutputs: false }` —— 默认就是 false；
- `dist/index.js:536`：`response_format` 仅在 `supportsStructuredOutputs === true && schema != null` 时发 `type: "json_schema"`，否则退化成 `type: "json_object"`；
- `dist/index.js:512`：退化时推 warning `JSON response format schema is only supported with structuredOutputs`。

结论：**开关决定 schema 是否真正发给模型**。DeepSeek 只能走 json_object 路线。

---

## 三、实测：schema 是「验证器」不是「生成器」

用临时脚本（已删除）以同一份表单 schema 跑多组对照，这是今天最有价值的发现。

| 场景 | 输入 | 结果 |
|---|---|---|
| 裸 generateText | 自然语言描述 | 返回合法 JSON，但结构自由发挥 |
| generateObject + 极简 schema `{title,count}` | 简单描述 | 通过——模型「碰巧」写对，非 schema 约束之功 |
| generateObject + 完整 schema | 自然语言描述 | **失败** `AI_NoObjectGeneratedError` |

失败场景的原始输出（错误对象 `e.text` 里携带，便于排查）：
- 模型自作主张包了一层 `form`
- `options` 从 `string[]` 变成 `{label,value}[]`
- 多出 `submit` 等 schema 外的字段

根因：json_object 路线下 schema 没发给模型，模型只按 prompt 自由发挥。极简 schema 能过只是因为结构简单到模型恰好猜对。

**修复**：system prompt 给出精确 JSON 样例 + 字段规则（type 四选一、options 仅 select 有且为字符串数组、不要外层包裹、不要 Markdown 代码块）。连续 3 次输出结构完全一致，全部通过。

核心认知：**JSON mode 下要结构稳定，靠 prompt 工程，不靠 schema 约束**。

---

## 四、踩坑清单（全部实测）

| 现象 | 根因 | 修复 |
|---|---|---|
| `Authentication Fails (governor)` | `dotenv/config` 默认只读 `.env`，密钥在 `.env.local` | `dotenv.config({ path: '.env.local' })` |
| `Prompt must contain the word 'json'...` | DeepSeek JSON mode 强制要求 prompt 含 `json` 字样（官方文档 Notice 有写） | prompt 加「以 JSON 格式输出」 |
| `No object generated: response did not match schema` | 结构漂移（见第三节） | 强化 system prompt |
| 构建 `Unterminated string constant` | JSX 属性开头半角引号、结尾全角 `"` | 统一半角引号 |
| 构建 `maxTokens does not exist` | v7 改名 `maxOutputTokens` | 用 `maxOutputTokens` |
| 构建 `unknown not assignable to ReactNode` | state 类型 `unknown` 不能作 JSX 条件 | 改为具体类型 `Form \| null` |

另：v7 对 `generateObject` 打废弃警告 `Deprecated: "generateObject". Use generateText with an output setting instead.` —— 印证 W2 Day1「新旧两套」的预告，新项目一律用 `generateText + Output.object`。

---

## 五、项目③ 最小闭环

目录 `03-content-copilot/`，独立于 W1 项目。

- `app/api/generate/schema.ts` — Zod schema（唯一契约）+ `z.infer` 类型 + 钉死结构的 system prompt
- `app/api/generate/route.ts` — `generateText + Output.object`，密钥只在服务端，错误统一兜底
- `app/page.tsx` — 输入需求 + 把 JSON 渲染成真实可交互表单（input/select/textarea）

端到端验证（生产构建 + 真实 API 调用）：

| 验证项 | 结果 |
|---|---|
| `npm run build` | 通过，零警告 |
| 默认配置调用 | 返回 `{title, fields[]}`，字段结构完全符合 schema ✓ |
| select 类型 | options 为字符串数组，其它字段无多余 options ✓ |
| 密钥不泄露 | 仅服务端持有 ✓ |
| 输入校验 | 空 prompt 返回 400 ✓ |
| 前端渲染 | 表单预览正确渲染，可交互 ✓ |

贴合建站 SaaS 业务：瑜伽馆预约、电商售后、SaaS 试用申请三个示例场景。

---

## 六、追加：企业价值质疑与通用提交闭环设计

收尾时对自己提了一个尖锐问题：**「生成的表单对企业什么用？每生成一个表单，提交接口不得自己重做？」** 答案暴露了当前 demo 的致命缺陷——它只是「生成器」不是「产品」：提交按钮空的、无 formId、无存储、刷新即丢。

价值不在「生成表单」这个动作，而在生成的表单能否进入一套通用的收集链路。理清的设计（**今日只出方案，不写代码**）：

![通用提交闭环](./W2Day2-通用提交闭环.svg)

- **schema 必须是数据不是代码**：Zod schema 无法入库，持久化的是字段定义 JSON；一份定义 + 一个提交端点 + 一张表，服务任意多表单
- **formId 是复用的钥匙**：生成时入库拿 formId，前端提交带上，服务端据此取回定义做校验和落库
- **动态校验**：按字段定义运行时构造 Zod 规则，服务端独立校验不信任前端，`.strict()` 拒绝未定义字段
- **存储选型**：本地 JSON 文件起步（`data/forms.json` + `data/submissions.json`），存储层收敛在 `lib/store.ts`，换 SQLite / 云数据库只改一处

**顺带发现一个 schema 隐患**：当前字段用中文 `label` 当数据 key，同表单重名会覆盖、跨系统对接要转义。落地前必须补稳定英文 `key`，由 `SYSTEM_PROMPT` 让模型输出（实测裸调时模型自发输出过 `name`/`course_type`，可行）。

完整设计见 `03-content-copilot/docs/通用提交闭环设计.md`（数据模型、接口表、动态校验代码、前端改造点、验收标准、作品集话术）。

---

## 七、明日待办

- **P0 落地通用提交闭环**（按 `docs/通用提交闭环设计.md`）：补 `key` 字段 → 表单定义入库 → 通用提交端点 → 动态校验 → 数据管理面板 → 6 项验收
- Prompt 模板系统化（把 system prompt 从字符串升级为可组合模板）、加「文案生成」能力
- 可选：把 reasoner 的 `reasoning-delta` 做成折叠展示（W2 Day1 遗留）
- 验证 `streamObject` 做「边生成边渲染表单」的流式体验
- 考虑 schema 校验失败时的自动重试（当前直接报错，未重试）

---

## 七、提交记录

- `W2 Day2 结构化输出与项目③启动`：新建 03-content-copilot，复盘与配图。

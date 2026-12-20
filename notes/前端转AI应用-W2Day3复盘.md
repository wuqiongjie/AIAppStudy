# 前端转 AI 应用：W2 Day3 复盘 — 通用提交闭环落地

> 日期：2026-12-20（周日）。对应 `前端转AI应用-全职6周时间规划.md` W2/W3。
> 主题：把 W2 Day2 的「表单生成器」升级为「可提交、可存储、可管理」的闭环。
> 过关标准：设计文档 `03-content-copilot/docs/通用提交闭环设计.md` 的 6 项验收。状态：**全部通过**。

---

## 一、今日定位：补上「生成器」缺的那一半

W2 Day2 结束时的判断是：当前 demo 只是生成器——提交按钮是空的、无 formId、无存储、刷新即丢。企业的价值不在「生成表单」这个动作，而在生成的表单能否进入通用收集链路。

今天按已通过的设计方案落地，核心原则只有一条：

> **AI 每生成一个表单，只是往存储里多写一条定义；前后端代码一行不改。**

这不是功能叠加，而是把「表单」从代码变成了数据。

---

## 二、落地链路

![W2 Day3 通用提交闭环落地链路](./W2Day3-通用提交闭环落地.svg)

链路分两侧：

- **生成侧（一次性）**：需求 → `/api/generate` → AI 输出 → 规范化 key → 写入 `data/forms.json` → 返回 `formId`
- **运行侧（所有表单共用）**：渲染器按 `field.key` 收集 → 唯一提交端点 → 按定义动态校验 → 写入 `data/submissions.json` → 数据面板

`formId` 是两侧的接缝：刷新页面后凭它取回定义，也能取回该表单的提交记录。

---

## 三、改动清单

| 文件 | 作用 |
|---|---|
| `lib/form-contract.ts` | 四处共用的契约：生成 schema、持久化 schema、key 规范化、动态校验器 |
| `lib/store.ts` | 本地 JSON 存储：串行化队列、原子写、自动初始化、ID 生成 |
| `app/api/generate/route.ts` | 生成后规范化并入库，返回 `formId` + 完整定义 |
| `app/api/forms/route.ts` | GET 表单定义列表 |
| `app/api/forms/[id]/route.ts` | GET 单个定义（刷新后重新渲染的依据） |
| `app/api/forms/[id]/submissions/route.ts` | **全站唯一提交端点**：按定义动态校验 + 落库 + 查询 |
| `app/page.tsx` | 按 key 收集提交值、回执、错误详情、数据表格、按 formId 重新加载 |
| `app/globals.css` | 表格 / 回执 / 小按钮样式 |
| `.gitignore` | 增加 `data/`，提交数据不入库 |

`app/api/generate/schema.ts` 保留为再导出，避免生成接口与历史笔记里的路径失联——契约本体已收敛到 `lib/form-contract.ts`。

---

## 四、两个关键实现点

### 4.1 key 规范化：AI 产物进入业务链路的边界

W2 Day2 已发现中文 `label` 当数据 key 会重名覆盖、跨系统对接要转义。今天的实现是三层兜底：

1. 模型按 `SYSTEM_PROMPT` 输出英文 `key`（实测输出 `full_name` / `email` / `course_type` / `remarks`）；
2. key 缺失或非法时，按 label 常见词映射到 `name` / `email` / `phone` 等，映射不到退化为 `field_N`；
3. 同表单 key 冲突自动加 `_2` / `_3` 后缀，保证提交数据不互相覆盖。

生成 schema 里 `key` 故意设为**可选**：让模型偶尔漏字段不至于让整个生成失败，脏数据在 `normalizeGeneratedForm()` 里收敛。这是「AI 输出不可信」原则的具体落地。

### 4.2 服务端动态校验：按定义现造规则

```ts
let rule = z.string()
if (field.required) rule = rule.min(1, `${field.label} 必填`)
if (field.type === 'email') rule = rule.refine(...)
if (field.type === 'select') rule = rule.refine(...)
shape[field.key] = rule
return z.object(shape).strict().safeParse(data)
```

三条纪律：服务端独立校验、`.strict()` 拒绝未定义字段、失败返回字段级中文错误。

前端表单特意加了 `noValidate`——关闭浏览器原生校验，让数据真正走到服务端。否则测的只是浏览器，不是校验器。

---

## 五、踩坑与修正

| 现象 | 根因 | 修复 |
|---|---|---|
| TS2322：`{ [x: string]: unknown }` 不能赋给 `Record<string,string>` | 动态 shape 用 `z.ZodTypeAny`，`z.object` 推断值退化成 `unknown` | shape 约束为 `z.ZodType<string, string>` |
| strict 校验失败时 field 为空 | Zod 4 的 `unrecognized_keys` 错误不带 `path`，字段在 `keys` 里 | 单独分支映射 `issue.keys`，并改为中文文案 |
| 3100 端口被占用 | 上次的本地服务仍在运行 | 验证改用 3101，不干扰既有进程 |
| 构建被批量删除保护拦截 | Next 清理 `.next` 时触发环境安全策略，与代码无关 | 按沙箱策略升级路径重试，构建零警告 |

另：Zod 4 的 `z.string().email()` 已废弃，改用 `z.email().safeParse()` 做 refine，同时保留必填规则，避免空值同时命中两条错误。

---

## 六、验收结果

生产构建通过、零警告；同一份构建产物跑真实 API，12 项检查全绿：

| 检查项 | 结果 |
|---|---|
| 生成表单 A / B | ✓ 均返回 `formId` |
| 字段 key 合法且唯一 | ✓ `full_name,email,course_type,remarks` |
| 按 formId 取回定义（等价于刷新页面） | ✓ |
| 有效提交落库 | ✓ 201 + 回执 ID |
| 必填空被拦截 | ✓ `姓名 必填` |
| email 格式被拦截 | ✓ `邮箱 格式不正确` |
| select 越界被拦截 | ✓ `课程类型 选项无效` |
| strict 拒绝未定义字段 | ✓ `hacked → 不允许提交未定义的字段` |
| 表单 B 提交成功 | ✓ |
| formId 隔离 | ✓ A=1 条，B=1 条，互不串数据 |
| 列表包含两个新表单 | ✓ |

`data/` 已加入 `.gitignore`，测试数据留在本地便于手动复核，不会进入版本库。

---

## 七、可以直接讲给面试官的三句话

1. 表单配置是一份可持久化的 JSON DSL，不是代码；渲染器、提交器、校验器都读同一份定义，所以新增表单只是加一条数据。
2. 提交端点全站唯一，表单差异由 URL 里的 `formId` 承载；服务端按定义动态构造校验规则，`.strict()` 拒绝越界字段。
3. 存储层收敛在 `lib/store.ts`，本地 JSON 起步，换 SQLite 或云数据库只改这一处；写入做了串行化和原子替换。

这段能讲清楚，就从「会调 AI API」升级为「懂业务闭环的前端」——对建站 SaaS 岗位尤其对口。

---

## 八、明日待办

- Prompt 模板系统化：把 system prompt 从字符串升级为可组合模板
- 加「文案生成」能力（项目③原名 content-copilot 的另一半）
- 验证 `streamObject` 做「边生成边渲染表单」
- 可选：schema 生成失败自动重试（当前直接报错）
- 可选：把 reasoner 的 `reasoning-delta` 做成折叠展示（W2 Day1 遗留）

---

## 九、提交记录

- `W2 Day3 通用提交闭环落地`：契约层、存储层、通用接口、前端改造、复盘与配图。

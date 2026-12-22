# 流式 AI 对话助手（SDK 版）

一个基于 Next.js + Vercel AI SDK 的流式对话应用：字符逐字上屏、历史本地持久化、Markdown 与代码高亮、可中止生成、密钥不泄露。这是「前端转 AI 应用」6 周学习的项目①，W1 用 6 天从裸调 API 打通到可部署状态。

> 同目录 `src/` 是 Day2 手写 SSE 版本（297 行，含 152 行解析器），本目录 `sdk-app/` 是 Day3 起用 AI SDK 重写的版本（124 行，解析器归零）。两者并存，便于对比框架封装价值。

---

## 技术栈

| 层次 | 选型 | 版本 |
|---|---|---|
| 框架 | Next.js（App Router） | 16.5.3 |
| AI SDK | `ai` + `@ai-sdk/react` + `@ai-sdk/openai-compatible` | 7.1.15 / 4.0.211 / 3.0.109 |
| 模型 | DeepSeek（OpenAI 兼容端点，`deepseek-chat`） | — |
| 渲染 | react-markdown + remark-gfm + rehype-highlight | 10.1.0 / 4.0.1 / 7.0.2 |
| 语法检测 | unified + remark-parse + unist-util-visit | 11.0.5 / 11.0.0 / 5.2.0 |
| 运行时 | Node.js | 22+（实测 22.23.4） |

---

## 核心能力

1. **流式打字机**：服务端 `streamText` → `toUIMessageStream` → 前端逐字上屏，带光标
2. **会话持久化**：localStorage 存 `messages`，刷新不丢；只在生成结束回 `ready` 时落盘一次
3. **Markdown 渲染**：GFM 表格、删除线、任务列表 + 代码高亮；流式期间按纯文本渲染，结束后按需切 Markdown（AST 判定，避免误渲染纯文本）
4. **中止生成**：`stop()` 的 AbortSignal 贯通到 provider，真正断开模型连接；已生成部分照常落盘
5. **推理折叠**（W2 Day4 晚间续）：切换到 `deepseek-reasoner` 后，思考过程以 `<details>` 默认折叠展示，与回答正文分离；普通对话模型无推理 part，零影响
6. **安全与健壮**：密钥只在服务端环境变量；错误按 429/401/400/5xx 分类映射中文提示；输入校验（空消息/超长/异常消息量）；30s 超时 + 限流重试

---

## 功能演示

**空态首屏**

![空态](./docs/01-empty.png)

**流式打字机**（注意 `status: streaming` 与"停止生成"按钮；回答中的 `**加粗**` 此时以纯文本显示，流式结束后才解析为 Markdown）

![流式打字机](./docs/02-streaming.png)

**Markdown 完成态**（标题 + 代码高亮 + GFM 表格）

![Markdown 渲染](./docs/03-markdown.png)

---

## 本地运行

```bash
cd 01-stream-chat/sdk-app
npm install

# 配置密钥：复制模板，填入 DeepSeek API Key
cp .env.example .env.local
# 编辑 .env.local：DEEPSEEK_API_KEY=sk-你的密钥

npm run dev        # 开发模式，默认 http://localhost:3000
npm run build      # 生产构建
npm run start      # 生产模式运行
```

环境变量：

| 变量名 | 说明 | 是否必填 |
|---|---|---|
| `DEEPSEEK_API_KEY` | DeepSeek API 密钥，`sk-` 开头 | 必填 |
| `AI_MODEL` | 当前模型，格式 `provider:model`。可选 `deepseek:deepseek-chat`（默认）/ `deepseek:deepseek-reasoner` | 选填，默认 `deepseek:deepseek-chat` |

> **换模型只改一行**：改 `.env.local` 的 `AI_MODEL` 后重启即可，无需改代码或重新构建。模型注册表在 `app/api/chat/models.ts`，`GET /api/chat` 可查看当前生效模型，页面 header 也会显示。
>
> **推理模型**：切到 `deepseek:deepseek-reasoner` 后，思考过程与回答会分别作为 `reasoning` / `text` part 到达前端，推理以折叠块展示（摘要显示字数，流式中标「生成中」）。实测 199 个 reasoning-delta + 68 个 text-delta，UTF-8 中文完整；用 `deepseek-chat` 时无推理 part，界面不显示折叠块。详见 `../notes/AI知识点-结构化生成重试与推理折叠.md`。

> `.env.local` 已加入 `.gitignore`，不会进仓库。密钥只在服务端通过 `process.env` 读取，前端 bundle 中搜不到。

---

## 项目结构

```
sdk-app/
├── app/
│   ├── api/chat/route.ts        # 服务端代理：校验、streamText、错误分类、中止信号
│   ├── page.tsx                 # 主界面：消息列表、输入框、停止按钮、错误态
│   ├── usePersistentChat.ts     # 持久化 hook：hydrate 读取、落盘、清空
│   ├── messageParts.ts          # UIMessage parts 解析：正文与推理分离
│   ├── ReasoningFold.tsx        # 推理过程折叠组件（<details>）
│   ├── MarkdownMessage.tsx      # Markdown 渲染组件（gfm + 高亮）
│   ├── hasMarkdown.ts           # AST 判定是否含 Markdown
│   ├── MarkdownOrText.tsx       # 按判定结果分流渲染
│   ├── layout.tsx               # 引入 highlight.js 主题
│   └── globals.css              # 界面 + Markdown 排版样式
├── docs/                        # 功能演示截图
├── .env.example                 # 密钥模板
└── next.config.mjs              # 锁定 turbopack.root（多 lockfile 场景）
```

---

## 自测结果

W1 Day6 自测清单 6 项全绿，生产构建零警告：

| 清单项 | 结果 |
|---|---|
| 打字机逐字输出流畅 | ✓ 文本长度 17 次采样单调增长，光标存在 |
| 中止按钮有效 | ✓ status 回 ready + 提示已停止 + 部分内容落盘 |
| 刷新后历史记录保留 | ✓ 9/9（持久化端到端） |
| Markdown 与代码块渲染正常 | ✓ 6/6 + 4/4（Markdown + 按需渲染端到端） |
| 前端源码中搜不到密钥 | ✓ 构建产物 + 源码 + git 忽略四项通过 |
| 错误态有提示 | ✓ 空消息 400 中文提示；401/429/5xx 分类已测 |

详见 `notes/前端转AI应用-Day6-部署SOP与自测报告.md`。

---

## 部署

**当前状态**：已部署到腾讯云 EdgeOne Pages 国内站（`ai-app-study-dpsenzmdp0ta.edgeone.run`），线上自测 14/14 全通过。

**线上验证**（2026-12-19）：页面加载、打字机逐字输出、中止生成、刷新持久化、Markdown + 代码高亮 + GFM 表格、错误态 400 中文提示全部通过；11 个网络请求中无 `api.deepseek.com`（密钥在服务端），16 个 JS bundle（186 万字符）扫描无 `sk-` 密钥。

**推荐平台**：EdgeOne Pages（国内直连快、平台域名免备案）；备选 Vercel。

**部署关键**：本仓库是多项目结构，部署时 Root Directory 必须设为 `01-stream-chat/sdk-app`，环境变量配置 `DEEPSEEK_API_KEY`（`AI_MODEL` 选填，不配则用默认 `deepseek:deepseek-chat`）。注意环境变量修改只对新部署生效。

完整部署步骤（含 EdgeOne Pages 与 Vercel 双路径、线上自测清单、常见坑）见 `notes/前端转AI应用-Day6-部署SOP与自测报告.md` 第三节。

> **线上链接**：`https://ai-app-study-dpsenzmdp0ta.edgeone.run`
> 说明：EdgeOne 默认域名为**签名预览链接**，形如 `...?eo_token=...&eo_time=...`，有效期 3 小时（cookie `Max-Age=10800`）。过期后从 EdgeOne 控制台项目页点「预览」重新生成即可。长期稳定访问需绑定自定义域名（见 SOP 3.8 节）。

---

## 学习复盘

- `notes/前端转AI应用-Day3复盘.md`：AI SDK 7 API 变更、对话链路、代理辨析
- `notes/前端转AI应用-Day4复盘.md`：密钥审计、错误分类、中止链路、输入校验
- `notes/前端转AI应用-Day5复盘.md`：会话持久化三问题、Markdown 渲染管线、流式半截语法对策
- `notes/前端转AI应用-Day6-部署SOP与自测报告.md`：自测报告、平台对比、部署 SOP

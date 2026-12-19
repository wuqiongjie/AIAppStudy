# 前端转 AI 应用：Day 6 — 自测报告 + 部署 SOP

> 日期：2026-12-19（周六）。对应 `前端转AI应用-W1每日详细计划.md` Day 6（自测 + 部署 + README）。
> 过关状态：自测清单 6 项全绿、生产构建通过、密钥审计通过、截图完成。
> 部署：账号未就绪，Day6 以「可部署状态」为过关点；本文给出完整可执行 SOP，账号到位后照做即可拿到线上链接。
> 目录：`01-stream-chat/sdk-app/`。

---

## 一、今日定位：W1 收尾日，把"能跑"变成"能交付"

W1 前五天把链路从裸调 API 一路搭到持久化 + Markdown。Day6 不写新功能，做三件事：

1. **自测**：按清单逐项验证，证明前五天的能力都真实可用
2. **部署**：把本地应用变成别人可访问的链接
3. **文档**：写一份别人能照着跑起来的项目 README

核心认知：**开发完成 ≠ 可交付**。自测是"证明"，部署是"交付"，README 是"可复现"。三者缺一，作品就不完整。

---

## 二、自测清单（6 项全绿）

W1 计划给出的自测清单，逐项落到可验证的测试上：

| # | 清单项 | 验证方式 | 结果 |
|---|---|---|---|
| 1 | 打字机逐字输出流畅 | Playwright MutationObserver 采样文本长度增长序列 | ✓ 17 次采样，长度 1→2→8→14→20→… 单调增长 |
| 2 | 中止按钮有效 | 流式期间点「停止生成」，检查 status 回 ready + 已生成部分落盘 | ✓ 6 项子断言全通过 |
| 3 | 刷新后历史记录保留 | Day5 `test-persistence.mjs` 端到端 | ✓ 9/9 |
| 4 | Markdown 与代码块渲染正常 | Day5 `test-markdown.mjs` + `test-ondemand.mjs` | ✓ 6/6 + 4/4 |
| 5 | 前端源码中搜不到密钥 | 构建产物 + 源码 `sk-` 正则扫描 + git 忽略检查 | ✓ 四项全通过 |
| 6 | 错误态有提示 | 空消息 POST 返回 400 中文提示（Day4 已测 401/429/5xx 分类） | ✓ 400 +「消息不能为空」 |

### 2.1 Day6 新增的三项增量测试

Day5 已覆盖持久化与 Markdown；Day6 补上清单里尚未被覆盖的三项，写在 `test-day6.mjs`（含本机路径，已 gitignore）：

**打字机逐字输出**——难点是"如何证明是逐字而非一次性出现"。用 `MutationObserver` 监听 `.chat` 子树，记录 assistant 文本长度每次变化：

```js
const obs = new MutationObserver(() => {
  const last = document.querySelectorAll('.message.assistant .plain-text')[...]
  const len = (last.textContent || '').length
  if (arr[arr.length - 1] !== len) arr.push(len)
})
obs.observe(chat, { childList: true, subtree: true, characterData: true })
```

判据：长度序列出现 ≥3 个不同值且单调不减。实测 `1→2→8→14→20→21→23→24→41→48→57→66…`，逐字上屏成立。同时确认流式期间 `.cursor` 光标存在。

**中止按钮**——6 项子断言：按钮出现 → 点击 → status 回 ready → 提示"已停止生成" → 输入框恢复 → 已生成部分写入 localStorage。最后一项验证了 Day4 的设计结论：`stop()` 触发的 `streaming → ready` 同样触发落盘，部分内容不丢。

**错误态**——直接在浏览器内 `fetch('/api/chat', { messages: [] })`，断言 400 + 中文提示。这验证的是服务端输入校验链路（Day4 实现），错误分类映射（401/429/5xx）在 Day4 已单独测过。

### 2.2 密钥审计的一个 bash 陷阱

首次审计脚本用 `if grep ... | head -5; then ...`，结果误报"发现可疑密钥"。原因是 **管道退出码取最后一个命令**：即使 `grep` 无匹配（退出码 1），`head -5` 仍成功（退出码 0），`if` 恒真。

修正：先取输出到变量再判断：

```bash
hits=$(grep -rInE 'sk-[A-Za-z0-9]{20}' .next/ 2>/dev/null)
if [ -n "$hits" ]; then echo "发现"; else echo "无密钥"; fi
```

> 教训：**安全审计脚本本身的正确性也要验证**。假阳性比漏报更危险——它会让人对真实的告警脱敏。

### 2.3 生产构建的一处修复

构建时 Next.js 警告："inferred workspace root may not be correct"，因为仓库里 `01-stream-chat/` 与 `sdk-app/` 各有一个 lockfile，推断出的根目录是上层。部署环境下这会导致构建上下文不一致。修复——在 `next.config.mjs` 显式锁定 Turbopack 根目录：

```js
const nextConfig = {
  turbopack: { root: import.meta.dirname },
}
```

修复后构建零警告。这类"本地能跑但部署环境不同"的隐患，正是部署日要提前排掉的。

---

## 三、部署 SOP（账号到位后照做）

### 3.1 平台选择

| 平台 | 免费额度 | 国内访问 | 备案 | 推荐度 |
|---|---|---|---|---|
| EdgeOne Pages（腾讯云） | Edge Functions 300 万次/月、40 项目、500 次构建/月 | 快，直连 | 平台域名免备案 | ★★★ 首选 |
| Vercel Hobby | 100 GB 带宽/月、100 万次函数调用、函数最长 300s | 不稳定 | 平台域名免备案 | ★★ 备选/出海 |
| 帽子云 | 静态免费、10 GiB 流量/月 | 可用 | 视情况 | ★ 备选 |

**选择逻辑**：简历作品演示 → 观众在国内 → EdgeOne Pages 优先（国内直连快、免备案）。Vercel 是 Next.js 官方平台、部署体验最好，但国内访问不稳定，留作备选。

**备案规则**：用平台分配的域名（`*.edgeone.app` / `*.vercel.app`）→ 免备案直接访问；绑定自有域名 + 加速区域选中国大陆 → 必须 ICP 备案。学习期用平台链接即可。

### 3.2 部署前准备（已完成）

- [x] GitHub 仓库已存在：`git@github.com:wuqiongjie/AIAppStudy.git`，SSH 连通正常
- [x] 应用代码在本地通过生产构建（`npm run build` 零警告）
- [x] 密钥只在 `.env.local`，已 gitignore，构建产物与源码均无 `sk-`
- [x] `.env.example` 提供密钥模板（值为占位符）
- [x] `next.config.mjs` 锁定 Turbopack 根目录，避免多 lockfile 推断问题

### 3.3 关键：仓库是多项目结构

本仓库根目录含 4 个项目（01-stream-chat、02-pdf-knowledge-base 等），**部署时必须指定 Root Directory**，否则平台不知道构建哪个项目：

- **Root Directory**：`01-stream-chat/sdk-app`
- **Framework Preset**：Next.js
- **Build Command**：`npm run build`（平台通常自动识别）
- **Output Directory**：默认（Next.js 无需指定）
- **Install Command**：`npm install`

### 3.4 路径 A：EdgeOne Pages（推荐）

1. 打开腾讯云 EdgeOne Pages 控制台，用微信扫码登录
2. 新建项目 → 导入 Git 仓库 → 授权 GitHub 访问 `wuqiongjie/AIAppStudy`
3. 配置：根目录 `01-stream-chat/sdk-app`，框架 Next.js，构建命令 `npm run build`
4. 环境变量：添加 `DEEPSEEK_API_KEY`，值填你的 DeepSeek 密钥（`sk-` 开头）
5. 触发构建，等待完成，拿到平台分配的链接（形如 `*.edgeone.app`）
6. 打开线上链接，按 3.6 节自测
7. 把链接填进 `01-stream-chat/README.md` 与 `sdk-app/README.md`

### 3.5 路径 B：Vercel（备选）

1. 打开 vercel.com，用 GitHub 账号登录（New Project 时授权仓库）
2. Import 仓库 `wuqiongjie/AIAppStudy`
3. **Root Directory** 改为 `01-stream-chat/sdk-app`（这一步最容易漏）
4. Framework Preset 选 Next.js，构建命令默认
5. Environment Variables 添加 `DEEPSEEK_API_KEY`
6. Deploy，拿到 `*.vercel.app` 链接
7. 线上自测，回填 README

> 也可用 CLI：`npx vercel deploy`，在交互提示里指定根目录与环境变量。首次会引导登录。

### 3.6 线上自测清单（拿到链接后必做）

- [ ] 打字机逐字输出流畅
- [ ] 中止按钮有效
- [ ] 刷新后历史记录保留（localStorage）
- [ ] Markdown + 代码块高亮 + GFM 表格正常
- [ ] 打开 DevTools → Network，确认请求只发到同源 `/api/chat`，**看不到** `api.deepseek.com`（密钥在服务端）
- [ ] 前端源码（View Source / bundle）中搜不到 `sk-`
- [ ] 故意输错密钥触发错误态，确认显示中文提示且不回显密钥

### 3.7 常见坑

| 坑 | 现象 | 解决 |
|---|---|---|
| 忘记设 Root Directory | 构建报"找不到 package.json" | 设为 `01-stream-chat/sdk-app` |
| 环境变量漏配 | 线上返回 401「密钥无效」 | 平台控制台补 `DEEPSEEK_API_KEY` 后重新部署 |
| 多 lockfile 推断错误 | 构建上下文不一致 | 已在 `next.config.mjs` 锁定 `turbopack.root` |
| 免费层函数超时 | 长回答被截断 | EdgeOne 120s / Vercel Hobby 300s 限制，本项目 timeout 30s 内，不受影响 |

---

## 四、功能演示截图

截图存在 `sdk-app/docs/`，由 `test-screenshots.mjs` 生成（含本机路径，已 gitignore）：

| 文件 | 内容 | 看点 |
|---|---|---|
| `01-empty.png` | 空态首屏 | 输入提示 + "刷新后历史不丢"说明 |
| `02-streaming.png` | 流式打字机 | `status: streaming` + 停止生成按钮 + `**加粗**` 以纯文本显示（印证流式期间不解析 Markdown） |
| `03-markdown.png` | Markdown 完成态 | 标题 + 代码块高亮 + GFM 表格 + 行内代码 |

---

## 五、产出文件

- `next.config.mjs`：锁定 `turbopack.root`，消除多 lockfile 警告
- `sdk-app/docs/01-empty.png`、`02-streaming.png`、`03-markdown.png`：演示截图
- `sdk-app/README.md`：完整项目 README（目标/技术栈/运行/功能/截图/部署）
- `test-day6.mjs`、`test-screenshots.mjs`：测试与截图脚本（含本机路径，gitignore 不入库）

---

## 六、W1 总结与下一步

W1 六天完成了一条完整链路：**浏览器输入 → 服务端代理 → 模型流式返回 → 打字机渲染 → 历史持久化 → Markdown 渲染 → 自测 → 可部署**。

| Day | 主题 | 核心收获 |
|---|---|---|
| 1 | 裸调 API | SSE 帧格式 `data: {...}\n\n` |
| 2 | 手写 SSE + 打字机 | 协议原理，152 行解析器 |
| 3 | AI SDK 7 重写 | 代码量 297→124，框架封装价值 |
| 4 | 安全/错误/中止 | 三道防线，构建期到流期间 |
| 5 | 持久化 + Markdown | 读/写/隔离三问题，流式半截语法对策 |
| 6 | 自测 + 部署 | 6 项清单验证，可部署状态 |

**待办**：账号到位后按第 3 节 SOP 部署，拿到线上链接并回填 README。W2 进入项目③文案 Copilot。

---

## 参考

- `前端转AI应用-部署上线方案.md`：平台对比与备案规则出处
- `前端转AI应用-W1每日详细计划.md`：自测清单与逐日安排
- Vercel / EdgeOne Pages 官方文档

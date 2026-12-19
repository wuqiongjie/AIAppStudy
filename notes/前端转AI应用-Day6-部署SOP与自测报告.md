# 前端转 AI 应用：Day 6 — 自测报告 + 部署 SOP

> 日期：2026-12-19（周六）。对应 `前端转AI应用-W1每日详细计划.md` Day 6（自测 + 部署 + README）。
> 过关状态：自测清单 6 项全绿、生产构建通过、密钥审计通过、截图完成、**已部署上线 + 线上自测 14/14 全通过**。
> 部署：EdgeOne Pages 国内站，线上地址 `https://ai-app-study-dpsenzmdp0ta.edgeone.run`（签名预览链接）。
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

| 平台 | 免费额度 | 国内访问 | 稳定链接 | 推荐度 |
|---|---|---|---|---|
| EdgeOne Pages（腾讯云，国内站） | Edge Functions 300 万次/月、40 项目、500 次构建/月 | 快，直连（大陆节点） | 需绑自定义域名 | ★★★ 首选 |
| Vercel Hobby | 100 GB 带宽/月、100 万次函数调用、函数最长 300s | 不稳定 | 平台域名可长期用 | ★★ 备选/出海 |
| 帽子云 | 静态免费、10 GiB 流量/月 | 可用 | 视情况 | ★ 备选 |

**选择逻辑**：简历作品演示 → 观众在国内 → EdgeOne Pages 国内站优先（国内直连快）。Vercel 是 Next.js 官方平台、部署体验最好，但国内访问不稳定，留作备选。

> **重要修正（2026-12-19 查证）**：早期"平台域名免备案可长期访问"的说法已过时。当前 EdgeOne 规则是——**默认项目域名/部署域名只有 3 小时预览有效期**，超时返回 401，需从控制台点「预览」刷新。要长期稳定访问必须绑定自定义域名。详见 3.8 节。

### 3.1.1 国内站 vs 国际站（关键，账号不互通）

EdgeOne 有**两套完全独立的账号体系**，2026 年 6 月 Pages 已更名为 Makers，但逻辑不变：

| 维度 | 国内站（推荐） | 国际站 |
|---|---|---|
| 入口 | `console.cloud.tencent.com` → EdgeOne → Makers | `edgeone.ai` → 跳腾讯云国际站 |
| 账号 | 微信/QQ 扫码，需中国大陆实名 | 海外邮箱/GitHub，需境外证件实名（大陆证件不可用） |
| 大陆节点 | 有（需备案域名） | 无 |
| 默认域名 | `*.edgeone.site`（新账号也有 `*.edgeone.cool`） | `*.edgeone.app` |
| 免费额度 | 同一套 Makers 配额 | 基本一致；国际站可通过活动多领几个免费套餐 |
| 互通性 | **不互通**——国内站账号无法登录国际站，反之亦然 | 同左 |

**结论**：你用微信扫码注册的腾讯云就是**国内站**，直接用国内站，不要混用国际站。上文 3.4 节的一键部署链接是**国际站**的（`edgeone.ai`），国内站账号用不了，改用国内站控制台手动导入（见 3.4 修正版）。

> CLI 坑：`edgeone login` 默认走国内站回调；账号在国际站会登录失败，需 `--site global` 或 API Token。国内站账号无此问题。

### 3.2 部署前准备（已完成）

- [x] GitHub 仓库已存在且为**公开仓库**：`git@github.com:wuqiongjie/AIAppStudy.git`（API 返回 200，EdgeOne 可直接拉取）
- [x] Day6 代码已 push：`d3e4799..2ded5ac main -> main`，远程 HEAD = 本地 HEAD
- [x] 应用代码在本地通过生产构建（`npm run build` 零警告）
- [x] 密钥只在 `.env.local`，已 gitignore，构建产物与源码均无 `sk-`
- [x] `.env.example` 提供密钥模板（值为占位符）
- [x] `next.config.mjs` 锁定 Turbopack 根目录，避免多 lockfile 推断问题

> 部署平台拉的是 GitHub 上的代码，不是本地。因此 **push 是硬前置**——代码没 push，平台构建的就是旧版本或空仓库。本次已 push 到位。

### 3.3 关键：仓库是多项目结构

本仓库根目录含 4 个项目（01-stream-chat、02-pdf-knowledge-base 等），**部署时必须指定 Root Directory**，否则平台不知道构建哪个项目：

- **Root Directory**：`01-stream-chat/sdk-app`
- **Framework Preset**：Next.js
- **Build Command**：`npm run build`（平台通常自动识别）
- **Output Directory**：默认（Next.js 无需指定）
- **Install Command**：`npm install`

### 3.4 路径 A：EdgeOne Pages 国内站（推荐，账号在这里）

> **入口修正**：你是微信扫码注册的腾讯云 = **国内站**。下面这条一键链接是**国际站**的（`edgeone.ai`），账号不互通，**你用不了**，仅作国际站用户备用。国内站走下方的控制台手动导入。

**国际站一键链接（仅国际站账号可用，备用）**

```
https://edgeone.ai/pages/new?repository-url=https%3A%2F%2Fgithub.com%2Fwuqiongjie%2FAIAppStudy&project-name=stream-chat-assistant&root-directory=01-stream-chat%2Fsdk-app&install-command=npm%20install&build-command=npm%20run%20build&env=DEEPSEEK_API_KEY&env-description=DeepSeek%20API%20Key%20(sk-%20%E5%BC%80%E5%A4%B4)%2C%20%E4%BB%85%E5%9C%A8%E6%9C%8D%E5%8A%A1%E7%AB%AF%E4%BD%BF%E7%94%A8
```

**国内站控制台手动操作（你要走的路）**

1. 打开腾讯云控制台 `https://console.cloud.tencent.com/`，微信扫码登录（首次需完成实名认证，个人实名即可）
2. 顶部搜索「EdgeOne」→ 进入 EdgeOne 产品页 → 左侧菜单找到 **Pages / Makers**（2026 年 6 月起 Pages 更名为 Makers，入口可能显示为 Makers）
3. 首次使用点「立即开通」，免费版 0 元长期有效
4. 新建项目 → 「从 Git 导入」→ 连接 GitHub → 授权仓库（选 **Only select repositories**，只勾 `AIAppStudy`，最小权限原则）
5. 选择仓库 `wuqiongjie/AIAppStudy`，分支 `main`
6. 配置构建（见下方"关键配置"）——重点是**根目录**和**Node 版本**
7. 环境变量：添加 `DEEPSEEK_API_KEY`，值填 DeepSeek 密钥（`sk-` 开头）
8. 加速区域：选「全球（含中国大陆）」或「中国大陆可用区」——见下方陷阱
9. 触发构建，等待 2–5 分钟，拿到项目域名（形如 `*.edgeone.site`）
10. 从控制台「项目概览」右上角点「预览」生成有效链接（3 小时有效），按 3.6 节自测
11. 把链接填进 `01-stream-chat/README.md` 与 `sdk-app/README.md`

**关键配置（两种方式都要核对）**

| 配置项 | 值 | 说明 |
|---|---|---|
| Framework Preset | Next.js | 平台自动识别，确认一下 |
| Root Directory | `01-stream-chat/sdk-app` | **最容易漏**，多项目仓库必须指定 |
| Install Command | `npm install` | 有 package-lock.json，默认即可 |
| Build Command | `npm run build` | 与 package.json 一致 |
| Output Directory | `.next` | 框架预设选 Next 后平台**自动填 `.next`**，这是 Next.js 全栈（SSR + API 路由）的标准值，**不要改成 `./` 或 `out`** |
| **Node.js 版本** | **22.11.0** | **关键**：AI SDK 7 要求 Node 22+。创建向导里**没有**该选项，已通过代码根目录的 `edgeone.json` 锁定（优先级高于控制台），无需手填 |
| 加速区域 | 全球（含中国大陆） | 见下方"加速区域陷阱" |

> **加速区域陷阱**：选「全球（不含中国大陆）」时，平台分配的默认域名**国内访问直接 401 拒绝**（非大陆网络才能访问）。本项目面向国内观众，必须选「含中国大陆」的加速区域。但注意——含大陆区域的项目域名/部署域名也不是长期链接，只有 3 小时预览有效期，详见 3.8 节。

> **环境变量生效时机**：EdgeOne 的环境变量修改只对**新部署**生效，不影响已有部署。若部署后改了密钥，需手动触发一次重新部署。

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
| Node 版本选错 | 构建报 AI SDK 需要 Node 22+ | 已在 `sdk-app/edgeone.json` 写死 `nodeVersion: 22.11.0`；创建向导无此选项，项目创建后在「项目设置 - Node.js 版本」也可改 |
| 加速区域选错 | 平台预览域名国内访问 401 | 选「全球（含中国大陆）」；见 3.8 节链接有效期 |
| 环境变量漏配 | 线上返回 401「密钥无效」 | 平台控制台补 `DEEPSEEK_API_KEY` 后**重新部署**（改变量不自动生效） |
| 改密钥后不重新部署 | 仍用旧密钥 | 环境变量只对新部署生效，手动触发一次重新部署 |
| 代码没 push | 平台构建的是旧版本 | 部署前先 `git push origin main`（本次已完成） |
| 多 lockfile 推断错误 | 构建上下文不一致 | 已在 `next.config.mjs` 锁定 `turbopack.root` |
| 免费层函数超时 | 长回答被截断 | EdgeOne 120s / Vercel Hobby 300s 限制，本项目 timeout 30s 内，不受影响 |

### 3.8 链接有效期与备案：拿到链接后必须知道的事

这是 2026 年规则，也是早期教程最容易过时的地方。**默认域名不是永久链接**：

| 加速区域 | 默认项目域名/部署域名 | 自定义域名 | 大陆访问 |
|---|---|---|---|
| 中国大陆可用区 / 全球（含中国大陆） | **3 小时预览链接**，超时 401，需从控制台点「预览」刷新 | 需 ICP 备案 | 大陆节点，最快 |
| 全球（不含中国大陆） | 非大陆网络可直接访问，大陆网络 401 | 无需备案 | 走境外节点，无速度保障 |

**为什么有 3 小时限制**：平台为合规，默认域名只给临时预览。要长期稳定的访问地址，必须绑定自定义域名。

**三种方案（按投入排序）**：

| 方案 | 做法 | 成本 | 适合 |
|---|---|---|---|
| A · 预览链接 | 每次演示前从控制台点「预览」刷新链接 | 0 | 临时演示、自用、面试当场演示 |
| B · 自定义域名（境外节点） | 买域名 + 加速区域选「不含中国大陆」+ CNAME 接入 | 域名约 ¥50/年，免备案 | 想长期稳定、不追求大陆极速 |
| C · 自定义域名（大陆节点） | 买域名 + 完成 ICP 备案 + 加速区域含大陆 | 域名 ¥50/年 + 备案约 2–4 周 | 正式作品集、长期运营 |

**对本项目（简历演示）的建议**：先用方案 A 完成 Day6 自测与面试演示——把「刷新预览链接」当作演示前的一个固定动作即可。若后续要放进简历作为长期可点链接，再升方案 C（备案域名），这是 W6 部署上线阶段的事。

> 补充：Vercel 的平台域名（`*.vercel.app`）可长期访问、无 3 小时限制，这是它相对 EdgeOne 免费域名的优势；代价是国内访问不稳定。若你不想碰备案又想要长期链接，Vercel（路径 B）可作为备选。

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
| 6 | 自测 + 部署 | 6 项清单验证，线上部署 + 14/14 自测 |

**已完成**：EdgeOne 国内站部署上线，线上链接回填 README。W2 进入项目③文案 Copilot。

---

## 六、实际部署记录（2026-12-19）

**平台**：EdgeOne Pages 国内站（`console.cloud.tencent.com` → EdgeOne → Makers）
**线上地址**：`https://ai-app-study-dpsenzmdp0ta.edgeone.run`

**构建配置（实测可用）**：

| 项 | 值 |
|---|---|
| 加速区域 | 中国大陆可用区 |
| 生产分支 | main |
| 框架预设 | Next |
| 根目录 | `01-stream-chat/sdk-app` |
| 输出目录 | `.next` |
| 构建命令 | `npm run build` |
| 安装命令 | `npm install` |
| Node 版本 | `22.11.0`（通过 `sdk-app/edgeone.json` 锁定，创建向导无此选项） |
| 环境变量 | `DEEPSEEK_API_KEY`（仅服务端） |

### 6.1 签名预览链接机制（实测）

用户给的链接形如 `...?eo_token=xxx&eo_time=xxx`，这是 EdgeOne 的**临时签名访问**：

- 首次请求返回 `302`，`Set-Cookie` 种下两个 cookie：`eo_token` 与 `eo_time`，`Max-Age=10800`（3 小时）
- 重定向到裸域名后，浏览器带 cookie 访问返回 200
- **curl 不带 cookie jar 跟重定向会拿到 401**——分析这类链接时必须用 `curl -c/-b` 保存 cookie，或用浏览器
- 过期后从控制台项目页点「预览」重新生成签名链接

这印证了 3.8 节"默认域名只有 3 小时预览有效期"的规则，也解释了为什么要绑自定义域名才能拿长期稳定链接。

### 6.2 线上自测结果（14/14 全通过）

**主测试 10 项**：页面加载、hydrate 空态、前端无直连 DeepSeek（11 个请求泄露 0）、打字机光标、逐字输出（采样 8 次长度 1→2→8→14→21→29→75→81…）、localStorage 落盘（309 字符）、刷新历史恢复（2 条）、Markdown 代码高亮 + GFM 表格、错误态 400 中文提示、JS 资源加载（16 个）。

**补充测试 4 项**：中止按钮出现、中止后 status 回 ready 且提示"已停止生成"、中止后部分内容落盘、前端 JS bundle 无 `sk-`（扫描 16 个文件共 186 万字符）。

> 线上测试脚本写在 `/tmp`（含签名链接这种临时参数），不入库。线上与本地自测结果一致，证明部署配置正确、密钥未随构建泄露。

---

## 参考

- `前端转AI应用-部署上线方案.md`：平台对比与备案规则出处
- `前端转AI应用-W1每日详细计划.md`：自测清单与逐日安排
- Vercel / EdgeOne Pages 官方文档

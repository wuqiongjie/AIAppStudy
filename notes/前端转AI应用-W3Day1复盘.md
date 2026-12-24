# 前端转 AI 应用：W3 Day1 复盘 — PDF 知识库离线入库三段管线

> 日期：2026-12-24（周四）。对应 `前端转AI应用-全职6周时间规划.md` W3 启动项。
> 主题：项目②「PDF 知识库问答」从零起步，跑通 **解析 → 分块 → Embedding** 离线入库链路，并提供语义相似度自检。
> 过关标准：W2 Day4 晚间续遗留的「W3 启动项目②」完成。状态：**全部通过**。

---

## 一、今日定位：W3 的第一块地基

W2 Day4 收尾时留下的明日待办是「W3 启动项目② PDF 知识库（解析 → 分块 → Embedding）」。项目②目录此前只有一份 293 字节的 README，没有任何代码。

今天不急着上向量库、重排或大模型问答，先把离线入库的三段管路做成可运行、可观察、可替换的独立模块。判断依据来自规划文档的排期：**W3 启动、W4 完成**，W3 Day1 的目标是把「私有文档变成向量」这件事彻底跑通，后面的召回评估与生成才能建立在可靠数据上。

---

## 二、查证先行：一个 404 决定了 Embedding 方案

延续 W2 的纪律——先查证，再动手。今天最关键的分叉是向量模型从哪来：

| 查证项 | 实测结果 | 决策 |
|---|---|---|
| DeepSeek 是否有 `/embeddings` | `POST https://api.deepseek.com/embeddings` → **404 not_found_error** | 现有唯一密钥无法用于向量化，必须另选方案 |
| 本机可用密钥 | 仅 `DEEPSEEK_API_KEY` | 云端通义/智谱需要用户新申请密钥，会阻塞当日闭环 |
| hf-mirror.com 可达性 | HTTP 200 | 可从镜像拉取本地中文向量模型 |
| dashscope 兼容端点可达性 | HTTP 401（仅缺密钥） | 云端通道可达，留作后续一键切换 |
| 本机 `unpdf@3.1.0` 类型 | `extractText(source, { mergePages: false })` 返回 `{ totalPages, text: string[] }` | 直接逐页抽取，不用再装 pdf-parse/pdfjs-dist |
| 本机 `@huggingface/transformers@4.3.2` 类型 | `pipeline('feature-extraction', model, { dtype })` + `_call(texts, { pooling, normalize })` | 按本机签名写，不照旧版 v2/v3 记忆 |

**结论**：采用本地 `Xenova/bge-small-zh-v1.5`（q8 量化，512 维）作为默认嵌入器。它零密钥、约 25MB、中文语义表现稳定、私有文档不出本机；同时抽象出 `Embedder` 接口并内置 `openai-compatible` 实现，后续配好通义/智谱密钥只需改环境变量，不动业务代码。

探针实测：加载含首次下载耗时 16.8 秒，输出 `float32 [2, 512]`，`['苹果手机怎么换电池', 'iPhone 更换电池的步骤']` 余弦相似度 **0.7646**，L2 范数 **1.0000**。

---

## 三、三段管线总览

![W3 Day1 RAG 离线入库三段管线](./W3Day1-RAG离线入库三段管线.svg)

三段各自独立成模块，输入输出是明确的纯数据结构，`/api/ingest` 只负责编排与计时：

1. `Uint8Array` → `PageText[]`（含页码）+ `ParseStats`
2. `PageText[]` + `ChunkOptions` → `Chunk[]`（含页码、字符数、稳定 id）+ `ChunkStats`
3. `Chunk[].text` → `number[][]`（512 维归一化向量）→ `EmbeddedChunk[]` → `data/index.json`

每一段耗时都透出到前端统计卡，瓶颈一眼可见。

---

## 四、改动清单

| 文件 | 作用 |
|---|---|
| `package.json` / `tsconfig.json` / `next.config.mjs` / `.gitignore` | 新建 W3 项目②脚手架；Next.js 16.5.3 + React 19 + TS，把原生依赖放 `serverExternalPackages` |
| `lib/types.ts` | 领域类型：`PageText` / `Chunk` / `EmbeddedChunk` / `IndexState` / `SearchHit` |
| `lib/pdf.ts` | `normalizePageText` + `parsePdf`，基于 unpdf 逐页抽取 |
| `lib/chunker.ts` | `validateChunkOptions` + `chunkPages`，递归分隔符切块 + 尾重叠 + 同页短尾合并 |
| `lib/embedding.ts` | `Embedder` 接口，本地 bge 与 OpenAI 兼容 `/embeddings` 双实现，`getEmbedder()` 按 env 选型 |
| `lib/vector-store.ts` | `cosineSimilarity`、`searchTopK`、`saveIndex`（临时文件 + rename 原子落盘）、`loadIndex` |
| `app/api/ingest/route.ts` | POST multipart 入库：校验 → 三段管线 → 维度校验 → 落盘 |
| `app/api/search/route.ts` | POST 语义检索自检：query 向量化 + 余弦 Top-K + 向量空间维度一致性校验 |
| `app/api/index/route.ts` | GET 当前索引摘要（省略完整向量，仅回传前 8 维供预览） |
| `app/page.tsx` / `globals.css` / `layout.tsx` | 上传与参数调节、管线统计卡、分块预览、语义检索自检四块界面 |
| `data/sample-source.html` / `sample-rag-handbook.pdf` | 用本机 Chrome headless 打印生成的 4 页中文样本手册，作为可复现测试语料 |

---

## 五、解析：为什么坚持逐页

`unpdf` 的 `extractText` 有 `mergePages: true` 的便捷选项，但今天刻意选了 `mergePages: false`：

- 一旦把所有页拼成一个大字符串，分块就无法可靠标注来源页码，前端命中结果只剩一段孤立文本，无法回溯原文；
- 逐页抽取天然得到 `page: 1..N`，让 `page` 字段贯穿分块、向量、检索三层；
- 代价是需要自己按页切块，且不能跨页合并短内容——这是为「引用可定位」付出的明确取舍。

清洗只做保守处理：统一换行、压缩连续空格、去掉分页符和多余空行，但保留段落边界作为后续分块的自然断点。解析结果为空时直接报出「疑似扫描件/图片型 PDF」，不把空数组悄悄放进下游。

---

## 六、分块：递归分隔符 + 尾部重叠

`lib/chunker.ts` 的分隔符由粗到细：

```
\n\n  →  \n  →  。；！？，、  →  空格  →  按字符硬切
```

优先在段落与句边界断开，只有单段超过上限才继续细分。参数默认 `size=320 / overlap=48`，校验规则 `size ∈ [80,2000]`、`overlap ∈ [0, size/2]`，避免极端参数制造垃圾数据。

三个实现细节：

1. **重叠边界对齐**：从上块尾部取 `overlap` 字，优先把起点挪到最近的标点/空格之后，减少「从半个词开始」的概率；
2. **短尾合并**：同页最后一个块若不足 `size × 25%` 且与前块合并后不超限，就合并，消除碎片块；
3. **稳定 id**：`p{page}-c{i}`，同一份 PDF 同参数重跑 id 不变，便于调试与对比。

---

## 七、Embedding：模型选型与可替换性

`Embedder` 接口只有 `info` 和 `embed(texts)` 两个成员，屏蔽模型差异：

| Provider | 触发条件 | 默认模型 | 维度 |
|---|---|---|---|
| `local` | 默认 | `Xenova/bge-small-zh-v1.5`（q8） | 512 |
| `openai-compatible` | `EMBEDDING_PROVIDER=openai-compatible` | `text-embedding-v3`（需配 baseURL/key） | 由 env 或首次返回推断 |

关键设计：

- `pipeline` 实例以 Promise 单例缓存，避免每次请求重复加载模型；加载失败时清空 Promise 允许下次重试；
- `env.remoteHost` 默认指向 `hf-mirror.com`，可用 `HF_ENDPOINT` 覆盖；模型缓存落在 `data/models/`（已 gitignore）；
- 批量按 8 条一组，兼顾内存与吞吐；`pooling: 'cls', normalize: true`；
- 对单条输入 `tolist()` 可能退化为一维数组的情况做了兼容；
- `/api/search` 在检索前校验当前模型维度与索引维度一致，防止换模型后拿不同向量空间硬算相似度导致静默错误。

---

## 八、存储与自检

`data/index.json` 保存完整索引（含 512 维向量），写入采用「先写 `.tmp` 再 `rename`」的原子替换，避免并发读取拿到半截 JSON。API 返回时剥离完整向量，只给前端前 8 维 `vectorPreview`，4 页样本响应体保持轻量。

`/api/search` 是 W3 Day1 的无模型自检手段：同一嵌入器把查询转成向量，逐块算余弦相似度取 Top-K，同时返回页码与分数。这样在接大模型之前，就能先判断「该命中的块有没有排到前面」，把分块/向量的问题和生成的问题隔离开。

---

## 九、验证数据与已知局限

`tsc --noEmit` 零错误、`next build` 零警告（`/`、`/api/index`、`/api/ingest`、`/api/search` 全部注册）。用本机 Chrome 生成的 4 页中文样本手册，真实跑通端到端 **29 项断言全绿**：

| 指标 | 实测 |
|---|---|
| PDF 解析 | 4 页、1524 字、205 ms |
| 分块（320/48） | 7 块、均长 229 字、范围 67–319 字、1 ms |
| 向量化 | 512 维、7 条、705 ms（含首次模型加载摊销后） |
| 语义自检 | 4 组查询 Top-1 页码全部命中目标页（3 / 2 / 4 / 2），分数 0.5607–0.7559 |
| 参数重跑 | 改 160/24 后块数 7 → 13，重跑检索仍命中第 4 页 |
| 异常校验 | 非 PDF 文件头、缺文件、空查询、topK 越界均返回 400 |

界面也已用 Chrome headless 截图确认：上传区、统计卡、分块列表与检索区布局正常。

**已知局限（留到 W4 处理）**：

1. 字符级重叠偶尔会在英文词中间切开（如 `worker 文 | 件`），后续可改成基于句子/token 的重叠对齐；
2. 仅支持文本型 PDF，扫描件需先接 OCR；
3. 当前 `data/index.json` 只存单份文档索引，多文档与向量库（Chroma/FAISS）在 W4 引入；
4. 尚未接大模型生成带引用回答，也还没有评测集与召回指标。

---

## 十、明日待办与提交记录

- **明日待办**：W3 Day2 接入向量检索与大模型问答闭环（DeepSeek 已有密钥），建立最小召回评测集；随后 W4 扩展混合检索、重排与召回率指标。
- **提交记录**：`1f742d9 feat: W3 Day1——项目② PDF 解析、分块与 Embedding 离线入库管线`（24 文件），已推送 `origin/main`，远端 HEAD 与本地一致；三个 `.miora` 会话产物仍未跟踪、未纳入仓库。

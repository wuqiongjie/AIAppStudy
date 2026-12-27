# 项目② PDF 知识库问答

- **排期**：W3 启动 · W4 完成
- **核心能力**：RAG 全链路、分块策略、BM25 + 向量混合检索（RRF）、交叉编码器重排、多文档 docId 隔离、带引用生成、召回评估与拒答阈值标定
- **验收标准**：上传 PDF 后可问答，能说明召回指标并有评测集
- **技术栈**：Next.js 16 + TypeScript + unpdf + @huggingface/transformers（本地 bge-small-zh-v1.5 与 bge-reranker-base）+ DeepSeek chat/completions

## 当前状态（W4 Day2）

已完成 **多文档入库 → docId 范围隔离 → BM25 + 稠密向量 RRF 混合召回 → 交叉编码器精排 → logit 拒答门禁 / 跨文档带引用问答 → 四模式评测与窗口探针** 闭环。尚未接入多轮对话（W4 后续）。

### 两条链路

| 链路 | 模块 | 关键取舍 |
|---|---|---|
| 离线 | `lib/pdf.ts` | unpdf `extractText(mergePages:false)` 逐页抽取，保留准确页码；空文本明确报扫描件错误 |
| 离线 | `lib/chunker.ts` | 递归分隔符（段落→句子→字符）+ 尾部重叠 + 同页短尾合并；块不跨页以保证引用可定位；默认 size=320 / overlap=48；块 ID 为 `${docId}:p${page}-c${i}` |
| 离线 | `lib/embedding.ts` | 本地 `Xenova/bge-small-zh-v1.5` q8（512 维，CLS + L2 归一化），零密钥、数据不出本机；`Embedder` 接口支持 `openai-compatible` 云端切换 |
| 离线 | `lib/vector-store.ts` | `LibraryState v2` 多文档库，旧单文档索引自动迁移；`docId` 由文件名派生并 upsert；按 `docIds` 选文档后合并 items；原子落盘 |
| 在线 | `lib/bm25.ts` | 中文 bigram + 英文词条分词，Okapi BM25（`k1=1.5, b=0.75`）；IDF 在选定范围内统计，索引不落盘 |
| 在线 | `lib/retrieval.ts` | `dense / bm25 / hybrid / rerank` 四模式；按查询文本缓存向量 `Map<query, vector>` 支持子集复用；`rrfFuse` 按名次融合（`k=60`），保留双通道与 RRF 名次诊断 |
| 在线 | `lib/reranker.ts` | 本地交叉编码器 `Xenova/bge-reranker-base`（q8 约 266MB），对 RRF Top-N 候选逐条计算 query-passage 原始 logit；批大小 8、query 串行、单例缓存 |
| 在线 | `lib/rag.ts` | `[n] 《docName》第 X 页` 跨文档编号上下文（2400 字上限）、三条硬约束 Prompt、引用编号回链与错误归一化 |
| 评测 | `lib/eval.ts` | Hit@K / Recall@K / Precision@K / MRR@K + 负样本阈值拒答；相关性按「docId + 页码」双键判定；同时输出余弦与 logit 两套拒答结果 |

### 接口

| 端点 | 方法 | 说明 |
|---|---|---|
| `/api/ingest` | POST | multipart 上传 PDF（≤15MB，校验 `%PDF-` 文件头），可选 `docId`（默认文件名派生，同名替换），返回 `replaced` 与逐段耗时 |
| `/api/index` | GET | 返回多文档库摘要（不含完整向量，仅前 8 维预览），兼容单文档 `index` 字段 |
| `/api/index?docId=` | DELETE | 移除指定文档记录，其余文档不受影响 |
| `/api/search` | POST | `{ query, topK?, mode?, rrfK?, rerankWindow?, docIds? }` → 指定范围与模式检索，返回 `docIds`、文档名、双通道/RRF 名次与重排 logit 诊断 |
| `/api/ask` | POST | `{ question, topK?, mode?, rerankWindow?, docIds?, rerankThreshold? }` → 召回（可选精排）+ DeepSeek 带引用生成；启用 `rerankThreshold` 且 Top-1 logit 不达标时零 token 直接拒答 |
| `/api/eval` | POST | `{ topK?, mode?, threshold?, bm25Threshold?, rrfK?, rerankWindow?, docIds?, logitThreshold?, compare?, windowProbe?, checkRefusal? }` → 跑 `data/eval-set.json` 评测集，返回四模式对照、logit 可分性与 5/10/20 窗口探针 |

前端 `/` 提供追加入库、文档库范围勾选与单文档移除、分块预览、混合检索自检、跨文档带引用问答与四模式评测对照（含窗口探针）六块面板。

### 本地运行

```bash
npm install
cp .env.example .env.local   # 填入 DEEPSEEK_API_KEY（本地学习也会回退读取 ../01-stream-chat/.env）
npm run dev        # http://localhost:3200
npm run build      # tsc --noEmit && next build
```

Embedding 首次入库会下载约 25MB 量化模型，重排首次调用会下载约 266MB 的 `Xenova/bge-reranker-base` q8 模型（均默认走 `https://hf-mirror.com/`，可用 `HF_ENDPOINT` 覆盖；重排模型可用 `RERANK_MODEL` 覆盖），缓存于 `data/models/`。

切换到云端 Embedding（如通义兼容接口）：

```bash
EMBEDDING_PROVIDER=openai-compatible
EMBEDDING_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
EMBEDDING_API_KEY=你的密钥
EMBEDDING_MODEL=text-embedding-v3
EMBEDDING_DIMENSION=1024
```

切换后需重新入库，避免不同向量空间混用。大模型可通过 `DEEPSEEK_BASE_URL` / `DEEPSEEK_MODEL` 指向其他 OpenAI 兼容接口。

### 目录

```
app/
  api/ingest/route.ts     入库编排、docId upsert 与计时
  api/index/route.ts      多文档库查询与单文档删除
  api/search/route.ts     范围过滤与四模式检索自检
  api/ask/route.ts        跨文档带引用问答与 logit 拒答门禁
  api/eval/route.ts       评测、四模式对照、logit 标定与窗口探针
  page.tsx / globals.css  六块交互面板
lib/
  types.ts                DocumentState / LibraryState / SearchHit 等领域类型
  pdf.ts                  PDF 解析与文本清洗
  chunker.ts              递归分块、重叠与全局块 ID
  embedding.ts            本地 / 云端 Embedding 抽象
  vector-store.ts         多文档库读写、旧格式迁移与范围选择
  bm25.ts                 中文 bigram 分词与 BM25 检索
  retrieval.ts            四模式统一检索、RRF 融合、精排编排与向量映射
  reranker.ts             本地交叉编码器单例加载与 raw logit 打分
  rag.ts                  跨文档上下文拼装、Prompt、引用解析与模型调用
  eval.ts                 评测指标计算（docId + 页码双键）
data/
  sample-source.html      第一份中文语料源（RAG 工程实践）
  sample-rag-handbook.pdf 4 页中文样本
  deploy-source.html      第二份中文语料源（前端发布与故障处置）
  sample-deploy-runbook.pdf 4 页不同领域样本
  eval-set.json           38 条跨文档评测集（32 正 + 6 负）
  index.json              运行时多文档索引（gitignore）
  models/                 本地模型缓存（gitignore）
scripts/
  verify-day3.mjs         26 项混合检索端到端验收（W3 Day3 基线）
  verify-day4.mjs         38 项交叉编码器重排端到端验收（W4 Day1）
  verify-day5.mjs         45 项多文档与跨文档拒答端到端验收（W4 Day2）
  verify-browser.mjs      15 项本机 Chrome 真实交互验收（CDP）
```

### 验收与已知局限

- W3 Day1 实测：4 页 / 1524 字 → 7 块（320/48，均长 229 字）→ 512 维向量，解析 205ms / 分块 1ms / 向量化 705ms；4 组语义查询 Top-1 页码全部命中；端到端 29 项断言全绿。
- W3 Day2 实测：Top-3 评测 Hit@3 = 1.000、Recall@3 = 1.000、Precision@3 = 0.5152、MRR@3 = 0.9394；阈值 0.55 拒答 2/2、模型拒答抽检 2/2；端到端 27 项断言全绿。
- W3 Day3 实测（Top-3，13 条）：dense / bm25 / hybrid 的 Hit@3 均 1.0000、Precision@3 均 0.5152；MRR@3 分别 0.9394 / 1.0000 / 0.9545；Q02 首相关 #3 / #1 / #2；26 项断言全绿。
- W4 Day1 实测（Top-3，21 条）：dense / bm25 / hybrid / rerank 的 MRR@3 分别 0.9352 / 1.0000 / 0.9722 / **1.0000**；Q02 首相关 #3 / #1 / #2 / **#1**（logit 2.3656 vs -0.0966）；38 项断言全绿。
- W4 Day2 实测（Top-3，38 条 = 32 正 + 6 负，2 份文档共 12 块）：dense / bm25 / hybrid / rerank 的 Hit@3 与 Recall@3 均 1.0000；Precision@3 分别 0.4583 / 0.4896 / 0.4792 / 0.4687；MRR@3 分别 0.9115 / 1.0000 / 0.9688 / **1.0000**；rerank Top-1 命中率 1.0000、模型拒答抽检 6/6。logit 可分性：正样本 Top-1 最小 **1.7633**、负样本最大 **-0.1778**，阈值 0 拒答 6/6 且 0 误拒（中点建议 0.7928）；余弦 0.55 拒答 5/6（Q37 拼接式陷阱题 0.6161 误放行）、BM25 2.0 拒答 3/6。窗口 5 相对窗口 10 全量精排耗时从 58.8s 降至 30.7s（-47.8%）且 MRR 与拒答不回归。API 45 项 + 本机 Chrome 交互 15 项全绿、0 JS 异常、tsc 与 next build 零错误。
- 关键发现：① 归一化中文向量余弦基线偏高，且拼接式陷阱题（Q37）可击穿 0.55 阈值，交叉编码器 logit 可分性显著更优，适合做零 token 拒答门禁；② RRF 压平 BM25 强分差，重排负责精排，排序分与拒答分须分离；③ 词法重叠陷阱在多库下被放大，阈值绑定语料分布，不可跨库直接沿用；④ 按块计的 Precision 受同页霸榜与跨库相似块影响，需结合 MRR 与下游引用评估。
- 局限：仅支持文本型 PDF（扫描件需 OCR）；字符级重叠偶尔在英文词中间切开；中文 bigram 无语义分词；双文档共享同一 Embedding 模型与维度；单轮对话，未接入多轮上下文；CPU 上 q8 重排约 160–190ms/对，窗口 5 单条问答精排约 3s。

### 相关文档

- 复盘：`notes/前端转AI应用-W3Day1复盘.md`、`notes/前端转AI应用-W3Day2复盘.md`、`notes/前端转AI应用-W3Day3复盘.md`、`notes/前端转AI应用-W4Day1复盘.md`、`notes/前端转AI应用-W4Day2复盘.md`
- 知识点：`notes/AI知识点-PDF解析分块与Embedding.md`、`notes/AI知识点-RAG核心概念大白话科普.md`、`notes/AI知识点-RAG召回评估与引用生成.md`、`notes/AI知识点-BM25与RRF混合检索.md`、`notes/AI知识点-交叉编码器重排.md`、`notes/AI知识点-多文档RAG隔离与拒答阈值标定.md`
- 配图：`notes/W3Day1-RAG离线入库三段管线.svg`、`notes/W3Day2-RAG在线问答与召回评测.svg`、`notes/W3Day3-BM25与RRF混合检索链路.svg`、`notes/W4Day1-交叉编码器重排链路.svg`、`notes/W4Day2-多文档隔离与跨文档评测链路.svg`

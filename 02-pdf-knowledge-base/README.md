# 项目② PDF 知识库问答

- **排期**：W3 启动 · W4 完成
- **核心能力**：RAG 全链路、分块策略、BM25 + 向量混合检索（RRF）、交叉编码器重排、带引用生成、召回评估
- **验收标准**：上传 PDF 后可问答，能说明召回指标并有评测集
- **技术栈**：Next.js 16 + TypeScript + unpdf + @huggingface/transformers（本地 bge-small-zh-v1.5）+ DeepSeek chat/completions

## 当前状态（W4 Day1）

已完成 **离线入库 → BM25 + 稠密向量 RRF 混合召回 → 交叉编码器精排 → 带引用问答 → 四模式评测对照** 闭环。尚未接入多文档索引与多轮对话（W4 后续）。

### 两条链路

| 链路 | 模块 | 关键取舍 |
|---|---|---|
| 离线 | `lib/pdf.ts` | unpdf `extractText(mergePages:false)` 逐页抽取，保留准确页码；空文本明确报扫描件错误 |
| 离线 | `lib/chunker.ts` | 递归分隔符（段落→句子→字符）+ 尾部重叠 + 同页短尾合并；块不跨页以保证引用可定位；默认 size=320 / overlap=48 |
| 离线 | `lib/embedding.ts` | 本地 `Xenova/bge-small-zh-v1.5` q8（512 维，CLS + L2 归一化），零密钥、数据不出本机；`Embedder` 接口支持 `openai-compatible` 云端切换 |
| 在线 | `lib/bm25.ts` | 中文 bigram + 英文词条分词，Okapi BM25（`k1=1.5, b=0.75`）建索引与检索 |
| 在线 | `lib/retrieval.ts` | `dense / bm25 / hybrid / rerank` 四模式；`rrfFuse` 按名次融合（`k=60`），`prepareRetrieval` 一次准备多模式复用，保留双通道与 RRF 名次诊断 |
| 在线 | `lib/reranker.ts` | 本地交叉编码器 `Xenova/bge-reranker-base`（q8 约 266MB），对 RRF Top-N 候选逐条计算 query-passage 原始 logit；批大小 8、query 串行、单例缓存 |
| 在线 | `lib/rag.ts` | `[n] 第 X 页` 编号上下文（2400 字上限）、三条硬约束 Prompt、引用编号回链与错误归一化 |
| 评测 | `lib/eval.ts` | Hit@K / Recall@K / Precision@K / MRR@K + 负样本阈值拒答与模型拒答抽检；`scoreScale` 区分排序分与拒答分 |

### 接口

| 端点 | 方法 | 说明 |
|---|---|---|
| `/api/ingest` | POST | multipart 上传 PDF（≤15MB，校验 `%PDF-` 文件头），参数 `size`/`overlap`，返回逐段耗时与分块预览 |
| `/api/search` | POST | `{ query, topK?, mode?, rrfK?, rerankWindow? }` → 指定模式检索，返回页码、分数、双通道/RRF 名次与重排 logit 诊断 |
| `/api/ask` | POST | `{ question, topK?, mode?, rerankWindow? }` → 召回（可选精排）+ DeepSeek 带引用生成，返回 `answer`、`citations`、`hits`、`rerank`、`usage` 与分段耗时 |
| `/api/eval` | POST | `{ topK?, mode?, threshold?, bm25Threshold?, rrfK?, rerankWindow?, compare?, checkRefusal? }` → 跑 `data/eval-set.json` 评测集，`compare=true` 一次输出四模式对照与 logit 可分性摘要 |
| `/api/index` | GET | 返回当前索引摘要（不含完整向量，仅前 8 维预览） |

前端 `/` 提供上传入库、参数调节、管线统计、分块预览、混合检索自检（含重排候选数）、带引用问答与四模式评测对照六块面板。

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
  api/ingest/route.ts     入库编排与计时
  api/search/route.ts     混合/单通道检索自检
  api/ask/route.ts        带引用问答闭环
  api/eval/route.ts       召回评测、三模式对照与拒答抽检
  api/index/route.ts      索引摘要
  page.tsx / globals.css  六块交互面板
lib/
  types.ts                领域类型
  pdf.ts                  PDF 解析与文本清洗
  chunker.ts              递归分块与重叠
  embedding.ts            本地 / 云端 Embedding 抽象
  vector-store.ts         余弦相似度、Top-K 与原子落盘
  bm25.ts                 中文 bigram 分词与 BM25 检索
  retrieval.ts            四模式统一检索、RRF 融合、精排编排与维度校验
  reranker.ts             本地交叉编码器单例加载与 raw logit 打分
  rag.ts                  上下文拼装、Prompt、引用解析与模型调用
  eval.ts                 评测指标计算
data/
  sample-source.html      中文测试语料源
  sample-rag-handbook.pdf 4 页中文样本（Chrome headless 生成）
  eval-set.json           21 条评测集（18 正 + 3 负，含专名/数字/词汇重叠题）
  index.json              运行时索引（gitignore）
  models/                 本地模型缓存（gitignore）
scripts/
  verify-day3.mjs         26 项混合检索端到端验收（W3 Day3 基线）
  verify-day4.mjs         38 项交叉编码器重排端到端验收（W4 Day1）
```

### 验收与已知局限

- W3 Day1 实测：4 页 / 1524 字 → 7 块（320/48，均长 229 字）→ 512 维向量，解析 205ms / 分块 1ms / 向量化 705ms；4 组语义查询 Top-1 页码全部命中；端到端 29 项断言全绿。
- W3 Day2 实测：Top-3 评测 Hit@3 = 1.000、Recall@3 = 1.000、Precision@3 = 0.5152、MRR@3 = 0.9394；阈值 0.55 拒答 2/2、模型拒答抽检 2/2；问答召回约 130–170ms / 生成约 550–1030ms；端到端 27 项断言全绿。
- W3 Day3 实测（Top-3，13 条）：dense / bm25 / hybrid 的 Hit@3 均 1.0000、Precision@3 均 0.5152；MRR@3 分别 0.9394 / 1.0000 / 0.9545；Q02 首相关 #3 / #1 / #2；26 项断言全绿。
- W4 Day1 实测（Top-3，21 条 = 18 正 + 3 负）：dense / bm25 / hybrid / rerank 的 Hit@3 与 Recall@3 均 1.0000，Precision@3 分别 0.5000 / 0.5556 / 0.5370 / 0.5185，MRR@3 分别 0.9352 / 1.0000 / 0.9722 / **1.0000**；Q02 首相关 #3 / #1 / #2 / **#1**（logit 2.3656 vs P3 -0.0966）。rerank 阈值拒答 3/3、模型拒答抽检 3/3、问答引用第 2 页；端到端 38 项断言全绿。
- 关键发现：① 归一化中文向量余弦基线偏高（负样本 Top-1 达 0.5327），单靠分数阈值无法可靠拒答，由 Prompt 兜底；② RRF 只按名次融合会压平 BM25 强分差，排序分与拒答分须分离；③ 交叉编码器让 18 条正样本首相关全部排第 1，但 Top-3 常同页霸榜导致按块计的 Precision 下降；④ 重排 logit 可分性（正样本最小 1.3822 vs 负样本最大 -4.8653）远优于余弦（0.4878 vs 0.5054 倒挂），但跨文档阈值仍待标定。
- 局限：仅支持文本型 PDF（扫描件需 OCR）；字符级重叠偶尔在英文词中间切开；中文 bigram 无语义分词；单文档索引；无多轮对话；CPU 上 q8 重排约 181ms/对，全量评测约 29s；评测集仍绑定单一样本手册。

### 相关文档

- 复盘：`notes/前端转AI应用-W3Day1复盘.md`、`notes/前端转AI应用-W3Day2复盘.md`、`notes/前端转AI应用-W3Day3复盘.md`、`notes/前端转AI应用-W4Day1复盘.md`
- 知识点：`notes/AI知识点-PDF解析分块与Embedding.md`、`notes/AI知识点-RAG核心概念大白话科普.md`、`notes/AI知识点-RAG召回评估与引用生成.md`、`notes/AI知识点-BM25与RRF混合检索.md`、`notes/AI知识点-交叉编码器重排.md`
- 配图：`notes/W3Day1-RAG离线入库三段管线.svg`、`notes/W3Day2-RAG在线问答与召回评测.svg`、`notes/W3Day3-BM25与RRF混合检索链路.svg`、`notes/W4Day1-交叉编码器重排链路.svg`

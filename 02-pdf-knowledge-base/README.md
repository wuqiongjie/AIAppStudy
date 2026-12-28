# 项目② PDF 知识库问答

- **排期**：W3 启动 · W4 完成
- **核心能力**：RAG 全链路、分块策略、BM25 + 向量混合检索（RRF）、交叉编码器重排、多文档 docId 隔离、多轮会话与指代消解/查询改写、带引用生成、两级拒答防线与 logit 阈值标定、单轮/多轮评测集、W5 Agent 工具化检索接口
- **验收标准**：上传 PDF 后可问答，能说明召回指标并有评测集
- **技术栈**：Next.js 16 + TypeScript + unpdf + @huggingface/transformers（本地 bge-small-zh-v1.5 与 bge-reranker-base）+ DeepSeek chat/completions

## 当前状态（W4 Day4 · W4 收口）

已完成 **三文档入库（32 块）→ docId 范围隔离 → 会话历史与双路线查询改写 → BM25 + 稠密向量 RRF 混合召回 → 扁平批交叉编码器精排（默认窗口 5）→ 两级拒答防线（L1 零 token logit 门禁 + L2 Grounding Prompt）→ 63 条单轮与 36 轮多轮评测 / logit 阈值标定 / 全量窗口复核 → 双出口（用户多轮问答 + W5 Agent 检索工具）** 闭环。

### 两条链路

| 链路 | 模块 | 关键取舍 |
|---|---|---|
| 离线 | `lib/pdf.ts` | unpdf `extractText(mergePages:false)` 逐页抽取，保留准确页码；空文本明确报扫描件错误 |
| 离线 | `lib/chunker.ts` | 递归分隔符（段落→句子→字符）+ 尾部重叠 + 同页短尾合并；块不跨页以保证引用可定位；默认 size=320 / overlap=48；块 ID 为 `${docId}:p${page}-c${i}` |
| 离线 | `lib/embedding.ts` | 本地 `Xenova/bge-small-zh-v1.5` q8（512 维，CLS + L2 归一化），零密钥、数据不出本机；`Embedder` 接口支持 `openai-compatible` 云端切换 |
| 离线 | `lib/vector-store.ts` | `LibraryState v2` 多文档库，旧单文档索引自动迁移；`docId` 由文件名派生并 upsert；按 `docIds` 选文档后合并 items；原子落盘 |
| 在线 | `lib/bm25.ts` | 中文 bigram + 英文词条分词，Okapi BM25（`k1=1.5, b=0.75`）；IDF 在选定范围内统计，索引不落盘 |
| 在线 | `lib/session.ts` | 会话原子落盘（单会话 ≤8 轮、全局 ≤50 会话）、`scopeKey` 范围一致性守卫、稳定 `topicAnchor`（24 字上限）规则改写（零 token，跳过拒答轮提取锚点）、可选 LLM 改写（失败回退规则）、防编号漂移约束 |
| 在线 | `lib/retrieval.ts` | `dense / bm25 / hybrid / rerank` 四模式；按查询文本缓存向量 `Map<query, vector>` 支持子集复用；`rrfFuse` 按名次融合（`k=60`），默认精排窗口 5；`fillDenseScores` 为 BM25-only 块补齐真实余弦，消除拒答量纲污染 |
| 在线 | `lib/reranker.ts` | 本地交叉编码器 `Xenova/bge-reranker-base`（q8 约 266MB），跨查询扁平批 `scorePairs` 计算 query-passage 原始 logit；批大小 16、单例缓存 |
| 在线 | `lib/rag.ts` | `[n] 《docName》第 X 页` 跨文档编号上下文（2400 字上限）、三条硬约束 Prompt（L2 Grounding 兜底）、引用编号回链与错误归一化 |
| 在线 | `lib/tools.ts` | W5 预留 `search_knowledge_base` 工具：OpenAI Function Calling schema、不可信 JSON 入参校验、`invokeRagSearchTool` 永不抛异常、结构化证据与 `role='tool'` 消息构造器；只检索不生成 |
| 评测 | `lib/eval.ts` | Hit@K / Recall@K / Precision@K / MRR@K + 负样本阈值拒答；相关性按「docId + 页码」双键判定；同时输出余弦与 logit 两套拒答结果；`calibrateLogitThreshold` 扫描平衡准确率与零误拒边界 |
| 评测 | `lib/multiturn-eval.ts` | 12 场景 36 轮多轮评测：字面触发率、追问语义准确率、字面未改动率、检索命中、拒答一致性与「错改但蒙对页」计数 |

### 接口

| 端点 | 方法 | 说明 |
|---|---|---|
| `/api/ingest` | POST | multipart 上传 PDF（≤15MB，校验 `%PDF-` 文件头），可选 `docId`（默认文件名派生，同名替换），返回 `replaced` 与逐段耗时 |
| `/api/index` | GET | 返回多文档库摘要（不含完整向量，仅前 8 维预览），兼容单文档 `index` 字段 |
| `/api/index?docId=` | DELETE | 移除指定文档记录，其余文档不受影响 |
| `/api/search` | POST | `{ query, topK?, mode?, rrfK?, rerankWindow?, docIds? }` → 指定范围与模式检索，返回 `docIds`、文档名、双通道/RRF 名次与重排 logit 诊断 |
| `/api/ask` | POST | `{ question, topK?, mode?, rerankWindow?, docIds?, rerankThreshold?, sessionId?, rewriteMode?, history?, resetHistory? }` → 会话历史 + 规则/模型改写 → 召回（默认窗口 5）+ DeepSeek 带引用生成；`rerankThreshold` 命中时零 token 直接拒答；切换 `docIds` 或 `resetHistory` 自动重置历史 |
| `/api/eval` | POST | `{ topK?, mode?, threshold?, bm25Threshold?, rrfK?, rerankWindow?, docIds?, logitThreshold?, compare?, windowProbe?, fullWindowProbe?, checkRefusal? }` → 跑 63 条 `data/eval-set.json`，返回四模式对照、`logitCalibration`（扫描表 / 零误拒边界）、3/5/10/20 窗口探针与全量窗口对照 |
| `/api/session` | GET / DELETE | GET 无参返回会话列表，`?sessionId=` 返回完整轮次；DELETE `?sessionId=` 清空会话，不影响文档索引库 |
| `/api/eval/multiturn` | GET / POST | GET 返回 12 场景 36 轮元信息；POST `{ rewriteModes?, topK?, mode?, rerankThreshold? }` 跑 `none / rule / model` 多轮检索侧评测 |
| `/api/tools/search` | GET / POST | GET 返回 OpenAI 工具清单；POST 接受直接 args 或 `tool_call` 包装，返回结构化证据与 `rejected` 门禁标记，或 `role='tool'` 回填消息；非法入参 400 结构化错误 |

前端 `/` 提供追加入库、文档库范围勾选与单文档移除、分块预览、混合检索自检、多轮会话与带引用问答（含改写轨迹）、单轮评测与 logit 阈值标定（含 4 档/全量窗口探针）、多轮会话评测集、W5 工具接口自检共八块面板。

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
  api/ask/route.ts        多轮会话、双路线改写、带引用问答与 L1 logit 拒答门禁
  api/session/route.ts    会话列表、详情查询与清空
  api/eval/route.ts       评测、四模式对照、logit 标定与 3/5/10/20 窗口探针
  api/eval/multiturn/     多轮改写语义与拒答一致性评测
  api/tools/search/       W5 Agent 检索工具清单与调用
  page.tsx / globals.css  八块交互面板
lib/
  types.ts                DocumentState / LibraryState / SearchHit 等领域类型
  pdf.ts                  PDF 解析与文本清洗
  chunker.ts              递归分块、重叠与全局块 ID
  embedding.ts            本地 / 云端 Embedding 抽象
  vector-store.ts         多文档库读写、旧格式迁移与范围选择
  session.ts              会话落盘、范围守卫、规则/模型查询改写与历史消息
  bm25.ts                 中文 bigram 分词与 BM25 检索
  retrieval.ts            四模式统一检索、RRF 融合、denseScore 补齐与扁平精排编排
  reranker.ts             本地交叉编码器单例加载、扁平批 raw logit 打分
  rag.ts                  跨文档上下文拼装、Grounding Prompt、引用解析与模型调用
  eval.ts                 评测指标计算（docId + 页码双键）与 logit 阈值标定
  multiturn-eval.ts       多轮检索侧评测（触发率、语义准确率、拒答一致性）
  tools.ts                OpenAI 工具声明、入参校验、证据检索与 role=tool 构造
data/
  sample-source.html      第一份中文语料源（RAG 工程实践）
  sample-rag-handbook.pdf 4 页中文样本（7 块）
  deploy-source.html      第二份中文语料源（前端发布与故障处置）
  sample-deploy-runbook.pdf 4 页不同领域样本（5 块）
  db-cache-source.html    第三份中文语料源（数据库与 Redis 运维）
  sample-db-cache-ops.pdf 10 页不同领域样本（20 块）
  eval-set.json           63 条跨文档评测集（51 正 + 12 负，含 3 条拼接陷阱）
  multiturn-eval-set.json 12 场景 / 36 轮多轮评测集
  index.json              运行时多文档索引（gitignore）
  sessions.json           运行时会话轨迹（gitignore）
  models/                 本地模型缓存（gitignore）
scripts/
  verify-day3.mjs         26 项混合检索端到端验收（W3 Day3 基线）
  verify-day4.mjs         38 项交叉编码器重排端到端验收（W4 Day1）
  verify-day5.mjs         45 项多文档与跨文档拒答端到端验收（W4 Day2）
  verify-day6.mjs         46 项多轮会话、双路线改写与增量索引一致性验收（W4 Day3）
  verify-day7.mjs         48 项三文档重标、两级拒答、工具契约与多轮评测验收（W4 Day4）
  verify-browser.mjs      25 项本机 Chrome 真实交互验收（CDP）
```

### 验收与已知局限

- W3 Day1 实测：4 页 / 1524 字 → 7 块（320/48，均长 229 字）→ 512 维向量，解析 205ms / 分块 1ms / 向量化 705ms；4 组语义查询 Top-1 页码全部命中；端到端 29 项断言全绿。
- W3 Day2 实测：Top-3 评测 Hit@3 = 1.000、Recall@3 = 1.000、Precision@3 = 0.5152、MRR@3 = 0.9394；阈值 0.55 拒答 2/2、模型拒答抽检 2/2；端到端 27 项断言全绿。
- W3 Day3 实测（Top-3，13 条）：dense / bm25 / hybrid 的 Hit@3 均 1.0000、Precision@3 均 0.5152；MRR@3 分别 0.9394 / 1.0000 / 0.9545；Q02 首相关 #3 / #1 / #2；26 项断言全绿。
- W4 Day1 实测（Top-3，21 条）：dense / bm25 / hybrid / rerank 的 MRR@3 分别 0.9352 / 1.0000 / 0.9722 / **1.0000**；Q02 首相关 #3 / #1 / #2 / **#1**（logit 2.3656 vs -0.0966）；38 项断言全绿。
- W4 Day2 实测（Top-3，38 条 = 32 正 + 6 负，2 份文档共 12 块）：dense / bm25 / hybrid / rerank 的 Hit@3 与 Recall@3 均 1.0000；Precision@3 分别 0.4583 / 0.4896 / 0.4792 / 0.4687；MRR@3 分别 0.9115 / 1.0000 / 0.9688 / **1.0000**；rerank Top-1 命中率 1.0000、模型拒答抽检 6/6。logit 可分性：正样本 Top-1 最小 **1.7633**、负样本最大 **-0.1778**，阈值 0 拒答 6/6 且 0 误拒（中点建议 0.7928）；余弦 0.55 拒答 5/6（Q37 拼接式陷阱题 0.6161 误放行）、BM25 2.0 拒答 3/6。窗口 5 相对窗口 10 全量精排耗时从 58.8s 降至 30.7s（-47.8%）且 MRR 与拒答不回归。API 45 项 + 本机 Chrome 交互 15 项全绿、0 JS 异常、tsc 与 next build 零错误。
- W4 Day3 实测：默认 `rerankWindow=5`，38 题全量精排 190 对 / 32.6s，Hit@3 / Recall@3 / MRR@3 均 **1.0000**、logit 拒答 6/6、BM25 词表 1334。规则改写零 token 完成 5 轮连续指代追问（`那它…` → `灰度放量至少观察多久？`；跨话题 `对它` → `对bge-small-zh-v1.5`），`topicAnchor` 稳定不滚动污染；复合指代「后者」需模型改写，规则改写受单锚点限制会误绑前者（两者在小语料上都可能蒙对同一页，故须直接断言改写文本）。会话隔离、范围变更自动重置、`resetHistory` 落盘一致、拒答轮次入历史、引用编号仅归本轮全部通过。增量一致性：删除 deploy 文档后词表 1334→799、无残留块，重入库 + 同名 upsert 后词表与全部指标恢复基线。API 46 项 + 本机 Chrome 交互 22 项全绿、0 JS 异常、tsc 零错误。
- W4 Day4 实测（Top-3，63 条 = 51 正 + 12 负，3 份文档 32 块，BM25 词表 2765，窗口 5）：dense / bm25 / hybrid / rerank 的 Hit@3 与 Recall@3 分别 0.9608 / 1.0000 / 1.0000 / **1.0000**，MRR@3 分别 0.8824 / 1.0000 / 0.9575 / **1.0000**，Precision@3 分别 0.4706 / 0.4967 / 0.4837 / **0.5033**；rerank Top-1 命中率 1.0000。logit 可分性被拼接陷阱打破：正样本最低 **1.3898**、负样本最高 **4.9790**（间隔 -3.5892）；阈值 **0.5** 零 token 拒答 9/12、0 误拒，平衡准确率最优阈值 3.1929 因误拒 3 正而弃用；L2 Grounding 对放行负样本 12/12 拒答（拼接陷阱 3/3）。全量窗口 3/5/10/20 精排 189/315/630/1260 对、44.2/58.8/113.7/226.9s，Hit@3/MRR@3 均为 1.0000、0 正样本误拒，默认维持窗口 5。多轮 12 场景 36 轮：规则修复后追问语义准确率 **66.67% → 87.50%**（触发率 100%）、正样本命中 0.9677、拒答一致率 100%、错改蒙对页 7→3；模型路线语义与命中均 **100%**、0 误拒。API 48 项 + 本机 Chrome 交互 25 项全绿、0 JS 异常、tsc 零错误。
- 关键发现：① 归一化中文向量余弦基线偏高，且拼接式陷阱题（Q37）可击穿 0.55 阈值，交叉编码器 logit 可分性显著更优，适合做零 token 拒答门禁；② RRF 压平 BM25 强分差，重排负责精排，排序分、余弦分与拒答分须分离统计；③ 词法重叠陷阱在多库下被放大，阈值绑定语料分布，不可跨库直接沿用；④ 按块计的 Precision 受同页霸榜与跨库相似块影响，需结合 MRR 与下游引用评估；⑤ 多轮 RAG 必须把「查询改写」与「对话生成」分开，历史只管语义连贯，引用编号严格绑定本轮 hits；⑥ 锚点必须作为独立字段按轮固化，不能从累积改写串再次提取；⑦ 单段交叉编码器只判「局部相关」，跨文档组合陷阱须由 L2 Grounding Prompt 兜底，「零误拒边界」比中点更适合作为 L1 选型线；⑧ 多轮评测要区分「字面触发率 / 改写语义准确率 / 检索命中」，词汇重叠会掩盖错误改写；⑨ 面向 Agent 的工具只给可验证证据与可恢复错误，不生成最终答案。
- 局限：仅支持文本型 PDF（扫描件需 OCR）；字符级重叠偶尔在英文词中间切开；中文 bigram 无语义分词；三文档共享同一 Embedding 模型与维度；规则改写处理不了「前者/后者」等关系指代（需切模型路线）；会话落盘单机 `data/sessions.json`，多实例部署需换共享存储并按用户鉴权隔离；工具接口暂无鉴权与配额；CPU 上 q8 重排约 190–200ms/对，窗口 5 全量 63 题约 59s。

### 相关文档

- 复盘：`notes/前端转AI应用-W3Day1复盘.md`、`notes/前端转AI应用-W3Day2复盘.md`、`notes/前端转AI应用-W3Day3复盘.md`、`notes/前端转AI应用-W4Day1复盘.md`、`notes/前端转AI应用-W4Day2复盘.md`、`notes/前端转AI应用-W4Day3复盘.md`、`notes/前端转AI应用-W4Day4复盘.md`
- 知识点：`notes/AI知识点-PDF解析分块与Embedding.md`、`notes/AI知识点-RAG核心概念大白话科普.md`、`notes/AI知识点-RAG召回评估与引用生成.md`、`notes/AI知识点-BM25与RRF混合检索.md`、`notes/AI知识点-交叉编码器重排.md`、`notes/AI知识点-多文档RAG隔离与拒答阈值标定.md`、`notes/AI知识点-多轮RAG对话与查询改写.md`、`notes/AI知识点-两级拒答防线与工具化检索.md`
- 配图：`notes/W3Day1-RAG离线入库三段管线.svg`、`notes/W3Day2-RAG在线问答与召回评测.svg`、`notes/W3Day3-BM25与RRF混合检索链路.svg`、`notes/W4Day1-交叉编码器重排链路.svg`、`notes/W4Day2-多文档隔离与跨文档评测链路.svg`、`notes/W4Day3-多轮会话与双路线查询改写链路.svg`、`notes/W4Day4-两级拒答防线与多轮工具化评测.svg`

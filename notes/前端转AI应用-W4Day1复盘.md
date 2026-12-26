# 前端转 AI 应用：W4 Day1 复盘 — 交叉编码器重排与评测集扩充

> 日期：2026-12-26（周六）。对应 `前端转AI应用-全职6周时间规划.md` W4「RAG 完成与评估」推进项。
> 主题：在 RRF 融合的 Top-N 候选上接入本地中文交叉编码器 `Xenova/bge-reranker-base` 精排，攻克 W3 Day3 遗留的 Q02 排序靶子，并将评测集由 13 条扩充至 21 条（18 正 + 3 负）。
> 过关标准：**Q02 首个相关页由 #3/#2 提升至 #1，MRR@3 达 1.0000**；Precision@3 的变化与原因已定位；四模式可比、拒答不回归。

---

## 一、今日定位：从「名次融合」走向「语义精排」

W3 Day3 的实测结论是：RRF 把 Q02 首个相关页从 dense 的 #3 提到 #2，但 Precision@3 停在 0.5152。根因在于 RRF 只按名次融合、压平了 BM25 的强置信度（P2 15.7047 vs P3 3.2360，融合后仅 0.0323 vs 0.0325）。

双塔向量与 BM25 都属于「先分别编码、再比较」的召回器，无法建模 query 与某一段正文之间的细粒度交互。交叉编码器把 `(query, passage)` 拼接后一起过 Transformer 全注意力，能直接判断「合并成大字符串后无法标注来源页码」这一具体断言与 question 是否匹配。今天验证的是：把精排放在 RRF 之后、只处理少量候选，能否以可控延迟换取排序质量的确定性提升。

边界控制：仍为单文档、单轮、Top-K 带引用问答；不改分块与向量模型，保留 dense / bm25 / hybrid 三条既有链路作为严格对照；新增 `rerank` 作为第二阶段，而非替换召回。

---

## 二、查证先行：模型选型与 transformers.js v4 接口

| 查证项 | 结论 | 项目决策 |
|---|---|---|
| 候选模型 | `Xenova/bge-reranker-base`（XLM-RoBERTa，中英双语，q8 约 266MB）在 hf-mirror 可用且非 gated；`Xenova/ms-marco-MiniLM-L-6-v2` q8 仅 22MB 但训练语料以英文为主 | 中文语料选 `bge-reranker-base`，`RERANK_MODEL` 可覆盖 |
| 精排位置 | 召回 Top-N → 交叉编码器打分 → Top-K，是 RAG 两阶段检索的标准形态；RRF 负责候选融合，重排负责精排 | `rerankWindow` 默认 `max(topK, 10)` |
| 分数形式 | BGE reranker 官方使用原始 logit（单标签回归，不 sigmoid/softmax） | 取 `outputs.logits` 原始值，保序且便于观测分差 |
| 拒答尺度 | 重排 logit 无上界、与余弦/BM25 不同量纲 | 排序用 logit，拒答分仍回退 Top-1 余弦 0.55，延续 Day3「排序分与拒答分分离」 |

**关键接口查证**：本机 `@huggingface/transformers@4.3.2` 的 `TextClassificationPipeline._call` 只接受单段文本，且对单标签模型调用 `softmax`，输出恒为 1；传 `[[query, passage], ...]` 会在 tokenizer 的 `normalize` 处抛 `text.replace is not a function`。因此不能走 pipeline，改用 `AutoTokenizer.from_pretrained` + `AutoModelForSequenceClassification.from_pretrained`，以 `tokenizer(queries, { text_pair: passages, padding: true, truncation: true })` 构造成对输入。

---

## 三、链路总览

![W4 Day1 交叉编码器重排链路](./W4Day1-交叉编码器重排链路.svg)

`prepareRetrieval` 仍一次完成批量向量化与 BM25 索引构建；`runRetrieval` 产出 RRF 候选并附 `rrfRank`；`rerankCandidates` 对每条候选计算 query-passage logit，覆写 `score` 但保留 `denseScore / rrfScore / rrfRank` 供诊断与拒答回退。四模式评测共享同一份中间产物，仅精排模式额外调用交叉编码器。

---

## 四、改动清单

| 文件 | 作用 |
|---|---|
| `lib/reranker.ts`（新增） | 本地 `Xenova/bge-reranker-base` q8 单例加载、成对分词、批大小 8 的 logit 打分 |
| `lib/types.ts` | `SearchHit` 增加 `rrfRank / rerankScore / rerankRank` 诊断字段 |
| `lib/retrieval.ts` | `RetrievalMode` 增加 `rerank`；`rrfFuse` 标注 `rrfRank`；新增 `rerankCandidates`；`retrieveQueries/retrieveOne` 透传 `rerank` 元信息 |
| `lib/eval.ts` | `scoreScale` 增加 `'rerank'`；`rejectionScore` 对非 BM25 模式统一回退余弦；逐题诊断携带 `rerankScore / rrfRank` |
| `app/api/{search,ask,eval}/route.ts` | 支持 `mode='rerank'` 与 `rerankWindow`（1–20）校验；返回重排模型、候选数与耗时；`/api/eval` 支持四模式对照 |
| `app/page.tsx` / `app/globals.css` | 模式选择默认「混合 RRF + 重排」、重排候选参数、logit 诊断展示、四模式对照表与耗时列 |
| `data/eval-set.json` | 13 条 → 21 条（新增 Q14–Q20 专名/数字/精确措辞/语义综合题 + Q21 文档外负样本） |
| `scripts/verify-day4.mjs`（新增） | 端到端断言，覆盖四模式对照、逐题诊断、logit 可分性、真实问答与参数校验 |

---

## 五、实现取舍

1. **为什么串行处理 query**：`rerankCandidates` 对多条 query 逐个调用 `reranker.score`，每条内部按 8 个候选分批；避免多个 ONNX 推理会话并发争抢 CPU/内存，代价是评测全量 147 对耗时约 26.7s，但结果与耗时可复现。
2. **单例与失败重置**：模型加载 Promise 缓存复用，失败时置空允许重试，与 `lib/embedding.ts` 保持同一模式；首次加载约 1.5s（已缓存），冷启动含 266MB 下载约 2 分钟。
3. **保留召回诊断**：重排后 `score` 被覆写为 logit，但 `denseScore / denseRank / bm25Score / bm25Rank / rrfScore / rrfRank` 原样保留，前端可同时看到「重排前第几、重排后第几」，这是调优 `rerankWindow` 的依据。
4. **不落盘重排分数**：与 BM25 索引同理，重排分数依赖 query，无法预计算；只对当次请求的少量候选即时计算。

---

## 六、四模式实测对照（Top-3，21 条评测集）

| 模式 | Hit@3 | Recall@3 | Precision@3 | MRR@3 | 阈值拒答 | Q02 首个相关排名 |
|---|---|---|---|---|---|---|
| 稠密向量 | 1.0000 | 1.0000 | 0.5000 | 0.9352 | 3 / 3 | #3 |
| BM25 关键词 | 1.0000 | 1.0000 | **0.5556** | 1.0000 | 2 / 3 | #1 |
| 混合 RRF | 1.0000 | 1.0000 | 0.5370 | 0.9722 | 3 / 3 | #2 |
| **混合 RRF + 重排** | 1.0000 | 1.0000 | 0.5185 | **1.0000** | **3 / 3** | **#1** |

Q02 三阶段诊断（期望第 2 页）：

| 阶段 | Top-3 排序 | 说明 |
|---|---|---|
| dense | P3(0.6235) · P4(0.5643) · P2(0.5460) | 「切块」把重心拉向第 3 页 |
| hybrid RRF | P3(0.0325) · P2(0.0323) · P1(0.0313) | P2 从 RRF#2 起步，分差仅 0.0002 |
| **rerank** | **P2(logit 2.3656)** · P3(-0.0966) · P4(-2.7848) | logit 差 2.46，P2 从第 2 跃至第 1 |

扩充题抽检：Q14（extractText / mergePages）Top-1 P2 logit 2.9112；Q15（320/48 实验记录）Top-1 P3 logit 7.5389；Q17（25MB 量化模型）Top-1 P4 logit 6.5290；Q20（两链路共享什么）Top-1 P1 logit 3.9489。18 条正样本的首个相关结果全部排第 1。

---

## 七、关键实测发现与踩坑

**发现 1：MRR 满分但 Precision@3 下降，是「同页多块霸榜」的度量权衡。** 重排把相关页稳定推到 Top-1（MRR@3 = 1.0000），但 Top-3 常出现同一页的两个相关块（如 Q14 的 Top-2 均为 P2、Q15 的 Top-2 均为 P3），按块计的 Precision@3 反降到 0.5185。对带引用问答而言，Top-1 正确且上下文同页聚合比「Top-3 凑满不同页」更有利；这也说明单一指标不能代表检索质量，需结合 MRR、Precision 与下游答案引用一起评估。

**发现 2：重排 logit 自带强拒答可分性，远优于余弦。** 18 条正样本 Top-1 logit 最小 1.3822，3 条负样本 Top-1 logit 最大 -4.8653，间隔 6.25；取 logit < 0 可 3/3 拒答、0/18 误拒。对比余弦：正样本最小 0.4878，负样本最大 0.5054，**负样本分数反而高于正样本**，0.55 阈值只是依赖整体基线偏低而侥幸生效。当前仍保守沿用余弦 0.55 保持跨模式可比，logit 阈值 0 留作 W4 后续在多文档上标定后再启用。

**发现 3：BM25 阈值 2.0 在扩充负样本上失效。** 新增 Q21「如何给 Nginx 配置 gzip 压缩与 HTTP/2？」仅因「配置」一词命中 P2「无需配置 worker 文件」，BM25 分达 2.4031 > 2.0，导致 bm25 模式拒答 2/3。再次印证词法重叠陷阱与「阈值绑定语料」的脆弱性。

**踩坑 1（接口契约）**：`pipeline('text-classification', ...)` 不支持 `[query, passage]` 成对输入，且单标签模型走 softmax 输出恒为 1。改用底层 `AutoTokenizer` + `AutoModelForSequenceClassification` 取 raw logits。

**踩坑 2（编码陷阱，耗时最长）**：在 Git Bash 下用 `curl -d '{"query":"中文..."}'` 调接口，中文请求体被转成 GBK 乱码，导致重排 logit 全为 -9 ~ -10、排序错乱，一度误判为 Next 环境推理差异。核验响应 `query` 字段为 `"Ϊʲô..."` 后定位为 shell 编码问题；改用 Node `fetch` 发送 UTF-8 JSON 后结果恢复（P2 logit 2.3656）。**纪律：含中文的验收请求统一使用 Node 脚本，不经 shell curl 拼 JSON。**

**踩坑 3（类型）**：transformers.js v4 的 `tokenizer()` 同步返回 `BatchEncoding`，不是 Promise；`RerankBackend` 接口按同步返回声明后 `tsc --noEmit` 通过。

**踩坑 4（浏览器验证环境）**：Next.js 16 dev 默认拦截来自 `127.0.0.1` 的 HMR/开发资源跨域请求，用 `http://127.0.0.1:3200` 打开页面时只有 SSR 的标题、按钮与交互逻辑全部缺失；改用 `http://localhost:3200`（与 dev server 的 Local 一致）后恢复正常。另：本回合环境累计删除次数达阈值，Next 清理 `.next` 触发批量删除保护，通过 `NEXT_DIST_DIR=.next-verify` 独立构建目录完成生产构建验证。

---

## 八、验证数据与已知局限

- `tsc --noEmit` 与 `next build` 零错误零警告；`scripts/verify-day4.mjs` 在 dev 态跑通 **38 项断言全绿**（含真实 DeepSeek 问答与模型拒答抽检 3/3）。
- 本机 Google Chrome 驱动真实交互：四模式对照表、逐题 `P2(logit 2.37 · RRF#2 · D0.55)` 诊断与 logit 可分性提示全部正确渲染，**0 条 JS 异常**。
- 交叉编码器首次加载约 1.5s（模型已缓存）；单条问答重排 10 个候选约 1.8–2.9s，全量评测 147 对耗时 26.7–31.9s；相较 Day3 的 110–120ms 召回，重排把召回段推到约 2.7–3.1s，是明确的性能代价。
- 已知局限：① 仍是单文档、单轮问答；② 重排 logit 阈值 0 仅在 21 条单语料上验证，未跨文档标定；③ CPU 上 q8 重排延迟较高，尚未做候选缓存或异步并发；④ 评测集虽扩充至 21 条，仍绑定同一份 4 页样本手册。

---

## 九、明日待办与提交记录

- **明日待办**：规划多文档索引与 docId 隔离，扩充第二份不同领域 PDF 与跨文档评测集；基于双文档重新标定 logit 拒答阈值；评估重排候选数（5 / 10 / 20）与延迟的权衡，并接入多轮对话上下文。
- **提交记录**：W4 Day1 代码、验收脚本与笔记提交至 `origin/main`；`AGENTS.md` 与 `.miora` 画布产物保持未跟踪。

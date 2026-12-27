# 前端转 AI 应用：W4 Day2 复盘 — 多文档索引、docId 隔离与跨文档拒答标定

> 日期：2026-12-27（周日）。对应 `前端转AI应用-全职6周时间规划.md` W4「RAG 完成与评估」推进项。
> 主题：把单文档索引升级为多文档索引库，以稳定 `docId` 做块级隔离与范围过滤；新增第二份不同领域 PDF（前端发布与故障处置手册）与 38 条跨文档评测集；在双语料上标定重排 logit 拒答阈值，并量化 `rerankWindow`（5/10/20）的质量—延迟权衡。
> 过关标准：**跨文档 32 条正样本 Top-1 全命中、logit 拒答 6/6 且 0 误拒、四模式 Hit@3/Recall@3 不回归、docId 范围严格互斥**。

---

## 一、今日定位：从「单册精排」走向「多库可隔离」

W4 Day1 在一份 4 页 RAG 手册上把 Q02 的首个相关页从 RRF #2 推到 #1，MRR@3 达 1.0000，但日志明确留了两个未解风险：① 重排 logit 阈值 0 只在单语料 21 条上验证，跨文档可能失效；② 索引只有单文档，页码与块号都从 1 开始，无法支撑真实知识库。

今天的核心不是再调一个算法，而是补齐多文档 RAG 的**结构性前提**：

1. **身份唯一**：两份不同领域手册的第 1 页、第 3 页都叫 `P1`、`P3`，若块 ID 仍是 `p1-c0`，RRF 按 `chunkId` 融合会把两个文档的块当成同一条记录合并，BM25 / 向量双通道分数会串块。因此块 ID 必须带 `docId` 前缀。
2. **归属稳定**：评测集要声明「答案属于哪份文档的哪一页」。若 `docId` 是上传时间戳随机数，静态评测集无法引用；改为由文件名派生稳定 slug，同名重复上传执行 upsert 替换。
3. **范围可隔离**：检索、问答、评测都要能限定 `docIds`，既是产品功能（选库提问），也是验证隔离正确性的手段（同一问题在两份文档下命中结果互斥）。
4. **拒答要换尺子**：W4 Day1 发现归一化中文余弦存在负样本高于正样本的倒挂，当时靠 0.55 的低基线侥幸生效；跨文档后高频词重叠会进一步抬高余弦，必须验证 logit 是否仍能分开。

边界控制：仍为文本型 PDF、单轮、Top-K 带引用问答；不改分块器主逻辑、不换 Embedding 与重排模型，保留 dense / bm25 / hybrid / rerank 四模式严格对照。

---

## 二、方案设计：四个关键决策

| 决策点 | 取舍 | 理由 |
|---|---|---|
| 索引文件结构 | 单文档 `IndexState` 作为 `DocumentState`，`data/index.json` 升级为 `LibraryState v2`（`documents[]`），加载时自动迁移旧格式 | 旧索引无需重新入库；单文档语义仍以类型别名保留，减少下游改动 |
| `docId` 生成 | 由文件名规范化派生稳定 slug（如 `sample-rag-handbook`），允许表单 `docId` 覆盖；同名 upsert | 评测集可静态引用；重复上传不会堆积重复块污染召回 |
| 块 ID | `${docId}:p${page}-c${i}`，命中 `SearchHit` 增加 `docId / docName` | 全局唯一，RRF 融合与前端引用可定位到具体文档 |
| 检索范围 | `docIds?: string[]`（空=全库），在 `prepareRetrieval` 最前端过滤后再合并 items | 向量化与 BM25 IDF 都基于范围内语料，避免出现「过滤了结果却没过滤统计」的偏差 |

**第二份语料刻意制造跨库干扰**：《前端发布与线上故障处置手册》（4 页 / 1166 字 / 5 块），主题为灰度比例 5%/25%/100%、健康检查连续 3 次失败自动回滚、CDN TTL 300 秒、OPTIONS 缓存 600 秒、P1 故障 5 分钟响应 / 30 分钟止损、SSE 心跳 25 秒 / lastEventId。它与第一份 RAG 手册共享「配置」「文档」「流式」「25」等高频词与数字，用于检验词汇重叠陷阱与跨文档归属判定。

---

## 三、链路总览

![W4 Day2 多文档隔离与跨文档评测链路](./W4Day2-多文档隔离与跨文档评测链路.svg)

`ingest` 按 `docId` upsert 写入 `LibraryState`；`prepareRetrieval` 先按 `docIds` 选文档、合并 items，再一次性向量化与构建 BM25 索引；`runRetrieval` 输出带 `docId` 的 RRF 候选；`rerankCandidates` 精排后可走两条分支——带文档名的引用生成，或命中 logit 门槛时直接拒答。

---

## 四、改动清单

| 文件 | 作用 |
|---|---|
| `lib/types.ts` | `Chunk` 增 `docId / docName`，`id` 全局唯一；新增 `DocumentState / LibraryState`，`IndexState` 保留为别名；`SearchHit` 增 `docId / docName` |
| `lib/vector-store.ts` | 新增 `docIdFromFilename`、`loadLibrary`（含旧格式自动迁移）、`saveDocument`（upsert）、`deleteDocument`、`selectDocuments`；保留 `loadIndex` 兼容入口 |
| `lib/chunker.ts` | `chunkPages` 增 `docId / docName` 参数，生成带文档前缀的全局块 ID |
| `lib/bm25.ts` | `BM25Doc` 与 `SearchHit` 透传 `docId / docName`；IDF 在选定范围内统计 |
| `lib/retrieval.ts` | `RetrievalOptions` 增 `docIds`；`RetrievalContext` 增 `library / documents / items / docIds / queryVectors`；新增 `parseDocIds`；`rrfFuse` tie-break 改为 `docId:index`；查询向量改按文本 `Map` 缓存 |
| `lib/rag.ts` | `buildContext` 上下文头改为 `[n] 《docName》第 X 页`，让模型跨文档也能区分引用来源 |
| `lib/eval.ts` | `EvalCase` 增 `docId`（期望归属）；相关性按「docId + 页码」双键判定；`EvalRow / EvalSummary` 增 `top1Logit / logitRejected` |
| `app/api/{ingest,index,search,ask,eval}/route.ts` | 入库 upsert 与 `replaced` 标记；`/api/index` 增 `DELETE ?docId=`；全链路透传 `docIds`；`/api/ask` 增 `rerankThreshold` 直接拦截；`/api/eval` 增 `logitThreshold / windowProbe` 与 `logitSeparation` |
| `app/page.tsx` / `app/globals.css` | 新增文档库面板（范围勾选、追加上传、单文档移除）、logit 拒答门槛、5/10/20 窗口探针表、逐题文档归属展示 |
| `data/deploy-source.html`、`data/sample-deploy-runbook.pdf` | 第二份不同领域语料（本机 Chrome headless 生成，4 页） |
| `data/eval-set.json` | 21 条 → 38 条（32 正 + 6 负），新增第二册 10 题、跨文档归属 4 题、强干扰负样本 3 题，旧题显式标注 `docId` |
| `scripts/verify-day5.mjs`、`scripts/verify-browser.mjs` | 45 项 API 端到端断言 + 15 项本机 Chrome 真实交互断言 |

---

## 五、实现取舍

1. **稳定 `docId` 优于随机 ID**：随机 ID虽能保证唯一，但静态评测集与前端范围选择都无法稳定引用；文件名 slug + 表单覆盖兼顾了可引用性与可定制性，代价是同名不同内容的文件会互相替换（符合「同一份文档更新版本」的直觉）。
2. **查询向量按文本建 `Map` 而非按数组下标对齐**：`prepareRetrieval` 一次向量化 38 条评测题，后续窗口探针只抽 8 条代表题。若沿用 `ctx.vectors[i]` 下标取向量，子集长度不同会越界或错位；改为 `Map<query, vector>` 后任意子集/乱序调用都安全，且复用同一批向量不重复推理。
3. **BM25 索引不落盘、范围即时构建**：12 块构建不足 1ms；多文档下 IDF 依赖当前检索范围，落盘反而要处理范围变化的一致性，继续沿用 W3 Day3 的纯函数派生策略。
4. **logit 拒答作为可选开关，不默认替换余弦**：跨模式对照仍需同一把余弦尺子保证可比；在 `/api/ask` 和 `/api/eval` 中通过 `rerankThreshold` 显式启用 logit 门禁，命中时零 token 直接返回，便于 A/B 观察。
5. **窗口上限被候选池自然截断**：当前两库共 12 块，RRF 融合后候选最多 12 条，因此 `rerankWindow=20` 实际只精排 12 条/题。窗口策略需随文档数量增长重新标定。

---

## 六、实测对照（Top-3，38 条 = 32 正 + 6 负）

| 模式 | Hit@3 | Recall@3 | Precision@3 | MRR@3 | Top-1 命中率 | 余弦阈值拒答 | logit 阈值 0 拒答 |
|---|---|---|---|---|---|---|---|
| 稠密向量 | 1.0000 | 1.0000 | 0.4583 | 0.9115 | 0.8438 | 5 / 6 | — |
| BM25 关键词 | 1.0000 | 1.0000 | 0.4896 | 1.0000 | 1.0000 | 3 / 6 | — |
| 混合 RRF | 1.0000 | 1.0000 | 0.4792 | 0.9688 | 0.9375 | 5 / 6 | — |
| **混合 RRF + 重排** | 1.0000 | 1.0000 | 0.4687 | **1.0000** | **1.0000** | 5 / 6 | **6 / 6** |

**logit 可分性（跨 2 份文档、38 条）**：正样本 Top-1 最小 **1.7633**，负样本 Top-1 最大 **-0.1778**，间隔 1.94；阈值 0 实现 6/6 拒答、0/32 误拒；两类边界中点给出建议阈值 **0.7928**（更保守，留出噪声余量）。模型拒答抽检 6/6。

**候选窗口 5 / 10 / 20 探针与全量验证**：

| 窗口 | 代表题精排对数 | 代表题耗时 | 全量精排对数 | 全量耗时 | Top-1 命中率 | 负样本拒答 |
|---|---|---|---|---|---|---|
| 5 | 40 | 7407 ms | **190** | **30693 ms** | 1.0000 | 3 / 3（全量 6 / 6） |
| 10 | 80 | 13707 ms | 380 | 58784 ms | 1.0000 | 3 / 3（全量 6 / 6） |
| 20 | 96 | 16379 ms | — | — | 1.0000 | 3 / 3 |

窗口从 10 降到 5，全量精排耗时减少 **47.8%**（58.8s → 30.7s），MRR@3 仍为 1.0000、logit 拒答仍 6/6，是当前 12 块规模下的性价比拐点。

---

## 七、关键实测发现与踩坑

**发现 1：跨文档后余弦拒答被「拼接式陷阱题」击穿，logit 仍稳。** 负样本 Q37「怎样用 WebLLM 在浏览器里跑本地大模型并量化到 25MB？」把第一份手册 P4 的「本地 / 量化 / 25MB」与文档外实体 WebLLM 拼接，Top-1 余弦达 **0.6161 > 0.55**，余弦门禁误放行；而交叉编码器对 `(query, passage)` 做全注意力，判定 P4 并不支持 WebLLM，logit **-0.1778 < 0**，成功拦截。这是「排序分与拒答分分离」从权宜之计升级为可落地门禁的直接证据。

**发现 2：词法重叠陷阱在多库下被放大。** BM25 阈值 2.0 的拒答从单库 2/3 退化到双库 3/6，典型如 Q36「Kubernetes livenessProbe / readinessProbe 探测周期」因「探测」「配置」「周期」命中发布手册 P2 健康检查；余弦 0.55 也从 3/3 退化到 5/6。说明**单库校准的阈值不可直接迁移到多库**，评测集必须覆盖强干扰负样本。

**发现 3：docId 双键判定纠正了「同名页码」的评测假阳性。** 若仍按页码判定，第二份手册的 P3 会被误算成第一份手册 P3 的相关结果；改为 `${docId}#${page}` 后，跨文档归属题 Q32–Q35 才真正检验模型是否选对了文档。四模式 Precision@3 从单库约 0.52 降到 0.47，主要源于跨库后 Top-3 中混入另一文档的高相似块与同页多块，而非相关页漏召回（Hit/Recall 仍 1.0000）。

**踩坑 1（验收脚本捕获的真实缺陷）**：窗口探针复用 `prepareRetrieval` 上下文时只传 8 条代表题，但上下文里的 `ctx.vectors` 是 38 条全量查询向量，按数组下标取向量导致 `bm25Lists[8..37]` 为 `undefined`，`rrfFuse` 抛 `Cannot read properties of undefined (reading 'forEach')`。修复为 `Map<query, vector>` 按文本索引，彻底消除子集/乱序调用的下标耦合。

**踩坑 2（探针选题笔误）**：初版 `windowProbe` 把正样本 Q33 列入负样本集合，导致三档窗口拒答都显示 2/3 而验收失败；更正为 Q36/Q37/Q38 后 3/3 全绿。教训：断言失败先核对测试数据本身，不急于改实现。

**踩坑 3（构建副作用）**：用 `NEXT_DIST_DIR=.next-verify` 执行生产构建时，Next 16 自动把 `.next-verify/types/**/*.ts` 写进 `tsconfig.json` 并重新格式化；构建后已手动恢复 `tsconfig.json`，保持工作树干净。

---

## 八、验证数据与已知局限

- `tsc --noEmit` 与 `NEXT_DIST_DIR=.next-verify npm run build` 零错误零警告；`scripts/verify-day5.mjs` **45 项断言全绿**（含真实 DeepSeek 问答、logit 零 token 拦截、跨库混合引用、同名 upsert 与参数校验）。
- 本机 Google Chrome 驱动真实交互：`scripts/verify-browser.mjs` **15 项断言全绿**，覆盖文档库渲染、范围勾选联动、跨文档检索、logit 拦截、四模式对照 + 窗口探针 + 38 行逐题表，**0 条 JS 异常**。
- 实测单条问答：召回 3163ms（精排 3031ms）/ 生成 707ms / 728 tokens；跨库混合提问同时正确引用两份文档。
- 已知局限：① 仍是单轮问答，多轮上下文未接入；② logit 阈值 0 与建议值 0.7928 仅在 2 份 12 块语料、38 条题上标定，文档量增长后需重标；③ CPU 上 q8 重排延迟仍高，窗口 5 单条问答精排约 3s；④ 两文档共享同一 Embedding 模型与维度，切换云端向量模型需全库重入库；⑤ 扫描件 PDF 仍需 OCR，未支持。

---

## 九、明日待办与提交记录

- **明日待办**：接入多轮对话上下文（会话历史 + 指代消解 + 问题改写）；基于 5/10/20 探针结果把 `rerankWindow` 默认值改为 5 并复测；扩充第三份不同领域 PDF 检验阈值随库规模的变化；补充增量删除/替换后的 BM25 与向量一致性回归用例。
- **提交记录**：W4 Day2 代码、语料、评测集、验收脚本与笔记提交至 `origin/main`；`AGENTS.md` 与 `.miora` 画布产物保持未跟踪。

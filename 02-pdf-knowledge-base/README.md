# 项目② PDF 知识库问答

- **排期**：W3 启动 · W4 完成
- **核心能力**：RAG 全链路、分块策略、向量检索、召回评估
- **验收标准**：上传 PDF 后可问答，能说明召回指标并有评测集
- **技术栈**：Next.js 16 + TypeScript + unpdf + @huggingface/transformers（本地 bge-small-zh-v1.5）

## 当前状态（W3 Day1）

已完成离线入库三段管线：**PDF 逐页解析 → 递归分块 → Embedding → 索引落盘**，并提供语义相似度 Top-K 自检。尚未接入大模型问答、多文档索引、混合检索与召回评估（W4）。

### 三段设计

| 阶段 | 模块 | 关键取舍 |
|---|---|---|
| 解析 | `lib/pdf.ts` | unpdf `extractText(mergePages:false)` 逐页抽取，保留准确页码；空文本明确报扫描件错误 |
| 分块 | `lib/chunker.ts` | 递归分隔符（段落→句子→字符）+ 尾部重叠 + 同页短尾合并；块不跨页以保证引用可定位；默认 size=320 / overlap=48 |
| Embedding | `lib/embedding.ts` | 本地 `Xenova/bge-small-zh-v1.5` q8（512 维，CLS + L2 归一化），零密钥、数据不出本机；`Embedder` 接口支持 `openai-compatible` 云端切换 |

### 接口

| 端点 | 方法 | 说明 |
|---|---|---|
| `/api/ingest` | POST | multipart 上传 PDF（≤15MB，校验 `%PDF-` 文件头），参数 `size`/`overlap`，返回逐段耗时与分块预览 |
| `/api/search` | POST | `{ query, topK }` → 查询向量化 + 余弦相似度 Top-K（含页码、分数），校验索引维度一致性 |
| `/api/index` | GET | 返回当前索引摘要（不含完整向量，仅前 8 维预览） |

前端 `/` 提供上传入库、参数调节、管线统计、分块预览与语义检索自检。

### 本地运行

```bash
npm install
npm run dev        # http://localhost:3200
npm run build      # tsc --noEmit && next build
```

首次入库会下载约 25MB 量化模型（默认走 `https://hf-mirror.com/`，可用 `HF_ENDPOINT` 覆盖），缓存于 `data/models/`。

切换到云端 Embedding（如通义兼容接口）：

```bash
EMBEDDING_PROVIDER=openai-compatible
EMBEDDING_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
EMBEDDING_API_KEY=你的密钥
EMBEDDING_MODEL=text-embedding-v3
EMBEDDING_DIMENSION=1024
```

切换后需重新入库，避免不同向量空间混用。

### 目录

```
app/
  api/ingest/route.ts     入库编排与计时
  api/search/route.ts     语义检索自检
  api/index/route.ts      索引摘要
  page.tsx / globals.css  上传、统计、分块预览与检索界面
lib/
  types.ts                领域类型
  pdf.ts                  PDF 解析与文本清洗
  chunker.ts              递归分块与重叠
  embedding.ts            本地 / 云端 Embedding 抽象
  vector-store.ts         余弦相似度、Top-K 与原子落盘
data/
  sample-source.html      中文测试语料源
  sample-rag-handbook.pdf 4 页中文样本（Chrome headless 生成）
  index.json              运行时索引（gitignore）
  models/                 本地模型缓存（gitignore）
```

### 验收与已知局限

- W3 Day1 实测：4 页 / 1524 字 → 7 块（320/48，均长 229 字）→ 512 维向量，解析 205ms / 分块 1ms / 向量化 705ms；4 组语义查询 Top-1 页码全部命中；端到端 29 项断言全绿。
- 局限：仅支持文本型 PDF（扫描件需 OCR）；字符级重叠偶尔在英文词中间切开；单文档索引；尚无大模型问答与召回评估。

### 相关文档

- 复盘：`notes/前端转AI应用-W3Day1复盘.md`
- 知识点：`notes/AI知识点-PDF解析分块与Embedding.md`
- 配图：`notes/W3Day1-RAG离线入库三段管线.svg`

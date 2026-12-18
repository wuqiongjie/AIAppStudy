# 前端转 AI 应用：Day 1 复盘 — 裸调流式接口

> 日期：2026-12-18（周五）。对应 `前端转AI应用-W1每日详细计划.md` Day 1。
> 过关状态：**通过**。终端收到逐块 SSE 帧，能观察到 `data: {...}` 结构与 `delta.content` 增量文本。

---

## 一、实际观察到的帧样本

```text
data: {"id":"85dc36e0-...","object":"chat.completion.chunk",
       "created":1797593661,"model":"deepseek-flash",
       "system_fingerprint":"73542ed2c8053d571c85d712aa4ac397",
       "choices":[{"index":0,"delta":{"content":" **"},
       "logprobs":null,"finish_reason":null}]}
```

连续收到的 `delta.content` 片段依次为：`" **"` → `"空"` → `"行"` → `"触发"` → `"**"` → `"："` → `"忘了"`。

---

## 二、逐点解析

| 字段 | 观察值 | 结论 |
|---|---|---|
| `object` | `chat.completion.chunk` | 流式增量块，区别于一次性响应的 `chat.completion` |
| `id` | 全程一致 | 同一次请求的唯一标识，可用于日志串联 |
| `model` | `deepseek-flash`（脚本请求的是 `deepseek-chat`） | 服务端做了别名映射或路由；以实际返回为准，不要假定请求值等于返回值 |
| `system_fingerprint` | 固定字符串 | 服务端模型版本/配置指纹，排查模型行为变化时有用 |
| `choices[0].delta.content` | `" **"`、`"空"`、`"行"`… | 真正的增量文本；注意含空格与 Markdown 标记，Day 5 需 Markdown 渲染 |
| `logprobs` | `null` | 未开启概率输出，普通对话场景无需关心 |
| `finish_reason` | 中间帧均为 `null` | 结束帧才会变为 `stop` / `length` 等值 |

**关键结论 1：所谓“逐字输出”实际是按 token 块输出。** 片段长度不均（1 个字符、2 个字符、Markdown 标记各占一块），块间延迟由服务端决定。因此前端打字机效果不能依赖服务端节奏，Day 2 需要自己做平滑处理。

**关键结论 2：SSE 帧以空行 `\n\n` 分隔。** 每条 `data:` 行是一个独立 JSON 事件，流末尾另有 `data: [DONE]` 作为结束标志。Day 2 的手写解析器要同时识别这两种结束信号。

---

## 三、三个核心知识点

1. **OpenAI 兼容接口**：更换 `baseURL` 到 `https://api.deepseek.com`，请求路径 `/chat/completions`、消息结构、`stream: true` 均保持不变。掌握一次即可平移到通义、智谱等兼容接口。
2. **密钥只留环境变量**：`.env` 被 `.gitignore` 排除，前端源码中不出现 Key。这是 Day 4 服务端代理层的直接动机。
3. **ReadableStream 逐块读取**：`res.body.getReader()` 返回的是字节块，不是按帧对齐的逻辑单元；`TextDecoder` 需开启 `{ stream: true }` 才能正确处理跨块的 UTF-8 中文字符。

---

## 四、踩坑与提醒

- 不要把请求时填写的 `model` 当作实际模型；排障时以响应中的 `model` 字段为准。
- 一个 `reader.read()` 返回的 chunk 可能包含半帧、一帧或多帧，不能直接按行解析。
- 中文是多字节 UTF-8，字符可能被切断在两个 chunk 之间，必须用流式解码器。

---

## 五、Day 2 待办

- [ ] 手写 SSE 解析器：缓冲 → 按 `\n\n` 切帧 → 去 `data: ` 前缀 → `JSON.parse` → 取 `delta.content`
- [ ] 处理 `[DONE]` 与 `finish_reason` 双重结束条件
- [ ] 实现打字机界面，解决服务末端块不均导致的视觉抖动

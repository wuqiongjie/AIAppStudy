# AI 知识点：结构化生成重试与推理折叠

> 沉淀日期：2026-12-22（W2 Day4 晚间续）。姊妹篇：`AI知识点-流式结构化输出.md`、`AI知识点-Prompt模板工程化.md`、`AI知识点-SSE与WebSocket取舍.md`。
> 适用场景：AI 结构化输出偶发解析/校验失败要自动兜底；reasoner 模型的思考过程要与回答分离展示。

---

## 一、SDK 的 maxRetries 覆盖不到「结构输出失败」

这是本次最重要的查证结论。本机 `ai@7.1.15` 的 `generateText` / `streamText` 都有 `maxRetries`（默认 2），但它只重试 **provider 层可恢复错误**：

- 判据是 `APICallError.isRetryable`，典型是 HTTP 429（限流）、5xx（服务不可用）、网络抖动。
- 模型「吐出的文本解析失败或过不了 Zod」时抛的是 `NoObjectGeneratedError`（内部 cause 为 `TypeValidationError` / `JSONParseError` / `NoContentGeneratedError`），发生在 SDK 拿到响应之后的本地解析阶段 —— **不在 `maxRetries` 的覆盖范围**。

而 DeepSeek 走 JSON mode 时 schema 根本不发给模型，结构稳定性全靠 prompt，解析失败恰恰是最常见的失败形态。所以必须自己补一层应用层重试。

规律延续 W2 前几次：**官方文档讲方向，本机类型定义决定行为边界。** 不能想当然地认为「设了 maxRetries 就万事大吉」。

---

## 二、重试要分三类，职责与 SDK 严格分离

把所有错误一视同仁地重试是错的——参数错误重试一万次还是错，网络错误重试还可能拖慢响应。正确做法是分类：

| 类别 | 判定手段 | 策略 |
|---|---|---|
| 结构输出错误 | `NoObjectGeneratedError` / `NoContentGeneratedError` / `TypeValidationError` / `JSONParseError` 的 `isInstance()` | 应用层指数退避重试 |
| provider 可恢复错误 | `APICallError.isRetryable` | 交给 SDK 内置 `maxRetries`，本层不碰，避免重试次数相乘放大 |
| 不可恢复错误 | `APICallError` 状态 400/401/403/404/422、`AbortError` | 立即上抛 |

三条实现要点：

1. **指数退避 + 抖动**：`delay = baseDelay * 2^(n-1) + random(50)`。抖动避免并发请求同一时刻一起重试造成惊群。
2. **重试提示按需追加**：第 2 次起在 prompt 后加一句「上次未通过结构校验，请严格只输出示例 JSON」，首次保持原样——不给正常请求增加无谓约束，也保住已验证行为。
3. **可观测**：返回 `attempts`，让前端显示「重试 N 次后成功」。重试如果没有任何可见反馈，出了问题很难定位。

一个容易忽略的细节：`onAttempt` 这类回调应在**每次尝试结束**都触发（含成功与失败），并携带 `willRetry`，这样调用方能完整观测轨迹；只在失败时触发会让「第 2 次成功」这种路径缺失一次事件。本次受控单测正是靠这条断言发现并修正了实现。

---

## 三、流式重试的特殊性：片段已推出，必须先重置预览

非流式重试是「重新调用一次，用新结果覆盖」。流式不行——结构校验失败发生在流末 `await result.output`，此时 partial 片段已经一帧帧推给前端、画在屏幕上了。

如果直接重新推一轮，新旧片段会叠加成一份错乱的表单。解决办法是在协议里加一类 `retry` 事件：

```
retry   → { type:'retry', attempt, message }   // 前端清空预览
partial → { type:'partial', form }             // 新一轮片段
done    → { type:'done', form, formId, attempts }
error   → { type:'error', message }
```

前端收到 `retry` 后清空 `StreamPreview`，再接收新一轮片段。片段只预览不入库的纪律不变——**无论重试几次，真正入库的永远是流末那次通过完整校验的对象**。

---

## 四、reasoner 推理折叠：数据链路与缺口定位

DeepSeek reasoner（`deepseek-reasoner`）会先输出思考过程 `reasoning_content`，再输出正式回答。完整链路：

```
delta.reasoning_content
  → provider 映射为 reasoning-delta 事件
  → SDK UI runtime 聚合成 { type:'reasoning', text, state } part
  → UIMessage.parts 里与 { type:'text' } part 并存
  → 前端分别取出、分开渲染
```

关键点：**服务端 `toUIMessageStream` 已经完整处理了聚合**（本机 ui-runtime 源码里 `reasoning-start/delta/end` 的合并逻辑清晰可见），缺口往往在前端——如果渲染时只 filter `type==='text'`，推理增量就被静默丢弃。

正确做法是抽出纯函数把两类 part 分开：

- `textOf()` → 只取 text part，作为回答正文（保持原有 Markdown 渲染逻辑）；
- `reasoningOf()` → 合并所有 reasoning part，并看 `state==='streaming'` 判断是否仍在生成。

用 `<details>` 默认折叠展示推理，摘要显示字数与「生成中」。**普通模型（deepseek-chat）没有 reasoning part，`reasoningOf` 返回空、不渲染折叠块——天然零回归**，不需要为「有没有推理能力」写分支判断。

---

## 五、一个排查细节：字节工具造成的乱码假象

用 `grep`/`sed` 按字节切 SSE 文本时，中文推理显示成乱码，看起来像编码 bug。改用 Node 的 `TextDecoder('utf-8')` 按流正确解码后，确认数据完整、无 U+FFFD 替换字符——**是 shell 工具链按字节处理的显示假象，前端走的解码路径本来就是对的**。

教训：验证流式中文时，用与生产一致的解码方式（流式 `TextDecoder`），别用按字节的命令行工具下结论。这一条与「SSE 分帧必须保留残包 + 流式解码」是同一个根因的两面。

---

## 六、面试可复述的三句话

1. AI SDK 的 `maxRetries` 只重试 provider 层网络/限流错误，模型输出过不了 schema 校验不会自动重试，这层要自己补。
2. 重试要分类：结构错误应用层退避重试，网络错误交给 SDK，参数/密钥错误立即上抛；流式重试前先发事件让前端清空预览，避免片段叠加。
3. reasoner 的推理是独立的 message part，服务端已聚合，前端把它与正文分离、折叠展示；非推理模型没有这个 part，天然零影响。

---

## 参考

- 重试工具：`03-content-copilot/lib/structured-retry.ts`
- 三端点接入：`03-content-copilot/app/api/generate/route.ts`、`app/api/copy/route.ts`、`app/api/generate/stream/route.ts`
- 推理折叠：`01-stream-chat/sdk-app/app/messageParts.ts`、`app/ReasoningFold.tsx`、`app/page.tsx`
- 复盘：`前端转AI应用-W2Day4复盘.md` 第十节
- 配图：`W2Day4晚间续-重试与推理折叠.svg`

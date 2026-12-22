# AI 知识点：流式结构化输出

> 沉淀日期：2026-12-22（W2 Day4 下午续）。姊妹篇：`AI知识点-Prompt模板工程化.md`、`AI知识点-SSE与WebSocket取舍.md`。
> 适用场景：需要「边生成边渲染 UI」，同时又要保证最终落库的数据经过完整校验。

---

## 一、先纠正一个 API 名：streamObject 已废弃

本机 `ai@7.1.15` 类型定义里，`streamObject` 的注释明确写着：

> `@deprecated Use streamText with an output setting instead.`

所以 v7 下结构化输出的两条路线统一为：

```ts
// 一次性
const result = await generateText({ model, output: Output.object({ schema }), ... })
const data = result.output

// 流式
const result = streamText({ model, output: Output.object({ schema }), ... })
for await (const partial of result.partialOutputStream) { /* 逐步渲染 */ }
const data = await result.output // 流结束后给完整校验对象
```

`experimental_partialOutputStream` 也是旧别名，用 `partialOutputStream`。

这是 W2 第三次靠查本机定义避坑：Provider Registry 旧别名 → `supportsStructuredOutputs` → `streamObject`。规律很清楚：**官方文档讲方向，本机类型定义决定能不能编译、该不该改。**

---

## 二、核心矛盾：片段不完整，但 UI 想立刻画出来

`partialOutputStream` 给的是 `DeepPartial<OBJECT>`——标题可能只有半句，fields 可能只有 key 没有 label。直接塞进正式渲染器会报错。

正确做法是分两个角色：

| 数据 | 用途 | 是否校验 |
|---|---|---|
| `DeepPartial` 片段 | 预览进度，让用户看到「字段在长出来」 | 否 |
| `await result.output` | 落库、提交、业务链路 | 是（Zod 完整校验） |

一句话：**片段负责体验，完整对象负责正确性。** 两者职责分离，就不会为了「看起来快」而牺牲数据可靠。

---

## 三、SSE 分帧的两个必做项

服务端用 `ReadableStream` + `data: ${JSON.stringify(...)}\n\n`。前端解析有两个坑：

1. **一个事件可能跨多个 chunk**：必须维护 `buffer`，按 `\n\n` 拆帧，`frames.pop()` 留下残包下次接着拼。不能假设一次 `read()` 就是一帧。
2. **用 TextDecoder 的流式解码**：`decoder.decode(value, { stream: true })`，避免多字节中文被 chunk 边界切断变乱码。

事件协议建议带 `type` 字段（`partial` / `done` / `error`），前端按类型分派，错误也能走 SSE 返回而不是让连接异常中断。

---

## 四、这次的真实观测数据

用 DeepSeek 真实生成一份瑜伽馆预约表单：

- 收到 **66 个** partial 事件；
- 字段数轨迹 `0→1→2→3→4`，单调不减；
- 最终 `done` 携带合法唯一的 key，按 formId 可取回、可提交；
- 原非流式端点零回归。

说明 `Output.object` 内部的增量 JSON 解析在 JSON mode 下工作正常——模型输出的是逐步完整的 JSON 文本，SDK 用 partial JSON parser 把它转成越来越完整的对象。

---

## 五、面试可复述的三句话

1. v7 里流式结构化输出用 `streamText` + `Output.object`，`streamObject` 已废弃。
2. 流式片段是未校验的 DeepPartial，只用于预览；落库统一等完整 output，走同一条校验边界，两条链路不分化。
3. SSE 解析要按双换行分帧并保留残包，中文用流式 TextDecoder，否则跨 chunk 会丢帧或乱码。

---

## 参考

- 实现：`03-content-copilot/app/api/generate/stream/route.ts`、`app/page.tsx` 的 `generateStream` / `StreamPreview`
- 复盘：`前端转AI应用-W2Day4复盘.md` 第九节
- 配图：`W2Day4下午续-流式结构化输出.svg`

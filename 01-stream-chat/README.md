# 项目① 流式 AI 对话助手

- **排期**：W1 完成 · W2 部署上线 + 模型可配置化
- **核心能力**：SSE 流式渲染、上下文管理、Markdown/代码块、中止请求、模型可配置化
- **验收标准**：打字机效果 + 历史记录 + 中止请求 + 刷新不丢 + 换模型只改一行配置
- **技术栈**：Next.js + Vercel AI SDK（useChat / streamText / createProviderRegistry）
- **进度**：Day1 裸调 → Day2 手写 SSE + React 打字机（`src/`）→ Day3 AI SDK 重写（`sdk-app/`，当前 AI SDK 7）→ Day4 安全/错误/中止加固 → Day5 会话持久化（localStorage）+ Markdown 渲染 → Day6 自测 6 项全绿 + **已部署上线**（EdgeOne Pages 国内站，线上自测 14/14 通过）→ **W2 Day1 模型可配置化**（Provider Registry + `AI_MODEL` 一行切换，白名单校验 + 流外错误边界修复）
- **线上地址**：`https://ai-app-study-dpsenzmdp0ta.edgeone.run`（签名预览链接，3 小时有效，过期从控制台点「预览」刷新）
- **项目 README**：见 `sdk-app/README.md`（技术栈、运行方式、功能演示截图、自测结果、部署说明）
- **功能演示截图**：见 `sdk-app/docs/`（空态 / 流式打字机 / Markdown 完成态）
- **W1 每日详细计划**：见 `notes/前端转AI应用-W1每日详细计划.md`（含逐日安排与代码骨架，注意骨架为旧版 API，以复盘为准）
- **Day3 复盘**：见 `notes/前端转AI应用-Day3复盘.md`（含新旧 API 对照、v7 踩坑、对话流程、代理辨析）
- **Day4 复盘**：见 `notes/前端转AI应用-Day4复盘.md`（含密钥审计、错误分类、中止链路、输入校验）
- **Day5 复盘**：见 `notes/前端转AI应用-Day5复盘.md`（含会话持久化三问题、hydrate 时机、Markdown 渲染管线与流式半截语法对策、Playwright 端到端测试）
- **部署上线方案**：见 `notes/前端转AI应用-部署上线方案.md`（免费 Serverless 平台对比与 Day 6 清单）
- **Day6 自测报告 + 部署 SOP**：见 `notes/前端转AI应用-Day6-部署SOP与自测报告.md`（6 项自测全绿、EdgeOne/Vercel 双路径部署步骤、线上自测清单）
- **W2 Day1 复盘**：见 `notes/前端转AI应用-W2Day1复盘.md`（Provider Registry 三层结构、本机类型定义查证、流外错误边界踩坑、同一构建配置驱动验证、Zod 结构化输出预告）

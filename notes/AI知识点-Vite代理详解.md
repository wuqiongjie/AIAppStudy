# AI 知识点：Vite 代理详解

> 整理日期：2026-12-18。由 Day 2 实现本地代理时延伸。  
> 适用岗位：前端转 AI 应用方向，本地开发联调必备。

---

## 一、结论

**Vite 代理是 dev server 里的一层中间件转发，只在开发期生效。** 两个核心用途：

1. **绕过浏览器同源策略**：前端 dev server 在 `localhost:5173`，后端 API 在另一个端口/域名，浏览器默认禁止跨域请求。
2. **密钥留在服务端**：浏览器只请求本地 `/api/chat`，代理在服务端注入 `Authorization`，密钥不进入浏览器代码与网络请求。

**最重要边界**：`npm run build` 产出的是静态文件，没有 Node 服务，`/api/*` 会 404。生产必须换成 Serverless 函数 / Node 中间层 / Nginx 反向代理。

---

## 二、请求链路

```text
浏览器 (localhost:5173)
    │  POST /api/chat  ← 无密钥
    ▼
Vite 代理中间件  ← 读取 .env，注入 Bearer Key
    │  上游 fetch + SSE
    ▼
DeepSeek API (api.deepseek.com)
```

流式响应原路透传：`res.write(decoder.decode(value, { stream: true }))` 逐块写给浏览器。

---

## 三、两种写法对照

| 写法                    | 配置位置                                | 能力                                             | 适用场景                    |
| --------------------- | ----------------------------------- | ---------------------------------------------- | ----------------------- |
| `server.proxy` 声明式    | `vite.config.ts` 的 `server.proxy`   | 基于 http-proxy 转发，支持路径重写、changeOrigin、WebSocket | 简单后端 API 转发，无需改写请求/响应内容 |
| `configureServer` 中间件 | 自定义插件的 `configureServer(server)` 钩子 | 拿原生 `req`/`res`，可读 body、注入 Header、逐块处理响应流      | 需要改写内容：注入密钥、流式透传、自定义鉴权  |

**本项目必须用第二种**：`server.proxy` 只能转发，无法在请求中注入 `Authorization`。密钥绝不能出现在浏览器代码里，因此必须在服务端读取 `.env` 并注入——这是 `configureServer` 不可替代的地方。

---

## 四、`server.proxy` 三个核心配置项

```ts
server: {
  proxy: {
    '/api': {
      target: 'http://localhost:3000',            // 转发目标
      changeOrigin: true,                         // 改写 Host 头，绕过后端主机校验
      rewrite: (path) => path.replace(/^\/api/, ''), // 去掉 /api 前缀
      ws: true,                                   // 代理 WebSocket
    },
  },
}
```

- `target`：目标服务地址
- `changeOrigin`：把请求头 Host 改成 target 主机，很多后端会校验 Host，不开会 403
- `rewrite`：路径重写，避免后端收到 `/api/xxx` 找不到路由
- `ws`：需要代理 WebSocket 时开启

---

## 五、生产环境三种解法

| 方案            | 做法                                                | 适合阶段           |
| ------------- | ------------------------------------------------- | -------------- |
| Serverless 函数 | Vercel/Netlify 的 API Route（W1 Day 4 的 `route.ts`） | 最终方案，与 6 周计划一致 |
| Node 中间层      | Express/Fastify 单独起服务，Nginx 转发静态资源 + `/api`       | 自有服务器          |
| Nginx 反向代理    | `location /api { proxy_pass ... }`                | 仅需转发、无动态逻辑     |

**认知要点**：Day 4 的 `route.ts` 本质是把 `configureServer` 里的代理逻辑换个宿主——协议、密钥边界、流式透传完全一致。开发环境代理是理解生产方案的最佳跳板。

---

## 六、流式代理的四个特殊处理（本项目实践）

1. **读取请求体**：`for await (const chunk of req)` 累积 body
2. **注入密钥**：服务端 `process.env.DEEPSEEK_API_KEY`（dotenv/config 加载），前端零感知
3. **关闭缓冲**：响应头设 `X-Accel-Buffering: no` + `Cache-Control: no-cache, no-transform`，防止 Nginx/Cloudflare 缓冲破坏流式效果
4. **同步中止**：`req.on('close', () => controller.abort())` — 浏览器点停止生成时同步中止上游请求，避免继续计费

---

## 七、常见坑

- 以为 `npm run build` 后代理还在 → 部署后 `/api` 404
- 只配 `target` 不配 `changeOrigin` → 后端 Host 校验失败
- 路径没 rewrite → 后端路由对不上
- 忘了 `ws: true` → WebSocket 连不上
- 流式响应被中间层缓冲 → 打字机变成一次性刷屏
- 把密钥写进 `VITE_` 前缀环境变量 → 会被打包进浏览器产物（`import.meta.env` 暴露）

---

## 参考

- 本项目实现：`01-stream-chat/vite.config.ts` 的 `chatProxy` 插件
- Vite 官方文档：Server Options → server.proxy / configureServer

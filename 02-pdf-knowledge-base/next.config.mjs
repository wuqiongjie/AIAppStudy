/** @type {import('next').NextConfig} */
const nextConfig = {
  // 允许在受限环境用独立目录执行生产构建，避免清理既有 .next 缓存
  distDir: process.env.NEXT_DIST_DIR ?? '.next',
  // onnxruntime-node / transformers 依赖原生二进制，不能被 webpack 打包，交给 Node 直接 require
  serverExternalPackages: ['@huggingface/transformers', 'onnxruntime-node', 'unpdf'],
}
export default nextConfig

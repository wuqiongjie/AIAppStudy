/** @type {import('next').NextConfig} */
const nextConfig = {
  // onnxruntime-node / transformers 依赖原生二进制，不能被 webpack 打包，交给 Node 直接 require
  serverExternalPackages: ['@huggingface/transformers', 'onnxruntime-node', 'unpdf'],
}
export default nextConfig

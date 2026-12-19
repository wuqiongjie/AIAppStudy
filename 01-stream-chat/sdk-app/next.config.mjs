/** @type {import('next').NextConfig} */
const nextConfig = {
  // 仓库里存在多个 lockfile（上层 01-stream-chat 也有一个），显式锁定
  // Turbopack 根目录为本应用，避免构建时推断到上层导致部署环境差异。
  turbopack: {
    root: import.meta.dirname,
  },
}

export default nextConfig

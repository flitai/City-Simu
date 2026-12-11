import { defineConfig } from 'vite';

const gateway = process.env.GATEWAY_URL ?? 'http://localhost:8080';

export default defineConfig({
  // maplibre-gl 6 通过 import.meta.url 加载自己的 Web Worker，预打包会破坏路径
  optimizeDeps: { exclude: ['maplibre-gl'] },
  server: {
    port: 5173,
    proxy: {
      '/api': gateway,
      '/tiles': gateway,   // 本地底图瓦片（PMTiles 走 Range 请求）
      '/ws': { target: gateway.replace(/^http/, 'ws'), ws: true },
    },
  },
});

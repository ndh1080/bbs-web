import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const proxyTarget = process.env.VITE_PROXY_TARGET || 'http://127.0.0.1:8080'

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: 'build'
  },
  server: {
    host: '0.0.0.0',
    port: 5173,
    proxy: {
      '/socket.io': {
        target: proxyTarget,
        ws: true,
        changeOrigin: true
      },
      '/upload': {
        target: proxyTarget,
        changeOrigin: true
      }
    }
  }
})

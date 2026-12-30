import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: '../../web-dist',
    emptyOutDir: true,
  },
  server: {
    proxy: {
      // Keep the page's Host: changing the database is refused to a page from another address.
      '/api': { target: 'http://localhost:8880', changeOrigin: false },
      '/hooks': 'http://localhost:8880',
      '/ws': {
        target: 'ws://localhost:8880',
        ws: true,
      },
    },
  },
})

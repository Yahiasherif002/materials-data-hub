import { defineConfig } from 'vite'

export default defineConfig({
  server: {
    proxy: {
      '/api': 'http://127.0.0.1:3000',
      '/dev-token': { target: 'http://127.0.0.1:3001', rewrite: (path) => path.replace('/dev-token', '/token') },
    },
  },
})

import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react()],
  server: {
    // Proxy: the browser calls /api/... on the Vite dev server (port 5173),
    // and Vite forwards it to our Express backend. No CORS setup needed,
    // and the browser never talks to the AI provider directly.
    proxy: {
      '/api': 'http://localhost:3001',
    },
  },
})

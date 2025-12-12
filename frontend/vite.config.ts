import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vitejs.dev/config/
export default defineConfig({
    plugins: [react()],
    server: {
        host: true,
        port: 5173,
        proxy: {
            '/v1': {
                target: process.env.VITE_API_TARGET || 'http://delineate-app:3000',
                changeOrigin: true,
            },
            '/health': {
                target: process.env.VITE_API_TARGET || 'http://delineate-app:3000',
                changeOrigin: true,
            }
        }
    }
})

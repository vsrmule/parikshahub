import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// In development the API is the gateway (docker compose: :8080, or `npm run dev:all` in backend).
export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy: { '/api': process.env.API_URL ?? 'http://localhost:8080' } },
});

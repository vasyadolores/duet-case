import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Интерфейс собирается в dist/renderer и открывается через file:// — без dev-сервера.
export default defineConfig({
  root: 'src/renderer',
  base: './',
  plugins: [react()],
  build: {
    outDir: '../../dist/renderer',
    emptyOutDir: true,
    target: 'es2023',
    modulePreload: { polyfill: false }
  }
});

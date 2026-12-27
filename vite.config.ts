import { defineConfig } from 'vite';
export default defineConfig({
  server: { https: true }, // WebUSB 需要安全上下文；localhost 例外，本地开发可省
});

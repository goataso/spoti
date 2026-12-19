import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
  ],
  base: './',
  server: {
    port: 23984,
    strictPort: true,
    watch: {
      // Ignore all server-side JSON data files to prevent spurious page reloads
      ignored: ['**/db.json', '**/searches.json', '**/*.cache.json', '**/downloads/**', '**/*.db*', '**/*.db-wal', '**/*.db-shm', '**/src-tauri/target/**'],
    },
  },
});

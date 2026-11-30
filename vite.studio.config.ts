import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';

// A separate build keeps the authoring tool out of the Android/PWA bundles.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    outDir: 'dist-studio',
    rollupOptions: {
      input: {
        studio: path.resolve(import.meta.dirname, 'ui-studio.html'),
        preview: path.resolve(import.meta.dirname, 'ui-preview.html'),
      },
    },
  },
});

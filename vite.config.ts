import { defineConfig } from 'vite'

export default defineConfig({
  build: {
    rollupOptions: {
      output: {
        entryFileNames: 'assets/scuba.js',
        assetFileNames: asset => asset.names.some(name => name.endsWith('.css'))
          ? 'assets/scuba.css' : 'assets/[name][extname]',
      },
    },
  },
})

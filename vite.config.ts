import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  // The Fiber LSP SDK loads its WebAssembly with top-level await,
  // which the default es2020 target refuses. es2022 keeps the
  // loader intact and lets Vite emit the .wasm file as an asset
  // with the app, which the SDK needs in the browser.
  build: {
    target: 'es2022',
  },
})

import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const shared = { '@shared': resolve(__dirname, 'src/shared') }

export default defineConfig({
  main: {
    resolve: { alias: shared },
    build: {
      rolldownOptions: {
        // projectTools.js, browserTools.js, testTools.js, agentTools.js and agentGuard.js are built-in
        // stdio tools run as `<electron> <script>.js` with ELECTRON_RUN_AS_NODE=1. They must stay free
        // of Electron and native imports.
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          projectTools: resolve(__dirname, 'src/main/projectTools/server.ts'),
          browserTools: resolve(__dirname, 'src/main/browserTools/server.ts'),
          testTools: resolve(__dirname, 'src/main/testTools/server.ts'),
          agentTools: resolve(__dirname, 'src/main/agentTools/server.ts'),
          agentGuard: resolve(__dirname, 'src/main/agentGuard/hook.ts')
        }
      }
    }
  },
  preload: {
    resolve: { alias: shared }
  },
  renderer: {
    resolve: {
      alias: { ...shared, '@': resolve(__dirname, 'src/renderer/src') }
    },
    plugins: [react(), tailwindcss()]
  }
})

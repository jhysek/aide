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
        // projectTools.js is the built-in aide_project MCP server, run as `<electron> projectTools.js`
        // with ELECTRON_RUN_AS_NODE=1. It must stay free of Electron and native imports.
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          projectTools: resolve(__dirname, 'src/main/projectTools/server.ts')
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

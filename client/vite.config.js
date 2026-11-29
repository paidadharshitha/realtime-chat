import { fileURLToPath } from 'node:url'
import { defineConfig, loadEnv } from 'vite'

const envDir = fileURLToPath(new URL('../', import.meta.url))

export default defineConfig(({ mode }) => {
  const { PORT = '4100', VITE_DEV_PORT = '5178' } = loadEnv(mode, envDir, '')
  const target = `http://127.0.0.1:${PORT}`

  return {
    envDir,
    server: {
      host: '127.0.0.1',
      port: Number(VITE_DEV_PORT),
      strictPort: true,
      proxy: {
        '/api': { target },
        '/socket.io': { target, ws: true },
      },
    },
  }
})
